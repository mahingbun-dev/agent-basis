/**
 * 81/82 全局附件库读面租户隔离:守卫与包装装配(不修改上游源码)。
 *
 * 五个面:
 * 1. `tools/pre-execute` 读工具守卫(白名单: read/read_image/glob/grep/document_* / office_* / present):
 *    只处理附件库内路径;他人对象拒绝,无归属按 `unknownOwner` 配置,库外路径放行
 *    (read/read_image/glob/grep 的账号根限制由 83 钳制负责)。
 *    架构设计师补充(81 §2.6):document_* / office_* / present 的非库路径须在账号目录之内,
 *    相对路径按会话工作目录解析、符号链接按真实路径判定(withinRoot),界外拒绝并写审计。
 * 2. `tools/pre-execute` 终端字面量拦截(bash/pwsh/terminal_send;尽力而为,非安全边界)。
 * 3. AttachmentStore 方法包装:saveImage/saveImages/saveFile/saveFileStream/readImageRequest
 *    记录归属(来源优先级:显式会话 → currentInitiator → promptSession ALS);
 *    fileHostPath/imageHostPath 对非本账号引用返回 undefined(句柄隐藏)。
 * 4. FileUploads.upload/uploadStream/uploadImageStream 包装:用显式会话记录归属。
 * 5. sessionController.prompt 包装:设置 promptSession ALS,供 admitPromptContent 内嵌
 *    base64 的 saveFile/saveImages 归属记录使用(不可包装时静默跳过,见 82 §9 第 7 条)。
 *
 * O7 默认值:管理员账号不拦截,但每次涉及附件的读取写 `decision:'allow', admin:true` 审计
 * (不采样);无会话/无账号的系统内部调用不拦截、不写审计。
 * O8:所有拒绝、归属记录写入失败写审计;普通放行不记、不采样;句柄隐藏默认不记。
 *
 * 所有包装沿用 history-window.ts/session-search-scope.ts 先例:保存原函数 → 替换 →
 * dispose 时校验 `=== wrapped` 再恢复,保留 this 与参数透传。
 * 装配传入的可能是 Cordis 服务代理(traceable Proxy;`ctx.reflect.get` 返回值):
 * 先经 `Symbol.for('cordis.original')` 解包到原始服务实例再读取/赋值/比较还原
 * (同 #257 attachment-workspace.ts 做法),否则代理读取每次返回新 shadow 方法,
 * `=== wrapped` 恒为 false,dispose 无法恢复(评审 B1)。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import {
  ACCOUNT_ROOT_DENY_REASON,
  ACCOUNT_SCOPED_TOOL_NAMES,
  READ_DENY_REASON,
  READ_TOOL_NAMES,
  TERMINAL_DENY_REASON,
  TERMINAL_TOOL_NAMES,
  TerminalLimitExceededError,
  attachmentPathDecision,
  classifyAttachmentPath,
  expandHomePrefix,
  extractReadToolPaths,
  extractTerminalPaths,
  type AttachmentAccessReason,
  type AttachmentPathVerdict,
  type AttachmentRoots,
  type OwnershipLookup,
} from './attachment-isolation.ts'
import type { UserStore } from './store.ts'
import { withinRoot } from './within-root.ts'

export interface AttachmentIsolationConfig {
  readonly enabled: boolean
  readonly unknownOwner: 'deny' | 'allow'
  readonly interceptTerminal: boolean
  readonly hideForeignHandlePaths: boolean
  readonly guardAttachmentRpc: boolean
}

export const DEFAULT_ATTACHMENT_ISOLATION_CONFIG: AttachmentIsolationConfig = Object.freeze({
  enabled: true,
  unknownOwner: 'deny',
  interceptTerminal: true,
  hideForeignHandlePaths: true,
  guardAttachmentRpc: true,
})

/** 解析 `AccessPluginConfig.attachmentIsolation`:缺省/非法值回落默认值(§3.4)。 */
export function resolveAttachmentIsolationConfig(raw: unknown): AttachmentIsolationConfig {
  const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {}
  const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback)
  return {
    enabled: bool(record.enabled, DEFAULT_ATTACHMENT_ISOLATION_CONFIG.enabled),
    unknownOwner: record.unknownOwner === 'allow' ? 'allow' : 'deny',
    interceptTerminal: bool(record.interceptTerminal, DEFAULT_ATTACHMENT_ISOLATION_CONFIG.interceptTerminal),
    hideForeignHandlePaths: bool(record.hideForeignHandlePaths, DEFAULT_ATTACHMENT_ISOLATION_CONFIG.hideForeignHandlePaths),
    guardAttachmentRpc: bool(record.guardAttachmentRpc, DEFAULT_ATTACHMENT_ISOLATION_CONFIG.guardAttachmentRpc),
  }
}

/** 上游 AttachmentStore/LocalAttachmentStore 结构子集(仅本模块触及的方法名)。 */
export interface AttachmentStoreFace {
  saveImage?: (...args: unknown[]) => unknown
  saveImages?: (...args: unknown[]) => unknown
  saveFile?: (...args: unknown[]) => unknown
  saveFileStream?: (...args: unknown[]) => unknown
  readImageRequest?: (...args: unknown[]) => unknown
  fileHostPath?: (...args: unknown[]) => unknown
  imageHostPath?: (...args: unknown[]) => unknown
  /** LocalAttachmentStore 公开字段:库根与缓存根(可取到时以服务实际值为准)。 */
  readonly root?: unknown
  readonly cacheRoot?: unknown
  [key: string]: unknown
}

/** 上游 FileUploads 结构子集。 */
export interface FileUploadsFace {
  upload?: (...args: unknown[]) => unknown
  uploadStream?: (...args: unknown[]) => unknown
  uploadImageStream?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** 上游 SessionController 结构子集(仅 prompt)。 */
export interface PromptSessionServiceFace {
  prompt?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** 上游 WorkspaceFiles 文档读面结构子集(B-1:read/readBytes/stat 不受 confine 约束)。 */
export interface WorkspaceFilesFace {
  read?: (...args: unknown[]) => unknown
  readBytes?: (...args: unknown[]) => unknown
  stat?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** 上游 OfficeKit 结构子集(B-1:render 经 workspaceFiles 读任意绝对路径并输出 PDF)。 */
export interface OfficeKitFace {
  render?: (...args: unknown[]) => unknown
  getGeneration?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** 上游 DesktopFiles 结构子集(B-1:对宿主任意路径探测/打开)。 */
export interface DesktopFilesFace {
  canOpen?: (...args: unknown[]) => unknown
  open?: (...args: unknown[]) => unknown
  applications?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** 守卫/包装层日志(plugin 注入;info 用于包装状态变更观测,见 M-1)。 */
export interface AttachmentGuardLogger {
  warn(msg: string): void
  error(msg: string): void
  info?(msg: string): void
}

export interface AttachmentIsolationDeps {
  readonly store: UserStore
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
  readonly roots: AttachmentRoots
  readonly cwdOf: (sessionId: string) => string | undefined
  readonly currentSessionId: () => string | undefined
  readonly env: { DSH_HOME?: string; HOME?: string }
  readonly config: AttachmentIsolationConfig
  readonly logger?: AttachmentGuardLogger
  /** 账号目录根(plugin 传 resolve(tenantRoot, account);缺省按 roots.store 反推 DSH_HOME/workspaces)。 */
  readonly accountRootOf?: (account: string) => string
  /** 租户根基目录(B-1 宿主服务出租户根判定;缺省由 roots.store 反推 DSH_HOME/workspaces)。 */
  readonly tenantRoot?: string
  /** 用户名下已登记工作区路径(B-1:宿主 workspaceFiles 目标须落在本人工作区/账号根内)。 */
  readonly workspaceRootsOfOwner?: (ownerId: number) => readonly string[]
  /** 服务实例(82 §3.3 契约澄清:由 plugin 注入;直接调用可省略,只装配对应面)。 */
  readonly attachments?: AttachmentStoreFace | undefined
  readonly fileUploads?: FileUploadsFace | undefined
  readonly workspaceFiles?: WorkspaceFilesFace | undefined
  readonly officeKit?: OfficeKitFace | undefined
  readonly desktopFiles?: DesktopFilesFace | undefined
}

export interface AttachmentToolExec {
  readonly name?: unknown
  readonly arguments?: unknown
  readonly agent?: { readonly session?: { readonly id?: unknown } } | undefined
}

export type AttachmentPreExecNext = () => Promise<unknown>
export type AttachmentPreExecListener = (exec: AttachmentToolExec, next: AttachmentPreExecNext) => Promise<unknown>
export type AttachmentOn = (event: 'tools/pre-execute', listener: AttachmentPreExecListener) => () => void

/** 扁平审计载荷:account/ok 为 AccessAuditEvent 顶层字段,其余为 detail(plugin 的 attachmentAudit 转投)。 */
type AttachmentAuditFlat = Record<string, unknown>

const ATTACHMENT_ID_PATTERN = /^sha256:[a-f0-9]{64}$/
const MAX_AUDIT_PATH = 256

/** promptSession ALS:sessionController.prompt 期间携带会话 id(admitPromptContent 内嵌 base64 归属)。 */
const promptSessionScope = new AsyncLocalStorage<string>()

/** 在 promptSession 作用域内执行(导出供测试与潜在扩展使用)。 */
export function runWithPromptSession<T>(sessionId: string, run: () => T): T {
  return promptSessionScope.run(sessionId, run)
}

/** 当前异步链上的 promptSession(无则 undefined)。 */
export function activePromptSession(): string | undefined {
  return promptSessionScope.getStore()
}

function safeCall<T>(run: () => T, fallback: T): T {
  try {
    return run()
  } catch {
    return fallback
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function attachmentIdOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const raw = typeof value === 'string' ? value : undefined
  return raw !== undefined && ATTACHMENT_ID_PATTERN.test(raw) ? raw : undefined
}

function truncatePath(path: string): string {
  return path.length > MAX_AUDIT_PATH ? path.slice(0, MAX_AUDIT_PATH) : path
}

function accountRootFor(deps: AttachmentIsolationDeps, account: string): string {
  if (typeof deps.accountRootOf === 'function') return deps.accountRootOf(account)
  // 从 <DSH_HOME>/attachments/v1 反推 DSH_HOME 再拼默认 workspaces/<account>(plugin 总会显式传)
  const dshHome = dirname(dirname(deps.roots.store))
  return resolve(dshHome, 'workspaces', account)
}

function lookupOf(deps: AttachmentIsolationDeps): OwnershipLookup {
  return (objectId: string) => {
    // m-3:索引查询异常或返回非数组时按「未知/不可信」fail-closed,不得静默当作已知无主放行
    try {
      const owners = deps.store.attachmentOwners(objectId)
      if (!Array.isArray(owners)) return { owners: [], known: false }
      return { owners, known: true }
    } catch {
      return { owners: [], known: false }
    }
  }
}

function isAdminOf(deps: AttachmentIsolationDeps, ownerId: number): boolean {
  try {
    return deps.store.getUserById(ownerId)?.role === 'admin'
  } catch {
    return false
  }
}

function emitAudit(
  audit: (detail: AttachmentAuditFlat) => void,
  payload: {
    account?: string
    ok?: boolean
    decision: 'deny' | 'allow' | 'record-owner' | 'hide-path'
    admin?: boolean
    surface: 'tool' | 'rpc' | 'handle' | 'index' | 'host'
    tool?: string
    objectId?: string
    ownerAccounts?: readonly string[]
    path?: string
    reason?: AttachmentAccessReason
    sessionId?: string
    homeExpanded?: boolean
    cwdTarget?: boolean
  },
): void {
  const record: AttachmentAuditFlat = { decision: payload.decision, surface: payload.surface }
  if (payload.account !== undefined) record.account = payload.account
  if (payload.ok !== undefined) record.ok = payload.ok
  if (payload.admin !== undefined) record.admin = payload.admin
  if (payload.tool !== undefined) record.tool = payload.tool
  if (payload.objectId !== undefined) record.objectId = payload.objectId
  if (payload.ownerAccounts !== undefined) record.ownerAccounts = [...payload.ownerAccounts]
  if (payload.path !== undefined) record.path = truncatePath(payload.path)
  if (payload.reason !== undefined) record.reason = payload.reason
  if (payload.sessionId !== undefined) record.sessionId = payload.sessionId
  if (payload.homeExpanded === true) record.homeExpanded = true
  if (payload.cwdTarget === true) record.cwdTarget = true
  try {
    audit(record)
  } catch {
    /* 审计投递失败不得阻断工具/上传主路径 */
  }
}

// ─────────────────────────── 归属记录 ───────────────────────────

function recordOwner(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  attachmentId: string,
  kind: 'image' | 'file' | 'request-image',
  explicitSessionId?: string,
  name?: string | null,
): void {
  if (!ATTACHMENT_ID_PATTERN.test(attachmentId)) return
  try {
    const sessionId = nonEmptyString(explicitSessionId)
      ?? nonEmptyString(safeCall(() => deps.currentSessionId(), undefined))
      ?? nonEmptyString(activePromptSession())
    if (sessionId === undefined) return
    const ownerId = safeCall(() => deps.sessionOwner(sessionId), undefined)
    if (ownerId === undefined) return
    const account = safeCall(() => deps.accountOf(ownerId), undefined)
    if (account === undefined) return
    let ok = false
    try {
      ok = deps.store.recordAttachmentOwner({
        attachmentId,
        kind,
        account,
        sessionId,
        name: nonEmptyString(name) ?? null,
      })
    } catch {
      ok = false
    }
    if (!ok) {
      emitAudit(audit, {
        account,
        ok: false,
        decision: 'record-owner',
        surface: 'index',
        objectId: attachmentId,
        sessionId,
      })
    }
  } catch {
    /* 归属记录失败不得阻断上传/工具主路径 */
  }
}

/** 结果可能是 Promise/thenable 或同步值:保留返回值,完成后记录归属(不改变异常传播)。 */
function afterResult(result: unknown, onValue: (value: unknown) => void): unknown {
  if (
    result !== null
    && (typeof result === 'object' || typeof result === 'function')
    && typeof (result as { then?: unknown }).then === 'function'
  ) {
    return (result as PromiseLike<unknown>).then((value) => {
      try {
        onValue(value)
      } catch {
        /* 记录失败不影响返回值 */
      }
      return value
    })
  }
  try {
    onValue(result)
  } catch {
    /* 忽略 */
  }
  return result
}

interface RefInfo {
  readonly attachmentId: string
  readonly name: string | null
}

function refInfoOf(value: unknown): RefInfo | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const attachmentId = attachmentIdOf(record.attachmentId)
  if (attachmentId === undefined) return undefined
  const name = nonEmptyString(record.name) ?? null
  return { attachmentId, name }
}

// ─────────────────────────── 读工具/终端守卫 ───────────────────────────

function sessionIdOf(exec: AttachmentToolExec): string | undefined {
  const id = exec.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function resolveCaller(
  deps: AttachmentIsolationDeps,
  exec: AttachmentToolExec,
): { sessionId: string; ownerId: number; account: string; cwd: string } | undefined {
  const sessionId = sessionIdOf(exec)
  if (sessionId === undefined) return undefined
  let ownerId: number | undefined
  let account: string | undefined
  try {
    ownerId = deps.sessionOwner(sessionId)
    if (ownerId === undefined) return undefined
    account = deps.accountOf(ownerId)
  } catch {
    return undefined
  }
  if (account === undefined) return undefined
  let cwd = ''
  try {
    cwd = nonEmptyString(deps.cwdOf(sessionId)) ?? ''
  } catch {
    cwd = ''
  }
  return { sessionId, ownerId, account, cwd }
}

function absoluteFor(rawPath: string, cwd: string): string {
  return resolve(cwd === '' ? '/' : cwd, rawPath)
}

function classifySafe(rawPath: string, cwd: string, roots: AttachmentRoots): AttachmentPathVerdict {
  try {
    return classifyAttachmentPath(rawPath, cwd === '' ? '/' : cwd, roots)
  } catch {
    return { kind: 'suspicious', reason: 'unresolvable' }
  }
}

function decideReadTool(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  lookup: OwnershipLookup,
  exec: AttachmentToolExec,
  tool: string,
): { kind: 'deny'; reason: string } | undefined {
  const caller = resolveCaller(deps, exec)
  if (caller === undefined) return undefined
  const { sessionId, ownerId, account, cwd } = caller
  const isAdmin = isAdminOf(deps, ownerId)
  const paths = extractReadToolPaths(tool, exec.arguments)
  if (paths.length === 0) return undefined
  const scoped = ACCOUNT_SCOPED_TOOL_NAMES.includes(tool)
  const accountRoot = scoped ? accountRootFor(deps, account) : undefined
  const homeEnv = safeCall(() => deps.env.HOME, undefined)

  for (const item of paths) {
    const rawPath = item.path
    // B-2:与上游 fs-local 一致先展开 ~ / ~/（及 $HOME/）前缀,否则 `~/../<attachment-store>` 会被误判为库外放行
    const homeExpansion = expandHomePrefix(rawPath, homeEnv)
    const effectivePath = homeExpansion.path
    const absPath = absoluteFor(effectivePath, cwd)
    const verdict = classifySafe(effectivePath, cwd, deps.roots)
    const decision = attachmentPathDecision(account, absPath, { roots: deps.roots, lookup })
    const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
    const base = {
      tool,
      path: rawPath,
      sessionId,
      ...(homeExpansion.expanded ? { homeExpanded: true } : {}),
    }
    const auditAllowExpanded = (): void => {
      if (!homeExpansion.expanded) return
      emitAudit(audit, {
        account,
        ok: true,
        decision: 'allow',
        surface: 'tool',
        ...base,
        ...(objectId === undefined ? {} : { objectId }),
      })
    }

    if (isAdmin) {
      // O7:管理员不拦截;涉及附件的读取逐次写 allow+admin 审计(不采样)
      if (decision !== 'not-in-store' || scoped) {
        emitAudit(audit, {
          account,
          ok: true,
          decision: 'allow',
          admin: true,
          surface: 'tool',
          ...base,
          ...(objectId === undefined ? {} : { objectId }),
        })
      }
      continue
    }

    if (decision === 'own') {
      auditAllowExpanded()
      continue
    }
    if (decision === 'other' || decision === 'directory' || decision === 'lookup-failed') {
      const owners = objectId === undefined
        ? []
        : safeCall(() => {
          const list = deps.store.attachmentOwners(objectId)
          return Array.isArray(list) ? list : []
        }, [])
      const reason: AttachmentAccessReason = decision === 'lookup-failed'
        ? 'lookup-failed'
        : verdict.kind === 'suspicious'
          ? verdict.reason
          : decision === 'directory'
            ? 'unresolvable'
            : objectId === undefined
              ? 'unresolvable'
              : owners.length > 0
                ? 'other-account'
                : 'unresolvable'
      emitAudit(audit, {
        account,
        ok: false,
        decision: 'deny',
        surface: 'tool',
        ...base,
        ...(objectId === undefined ? {} : { objectId, ownerAccounts: owners }),
        reason,
      })
      return { kind: 'deny', reason: READ_DENY_REASON(tool) }
    }
    if (decision === 'unknown') {
      if (deps.config.unknownOwner === 'deny') {
        emitAudit(audit, {
          account,
          ok: false,
          decision: 'deny',
          surface: 'tool',
          ...base,
          ...(objectId === undefined ? {} : { objectId }),
          reason: 'unknown-owner',
        })
        return { kind: 'deny', reason: READ_DENY_REASON(tool) }
      }
      auditAllowExpanded()
      continue
    }
    // not-in-store:document_* / office_* / present 额外限制在账号目录内(架构设计师补充,81 §2.6)
    if (scoped && accountRoot !== undefined && !withinRoot(absPath, accountRoot)) {
      emitAudit(audit, {
        account,
        ok: false,
        decision: 'deny',
        surface: 'tool',
        ...base,
        reason: 'outside-account-root',
      })
      return { kind: 'deny', reason: ACCOUNT_ROOT_DENY_REASON(tool) }
    }
    auditAllowExpanded()
  }
  return undefined
}

function terminalCommandOf(tool: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  const field = tool === 'terminal_send' ? 'text' : 'command'
  const value = record[field]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** m-4: bash/pwsh 的 workdir 与 terminal_open 的 cwd(上游以 resolve(cwd, workdir) 为实际执行目录)。 */
function terminalCwdTargetOf(tool: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  if (tool === 'terminal_send') return undefined
  const record = args as Record<string, unknown>
  const field = tool === 'terminal_open' ? 'cwd' : 'workdir'
  const value = record[field]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** 词法路径是否位于附件库/缓存根内(不做 realpath;用于 workdir/cwd 进库预检)。 */
function lexicalInStore(path: string, roots: AttachmentRoots): boolean {
  let abs: string
  try {
    abs = resolve(isAbsolute(path) ? path : `/${path}`)
  } catch {
    return false
  }
  for (const root of [roots.store, roots.cache]) {
    if (typeof root !== 'string' || root === '') continue
    let resolvedRoot: string
    try {
      resolvedRoot = resolve(root)
    } catch {
      continue
    }
    const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`
    if (abs === resolvedRoot || abs.startsWith(prefix)) return true
  }
  return false
}

function decideTerminalTool(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  lookup: OwnershipLookup,
  exec: AttachmentToolExec,
  tool: string,
): { kind: 'deny'; reason: string } | undefined {
  if (!deps.config.interceptTerminal) return undefined
  const command = terminalCommandOf(tool, exec.arguments)
  const cwdTargetRaw = terminalCwdTargetOf(tool, exec.arguments)
  if (command === undefined && cwdTargetRaw === undefined) return undefined
  const caller = resolveCaller(deps, exec)
  if (caller === undefined) return undefined
  const { sessionId, ownerId, account, cwd } = caller
  const baseCwd = cwd === '' ? accountRootFor(deps, account) : cwd
  const homeEnv = safeCall(() => deps.env.HOME, undefined)
  const preHits: { readonly path: string; readonly cwdTarget: true }[] = []
  let effectiveCwd = baseCwd
  if (cwdTargetRaw !== undefined) {
    const expansion = expandHomePrefix(cwdTargetRaw, homeEnv)
    let resolvedTarget: string
    try {
      resolvedTarget = resolve(baseCwd, expansion.path)
    } catch {
      resolvedTarget = expansion.path
    }
    effectiveCwd = resolvedTarget
    // m-4: workdir/cwd 本身指向附件库(词法进库)即预置命中,即使没有命令(terminal_open)或命令不引用库路径
    const targetVerdict = classifySafe(resolvedTarget, '/', deps.roots)
    if (
      targetVerdict.kind === 'in-store'
      || lexicalInStore(resolvedTarget, deps.roots)
    ) {
      preHits.push({ path: resolvedTarget, cwdTarget: true })
    }
  }
  const commandHits = command === undefined
    ? []
    : (() => {
      try {
        return extractTerminalPaths(command, effectiveCwd, deps.env, deps.roots)
      } catch (error) {
        // fail-closed(评审 F4):无法解析命令或超出检查上限时拒绝并写审计
        const reason: AttachmentAccessReason = error instanceof TerminalLimitExceededError
          ? 'terminal-limit'
          : 'guard-error'
        emitAudit(audit, {
          account,
          ok: false,
          decision: 'deny',
          surface: 'tool',
          tool,
          sessionId,
          reason,
        })
        return undefined
      }
    })()
  if (command !== undefined && commandHits === undefined) {
    return { kind: 'deny', reason: TERMINAL_DENY_REASON(tool) }
  }
  const hits: readonly { readonly path: string; readonly cwdTarget?: boolean }[] = [
    ...preHits,
    ...(commandHits ?? []),
  ]
  if (hits.length === 0) return undefined
  const isAdmin = isAdminOf(deps, ownerId)

  for (const hit of hits) {
    const isCwdTarget = hit.cwdTarget === true
    const verdict = classifySafe(hit.path, effectiveCwd, deps.roots)
    const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
    const decision = attachmentPathDecision(account, hit.path, { roots: deps.roots, lookup })
    const base = {
      tool,
      path: hit.path,
      sessionId,
      ...(objectId === undefined ? {} : { objectId }),
      ...(isCwdTarget ? { cwdTarget: true } : {}),
    }
    if (isAdmin) {
      emitAudit(audit, { account, ok: true, decision: 'allow', admin: true, surface: 'tool', ...base })
      continue
    }
    // m-4: workdir/cwd 指向库内时即使为本人对象/目录也拒绝(避免以库目录为工作目录读写其他文件)
    if (decision === 'own' && !isCwdTarget) continue
    if (decision === 'unknown' && deps.config.unknownOwner === 'allow' && !isCwdTarget) continue
    const owners = objectId === undefined
      ? []
      : safeCall(() => {
        const list = deps.store.attachmentOwners(objectId)
        return Array.isArray(list) ? list : []
      }, [])
    const reason: AttachmentAccessReason = decision === 'lookup-failed'
      ? 'lookup-failed'
      : decision === 'directory'
        ? 'unresolvable'
        : verdict.kind === 'suspicious'
          ? verdict.reason
          : decision === 'unknown'
            ? 'unknown-owner'
            : decision === 'own'
              ? 'unresolvable'
              : objectId === undefined
                ? 'unresolvable'
                : 'other-account'
    emitAudit(audit, {
      account,
      ok: false,
      decision: 'deny',
      surface: 'tool',
      ...base,
      ...(owners.length > 0 ? { ownerAccounts: owners } : {}),
      reason,
    })
    return { kind: 'deny', reason: TERMINAL_DENY_REASON(tool) }
  }
  return undefined
}

/**
 * 仅安装 `tools/pre-execute` 监听(不依赖 attachments/fileUploads 服务实例,
 * plugin 可在服务就绪前先注册以保证先于 installToolClamp 运行)。
 */
export function installAttachmentToolGuard(
  deps: AttachmentIsolationDeps,
  on: AttachmentOn,
  audit: (detail: AttachmentAuditFlat) => void,
): () => void {
  if (!deps.config.enabled) return () => {}
  if (typeof on !== 'function') return () => {}
  const lookup = lookupOf(deps)
  return on('tools/pre-execute', async (exec, next) => {
    let tool = ''
    try {
      tool = typeof exec.name === 'string' ? exec.name : ''
      if (READ_TOOL_NAMES.includes(tool)) {
        const deny = decideReadTool(deps, audit, lookup, exec, tool)
        if (deny !== undefined) return deny
      } else if (TERMINAL_TOOL_NAMES.includes(tool)) {
        const deny = decideTerminalTool(deps, audit, lookup, exec, tool)
        if (deny !== undefined) return deny
      }
    } catch {
      // fail-closed(评审 F4):白名单工具守卫内部异常一律拒绝并写审计;非白名单工具仍放行
      if (READ_TOOL_NAMES.includes(tool) || TERMINAL_TOOL_NAMES.includes(tool)) {
        const caller = safeCall(() => resolveCaller(deps, exec), undefined)
        const sessionId = sessionIdOf(exec)
        emitAudit(audit, {
          ...(caller === undefined ? {} : { account: caller.account }),
          ok: false,
          decision: 'deny',
          surface: 'tool',
          tool,
          ...(sessionId === undefined ? {} : { sessionId }),
          reason: 'guard-error',
        })
        return {
          kind: 'deny',
          reason: READ_TOOL_NAMES.includes(tool) ? READ_DENY_REASON(tool) : TERMINAL_DENY_REASON(tool),
        }
      }
    }
    return next()
  })
}

// ─────────────────────────── 服务方法包装 ───────────────────────────

interface WrapSlot {
  readonly slots: Record<string, unknown>
  readonly service: unknown
  readonly restores: Array<() => void>
  readonly wrapped: string[]
  readonly skipped: string[]
}

/**
 * 解包 Cordis 服务代理(traceable Proxy)到原始实例(评审 B1)。
 * `ctx.reflect.get` 返回的代理对函数属性每次读取都生成新的 shadow 方法,
 * 只有原始实例上的读取/赋值/比较才能稳定对应;普通对象无该符号时原样返回。
 */
export function rawServiceOf(service: unknown): Record<string, unknown> {
  let raw: unknown
  try {
    raw = Reflect.get(service as object, Symbol.for('cordis.original'))
  } catch {
    raw = undefined
  }
  if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
    return raw as Record<string, unknown>
  }
  return service as Record<string, unknown>
}

function installWrapped(
  slot: WrapSlot,
  method: string,
  build: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
  logger?: AttachmentGuardLogger,
): boolean {
  const original = slot.slots[method]
  if (typeof original !== 'function') {
    slot.skipped.push(method)
    try {
      logger?.warn(`[access] attachment-isolation: 服务方法缺失，跳过包装: ${method}`)
    } catch { /* ignore */ }
    return false
  }
  const fn = original as (...args: unknown[]) => unknown
  const wrapped = build(fn)
  try {
    slot.slots[method] = wrapped
  } catch {
    slot.skipped.push(method)
    try {
      logger?.warn(`[access] attachment-isolation: 服务方法不可写，跳过包装: ${method}`)
    } catch { /* ignore */ }
    return false
  }
  slot.wrapped.push(method)
  slot.restores.push(() => {
    if (slot.slots[method] === wrapped) slot.slots[method] = fn
  })
  return true
}

function wrapAttachmentStore(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const recordRef = (value: unknown, kind: 'image' | 'file' | 'request-image', explicitSessionId?: string) => {
    const info = refInfoOf(value)
    if (info === undefined) return
    recordOwner(deps, audit, info.attachmentId, kind, explicitSessionId, info.name)
  }

  installWrapped(record, 'saveImage', original => function (this: unknown, ...args: unknown[]) {
    return afterResult(original.apply(this, args), (value) => { recordRef(value, 'image') })
  }, deps.logger)

  installWrapped(record, 'saveImages', original => function (this: unknown, ...args: unknown[]) {
    return afterResult(original.apply(this, args), (value) => {
      if (Array.isArray(value)) for (const item of value) recordRef(item, 'image')
    })
  }, deps.logger)

  installWrapped(record, 'saveFile', original => function (this: unknown, ...args: unknown[]) {
    return afterResult(original.apply(this, args), (value) => { recordRef(value, 'file') })
  }, deps.logger)

  installWrapped(record, 'saveFileStream', original => function (this: unknown, ...args: unknown[]) {
    return afterResult(original.apply(this, args), (value) => { recordRef(value, 'file') })
  }, deps.logger)

  installWrapped(record, 'readImageRequest', original => function (this: unknown, ...args: unknown[]) {
    return afterResult(original.apply(this, args), (value) => {
      if (value === null || typeof value !== 'object') return
      const shape = value as { variantId?: unknown; attachment?: unknown }
      const variantId = attachmentIdOf(shape.variantId)
      if (variantId === undefined) return
      const name = shape.attachment !== null && typeof shape.attachment === 'object'
        ? nonEmptyString((shape.attachment as { name?: unknown }).name) ?? null
        : null
      recordOwner(deps, audit, variantId, 'request-image', undefined, name)
    })
  }, deps.logger)

  const wrapHostPath = (method: 'fileHostPath' | 'imageHostPath'): void => {
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      if (!deps.config.hideForeignHandlePaths) return original.apply(this, args)
      const info = refInfoOf(args[0])
      if (info === undefined) return original.apply(this, args)
      const sessionId = nonEmptyString(safeCall(() => deps.currentSessionId(), undefined))
        ?? nonEmptyString(activePromptSession())
      if (sessionId === undefined) return original.apply(this, args)
      const ownerId = safeCall(() => deps.sessionOwner(sessionId), undefined)
      if (ownerId === undefined) return original.apply(this, args)
      const account = safeCall(() => deps.accountOf(ownerId), undefined)
      if (account === undefined) return original.apply(this, args)
      const value = original.apply(this, args)
      if (isAdminOf(deps, ownerId)) {
        emitAudit(audit, {
          account,
          ok: true,
          decision: 'allow',
          admin: true,
          surface: 'handle',
          objectId: info.attachmentId,
          sessionId,
        })
        return value
      }
      // 79 叠加(§3.5):原包装若返回账号根内工作区副本(不在库 root 内)直接放行
      if (typeof value === 'string' && isWorkspaceCopyPath(value, deps.roots, accountRootFor(deps, account))) {
        return value
      }
      let owns = false
      try {
        owns = deps.store.accountOwnsAttachment(account, info.attachmentId)
      } catch {
        owns = false
      }
      return owns ? value : undefined
    }, deps.logger)
  }
  wrapHostPath('fileHostPath')
  wrapHostPath('imageHostPath')
}

function isWorkspaceCopyPath(path: string, roots: AttachmentRoots, accountRoot: string): boolean {
  try {
    if (!withinRoot(path, accountRoot)) return false
    return classifyAttachmentPath(path, '/', roots).kind === 'not-in-store'
  } catch {
    return false
  }
}

function uploadSessionIdOf(method: string, args: unknown[]): string | undefined {
  if (method === 'upload') {
    const agent = args[0] as { session?: { id?: unknown } } | null | undefined
    const request = args[1] as { sessionId?: unknown } | null | undefined
    return nonEmptyString(agent?.session?.id) ?? nonEmptyString(request?.sessionId)
  }
  const request = args[0] as { sessionId?: unknown } | null | undefined
  return nonEmptyString(request?.sessionId)
}

function wrapFileUploads(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const wrapUpload = (method: 'upload' | 'uploadStream' | 'uploadImageStream', kind: 'file' | 'image'): void => {
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const explicitSessionId = uploadSessionIdOf(method, args)
      return afterResult(original.apply(this, args), (value) => {
        if (value === null || typeof value !== 'object') return
        const direct = refInfoOf(value)
        // upload → {receiptId, file}；uploadStream → {receiptId, file}（FileUploadValue，上游 rc.2 L127-140）；
        // uploadImageStream → {receiptId, image}。同时兼容直接 ref 形态。
        const shape = value as { file?: unknown; image?: unknown }
        const item = direct !== undefined
          ? value
          : method === 'uploadImageStream'
            ? (shape.image ?? shape.file)
            : (shape.file ?? shape.image)
        const info = refInfoOf(item)
        if (info === undefined) return
        recordOwner(deps, audit, info.attachmentId, kind, explicitSessionId, info.name)
      })
    }, deps.logger)
  }
  wrapUpload('upload', 'file')
  wrapUpload('uploadStream', 'file')
  wrapUpload('uploadImageStream', 'image')
}

// ─────────────────────────── 宿主服务包装(B-1) ───────────────────────────

interface HostInvocationLike {
  readonly principal?: { readonly kind?: string; readonly userId?: number }
  readonly peer?: { readonly principal?: { readonly kind?: string; readonly userId?: number } }
}

function hostInvocationOf(holder: unknown, fallback: unknown): HostInvocationLike | undefined {
  const fromCallSite = (holder as { ctx?: { invocation?: HostInvocationLike } } | undefined)?.ctx?.invocation
  if (fromCallSite !== undefined) return fromCallSite
  return (fallback as { ctx?: { invocation?: HostInvocationLike } } | undefined)?.ctx?.invocation
}

function hostPrincipalOf(holder: unknown, fallback: unknown): { readonly kind?: string; readonly userId?: number } | undefined {
  const invocation = hostInvocationOf(holder, fallback)
  return invocation?.peer?.principal ?? invocation?.principal
}

function hostDeniedError(message: string, details: Record<string, unknown> = {}): Error {
  const error = new Error(message) as Error & { code: string; details: Record<string, unknown>; name: string }
  error.name = 'RemoteError'
  error.code = 'tenant/denied'
  error.details = details
  return error
}

const HOST_DENY_REASON = '该路径不可访问：不在你允许访问的目录内，或属于受保护的附件存储；请使用本人工作区内的文件，或通过上传接口重新上传'

function tenantRootFor(deps: AttachmentIsolationDeps, account: string): string {
  if (typeof deps.tenantRoot === 'string' && deps.tenantRoot !== '') return resolve(deps.tenantRoot)
  if (typeof deps.accountRootOf === 'function') {
    try {
      return dirname(resolve(deps.accountRootOf(account)))
    } catch {
      /* 回退 roots 反推 */
    }
  }
  // 从 <DSH_HOME>/attachments/v1 反推 <DSH_HOME>/workspaces(与 accountRootFor 缺省一致)
  return resolve(dirname(dirname(deps.roots.store)), 'workspaces')
}

function workspaceRootsOf(deps: AttachmentIsolationDeps, userId: number): readonly string[] {
  if (typeof deps.workspaceRootsOfOwner !== 'function') return []
  try {
    const roots = deps.workspaceRootsOfOwner(userId)
    return Array.isArray(roots) ? roots.filter((root): root is string => typeof root === 'string' && root !== '') : []
  } catch {
    return []
  }
}

function withinTenantRoots(deps: AttachmentIsolationDeps, userId: number, account: string, target: string): boolean {
  if (withinRoot(target, accountRootFor(deps, account))) return true
  if (withinRoot(target, tenantRootFor(deps, account))) {
    // 租户根下仅允许本人账号目录(防止跨账号目录直读)
    const accountRoot = accountRootFor(deps, account)
    if (withinRoot(target, accountRoot)) return true
  }
  for (const root of workspaceRootsOf(deps, userId)) {
    if (withinRoot(target, root)) return true
  }
  return false
}

function hostAccountOf(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  holder: unknown,
  fallback: unknown,
  tool: string,
): { readonly product: false } | { readonly product: true; readonly userId: number; readonly account: string } {
  const principal = hostPrincipalOf(holder, fallback)
  if (principal?.kind !== 'eterna-user') return { product: false }
  const userId = typeof principal.userId === 'number' ? principal.userId : undefined
  const account = userId === undefined ? undefined : safeCall(() => deps.accountOf(userId), undefined)
  if (userId === undefined || account === undefined) {
    // fail-closed:身份不完整的产品调用一律拒绝
    emitAudit(audit, {
      ...(account === undefined ? {} : { account }),
      ok: false,
      decision: 'deny',
      surface: 'host',
      tool,
      reason: 'unresolvable',
    })
    throw hostDeniedError(HOST_DENY_REASON, { tool, reason: 'unresolvable' })
  }
  return { product: true, userId, account }
}

function hostOwnersOf(deps: AttachmentIsolationDeps, objectId: string): readonly string[] {
  return safeCall(() => {
    const list = deps.store.attachmentOwners(objectId)
    return Array.isArray(list) ? list : []
  }, [])
}

function resolveHostTarget(raw: unknown, baseRoot: string, home: string | undefined): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  const expanded = expandHomePrefix(raw, home).path
  try {
    return resolve(baseRoot === '' ? '/' : baseRoot, expanded)
  } catch {
    return undefined
  }
}

/** 上游 readBytes(baseFile 相对解析)路径约束:相对、不以 / 开头、无 scheme、无 NUL。 */
function isUpstreamRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\')) return false
  if (path.includes('\0')) return false
  return !/^[a-z][a-z\d+.-]*:/iu.test(path)
}

function wrapWorkspaceFiles(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const wrap = (method: 'read' | 'readBytes' | 'stat'): void => {
    const tool = `workspaceFiles.${method}`
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const caller = hostAccountOf(deps, audit, this, record.service, tool)
      if (!caller.product) return original.apply(this, args)
      // 宿主服务按调用方 workspaceRoot 解析相对路径;必须用同一规则复核最终目标(B-1)
      const scope = args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])
        ? args[0] as { workspaceRoot?: unknown }
        : undefined
      const workspaceRoot = typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''
      const home = safeCall(() => deps.env.HOME, undefined)
      const baseRoot = workspaceRoot === '' ? '/' : workspaceRoot
      const resolveTarget = (raw: unknown): string | undefined => resolveHostTarget(raw, baseRoot, home)
      const targets: string[] = []
      if (method === 'readBytes') {
        const options = args[2] !== null && typeof args[2] === 'object' && !Array.isArray(args[2])
          ? args[2] as { baseFile?: unknown }
          : undefined
        const baseFile = typeof options?.baseFile === 'string' && options.baseFile !== '' ? options.baseFile : undefined
        const pathArg = args[1]
        if (baseFile !== undefined) {
          const baseTarget = resolveTarget(baseFile)
          if (baseTarget !== undefined) targets.push(baseTarget)
          if (typeof pathArg === 'string' && pathArg !== '') {
            if (baseTarget !== undefined && isUpstreamRelativePath(pathArg)) {
              const resolved = resolve(dirname(baseTarget), pathArg)
              if (!targets.includes(resolved)) targets.push(resolved)
            } else {
              const direct = resolveTarget(pathArg)
              if (direct !== undefined && !targets.includes(direct)) targets.push(direct)
            }
          }
        } else {
          const direct = resolveTarget(pathArg)
          if (direct !== undefined) targets.push(direct)
        }
      } else {
        const direct = resolveTarget(args[1])
        if (direct !== undefined) targets.push(direct)
      }
      const isAdmin = isAdminOf(deps, caller.userId)
      for (const target of targets) {
        const verdict = classifySafe(target, '/', deps.roots)
        const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
        if (verdict.kind !== 'not-in-store') {
          if (isAdmin) {
            emitAudit(audit, {
              account: caller.account,
              ok: true,
              decision: 'allow',
              admin: true,
              surface: 'host',
              tool,
              path: target,
              ...(objectId === undefined ? {} : { objectId }),
            })
            continue
          }
          const reason: AttachmentAccessReason = verdict.kind === 'in-store'
            ? 'attachment-store'
            : verdict.reason
          const owners = objectId === undefined ? [] : hostOwnersOf(deps, objectId)
          emitAudit(audit, {
            account: caller.account,
            ok: false,
            decision: 'deny',
            surface: 'host',
            tool,
            path: target,
            ...(objectId === undefined ? {} : { objectId }),
            ...(owners.length > 0 ? { ownerAccounts: owners } : {}),
            reason,
          })
          throw hostDeniedError(HOST_DENY_REASON, { tool, reason, target })
        }
        if (withinTenantRoots(deps, caller.userId, caller.account, target)) continue
        if (isAdmin) continue
        emitAudit(audit, {
          account: caller.account,
          ok: false,
          decision: 'deny',
          surface: 'host',
          tool,
          path: target,
          reason: 'outside-tenant',
        })
        throw hostDeniedError(HOST_DENY_REASON, { tool, reason: 'outside-tenant', target })
      }
      return original.apply(this, args)
    }, deps.logger)
  }
  wrap('read')
  wrap('readBytes')
  wrap('stat')
}

function wrapOfficeKit(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const tool = 'officeKit.render'
  installWrapped(record, 'render', original => function (this: unknown, ...args: unknown[]) {
    const caller = hostAccountOf(deps, audit, this, record.service, tool)
    if (!caller.product) return original.apply(this, args)
    const path = args[1]
    const pathRecord = typeof path === 'string' ? { path } : {}
    if (!isAdminOf(deps, caller.userId)) {
      // officeKit.render 内部经 workspaceFiles 读任意绝对路径并渲染 PDF,仅 admin 放行
      emitAudit(audit, {
        account: caller.account,
        ok: false,
        decision: 'deny',
        surface: 'host',
        tool,
        ...pathRecord,
        reason: 'admin-only',
      })
      throw hostDeniedError(HOST_DENY_REASON, { tool, reason: 'admin-only' })
    }
    emitAudit(audit, {
      account: caller.account,
      ok: true,
      decision: 'allow',
      admin: true,
      surface: 'host',
      tool,
      ...pathRecord,
    })
    return original.apply(this, args)
  }, deps.logger)
}

function desktopPathOf(args: readonly unknown[]): string | undefined {
  const first = args[0]
  if (typeof first === 'string' && first !== '') return first
  if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
    const path = (first as { path?: unknown }).path
    if (typeof path === 'string' && path !== '') return path
  }
  return undefined
}

function wrapDesktopFiles(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const wrap = (method: 'canOpen' | 'open' | 'applications'): void => {
    const tool = `desktopFiles.${method}`
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const caller = hostAccountOf(deps, audit, this, record.service, tool)
      if (!caller.product) return original.apply(this, args)
      if (!isAdminOf(deps, caller.userId)) {
        const path = desktopPathOf(args)
        emitAudit(audit, {
          account: caller.account,
          ok: false,
          decision: 'deny',
          surface: 'host',
          tool,
          ...(path === undefined ? {} : { path }),
          reason: 'admin-only',
        })
        throw hostDeniedError(HOST_DENY_REASON, { tool, reason: 'admin-only' })
      }
      return original.apply(this, args)
    }, deps.logger)
  }
  wrap('canOpen')
  wrap('open')
  wrap('applications')
}

/**
 * 仅包装 AttachmentStore/FileUploads/宿主服务实例(plugin 在服务就绪后惰性调用)。
 * 未提供对应服务时跳过;方法缺失记录告警并继续其余包装。返回还原闭包与包装清单。
 */
export function installAttachmentServiceWraps(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
): { dispose: () => void; wrapped: readonly string[]; skipped: readonly string[] } {
  const restores: Array<() => void> = []
  const wrapped: string[] = []
  const skipped: string[] = []
  if (!deps.config.enabled) {
    return { dispose: () => {}, wrapped, skipped }
  }
  const makeSlot = (service: unknown): WrapSlot => ({
    slots: rawServiceOf(service),
    service,
    restores,
    wrapped,
    skipped,
  })
  if (deps.attachments !== undefined) {
    wrapAttachmentStore(deps, audit, makeSlot(deps.attachments))
  }
  if (deps.fileUploads !== undefined) {
    wrapFileUploads(deps, audit, makeSlot(deps.fileUploads))
  }
  if (deps.workspaceFiles !== undefined) {
    wrapWorkspaceFiles(deps, audit, makeSlot(deps.workspaceFiles))
  }
  if (deps.officeKit !== undefined) {
    wrapOfficeKit(deps, audit, makeSlot(deps.officeKit))
  }
  if (deps.desktopFiles !== undefined) {
    wrapDesktopFiles(deps, audit, makeSlot(deps.desktopFiles))
  }
  return {
    wrapped,
    skipped,
    dispose: () => {
      for (const restore of restores.reverse()) restore()
      restores.length = 0
    },
  }
}

// ─────────────────────────── 按实例包装管理(M-1) ───────────────────────────

export type AttachmentWrapServiceKey =
  | 'attachments'
  | 'fileUploads'
  | 'workspaceFiles'
  | 'officeKit'
  | 'desktopFiles'

export const ATTACHMENT_WRAP_SERVICE_KEYS: readonly AttachmentWrapServiceKey[] = [
  'attachments',
  'fileUploads',
  'workspaceFiles',
  'officeKit',
  'desktopFiles',
]

export interface AttachmentWrapSyncResult {
  readonly changed: boolean
  readonly wrapped: readonly string[]
  readonly skipped: readonly string[]
  readonly wrappedInstances: readonly string[]
  readonly disposedOld: boolean
}

export interface AttachmentWrapManager {
  /**
   * 对齐当前服务实例:实例未变跳过;实例变更(含 reload/启停后 Cordis 生成新实例)
   * 先调用旧包装 dispose 再对新实例安装包装,避免布尔标志导致新实例裸奔(M-1)。
   */
  sync(
    deps: AttachmentIsolationDeps,
    audit: (detail: AttachmentAuditFlat) => void,
    logger?: AttachmentGuardLogger,
  ): AttachmentWrapSyncResult
  dispose(): void
  instances(): ReadonlyMap<AttachmentWrapServiceKey, unknown>
}

function singleServiceDeps(
  deps: AttachmentIsolationDeps,
  key: AttachmentWrapServiceKey,
  service: unknown,
): AttachmentIsolationDeps {
  const scoped: Record<string, unknown> = { ...deps }
  for (const other of ATTACHMENT_WRAP_SERVICE_KEYS) {
    scoped[other] = other === key ? service : undefined
  }
  return scoped as unknown as AttachmentIsolationDeps
}

export function createAttachmentWrapManager(
  serviceKeys: readonly AttachmentWrapServiceKey[] = ATTACHMENT_WRAP_SERVICE_KEYS,
): AttachmentWrapManager {
  const records = new Map<AttachmentWrapServiceKey, { raw: unknown; dispose: () => void }>()

  const disposeOne = (key: AttachmentWrapServiceKey): boolean => {
    const existing = records.get(key)
    if (existing === undefined) return false
    records.delete(key)
    try {
      existing.dispose()
    } catch {
      /* dispose 不得阻断重装 */
    }
    return true
  }

  return {
    sync(deps, audit, logger) {
      const wrapped: string[] = []
      const skipped: string[] = []
      const wrappedInstances: string[] = []
      let changed = false
      let disposedOld = false
      for (const key of serviceKeys) {
        const service = deps[key]
        const raw = service === undefined ? undefined : rawServiceOf(service)
        const existing = records.get(key)
        if (existing !== undefined && existing.raw === raw) continue
        if (existing !== undefined) {
          if (disposeOne(key)) disposedOld = true
          changed = true
        }
        if (raw === undefined) continue
        const install = installAttachmentServiceWraps(singleServiceDeps(deps, key, service), audit)
        records.set(key, { raw, dispose: install.dispose })
        const names = install.wrapped.map(name => `${key}.${name}`)
        wrapped.push(...names)
        wrappedInstances.push(key)
        skipped.push(...install.skipped.map(name => `${key}.${name}`))
        changed = true
        try {
          logger?.info?.(`[access] attachment-isolation: wrapped ${key} (${names.join(',') || 'none'})`)
        } catch { /* 日志失败不影响包装 */ }
      }
      return { changed, wrapped, skipped, wrappedInstances, disposedOld }
    },
    dispose() {
      for (const key of [...records.keys()]) disposeOne(key)
    },
    instances() {
      const map = new Map<AttachmentWrapServiceKey, unknown>()
      for (const [key, value] of records) map.set(key, value.raw)
      return map
    },
  }
}

/** 组合安装(82 §3.3 契约入口):工具监听 + 当前传入服务实例的包装。 */
export function installAttachmentIsolation(
  deps: AttachmentIsolationDeps,
  on: AttachmentOn,
  audit: (detail: AttachmentAuditFlat) => void,
): () => void {
  if (!deps.config.enabled) return () => {}
  const offGuard = installAttachmentToolGuard(deps, on, audit)
  const wraps = installAttachmentServiceWraps(deps, audit)
  return () => {
    wraps.dispose()
    offGuard()
  }
}

// ─────────────────────────── promptSession ALS 包装 ───────────────────────────

export interface PromptSessionScopeInstall {
  readonly dispose: () => void
  readonly wrapped: readonly string[]
}

export interface SessionScopeMethodBinding {
  readonly method: string
  readonly sessionIdOf: (args: readonly unknown[]) => string | undefined
}

function requestObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function promptRequestSessionId(request: unknown): string | undefined {
  return nonEmptyString(requestObject(request)?.sessionId)
}

/** commands.execute(agent, line, ...) → agent.session.id(M-2)。 */
function agentSessionId(agent: unknown): string | undefined {
  const record = requestObject(agent)
  if (record === undefined) return undefined
  const session = requestObject(record.session)
  return nonEmptyString(session?.id) ?? nonEmptyString(record.sessionId)
}

/** subagents.prompt(request, signal) → request.childSessionId(M-2)。 */
function subagentsPromptSessionId(request: unknown): string | undefined {
  return nonEmptyString(requestObject(request)?.childSessionId)
}

export const SESSION_SCOPE_BINDINGS: Readonly<Record<SessionScopeServiceKey, readonly SessionScopeMethodBinding[]>> = {
  sessionController: [{ method: 'prompt', sessionIdOf: args => promptRequestSessionId(args[0]) }],
  commands: [{ method: 'execute', sessionIdOf: args => agentSessionId(args[0]) }],
  subagents: [{ method: 'prompt', sessionIdOf: args => subagentsPromptSessionId(args[0]) }],
}

/**
 * 在服务的一组方法上安装 promptSession ALS 作用域(按方法名取会话 id)。
 * 方法缺席或不可写跳过;全部缺席返回 undefined。dispose 校验 `=== wrapped` 后还原。
 */
export function installSessionScopes(
  service: unknown,
  bindings: readonly SessionScopeMethodBinding[],
): PromptSessionScopeInstall | undefined {
  if (service === undefined || service === null) return undefined
  const slots = rawServiceOf(service)
  const restores: Array<() => void> = []
  const wrappedNames: string[] = []
  for (const binding of bindings) {
    const original = slots[binding.method]
    if (typeof original !== 'function') continue
    const fn = original as (...args: unknown[]) => unknown
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const sessionId = binding.sessionIdOf(args)
      if (sessionId === undefined) return fn.apply(this, args)
      return promptSessionScope.run(sessionId, () => fn.apply(this, args))
    }
    try {
      slots[binding.method] = wrapped
    } catch {
      continue
    }
    wrappedNames.push(binding.method)
    restores.push(() => {
      if (slots[binding.method] === wrapped) slots[binding.method] = fn
    })
  }
  if (wrappedNames.length === 0) return undefined
  return {
    wrapped: wrappedNames,
    dispose: () => {
      for (const restore of restores.reverse()) restore()
      restores.length = 0
    },
  }
}

/**
 * 包装 `sessionController.prompt(request, signal)`:调用期间设置 promptSession ALS,
 * 供 `admitPromptContent` 内嵌 base64 的 saveFile/saveImages 记录归属(82 §3.3/§9 第 7 条)。
 * 服务/方法缺席或不可写返回 undefined(调用方跳过并记录,不阻断 boot)。
 */
export function installPromptSessionScope(
  service: PromptSessionServiceFace | null | undefined,
): PromptSessionScopeInstall | undefined {
  return installSessionScopes(service, SESSION_SCOPE_BINDINGS.sessionController)
}

export type SessionScopeServiceKey = 'sessionController' | 'commands' | 'subagents'

export const SESSION_SCOPE_SERVICE_KEYS: readonly SessionScopeServiceKey[] = [
  'sessionController',
  'commands',
  'subagents',
]

export interface SessionScopeSyncResult {
  readonly changed: boolean
  readonly wrapped: readonly string[]
  readonly skipped: readonly string[]
  readonly disposedOld: boolean
}

export interface SessionScopeManager {
  sync(
    services: Partial<Record<SessionScopeServiceKey, unknown>>,
    logger?: AttachmentGuardLogger,
  ): SessionScopeSyncResult
  dispose(): void
  instances(): ReadonlyMap<SessionScopeServiceKey, unknown>
}

/**
 * 按服务原始实例跟踪 promptSession 作用域包装(M-1/M-2):
 * sessionController.prompt、commands.execute、subagents.prompt 在 reload/启停换实例后
 * 自动解旧包并重新包装;遗漏方法记入 skipped 并告警。
 */
export function createSessionScopeManager(
  keys: readonly SessionScopeServiceKey[] = SESSION_SCOPE_SERVICE_KEYS,
): SessionScopeManager {
  const records = new Map<SessionScopeServiceKey, { raw: unknown; dispose: () => void }>()
  const disposeOne = (key: SessionScopeServiceKey): boolean => {
    const existing = records.get(key)
    if (existing === undefined) return false
    records.delete(key)
    try {
      existing.dispose()
    } catch {
      /* dispose 不得阻断重装 */
    }
    return true
  }
  return {
    sync(services, logger) {
      const wrapped: string[] = []
      const skipped: string[] = []
      let changed = false
      let disposedOld = false
      for (const key of keys) {
        const service = services[key]
        const raw = service === undefined ? undefined : rawServiceOf(service)
        const existing = records.get(key)
        if (existing !== undefined && existing.raw === raw) continue
        if (existing !== undefined) {
          if (disposeOne(key)) disposedOld = true
          changed = true
        }
        if (raw === undefined) continue
        const bindings = SESSION_SCOPE_BINDINGS[key]
        const present = bindings.filter(binding => typeof raw[binding.method] === 'function')
        const missing = bindings.filter(binding => typeof raw[binding.method] !== 'function')
        for (const binding of missing) {
          const label = `${key}.${binding.method}`
          skipped.push(label)
          try {
            logger?.warn(`[access] attachment-isolation: 服务方法缺失或不可写，跳过会话作用域包装: ${label}`)
          } catch { /* ignore */ }
        }
        const install = present.length === 0 ? undefined : installSessionScopes(service, present)
        if (present.length > 0 && install === undefined) {
          for (const binding of present) {
            const label = `${key}.${binding.method}`
            skipped.push(label)
            try {
              logger?.warn(`[access] attachment-isolation: 服务方法不可写，跳过会话作用域包装: ${label}`)
            } catch { /* ignore */ }
          }
        }
        records.set(key, { raw, dispose: install?.dispose ?? (() => {}) })
        if (install !== undefined) {
          const names = install.wrapped.map(method => `${key}.${method}`)
          wrapped.push(...names)
          try {
            logger?.info?.(`[access] attachment-isolation: session scope wrapped ${key} (${names.join(',')})`)
          } catch { /* 日志失败不影响包装 */ }
        }
        changed = true
      }
      return { changed, wrapped, skipped, disposedOld }
    },
    dispose() {
      for (const key of [...records.keys()]) disposeOne(key)
    },
    instances() {
      const map = new Map<SessionScopeServiceKey, unknown>()
      for (const [key, value] of records) map.set(key, value.raw)
      return map
    },
  }
}
