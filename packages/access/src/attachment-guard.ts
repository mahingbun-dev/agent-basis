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
import { dirname, resolve } from 'node:path'
import {
  ACCOUNT_ROOT_DENY_REASON,
  ACCOUNT_SCOPED_TOOL_NAMES,
  READ_DENY_REASON,
  READ_TOOL_NAMES,
  TERMINAL_DENY_REASON,
  TERMINAL_TOOL_NAMES,
  attachmentPathDecision,
  classifyAttachmentPath,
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

export interface AttachmentIsolationDeps {
  readonly store: UserStore
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
  readonly roots: AttachmentRoots
  readonly cwdOf: (sessionId: string) => string | undefined
  readonly currentSessionId: () => string | undefined
  readonly env: { DSH_HOME?: string; HOME?: string }
  readonly config: AttachmentIsolationConfig
  readonly logger?: { warn(msg: string): void; error(msg: string): void }
  /** 账号目录根(plugin 传 resolve(tenantRoot, account);缺省按 roots.store 反推 DSH_HOME/workspaces)。 */
  readonly accountRootOf?: (account: string) => string
  /** 服务实例(82 §3.3 契约澄清:由 plugin 注入;直接调用可省略,只装配对应面)。 */
  readonly attachments?: AttachmentStoreFace | undefined
  readonly fileUploads?: FileUploadsFace | undefined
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
    let owners: readonly string[] = []
    try {
      owners = deps.store.attachmentOwners(objectId)
    } catch {
      owners = []
    }
    return { owners, known: true }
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
    surface: 'tool' | 'rpc' | 'handle' | 'index'
    tool?: string
    objectId?: string
    ownerAccounts?: readonly string[]
    path?: string
    reason?: AttachmentAccessReason
    sessionId?: string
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

  for (const item of paths) {
    const rawPath = item.path
    const absPath = absoluteFor(rawPath, cwd)
    const verdict = classifySafe(rawPath, cwd, deps.roots)
    const decision = attachmentPathDecision(account, absPath, { roots: deps.roots, lookup })
    const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
    const base = { tool, path: rawPath, sessionId }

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

    if (decision === 'own') continue
    if (decision === 'other') {
      const owners = objectId === undefined ? [] : safeCall(() => deps.store.attachmentOwners(objectId), [])
      const reason: AttachmentAccessReason = verdict.kind === 'suspicious'
        ? verdict.reason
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

function decideTerminalTool(
  deps: AttachmentIsolationDeps,
  audit: (detail: AttachmentAuditFlat) => void,
  lookup: OwnershipLookup,
  exec: AttachmentToolExec,
  tool: string,
): { kind: 'deny'; reason: string } | undefined {
  if (!deps.config.interceptTerminal) return undefined
  const command = terminalCommandOf(tool, exec.arguments)
  if (command === undefined) return undefined
  const caller = resolveCaller(deps, exec)
  if (caller === undefined) return undefined
  const { sessionId, ownerId, account, cwd } = caller
  const effectiveCwd = cwd === '' ? accountRootFor(deps, account) : cwd
  let hits: readonly { readonly path: string }[] = []
  try {
    hits = extractTerminalPaths(command, effectiveCwd, deps.env)
  } catch {
    // fail-closed(评审 F4):无法解析命令时按拒绝处理并写审计,不把内部异常变成放行
    emitAudit(audit, {
      account,
      ok: false,
      decision: 'deny',
      surface: 'tool',
      tool,
      sessionId,
      reason: 'guard-error',
    })
    return { kind: 'deny', reason: TERMINAL_DENY_REASON(tool) }
  }
  if (hits.length === 0) return undefined
  const isAdmin = isAdminOf(deps, ownerId)

  for (const hit of hits) {
    const verdict = classifySafe(hit.path, effectiveCwd, deps.roots)
    const objectId = verdict.kind === 'in-store' ? verdict.objectId : undefined
    const decision = attachmentPathDecision(account, hit.path, { roots: deps.roots, lookup })
    const base = { tool, path: hit.path, sessionId, ...(objectId === undefined ? {} : { objectId }) }
    if (isAdmin) {
      emitAudit(audit, { account, ok: true, decision: 'allow', admin: true, surface: 'tool', ...base })
      continue
    }
    if (decision === 'own') continue
    if (decision === 'unknown' && deps.config.unknownOwner === 'allow') continue
    const owners = objectId === undefined ? [] : safeCall(() => deps.store.attachmentOwners(objectId), [])
    const reason: AttachmentAccessReason = decision === 'unknown'
      ? 'unknown-owner'
      : verdict.kind === 'suspicious'
        ? verdict.reason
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
function rawServiceOf(service: unknown): Record<string, unknown> {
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
  logger?: { warn(msg: string): void; error(msg: string): void },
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

/**
 * 仅包装 AttachmentStore/FileUploads 服务实例(plugin 在服务就绪后惰性调用)。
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
  return {
    wrapped,
    skipped,
    dispose: () => {
      for (const restore of restores.reverse()) restore()
      restores.length = 0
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

/**
 * 包装 `sessionController.prompt(request, signal)`:调用期间设置 promptSession ALS,
 * 供 `admitPromptContent` 内嵌 base64 的 saveFile/saveImages 记录归属(82 §3.3/§9 第 7 条)。
 * 服务/方法缺席或不可写返回 undefined(调用方跳过并记录,不阻断 boot)。
 */
export function installPromptSessionScope(
  service: PromptSessionServiceFace | null | undefined,
): PromptSessionScopeInstall | undefined {
  if (service === undefined || service === null) return undefined
  const slots = rawServiceOf(service)
  const original = slots.prompt
  if (typeof original !== 'function') return undefined
  const fn = original as (...args: unknown[]) => unknown
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const request = args[0]
    const sessionId = request !== null && typeof request === 'object' && !Array.isArray(request)
      ? nonEmptyString((request as { sessionId?: unknown }).sessionId)
      : undefined
    if (sessionId === undefined) return fn.apply(this, args)
    return promptSessionScope.run(sessionId, () => fn.apply(this, args))
  }
  try {
    slots.prompt = wrapped
  } catch {
    return undefined
  }
  return {
    wrapped: ['prompt'],
    dispose: () => {
      if (slots.prompt === wrapped) slots.prompt = fn
    },
  }
}
