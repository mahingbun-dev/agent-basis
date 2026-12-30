/**
 * 开发 84 §4.1 degraded-mode.spec.ts：
 * 验证启动期隔离门禁（bootstrapIsolation）、身份解析闭包（identityOf）、
 * M-3 账号路径解析（uidForPath）与 ensureSandbox 接线的降级/失败/幂等语义。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import {
  bootstrapIsolation,
  createAccountPathResolver,
  createEnsureSandbox,
  createIdentityResolver,
} from '../src/isolation-wiring.ts'
import type { IsolationSelfcheckDeps, SelfcheckResult } from '../src/isolation-selfcheck.ts'
import type { SandboxDeps } from '../src/sandbox.ts'
import { installSubprocessDrop } from '../src/subprocess-drop.ts'

const OK_RESULT: SelfcheckResult = {
  ok: true,
  degraded: false,
  warnings: ['w1'],
  checks: [
    { name: 'drop-privileges', ok: true, detail: 'ok' },
    { name: 'account-root-write', ok: true, detail: 'ok' },
    { name: 'landlock-ro-write-deny', ok: true, detail: 'ok' },
    { name: 'authenticity', ok: true, detail: 'ok' },
    { name: 'cross-account', ok: true, detail: 'ok' },
  ],
}

const FAIL_RESULT: SelfcheckResult = {
  ok: false,
  degraded: true,
  warnings: [],
  checks: [
    { name: 'drop-privileges', ok: false, detail: 'denied' },
    { name: 'account-root-write', ok: false, detail: 'no' },
    { name: 'landlock-ro-write-deny', ok: false, detail: 'no' },
    { name: 'authenticity', ok: false, detail: 'no' },
    { name: 'cross-account', ok: false, detail: 'no' },
  ],
}

function fakeLog(): { error: string[]; log: string[]; logger: { error: (m: string) => void; log: (m: string) => void } } {
  const error: string[] = []
  const log: string[] = []
  return { error, log, logger: { error: (m: string) => { error.push(m) }, log: (m: string) => { log.push(m) } } }
}

describe('bootstrapIsolation（降级门禁）', () => {
  it('显式 ETERNA_DEGRADED_MODE=1：不调 ensureOsIdentity、不跑自检，强制完全访问=0', () => {
    const env: Record<string, string | undefined> = { ETERNA_DEGRADED_MODE: '1', ETERNA_ALLOW_FULL_ACCESS: '1' }
    const ensureOsIdentity = vi.fn()
    const runSelfcheck = vi.fn()
    const audit: AccessAuditEvent[] = []
    const { logger, error } = fakeLog()
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }],
      ensureOsIdentity,
      runSelfcheck,
      audit: event => audit.push(event),
      log: logger,
    })
    expect(result).toEqual({ degraded: true, immediate: true })
    expect(ensureOsIdentity).not.toHaveBeenCalled()
    expect(runSelfcheck).not.toHaveBeenCalled()
    expect(env['ETERNA_ALLOW_FULL_ACCESS']).toBe('0')
    expect(env['ETERNA_DEGRADED_MODE']).toBe('1')
    expect(error.join('\n')).toContain('降级模式')
    expect(audit).toEqual([{
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, reason: 'degraded-env', checks: [] },
    }])
  })

  it('非 root/无法管理 OS 身份（环境级）：不调 ensureOsIdentity、不隔离账号、强制降级', () => {
    const env: Record<string, string | undefined> = { ETERNA_ALLOW_FULL_ACCESS: '1' }
    const ensureOsIdentity = vi.fn()
    const runSelfcheck = vi.fn()
    const quarantined: string[] = []
    const audit: AccessAuditEvent[] = []
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      listUsers: () => [{ id: 1, account: 'verify-eterna-admin' }],
      ensureOsIdentity,
      canManageOsIdentities: () => false,
      runSelfcheck,
      quarantineAccount: (account) => { quarantined.push(account) },
      audit: event => audit.push(event),
      log: fakeLog().logger,
    })
    expect(result).toMatchObject({ degraded: true, immediate: false, error: 'os-identity-unavailable' })
    expect(ensureOsIdentity).not.toHaveBeenCalled()
    expect(runSelfcheck).not.toHaveBeenCalled()
    expect(quarantined).toEqual([])
    expect(env['ETERNA_DEGRADED_MODE']).toBe('1')
    expect(env['ETERNA_ALLOW_FULL_ACCESS']).toBe('0')
    expect(audit.at(-1)).toMatchObject({
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, reason: 'os-identity-unavailable', checks: [] },
    })
  })

  it('自检通过：不降级、透传 warnings 与 checks，账号含 root/uid/gid', () => {
    const env: Record<string, string | undefined> = {}
    const ensureOsIdentity = vi.fn(() => ({ uid: 1001, gid: 1001, osUser: 'eterna-u1' }))
    const runSelfcheck = vi.fn((deps: IsolationSelfcheckDeps) => {
      expect(deps.tenantRoot).toBe('/srv/eterna/workspaces')
      expect(deps.accounts).toEqual([{ account: 'alice', userId: 1, uid: 1001, gid: 1001, root: '/srv/eterna/workspaces/alice' }])
      return OK_RESULT
    })
    const audit: AccessAuditEvent[] = []
    const { logger, log } = fakeLog()
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }],
      ensureOsIdentity,
      runSelfcheck,
      audit: event => audit.push(event),
      log: logger,
    })
    expect(result.degraded).toBe(false)
    expect(result.immediate).toBe(false)
    if (!result.immediate) expect(result.selfcheck).toBe(OK_RESULT)
    expect(ensureOsIdentity).toHaveBeenCalledWith(1)
    expect(env['ETERNA_DEGRADED_MODE']).toBeUndefined()
    expect(log.join('\n')).toContain('隔离基线自检通过')
    expect(audit.at(-1)).toMatchObject({
      kind: 'access.isolation.selfcheck',
      ok: true,
      detail: { ok: true, degraded: false, warnings: ['w1'] },
    })
  })

  it('自检失败：强制降级（完全访问=0），保留失败详情并告警', () => {
    const env: Record<string, string | undefined> = { ETERNA_ALLOW_FULL_ACCESS: '1' }
    const audit: AccessAuditEvent[] = []
    const { logger, error } = fakeLog()
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }],
      ensureOsIdentity: () => ({ uid: 1001, gid: 1001, osUser: 'eterna-u1' }),
      runSelfcheck: () => FAIL_RESULT,
      audit: event => audit.push(event),
      log: logger,
    })
    expect(result.degraded).toBe(true)
    expect(env['ETERNA_DEGRADED_MODE']).toBe('1')
    expect(env['ETERNA_ALLOW_FULL_ACCESS']).toBe('0')
    expect(error.join('\n')).toContain('隔离基线自检未通过')
    expect(error.join('\n')).toContain('drop-privileges:FAIL(denied)')
    expect(audit.at(-1)).toMatchObject({ kind: 'access.isolation.selfcheck', ok: false })
  })

  it('自检抛异常：强制降级并记录 error 审计', () => {
    const env: Record<string, string | undefined> = {}
    const audit: AccessAuditEvent[] = []
    const { logger } = fakeLog()
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }],
      ensureOsIdentity: () => ({ uid: 1001, gid: 1001, osUser: 'eterna-u1' }),
      runSelfcheck: () => { throw new Error('boom') },
      audit: event => audit.push(event),
      log: logger,
    })
    expect(result).toMatchObject({ degraded: true, immediate: false, error: 'boom' })
    expect(env['ETERNA_DEGRADED_MODE']).toBe('1')
    expect(audit.at(-1)).toMatchObject({
      kind: 'access.isolation.selfcheck',
      ok: false,
      detail: { ok: false, degraded: true, error: 'boom', checks: [] },
    })
  })

  it('单账号 OS 身份失败/账号名非法/uid=0/safeRoot 非法：只隔离该账号，不全局降级', () => {
    const cases = [
      { label: 'useradd boom', bad: { id: 1, account: 'alice' }, ensure: () => { throw new Error('useradd boom') } },
      { label: '非法账号名', bad: { id: 2, account: '../evil' }, ensure: () => ({ uid: 1002, gid: 1002, osUser: 'x' }) },
      { label: '遗留账号 _ops', bad: { id: 4, account: '_ops' }, ensure: () => ({ uid: 1004, gid: 1004, osUser: 'x' }) },
      { label: '遗留账号 -svc', bad: { id: 5, account: '-svc' }, ensure: () => ({ uid: 1005, gid: 1005, osUser: 'x' }) },
      { label: '遗留账号 .bot', bad: { id: 6, account: '.bot' }, ensure: () => ({ uid: 1006, gid: 1006, osUser: 'x' }) },
      { label: '遗留账号 ..', bad: { id: 7, account: '..' }, ensure: () => ({ uid: 1007, gid: 1007, osUser: 'x' }) },
      { label: 'OS 身份 uid/gid 无效', bad: { id: 3, account: 'carol' }, ensure: () => ({ uid: 0, gid: 1003, osUser: 'x' }) },
    ]
    for (const scenario of cases) {
      const env: Record<string, string | undefined> = { ETERNA_ALLOW_FULL_ACCESS: '1' }
      const quarantined: Array<{ account: string; reason: string }> = []
      const runSelfcheck = vi.fn(() => OK_RESULT)
      const audit: AccessAuditEvent[] = []
      const { logger, error } = fakeLog()
      const result = bootstrapIsolation({
        env,
        tenantRoot: '/srv/eterna/workspaces',
        canManageOsIdentities: () => true,
        listUsers: () => [scenario.bad, { id: 99, account: 'bob' }],
        ensureOsIdentity: (id) => {
          if (id === scenario.bad.id) return scenario.ensure()
          return { uid: 1099, gid: 1099, osUser: 'eterna-u99' }
        },
        runSelfcheck,
        quarantineAccount: (account, reason) => { quarantined.push({ account, reason }) },
        audit: event => audit.push(event),
        log: logger,
      })
      expect(result, scenario.label).toMatchObject({ degraded: false, immediate: false })
      expect(quarantined.map(q => q.account), scenario.label).toEqual([scenario.bad.account])
      expect(runSelfcheck, scenario.label).toHaveBeenCalledTimes(1)
      const passed = (runSelfcheck.mock.calls[0] as unknown[])[0] as { accounts: Array<{ account: string }> }
      expect(passed.accounts.map(a => a.account), scenario.label).toEqual(['bob'])
      expect(env['ETERNA_DEGRADED_MODE'], scenario.label).toBeUndefined()
      expect(env['ETERNA_ALLOW_FULL_ACCESS'], scenario.label).toBe('1')
      expect(audit.some(e => e.detail?.action === 'isolation.quarantine'), scenario.label).toBe(true)
      expect(error.join('\n'), scenario.label).toContain('已隔离')
    }

    const env: Record<string, string | undefined> = {}
    const quarantined: string[] = []
    const runSelfcheck = vi.fn(() => OK_RESULT)
    bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }],
      ensureOsIdentity: () => ({ uid: 1001, gid: 1001, osUser: 'x' }),
      runSelfcheck,
      safeRoot: () => undefined,
      quarantineAccount: (account) => { quarantined.push(account) },
      audit: () => {},
      log: fakeLog().logger,
    })
    expect(quarantined).toEqual(['alice'])
    expect(runSelfcheck).toHaveBeenCalledTimes(1)
  })

  it('已隔离账号跳过 OS 身份与自检账号列表；自检返回 isolatedAccounts 也登记隔离', () => {
    const env: Record<string, string | undefined> = {}
    const quarantined: string[] = []
    const ensure = vi.fn(() => ({ uid: 1001, gid: 1001, osUser: 'eterna-u1' }))
    const audit: AccessAuditEvent[] = []
    const selfcheckResult: SelfcheckResult = { ...OK_RESULT, isolatedAccounts: ['bob'] }
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }],
      ensureOsIdentity: ensure,
      isQuarantined: account => account === 'bob',
      quarantineAccount: (account) => { quarantined.push(account) },
      runSelfcheck: (deps) => {
        expect(deps.accounts?.map(a => a.account)).toEqual(['alice'])
        return selfcheckResult
      },
      audit: event => audit.push(event),
      log: fakeLog().logger,
    })
    expect(result.degraded).toBe(false)
    expect(ensure).toHaveBeenCalledTimes(1)
    expect(quarantined).toEqual([])
    expect(audit.some(e => e.detail?.action === 'isolation.quarantine' && e.account === 'bob')).toBe(true)
    const final = audit.at(-1)
    expect(final?.detail).toMatchObject({ quarantinedAccounts: ['bob'] })
  })
  it('A/首启待开通分类：未开通且根不存在=待开通（不隔离/不建身份/不入自检）；已开通或根已存在=照常校验', () => {
    const env: Record<string, string | undefined> = {}
    const ensured: number[] = []
    const quarantined: string[] = []
    const audit: AccessAuditEvent[] = []
    const { logger, log } = fakeLog()
    let selfcheckAccounts: string[] = []
    const result = bootstrapIsolation({
      env,
      tenantRoot: '/srv/eterna/workspaces',
      canManageOsIdentities: () => true,
      listUsers: () => [
        { id: 1, account: 'alice' },
        { id: 2, account: 'bob' },
        { id: 3, account: 'carol' },
      ],
      hasProvisionedWorkspace: userId => userId === 2,
      rootExists: root => root.endsWith('/carol'),
      ensureOsIdentity: (userId) => {
        ensured.push(userId)
        return { uid: 1000 + userId, gid: 1000 + userId, osUser: `eterna-u${String(userId)}` }
      },
      runSelfcheck: (deps) => {
        selfcheckAccounts = (deps.accounts ?? []).flatMap(a => a.account === undefined ? [] : [a.account])
        return OK_RESULT
      },
      quarantineAccount: (account) => { quarantined.push(account) },
      audit: event => audit.push(event),
      log: logger,
    })
    expect(result).toMatchObject({ degraded: false, immediate: false })
    // alice：未开通且根不存在 → 待开通跳过；bob：已开通但根缺失 → 纳入自检；carol：未开通但根已存在 → 纳入自检
    expect(ensured).toEqual([2, 3])
    expect(selfcheckAccounts).toEqual(['bob', 'carol'])
    expect(quarantined).toEqual([])
    expect(log.join('\n')).toContain('alice 尚未开通工作区')
    expect(audit.at(-1)).toMatchObject({
      kind: 'access.isolation.selfcheck',
      ok: true,
      detail: { ok: true, pendingAccounts: ['alice'] },
    })
    expect(audit.at(-1)?.detail?.quarantinedAccounts).toBeUndefined()
  })
})

describe('createIdentityResolver（identityOf）', () => {
  it('降级模式直接 undefined，不调 ensureOsIdentity', () => {
    const ensure = vi.fn()
    const resolve = createIdentityResolver({
      env: { ETERNA_DEGRADED_MODE: '1' },
      ensureOsIdentity: ensure,
    })
    expect(resolve(1, 'alice')).toBeUndefined()
    expect(ensure).not.toHaveBeenCalled()
  })

  it('已隔离账号返回 undefined，不调 ensureOsIdentity', () => {
    const ensure = vi.fn()
    const resolve = createIdentityResolver({
      env: {},
      ensureOsIdentity: ensure,
      isQuarantined: account => account === 'alice',
    })
    expect(resolve(1, 'alice')).toBeUndefined()
    expect(ensure).not.toHaveBeenCalled()
  })

  it('成功结果缓存；无效 uid/gid 抛错路径审计并返回 undefined', () => {
    const ensure = vi.fn((id: number) => ({ uid: 1000 + id, gid: 1000 + id }))
    const audit: AccessAuditEvent[] = []
    const errors: unknown[][] = []
    const resolve = createIdentityResolver({
      env: {},
      ensureOsIdentity: ensure,
      audit: event => audit.push(event),
      logError: (...args) => { errors.push(args) },
    })
    expect(resolve(1, 'alice')).toEqual({ uid: 1001, gid: 1001 })
    expect(resolve(1, 'alice')).toEqual({ uid: 1001, gid: 1001 })
    expect(ensure).toHaveBeenCalledTimes(1)

    const failing = createIdentityResolver({
      env: {},
      ensureOsIdentity: () => { throw new Error('identity boom') },
      audit: event => audit.push(event),
      logError: (message, error) => { errors.push([message, error]) },
    })
    expect(failing(2, 'bob')).toBeUndefined()
    expect(audit.at(-1)).toEqual({
      kind: 'access.isolation.subprocessDrop',
      account: 'bob',
      ok: false,
      detail: { action: 'identity', error: 'identity boom' },
    })
    expect(String(errors[0]?.[0])).toContain('subprocess-drop 身份解析失败')

    const bad = createIdentityResolver({ env: {}, ensureOsIdentity: () => ({ uid: 0, gid: 1001 }) })
    expect(bad(3, 'carol')).toBeUndefined()
  })
})

describe('createAccountPathResolver（M-3 uidForPath）', () => {
  const tenantRoot = '/srv/eterna/workspaces'
  const users = [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }]
  const identityOf = (id: number): { uid: number; gid: number } | undefined =>
    id === 1 ? { uid: 1001, gid: 1001 } : id === 2 ? { uid: 1002, gid: 1002 } : undefined

  it('命中账号根/子路径返回账号与身份；边界外、未知用户、非法路径、降级返回 undefined', () => {
    const resolve = createAccountPathResolver({ env: {}, tenantRoot, listUsers: () => users, identityOf })
    expect(resolve(join(tenantRoot, 'alice'))).toEqual({ account: 'alice', uid: 1001, gid: 1001 })
    expect(resolve(join(tenantRoot, 'alice', 'proj', 'sub'))).toEqual({ account: 'alice', uid: 1001, gid: 1001 })
    expect(resolve(join(tenantRoot, 'bob'))).toEqual({ account: 'bob', uid: 1002, gid: 1002 })
    expect(resolve(join(tenantRoot, 'alice2'))).toBeUndefined()
    expect(resolve(join(tenantRoot, '..', 'etc'))).toBeUndefined()
    expect(resolve('')).toBeUndefined()
    expect(resolve('x\0y')).toBeUndefined()
    expect(resolve(join(tenantRoot, 'alice', '..', 'bob'))).toEqual({ account: 'bob', uid: 1002, gid: 1002 })

    const ghost = createAccountPathResolver({
      env: {},
      tenantRoot,
      listUsers: () => [{ id: 9, account: 'ghost' }],
      identityOf: () => undefined,
    })
    expect(ghost(join(tenantRoot, 'ghost'))).toBeUndefined()

    const degraded = createAccountPathResolver({
      env: { ETERNA_DEGRADED_MODE: '1' },
      tenantRoot,
      listUsers: () => users,
      identityOf,
    })
    expect(degraded(join(tenantRoot, 'alice'))).toBeUndefined()

    const quarantined = createAccountPathResolver({
      env: {},
      tenantRoot,
      listUsers: () => users,
      identityOf,
      isQuarantined: account => account === 'alice',
    })
    expect(quarantined(join(tenantRoot, 'alice'))).toBeUndefined()
    expect(quarantined(join(tenantRoot, 'bob'))).toEqual({ account: 'bob', uid: 1002, gid: 1002 })
  })
})

describe('createEnsureSandbox（接线）', () => {
  let dir: string
  let tenantRoot: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-degraded-sandbox-'))
    tenantRoot = join(dir, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function base(env: Record<string, string | undefined> = {}) {
    const disposers: Array<() => void> = []
    const audit: AccessAuditEvent[] = []
    const errors: string[] = []
    const infos: string[] = []
    const sandboxDeps: SandboxDeps = {
      tenantRoot,
      sessionOwner: () => 1,
      accountOf: () => 'alice',
    }
    const boundary = vi.fn(() => () => {})
    const subprocess = vi.fn(() => () => {})
    const launcher = vi.fn(() => () => {})
    // 默认提供稳定服务实例（policy 每次调用必须返回同一对象，模拟真实 ctx.reflect.get）。
    const policyService = { resolve: () => null }
    const subprocessService = { spawn: () => ({ pid: 1 }) }
    const sandboxService = { confine: () => ({ argv: ['/x/landlock-run', '--'] }) }
    const services: Record<string, unknown> = {
      sandboxPolicy: policyService,
      subprocess: subprocessService,
      sandbox: sandboxService,
    }
    return {
      disposers,
      audit,
      errors,
      infos,
      sandboxDeps,
      boundary,
      subprocess,
      launcher,
      policyService,
      subprocessService,
      sandboxService,
      services,
      deps: {
        reflect: { get: (name: string) => services[name] },
        tenantRoot,
        sandboxDeps,
        identityOf: (): { uid: number; gid: number } | undefined => ({ uid: 1001, gid: 1001 }),
        env,
        policy: () => services['sandboxPolicy'],
        addDisposer: (d: () => void) => { disposers.push(d) },
        audit: (event: AccessAuditEvent) => { audit.push(event) },
        logInfo: (m: string) => { infos.push(m) },
        logError: (m: string) => { errors.push(m) },
        installBoundary: boundary as never,
        installSubprocess: subprocess as never,
        installLauncher: launcher as never,
      },
    }
  }

  it('非降级：按序安装边界 + 降权 + launcher，幂等只装一次，disposer 登记', () => {
    const ctx = base({})
    const ensureSandbox = createEnsureSandbox(ctx.deps)
    ensureSandbox()
    ensureSandbox()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).toHaveBeenCalledTimes(1)
    expect(ctx.launcher).toHaveBeenCalledTimes(1)
    expect(ctx.disposers).toHaveLength(3)
    expect(ctx.audit.map(e => e.kind)).toEqual([
      'access.sandbox.install',
      'access.isolation.subprocessDrop',
      'access.isolation.landlockLauncher',
    ])
    // policy 值透传给边界 wrap
    expect((ctx.boundary.mock.calls[0] as unknown[])[0]).toBe(ctx.sandboxDeps)
    expect(ctx.audit[0]?.detail).toEqual({ boundaryWrap: true })
    expect(ctx.audit[1]?.detail).toEqual({ installed: true })
    expect(ctx.audit[2]?.detail).toEqual({ wrapped: true })
    // subprocess 安装参数透传 identityOf / env / allowlist 等注入项
    const subArgs = (ctx.subprocess.mock.calls[0] as unknown[])[1] as Record<string, unknown>
    expect(subArgs.tenantRoot).toBe(tenantRoot)
    expect(typeof subArgs.identityOf).toBe('function')
    expect(subArgs.env).toEqual({})
  })

  it('降级：边界仍安装，明确跳过 subprocess/launcher 安装且不写降级审计、不登记其 disposer', () => {
    const ctx = base({ ETERNA_DEGRADED_MODE: '1' })
    createEnsureSandbox(ctx.deps)()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).not.toHaveBeenCalled()
    expect(ctx.launcher).not.toHaveBeenCalled()
    expect(ctx.disposers).toHaveLength(1)
    expect(ctx.audit.map(e => e.kind)).toEqual(['access.sandbox.install'])
  })

  it('subprocess/launcher 抛异常各自隔离并记录审计，不影响后续安装', () => {
    const ctx = base({})
    ctx.subprocess.mockImplementation(() => { throw new Error('sub boom') })
    ctx.launcher.mockImplementation(() => { throw new Error('launcher boom') })
    createEnsureSandbox(ctx.deps)()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.launcher).toHaveBeenCalledTimes(1)
    expect(ctx.errors.join('\n')).toContain('sub boom')
    expect(ctx.errors.join('\n')).toContain('launcher boom')
    const failed = ctx.audit.filter(e => e.ok === false)
    expect(failed).toHaveLength(2)
    expect(failed[0]?.detail).toEqual({ action: 'install', error: 'sub boom' })
    expect(failed[1]?.detail).toEqual({ action: 'install', error: 'launcher boom' })
  })

  it('m-8：真实 installSubprocessDrop 在降级模式下返回 undefined、不包装 spawn/spawnTerminal、不登记 disposer', () => {
    const spawn = vi.fn(() => ({ pid: 1 }))
    const spawnTerminal = vi.fn(() => ({ pid: 2 }))
    const service = { spawn, spawnTerminal }
    const ctx = {
      reflect: { get: (name: string): unknown => (name === 'subprocess' ? service : undefined) },
    }
    const logs: string[] = []
    const dispose = installSubprocessDrop(ctx, {
      tenantRoot,
      sessionOwner: () => 1,
      accountOf: () => 'alice',
      identityOf: () => ({ uid: 1001, gid: 1001 }),
      env: { ETERNA_DEGRADED_MODE: '1' },
      log: (message) => { logs.push(message) },
    })
    expect(dispose).toBeUndefined()
    expect(service.spawn).toBe(spawn)
    expect(service.spawnTerminal).toBe(spawnTerminal)
    expect(logs.join('\n')).toContain('降级模式')
    expect(ctx.reflect.get('subprocess')).toBe(service)
  })

  it('m-8：createEnsureSandbox 真实接线降级下不登记 subprocess/launcher disposer；真实接线非降级可恢复原服务', () => {
    const spawn = vi.fn(() => ({ pid: 1 }))
    const subprocessService = { spawn }
    const sandboxService = { confine: () => ({ argv: ['/x/landlock-run', '--'] }) }
    const reflect = {
      get: (name: string): unknown => {
        if (name === 'subprocess') return subprocessService
        if (name === 'sandbox') return sandboxService
        return undefined
      },
    }
    const degradedCtx = base({ ETERNA_DEGRADED_MODE: '1' })
    const degradedDeps = {
      ...degradedCtx.deps,
      reflect,
      installBoundary: () => () => {},
      installSubprocess: installSubprocessDrop,
      installLauncher: vi.fn(),
    }
    createEnsureSandbox(degradedDeps)()
    // 仅 boundary 的 1 个 disposer；subprocess 真实降级 no-op 返回 undefined 未登记
    expect(degradedCtx.disposers).toHaveLength(1)
    expect(subprocessService.spawn).toBe(spawn)
    expect(degradedCtx.audit.map(e => e.kind)).toEqual(['access.sandbox.install'])

    const realCtx = base({})
    const realDeps = {
      ...realCtx.deps,
      reflect,
      installBoundary: () => () => {},
      installSubprocess: installSubprocessDrop,
      installLauncher: () => () => {},
    }
    createEnsureSandbox(realDeps)()
    // 非降级真实 installSubprocessDrop 包装 spawn 并登记 disposer
    expect(subprocessService.spawn).not.toBe(spawn)
    expect(realCtx.disposers.length).toBeGreaterThanOrEqual(2)
  })

  it('安装器返回 undefined 时写 ok:false service-unavailable 审计且不登记 disposer', () => {
    const ctx = base({})
    ctx.boundary.mockReturnValue(undefined as never)
    ctx.subprocess.mockReturnValue(undefined as never)
    ctx.launcher.mockReturnValue(undefined as never)
    createEnsureSandbox(ctx.deps)()
    expect(ctx.disposers).toHaveLength(0)
    expect(ctx.audit).toHaveLength(3)
    expect(ctx.audit[0]).toMatchObject({
      kind: 'access.sandbox.install',
      ok: false,
      detail: { action: 'install', boundaryWrap: false, reason: 'service-unavailable', service: 'sandboxPolicy' },
    })
    expect(ctx.audit[1]).toMatchObject({
      kind: 'access.isolation.subprocessDrop',
      ok: false,
      detail: { action: 'install', installed: false, reason: 'service-unavailable', service: 'subprocess' },
    })
    expect(ctx.audit[2]).toMatchObject({
      kind: 'access.isolation.landlockLauncher',
      ok: false,
      detail: { action: 'install', wrapped: false, reason: 'service-unavailable', service: 'sandbox' },
    })
  })

  it('M-1：服务晚到——apply 时缺席写 ok:false 审计去重，服务 provide 后重试安装成功', () => {
    const ctx = base({})
    delete ctx.services['subprocess']
    delete ctx.services['sandbox']
    const ensure = createEnsureSandbox(ctx.deps)
    ensure()
    ensure()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).not.toHaveBeenCalled()
    expect(ctx.launcher).not.toHaveBeenCalled()
    expect(ctx.deps.reflect?.get('subprocess')).toBeUndefined()
    const missing = ctx.audit.filter(e => e.ok === false)
    expect(missing).toHaveLength(2)
    expect(missing[0]).toMatchObject({
      kind: 'access.isolation.subprocessDrop',
      ok: false,
      detail: { action: 'install', installed: false, reason: 'service-missing', service: 'subprocess' },
    })
    expect(missing[1]).toMatchObject({
      kind: 'access.isolation.landlockLauncher',
      ok: false,
      detail: { action: 'install', wrapped: false, reason: 'service-missing', service: 'sandbox' },
    })
    // 晚到服务就绪后重试：各自安装一次，不再重复 boundary。
    ctx.services['subprocess'] = ctx.subprocessService
    ctx.services['sandbox'] = ctx.sandboxService
    ensure()
    ensure()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).toHaveBeenCalledTimes(1)
    expect(ctx.launcher).toHaveBeenCalledTimes(1)
    expect(ctx.disposers).toHaveLength(3)
    const success = ctx.audit.filter(e => e.ok !== false)
    expect(success.map(e => [e.kind, e.detail])).toEqual([
      ['access.sandbox.install', { boundaryWrap: true }],
      ['access.isolation.subprocessDrop', { installed: true }],
      ['access.isolation.landlockLauncher', { wrapped: true }],
    ])
  })

  it('M-1/M-4：服务实例替换时释放旧包装并重新安装；失败后可重试；同实例幂等', () => {
    const ctx = base({})
    const firstBoundaryDispose = vi.fn()
    const firstSubprocessDispose = vi.fn()
    const firstLauncherDispose = vi.fn()
    ctx.boundary.mockReturnValueOnce(firstBoundaryDispose)
    ctx.subprocess.mockReturnValueOnce(firstSubprocessDispose)
    ctx.launcher.mockReturnValueOnce(firstLauncherDispose)
    const ensure = createEnsureSandbox(ctx.deps)
    ensure()
    expect(ctx.disposers).toHaveLength(3)
    // 同实例重复调用不重装。
    ensure()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).toHaveBeenCalledTimes(1)
    expect(ctx.launcher).toHaveBeenCalledTimes(1)
    expect(ctx.audit.map(e => [e.kind, e.detail])).toEqual([
      ['access.sandbox.install', { boundaryWrap: true }],
      ['access.isolation.subprocessDrop', { installed: true }],
      ['access.isolation.landlockLauncher', { wrapped: true }],
    ])

    // 三个服务均替换（热重载 / 重新 provide）：旧包装释放，新实例重新安装。
    const boundaryDispose = vi.fn()
    const subprocessDispose = vi.fn()
    const launcherDispose = vi.fn()
    ctx.boundary.mockReturnValueOnce(boundaryDispose)
    ctx.subprocess.mockReturnValueOnce(subprocessDispose)
    ctx.launcher.mockReturnValueOnce(launcherDispose)
    ctx.services['sandboxPolicy'] = { resolve: () => null }
    ctx.services['subprocess'] = { spawn: () => ({ pid: 2 }) }
    ctx.services['sandbox'] = { confine: () => ({ argv: ['/x/landlock-run', '--'] }) }
    ensure()
    expect(ctx.boundary).toHaveBeenCalledTimes(2)
    expect(ctx.subprocess).toHaveBeenCalledTimes(2)
    expect(ctx.launcher).toHaveBeenCalledTimes(2)
    expect(firstBoundaryDispose).toHaveBeenCalledTimes(1)
    expect(firstSubprocessDispose).toHaveBeenCalledTimes(1)
    expect(firstLauncherDispose).toHaveBeenCalledTimes(1)
    // 插件级 disposer 仍只登记 3 个（每个组件一次），不会随重装膨胀。
    expect(ctx.disposers).toHaveLength(3)
    expect(boundaryDispose).not.toHaveBeenCalled()

    // 实例未变但上次安装抛错：可重试。
    ctx.services['subprocess'] = { spawn: () => ({ pid: 3 }) }
    ctx.subprocess.mockImplementationOnce(() => { throw new Error('retry boom') })
    ensure()
    expect(ctx.audit.some(e => e.ok === false && e.detail?.['error'] === 'retry boom')).toBe(true)
    expect(subprocessDispose).toHaveBeenCalledTimes(1)
    ensure()
    expect(ctx.subprocess).toHaveBeenCalledTimes(4)
    expect(ctx.audit.filter(e => e.kind === 'access.isolation.subprocessDrop' && e.ok !== false)).toHaveLength(3)

    // 卸载：释放当前包装（第二次安装返回的 disposer）。
    for (const dispose of ctx.disposers) dispose()
    expect(boundaryDispose).toHaveBeenCalledTimes(1)
    expect(launcherDispose).toHaveBeenCalledTimes(1)
  })

  it('M-1/M-4：traceable 代理每次读取是新 Proxy，但底层实例未变时不重复重装', () => {
    const ctx = base({})
    const wrapTraceable = (target: object): object => new Proxy(target, {
      get: (t, prop, receiver) => {
        if (prop === Symbol.for('cordis.original')) return t
        return Reflect.get(t, prop, receiver) as unknown
      },
    })
    const stable: Record<string, object | undefined> = {
      sandboxPolicy: ctx.policyService,
      subprocess: ctx.subprocessService,
      sandbox: ctx.sandboxService,
    }
    const deps = {
      ...ctx.deps,
      reflect: {
        get: (name: string): unknown => {
          const item = stable[name]
          return item === undefined ? undefined : wrapTraceable(item)
        },
      },
      policy: () => wrapTraceable(ctx.policyService),
    }
    const ensure = createEnsureSandbox(deps)
    ensure()
    ensure()
    expect(ctx.boundary).toHaveBeenCalledTimes(1)
    expect(ctx.subprocess).toHaveBeenCalledTimes(1)
    expect(ctx.launcher).toHaveBeenCalledTimes(1)
    expect(ctx.disposers).toHaveLength(3)
  })
})
