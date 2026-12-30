/**
 * 宿主读面守卫(设计文档 85 / PR #261 第二轮 B-3/B-4 + 第三轮 M-2/M-3):
 * workspaceFiles 读 RPC(`read`/`readBytes`/`stat`/`changes`,含 `readBytes` 的
 * `options.baseFile` 派生路径)与 `officeKit.render` 对产品调用
 * (principal.kind === 'eterna-user')强制限制在调用者账号根内;`desktopFiles.*`
 * 仅 admin 可调用(路径同样限制在调用者账号根内)。`officeKit.render` 对普通产品
 * 用户放行(默认 Office 预览按账号根钳制),不再 admin-only。
 *
 * 为什么要在服务入口再守一层:上游 workspaceFiles 的 `read`/`stat` 明确允许
 * 「files outside it are allowed」(绝对路径直接读宿主任意文件),而 `/api/officeKit/*`
 * 在 mux 层走 owner Peer 时网关 decide 会被跳过;仅靠 HTTP 路由/网关挡不住服务入口
 * 的路径越界。这里在 Cordis 原始实例上包装方法(与 terminal.ts/attachment-guard 同
 * 口径),调用点 `this.ctx.invocation` 解析产品身份,非产品调用(owner/system)原样
 * 放行。
 *
 * 与 PR #260 `validatedUserRoot(tenantRoot, account)` 的等价性:本文件
 * `validatedHostAccountRoot` 做同样校验(账号符合 ACCOUNT_PATTERN、解析结果必须是
 * tenantRoot 的直接子目录)且不创建目录;差异仅在非法输入返回 undefined 而 #260 抛
 * WorkspaceRootError——调用方一律按 fail-closed 拒绝。
 */
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { ACCOUNT_PATTERN } from './password.ts'
import { rawServiceOf } from './terminal.ts'
import { resolvePhysical, withinRoot } from './within-root.ts'

export type HostGuardServiceKey = 'workspaceFiles' | 'officeKit' | 'desktopFiles'

export const HOST_GUARD_SERVICE_KEYS: readonly HostGuardServiceKey[] = [
  'workspaceFiles',
  'officeKit',
  'desktopFiles',
]

export interface HostReadGuardLogger {
  warn?(message: string): void
  info?(message: string): void
}

/** 守卫消费的 store 结构子集(测试可用假实现)。 */
export interface HostReadGuardStore {
  getUserById(userId: number): { readonly account?: unknown; readonly role?: unknown } | undefined
  /** 会话归属(sessionId → userId);缺席时跳过会话归属校验。 */
  sessionOwner?(sessionId: string): number | undefined
}

export interface HostReadGuardDeps {
  readonly store: HostReadGuardStore
  /** 租户根基目录(默认 $ETERNA_TENANT_ROOT 或 $DSH_HOME/workspaces)。 */
  readonly tenantRoot: string
  /** 审计包装:插件侧转成 `access.host.read.guard` 事件。 */
  readonly audit: (entry: HostReadAuditEntry) => void
  readonly logger?: HostReadGuardLogger
}

export interface HostReadAuditEntry {
  readonly account?: string
  readonly ok: boolean
  readonly decision: 'allow' | 'deny'
  readonly surface: 'host'
  readonly tool: string
  readonly path?: string
  readonly target?: string
  readonly reason?: string
  readonly admin?: boolean
}

export const HOST_READ_DENY_REASON = '该路径不可访问：仅可访问本人账号目录内的文件，请将文件移动到本人目录后重试'

export function hostReadDeniedError(tool: string, reason: string, target?: string): Error {
  const error = new Error(HOST_READ_DENY_REASON) as Error & {
    code: string
    details: Record<string, unknown>
    name: string
    isDSHRemoteError: true
  }
  error.name = 'RemoteError'
  error.code = 'tenant/denied'
  error.details = { tool, reason, ...(target === undefined ? {} : { target }) }
  // 上游 dsh-typert-protocol remoteErrorOf 只认 isDSHRemoteError 标记;缺失时
  // 网关 rpcFailure 会把 tenant/denied 重写为 gateway/internal(客户端丢 code/details)。
  error.isDSHRemoteError = true
  return error
}

interface PrincipalLike {
  readonly kind?: unknown
  readonly userId?: unknown
}

interface InvocationLike {
  readonly principal?: PrincipalLike
  readonly peer?: { readonly principal?: PrincipalLike }
}

interface ServiceHolder {
  readonly ctx?: { readonly invocation?: InvocationLike }
}

interface HostCaller {
  readonly product: true
  readonly userId: number
  readonly account: string
  readonly admin: boolean
}

type CallerResult = { readonly product: false } | HostCaller

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function principalOf(holder: unknown, fallback: unknown): PrincipalLike | undefined {
  const fromHolder = (holder as ServiceHolder | undefined)?.ctx?.invocation
  const invocation = fromHolder ?? (fallback as ServiceHolder | undefined)?.ctx?.invocation
  return invocation?.peer?.principal ?? invocation?.principal
}

/**
 * 解析产品调用身份。非 eterna-user principal(owner/system)返回 product:false 原样放行;
 * eterna-user 但 userId/账号解析不完整 → fail-closed 拒绝并审计(不猜测降级)。
 */
function callerOf(
  deps: HostReadGuardDeps,
  holder: unknown,
  fallback: unknown,
  tool: string,
): CallerResult {
  const principal = principalOf(holder, fallback)
  if (principal?.kind !== 'eterna-user') return { product: false }
  const userId = typeof principal.userId === 'number' ? principal.userId : undefined
  const user = userId === undefined
    ? undefined
    : safeCall(() => deps.store.getUserById(userId), undefined)
  const account = typeof user?.account === 'string' && user.account !== '' ? user.account : undefined
  if (userId === undefined || account === undefined) {
    deps.audit({ ok: false, decision: 'deny', surface: 'host', tool, reason: 'unresolvable' })
    throw hostReadDeniedError(tool, 'unresolvable')
  }
  return { product: true, userId, account, admin: user?.role === 'admin' }
}

/**
 * 校验账号根(等价 PR #260 validatedUserRoot 的校验语义,但不创建目录):
 * 账号须符合 ACCOUNT_PATTERN(禁止 `..`/斜杠/前导点号),解析结果必须是 tenantRoot
 * 的直接子目录;不合法/越界返回 undefined,调用方按 fail-closed 处理。
 */
export function validatedHostAccountRoot(tenantRoot: string, account: string): string | undefined {
  if (!ACCOUNT_PATTERN.test(account)) return undefined
  const root = resolve(tenantRoot)
  const candidate = resolve(root, account)
  if (dirname(candidate) !== root) return undefined
  return candidate
}

/** 链接受保护平台文件/目录:任何路径段 `.secrets`、文件名 `secret.key`/`users.db*`。 */
export function isProtectedHostPath(candidate: string): boolean {
  const parts = candidate.split(/[\\/]+/u).filter(part => part !== '' && part !== '.')
  if (parts.some(part => part.toLowerCase() === '.secrets')) return true
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  return base === 'secret.key' || base === 'users.db' || base.startsWith('users.db-')
}

interface ResolvedRawTarget {
  readonly ok: true
  readonly raw: string
}

interface RejectedRawTarget {
  readonly ok: false
  readonly reason: string
}

type RawTargetResult = ResolvedRawTarget | RejectedRawTarget

/**
 * 把请求路径拼成「保留 `..`/符号链接原拼写」的目标串(不调用 path.resolve 折叠):
 * 后续 withinRoot 按物理语义逐段解析,才能真正挡住 `<根>/link/../x`(B-1 同类漏洞)。
 */
function rawTargetOf(raw: unknown, baseRoot: string): RawTargetResult {
  if (typeof raw !== 'string' || raw === '') return { ok: false, reason: 'invalid-path' }
  if (raw.includes('\0')) return { ok: false, reason: 'invalid-path' }
  if (raw.startsWith('~')) return { ok: false, reason: 'home-prefix' }
  if (isAbsolute(raw)) return { ok: true, raw }
  const base = baseRoot === '' ? '/' : baseRoot
  const joined = base.endsWith(sep) ? `${base}${raw}` : `${base}${sep}${raw}`
  return { ok: true, raw: joined }
}

/** 与上游 workspaceFiles.relativePath 同口径:baseFile 提供时 path 必须相对、无 scheme、无 NUL。 */
function isUpstreamRelativePath(path: string): boolean {
  const relative = path.replace(/\\/gu, '/')
  if (relative.length === 0 || relative.startsWith('/')) return false
  if (relative.includes('\0')) return false
  return !/^[a-z][a-z\d+.-]*:/iu.test(relative)
}

interface VerifiedTarget {
  readonly raw: string
  readonly physical: string
}

function deny(
  deps: HostReadGuardDeps,
  caller: { readonly account?: string },
  tool: string,
  reason: string,
  extra: { readonly path?: string; readonly target?: string } = {},
): never {
  deps.audit({
    ...(caller.account === undefined ? {} : { account: caller.account }),
    ok: false,
    decision: 'deny',
    surface: 'host',
    tool,
    ...(extra.path === undefined ? {} : { path: extra.path }),
    ...(extra.target === undefined ? {} : { target: extra.target }),
    reason,
  })
  throw hostReadDeniedError(tool, reason, extra.target)
}

/**
 * 校验一个已拼好的目标串:物理目标须位于调用者账号根内且不在受保护路径清单。
 * 返回物理目标供 baseFile 派生路径复用。
 */
function verifyTarget(
  deps: HostReadGuardDeps,
  caller: HostCaller,
  tool: string,
  rawTarget: string,
  displayPath: string,
): VerifiedTarget {
  const physical = resolvePhysical(rawTarget)
  if (physical === undefined) {
    deny(deps, caller, tool, 'unresolvable', { path: displayPath, target: rawTarget })
  }
  if (isProtectedHostPath(rawTarget) || isProtectedHostPath(physical)) {
    deny(deps, caller, tool, 'protected-path', { path: displayPath, target: physical })
  }
  const accountRoot = validatedHostAccountRoot(deps.tenantRoot, caller.account)
  if (accountRoot === undefined) {
    deny(deps, caller, tool, 'unresolvable', { path: displayPath, target: physical })
  }
  if (!withinRoot(rawTarget, accountRoot)) {
    deny(deps, caller, tool, 'outside-tenant', { path: displayPath, target: physical })
  }
  return { raw: rawTarget, physical }
}

function verifyScopeOwner(
  deps: HostReadGuardDeps,
  caller: HostCaller,
  tool: string,
  scope: Record<string, unknown> | undefined,
  displayPath: string,
): void {
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : undefined
  if (sessionId === undefined || deps.store.sessionOwner === undefined) return
  const owner = safeCall(() => deps.store.sessionOwner?.(sessionId), undefined)
  if (owner !== caller.userId) {
    deny(deps, caller, tool, 'session-owner-mismatch', { path: displayPath })
  }
}

interface WrapSlot {
  readonly slots: Record<string, unknown>
  readonly service: unknown
  readonly restores: Array<() => void>
  readonly wrapped: string[]
  readonly skipped: string[]
}

function installWrapped(
  slot: WrapSlot,
  method: string,
  build: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
  logger?: HostReadGuardLogger,
): boolean {
  const original = slot.slots[method]
  if (typeof original !== 'function') {
    slot.skipped.push(method)
    try {
      logger?.warn?.(`[access] host-read-guard: 服务方法缺失，跳过包装: ${method}`)
    } catch {
      /* ignore */
    }
    return false
  }
  const fn = original as (...args: unknown[]) => unknown
  const wrapped = build(fn)
  try {
    slot.slots[method] = wrapped
  } catch {
    slot.skipped.push(method)
    try {
      logger?.warn?.(`[access] host-read-guard: 服务方法不可写，跳过包装: ${method}`)
    } catch {
      /* ignore */
    }
    return false
  }
  slot.wrapped.push(method)
  slot.restores.push(() => {
    if (slot.slots[method] === wrapped) slot.slots[method] = fn
  })
  return true
}

function scopeOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function wrapWorkspaceFiles(
  deps: HostReadGuardDeps,
  record: WrapSlot,
): void {
  // M-2(PR #261 第三轮评审):`changes` 也必须包——上游 follow 仅对目录做
  // workspace 包含校验,普通文件可 watch 任意宿主路径并回传 {absolutePath,version}/
  // {absent:true}(存在性与变更 oracle)。参数形态同 read/stat(scope, path)。
  const wrapMethod = (method: 'read' | 'readBytes' | 'stat' | 'changes'): void => {
    const tool = `workspaceFiles.${method}`
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const caller = callerOf(deps, this, record.service, tool)
      if (!caller.product) return original.apply(this, args)
      const scope = scopeOf(args[0])
      const workspaceRoot = typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''
      if (method === 'readBytes') {
        const options = scopeOf(args[2])
        const baseFile = options?.baseFile
        const pathArg = args[1]
        if (typeof pathArg !== 'string') {
          deny(deps, caller, tool, 'invalid-path')
        }
        verifyScopeOwner(deps, caller, tool, scope, pathArg)
        if (baseFile !== undefined) {
          if (typeof baseFile !== 'string') {
            deny(deps, caller, tool, 'invalid-path', { path: pathArg })
          }
          const baseRaw = rawTargetOf(baseFile, workspaceRoot)
          if (!baseRaw.ok) {
            deny(deps, caller, tool, baseRaw.reason, { path: baseFile })
          }
          const verifiedBase = verifyTarget(deps, caller, tool, baseRaw.raw, baseFile)
          if (!isUpstreamRelativePath(pathArg)) {
            deny(deps, caller, tool, 'basefile-path-not-relative', { path: pathArg, target: verifiedBase.physical })
          }
          // 上游 relativePath:基于 baseFile 的物理目录 paths.resolve(dirname, relative)。
          const derived = resolve(dirname(verifiedBase.physical), pathArg.replace(/\\/gu, '/'))
          verifyTarget(deps, caller, tool, derived, pathArg)
          return original.apply(this, args)
        }
        const direct = rawTargetOf(pathArg, workspaceRoot)
        if (!direct.ok) deny(deps, caller, tool, direct.reason, { path: pathArg })
        verifyTarget(deps, caller, tool, direct.raw, pathArg)
        return original.apply(this, args)
      }
      const pathArg = args[1]
      if (typeof pathArg !== 'string') {
        deny(deps, caller, tool, 'invalid-path')
      }
      verifyScopeOwner(deps, caller, tool, scope, pathArg)
      const direct = rawTargetOf(pathArg, workspaceRoot)
      if (!direct.ok) deny(deps, caller, tool, direct.reason, { path: pathArg })
      verifyTarget(deps, caller, tool, direct.raw, pathArg)
      return original.apply(this, args)
    }, deps.logger)
  }
  wrapMethod('read')
  wrapMethod('readBytes')
  wrapMethod('stat')
  wrapMethod('changes')
}

function wrapOfficeKit(
  deps: HostReadGuardDeps,
  record: WrapSlot,
): void {
  const tool = 'officeKit.render'
  installWrapped(record, 'render', original => function (this: unknown, ...args: unknown[]) {
    const caller = callerOf(deps, this, record.service, tool)
    if (!caller.product) return original.apply(this, args)
    const scope = scopeOf(args[0])
    const workspaceRoot = typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''
    const pathArg = args[1]
    const pathRecord = typeof pathArg === 'string' ? { path: pathArg } : {}
    verifyScopeOwner(deps, caller, tool, scope, typeof pathArg === 'string' ? pathArg : '')
    if (typeof pathArg !== 'string') {
      deny(deps, caller, tool, 'invalid-path')
    }
    const direct = rawTargetOf(pathArg, workspaceRoot)
    if (!direct.ok) deny(deps, caller, tool, direct.reason, { path: pathArg })
    verifyTarget(deps, caller, tool, direct.raw, pathArg)
    deps.audit({
      account: caller.account,
      ok: true,
      decision: 'allow',
      admin: caller.admin,
      surface: 'host',
      tool,
      ...pathRecord,
    })
    return original.apply(this, args)
  }, deps.logger)
}

/** desktopFiles 请求首参可能是字符串路径或 `{ path }` 对象。 */
function desktopPathOf(args: readonly unknown[]): string | undefined {
  const first = args[0]
  if (typeof first === 'string' && first !== '') return first
  const record = scopeOf(first)
  return typeof record?.path === 'string' && record.path !== '' ? record.path : undefined
}

function wrapDesktopFiles(
  deps: HostReadGuardDeps,
  record: WrapSlot,
): void {
  const wrapMethod = (method: 'canOpen' | 'open' | 'applications'): void => {
    const tool = `desktopFiles.${method}`
    installWrapped(record, method, original => function (this: unknown, ...args: unknown[]) {
      const caller = callerOf(deps, this, record.service, tool)
      if (!caller.product) return original.apply(this, args)
      const path = desktopPathOf(args)
      if (!caller.admin) {
        deny(deps, caller, tool, 'admin-only', path === undefined ? {} : { path })
      }
      if (method !== 'canOpen' && path === undefined) {
        deny(deps, caller, tool, 'invalid-path')
      }
      if (method !== 'canOpen' && path !== undefined) {
        // desktopFiles.open/applications 接受已解析的宿主绝对路径;管理员同样钳在本人账号根内。
        const direct = rawTargetOf(path, '')
        if (!direct.ok) deny(deps, caller, tool, direct.reason, { path })
        verifyTarget(deps, caller, tool, direct.raw, path)
      }
      deps.audit({
        account: caller.account,
        ok: true,
        decision: 'allow',
        admin: caller.admin,
        surface: 'host',
        tool,
        ...(path === undefined ? {} : { path }),
      })
      return original.apply(this, args)
    }, deps.logger)
  }
  wrapMethod('canOpen')
  wrapMethod('open')
  wrapMethod('applications')
}

function installForService(
  deps: HostReadGuardDeps,
  key: HostGuardServiceKey,
  record: WrapSlot,
): void {
  if (key === 'workspaceFiles') wrapWorkspaceFiles(deps, record)
  else if (key === 'officeKit') wrapOfficeKit(deps, record)
  else wrapDesktopFiles(deps, record)
}

export interface HostReadGuardInstall {
  readonly wrapped: readonly string[]
  readonly skipped: readonly string[]
  dispose(): void
}

/** 直接安装一组服务包装(单元测试/组合装配);实例管理见 createHostReadGuardRegistry。 */
export function installHostReadGuards(
  deps: HostReadGuardDeps,
  services: Partial<Record<HostGuardServiceKey, unknown>>,
): HostReadGuardInstall {
  const restores: Array<() => void> = []
  const wrapped: string[] = []
  const skipped: string[] = []
  for (const key of HOST_GUARD_SERVICE_KEYS) {
    const service = services[key]
    const raw = service === undefined ? undefined : rawServiceOf(service)
    if (raw === undefined) continue
    const slot: WrapSlot = {
      slots: raw as Record<string, unknown>,
      service: raw,
      restores,
      wrapped,
      skipped,
    }
    installForService(deps, key, slot)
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

export interface HostReadGuardRegistryOptions {
  readonly deps: HostReadGuardDeps
  readonly disposers: Array<() => void>
  readonly onInstall?: (info: {
    readonly service: HostGuardServiceKey
    readonly wrapped: readonly string[]
    readonly skipped: readonly string[]
  }) => void
  readonly onUninstall?: (info: { readonly service: HostGuardServiceKey }) => void
}

export interface HostReadGuardRegistry {
  installOn(key: HostGuardServiceKey, service: unknown): (() => void) | undefined
  dispose(): void
}

/**
 * 按原始服务实例幂等的守卫注册表(同 terminal guard registry 口径):
 * traceable Proxy 解包到 `Symbol.for('cordis.original')`,同一实例重复调用返回已有
 * cleanup;服务 withdraw/re-provide 新实例时重新包装;cleanup 仅在当前仍为已包装
 * 方法时还原,并从 disposers 移除自身。
 */
export function createHostReadGuardRegistry(options: HostReadGuardRegistryOptions): HostReadGuardRegistry {
  const { deps, disposers, onInstall, onUninstall } = options
  const guards = new Map<HostGuardServiceKey, WeakMap<object, () => void>>()
  const active = new Set<() => void>()
  const installOn = (key: HostGuardServiceKey, service: unknown): (() => void) | undefined => {
    const raw = rawServiceOf(service)
    if (raw === undefined) return undefined
    let map = guards.get(key)
    if (map === undefined) {
      map = new WeakMap()
      guards.set(key, map)
    }
    const existing = map.get(raw)
    if (existing !== undefined) return existing
    const restores: Array<() => void> = []
    const wrapped: string[] = []
    const skipped: string[] = []
    const slot: WrapSlot = {
      slots: raw as Record<string, unknown>,
      service: raw,
      restores,
      wrapped,
      skipped,
    }
    installForService(deps, key, slot)
    let disposed = false
    const cleanup = (): void => {
      if (disposed) return
      disposed = true
      const current = guards.get(key)
      if (current?.get(raw) === cleanup) current.delete(raw)
      const index = disposers.indexOf(cleanup)
      if (index >= 0) disposers.splice(index, 1)
      for (const restore of restores.reverse()) restore()
      restores.length = 0
      active.delete(cleanup)
      onUninstall?.({ service: key })
    }
    map.set(raw, cleanup)
    active.add(cleanup)
    disposers.push(cleanup)
    onInstall?.({
      service: key,
      wrapped: wrapped.map(method => `${key}.${method}`),
      skipped: skipped.map(method => `${key}.${method}`),
    })
    return cleanup
  }
  return {
    installOn,
    dispose: () => {
      for (const cleanup of [...active]) cleanup()
    },
  }
}
