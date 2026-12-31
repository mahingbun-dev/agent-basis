/**
 * 隔离① / 阶段0 启动接线（开发 84 §2.1；评审 m-6 抽取）。
 *
 * 将原先内联在 `plugin.ts` 的闭包逻辑抽为参数注入的纯编排：
 * - `bootstrapIsolation`：显式降级 / 账号 OS 身份补分配 / 启动自检 / 失败强制降级；
 * - `createIdentityResolver`：`identityOf`（降级返回 undefined、缓存、失败审计）；
 * - `createAccountPathResolver`：M-3 system-allowlist git 规则的 cwd → 账号 + uid 映射；
 * - `createEnsureSandbox`：`ensureSandbox` 接线（边界 wrap + subprocess-drop + launcher wrap）。
 *
 * 所有 I/O 与状态通过 deps 注入，便于 `degraded-mode.spec.ts` 直接断言。
 */
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AccessAuditEvent } from './audit.ts'
import { isValidAccountName } from './account-name.ts'
import type { EternaEnv } from './isolation-state.ts'
import {
  forceDegradedMode as defaultForceDegradedMode,
  isDegradedMode as defaultIsDegradedMode,
  isFullAccessAllowed as defaultIsFullAccessAllowed,
} from './isolation-state.ts'
import { runIsolationSelfcheck, type IsolationSelfcheckDeps, type SelfcheckResult } from './isolation-selfcheck.ts'
import { installSandboxBoundary, type SandboxDeps } from './sandbox.ts'
import { installSubprocessDrop, type AccountResolution, type SubprocessDropContext, type SubprocessDropDeps } from './subprocess-drop.ts'
import { installLandlockLauncherWrap, type LandlockLauncherWrapContext, type LandlockLauncherWrapDeps } from './landlock-launcher-wrap.ts'
import { withinRoot } from './within-root.ts'
import { validatedUserRoot } from './account-root.ts'

/** 使用 @eterna/access/account-root 的账号根校验解析器：非法账号/越界路径返回 undefined（按账号隔离/跳过）。 */
function defaultSafeRoot(tenantRoot: string, account: string): string | undefined {
  try {
    return validatedUserRoot(tenantRoot, account)
  } catch {
    return undefined
  }
}

/** 账号根是否存在（真实 lstat，不跟随符号链接；悬空符号链接也算存在，按异常交给自检）。 */
function defaultRootExists(root: string): boolean {
  try {
    lstatSync(root)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
  }
}

export interface IsolationUser {
  readonly id: number
  readonly account: string
}

export interface OsIdentity {
  readonly uid: number
  readonly gid: number
  readonly osUser: string
}

export interface BootstrapIsolationDeps {
  env?: EternaEnv
  tenantRoot: string
  listUsers: () => readonly IsolationUser[]
  ensureOsIdentity: (userId: number) => OsIdentity
  runSelfcheck?: (deps: IsolationSelfcheckDeps) => SelfcheckResult
  selfcheckDeps?: Partial<Omit<IsolationSelfcheckDeps, 'tenantRoot' | 'accounts'>>
  forceDegradedMode?: (env: EternaEnv) => void
  isDegradedMode?: (env: EternaEnv) => boolean
  isFullAccessAllowed?: (env: EternaEnv) => boolean
  safeRoot?: (tenantRoot: string, account: string) => string | undefined
  /** 账号级隔离名单查询/登记（单账号迁移/自检异常只隔离该账号，不全局降级）。 */
  isQuarantined?: (account: string) => boolean
  quarantineAccount?: (account: string, reason: string) => void
  /** 当前环境是否具备创建/管理系统账号的能力（默认要求有效 uid=0；非 root 按环境级不可用降级，不隔离账号）。 */
  canManageOsIdentities?: () => boolean
  /**
   * 账号是否已开通工作区（workspaces 表已有记录）。
   * 与 `rootExists` 配合区分两类账号（A/首启管理员开通顺序）：
   * - 未开通且账号根不存在 = 合法新账号（首次登录前待开通）：不隔离、不纳入自检、不在启动期补建身份，
   *   由首次登录的 provisioning 原子完成 OS 身份 + 账号根/.tmp；
   * - 其余（已开通但根缺失/权限归属异常，或未开通但根已存在且异常）= 已落盘账号，照常纳入自检，
   *   异常时按账号隔离，不放行。
   * 缺省视为已开通（保持既有调用方语义）。
   */
  hasProvisionedWorkspace?: (userId: number) => boolean
  /** 账号根是否存在（默认真实 lstat）；仅当 `hasProvisionedWorkspace` 明确返回 false 且根不存在时才判为待开通。 */
  rootExists?: (root: string) => boolean
  /** B1：users.db 已持久化 OS uid/gid 集合（自检专用账号避让，不得占用持久 uid）。 */
  reservedOsIds?: () => { uids: readonly number[]; gids: readonly number[] }
  audit: (event: AccessAuditEvent) => void
  log?: { error: (message: string) => void; log: (message: string) => void }
}

export type BootstrapIsolationResult =
  | { degraded: true; immediate: true; selfcheck?: undefined }
  | { degraded: boolean; immediate: false; selfcheck?: SelfcheckResult; error?: string }

/**
 * 启动期隔离门禁。返回 `{ degraded, immediate, selfcheck }`：
 * - 显式 `ETERNA_DEGRADED_MODE=1`：不调 `ensureOsIdentity`、不跑自检，强制完全访问=0；
 * - 非 root（无法创建/管理体系账号，环境级不可用）：不隔离任何账号、不调 ensureOsIdentity，
 *   强制降级（不创建 OS 用户/不装降权包装）；保证本地非 root 启动门禁仍可登录；
 * - 单账号 OS 身份补分配失败/账号名或根路径非法/已隔离：只隔离该账号（quarantineAccount +
 *   审计 + 不纳入自检对象），不把全实例拖入降级（B-1/B-5/M-3）；
 * - 自检失败/异常（环境级）：强制降级；成功：不降级。
 */
export function bootstrapIsolation(deps: BootstrapIsolationDeps): BootstrapIsolationResult {
  const env = deps.env ?? process.env
  const log = deps.log ?? console
  const forceDegraded = deps.forceDegradedMode ?? defaultForceDegradedMode
  const isDegraded = deps.isDegradedMode ?? defaultIsDegradedMode
  const fullAccessAllowed = deps.isFullAccessAllowed ?? defaultIsFullAccessAllowed
  const safeRoot = deps.safeRoot ?? defaultSafeRoot
  const runSelfcheck = deps.runSelfcheck ?? runIsolationSelfcheck
  const canManageOsIdentities = deps.canManageOsIdentities
    ?? (() => typeof process.geteuid === 'function' && process.geteuid() === 0)
  const rootExists = deps.rootExists ?? defaultRootExists

  if (isDegraded(env)) {
    forceDegraded(env)
    log.error(
      '[eterna-access] 隔离降级模式（环境变量 ETERNA_DEGRADED_MODE=1）：不创建 OS 用户、不改写权限、不迁移、'
        + '不安装降权/权限包装，且强制禁用完全访问模式。',
    )
    deps.audit({
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, reason: 'degraded-env', checks: [] },
    })
    return { degraded: true, immediate: true }
  }

  if (!canManageOsIdentities()) {
    forceDegraded(env)
    const reason = 'os-identity-unavailable'
    const message = '当前进程无 root 权限，无法创建/管理体系账号，隔离基线不可用，进入降级模式（已强制 ETERNA_ALLOW_FULL_ACCESS=0）；不隔离账号'
    log.error(`[eterna-access] ${message}`)
    deps.audit({
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, reason, checks: [] },
    })
    return { degraded: true, immediate: false, error: reason }
  }

  const accounts: Array<{ account: string; userId: number; uid: number; gid: number; root: string }> = []
  const quarantinedAccounts: string[] = []
  const pendingAccounts: string[] = []
  const isolate = (account: string, reason: string, errorForAudit: string): void => {
    if (deps.isQuarantined?.(account) !== true) {
      deps.quarantineAccount?.(account, reason)
    }
    quarantinedAccounts.push(account)
    log.error(`[eterna-access] 账号 ${account} 已隔离（${reason}）；其他账号继续运行，不触发全实例降级`)
    deps.audit({
      kind: 'access.tenant',
      account,
      ok: false,
      detail: { action: 'isolation.quarantine', error: errorForAudit, reason },
    })
  }
  for (const user of deps.listUsers()) {
    if (!isValidAccountName(user.account)) {
      isolate(String(user.account), '账号名非法', `账号名非法（${String(user.account)}）`)
      continue
    }
    if (deps.isQuarantined?.(user.account) === true) {
      quarantinedAccounts.push(user.account)
      log.log(`[eterna-access] 跳过已隔离账号 ${user.account}（不参与启动自检/子进程解析）`)
      continue
    }
    const root = safeRoot(deps.tenantRoot, user.account)
    if (root === undefined) {
      isolate(user.account, '账号根路径非法', `账号根路径非法（${user.account}）`)
      continue
    }
    // 首次登录前待开通的合法新账号（如 root 非降级空库首启刚 seed 的管理员）：
    // 尚未落盘任何账号根/工作区，不隔离、不纳入自检；由首次登录 provisioning 创建身份+根。
    // 已开通但根缺失，或根已存在（不论是否开通）都不算待开通，照常校验，异常按账号隔离。
    const provisioned = deps.hasProvisionedWorkspace?.(user.id) ?? true
    if (!provisioned && !rootExists(root)) {
      pendingAccounts.push(user.account)
      log.log(`[eterna-access] 账号 ${user.account} 尚未开通工作区（待首次登录按需创建账号根与 OS 身份），跳过启动自检`)
      continue
    }
    try {
      const ensured = deps.ensureOsIdentity(user.id)
      if (!Number.isSafeInteger(ensured.uid) || ensured.uid <= 0 || !Number.isSafeInteger(ensured.gid) || ensured.gid <= 0) {
        throw new Error('OS 身份 uid/gid 无效')
      }
      accounts.push({ account: user.account, userId: user.id, uid: ensured.uid, gid: ensured.gid, root })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      isolate(user.account, `OS 身份补分配失败：${message}`, `OS 身份补分配失败：${message}`)
    }
  }

  try {
    const reserved = deps.reservedOsIds?.()
    const result = runSelfcheck({
      ...deps.selfcheckDeps,
      tenantRoot: deps.tenantRoot,
      accounts,
      ...(reserved !== undefined ? { reservedUids: reserved.uids, reservedGids: reserved.gids } : {}),
      ...(quarantinedAccounts.length > 0 ? { skippedQuarantinedAccounts: quarantinedAccounts } : {}),
    })
    if (result.ready === undefined) {
      result.ready = result.ok && (result.isolatedAccounts?.length ?? 0) === 0 && quarantinedAccounts.length === 0
    } else if (quarantinedAccounts.length > 0) {
      result.ready = false
    }
    // 自检识别出的账号根异常账号同样按账号隔离（不拉全实例失败）。
    for (const isolated of result.isolatedAccounts ?? []) {
      if (deps.isQuarantined?.(isolated) !== true) {
        deps.quarantineAccount?.(isolated, '自检账号根异常（已隔离）')
      }
      if (!quarantinedAccounts.includes(isolated)) quarantinedAccounts.push(isolated)
      deps.audit({
        kind: 'access.tenant',
        account: isolated,
        ok: false,
        detail: { action: 'isolation.quarantine', reason: '自检账号根异常' },
      })
    }
    if (!result.ok) {
      forceDegraded(env)
      const summary = result.checks.map(c => `${c.name}:${c.ok ? 'ok' : c.skipped ? 'skipped' : 'FAIL'}(${c.detail})`).join('; ')
      log.error(`[eterna-access] 隔离基线自检未通过，进入降级模式（已强制 ETERNA_ALLOW_FULL_ACCESS=0）：${summary}`)
    } else {
      const isolatedNote = quarantinedAccounts.length > 0 ? `；隔离账号=${quarantinedAccounts.join(',')}` : ''
      log.log(`[eterna-access] 隔离基线自检通过（降级模式=关闭，完全访问=${fullAccessAllowed(env) ? '允许' : '禁用'}${isolatedNote}）`)
    }
    deps.audit({
      kind: 'access.isolation.selfcheck',
      ok: result.ok,
      detail: {
        ok: result.ok,
        degraded: result.degraded,
        checks: result.checks,
        warnings: result.warnings,
        ...(quarantinedAccounts.length > 0 ? { quarantinedAccounts } : {}),
        ...(pendingAccounts.length > 0 ? { pendingAccounts } : {}),
      },
    })
    return { degraded: !result.ok, immediate: false, selfcheck: result }
  } catch (error) {
    forceDegraded(env)
    const message = error instanceof Error ? error.message : String(error)
    log.error(`[eterna-access] 隔离基线自检异常，进入降级模式：${message}`)
    deps.audit({ kind: 'access.isolation.selfcheck', ok: false, detail: { ok: false, degraded: true, error: message, checks: [] } })
    return { degraded: true, immediate: false, error: message }
  }
}

export interface IdentityResolverDeps {
  env?: EternaEnv
  ensureOsIdentity: (userId: number) => { uid: number; gid: number }
  cache?: Map<number, { uid: number; gid: number }>
  isDegradedMode?: (env: EternaEnv) => boolean
  isQuarantined?: (account: string) => boolean
  audit?: (event: AccessAuditEvent) => void
  logError?: (message: string, error: unknown) => void
}

/** `identityOf` 闭包：降级返回 undefined；缓存成功结果；失败审计并返回 undefined（调用方 fail-closed）。 */
export function createIdentityResolver(
  deps: IdentityResolverDeps,
): (userId: number, account: string) => { uid: number; gid: number } | undefined {
  const env = deps.env ?? process.env
  const cache = deps.cache ?? new Map<number, { uid: number; gid: number }>()
  const isDegraded = deps.isDegradedMode ?? defaultIsDegradedMode
  const logError = deps.logError ?? ((message: string, error: unknown) => { console.error(message, error) })
  return (userId, account) => {
    if (isDegraded(env)) return undefined
    if (!isValidAccountName(account)) return undefined
    if (deps.isQuarantined?.(account) === true) return undefined
    const cached = cache.get(userId)
    if (cached !== undefined) return cached
    try {
      const ensured = deps.ensureOsIdentity(userId)
      if (!Number.isSafeInteger(ensured.uid) || ensured.uid <= 0 || !Number.isSafeInteger(ensured.gid) || ensured.gid <= 0) {
        throw new Error('OS 身份 uid/gid 无效')
      }
      const identity = { uid: ensured.uid, gid: ensured.gid }
      cache.set(userId, identity)
      return identity
    } catch (error) {
      logError('[eterna-access] subprocess-drop 身份解析失败：', error)
      deps.audit?.({
        kind: 'access.isolation.subprocessDrop',
        account,
        ok: false,
        detail: { action: 'identity', error: error instanceof Error ? error.message : String(error) },
      })
      return undefined
    }
  }
}

export interface AccountPathResolverDeps {
  env?: EternaEnv
  tenantRoot: string
  listUsers: () => readonly IsolationUser[]
  identityOf: (userId: number, account: string) => { uid: number; gid: number } | undefined
  isDegradedMode?: (env: EternaEnv) => boolean
  isQuarantined?: (account: string) => boolean
  safeRoot?: (tenantRoot: string, account: string) => string | undefined
}

/**
 * M-3：把子进程 cwd 解析为该路径所属账号根对应的账号与 OS 身份；
 * 仅用于 `workspace-changes` git 允许清单（配合 argv 形状/子命令/环境变量白名单）。
 */
export function createAccountPathResolver(
  deps: AccountPathResolverDeps,
): (path: string) => AccountResolution | undefined {
  const env = deps.env ?? process.env
  const isDegraded = deps.isDegradedMode ?? defaultIsDegradedMode
  const safeRoot = deps.safeRoot ?? defaultSafeRoot
  return (path) => {
    if (isDegraded(env)) return undefined
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) return undefined
    const resolved = resolve(path)
    for (const user of deps.listUsers()) {
      if (deps.isQuarantined?.(user.account) === true) continue
      const root = safeRoot(deps.tenantRoot, user.account)
      if (root === undefined || !withinRoot(resolved, root)) continue
      const identity = deps.identityOf(user.id, user.account)
      if (identity === undefined) return undefined
      if (
        !Number.isSafeInteger(identity.uid) || identity.uid <= 0
        || !Number.isSafeInteger(identity.gid) || identity.gid <= 0
      ) return undefined
      return { account: user.account, uid: identity.uid, gid: identity.gid }
    }
    return undefined
  }
}

export interface SandboxWiringDeps {
  reflect?: { get(name: string, strict?: boolean): unknown }
  tenantRoot: string
  sandboxDeps: SandboxDeps
  identityOf: (userId: number, account: string) => { uid: number; gid: number } | undefined
  resolveAccountForPath?: (path: string) => AccountResolution | undefined
  env?: EternaEnv
  policy: () => unknown
  addDisposer: (dispose: () => void) => void
  audit: (event: AccessAuditEvent) => void
  logInfo?: (message: string) => void
  logError?: (message: string) => void
  installBoundary?: typeof installSandboxBoundary
  installSubprocess?: typeof installSubprocessDrop
  installLauncher?: typeof installLandlockLauncherWrap
  subprocessFchown?: SubprocessDropDeps['fchown']
  subprocessLandlockLauncher?: SubprocessDropDeps['landlockLauncher']
  subprocessAllowlist?: SubprocessDropDeps['allowlist']
  launcherDeps?: Omit<LandlockLauncherWrapDeps, 'log'>
}

interface SandboxComponentState {
  /** 当前已成功包装（并持有 disposer）的服务实例；实例替换/释放时清空。 */
  wrappedInstance: object | undefined
  dispose: (() => void) | undefined
  /** 插件级清理闭包是否已登记（每个组件至多一次）。 */
  registered: boolean
  /** 服务缺席的 ok:false 审计是否已写（避免每个请求重复刷）。 */
  missingAudited: boolean
  /** 最近一次失败（异常/安装器未包装）针对的实例与 key，用于失败审计/日志去重。 */
  failureInstance: object | undefined
  failureKey: string | undefined
  /** 安装器日志去重（同一实例重复返回 undefined 时不每次请求都刷屏）。 */
  lastLog: string | undefined
}

function createComponentState(): SandboxComponentState {
  return {
    wrappedInstance: undefined,
    dispose: undefined,
    registered: false,
    missingAudited: false,
    failureInstance: undefined,
    failureKey: undefined,
    lastLog: undefined,
  }
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/**
 * 取服务的稳定实例标识：Cordis `ctx.reflect.get` 对可追踪服务每次返回新的 traceable Proxy，
 * 不能直接用代理身份比较；沿 `cordis.original` 解包到真实实例后再比对（M-1/M-4）。
 */
export function serviceInstanceOf(value: unknown): object | undefined {
  if (value === null || typeof value !== 'object') return undefined
  let current = value as Record<PropertyKey, unknown>
  for (let depth = 0; depth < 8; depth += 1) {
    const original = current[CORDIS_ORIGINAL]
    if (original === undefined || original === current || original === null || typeof original !== 'object') break
    current = original as Record<PropertyKey, unknown>
  }
  return current
}

/**
 * `ensureSandbox` 接线（可重复调用；按组件独立追踪，不设单一 done 闩锁）。
 *
 * 顺序：sandboxPolicy 边界 wrap → 安装降权包装 → 非降级安装 landlock launcher wrap。
 * - 依赖服务缺席时写 ok:false 审计（service-missing），后续请求/`ctx.inject` 就绪回调重试；
 * - 每个组件记录被包装的服务实例：同一实例幂等不重复安装；实例被替换（热重载/重新 provide）
 *   时先释放旧包装，再对新实例重装；安装失败不标记完成，后续可重试。
 * - 降级模式明确跳过 subprocess/launcher（不写 installed 审计、不登记 disposer）。
 */
export function createEnsureSandbox(deps: SandboxWiringDeps): () => void {
  const env = deps.env ?? process.env
  const isDegraded = defaultIsDegradedMode
  const warn = deps.logInfo ?? ((message: string) => { console.warn(message) })
  const errorLog = deps.logError ?? ((message: string) => { console.error(message) })
  const installBoundary = deps.installBoundary ?? installSandboxBoundary
  const installSubprocess = deps.installSubprocess ?? installSubprocessDrop
  const installLauncher = deps.installLauncher ?? installLandlockLauncherWrap
  // 上游插件 ctx 以 `ctx.reflect.get(...)` 暴露服务；这里显式包成 { reflect } 供
  // installSubprocessDrop / installLandlockLauncherWrap 解析服务（m-8）。
  const ctx = { reflect: deps.reflect } as SubprocessDropContext & LandlockLauncherWrapContext
  const boundary = createComponentState()
  const subprocess = createComponentState()
  const launcher = createComponentState()

  const release = (state: SandboxComponentState, label: string): void => {
    const dispose = state.dispose
    state.dispose = undefined
    state.wrappedInstance = undefined
    state.failureInstance = undefined
    state.failureKey = undefined
    state.lastLog = undefined
    if (dispose !== undefined) {
      try {
        dispose()
      } catch (error) {
        errorLog(`[eterna-access] ${label} 释放旧包装失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const registerCleanup = (state: SandboxComponentState, label: string): void => {
    if (state.registered) return
    state.registered = true
    deps.addDisposer(() => { release(state, label) })
  }

  const componentLog = (state: SandboxComponentState) => (message: string): void => {
    if (state.lastLog === message) return
    state.lastLog = message
    warn(`[eterna-access] ${message}`)
  }

  const auditMissing = (
    state: SandboxComponentState,
    label: string,
    kind: string,
    flag: Record<string, unknown>,
    service: string,
  ): void => {
    if (state.wrappedInstance !== undefined || state.dispose !== undefined) release(state, label)
    state.failureInstance = undefined
    state.failureKey = undefined
    state.lastLog = undefined
    if (state.missingAudited) return
    state.missingAudited = true
    deps.audit({
      kind,
      ok: false,
      detail: { action: 'install', ...flag, reason: 'service-missing', service },
    })
  }

  const auditUnavailable = (
    state: SandboxComponentState,
    current: object,
    kind: string,
    flag: Record<string, unknown>,
    service: string,
  ): void => {
    if (state.failureInstance === current && state.failureKey === 'service-unavailable') return
    state.failureInstance = current
    state.failureKey = 'service-unavailable'
    deps.audit({
      kind,
      ok: false,
      detail: { action: 'install', ...flag, reason: 'service-unavailable', service },
    })
  }

  const auditError = (
    state: SandboxComponentState,
    current: object,
    kind: string,
    label: string,
    error: unknown,
  ): void => {
    const message = error instanceof Error ? error.message : String(error)
    if (state.failureInstance === current && state.failureKey === message) return
    state.failureInstance = current
    state.failureKey = message
    state.lastLog = undefined
    errorLog(`[eterna-access] ${label} 安装失败：${message}`)
    deps.audit({ kind, ok: false, detail: { action: 'install', error: message } })
  }

  const ensureBoundary = (): void => {
    let raw: unknown
    try {
      raw = deps.policy()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errorLog(`[eterna-access] sandboxPolicy 读取失败：${message}`)
      deps.audit({ kind: 'access.sandbox.install', ok: false, detail: { action: 'install', error: message } })
      return
    }
    const current = serviceInstanceOf(raw)
    if (current === undefined) {
      auditMissing(boundary, 'sandbox-boundary', 'access.sandbox.install', { boundaryWrap: false }, 'sandboxPolicy')
      return
    }
    boundary.missingAudited = false
    if (boundary.wrappedInstance === current) return
    if (boundary.wrappedInstance !== undefined) release(boundary, 'sandbox-boundary')
    try {
      const dispose = installBoundary(deps.sandboxDeps, raw as never)
      if (typeof dispose === 'function') {
        boundary.wrappedInstance = current
        boundary.dispose = dispose
        boundary.failureInstance = undefined
        boundary.failureKey = undefined
        boundary.lastLog = undefined
        registerCleanup(boundary, 'sandbox-boundary')
        deps.audit({ kind: 'access.sandbox.install', detail: { boundaryWrap: true } })
      } else {
        auditUnavailable(boundary, current, 'access.sandbox.install', { boundaryWrap: false }, 'sandboxPolicy')
      }
    } catch (error) {
      auditError(boundary, current, 'access.sandbox.install', 'sandbox-boundary', error)
    }
  }

  const ensureSubprocess = (): void => {
    if (isDegraded(env)) {
      // 降级模式明确跳过：不调用安装器、不写降级审计、不登记 disposer。
      if (subprocess.wrappedInstance !== undefined) release(subprocess, 'subprocess-drop')
      subprocess.missingAudited = false
      return
    }
    const raw = deps.reflect?.get('subprocess', false)
    const current = serviceInstanceOf(raw)
    if (current === undefined) {
      auditMissing(subprocess, 'subprocess-drop', 'access.isolation.subprocessDrop', { installed: false }, 'subprocess')
      return
    }
    subprocess.missingAudited = false
    if (subprocess.wrappedInstance === current) return
    if (subprocess.wrappedInstance !== undefined) release(subprocess, 'subprocess-drop')
    try {
      const subprocessDispose = installSubprocess(ctx, {
        tenantRoot: deps.tenantRoot,
        sessionOwner: deps.sandboxDeps.sessionOwner,
        accountOf: deps.sandboxDeps.accountOf,
        identityOf: deps.identityOf,
        resolveAccountForPath: deps.resolveAccountForPath,
        env,
        log: componentLog(subprocess),
        fchown: deps.subprocessFchown,
        landlockLauncher: deps.subprocessLandlockLauncher,
        allowlist: deps.subprocessAllowlist,
      })
      if (typeof subprocessDispose === 'function') {
        subprocess.wrappedInstance = current
        subprocess.dispose = subprocessDispose
        subprocess.failureInstance = undefined
        subprocess.failureKey = undefined
        subprocess.lastLog = undefined
        registerCleanup(subprocess, 'subprocess-drop')
        deps.audit({ kind: 'access.isolation.subprocessDrop', detail: { installed: true } })
      } else {
        auditUnavailable(subprocess, current, 'access.isolation.subprocessDrop', { installed: false }, 'subprocess')
      }
    } catch (error) {
      auditError(subprocess, current, 'access.isolation.subprocessDrop', 'subprocess-drop', error)
    }
  }

  const ensureLauncher = (): void => {
    if (isDegraded(env)) {
      if (launcher.wrappedInstance !== undefined) release(launcher, 'landlock-launcher-wrap')
      launcher.missingAudited = false
      return
    }
    const raw = deps.reflect?.get('sandbox', false)
    const current = serviceInstanceOf(raw)
    if (current === undefined) {
      auditMissing(launcher, 'landlock-launcher-wrap', 'access.isolation.landlockLauncher', { wrapped: false }, 'sandbox')
      return
    }
    launcher.missingAudited = false
    if (launcher.wrappedInstance === current) return
    if (launcher.wrappedInstance !== undefined) release(launcher, 'landlock-launcher-wrap')
    try {
      const launcherDispose = installLauncher(ctx, {
        ...deps.launcherDeps,
        env,
        log: componentLog(launcher),
      })
      if (typeof launcherDispose === 'function') {
        launcher.wrappedInstance = current
        launcher.dispose = launcherDispose
        launcher.failureInstance = undefined
        launcher.failureKey = undefined
        launcher.lastLog = undefined
        registerCleanup(launcher, 'landlock-launcher-wrap')
        deps.audit({ kind: 'access.isolation.landlockLauncher', detail: { wrapped: true } })
      } else {
        auditUnavailable(launcher, current, 'access.isolation.landlockLauncher', { wrapped: false }, 'sandbox')
      }
    } catch (error) {
      auditError(launcher, current, 'access.isolation.landlockLauncher', 'landlock-launcher-wrap', error)
    }
  }

  return () => {
    ensureBoundary()
    ensureSubprocess()
    ensureLauncher()
  }
}
