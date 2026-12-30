/**
 * 登录开通(问题4)门禁:零工作区用户登录开通根工作区+首开空会话;
 * 已有工作区不重复开通;控制器缺席/异常不阻断(吞异常+审计留痕)。
 * provisionTenantWorkspace 现为导出函数,reflect 用记录器替身(与 tenant.spec 同构)。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { defineAccessPlugin, provisionTenantWorkspace, writeReplyHeaders } from '../src/plugin.ts'
import { LOCKDOWN_SWITCH_ENV, LOCKDOWN_TRUSTED_ENV } from '../src/lockdown.ts'
import { TERMINAL_PAUSED_REASON } from '../src/terminal.ts'
import { UserStore } from '../src/store.ts'

describe('登录开通 provisionTenantWorkspace', () => {
  let dir: string
  let store: UserStore
  let auditEvents: AccessAuditEvent[]
  let calls: Array<{ service: string; method: string; params: unknown[] }>
  let root: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-plugin-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    calls = []
    root = join(dir, 'workspaces')
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  type Services = Record<string, Record<string, (...args: unknown[]) => unknown>>

  function depsWith(services: Services): Parameters<typeof provisionTenantWorkspace>[0] {
    return {
      store,
      reflect: { get: (key: string): unknown => services[key] },
      tenantRoot: root,
      audit: event => auditEvents.push(event),
    }
  }

  it('首开:建根工作区+首开空会话,双双记账,审计带 firstSessionId', async () => {
    const user = store.createUserWithSuffix({ account: 'newbie', password: 'password8' }).user
    const deps = depsWith({
      workspaceController: {
        create: (requestRaw: unknown) => {
          calls.push({ service: 'workspaceController', method: 'create', params: [requestRaw] })
          return { workspace: { workspaceId: 'w-home', path: (requestRaw as { path: string }).path }, created: true }
        },
      },
      sessionController: {
        create: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'create', params: [request] })
          return { sessionId: 's-first' }
        },
      },
    })
    await provisionTenantWorkspace(deps, { id: user.id, account: user.account })
    expect(calls[0]).toMatchObject({ service: 'workspaceController', method: 'create' })
    expect((calls[0]?.params[0] as { path: string }).path).toBe(join(root, 'newbie'))
    expect(calls[1]).toMatchObject({ service: 'sessionController', method: 'create' })
    expect(calls[1]?.params[0]).toEqual({ workspaceId: 'w-home' })
    expect(store.workspaceOwner('w-home')).toBe(user.id)
    expect(store.sessionOwner('s-first')).toBe(user.id)
    expect(auditEvents.at(-1)?.detail).toMatchObject({ action: 'workspace.provision', workspaceId: 'w-home', firstSessionId: 's-first' })
  })

  it('已有工作区:零调用零审计(不重复开通,首开空会话不堆积)', async () => {
    const user = store.createUserWithSuffix({ account: 'legacy', password: 'password8' }).user
    store.recordWorkspace('w-legacy', user.id, join(root, 'legacy'))
    const deps = depsWith({})
    await provisionTenantWorkspace(deps, { id: user.id, account: user.account })
    expect(calls).toHaveLength(0)
    expect(auditEvents).toHaveLength(0)
  })

  it('控制器未就绪:静默返回,不抛错不误报审计(登录不被阻断)', async () => {
    const user = store.createUserWithSuffix({ account: 'early', password: 'password8' }).user
    const deps = depsWith({})
    await expect(provisionTenantWorkspace(deps, { id: user.id, account: user.account })).resolves.toBeUndefined()
    expect(auditEvents).toHaveLength(0)
  })

  it('控制器异常:吞异常落容器日志,审计带 error 明细', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = store.createUserWithSuffix({ account: 'boom', password: 'password8' }).user
    const deps = depsWith({
      workspaceController: {
        create: () => { throw new Error('db locked') },
      },
    })
    await expect(provisionTenantWorkspace(deps, { id: user.id, account: user.account })).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledOnce()
    expect(auditEvents.at(-1)?.detail).toMatchObject({ action: 'workspace.provision', error: 'db locked' })
  })
})


describe('writeReplyHeaders(Set-Cookie 多值聚合)', () => {
  it('同响应多个 Set-Cookie(产品登出 + 官方 dsh-auth 清零)全部保留', () => {
    const seen: Array<[string, string | string[]]> = []
    writeReplyHeaders(
      { setHeader: (name: string, value: string | string[]) => { seen.push([name, value]) } },
      [
        ['location', '/login'],
        ['set-cookie', 'eterna_session=; Path=/; Max-Age=0'],
        ['set-cookie', 'dsh-auth-AAAA=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax'],
        ['set-cookie', 'dsh-auth-BBBB=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax'],
      ],
    )
    expect(seen).toEqual([
      ['location', '/login'],
      ['set-cookie', [
        'eterna_session=; Path=/; Max-Age=0',
        'dsh-auth-AAAA=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
        'dsh-auth-BBBB=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
      ]],
    ])
  })

  it('无 Set-Cookie 时按普通头写回', () => {
    const seen: Array<[string, string | string[]]> = []
    writeReplyHeaders(
      { setHeader: (name: string, value: string | string[]) => { seen.push([name, value]) } },
      [['content-type', 'application/json'], ['cache-control', 'no-store']],
    )
    expect(seen).toEqual([['content-type', 'application/json'], ['cache-control', 'no-store']])
  })
})

describe('B5:终端守卫生命周期(按服务实例幂等 + inject 清理)', () => {
  type FakeSvc = {
    ctx: { invocation?: { peer?: { principal?: { kind: string; userId: number } } } }
    list: (sessionId: string) => unknown
    shells: () => unknown
  }

  function makeSvc(userId: number): { svc: FakeSvc; calls: string[] } {
    const calls: string[] = []
    const svc: FakeSvc = {
      ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId } } } },
      list: (sessionId: string) => { calls.push(`list:${sessionId}`); return [] },
      shells: () => { calls.push('shells'); return [] },
    }
    return { svc, calls }
  }

  it('provide → withdraw → re-provide 新实例:paused 仍抛中文原因,旧清理恢复原方法并移除登记,审计 install/uninstall', async () => {
    const { installTerminalTenant, TERMINAL_PAUSED_REASON } = await import('../src/terminal.ts')
    const { createTerminalGuardRegistry } = await import('../src/plugin.ts')
    const auditEvents: AccessAuditEvent[] = []
    const disposers: Array<() => void> = []
    const registry = createTerminalGuardRegistry({
      installTenant: (svc, options) => installTerminalTenant(
        { sessionOwner: () => undefined, accountOf: () => undefined },
        svc as never,
        options,
      ),
      audit: event => auditEvents.push(event),
      disposers,
      paused: true,
    })
    // 服务缺席:不装、不登记
    expect(registry.installOn(undefined)).toBeUndefined()
    expect(disposers).toHaveLength(0)
    expect(auditEvents).toHaveLength(0)

    const first = makeSvc(7)
    const cleanup1 = registry.installOn(first.svc)
    expect(cleanup1).toBeDefined()
    expect(disposers).toEqual([cleanup1])
    // 同一实例重复 installOn 幂等(不重复包装、不重复审计)
    expect(registry.installOn(first.svc)).toBe(cleanup1)
    expect(disposers).toHaveLength(1)
    expect(auditEvents).toHaveLength(1)
    expect(auditEvents[0]).toMatchObject({ kind: 'access.terminal.install', detail: { tenant: true, ptySandbox: 'upstream', paused: true } })
    expect(() => first.svc.list('s-a')).toThrow(TERMINAL_PAUSED_REASON)
    expect(first.calls).toEqual([])

    // withdraw:注入 fiber 清理 → 旧实例恢复原方法、从 disposers 移除、审计 uninstall
    cleanup1?.()
    expect(first.svc.list('s-a')).toEqual([])
    expect(first.svc.shells()).toEqual([])
    expect(first.calls).toEqual(['list:s-a', 'shells'])
    expect(disposers).toHaveLength(0)
    expect(auditEvents[1]).toMatchObject({ kind: 'access.terminal.uninstall', detail: { tenant: true, paused: true } })
    // cleanup 幂等(重复调用不再恢复/审计/删项)
    cleanup1?.()
    expect(auditEvents).toHaveLength(2)

    // re-provide 新实例:重新包装,paused 仍生效
    const second = makeSvc(8)
    const cleanup2 = registry.installOn(second.svc)
    expect(cleanup2).toBeDefined()
    expect(cleanup2).not.toBe(cleanup1)
    expect(disposers).toEqual([cleanup2])
    expect(() => second.svc.shells()).toThrow(TERMINAL_PAUSED_REASON)
    expect(second.calls).toEqual([])
    expect(auditEvents.map(e => e.kind)).toEqual([
      'access.terminal.install', 'access.terminal.uninstall', 'access.terminal.install',
    ])
    // 旧实例清理后不被误恢复第二次
    cleanup2?.()
    expect(second.svc.shells()).toEqual([])
    expect(second.calls).toEqual(['shells'])
  })

  it('非 paused 重装后租户校验仍在(他人会话 terminal/tenant-denied)', async () => {
    const { installTerminalTenant } = await import('../src/terminal.ts')
    const { createTerminalGuardRegistry } = await import('../src/plugin.ts')
    const disposers: Array<() => void> = []
    const registry = createTerminalGuardRegistry({
      installTenant: (svc, options) => installTerminalTenant(
        { sessionOwner: id => (id === 's-a' ? 7 : undefined), accountOf: () => 'alice' },
        svc as never,
        options,
      ),
      audit: () => {},
      disposers,
      paused: false,
    })
    const first = makeSvc(7)
    const cleanup1 = registry.installOn(first.svc)
    cleanup1?.()
    const second = makeSvc(8)
    const cleanup2 = registry.installOn(second.svc)
    let caught: unknown
    try { second.svc.list('s-a') } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as { code?: string }).code).toBe('terminal/tenant-denied')
    expect(second.calls).toEqual([])
    cleanup2?.()
    expect(second.svc.list('s-a')).toEqual([])
  })
})


describe('C3/B2:defineAccessPlugin lockdown 装配路径', () => {
  const ENV_KEYS = [
    'ETERNA_ACCESS_DIR', 'ETERNA_ACCESS_ADMIN_USER', 'ETERNA_ACCESS_ADMIN_PASSWORD',
    'ETERNA_ACCESS_SECRET', 'ETERNA_TENANT_ROOT', 'ETERNA_TRUSTED_ACCOUNTS',
    'ETERNA_LOCKDOWN_TRUSTED_ONLY', 'ETERNA_MCP_PERSONAL_MASTER_KEY', 'ETERNA_PUBLIC_URL',
    'ETERNA_RELAY_PUBLIC_URL', 'ETERNA_SKILL_MARKET_HTTP_HOSTS', 'DSH_HOME',
  ] as const
  let savedEnv: Record<string, string | undefined>
  let dir: string
  let audits: Array<Record<string, unknown>>

  beforeEach(() => {
    savedEnv = {}
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    for (const key of ENV_KEYS) Reflect.deleteProperty(process.env, key)
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-assemble-'))
    audits = []
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key]
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  type Listener = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>

  function fakeHost(): {
    ctx: Record<string, unknown>
    listeners: Array<{ event: string; listener: Listener }>
    injects: Array<{ deps: readonly string[]; callback: (inner: unknown) => unknown }>
    provides: Map<string, unknown>
  } {
    const listeners: Array<{ event: string; listener: Listener }> = []
    const injects: Array<{ deps: readonly string[]; callback: (inner: unknown) => unknown }> = []
    const provides = new Map<string, unknown>()
    const reflectValues: Record<string, unknown> = {
      audit: { report: (entry: Record<string, unknown>) => { audits.push(entry); return [] } },
    }
    const reflect = {
      get: (key: string, _strict?: boolean): unknown => reflectValues[key],
      provide: (_name: string, _value: unknown) => {},
    }
    const connection = {
      fetch: { register: (_spec: unknown) => (): void => {} },
    }
    const ctx: Record<string, unknown> = {
      reflect,
      webServer: {
        register: (_spec: unknown) => (): void => {},
        tapIndex: (_fn: unknown) => (): void => {},
      },
      connection,
      tools: {
        register: (_definition: unknown) => (): void => {},
        getAll: () => [],
      },
      llm: {
        resolveModelInfo: () => Promise.resolve({}),
        listProviders: () => [],
        listModels: () => Promise.resolve([]),
      },
      on: (event: string, listener: Listener) => {
        const entry = { event, listener }
        listeners.push(entry)
        return (): void => {
          const index = listeners.indexOf(entry)
          if (index >= 0) listeners.splice(index, 1)
        }
      },
      inject: (deps: readonly string[], callback: (inner: unknown) => unknown) => {
        injects.push({ deps, callback })
        return (): void => {}
      },
      provide: (id: string, value: unknown) => {
        provides.set(id, value)
        reflectValues[id] = value
        return (): void => {}
      },
      emit: () => {},
      isolate: () => ctx,
    }
    return { ctx, listeners, injects, provides }
  }

  async function denyByPreExecute(listeners: Array<{ event: string; listener: Listener }>, tool: string): Promise<unknown[]> {
    const decisions: unknown[] = []
    for (const entry of listeners) {
      if (entry.event !== 'tools/pre-execute') continue
      const decision = await entry.listener({ name: tool, arguments: {}, agent: undefined }, () => Promise.resolve({ kind: 'allow' }))
      decisions.push(decision)
    }
    return decisions
  }

  it('开启:播种管理员 + 名单解析 + 审计 access.lockdown + 注册终端暂停监听与 terminal inject', async () => {
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_ACCESS_ADMIN_USER = 'admin'
    process.env.ETERNA_ACCESS_ADMIN_PASSWORD = 'password8'
    process.env.ETERNA_TENANT_ROOT = join(dir, 'workspaces')
    process.env[LOCKDOWN_SWITCH_ENV] = '1'
    process.env[LOCKDOWN_TRUSTED_ENV] = 'admin'
    const host = fakeHost()
    const cleanup = defineAccessPlugin({ dir }).apply(host.ctx as never)
    expect(typeof cleanup).toBe('function')

    expect(audits).toContainEqual(expect.objectContaining({ kind: 'access.user.seed', account: 'admin' }))
    expect(audits).toContainEqual(expect.objectContaining({
      kind: 'access.lockdown',
      detail: { enabled: true, trustedCount: 1, terminalPaused: true },
    }))
    expect(host.injects.some(entry => entry.deps.length === 1 && entry.deps[0] === 'terminalController')).toBe(true)
    expect(host.provides.has('eternaAccessStore')).toBe(true)
    expect(host.provides.has('eternaAccounts')).toBe(true)

    const decisions = await denyByPreExecute(host.listeners, 'terminal_open')
    expect(decisions).toContainEqual({ kind: 'deny', reason: TERMINAL_PAUSED_REASON })
    expect(audits).toContainEqual(expect.objectContaining({
      kind: 'access.terminal.paused',
      ok: false,
      detail: { tool: 'terminal_open' },
    }))
    cleanup()
  })

  it('关闭:忽略名单并告警 + 审计 enabled:false + 不安装终端暂停', async () => {
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_TENANT_ROOT = join(dir, 'workspaces')
    process.env[LOCKDOWN_SWITCH_ENV] = '0'
    process.env[LOCKDOWN_TRUSTED_ENV] = 'someone'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = fakeHost()
    const cleanup = defineAccessPlugin({ dir }).apply(host.ctx as never)

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('名单被忽略'))
    expect(audits).toContainEqual(expect.objectContaining({
      kind: 'access.lockdown',
      detail: { enabled: false, trustedCount: 0, terminalPaused: false },
    }))
    const decisions = await denyByPreExecute(host.listeners, 'terminal_open')
    expect(decisions).not.toContainEqual({ kind: 'deny', reason: TERMINAL_PAUSED_REASON })
    cleanup()
  })

  it('非法开关值:console.error [eterna-access] FATAL + exit(1),不创建 users.db', () => {
    class ExitSignal extends Error {}
    const exitCodes: Array<number | undefined> = []
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code)
      throw new ExitSignal('exit')
    }) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env[LOCKDOWN_SWITCH_ENV] = 'true'
    const host = fakeHost()
    expect(() => defineAccessPlugin({ dir }).apply(host.ctx as never)).toThrow(ExitSignal)
    expect(exitCodes).toEqual([1])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[eterna-access] FATAL 临时限制配置非法,拒绝启动'))
    expect(audits.some(entry => entry.kind === 'access.lockdown')).toBe(false)
  })

  it('依赖缺失:名单账号不在 users.db → FATAL + exit(1) 并点名缺失账号', () => {
    class ExitSignal extends Error {}
    const exitCodes: Array<number | undefined> = []
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code)
      throw new ExitSignal('exit')
    }) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.ETERNA_ACCESS_DIR = dir
    process.env[LOCKDOWN_SWITCH_ENV] = '1'
    process.env[LOCKDOWN_TRUSTED_ENV] = 'ghost'
    const host = fakeHost()
    expect(() => defineAccessPlugin({ dir }).apply(host.ctx as never)).toThrow(ExitSignal)
    expect(exitCodes).toEqual([1])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('不存在于 users.db: ghost'))
    expect(audits.some(entry => entry.kind === 'access.lockdown')).toBe(false)
  })

  it('B2:seedAdmin 抛错(密码过短)→ console.error FATAL + exit(1),不写 seed 审计', () => {
    class ExitSignal extends Error {}
    const exitCodes: Array<number | undefined> = []
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code)
      throw new ExitSignal('exit')
    }) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_ACCESS_ADMIN_USER = 'admin'
    process.env.ETERNA_ACCESS_ADMIN_PASSWORD = 'short'
    const host = fakeHost()
    expect(() => defineAccessPlugin({ dir }).apply(host.ctx as never)).toThrow(ExitSignal)
    expect(exitCodes).toEqual([1])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[eterna-access] FATAL 首启播种管理员失败,拒绝启动'))
    expect(audits.some(entry => entry.kind === 'access.user.seed')).toBe(false)
    expect(error.mock.calls.flat().join('\n')).not.toContain('short')
  })
})
