/**
 * workspace-files 路由面(77 号 §4.3/§5/§8,78 号 S2/S3):
 * - handleWorkspaceFilesRequest: copy/move/delete 的 JSON 路由异步入口(由 createNodeHandler
 *   在 handleAccessRequest 之前分发;handleAccessRequest 保持同步契约不变);
 * - createWorkspaceFileUploadHandler: upload 精确路由(绕开 collectBody 2 MiB 上限),
 *   原始流 → multipart 流式解析到 os.tmpdir() 临时文件 → 鉴权/归属/targetDir/文件名校验 →
 *   ops.uploadInto 锁内原子落盘(不覆盖)。
 * 所有响应 content-type: application/json; charset=utf-8 + cache-control: no-store;
 * 错误体 {error:'workspace-files/<code>', message?:'中文'(不含绝对路径)}。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  parseMultipartRequest, preferredFilename, MULTIPART_OVERHEAD_BYTES,
} from './multipart.ts'
import { SlidingWindow } from './ratelimit.ts'
import {
  clientIp, isSameOrigin, jsonResponse, parseJsonBody, type AccessReply, type AccessRequest,
} from './http.ts'
import { userByCookie, type AccessDeps } from './routes.ts'
import {
  copyEntry, deleteEntry, deleteTempFileQuiet, moveEntry, resolveWorkspaceRoot, uploadInto,
  DEFAULT_MAX_ENTRIES, DEFAULT_UPLOAD_MAX_BYTES, WORKSPACE_FILE_ERROR_STATUS, type OpsOptions,
  type WorkspaceFileErrorCode, type WorkspaceFileResult,
} from './workspace-files-ops.ts'
import { errnoOf } from './workspace-files-fs.ts'

export const WORKSPACE_FILES_ROUTE_PREFIX = '/access/api/workspace-files/'

/** 上传精确路由路径(与 plugin.ts 注册处字面量保持一致)。 */
export const WORKSPACE_FILES_UPLOAD_ROUTE = '/access/api/workspace-files/upload'

/** 上传独立限流默认值(77 号 §16 O4:每 IP 60 次/分)。 */
export const DEFAULT_UPLOAD_RATE_PER_MINUTE = 60

const NO_STORE: ReadonlyArray<readonly [string, string]> = [['cache-control', 'no-store']]

/** 构造 workspace-files 错误应答体(机器码 + 可选中文说明)。 */
export function workspaceFilesErrorBody(code: WorkspaceFileErrorCode, message?: string): Record<string, unknown> {
  const body: Record<string, unknown> = { error: `workspace-files/${code}` }
  if (message !== undefined && message !== '') body.message = message
  return body
}

function workspaceFilesError(code: WorkspaceFileErrorCode, message?: string): AccessReply {
  return jsonResponse(WORKSPACE_FILE_ERROR_STATUS[code], workspaceFilesErrorBody(code, message), NO_STORE)
}

function resultReply(result: WorkspaceFileResult): AccessReply {
  if (result.ok) {
    return jsonResponse(200, { ok: true, path: result.path }, NO_STORE)
  }
  return jsonResponse(result.httpStatus, workspaceFilesErrorBody(result.code, result.message), NO_STORE)
}

function opsOptionsOf(accountRoot: string, deps: AccessDeps): OpsOptions {
  return { accountRoot, maxEntries: deps.workspaceFilesMaxEntries ?? DEFAULT_MAX_ENTRIES }
}

/** 日志只打印操作名 + errno(不打印完整 error 对象/绝对路径,PR #250 S10)。 */
function logOpError(scope: string, op: string, error: unknown): void {
  const errno = errnoOf(error)
  console.error(`[eterna-access] workspace-files ${scope} ${op} error: ${errno ?? 'unknown'}`)
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (typeof contentType !== 'string') return false
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/json'
}

function safeAudit(deps: AccessDeps, event: Parameters<AccessDeps['audit']>[0]): void {
  try {
    deps.audit(event)
  } catch {
    // 审计故障吞掉:不改变操作结果(77 号 §8.3)
  }
}

const AUDIT_FIELD_MAX_CHARS = 512
const AUDIT_TRUNCATE_MARKER = '…[truncated]'

/** 审计字段长度上限(防超长 path/targetDir/sessionId 膨胀审计日志);超限截断并加标记。 */
function capAudit(value: string): string {
  if (value.length <= AUDIT_FIELD_MAX_CHARS) return value
  return value.slice(0, AUDIT_FIELD_MAX_CHARS - AUDIT_TRUNCATE_MARKER.length) + AUDIT_TRUNCATE_MARKER
}

function auditDetail(
  base: {
    sessionId: string
    op: string
    path?: string | undefined
    targetDir?: string | undefined
    dest?: string | undefined
    clamped?: boolean | undefined
  },
  result: WorkspaceFileResult,
): Record<string, unknown> {
  const detail: Record<string, unknown> = {
    sessionId: capAudit(base.sessionId),
    op: base.op,
    ...(base.path !== undefined ? { path: capAudit(base.path) } : {}),
    ...(base.targetDir !== undefined ? { targetDir: capAudit(base.targetDir) } : {}),
    ...(base.dest !== undefined ? { dest: capAudit(base.dest) } : {}),
    ...(base.clamped === true ? { clamped: true } : {}),
  }
  if (result.ok) {
    detail.dest = capAudit(result.path)
    if (result.entries !== undefined) detail.entries = result.entries
    if (result.skippedLinks !== undefined) detail.skippedLinks = result.skippedLinks
    if (result.bytes !== undefined) detail.bytes = result.bytes
  } else {
    detail.code = result.code
  }
  return detail
}

/**
 * JSON 写操作路由入口(copy/move/delete)。顺序:方法 → 同源 → 限流 → 登录 → 归属 → 解析 → ops。
 * 永不 reject:未预期异常收口为 500 internal(日志落容器,响应不带绝对路径/堆栈)。
 */
export async function handleWorkspaceFilesRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  let op = 'unknown'
  let auditUser: { readonly account: string } | undefined
  let ip = 'unknown'
  try {
    const method = req.method.toUpperCase()
    ip = clientIp(req.xff)
    // 鉴权前阶段(405/403/429/401)按 77 号 §8.3 豁免不写审计(PR #250 M2);登录后所有失败均写审计。
    if (method !== 'POST') return workspaceFilesError('method-not-allowed', '仅支持 POST')
    if (!isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) {
      return workspaceFilesError('forbidden', '跨源请求被拒绝')
    }
    if (!deps.globalWindow.hit(ip)) return workspaceFilesError('rate-limited', '请求过于频繁，请稍后再试')
    const user = userByCookie(deps, req.cookie)
    if (user === undefined) return workspaceFilesError('unauthorized', '未登录')
    auditUser = user
    const action = req.pathname.slice(WORKSPACE_FILES_ROUTE_PREFIX.length)
    op = action
    if (action !== 'copy' && action !== 'move' && action !== 'delete') {
      safeAudit(deps, {
        kind: 'access.workspace-files.unknown', account: user.account, ip, ok: false,
        detail: { op: action.slice(0, 64), code: 'not-found' },
      })
      return workspaceFilesError('not-found', '未知操作')
    }
    const auditFail = (detail: Record<string, unknown>, message: string, code: WorkspaceFileErrorCode): AccessReply => {
      safeAudit(deps, {
        kind: `access.workspace-files.${action}`, account: user.account, ip, ok: false,
        detail: { op: action, ...detail, code },
      })
      return workspaceFilesError(code, message)
    }
    if (!isJsonContentType(req.contentType)) {
      return auditFail({}, '请求头 Content-Type 必须为 application/json', 'bad-request')
    }
    const body = parseJsonBody(req.body)
    if (body === undefined) return auditFail({}, '请求体不是合法 JSON', 'bad-request')
    if (typeof body.sessionId !== 'string') return auditFail({}, '缺少会话 id', 'bad-request')
    const sessionId = body.sessionId
    const pathInput = body.path
    const auditBadRequest = (message: string): AccessReply => auditFail({ sessionId: capAudit(sessionId) }, message, 'bad-request')
    if (typeof pathInput !== 'string') return auditBadRequest('缺少路径参数')
    let targetDirInput: string | undefined
    if (action !== 'delete') {
      if (typeof body.targetDir !== 'string') return auditBadRequest('缺少目标目录参数')
      targetDirInput = body.targetDir
    }
    if (sessionId === '' || deps.store.sessionOwner(sessionId) !== user.id) {
      safeAudit(deps, {
        kind: `access.workspace-files.${action}`, account: user.account, ip, ok: false,
        detail: { sessionId: capAudit(sessionId), op: action, code: 'not-found' },
      })
      return workspaceFilesError('not-found', '会话不存在或不属于你')
    }
    const resolved = await resolveWorkspaceRoot(deps, user, sessionId)
    if (!resolved.ok) {
      safeAudit(deps, {
        kind: `access.workspace-files.${action}`, account: user.account, ip, ok: false,
        detail: { sessionId: capAudit(sessionId), op: action, path: capAudit(pathInput), code: resolved.code },
      })
      return workspaceFilesError(resolved.code, resolved.message)
    }
    const opts = opsOptionsOf(resolved.accountRoot, deps)
    let result: WorkspaceFileResult
    if (action === 'copy') {
      result = await copyEntry(resolved.workspaceRoot, pathInput, targetDirInput, opts)
    } else if (action === 'move') {
      result = await moveEntry(resolved.workspaceRoot, pathInput, targetDirInput, opts)
    } else {
      result = await deleteEntry(resolved.workspaceRoot, pathInput, opts)
    }
    safeAudit(deps, {
      kind: `access.workspace-files.${action}`,
      account: user.account,
      ip,
      ok: result.ok,
      detail: auditDetail(
        { sessionId, op: action, path: pathInput, targetDir: targetDirInput, clamped: resolved.clamped },
        result,
      ),
    })
    return resultReply(result)
  } catch (error) {
    logOpError('json', op, error)
    if (auditUser !== undefined) {
      safeAudit(deps, {
        kind: `access.workspace-files.${op}`, account: auditUser.account, ip, ok: false,
        detail: { op, code: 'internal' },
      })
    }
    return workspaceFilesError('internal', '文件操作失败')
  }
}

// ── upload 精确路由(原始流) ─────────────────────────────────────────────────

function sendUploadReply(res: ServerResponse, reply: AccessReply): void {
  if (res.headersSent || res.writableEnded || res.destroyed || !res.writable) return
  res.statusCode = reply.status
  for (const [name, value] of reply.headers) res.setHeader(name, value)
  if (reply.body === undefined) res.end()
  else if (typeof reply.body === 'string') res.end(reply.body)
  else res.end(Buffer.from(reply.body))
}

function uploadError(code: WorkspaceFileErrorCode, message?: string): AccessReply {
  return workspaceFilesError(code, message)
}

/** 构造 upload 精确路由 handler(原始 IncomingMessage 流,流式 multipart)。 */
export function createWorkspaceFileUploadHandler(deps: AccessDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const uploadWindow = deps.uploadWindow ?? new SlidingWindow(DEFAULT_UPLOAD_RATE_PER_MINUTE, 60_000)
  const maxFileBytes = deps.workspaceFilesUploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let tempPath: string | undefined
    let ip = 'unknown'
    // 入口登录态用户:catch 分支使用该快照写审计(不重新解析 cookie,登录后失败必审计)
    let authUser: { readonly account: string } | undefined
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      ip = clientIp(req.headers['x-forwarded-for'])
      if (method !== 'POST') {
        req.resume()
        sendUploadReply(res, uploadError('method-not-allowed', '仅支持 POST'))
        return
      }
      if (!isSameOrigin(req.headers.origin, req.headers.host, deps.session.secure, deps.publicOrigin)) {
        req.resume()
        sendUploadReply(res, uploadError('forbidden', '跨源请求被拒绝'))
        return
      }
      if (!uploadWindow.hit(ip)) {
        req.resume()
        sendUploadReply(res, uploadError('rate-limited', '请求过于频繁，请稍后再试'))
        return
      }
      const user = userByCookie(deps, req.headers.cookie)
      if (user === undefined) {
        req.resume()
        sendUploadReply(res, uploadError('unauthorized', '未登录'))
        return
      }
      authUser = user
      const parsed = await parseMultipartRequest(req, req.headers['content-type'], {
        maxFileBytes,
        maxTotalBytes: maxFileBytes + MULTIPART_OVERHEAD_BYTES,
      })
      if (!parsed.ok) {
        // M2:登录后解析失败(413/400/io-error/aborted)也写审计;405/403/429/401 在登录前不写(§8.3 豁免)
        safeAudit(deps, {
          kind: 'access.workspace-files.upload', account: user.account, ip, ok: false,
          detail: { op: 'upload', code: parsed.code },
        })
        if (parsed.code === 'aborted') {
          // 客户端已断开:无响应可发
          if (!res.writableEnded && !res.destroyed) res.destroy()
          return
        }
        // 解析器已把剩余请求体 drain 到结束(或超过阈值主动关闭,PR #250 M1)
        req.resume()
        sendUploadReply(res, uploadError(parsed.code, parsed.message))
        return
      }
      const mp = parsed.multipart
      tempPath = mp.file?.tempPath
      const bytesKnown = mp.file?.bytes
      const sessionIdField = mp.fields.get('sessionId')
      const targetDir = mp.fields.get('targetDir')
      const auditUploadFail = (code: WorkspaceFileErrorCode): void => {
        safeAudit(deps, {
          kind: 'access.workspace-files.upload', account: user.account, ip, ok: false,
          detail: {
            op: 'upload',
            ...(sessionIdField !== undefined ? { sessionId: capAudit(sessionIdField) } : {}),
            ...(targetDir !== undefined ? { targetDir: capAudit(targetDir) } : {}),
            ...(bytesKnown !== undefined ? { bytes: bytesKnown } : {}),
            code,
          },
        })
      }
      if (sessionIdField === undefined) {
        await deleteTempFileQuiet(tempPath); tempPath = undefined
        auditUploadFail('bad-request')
        sendUploadReply(res, uploadError('bad-request', '缺少会话 id'))
        return
      }
      if (targetDir === undefined) {
        await deleteTempFileQuiet(tempPath); tempPath = undefined
        auditUploadFail('bad-request')
        sendUploadReply(res, uploadError('bad-request', '缺少目标目录参数'))
        return
      }
      if (mp.file === undefined) {
        auditUploadFail('bad-request')
        sendUploadReply(res, uploadError('bad-request', '缺少上传文件'))
        return
      }
      const sessionId = sessionIdField
      if (sessionId === '' || deps.store.sessionOwner(sessionId) !== user.id) {
        await deleteTempFileQuiet(tempPath); tempPath = undefined
        auditUploadFail('not-found')
        sendUploadReply(res, uploadError('not-found', '会话不存在或不属于你'))
        return
      }
      const rawName = preferredFilename(mp.file)
      if (rawName === undefined || rawName === '') {
        await deleteTempFileQuiet(tempPath); tempPath = undefined
        auditUploadFail('invalid-name')
        sendUploadReply(res, uploadError('invalid-name', '文件名不合法'))
        return
      }
      const resolved = await resolveWorkspaceRoot(deps, user, sessionId)
      if (!resolved.ok) {
        await deleteTempFileQuiet(tempPath); tempPath = undefined
        auditUploadFail(resolved.code)
        sendUploadReply(res, uploadError(resolved.code, resolved.message))
        return
      }
      const opts = opsOptionsOf(resolved.accountRoot, deps)
      // uploadInto 在任意退出路径删除临时文件(含校验失败/冲突)
      tempPath = undefined
      const result = await uploadInto(resolved.workspaceRoot, targetDir, rawName, mp.file.tempPath, opts)
      safeAudit(deps, {
        kind: 'access.workspace-files.upload',
        account: user.account,
        ip,
        ok: result.ok,
        detail: {
          ...auditDetail({ sessionId, op: 'upload', targetDir, clamped: resolved.clamped }, result),
          bytes: result.ok ? (result.bytes ?? mp.file.bytes) : mp.file.bytes,
        },
      })
      sendUploadReply(res, resultReply(result))
    } catch (error) {
      logOpError('upload', 'upload', error)
      if (tempPath !== undefined) await deleteTempFileQuiet(tempPath)
      if (authUser !== undefined) {
        safeAudit(deps, {
          kind: 'access.workspace-files.upload', account: authUser.account, ip,
          ok: false, detail: { op: 'upload', code: 'internal' },
        })
      }
      req.resume()
      sendUploadReply(res, uploadError('internal', '文件操作失败'))
    }
  }
}
