import type { AccessAuditEvent } from './audit.ts'
import { mirrorToWorkspace, resolveCopyPath, isRegularFileNonSymlinkWithinAccount, type MirrorEnv } from './attachment-workspace.ts'
/**
 * 81/82 全局附件库读面租户隔离:守卫与包装装配(不修改上游源码)。
 *
 * 覆盖面(第三轮同步:m-11):
 * 1. `tools/pre-execute` 读工具守卫(白名单: read/read_image/glob/grep/document_* / office_* / present):
 *    以**物理路径**(realpath,保留 `..` 拼写)判定附件库归属;仅对上游会展开 `~` 的工具展开
 *    `~`/`~/`(glob/grep 原样交 rg;`$HOME`/`${HOME}` 一律不展开)。他人/目录拒绝,无归属按
 *    `unknownOwner` 配置;document_* / office_* / present 的非库路径须在账号目录内
 *    (validatedUserRoot + 物理 withinRoot),界外拒绝并写审计。
 * 2. `tools/pre-execute` 终端字面量拦截(bash/pwsh/terminal_send/terminal_open;尽力而为,
 *    非安全边界):引号/转义感知 tokenizer、续行连接、物理 classify、workdir/cwd 预检。
 * 3. AttachmentStore 方法包装:saveImage/saveImages/saveFile/saveFileStream/readImageRequest
 *    记录归属(来源优先级:显式会话 → currentInitiator → promptSession ALS);
 *    fileHostPath/imageHostPath 对非本账号引用返回 undefined(句柄隐藏)。
 * 4. FileUploads.upload/uploadStream/uploadImageStream 包装:用显式会话记录归属。
 * 5. 会话作用域包装(SESSION_SCOPE_BINDINGS 三入口):sessionController.prompt、
 *    commands.execute、subagents.prompt 设置 promptSession ALS,供 admitPromptContent /
 *    命令内嵌 base64 的 saveFile/saveImages 归属记录使用。
 * 6. 宿主服务包装(per-user Peer,物理路径校验 + 租户边界):WorkspaceFiles
 *    read/readBytes/stat/list/changes、OfficeKit.render、DesktopFiles canOpen/open/applications;
 *    admin 每次产品调用写 allow+admin 审计,非 admin 库内一律拒绝、越租户拒绝。
 * 装配按原始服务实例经 AttachmentWrapManager / SessionScopeManager 跟踪 reload 换实例
 * (dispose 旧包装后对新实例重装),并保留 `Symbol.for('cordis.original')` 解包(评审 B1)。
 *
 * O7 默认值:管理员不拦截,但读工具/终端/宿主服务每次涉及附件或宿主调用写
 * `decision:'allow', admin:true` 审计(不采样);无会话/无账号的系统内部调用不拦截、不写审计。
 * O8:所有拒绝、归属记录写入失败写审计;普通放行不记、不采样;句柄隐藏默认不记。
 *
 * 所有包装保存原函数 → 替换 → dispose 时校验 `=== wrapped` 再恢复,保留 this 与参数透传。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, isAbsolute, posix, resolve, sep, win32 } from 'node:path'
import { validatedUserRoot } from './account-root.ts'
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
import { resolvePhysicalTarget, withinRoot } from './within-root.ts'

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
  list?: (...args: unknown[]) => unknown
  changes?: (...args: unknown[]) => unknown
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
  readonly workspaceMirror?: {
    readonly env: MirrorEnv
    readonly identityOf?: (userId: number, account: string) => { uid: number; gid: number } | undefined
    readonly audit: (event: AccessAuditEvent) => void
  }
  readonly store: UserStore
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
  readonly roots: AttachmentRoots
  readonly cwdOf: (sessionId: string) => string | undefined
  readonly currentSessionId: () => string | undefined
  readonly env: { DSH_HOME?: string; HOME?: string }
  readonly config: AttachmentIsolationConfig
  readonly logger?: AttachmentGuardLogger
  /** 账号目录根(plugin 传 validatedUserRoot(tenantRoot, account);抛错/缺省异常按 fail-closed 拒绝)。 */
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

/** B-1:宿主调用方作用域(由 host-call-gate 在 present.open/changes.open 请求链上注入)。 */
export interface HostCallerScope {
  readonly userId: number
  readonly account: string
  readonly sessionId?: string
  readonly route?: string
}

const hostCallerScope = new AsyncLocalStorage<HostCallerScope>()

/** 在宿主调用方作用域内执行(host-call-gate 放行 present.open/changes.open 后包裹 next())。 */
export function runWithHostCaller<T>(caller: HostCallerScope, run: () => T): T {
  return hostCallerScope.run(caller, run)
}

/** 当前异步链上的宿主调用方(无则 undefined)。 */
export function activeHostCaller(): HostCallerScope | undefined {
  return hostCallerScope.getStore()
}

/**
 * B-1:显式内部白名单。仅限 access 自身/测试模拟的系统内部宿主调用;产品请求链
 * (无 invocation、无 ALS 调用方)一律 fail-closed,不得用「无 principal」隐式放行。
 */
const internalHostCallScope = new AsyncLocalStorage<boolean>()

export function runWithInternalHostCall<T>(run: () => T): T {
  return internalHostCallScope.run(true, run)
}

export function isInternalHostCall(): boolean {
  return internalHostCallScope.getStore() === true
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

/**
 * 账号根(fail-closed):plugin 传 `validatedUserRoot(tenantRoot, account)`,非法/越界
 * 账号抛 `WorkspaceRootError`;这里捕获后回 undefined,调用方必须拒绝并审计,不得回退裸拼。
 */
function accountRootFor(deps: AttachmentIsolationDeps, account: string): string | undefined {
  try {
    if (typeof deps.accountRootOf === 'function') return deps.accountRootOf(account)
    // 从 <DSH_HOME>/attachments/v1 反推 DSH_HOME 再取默认 workspaces/<account>(plugin 总会显式传)
    const dshHome = dirname(dirname(deps.roots.store))
    return validatedUserRoot(resolve(dshHome, 'workspaces'), account)
  } catch {
    return undefined
  }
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

/**
 * 拼接绝对路径但**不折叠 `..`**:保留用户拼写给 classifyAttachmentPath /
 * attachmentPathDecision / withinRoot 做物理(realpath)解析(B-1c/B-1b)。
 */
function rawAbsolutePath(rawPath: string, cwd: string): string {
  if (isAbsolute(rawPath)) return rawPath
  const base = cwd === '' ? '/' : cwd
  return base.endsWith('/') ? `${base}${rawPath}` : `${base}/${rawPath}`
}

/** 物理目标(experimental realpath 语义);不可解析时回退未折叠绝对路径。 */
function physicalRealOf(rawPath: string, cwd: string): string {
  try {
    return resolvePhysicalTarget(cwd === '' ? '/' : cwd, rawPath).real
  } catch {
    return rawAbsolutePath(rawPath, cwd)
  }
}

/** 上游会展开 `~` 的读工具(read/read_image/document_* / office_* / present);glob/grep 原样交 rg。 */
const TILDE_EXPANDING_READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'document_render',
  'document_convert',
  'document_recalculate',
  'office_render',
  'office_convert',
  'office_recalculate',
  'present',
])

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
  if (scoped && accountRoot === undefined) {
    // 跨 PR M-4 fail-closed:账号不符合规范或账号根越界/为根外 symlink,拒绝并审计
    emitAudit(audit, {
      account,
      ok: false,
      decision: 'deny',
      surface: 'tool',
      tool,
      ...(paths[0]?.path === undefined ? {} : { path: paths[0].path }),
      sessionId,
      reason: 'outside-account-root',
    })
    return { kind: 'deny', reason: ACCOUNT_ROOT_DENY_REASON(tool) }
  }
  const homeEnv = safeCall(() => deps.env.HOME, undefined)
  const expandsTilde = TILDE_EXPANDING_READ_TOOLS.has(tool)

  for (const item of paths) {
    const rawPath = item.path
    // B-2a:仅上游会展开 `~` 的工具(且仅 `~`/`~/`)展开;glob/grep 把路径原样交 rg,
    // 字面 `~`/`$HOME` 由物理 classify 按 cwd(可能经符号链接)识别。
    const homeExpansion = expandsTilde
      ? expandHomePrefix(rawPath, homeEnv)
      : { path: rawPath, expanded: false }
    const effectivePath = homeExpansion.path
    // B-1c:不先词法 resolve 折叠 `..`,保留原拼写给物理解析(上游 displayPath 语义)
    const absPath = rawAbsolutePath(effectivePath, cwd)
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
    // withinRoot 为物理解析(账号根为根外 symlink 或路径经链接+`..` 越界均拒绝)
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
  let baseCwd = cwd
  if (baseCwd === '') {
    const fallbackRoot = accountRootFor(deps, account)
    if (fallbackRoot === undefined) {
      emitAudit(audit, {
        account,
        ok: false,
        decision: 'deny',
        surface: 'tool',
        tool,
        sessionId,
        reason: 'outside-account-root',
      })
      return { kind: 'deny', reason: TERMINAL_DENY_REASON(tool) }
    }
    baseCwd = fallbackRoot
  }
  const preHits: { readonly path: string; readonly cwdTarget: true }[] = []
  let effectiveCwd = baseCwd
  if (cwdTargetRaw !== undefined) {
    // B-2a:上游 bash resolveWorkdir 与 terminal_open resolve(sessionCwd,args.cwd)
    // 都不展开 `~`/`$HOME`;按未展开字面路径物理解析(可识破 `~`/`$HOME` 符号链接)。
    const targetRawAbs = rawAbsolutePath(cwdTargetRaw, baseCwd)
    const targetReal = physicalRealOf(cwdTargetRaw, baseCwd)
    effectiveCwd = targetReal
    // m-4: workdir/cwd 本身指向附件库(物理或词法进库)即预置命中
    const targetVerdict = classifySafe(cwdTargetRaw, baseCwd, deps.roots)
    if (
      targetVerdict.kind === 'in-store'
      || lexicalInStore(targetRawAbs, deps.roots)
    ) {
      preHits.push({ path: targetRawAbs, cwdTarget: true })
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

/**
 * M-5:栈式 restore。保存安装时的 previous,同一方法多次包装(含多套宿主包装/重装)
 * 按任意 dispose 顺序都能还原到剩余包装栈顶层或原始实现;移除中间层时把上一层
 * 的 previous 重基到本层 previous,避免上层 dispose 后恢复到已释放的 stale wrapper。
 */
interface MethodStackEntry {
  readonly wrapped: (...args: unknown[]) => unknown
  previous: unknown
}

const methodStacks = new WeakMap<Record<string, unknown>, Map<string, MethodStackEntry[]>>()

function methodStackOf(slots: Record<string, unknown>, method: string): MethodStackEntry[] {
  let byMethod = methodStacks.get(slots)
  if (byMethod === undefined) {
    byMethod = new Map()
    methodStacks.set(slots, byMethod)
  }
  let list = byMethod.get(method)
  if (list === undefined) {
    list = []
    byMethod.set(method, list)
  }
  return list
}

function installStackedMethod(
  slots: Record<string, unknown>,
  method: string,
  build: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
): { readonly wrapped: (...args: unknown[]) => unknown; readonly restore: () => void } | undefined {
  const original = slots[method]
  if (typeof original !== 'function') return undefined
  const fn = original as (...args: unknown[]) => unknown
  const wrapped = build(fn)
  try {
    slots[method] = wrapped
  } catch {
    return undefined
  }
  const list = methodStackOf(slots, method)
  const entry: MethodStackEntry = { wrapped, previous: original }
  list.push(entry)
  const restore = (): void => {
    const idx = list.indexOf(entry)
    if (idx < 0) return
    list.splice(idx, 1)
    // 重基:仅紧邻上层 entry.previous 指向本层的包装需要改指本层 previous
    for (let i = idx; i < list.length; i += 1) {
      const item = list[i]
      if (item !== undefined && item.previous === entry.wrapped) item.previous = entry.previous
    }
    if (slots[method] === entry.wrapped) {
      const top = list.length > 0 ? list[list.length - 1] : undefined
      slots[method] = top === undefined ? entry.previous : top.wrapped
    }
  }
  return { wrapped, restore }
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
  const installed = installStackedMethod(slot.slots, method, build)
  if (installed === undefined) {
    slot.skipped.push(method)
    try {
      logger?.warn(`[access] attachment-isolation: 服务方法不可写，跳过包装: ${method}`)
    } catch { /* ignore */ }
    return false
  }
  slot.wrapped.push(method)
  slot.restores.push(installed.restore)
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
      const info = refInfoOf(args[0])
      if (info === undefined) return original.apply(this, args)
      const sessionId = nonEmptyString(safeCall(() => deps.currentSessionId(), undefined))
        ?? nonEmptyString(activePromptSession())
      if (sessionId === undefined) return original.apply(this, args)
      const ownerId = safeCall(() => deps.sessionOwner(sessionId), undefined)
      if (ownerId === undefined) return original.apply(this, args)
      const account = safeCall(() => deps.accountOf(ownerId), undefined)
      if (account === undefined) return original.apply(this, args)
      // m-G:账号根校验移到管理员分支之前(fail-closed,管理员不例外;82 §9.9 口径)
      const accountRoot = accountRootFor(deps, account)
      if (method === 'fileHostPath' && accountRoot !== undefined) {
        const copy = safeCall(() => {
          const cwd = deps.cwdOf(sessionId)
          if (typeof cwd !== 'string' || !isAbsolute(cwd) || !withinRoot(cwd, accountRoot)) return undefined
          const path = resolveCopyPath(cwd, { attachmentId: info.attachmentId, ...(info.name !== null ? { name: info.name } : {}) })
          return isRegularFileNonSymlinkWithinAccount(path, cwd, accountRoot) ? path : undefined
        }, undefined)
        if (copy !== undefined) {
          emitAudit(audit, { account, ok: true, decision: 'allow', ...(isAdminOf(deps, ownerId) ? { admin: true } : {}),
            surface: 'handle', tool: method, objectId: info.attachmentId, sessionId, reason: 'workspace-copy' })
          return copy
        }
      }
      if (!deps.config.hideForeignHandlePaths) return original.apply(this, args)
      if (accountRoot === undefined) {
        emitAudit(audit, {
          account,
          ok: false,
          decision: 'deny',
          surface: 'handle',
          tool: method,
          objectId: info.attachmentId,
          sessionId,
          reason: 'outside-account-root',
        })
        return undefined
      }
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
      if (typeof value === 'string' && isWorkspaceCopyPath(value, deps.roots, accountRoot)) {
        return value
      }
      let owns = false
      try {
        owns = deps.store.accountOwnsAttachment(account, info.attachmentId)
      } catch {
        // m-H:DB 异常不再静默吞掉,记日志 + lookup-failed 审计(fail-closed 仍隐藏句柄)
        owns = false
        try {
          deps.logger?.warn(`[access] attachment-isolation: 归属查询失败，隐藏句柄: ${method} ${info.attachmentId}`)
        } catch { /* ignore */ }
        emitAudit(audit, {
          account,
          ok: false,
          decision: 'deny',
          surface: 'handle',
          tool: method,
          objectId: info.attachmentId,
          sessionId,
          reason: 'lookup-failed',
        })
        return undefined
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
      const outcome: unknown = original.apply(this, args)
      const register = (value: unknown) => {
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
        if (info === undefined || !ATTACHMENT_ID_PATTERN.test(info.attachmentId)) return
        recordOwner(deps, audit, info.attachmentId, kind, explicitSessionId, info.name)
        return { info, item: item as Record<string, unknown> }
      }
      if (typeof (outcome as { then?: unknown } | null)?.then !== 'function') {
        if (register(outcome) && deps.workspaceMirror) deps.logger?.warn('[attachment-workspace] skip reason=sync-result')
        return outcome
      }
      return Promise.resolve(outcome).then(async (value) => {
        const ref = register(value)
        const mirror = deps.workspaceMirror
        if (!ref || !mirror) return value
        try {
          const sessionId = nonEmptyString(explicitSessionId) ?? nonEmptyString(deps.currentSessionId()) ?? nonEmptyString(activePromptSession()) ?? ''
          const { mediaType, bytes, width, height, name } = ref.item
          await mirrorToWorkspace(mirror.env, {
            tenantRoot: deps.tenantRoot ?? '', sessionOwner: deps.sessionOwner, accountOf: deps.accountOf, audit: mirror.audit,
            ...(mirror.identityOf && { identityOf: mirror.identityOf }),
          }, sessionId, kind, {
            attachmentId: ref.info.attachmentId,
            ...(typeof name === 'string' ? { name } : {}),
            ...(typeof mediaType === 'string' ? { mediaType } : {}),
            ...(typeof bytes === 'number' ? { bytes } : {}),
            ...(typeof width === 'number' ? { width } : {}),
            ...(typeof height === 'number' ? { height } : {}),
          })
        } catch { deps.logger?.warn('[attachment-workspace] mirror failed') }
        return value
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
  const error = new Error(message) as Error & {
    code: string
    details: Record<string, unknown>
    name: string
    isDSHRemoteError: boolean
  }
  error.name = 'RemoteError'
  error.code = 'tenant/denied'
  error.details = details
  // 吸收 #261 旧宿主守卫 的 RemoteError 标记,便于上游/网关识别为远程业务拒绝
  error.isDSHRemoteError = true
  return error
}

/** 吸收 #261 isProtectedHostPath:任何 `.secrets` 段与敏感数据库/密钥文件名一律拒绝(产品调用,含 admin)。 */
const PROTECTED_HOST_BASENAMES: ReadonlySet<string> = new Set(['secret.key', 'users.db'])

export function isProtectedHostPath(path: string): boolean {
  if (typeof path !== 'string' || path === '') return false
  const segments = path.replace(/\\/g, '/').split('/').filter(segment => segment !== '')
  for (const segment of segments) {
    if (segment.toLowerCase() === '.secrets') return true
  }
  const base = (segments[segments.length - 1] ?? '').toLowerCase()
  if (PROTECTED_HOST_BASENAMES.has(base)) return true
  return base.startsWith('users.db-')
}

const HOST_DENY_REASON = '该路径不可访问：不在你允许访问的目录内，或属于受保护的附件存储；请使用本人工作区内的文件，或通过上传接口重新上传'

/**
 * 租户根(fail-closed):显式 tenantRoot 优先;否则仅在 accountRoot 校验成功时取其父目录;
 * accountRoot 解析失败返回 undefined(不得从非法账号反推路径参与放行)。
 */
function tenantRootFor(deps: AttachmentIsolationDeps, account: string): string | undefined {
  if (typeof deps.tenantRoot === 'string' && deps.tenantRoot !== '') return resolve(deps.tenantRoot)
  if (typeof deps.accountRootOf === 'function') {
    const root = accountRootFor(deps, account)
    return root === undefined ? undefined : dirname(root)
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
  const accountRoot = accountRootFor(deps, account)
  // 账号根校验失败(fail-closed):不得放行到任何路径
  if (accountRoot === undefined) return false
  if (withinRoot(target, accountRoot)) return true
  // 防御性:租户根下仅允许本人账号根(即使 tenantRoot 显式给出也不放宽到租户根整棵)
  const tenantRoot = tenantRootFor(deps, account)
  if (tenantRoot !== undefined && !withinRoot(accountRoot, tenantRoot)) return false
  for (const root of workspaceRootsOf(deps, userId)) {
    // m-K:登记工作区根重新校验,仅信任收窄在本人账号根内的记录(拦截脏账本/遗留越界路径)
    let resolved: string
    try {
      resolved = resolve(root)
    } catch {
      continue
    }
    if (resolved === resolve(accountRoot) || !withinRoot(resolved, accountRoot)) continue
    if (withinRoot(target, resolved)) return true
  }
  return false
}

/** 管理员 desktopFiles 复核:目标须在含账号根校验的租户根整棵内(管理员可打开租户内其他账号工作区文件,仍拒宿主外路径)。 */
function withinTenantTree(deps: AttachmentIsolationDeps, account: string, target: string): boolean {
  const accountRoot = accountRootFor(deps, account)
  if (accountRoot === undefined) return false
  const tenantRoot = tenantRootFor(deps, account)
  if (tenantRoot === undefined || !withinRoot(accountRoot, tenantRoot)) return false
  return withinRoot(target, tenantRoot)
}

function denyHostCall(
  audit: (detail: AttachmentAuditFlat) => void,
  tool: string,
  reason: AttachmentAccessReason,
  extra: { account?: string | undefined; path?: string | undefined } = {},
): never {
  emitAudit(audit, {
    ...(extra.account === undefined ? {} : { account: extra.account }),
    ok: false,
    decision: 'deny',
    surface: 'host',
    tool,
    ...(extra.path === undefined ? {} : { path: extra.path }),
    reason,
  })
  throw hostDeniedError(HOST_DENY_REASON, { tool, reason, ...(extra.path === undefined ? {} : { target: extra.path }) })
}

/**
 * B-1:宿主调用方解析(fail-closed)。
 * 仅三种来源放行:
 * 1. 显式 invocation 的 eterna-user Peer;
 * 2. host-call-gate 通过 AsyncLocalStorage 注入的 present.open/changes.open 调用方;
 * 3. 显式内部白名单 runWithInternalHostCall(返回 product:false 直通)。
 * 其余(无 invocation 的插件 ctx、owner/非产品 principal、身份残缺/不一致)一律拒绝并审计,
 * 不再以 product:false 直通(present.open/changes.open 绕过根因)。
 */
function hostAccountOf(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  holder: unknown,
  fallback: unknown,
  tool: string,
): { readonly product: false } | { readonly product: true; readonly userId: number; readonly account: string } {
  if (isInternalHostCall()) return { product: false }
  const principal = hostPrincipalOf(holder, fallback)
  const active = activeHostCaller()
  let userId: number | undefined
  if (principal?.kind === 'eterna-user') {
    userId = typeof principal.userId === 'number' ? principal.userId : undefined
    if (active !== undefined && active.userId !== userId) {
      denyHostCall(audit, tool, 'session-owner-mismatch', { account: active.account })
    }
  } else if (principal === undefined && active !== undefined) {
    userId = active.userId
  } else {
    // 无 invocation(仅 owner/插件 ctx)或非 eterna-user principal:fail-closed
    denyHostCall(audit, tool, 'guard-error')
  }
  const account = userId === undefined ? undefined : safeCall(() => deps.accountOf(userId), undefined)
  if (active !== undefined && (active.userId !== userId || active.account !== account)) {
    denyHostCall(audit, tool, 'session-owner-mismatch', { account: account ?? active.account })
  }
  if (userId === undefined || account === undefined) {
    // fail-closed:身份不完整的产品调用一律拒绝
    denyHostCall(audit, tool, 'unresolvable', { account })
  }
  return { product: true, userId, account }
}

/** 吸收 #261 verifyScopeOwner:scope.sessionId 存在且归属已登记且不是调用方本人 → 拒绝(含 admin)。 */
function verifyScopeOwner(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  caller: { readonly userId: number; readonly account: string },
  scope: { readonly sessionId?: unknown } | undefined,
  tool: string,
): void {
  const sessionId = nonEmptyString(scope?.sessionId)
  if (sessionId === undefined) return
  const owner = safeCall(() => deps.sessionOwner(sessionId), undefined)
  if (owner === undefined) return
  if (owner === caller.userId) return
  denyHostCall(audit, tool, 'session-owner-mismatch', { account: caller.account })
}

function hostOwnersOf(deps: AttachmentIsolationDeps, objectId: string): readonly string[] {
  return safeCall(() => {
    const list = deps.store.attachmentOwners(objectId)
    return Array.isArray(list) ? list : []
  }, [])
}

interface HostTarget {
  readonly raw: string
  readonly real: string
}

interface HostTargetSpec {
  readonly targets: readonly HostTarget[]
  readonly unresolved?: string
}

/** 物理目标解析(与上游 fs-local 一致仅展开 `~`,再由 resolvePhysicalTarget 沿 symlink+`..` 物理解析)。 */
function physicalHostTarget(raw: string, baseRoot: string, home: string | undefined): HostTarget | undefined {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) return undefined
  const expanded = expandHomePrefix(raw, home).path
  try {
    const { real } = resolvePhysicalTarget(baseRoot === '' ? '/' : baseRoot, expanded)
    return { raw, real }
  } catch {
    return undefined
  }
}

/**
 * 镜像上游 WorkspaceFiles 的目标解析(B-1a/B-1b):
 * - read/stat/list/changes: fs.resolve(path,{cwd:workspaceRoot}) 物理展开;
 * - readBytes + baseFile: 先 `path.replace(/\\/g,'/')`,再按上游 `relativePath`
 *   校验相对性并用 posix/win32 `resolve(dirname(baseReal), relative)`(baseReal 为
 *   locateFile 的物理 real),最后同样物理解析;非法相对路径上游在读取前抛 bad-request,
 *   这里直接交上游处理。
 */
function hostTargetSpecOf(
  method: 'read' | 'readBytes' | 'stat' | 'list' | 'changes',
  args: readonly unknown[],
  workspaceRoot: string,
  home: string | undefined,
): HostTargetSpec {
  const baseRoot = workspaceRoot === '' ? '/' : workspaceRoot
  if (method !== 'readBytes') {
    const raw = args[1]
    if (typeof raw !== 'string' || raw === '') return { targets: [] }
    const target = physicalHostTarget(raw, baseRoot, home)
    return target === undefined ? { targets: [], unresolved: raw } : { targets: [target] }
  }
  const options = args[2] !== null && typeof args[2] === 'object' && !Array.isArray(args[2])
    ? args[2] as { baseFile?: unknown }
    : undefined
  const baseFile = typeof options?.baseFile === 'string' && options.baseFile !== '' ? options.baseFile : undefined
  const pathArg = args[1]
  if (baseFile === undefined) {
    if (typeof pathArg !== 'string' || pathArg === '') return { targets: [] }
    const target = physicalHostTarget(pathArg, baseRoot, home)
    return target === undefined ? { targets: [], unresolved: pathArg } : { targets: [target] }
  }
  if (typeof pathArg !== 'string') return { targets: [] }
  // 上游 relativePath:反斜杠先转正斜杠(防 `..\\..\\attachments\\...` 绕过,B-1a)
  const relative = pathArg.replace(/\\/g, '/')
  if (
    relative.length === 0
    || relative.startsWith('/')
    || /^[a-z][a-z\d+.-]*:/iu.test(relative)
    || relative.includes('\0')
  ) {
    return { targets: [] }
  }
  const base = physicalHostTarget(baseFile, baseRoot, home)
  if (base === undefined) return { targets: [], unresolved: baseFile }
  const paths = base.real.startsWith('/') ? posix : win32
  const resolvedRaw = paths.resolve(paths.dirname(base.real), relative)
  let finalTarget: HostTarget
  try {
    const { real } = resolvePhysicalTarget('/', resolvedRaw)
    finalTarget = { raw: resolvedRaw, real }
  } catch {
    return { targets: [base], unresolved: resolvedRaw }
  }
  const targets: HostTarget[] = [base]
  if (finalTarget.real !== base.real) targets.push(finalTarget)
  return { targets }
}

function wrapWorkspaceFiles(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  record: WrapSlot,
): void {
  const wrap = (method: 'read' | 'readBytes' | 'stat' | 'list' | 'changes'): void => {
    const tool = `workspaceFiles.${method}`
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const caller = hostAccountOf(deps, audit, this, record.service, tool)
      if (!caller.product) return original.apply(this, args)
      // 宿主服务按调用方 workspaceRoot 解析相对路径;必须用同一规则复核最终目标(B-1)
      const scope = args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])
        ? args[0] as { workspaceRoot?: unknown; sessionId?: unknown }
        : undefined
      const workspaceRoot = typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''
      const home = safeCall(() => deps.env.HOME, undefined)
      const isAdmin = isAdminOf(deps, caller.userId)
      const denyTarget = (
        path: string,
        reason: AttachmentAccessReason,
        extra: { objectId?: string; ownerAccounts?: readonly string[] } = {},
      ): never => {
        emitAudit(audit, {
          account: caller.account,
          ok: false,
          decision: 'deny',
          surface: 'host',
          tool,
          path,
          ...(extra.objectId === undefined ? {} : { objectId: extra.objectId }),
          ...(extra.ownerAccounts !== undefined && extra.ownerAccounts.length > 0 ? { ownerAccounts: extra.ownerAccounts } : {}),
          reason,
        })
        throw hostDeniedError(HOST_DENY_REASON, { tool, reason, target: path })
      }
      const auditAdminAllow = (path: string, objectId?: string): void => {
        emitAudit(audit, {
          account: caller.account,
          ok: true,
          decision: 'allow',
          admin: true,
          surface: 'host',
          tool,
          path,
          ...(objectId === undefined ? {} : { objectId }),
        })
      }
      // 跨 PR M-4:账号根校验失败(非法账号/根外 symlink)一律拒绝并审计,admin 也不得回退裸拼
      if (accountRootFor(deps, caller.account) === undefined) {
        denyTarget(typeof args[1] === 'string' ? args[1] : '', 'outside-account-root')
      }
      verifyScopeOwner(deps, audit, caller, scope, tool)
      const spec = hostTargetSpecOf(method, args, workspaceRoot, home)
      // 吸收 #261 isProtectedHostPath:敏感路径(含未解析目标)对产品调用一律拒绝(含 admin)
      const rawArg = typeof args[1] === 'string' ? args[1] : spec.unresolved ?? ''
      if (isProtectedHostPath(rawArg) || spec.targets.some(target => isProtectedHostPath(target.raw) || isProtectedHostPath(target.real))) {
        denyTarget(rawArg, 'protected-path')
      }
      if (isAdmin) {
        // M-3:真实 admin(per-user Peer)每次宿主产品调用都写 allow+admin 审计
        if (spec.targets.length === 0) {
          auditAdminAllow(spec.unresolved ?? (typeof args[1] === 'string' ? args[1] : ''))
          return original.apply(this, args)
        }
        for (const target of spec.targets) {
          const verdict = classifySafe(target.real, '/', deps.roots)
          const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
          auditAdminAllow(target.raw, objectId)
        }
        if (spec.unresolved !== undefined) auditAdminAllow(spec.unresolved)
        return original.apply(this, args)
      }
      if (spec.unresolved !== undefined) denyTarget(spec.unresolved, 'unresolvable')
      for (const target of spec.targets) {
        const verdict = classifySafe(target.real, '/', deps.roots)
        const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
        if (verdict.kind !== 'not-in-store') {
          // m-10 统一策略:非 admin 库内一律拒绝(含本人对象与本人目录),避免以库目录为读面
          const reason: AttachmentAccessReason = verdict.kind === 'in-store'
            ? 'attachment-store'
            : verdict.reason
          const owners = objectId === undefined ? [] : hostOwnersOf(deps, objectId)
          denyTarget(target.raw, reason, objectId === undefined ? {} : { objectId, ownerAccounts: owners })
        }
        if (withinTenantRoots(deps, caller.userId, caller.account, target.real)) continue
        denyTarget(target.raw, 'outside-tenant')
      }
      return original.apply(this, args)
    }, deps.logger)
  }
  wrap('read')
  wrap('readBytes')
  wrap('stat')
  wrap('list')
  wrap('changes')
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
    const scope = args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? args[0] as { workspaceRoot?: unknown; sessionId?: unknown }
      : undefined
    const workspaceRoot = typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''
    const pathArg = args[1]
    const home = safeCall(() => deps.env.HOME, undefined)
    const target = typeof pathArg === 'string' && pathArg !== ''
      ? physicalHostTarget(pathArg, workspaceRoot === '' ? '/' : workspaceRoot, home)
      : undefined
    const deny = (
      path: string | undefined,
      reason: AttachmentAccessReason,
      extra: { objectId?: string; ownerAccounts?: readonly string[] } = {},
    ): never => {
      emitAudit(audit, {
        account: caller.account,
        ok: false,
        decision: 'deny',
        surface: 'host',
        tool,
        ...(path === undefined ? {} : { path }),
        ...(extra.objectId === undefined ? {} : { objectId: extra.objectId }),
        ...(extra.ownerAccounts !== undefined && extra.ownerAccounts.length > 0 ? { ownerAccounts: extra.ownerAccounts } : {}),
        reason,
      })
      throw hostDeniedError(HOST_DENY_REASON, { tool, reason, ...(path === undefined ? {} : { target: path }) })
    }
    // 跨 PR M-4:账号根校验失败 fail-closed(admin 也不得绕过)
    if (accountRootFor(deps, caller.account) === undefined) deny(typeof pathArg === 'string' ? pathArg : undefined, 'outside-account-root')
    verifyScopeOwner(deps, audit, caller, scope, tool)
    // 吸收 #261 isProtectedHostPath(含未解析目标)
    if (
      (typeof pathArg === 'string' && isProtectedHostPath(pathArg))
      || (target !== undefined && (isProtectedHostPath(target.raw) || isProtectedHostPath(target.real)))
    ) {
      deny(typeof pathArg === 'string' ? pathArg : undefined, 'protected-path')
    }
    const isAdmin = isAdminOf(deps, caller.userId)
    if (isAdmin) {
      const verdict = target === undefined ? undefined : classifySafe(target.real, '/', deps.roots)
      const objectId = verdict?.kind === 'in-store' ? verdict.objectId : undefined
      emitAudit(audit, {
        account: caller.account,
        ok: true,
        decision: 'allow',
        admin: true,
        surface: 'host',
        tool,
        ...(target === undefined ? (typeof pathArg === 'string' ? { path: pathArg } : {}) : { path: target.raw }),
        ...(objectId === undefined ? {} : { objectId }),
      })
      return original.apply(this, args)
    }
    if (target === undefined) deny(typeof pathArg === 'string' ? pathArg : undefined, 'unresolvable')
    const target0 = target as HostTarget
    const verdict = classifySafe(target0.real, '/', deps.roots)
    const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
    if (verdict.kind !== 'not-in-store') {
      // M-5:Office 预览对普通用户放行本人工作区/账号根内非库文件;库内/可疑仍拒绝
      const reason: AttachmentAccessReason = verdict.kind === 'in-store' ? 'attachment-store' : verdict.reason
      const owners = objectId === undefined ? [] : hostOwnersOf(deps, objectId)
      deny(target0.raw, reason, objectId === undefined ? {} : { objectId, ownerAccounts: owners })
    }
    if (!withinTenantRoots(deps, caller.userId, caller.account, target0.real)) {
      deny(target0.raw, 'outside-tenant')
    }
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
      const path = desktopPathOf(args)
      const firstArg = args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])
        ? args[0] as { sessionId?: unknown }
        : undefined
      const deny = (reason: AttachmentAccessReason, extra: { path?: string; objectId?: string } = {}): never =>
        denyHostCall(audit, tool, reason, {
          account: caller.account,
          ...(extra.path === undefined ? {} : { path: extra.path }),
        })
      // 跨 PR M-4:账号根校验失败 fail-closed(admin 也不得绕过)
      if (accountRootFor(deps, caller.account) === undefined) {
        deny('outside-account-root', path === undefined ? {} : { path })
      }
      verifyScopeOwner(deps, audit, caller, firstArg, tool)
      if (!isAdminOf(deps, caller.userId)) {
        deny('admin-only', path === undefined ? {} : { path })
      }
      // B-1:wrapDesktopFiles 内联物理复核拿到的 absolutePath 必须在打开前再次物理解析(不依赖最终项 lstat):
      // 拒绝缺路径/受保护路径/库内路径/库外路径,只允许本人账号根/经重新校验的工作区根内目标。
      if (path === undefined || path.includes('\0')) deny('invalid-path', path === undefined ? {} : { path })
      const home = safeCall(() => deps.env.HOME, undefined)
      const target = physicalHostTarget(path as string, '/', home)
      if (target === undefined) deny('unresolvable', { path: path as string })
      const resolved = target as HostTarget
      if (isProtectedHostPath(resolved.raw) || isProtectedHostPath(resolved.real)) {
        deny('protected-path', { path: resolved.raw })
      }
      const verdict = classifySafe(resolved.real, '/', deps.roots)
      if (verdict.kind !== 'not-in-store') {
        const reason: AttachmentAccessReason = verdict.kind === 'in-store' ? 'attachment-store' : verdict.reason
        const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
        emitAudit(audit, {
          account: caller.account,
          ok: false,
          decision: 'deny',
          surface: 'host',
          tool,
          path: resolved.raw,
          ...(objectId === undefined ? {} : { objectId }),
          reason,
        })
        throw hostDeniedError(HOST_DENY_REASON, { tool, reason, target: resolved.raw })
      }
      if (!withinTenantRoots(deps, caller.userId, caller.account, resolved.real)
        && !withinTenantTree(deps, caller.account, resolved.real)) {
        deny('outside-tenant', { path: resolved.raw })
      }
      // M-3:admin 走 per-user Peer 时也写 allow+admin 审计
      emitAudit(audit, {
        account: caller.account,
        ok: true,
        decision: 'allow',
        admin: true,
        surface: 'host',
        tool,
        path: resolved.raw,
      })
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
    const installed = installStackedMethod(slots, binding.method, fn => function (this: unknown, ...args: unknown[]): unknown {
      const sessionId = binding.sessionIdOf(args)
      if (sessionId === undefined) return fn.apply(this, args)
      return promptSessionScope.run(sessionId, () => fn.apply(this, args))
    })
    if (installed === undefined) continue
    wrappedNames.push(binding.method)
    restores.push(installed.restore)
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
