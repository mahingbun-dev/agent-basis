/**
 * 登录开通(问题4)门禁:零工作区用户登录开通根工作区+首开空会话;
 * 已有工作区不重复开通;控制器缺席/异常不阻断(吞异常+审计留痕)。
 * provisionTenantWorkspace 现为导出函数,reflect 用记录器替身(与 tenant.spec 同构)。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { defineAccessPlugin, mergeAccessPluginConfig, provisionTenantWorkspace, writeReplyHeaders } from '../src/plugin.ts'
import { LOCKDOWN_SWITCH_ENV, LOCKDOWN_TRUSTED_ENV } from '../src/lockdown.ts'
import { TERMINAL_PAUSED_REASON, rawServiceOf } from '../src/terminal.ts'
import { UserStore } from '../src/store.ts'
import { companionDevicesOf, createCompanionDevice } from '../src/companion.ts'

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

describe('B5(M-1):终端守卫生命周期(真实 @deepseek-ai/cordis 服务代理)', () => {
  type RawTerminal = {
    ctx?: unknown
    list: (...args: unknown[]) => unknown
    shells: () => unknown
    [key: string]: unknown
  }

  function makeRawTerminal(ctx: unknown, label: string, calls: string[]): RawTerminal {
    const raw: RawTerminal = {
      list: (sessionId: unknown) => { calls.push(`${label}:list:${String(sessionId)}`); return [label] },
      shells: () => { calls.push(`${label}:shells`); return [label] },
    }
    // 与真实 Service 同构:带 tracker 元数据,令 cordis reflect.get 返回 traceable Proxy
    Object.defineProperty(raw, Symbol.for('cordis.tracker'), {
      value: { associate: 'terminalController', property: 'ctx' },
      enumerable: false,
    })
    raw.ctx = ctx
    return raw
  }

  const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10) })

  it('provide → inject 安装 → withdraw 清理 → re-provide:raw 还原、paused 生效、install/uninstall 审计各 1 次', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { installTerminalTenant } = await import('../src/terminal.ts')
    const { createTerminalGuardRegistry } = await import('../src/plugin.ts')
    const ctx = new Context()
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
    const fiber = ctx.inject(['terminalController'], (inner) => {
      const cleanup = registry.installOn(rawServiceOf(inner.reflect.get('terminalController', false)))
      return cleanup === undefined ? undefined : () => { cleanup() }
    })

    const calls1: string[] = []
    const raw1 = makeRawTerminal(ctx, 'one', calls1)
    const original1 = { list: raw1.list, shells: raw1.shells }
    const dispose1 = ctx.provide('terminalController', raw1 as never)
    await tick()
    expect(auditEvents).toHaveLength(1)
    expect(auditEvents[0]).toMatchObject({
      kind: 'access.terminal.install',
      detail: { tenant: true, ptySandbox: 'upstream', paused: true },
    })
    expect(disposers).toHaveLength(1)
    const proxy1 = ctx.reflect.get('terminalController', false) as RawTerminal
    expect(proxy1).not.toBe(raw1)
    expect(Reflect.get(proxy1, Symbol.for('cordis.original'))).toBe(raw1)
    // 代理与 raw 归一化:同一实例重复 installOn 幂等(返回同一 cleanup,不重复审计/包装)
    expect(registry.installOn(proxy1)).toBe(disposers[0])
    expect(auditEvents).toHaveLength(1)
    expect(() => { proxy1.shells() }).toThrow(TERMINAL_PAUSED_REASON)
    expect(calls1).toEqual([])

    // withdraw → inject 清理:raw 原始方法恢复、disposers 移除、uninstall 审计一次
    dispose1()
    await tick()
    expect(raw1.list).toBe(original1.list)
    expect(raw1.shells).toBe(original1.shells)
    expect(disposers).toHaveLength(0)
    expect(auditEvents.map(e => e.kind)).toEqual(['access.terminal.install', 'access.terminal.uninstall'])
    expect(auditEvents[1]).toMatchObject({ kind: 'access.terminal.uninstall', detail: { tenant: true, paused: true } })

    // re-provide 新实例:重新包裹,paused 生效,审计再记一次 install
    const calls2: string[] = []
    const raw2 = makeRawTerminal(ctx, 'two', calls2)
    const original2 = { list: raw2.list, shells: raw2.shells }
    const dispose2 = ctx.provide('terminalController', raw2 as never)
    await tick()
    expect(auditEvents.map(e => e.kind)).toEqual([
      'access.terminal.install', 'access.terminal.uninstall', 'access.terminal.install',
    ])
    expect(raw2.list).not.toBe(original2.list)
    const proxy2 = ctx.reflect.get('terminalController', false) as RawTerminal
    expect(() => { proxy2.shells() }).toThrow(TERMINAL_PAUSED_REASON)
    expect(calls2).toEqual([])

    dispose2()
    await tick()
    expect(raw2.list).toBe(original2.list)
    expect(raw2.shells).toBe(original2.shells)
    expect(auditEvents.map(e => e.kind)).toEqual([
      'access.terminal.install', 'access.terminal.uninstall', 'access.terminal.install', 'access.terminal.uninstall',
    ])
    expect(disposers).toHaveLength(0)
    await fiber?.dispose?.()
  })

  it('cleanup 仅在当前方法仍是本次 guarded 时恢复,不覆盖后续包装者', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { installTerminalTenant } = await import('../src/terminal.ts')
    const { createTerminalGuardRegistry } = await import('../src/plugin.ts')
    const ctx = new Context()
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
    const raw = makeRawTerminal(ctx, 'one', [])
    const original = { list: raw.list, shells: raw.shells }
    const dispose = ctx.provide('terminalController', raw as never)
    await tick()
    const proxy = ctx.reflect.get('terminalController', false) as RawTerminal
    const cleanup = registry.installOn(proxy)
    expect(cleanup).toBeDefined()
    const afterInstallList = raw.list
    const sentinel = (): string => 'sentinel'
    raw.list = sentinel
    cleanup?.()
    expect(raw.list).toBe(sentinel)
    expect(raw.list).not.toBe(afterInstallList)
    expect(raw.shells).toBe(original.shells)
    expect(auditEvents.filter(e => e.kind === 'access.terminal.uninstall')).toHaveLength(1)
    raw.list = original.list
    dispose()
    await tick()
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

  type RouteRegistration = { path: string; handler: (req: unknown, res: unknown) => Promise<void> }
  function fakeHost(): {
    ctx: Record<string, unknown>
    listeners: Array<{ event: string; listener: Listener }>
    injects: Array<{ deps: readonly string[]; callback: (inner: unknown) => unknown }>
    provides: Map<string, unknown>
    registrations: RouteRegistration[]
  } {
    const listeners: Array<{ event: string; listener: Listener }> = []
    const injects: Array<{ deps: readonly string[]; callback: (inner: unknown) => unknown }> = []
    const provides = new Map<string, unknown>()
    const registrations: RouteRegistration[] = []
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
        register: (spec: { path?: string; handler?: (req: unknown, res: unknown) => Promise<void> }) => {
          if (typeof spec.path === 'string' && typeof spec.handler === 'function') {
            registrations.push({ path: spec.path, handler: spec.handler })
          }
          return (): void => {}
        },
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
    return { ctx, listeners, injects, provides, registrations }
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

  async function invokeRoute(
    handler: (req: unknown, res: unknown) => Promise<void>,
    init: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Map<string, string[]>; body: string }> {
    const req = Readable.from(init.body === undefined ? [] : [Buffer.from(init.body)]) as unknown as Record<string, unknown>
    req.method = init.method
    req.url = init.url
    req.headers = init.headers ?? {}
    const headers = new Map<string, string[]>()
    const chunks: Buffer[] = []
    let resolveEnd: () => void = () => {}
    const ended = new Promise<void>((resolve) => { resolveEnd = resolve })
    const res: Record<string, unknown> = {
      statusCode: 200,
      headersSent: false,
      setHeader: (name: string, value: string | string[]) => {
        headers.set(name.toLowerCase(), Array.isArray(value) ? value : [value])
      },
      write: (chunk: string | Buffer) => { chunks.push(Buffer.from(chunk)); return true },
      end: (chunk?: string | Buffer) => {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk))
        resolveEnd()
      },
      destroy: () => {},
    }
    await handler(req, res)
    await ended
    return { status: res.statusCode as number, headers, body: Buffer.concat(chunks).toString('utf8') }
  }

  it('C1 装配级:预置两用户 companion 令牌,经真实路由删除其一后该用户令牌消失、他人保留', async () => {
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_ACCESS_ADMIN_USER = 'admin'
    process.env.ETERNA_ACCESS_ADMIN_PASSWORD = 'password8'
    process.env.ETERNA_TENANT_ROOT = join(dir, 'workspaces')
    process.env[LOCKDOWN_SWITCH_ENV] = '0'
    const host = fakeHost()
    const cleanup = defineAccessPlugin({ dir }).apply(host.ctx as never)
    try {
      const db = new UserStore(join(dir, 'users.db'))
      try {
        const adminId = db.userIdByAccount('admin')
        if (adminId === undefined) throw new Error('seeded admin missing')
        const alice = db.createUserWithSuffix({ account: 'alice', password: 'password8' }).user
        const bob = db.createUserWithSuffix({ account: 'bob', password: 'password8' }).user
        const adminDevice = createCompanionDevice(dir, adminId, 'AdminMac')
        const aliceDevice = createCompanionDevice(dir, alice.id, 'AliceMac')
        const bobDevice = createCompanionDevice(dir, bob.id, 'BobMac')
        expect(adminDevice).toBeDefined()
        expect(aliceDevice).toBeDefined()
        expect(bobDevice).toBeDefined()

        const handler = host.registrations.find(entry => entry.path === '/login')?.handler
        if (handler === undefined) throw new Error('route handler not registered')
        const login = await invokeRoute(handler, {
          method: 'POST',
          url: '/login',
          headers: { host: 'localhost:3210', 'content-type': 'application/json' },
          body: JSON.stringify({ account: 'admin', password: 'password8' }),
        })
        expect(login.status).toBe(200)
        const setCookie = login.headers.get('set-cookie') ?? []
        const sessionCookie = setCookie.map(line => line.split(';')[0]).find(part => part?.startsWith('eterna_session='))
        if (sessionCookie === undefined) throw new Error('login did not set session cookie')

        const del = await invokeRoute(handler, {
          method: 'DELETE',
          url: `/access/api/users/${alice.id}`,
          headers: { host: 'localhost:3210', cookie: sessionCookie },
        })
        expect(del.status).toBe(200)
        expect(JSON.parse(del.body)).toEqual({ ok: true })
        // 被删用户令牌消失;管理员与 bob 的设备令牌保留
        expect(companionDevicesOf(dir, alice.id)).toEqual([])
        expect(companionDevicesOf(dir, adminId).map(d => d.token)).toEqual([adminDevice!.token])
        expect(companionDevicesOf(dir, bob.id).map(d => d.token)).toEqual([bobDevice!.token])
        expect(db.getUserById(alice.id)).toBeUndefined()
      } finally {
        db.close()
      }
    } finally {
      cleanup()
    }
  })

  it('m-4 装配级:技能目录清理失败经真实路由显式 cleanupFailed,且不阻断 companion 令牌吊销', async () => {
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_ACCESS_ADMIN_USER = 'admin'
    process.env.ETERNA_ACCESS_ADMIN_PASSWORD = 'password8'
    process.env.ETERNA_TENANT_ROOT = join(dir, 'workspaces')
    process.env[LOCKDOWN_SWITCH_ENV] = '0'
    const host = fakeHost()
    const cleanup = defineAccessPlugin({ dir }).apply(host.ctx as never)
    const eternaDir = join(dir, 'workspaces', 'carol', '.eterna')
    try {
      const db = new UserStore(join(dir, 'users.db'))
      try {
        const carol = db.createUserWithSuffix({ account: 'carol', password: 'password8' }).user
        const device = createCompanionDevice(dir, carol.id, 'CarolMac')
        expect(device).toBeDefined()
        // 造出个人技能目录并把 .eterna 设为只读,使 rmSync 清理失败
        mkdirSync(join(eternaDir, 'skills'), { recursive: true })
        writeFileSync(join(eternaDir, 'skills', 'keep.txt'), 'x')
        chmodSync(eternaDir, 0o555)

        const handler = host.registrations.find(entry => entry.path === '/login')?.handler
        if (handler === undefined) throw new Error('route handler not registered')
        const login = await invokeRoute(handler, {
          method: 'POST',
          url: '/login',
          headers: { host: 'localhost:3210', 'content-type': 'application/json' },
          body: JSON.stringify({ account: 'admin', password: 'password8' }),
        })
        const sessionCookie = (login.headers.get('set-cookie') ?? [])
          .map(line => line.split(';')[0]).find(part => part?.startsWith('eterna_session='))
        if (sessionCookie === undefined) throw new Error('login did not set session cookie')
        const del = await invokeRoute(handler, {
          method: 'DELETE',
          url: `/access/api/users/${carol.id}`,
          headers: { host: 'localhost:3210', cookie: sessionCookie },
        })
        expect(del.status).toBe(200)
        const body = JSON.parse(del.body) as Record<string, unknown>
        if (process.getuid?.() !== 0) {
          expect(body).toMatchObject({ ok: true, cleanupFailed: true })
          expect(String(body.cleanupError)).toContain('技能目录清理失败')
        }
        // 即使技能清理失败,companion 令牌吊销仍独立完成
        expect(companionDevicesOf(dir, carol.id)).toEqual([])
        expect(db.getUserById(carol.id)).toBeUndefined()
        const auditFailed = audits.filter(entry => entry.kind === 'access.user.delete' && entry.ok === false)
        if (process.getuid?.() !== 0) {
          const failed = auditFailed.at(-1)
          expect(failed?.detail).toMatchObject({ reason: 'cleanup-failed' })
        }
      } finally {
        db.close()
      }
    } finally {
      chmodSync(eternaDir, 0o755)
      cleanup()
    }
  })

  it('m-4 装配级:同一次删除中技能清理失败与 companion 吊销失败并存——合并警示/审计且不写成功审计', async () => {
    process.env.ETERNA_ACCESS_DIR = dir
    process.env.ETERNA_ACCESS_ADMIN_USER = 'admin'
    process.env.ETERNA_ACCESS_ADMIN_PASSWORD = 'password8'
    process.env.ETERNA_TENANT_ROOT = join(dir, 'workspaces')
    process.env[LOCKDOWN_SWITCH_ENV] = '0'
    const host = fakeHost()
    const cleanup = defineAccessPlugin({ dir }).apply(host.ctx as never)
    try {
      const db = new UserStore(join(dir, 'users.db'))
      try {
        const dave = db.createUserWithSuffix({ account: 'dave', password: 'password8' }).user
        const device = createCompanionDevice(dir, dave.id, 'DaveMac')
        expect(device).toBeDefined()
        // 1) 技能清理失败(与运行 uid 无关):把账号值改为非法值(直写 sqlite,跳过创建期校验),
        //    使 SkillStore.personalRoot 拒绝并进入 onUserDeleted 的「技能目录清理失败」汇总分支。
        const raw = new DatabaseSync(join(dir, 'users.db'))
        try {
          raw.prepare('UPDATE users SET account = ? WHERE id = ?').run('..', dave.id)
        } finally {
          raw.close()
        }
        // 2) companion 吊销失败:损坏令牌簿 → revokeCompanionTokensOfUser 抛 corrupt。
        writeFileSync(join(dir, 'companion-tokens.json'), '{ broken json')

        const handler = host.registrations.find(entry => entry.path === '/login')?.handler
        if (handler === undefined) throw new Error('route handler not registered')
        const login = await invokeRoute(handler, {
          method: 'POST',
          url: '/login',
          headers: { host: 'localhost:3210', 'content-type': 'application/json' },
          body: JSON.stringify({ account: 'admin', password: 'password8' }),
        })
        expect(login.status).toBe(200)
        const sessionCookie = (login.headers.get('set-cookie') ?? [])
          .map(line => line.split(';')[0]).find(part => part?.startsWith('eterna_session='))
        if (sessionCookie === undefined) throw new Error('login did not set session cookie')
        const del = await invokeRoute(handler, {
          method: 'DELETE',
          url: `/access/api/users/${dave.id}`,
          headers: { host: 'localhost:3210', cookie: sessionCookie },
        })
        expect(del.status).toBe(200)
        const body = JSON.parse(del.body) as Record<string, unknown>
        expect(body).toMatchObject({ ok: true, cleanupFailed: true })
        expect(String(body.warning)).toContain('用户已删除')
        // 两项失败同时合并进 cleanupError(技能失败未阻断 companion 吊销尝试,反之亦然)
        expect(String(body.cleanupError)).toContain('技能目录清理失败')
        expect(String(body.cleanupError)).toContain('companion 令牌吊销失败')
        // 只落一条 cleanup-failed 审计,detail.cleanup 同时包含两项失败;无成功审计
        const deleteAudits = audits.filter(entry => entry.kind === 'access.user.delete')
        expect(deleteAudits).toHaveLength(1)
        expect(deleteAudits[0]).toMatchObject({ ok: false, detail: { reason: 'cleanup-failed' } })
        const cleanupDetail = String((deleteAudits[0]?.detail as { cleanup?: unknown } | undefined)?.cleanup)
        expect(cleanupDetail).toContain('技能目录清理失败')
        expect(cleanupDetail).toContain('companion 令牌吊销失败')
        expect(db.getUserById(dave.id)).toBeUndefined()
      } finally {
        db.close()
      }
    } finally {
      cleanup()
    }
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

  it('m-2:初始化异常(new UserStore 失败等)也 fail-closed FATAL + exit(1),不继续半初始化', () => {
    class ExitSignal extends Error {}
    const exitCodes: Array<number | undefined> = []
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code)
      throw new ExitSignal('exit')
    }) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // ETERNA_ACCESS_DIR 指向普通文件:new UserStore(join(dir,'users.db')) 的 mkdirSync 失败
    const notDir = join(dir, 'not-a-dir')
    writeFileSync(notDir, 'x')
    process.env.ETERNA_ACCESS_DIR = notDir
    process.env[LOCKDOWN_SWITCH_ENV] = '0'
    const host = fakeHost()
    expect(() => defineAccessPlugin().apply(host.ctx as never)).toThrow(ExitSignal)
    expect(exitCodes).toEqual([1])
    const logged = error.mock.calls.flat().join('\n')
    expect(logged).toContain('[eterna-access] FATAL 初始化失败,拒绝启动')
    expect(audits).toHaveLength(0)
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

describe('插件行配置注入(cordis apply 第二参)', () => {
  it('attachmentIsolation 子对象按键合并:行配置只覆盖 enabled:false,其余保持工厂值/默认', () => {
    const merged = mergeAccessPluginConfig(
      { dir: '/data/access', attachmentIsolation: { unknownOwner: 'allow', interceptTerminal: false } },
      { attachmentIsolation: { enabled: false } },
    )
    expect(merged.dir).toBe('/data/access')
    expect(merged.attachmentIsolation).toEqual({ unknownOwner: 'allow', interceptTerminal: false, enabled: false })
  })

  it('无行配置时原样返回;行配置其它字段浅合并', () => {
    const base = { dir: '/base', attachmentIsolation: { enabled: true } }
    expect(mergeAccessPluginConfig(base, undefined)).toBe(base)
    expect(mergeAccessPluginConfig(base, { dir: '/row' })).toEqual({ dir: '/row', attachmentIsolation: { enabled: true } })
    expect(mergeAccessPluginConfig(undefined, { attachmentIsolation: { enabled: false } }))
      .toEqual({ attachmentIsolation: { enabled: false } })
  })

  it('defineAccessPlugin().apply 声明第二参 rowConfig(cordis 行配置入口)', () => {
    expect(defineAccessPlugin().apply.length).toBeGreaterThanOrEqual(2)
  })
})
