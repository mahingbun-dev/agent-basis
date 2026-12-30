/**
 * workspace-files 路由面(77 号 §4.3/§5/§8,78 号 S2/S3):
 * - handleWorkspaceFilesRequest: copy/move/delete 的 JSON 路由异步入口(由 createNodeHandler
 *   在 handleAccessRequest 之前分发;handleAccessRequest 保持同步契约不变);
 * - createWorkspaceFileUploadHandler: upload 精确路由(绕开 collectBody 2 MiB 上限),
 *   原始流 → multipart 流式解析到 os.tmpdir() 临时文件 → 鉴权/归属/targetDir/文件名校验 →
 *   ops.uploadInto 锁内原子落盘(不覆盖)。
 * - JSON 顶层对象重复 sessionId/path/targetDir → 400 bad-request(与 multipart 重复字段契约一致)。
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

/**
 * 审计字段长度上限(防超长 path/targetDir/sessionId 膨胀审计日志);按 UTF-16 编码单元计数,超限截断并加标记。
 * 截断点落在代理对(高代理单元)中间时往前退一个单元,避免产生孤立 surrogate(输出始终 well-formed)。
 */
function capAudit(value: string): string {
  if (value.length <= AUDIT_FIELD_MAX_CHARS) return value
  let cut = AUDIT_FIELD_MAX_CHARS - AUDIT_TRUNCATE_MARKER.length
  const last = value.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return value.slice(0, cut) + AUDIT_TRUNCATE_MARKER
}

/**
 * JSON 顶层对象出现重复即拒绝的字段(与 multipart 重复 sessionId/targetDir → 400 bad-request 的契约一致;
 * JSON 另有 path)。其它字段保持 last-wins。仅比较顶层对象键(嵌套对象/数组内不计)。
 */
const JSON_DUPLICATE_REJECT_FIELDS: ReadonlySet<string> = new Set(['sessionId', 'path', 'targetDir'])

/** 扫描游标(仅在 hasDuplicateJsonField 内使用)。 */
interface JsonScan {
  readonly raw: string
  i: number
}

function skipJsonWs(scan: JsonScan): void {
  const { raw } = scan
  while (scan.i < raw.length) {
    const code = raw.charCodeAt(scan.i)
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) scan.i += 1
    else break
  }
}

/** 读取一个 JSON 字符串字面量并返回解码前的原始片段(含引号;\uXXXX 的转义反斜杠只占两字符起点)。 */
function readJsonString(scan: JsonScan): string {
  const { raw } = scan
  const start = scan.i
  scan.i += 1
  while (scan.i < raw.length) {
    const code = raw.charCodeAt(scan.i)
    if (code === 0x5c) { scan.i += 2; continue }
    scan.i += 1
    if (code === 0x22) break
  }
  return raw.slice(start, scan.i)
}

/** 跳过一个 JSON 值(字符串/嵌套对象或数组/原始字面量);raw 已由 JSON.parse 确认合法。 */
function skipJsonValue(scan: JsonScan): void {
  skipJsonWs(scan)
  const { raw } = scan
  const code = raw.charCodeAt(scan.i)
  if (code === 0x22) { readJsonString(scan); return }
  if (code === 0x7b || code === 0x5b) {
    let depth = 0
    while (scan.i < raw.length) {
      const c = raw.charCodeAt(scan.i)
      if (c === 0x22) { readJsonString(scan); continue }
      if (c === 0x7b || c === 0x5b) depth += 1
      else if (c === 0x7d || c === 0x5d) {
        depth -= 1
        scan.i += 1
        if (depth === 0) return
        continue
      }
      scan.i += 1
    }
    return
  }
  while (scan.i < raw.length) {
    const c = raw.charCodeAt(scan.i)
    if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break
    scan.i += 1
  }
}

/**
 * 检测 JSON 顶层对象中是否出现重复的必填字段(调用前 parseJsonBody 已确认 raw 是合法 JSON 对象)。
 * 转义写法(如 "session\u0049d")按解码后的键名比较;任何无法判定的形态一律返回 false(不误拒)。
 */
function hasDuplicateJsonField(raw: string): boolean {
  const scan: JsonScan = { raw, i: 0 }
  skipJsonWs(scan)
  if (raw.charCodeAt(scan.i) !== 0x7b) return false
  scan.i += 1
  skipJsonWs(scan)
  if (raw.charCodeAt(scan.i) === 0x7d) return false
  const seen = new Set<string>()
  for (;;) {
    skipJsonWs(scan)
    if (scan.i >= raw.length || raw.charCodeAt(scan.i) !== 0x22) return false
    let decoded: unknown
    try {
      decoded = JSON.parse(readJsonString(scan)) as unknown
    } catch {
      return false
    }
    if (typeof decoded !== 'string') return false
    if (JSON_DUPLICATE_REJECT_FIELDS.has(decoded)) {
      if (seen.has(decoded)) return true
      seen.add(decoded)
    }
    skipJsonWs(scan)
    if (raw.charCodeAt(scan.i) !== 0x3a) return false
    scan.i += 1
    skipJsonValue(scan)
    skipJsonWs(scan)
    if (raw.charCodeAt(scan.i) !== 0x2c) return false
    scan.i += 1
  }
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
    if (req.body !== undefined && hasDuplicateJsonField(new TextDecoder().decode(req.body))) {
      return auditFail({}, '请求体包含重复字段', 'bad-request')
    }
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
