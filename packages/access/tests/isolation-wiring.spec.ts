/**
 * 隔离修复接线单测：降级状态工具、sandbox 模式钳制、tenant 根目录权限/属主、
 * Landlock 启动器兜底、登录开通 OS 身份接线（无需 root/docker/网络）。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { forceDegradedMode, isDegradedMode, isFullAccessAllowed } from '../src/isolation-state.ts'
import { installLandlockLauncherWrap } from '../src/landlock-launcher-wrap.ts'
import { provisionTenantWorkspace } from '../src/plugin.ts'
import { installSandboxBoundary, type SandboxDeps } from '../src/sandbox.ts'
import { UserStore } from '../src/store.ts'
import { userRootFor, validatedUserRoot, WorkspaceRootError } from '../src/tenant.ts'

const ENV_KEYS = ['ETERNA_ALLOW_FULL_ACCESS', 'ETERNA_DEGRADED_MODE'] as const

describe('isolation-state', () => {
  it('降级/完全访问判定与 forceDegradedMode', () => {
    expect(isDegradedMode({})).toBe(false)
    expect(isDegradedMode({ ETERNA_DEGRADED_MODE: '1' })).toBe(true)
    expect(isFullAccessAllowed({ ETERNA_ALLOW_FULL_ACCESS: '1' })).toBe(true)
    expect(isFullAccessAllowed({})).toBe(false)
    expect(isFullAccessAllowed({ ETERNA_ALLOW_FULL_ACCESS: '1', ETERNA_DEGRADED_MODE: '1' })).toBe(false)
    const env: Record<string, string | undefined> = { ETERNA_ALLOW_FULL_ACCESS: '1' }
    forceDegradedMode(env)
    expect(env).toEqual({ ETERNA_ALLOW_FULL_ACCESS: '0', ETERNA_DEGRADED_MODE: '1' })
    expect(isDegradedMode(env)).toBe(true)
    expect(isFullAccessAllowed(env)).toBe(false)
  })
})

describe('sandbox 降级模式钳制', () => {
  let saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>
  let dir: string
  let tenantRoot: string

  beforeEach(() => {
    saved = {}
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    for (const key of ENV_KEYS) Reflect.deleteProperty(process.env, key)
    dir = mkdtempSync(join(tmpdir(), 'eterna-wiring-sandbox-'))
    tenantRoot = join(dir, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = saved[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  function makePolicy(): { resolve: (req?: unknown) => unknown } {
    const policy = {
      resolve: (req?: unknown): unknown => {
        const session = (req as { session?: { id?: string } } | undefined)?.session
        return {
          mode: 'danger-full-access',
          workspaceRoot: '/somewhere/else',
          sessionId: session?.id,
        }
      },
    }
    return policy
  }

  const deps = (root: string): SandboxDeps => ({
    tenantRoot: root,
    sessionOwner: (id: string) => (id === 's-alice' ? 1 : undefined),
    accountOf: (id: number) => (id === 1 ? 'alice' : undefined),
  })

  it('默认/降级禁用完全访问时把 danger-full-access 钳为 workspace-write，并钳回账号根', () => {
    const policy = makePolicy()
    const dispose = installSandboxBoundary(deps(tenantRoot), policy)
    expect(typeof dispose).toBe('function')
    const live = { id: 's-alice', snapshotEvents: (): unknown[] => [] }
    const result = policy.resolve({ session: live }) as Record<string, unknown>
    expect(result.mode).toBe('workspace-write')
    expect(result.workspaceRoot).toBe(join(tenantRoot, 'alice'))
    expect(result.sessionId).toBe('s-alice')

    process.env['ETERNA_DEGRADED_MODE'] = '1'
    process.env['ETERNA_ALLOW_FULL_ACCESS'] = '1'
    expect((policy.resolve({ session: live }) as { mode: string }).mode).toBe('workspace-write')

    // 未知账号同样钳制模式
    const unknown = policy.resolve({ session: { id: 's-ghost' } }) as { mode: string; workspaceRoot: string }
    expect(unknown.mode).toBe('workspace-write')
    expect(unknown.workspaceRoot).toBe('/somewhere/else')

    // 伪会话：模式被钳 + workspaceRoot 落账号根
    const synthetic = policy.resolve({ session: { id: 's-alice' } }) as { mode: string; workspaceRoot: string }
    expect(synthetic.mode).toBe('workspace-write')
    expect(synthetic.workspaceRoot).toBe(join(tenantRoot, 'alice'))

    dispose?.()
    expect((policy.resolve({ session: live }) as { mode: string }).mode).toBe('danger-full-access')
  })

  it('非降级且显式允许完全访问时保留 danger-full-access，其余模式原样透传', () => {
    process.env['ETERNA_ALLOW_FULL_ACCESS'] = '1'
    const policy = makePolicy()
    const dispose = installSandboxBoundary(deps(tenantRoot), policy)
    const live = { id: 's-alice', snapshotEvents: (): unknown[] => [] }
    const result = policy.resolve({ session: live }) as Record<string, unknown>
    expect(result.mode).toBe('danger-full-access')
    expect(result.workspaceRoot).toBe(join(tenantRoot, 'alice'))

    const custom = {
      resolve: (): unknown => ({ mode: 'read-only', workspaceRoot: '/x' }),
    }
    const dispose2 = installSandboxBoundary(deps(tenantRoot), custom)
    expect(custom.resolve()).toEqual({ mode: 'read-only', workspaceRoot: '/x' })
    const nullPolicy = { resolve: (): unknown => null }
    const dispose3 = installSandboxBoundary(deps(tenantRoot), nullPolicy)
    expect(nullPolicy.resolve()).toBeNull()
    dispose?.()
    dispose2?.()
    dispose3?.()
  })
})

describe('tenant.userRootFor 权限/属主', () => {
  let dir: string
  let tenantRoot: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-wiring-tenant-'))
    tenantRoot = join(dir, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('降级模式只建账号根：不建 .tmp、不 chmod/chown', () => {
    const chmod = vi.fn()
    const chown = vi.fn()
    const root = userRootFor(tenantRoot, 'alice', {
      env: { ETERNA_DEGRADED_MODE: '1' },
      uid: 1001,
      gid: 1001,
      chmod,
      chown,
    })
    expect(root).toBe(join(tenantRoot, 'alice'))
    expect(existsSync(root)).toBe(true)
    expect(existsSync(join(root, '.tmp'))).toBe(false)
    expect(chmod).not.toHaveBeenCalled()
    expect(chown).not.toHaveBeenCalled()
  })

  it('非降级模式：账号根与 .tmp 0700 并 chown 到账号 uid:gid', () => {
    const chmodCalls: Array<[string, number]> = []
    const chownCalls: Array<[string, number, number]> = []
    const root = userRootFor(tenantRoot, 'alice', {
      env: {},
      uid: 1001,
      gid: 1002,
      chmod: (path, mode) => { chmodCalls.push([path, mode]) },
      chown: (path, uid, gid) => { chownCalls.push([path, uid, gid]) },
    })
    const tmp = join(root, '.tmp')
    expect(existsSync(tmp)).toBe(true)
    expect(chmodCalls).toEqual([[root, 0o700], [tmp, 0o700]])
    expect(chownCalls).toEqual([[root, 1001, 1002], [tmp, 1001, 1002]])
    // 真实落盘模式（使用真实 chmod 路径）
    const realRoot = userRootFor(tenantRoot, 'bob', { env: {} })
    expect(statSync(realRoot).mode & 0o777).toBe(0o700)
    expect(statSync(join(realRoot, '.tmp')).mode & 0o777).toBe(0o700)
    // uid=0 不 chown；缺省 gid 时用 uid
    const chownDefault: Array<[string, number, number]> = []
    userRootFor(tenantRoot, 'carol', {
      env: {},
      uid: 1005,
      chmod: () => {},
      chown: (path, uid, gid) => { chownDefault.push([path, uid, gid]) },
    })
    expect(chownDefault).toEqual([[join(tenantRoot, 'carol'), 1005, 1005], [join(tenantRoot, 'carol', '.tmp'), 1005, 1005]])
    const chownZero = vi.fn()
    userRootFor(tenantRoot, 'dave', { env: {}, uid: 0, chmod: () => {}, chown: chownZero })
    expect(chownZero).not.toHaveBeenCalled()
  })

  it('B-2：非法账号名/非真实目录/账号根符号链接一律拒绝', () => {
    const logs: string[] = []
    const opts = { env: {}, log: (m: string) => { logs.push(m) } }
    for (const bad of ['..', '.', '.hidden', 'a/b', '../evil', '', 'x'.repeat(40)]) {
      expect(() => userRootFor(tenantRoot, bad, { ...opts, chmod: () => { throw new Error('should not chmod') } }))
        .toThrow(/账号工作区根不可用/)
    }
    // 账号根是符号链接
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    const linked = join(dir, 'linked-tenant')
    mkdirSync(linked, { recursive: true })
    symlinkSync(outside, join(linked, 'alice'))
    expect(() => userRootFor(linked, 'alice', opts)).toThrow(WorkspaceRootError)
    expect(() => userRootFor(linked, 'alice', opts)).toThrow(/账号工作区根不可用|账号根路径越界/)
    // 账号根是普通文件
    writeFileSync(join(linked, 'bob'), 'x')
    expect(() => userRootFor(linked, 'bob', opts)).toThrow(/不是真实目录/)
    // 声明的 .tmp 符号链接：非守卫路径移除并重建 0700，不触外部
    const root = join(tenantRoot, 'alice')
    mkdirSync(root, { recursive: true })
    symlinkSync(outside, join(root, '.tmp'))
    const rebuilt = userRootFor(tenantRoot, 'alice', opts)
    expect(rebuilt).toBe(root)
    expect(lstatSync(join(root, '.tmp')).isSymbolicLink()).toBe(false)
    expect(statSync(join(root, '.tmp')).mode & 0o777).toBe(0o700)
    expect(logs.join('\n')).toContain('移除并重建真实目录')

    // 守卫路径：.tmp 符号链接不自动重建，直接拒绝；合法目录只校验不 chmod/chown
    const root2 = join(tenantRoot, 'bob')
    mkdirSync(root2, { recursive: true })
    symlinkSync(outside, join(root2, '.tmp'))
    expect(() => userRootFor(tenantRoot, 'bob', { ...opts, guard: true })).toThrow(/不是真实目录/)
    const chmodSpy = vi.fn()
    const chownSpy = vi.fn()
    const root3 = join(tenantRoot, 'carol')
    mkdirSync(join(root3, '.tmp'), { recursive: true })
    expect(userRootFor(tenantRoot, 'carol', { ...opts, guard: true, uid: 1001, chmod: chmodSpy, chown: chownSpy })).toBe(root3)
    expect(chmodSpy).not.toHaveBeenCalled()
    expect(chownSpy).not.toHaveBeenCalled()
  })

  it('validatedUserRoot 统一账号规则并 fail-closed；非法账号不 mkdir；兄弟账号符号链接拒绝', () => {
    expect(validatedUserRoot(tenantRoot, 'Mr.Ma')).toBe(join(tenantRoot, 'Mr.Ma'))
    expect(validatedUserRoot(tenantRoot, 'a.b-c_1')).toBe(join(tenantRoot, 'a.b-c_1'))
    for (const bad of ['..', '.x', '.hidden', 'a/b', 'x'.repeat(33), '_ops', '-bot', '-svc', '.bot', '.admin']) {
      expect(() => validatedUserRoot(tenantRoot, bad), bad).toThrow(WorkspaceRootError)
    }
    // 只校验不建目录
    expect(existsSync(join(tenantRoot, 'Mr.Ma'))).toBe(false)
    const missingTenant = join(dir, 'never-created')
    for (const bad of ['..', '.x', '.hidden', 'a/b', '_ops']) {
      expect(() => userRootFor(missingTenant, bad, { env: {}, chmod: () => {}, chown: () => {} }), bad)
        .toThrow(WorkspaceRootError)
    }
    expect(existsSync(missingTenant)).toBe(false)
    // 已有账号根符号链接指向根外：withinRoot 校验拒绝，不建目录也不 chmod
    const real = join(dir, 'real-root')
    mkdirSync(real, { recursive: true })
    symlinkSync(real, join(tenantRoot, 'symlinked'))
    expect(() => validatedUserRoot(tenantRoot, 'symlinked')).toThrow(WorkspaceRootError)
    const chmod = vi.fn()
    expect(() => userRootFor(tenantRoot, 'symlinked', { env: {}, chmod })).toThrow(WorkspaceRootError)
    expect(chmod).not.toHaveBeenCalled()
    // 兄弟账号符号链接 `<tenantRoot>/bob -> alice`：lstat 拒绝（不能因 withinRoot 通过而放行）
    mkdirSync(join(tenantRoot, 'alice'), { recursive: true })
    symlinkSync(join(tenantRoot, 'alice'), join(tenantRoot, 'bob'))
    expect(() => validatedUserRoot(tenantRoot, 'bob')).toThrow(WorkspaceRootError)
    expect(() => userRootFor(tenantRoot, 'bob', { env: {}, chmod })).toThrow(WorkspaceRootError)
    // 真实目录放行；普通文件/悬空链接拒绝
    writeFileSync(join(tenantRoot, 'carol-file'), 'x')
    expect(validatedUserRoot(tenantRoot, 'alice')).toBe(join(tenantRoot, 'alice'))
    expect(() => validatedUserRoot(tenantRoot, 'carol-file')).toThrow(WorkspaceRootError)
    symlinkSync(join(dir, 'missing-target'), join(tenantRoot, 'dangling'))
    expect(() => validatedUserRoot(tenantRoot, 'dangling')).toThrow(WorkspaceRootError)
  })

  it('chmod/chown 失败只回调/记日志不抛出，目录仍创建成功', () => {
    const errors: string[] = []
    const logs: string[] = []
    const root = userRootFor(tenantRoot, 'alice', {
      env: {},
      uid: 1001,
      chmod: () => { throw new Error('chmod denied') },
      chown: () => { throw new Error('chown denied') },
      onError: (m) => { errors.push(m) },
      log: (m) => { logs.push(m) },
    })
    expect(existsSync(root)).toBe(true)
    expect(existsSync(join(root, '.tmp'))).toBe(true)
    expect(errors.join('\n')).toContain('chmod 失败')
    expect(errors.join('\n')).toContain('chown 失败')
    expect(logs).toHaveLength(errors.length)
  })
})

describe('landlock-launcher-wrap（V-ISO-2 兜底）', () => {
  const launcher = '/usr/local/libexec/eterna/landlock-run'

  it('显式启动器缺失 fail-closed；默认启动器缺失/sandbox 缺席/confine 缺席时跳过并记日志', () => {
    expect(() => installLandlockLauncherWrap(
      { reflect: { get: () => ({ confine: vi.fn() }) } },
      { launcher, exists: () => false },
    )).toThrow(/显式启动器不存在/)
    expect(() => installLandlockLauncherWrap(
      { reflect: { get: () => ({ confine: vi.fn() }) } },
      { env: { ETERNA_LANDLOCK_LAUNCHER: '/env/missing-landlock-run' }, exists: () => false },
    )).toThrow(/显式启动器不存在/)

    const logDefault: string[] = []
    expect(installLandlockLauncherWrap(
      { reflect: { get: () => ({ confine: vi.fn() }) } },
      { env: {}, exists: () => false, log: (m: string) => { logDefault.push(m) } },
    )).toBeUndefined()
    expect(logDefault.join('\n')).toContain('默认启动器不存在')

    // m-7：ETERNA_LANDLOCK_LAUNCHER 为空串按未设置处理，默认缺失时不抛错。
    const logEmpty: string[] = []
    expect(installLandlockLauncherWrap(
      { reflect: { get: () => ({ confine: vi.fn() }) } },
      { env: { ETERNA_LANDLOCK_LAUNCHER: '' }, exists: () => false, log: (m: string) => { logEmpty.push(m) } },
    )).toBeUndefined()
    expect(logEmpty.join('\n')).toContain('默认启动器不存在')

    const log2: string[] = []
    expect(installLandlockLauncherWrap(
      { reflect: { get: () => undefined } },
      { launcher, exists: () => true, log: (m: string) => { log2.push(m) } },
    )).toBeUndefined()
    expect(log2.join('\n')).toContain('sandbox 服务不可用')

    const log3: string[] = []
    expect(installLandlockLauncherWrap(
      { reflect: { get: () => ({}) } },
      { launcher, exists: () => true, log: (m: string) => { log3.push(m) } },
    )).toBeUndefined()
    expect(log3.join('\n')).toContain('sandbox.confine 不可用')
  })

  it('同步/异步 confine 结果 argv[0] 替换为兜底副本；非 landlock 参数/空结果原样返回', async () => {
    const original = vi.fn(function (this: unknown): unknown {
      return {
        argv: ['/repo/node_modules/.pnpm/x/bin/landlock-run', '--ro', '/', '--rw', '/tmp', '--', '/bin/sh'],
        cwd: '/home',
      }
    })
    const svc = { confine: original }
    const dispose = installLandlockLauncherWrap(
      { reflect: { get: (name: string): unknown => (name === 'sandbox' ? svc : undefined) } },
      { launcher, exists: () => true },
    )
    expect(typeof dispose).toBe('function')
    const result = svc.confine() as { argv: string[]; cwd: string }
    expect(result.argv).toEqual([launcher, '--ro', '/', '--rw', '/tmp', '--', '/bin/sh'])
    expect(result.cwd).toBe('/home')
    expect(original.mock.instances[0]).toBe(svc)

    const other = { argv: ['/usr/bin/bwrap', '--ro-bind'], cwd: '/' }
    const wrappedOther = {
      confine: (): unknown => other,
    }
    const disposeOther = installLandlockLauncherWrap(
      { reflect: { get: () => wrappedOther } },
      { launcher, exists: () => true },
    )
    expect(wrappedOther.confine()).toBe(other)
    disposeOther?.()
    dispose?.()
    expect(svc.confine).toBe(original)

    const asyncSvc = {
      confine: (): Promise<unknown> => Promise.resolve({ argv: ['/opt/x/bin/landlock-run', '--'] }),
    }
    const disposeAsync = installLandlockLauncherWrap(
      { reflect: { get: () => asyncSvc } },
      { launcher, exists: () => true },
    )
    await expect(asyncSvc.confine()).resolves.toEqual({ argv: [launcher, '--'] })
    const rejectSvc = {
      confine: (): Promise<unknown> => Promise.reject(new Error('confine boom')),
    }
    const disposeReject = installLandlockLauncherWrap(
      { reflect: { get: () => rejectSvc } },
      { launcher, exists: () => true },
    )
    await expect(rejectSvc.confine()).rejects.toThrow('confine boom')
    disposeAsync?.()
    disposeReject?.()
  })

  it('m-11：ETERNA_LANDLOCK_LAUNCHER 覆盖默认路径；显式参数优先；空值回退默认', () => {
    const svcFor = (): { confine: () => { argv: string[] } } => ({
      confine: () => ({ argv: ['/x/bin/landlock-run', '--'] }),
    })
    const envLauncher = '/opt/eterna/landlock-run'
    const svcEnv = svcFor()
    const disposeEnv = installLandlockLauncherWrap(
      { reflect: { get: () => svcEnv } },
      { env: { ETERNA_LANDLOCK_LAUNCHER: envLauncher }, exists: p => p === envLauncher },
    )
    expect(svcEnv.confine().argv[0]).toBe(envLauncher)
    disposeEnv?.()

    const explicit = '/custom/landlock-run'
    const svcParam = svcFor()
    const disposeParam = installLandlockLauncherWrap(
      { reflect: { get: () => svcParam } },
      { launcher: explicit, env: { ETERNA_LANDLOCK_LAUNCHER: envLauncher }, exists: p => p === explicit },
    )
    expect(svcParam.confine().argv[0]).toBe(explicit)
    disposeParam?.()

    const svcEmpty = svcFor()
    const disposeEmpty = installLandlockLauncherWrap(
      { reflect: { get: () => svcEmpty } },
      { env: { ETERNA_LANDLOCK_LAUNCHER: '' }, exists: p => p === launcher },
    )
    expect(svcEmpty.confine().argv[0]).toBe(launcher)
    disposeEmpty?.()
  })

  it('原型继承 confine 的 disposer 删除自有属性；冻结对象跳过并记日志', () => {
    const protoConfine = (): unknown => ({ argv: ['/x/landlock-run'] })
    const proto = { confine: protoConfine }
    const svc: Record<string, unknown> = Object.create(proto) as Record<string, unknown>
    const dispose = installLandlockLauncherWrap(
      { reflect: { get: () => svc } },
      { launcher, exists: () => true },
    )
    expect(Object.prototype.hasOwnProperty.call(svc, 'confine')).toBe(true)
    dispose?.()
    expect(Object.prototype.hasOwnProperty.call(svc, 'confine')).toBe(false)
    expect(svc['confine']).toBe(protoConfine)

    const log: string[] = []
    const frozen = Object.freeze({ confine: protoConfine })
    expect(installLandlockLauncherWrap(
      { reflect: { get: () => frozen } },
      { launcher, exists: () => true, log: (m: string) => { log.push(m) } },
    )).toBeUndefined()
    expect(log.join('\n')).toContain('不可写')
  })
})

describe('登录开通 provisionTenantWorkspace 接线 OS 身份', () => {
  let dir: string
  let tenantRoot: string
  let store: UserStore
  let auditEvents: AccessAuditEvent[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-wiring-provision-'))
    tenantRoot = join(dir, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeReflect(): { get: (key: string) => unknown } {
    return {
      get: (key: string): unknown => (key === 'workspaceController'
        ? {
          create: (request: unknown): unknown => ({
            workspace: { workspaceId: 'w-home', path: (request as { path: string }).path },
            created: true,
          }),
        }
        : undefined),
    }
  }

  it('开通前调用 ensureOsIdentity，账号根与 .tmp 落 0700；失败时审计留痕且不阻断开通', async () => {
    const user = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user
    const uid = process.getuid?.() ?? 1000
    const gid = process.getgid?.() ?? 1000
    const ensureOsIdentity = vi.fn(() => ({ uid, gid, osUser: `eterna-u${String(user.id)}` }))
    await provisionTenantWorkspace({
      store,
      reflect: fakeReflect(),
      tenantRoot,
      audit: event => auditEvents.push(event),
      ensureOsIdentity,
    }, { id: user.id, account: user.account })
    expect(ensureOsIdentity).toHaveBeenCalledWith({ id: user.id, account: 'alice' })
    const root = join(tenantRoot, 'alice')
    expect(lstatSync(root).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(root, '.tmp')).mode & 0o777).toBe(0o700)
    expect(auditEvents.at(-1)?.detail).toMatchObject({ action: 'workspace.provision' })

    const user2 = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await provisionTenantWorkspace({
      store,
      reflect: fakeReflect(),
      tenantRoot,
      audit: event => auditEvents.push(event),
      ensureOsIdentity: () => { throw new Error('useradd boom') },
    }, { id: user2.id, account: user2.account })
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
    expect(auditEvents.some(e => e.detail?.action === 'os.identity' && String(e.detail.error).includes('useradd boom'))).toBe(true)
    expect(auditEvents.at(-1)?.detail).toMatchObject({ action: 'workspace.provision' })
    expect(lstatSync(join(tenantRoot, 'bob')).mode & 0o777).toBe(0o700)
  })
})
