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
import { validatedUserRoot } from './tenant.ts'

/** 与 #260 融合的账号根校验解析器：非法账号/越界路径返回 undefined（由调用方降级/跳过）。 */
function defaultSafeRoot(tenantRoot: string, account: string): string | undefined {
  try {
    return validatedUserRoot(tenantRoot, account)
  } catch {
    return undefined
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
  audit: (event: AccessAuditEvent) => void
  log?: { error: (message: string) => void; log: (message: string) => void }
}

export type BootstrapIsolationResult =
  | { degraded: true; immediate: true; selfcheck?: undefined }
  | { degraded: boolean; immediate: false; selfcheck?: SelfcheckResult; error?: string }

/**
 * 启动期隔离门禁。返回 `{ degraded, immediate, selfcheck }`：
 * - 显式 `ETERNA_DEGRADED_MODE=1`：不调 `ensureOsIdentity`、不跑自检，强制完全访问=0；
 * - 任一账号 OS 身份补分配失败或账号名/根路径非法：强制降级（不跑自检）；
 * - 自检失败/异常：强制降级；成功：不降级。
 */
export function bootstrapIsolation(deps: BootstrapIsolationDeps): BootstrapIsolationResult {
  const env = deps.env ?? process.env
  const log = deps.log ?? console
  const forceDegraded = deps.forceDegradedMode ?? defaultForceDegradedMode
  const isDegraded = deps.isDegradedMode ?? defaultIsDegradedMode
  const fullAccessAllowed = deps.isFullAccessAllowed ?? defaultIsFullAccessAllowed
  const safeRoot = deps.safeRoot ?? defaultSafeRoot
  const runSelfcheck = deps.runSelfcheck ?? runIsolationSelfcheck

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

  const accounts: Array<{ account: string; userId: number; uid: number; gid: number; root: string }> = []
  const failures: string[] = []
  for (const user of deps.listUsers()) {
    if (!isValidAccountName(user.account)) {
      const message = `账号名非法（${String(user.account)}），跳过隔离自检并进入降级模式`
      log.error(`[eterna-access] ${message}`)
      failures.push(message)
      deps.audit({ kind: 'access.tenant', account: String(user.account), ok: false, detail: { action: 'os.identity', error: message } })
      continue
    }
    const root = safeRoot(deps.tenantRoot, user.account)
    if (root === undefined) {
      const message = `账号根路径非法（${user.account}），跳过隔离自检并进入降级模式`
      log.error(`[eterna-access] ${message}`)
      failures.push(message)
      deps.audit({ kind: 'access.tenant', account: user.account, ok: false, detail: { action: 'os.identity', error: message } })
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
      log.error(`[eterna-access] 账号 ${user.account} 的 OS 身份补分配失败：${message}`)
      failures.push(`账号 ${user.account} OS 身份补分配失败：${message}`)
      deps.audit({ kind: 'access.tenant', account: user.account, ok: false, detail: { action: 'os.identity', error: message } })
    }
  }
  if (failures.length > 0) {
    forceDegraded(env)
    log.error(`[eterna-access] 隔离基线账号准备失败，进入降级模式（已强制 ETERNA_ALLOW_FULL_ACCESS=0）：${failures.join('; ')}`)
    deps.audit({
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, reason: 'account-identity', checks: [], errors: failures },
    })
    return { degraded: true, immediate: false }
  }

  try {
    const result = runSelfcheck({
      ...deps.selfcheckDeps,
      tenantRoot: deps.tenantRoot,
      accounts,
    })
    if (!result.ok) {
      forceDegraded(env)
      const summary = result.checks.map(c => `${c.name}:${c.ok ? 'ok' : c.skipped ? 'skipped' : 'FAIL'}(${c.detail})`).join('; ')
      log.error(`[eterna-access] 隔离基线自检未通过，进入降级模式（已强制 ETERNA_ALLOW_FULL_ACCESS=0）：${summary}`)
    } else {
      log.log(`[eterna-access] 隔离基线自检通过（降级模式=关闭，完全访问=${fullAccessAllowed(env) ? '允许' : '禁用'}）`)
    }
    deps.audit({
      kind: 'access.isolation.selfcheck',
      ok: result.ok,
      detail: { ok: result.ok, degraded: result.degraded, checks: result.checks, warnings: result.warnings },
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
  subprocessChownPath?: SubprocessDropDeps['chownPath']
  subprocessLstatPath?: SubprocessDropDeps['lstatPath']
  subprocessAllowlist?: SubprocessDropDeps['allowlist']
  launcherDeps?: Omit<LandlockLauncherWrapDeps, 'log'>
}

/**
 * `ensureSandbox` 接线（可重复调用，只有首次生效）。
 * 顺序：sandboxPolicy 边界 wrap → 安装降权包装 → 非降级安装 landlock launcher wrap。
 */
export function createEnsureSandbox(deps: SandboxWiringDeps): () => void {
  const env = deps.env ?? process.env
  const isDegraded = defaultIsDegradedMode
  const warn = deps.logInfo ?? ((message: string) => { console.warn(message) })
  const errorLog = deps.logError ?? ((message: string) => { console.error(message) })
  const installBoundary = deps.installBoundary ?? installSandboxBoundary
  const installSubprocess = deps.installSubprocess ?? installSubprocessDrop
  const installLauncher = deps.installLauncher ?? installLandlockLauncherWrap
  const ctx = deps.reflect as SubprocessDropContext & LandlockLauncherWrapContext
  let done = false
  return () => {
    if (done) return
    done = true
    const policy = deps.policy() as never
    const boundaryDispose = installBoundary(deps.sandboxDeps, policy)
    if (boundaryDispose !== undefined) deps.addDisposer(boundaryDispose)
    deps.audit({ kind: 'access.sandbox.install', detail: { boundaryWrap: boundaryDispose !== undefined } })
    try {
      const subprocessDispose = installSubprocess(ctx, {
        tenantRoot: deps.tenantRoot,
        sessionOwner: deps.sandboxDeps.sessionOwner,
        accountOf: deps.sandboxDeps.accountOf,
        identityOf: deps.identityOf,
        resolveAccountForPath: deps.resolveAccountForPath,
        env,
        log: (message: string) => { warn(`[eterna-access] ${message}`) },
        chownPath: deps.subprocessChownPath,
        lstatPath: deps.subprocessLstatPath,
        allowlist: deps.subprocessAllowlist,
      })
      if (subprocessDispose !== undefined) deps.addDisposer(subprocessDispose)
      if (!isDegraded(env)) {
        deps.audit({ kind: 'access.isolation.subprocessDrop', detail: { installed: subprocessDispose !== undefined } })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errorLog(`[eterna-access] subprocess-drop 安装失败：${message}`)
      deps.audit({ kind: 'access.isolation.subprocessDrop', ok: false, detail: { action: 'install', error: message } })
    }
    try {
      if (!isDegraded(env)) {
        const launcherDispose = installLauncher(ctx, {
          ...deps.launcherDeps,
          env,
          log: (message: string) => { warn(`[eterna-access] ${message}`) },
        })
        if (launcherDispose !== undefined) deps.addDisposer(launcherDispose)
        deps.audit({ kind: 'access.isolation.landlockLauncher', detail: { wrapped: launcherDispose !== undefined } })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errorLog(`[eterna-access] landlock-launcher-wrap 安装失败：${message}`)
      deps.audit({ kind: 'access.isolation.landlockLauncher', ok: false, detail: { action: 'install', error: message } })
    }
  }
}
