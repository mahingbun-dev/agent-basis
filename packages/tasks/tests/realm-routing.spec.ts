/**
 * 隔离②(83 号 §7 / 84 号 §2.2):任务系统按账号 realm 路由、去掉写死 realm。
 *
 * 钉住六件事:
 * 1. createTasks 缺 realm / 非法 realm 一律 fail-closed 抛错,绝不落 `<tenantRoot>/default`;
 * 2. 无 realm 配置 + 两账号两 realm:各落各的账号目录库,数据互不可见;
 * 3. realmOf(account)/realms()/settingsFace 的 realm 约束 fail-closed;
 * 4. 无上下文(无固定 realm、无账号目录)不装配、不落默认库;
 * 5. TasksRealmRouter.evict/closeRealm 关库;池上限/闲置时间可配(含 env);
 * 6. 单租户 ETERNA_TASKS_REALM 兼容与优先级(env > 行配置 > 包配置)。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createTasks, defineTasksPlugin, resolveFixedRealm, resolveMaxRealms,
  TASKS_MAX_REALMS_ENV, TASKS_REALM_ENV, type TasksRuntime,
} from '../src/plugin.ts'
import type { TasksHubWorld } from '../src/multi-plugin.ts'
import { ACCOUNTS_SERVICE_ID, multiAccountOptionsFrom } from '../src/session/account-directory.ts'
import type { AccountContext } from '../src/session/account.ts'
import { masterSessionId } from '../src/session/sessions.ts'
import { TasksRealmRouter } from '../src/store/realm.ts'

const tempRoots: string[] = []
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'tasks-realm-routing-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(process.env, TASKS_REALM_ENV)
  Reflect.deleteProperty(process.env, TASKS_MAX_REALMS_ENV)
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function openAccounts(root: string, realms: readonly string[]): AccountContext[] {
  return realms.map((realm, index) => {
    const workspaceRoot = join(root, realm)
    mkdirSync(workspaceRoot, { recursive: true })
    return { realm, ownerId: index + 1, workspaceRoot }
  })
}

/** 最小假 ctx:可控 inject(捕获子 fiber 回调)/provide/reflect/logger,无宿主 session 面。 */
function fakeCtx(options: { directory?: unknown; inject?: boolean } = {}): {
  ctx: Context
  provided: Map<string, unknown>
  fireLate: (directory: unknown) => void
} {
  const provided = new Map<string, unknown>()
  let pending: ((inner: Context) => void) | undefined
  const reflect = {
    get: (name: string) => (name === ACCOUNTS_SERVICE_ID ? options.directory : undefined),
    provide: (name: string, value: unknown) => { provided.set(name, value); return () => { provided.delete(name) } },
  }
  const base: Record<string, unknown> = {
    reflect,
    provide: (name: string, value: unknown) => {
      provided.set(name, value)
      return () => { provided.delete(name) }
    },
    logger: { info: (): void => {}, debug: (): void => {} },
  }
  if (options.inject !== false) {
    base['inject'] = (_deps: readonly string[], callback: (inner: Context) => void): unknown => {
      pending = callback
      return {}
    }
  }
  return {
    ctx: base as unknown as Context,
    provided,
    fireLate: (directory: unknown): void => {
      pending?.({
        reflect: { get: (name: string) => (name === ACCOUNTS_SERVICE_ID ? directory : undefined) },
      } as unknown as Context)
    },
  }
}

describe('隔离② fail-closed:缺 realm 上下文不落默认库', () => {
  it('createTasks 无 realm 抛错,不创建 default 目录/库', () => {
    const root = makeRoot()
    expect(() => createTasks({ tenantRoot: root })).toThrow(/realm 上下文缺席/)
    expect(existsSync(join(root, 'default'))).toBe(false)
  })

  it('createTasks 非法 realm(路径穿越/星号哨兵/空白)抛错', () => {
    const root = makeRoot()
    for (const realm of ['../escape', '*', 'a/b', '.hidden', '']) {
      expect(() => createTasks({ tenantRoot: root, realm })).toThrow(/realm 配置非法|realm 上下文缺席|非法租户 realm/)
    }
    expect(existsSync(join(root, 'default'))).toBe(false)
  })

  it('无固定 realm + 无账号目录 + 无 inject:不装配、不落默认库、console.error 记录', async () => {
    const root = makeRoot()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, provided } = fakeCtx({ inject: false })
    const plugin = defineTasksPlugin({ tenantRoot: root, passIntervalMs: 3_600_000 })
    const dispose = plugin.apply(ctx)
    try {
      expect(provided.get('tasks')).toBeUndefined()
      expect(ctx.tasks).toBeUndefined()
      expect(existsSync(join(root, 'default'))).toBe(false)
      expect(error.mock.calls.some(args => String(args[0]).includes('fail-closed'))).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('无固定 realm 时等待 eternaAccounts 就绪后再装配(子 fiber 回调)', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const accounts = openAccounts(root, ['alice', 'bob'])
    const directory = {
      list: () => accounts,
      ofSession: (sessionId: string) => accounts.find(account => masterSessionId(account.realm) === sessionId),
    }
    const { ctx, provided, fireLate } = fakeCtx()
    const plugin = defineTasksPlugin({ tenantRoot: root, passIntervalMs: 3_600_000 })
    const dispose = plugin.apply(ctx)
    try {
      expect(provided.get('tasks')).toBeUndefined()
      fireLate(directory)
      const world = provided.get('tasks') as TasksHubWorld
      expect(world).toBeDefined()
      expect(world.realm).toBe('*')
      expect(world.realmOf('alice')).toBe('alice')
      expect(world.realmOf('bob')).toBe('bob')
      expect(existsSync(join(root, 'default'))).toBe(false)
    } finally {
      await dispose()
    }
  })
})

describe('隔离② 单租户固定 realm 兼容与优先级', () => {
  it('createTasks 单 realm:库落 <tenantRoot>/<realm>,realmOf/realms/settingsFace 约束成立', async () => {
    const root = makeRoot()
    const runtime = createTasks({ tenantRoot: root, realm: 'alice', passIntervalMs: 3_600_000 })
    try {
      expect(runtime.realm).toBe('alice')
      expect(runtime.realmOf()).toBe('alice')
      expect(runtime.realmOf('alice')).toBe('alice')
      expect(runtime.realmOf('bob')).toBeUndefined()
      expect(runtime.realms()).toEqual(['alice'])
      expect(existsSync(join(root, 'alice', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'default'))).toBe(false)
      expect(runtime.settingsFace.realm).toBe('alice')
      expect(runtime.settingsFace.read('alice').realm).toBe('alice')
      expect(runtime.settingsFace.roles('alice').masterTitle).toBeTruthy()
      expect(() => runtime.settingsFace.read('bob')).toThrow(/realm 不匹配/)
      expect(() => runtime.settingsFace.roles('bob')).toThrow(/realm 不匹配/)
      expect(() => runtime.settingsFace.save('pause', { paused: true }, 0, 'bob')).toThrow(/realm 不匹配/)
      // evict 自身:关 sqlite + 逆序关停;再调用幂等 false
      expect(await runtime.evict('bob')).toBe(false)
      expect(await runtime.evict('alice')).toBe(true)
      expect(runtime.shutdown).toContain('store')
      expect(() => runtime.store.settings()).toThrow()
      expect(await runtime.evict('alice')).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })

  it('resolveFixedRealm 优先级:env > 行配置 > 包配置;非法值抛错', () => {
    expect(resolveFixedRealm('cfg', 'row', 'env')).toBe('env')
    expect(resolveFixedRealm('cfg', 'row', undefined)).toBe('row')
    expect(resolveFixedRealm('cfg', undefined, '')).toBe('cfg')
    expect(resolveFixedRealm(undefined, undefined, '  ')).toBeUndefined()
    // 空字符串 = 未设置(compose 缺省透传),回退到多账号而非固定空 realm
    expect(resolveFixedRealm(undefined, undefined, '')).toBeUndefined()
    expect(resolveFixedRealm(undefined, 'row', '')).toBe('row')
    expect(() => resolveFixedRealm(undefined, undefined, '../x')).toThrow(/realm 配置非法|非法租户 realm/)
    expect(() => resolveFixedRealm('bad/name', undefined, undefined)).toThrow(/realm 配置非法|非法租户 realm/)
  })

  it('ETERNA_TASKS_REALM 固定单租户:压过行/包配置并忽略账号目录', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env[TASKS_REALM_ENV] = 'alice'
    const accounts = openAccounts(root, ['alice', 'bob'])
    const ctx = new Context()
    ctx.reflect.provide(ACCOUNTS_SERVICE_ID, {
      list: () => accounts,
      ofSession: () => undefined,
    })
    const plugin = defineTasksPlugin({ tenantRoot: root, realm: 'bob', passIntervalMs: 3_600_000 })
    const dispose = plugin.apply(ctx, { realm: 'charlie' })
    try {
      const tasks = ctx.tasks as TasksRuntime
      expect(tasks.realm).toBe('alice')
      expect(tasks.realmOf()).toBe('alice')
      expect(tasks.settingsFace.realm).toBe('alice')
      expect(existsSync(join(root, 'alice', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'bob', '.eterna', 'tasks.sqlite3'))).toBe(false)
      expect(existsSync(join(root, 'default'))).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('ETERNA_TASKS_REALM 为空字符串(=compose 缺省透传):按未设置处理,走多账号路由而非固定空 realm', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env[TASKS_REALM_ENV] = ''
    const accounts = openAccounts(root, ['alice', 'bob'])
    const ctx = new Context()
    ctx.reflect.provide(ACCOUNTS_SERVICE_ID, {
      list: () => accounts,
      ofSession: (sessionId: string) => accounts.find(account => masterSessionId(account.realm) === sessionId),
    })
    const dispose = defineTasksPlugin({ tenantRoot: root, passIntervalMs: 3_600_000 }).apply(ctx)
    try {
      const world = ctx.tasks as unknown as {
        realm: string
        realms(): readonly string[]
        hub: { get(realm: string): unknown }
      }
      expect(world.realm).toBe('*')
      expect([...world.realms()].sort()).toEqual(['alice', 'bob'])
      // 初始预热是后台异步(不阻塞插件 apply),等两账号各自装配落盘
      await vi.waitFor(() => {
        expect(world.hub.get('alice')).toBeDefined()
        expect(world.hub.get('bob')).toBeDefined()
      })
      expect(existsSync(join(root, 'default'))).toBe(false)
      expect(existsSync(join(root, 'alice', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'bob', '.eterna', 'tasks.sqlite3'))).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('defineTasksPlugin 行配置 realm 单租户回归(无 env)', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const ctx = new Context()
    const plugin = defineTasksPlugin({ tenantRoot: root, passIntervalMs: 3_600_000 })
    const dispose = plugin.apply(ctx, { realm: 'alice' })
    try {
      const tasks = ctx.tasks as TasksRuntime
      expect(tasks.realm).toBe('alice')
      expect(tasks.stats().realm).toBe('alice')
      expect(tasks.realmOf()).toBe('alice')
      expect(existsSync(join(root, 'alice', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'default'))).toBe(false)
    } finally {
      await dispose()
    }
  })
})

describe('隔离② 无 realm 配置 + 两账号两 realm:数据分目录互不可见', () => {
  it('按 eternaAccounts 账号目录自动多账号路由,两 realm 数据隔离、settingsFace 按 realm 分派', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const accounts = openAccounts(root, ['alice', 'bob'])
    const directory = {
      list: () => accounts,
      ofSession: (sessionId: string) => accounts.find(account => masterSessionId(account.realm) === sessionId),
    }
    const ctx = new Context()
    // 提供宿主 session 服务面(结构同生产),让 masterId 由约定派生 orchestrator-<realm>
    // 可被严格断言(裸 ctx 无 sessionHost 时 masterId 设计上为 undefined fail-closed)。
    const hostAgents = new Map<string, { id: string; session: { id: string }; cwd: string | undefined }>()
    ctx.reflect.provide('sessionController', {
      resolveAgent: async (sessionId: string) => {
        const agent = hostAgents.get(sessionId)
        return agent !== undefined ? { agent } : { error: { code: 'session/not-found' } }
      },
      create: async (request: { sessionId?: string; workspaceId?: string; cwd?: string }) => {
        if (request.sessionId === undefined) return { sessionId: 'first-session' }
        const id = request.sessionId
        if (!hostAgents.has(id)) hostAgents.set(id, { id, session: { id }, cwd: request.cwd })
        return { sessionId: id }
      },
      rename: async () => ({}),
    })
    ctx.reflect.provide('workspaceRegistry', { create: async (path: string) => ({ id: `ws-${path}`, path }) })
    ctx.reflect.provide('permissionPresets', { set: () => {} })
    ctx.reflect.provide('sessionPersistence', {
      flush: async () => {},
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    })
    ctx.reflect.provide('agents', { get: (id: string) => hostAgents.get(id) })
    ctx.reflect.provide(ACCOUNTS_SERVICE_ID, directory)
    const plugin = defineTasksPlugin({ tenantRoot: root, passIntervalMs: 3_600_000 })
    const dispose = plugin.apply(ctx)
    try {
      const world = ctx.tasks as unknown as TasksHubWorld
      expect(world.realm).toBe('*')
      expect(world.realmOf()).toBe('*')
      expect(world.realmOf('alice')).toBe('alice')
      expect(world.realmOf('bob')).toBe('bob')
      expect(world.realmOf('charlie')).toBeUndefined()
      expect(world.realms()).toEqual(['alice', 'bob'])

      const alice = await world.warmAccount('alice')
      const bob = await world.warmAccount('bob')
      expect(alice.realm).toBe('alice')
      expect(bob.realm).toBe('bob')
      expect(alice.store.workspaceDir).toBe(join(root, 'alice'))
      expect(bob.store.workspaceDir).toBe(join(root, 'bob'))
      // 主会话 id 约定派生
      expect(world.masterIdFor('alice')).toBe(masterSessionId('alice'))
      expect(world.masterIdFor('bob')).toBe(masterSessionId('bob'))
      expect(world.masterIdFor('charlie')).toBeUndefined()

      // 数据分目录:各自独立库,各自读写互不可见
      expect(existsSync(join(root, 'alice', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'bob', '.eterna', 'tasks.sqlite3'))).toBe(true)
      expect(existsSync(join(root, 'default'))).toBe(false)
      alice.store.saveSettings({ paused: true })
      expect(alice.store.settings().paused).toBe(true)
      expect(bob.store.settings().paused).toBe(false)
      expect(world.settingsFace.read('alice').realm).toBe('alice')
      expect(world.settingsFace.read('alice').paused).toBe(true)
      expect(world.settingsFace.read('bob').realm).toBe('bob')
      expect(world.settingsFace.read('bob').paused).toBe(false)
      expect(world.settingsFace.roles('alice').masterId).toBe(masterSessionId('alice'))

      // 设置面缺 realm / 未知 realm fail-closed,不回落任意账号
      expect(() => world.settingsFace.read()).toThrow(/必须显式提供账号 realm/)
      expect(() => world.settingsFace.read('charlie')).toThrow(/未装载或不存在/)
      expect(() => world.settingsFace.roles('charlie')).toThrow(/未装载或不存在/)
      expect(() => world.settingsFace.save('pause', { paused: false }, 0, 'charlie')).toThrow(/未装载或不存在/)

      // 模型策略面:缺工作区根 fail-closed;带账号根各自读写
      expect(world.modelPolicyFace.read()).toMatchObject({ ok: false, code: 'corrupt' })
      expect(world.modelPolicyFace.read(join(root, 'alice'))).toMatchObject({ ok: true })
      expect(world.modelPolicyFace.read(join(root, 'bob'))).toMatchObject({ ok: true })

      // 显式逐出:关 sqlite + 释放 runtime;另一账号不受影响;幂等返回 false
      expect(await world.evict('charlie')).toBe(false)
      expect(await world.evict('bob')).toBe(true)
      expect(world.hub.get('bob')).toBeUndefined()
      expect(() => bob.store.settings()).toThrow()
      expect(await world.evict('bob')).toBe(false)
      expect(world.settingsFace.read('alice').paused).toBe(true)
      expect(() => world.settingsFace.read('bob')).toThrow(/未装载或不存在/)
      await expect(world.warmAccount('charlie')).rejects.toThrow(/未登记/)
      // 逐出后可按目录重建
      const bobAgain = await world.warmAccount('bob')
      expect(bobAgain.realm).toBe('bob')
      expect(bobAgain.store.settings().paused).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('显式 multiAccount 接线在 defineTasksPlugin 下同样生效(multiAccountOptionsFrom 可组合)', async () => {
    const root = makeRoot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const accounts = openAccounts(root, ['alice'])
    const directory = {
      list: () => accounts,
      ofSession: (sessionId: string) => accounts.find(account => masterSessionId(account.realm) === sessionId),
    }
    const ctx = new Context()
    const plugin = defineTasksPlugin({
      tenantRoot: root,
      passIntervalMs: 3_600_000,
      multiAccount: multiAccountOptionsFrom(directory, undefined),
    })
    const dispose = plugin.apply(ctx)
    try {
      const world = ctx.tasks as unknown as TasksHubWorld
      expect(world.realm).toBe('*')
      expect(world.realmOf('alice')).toBe('alice')
      const runtime = await world.warmAccount('alice')
      expect(runtime.realm).toBe('alice')
      expect(existsSync(join(root, 'default'))).toBe(false)
    } finally {
      await dispose()
    }
  })
})

describe('隔离② realm 池配置(maxRealms/idleMs/env)', () => {
  it('resolveMaxRealms:env 优先于 options;非法值抛错', () => {
    expect(resolveMaxRealms(undefined, undefined)).toBeUndefined()
    expect(resolveMaxRealms(2, undefined)).toBe(2)
    expect(resolveMaxRealms(2, '5')).toBe(5)
    expect(() => resolveMaxRealms(undefined, '0')).toThrow(/maxRealms 配置非法/)
    expect(() => resolveMaxRealms(undefined, 'abc')).toThrow(/maxRealms 配置非法/)
    expect(() => resolveMaxRealms(0, undefined)).toThrow(/maxRealms 配置非法/)
  })

  it('createTasks 接纳 maxRealms/idleMs,非法 maxRealms 装配期拒收', async () => {
    const root = makeRoot()
    const runtime = createTasks({ tenantRoot: root, realm: 'alice', maxRealms: 2, idleMs: 1_000, passIntervalMs: 3_600_000 })
    try {
      expect(runtime.realm).toBe('alice')
    } finally {
      await runtime.dispose()
    }
    expect(() => createTasks({ tenantRoot: root, realm: 'alice', maxRealms: 0 })).toThrow(/maxRealms 配置非法/)
  })

  it('TasksRealmRouter 池上限与闲置回收按配置生效(evict/closeRealm 关库)', () => {
    const root = makeRoot()
    const dirs: Record<string, string> = {}
    for (const realm of ['a', 'b', 'c']) {
      const dir = join(root, realm)
      mkdirSync(dir, { recursive: true })
      dirs[realm] = dir
    }
    let now = 1_000
    const router = new TasksRealmRouter({
      dirOf: realm => dirs[realm],
      maxRealms: 2,
      idleMs: 100,
      now: () => now,
    })
    const storeA = router.forRealm('a')
    const storeB = router.forRealm('b')
    expect(router.size).toBe(2)
    // 池满逐出最久未用 a
    router.forRealm('c')
    expect(router.size).toBe(2)
    expect(() => storeA?.settings()).toThrow()
    expect(storeB?.settings().paused).toBe(false)
    // 闲置回收:推进时钟超过 idleMs,下次访问触发回收关库
    now += 500
    router.forRealm('a')
    expect(router.size).toBe(1)
    expect(() => storeB?.settings()).toThrow()
    // 显式 closeRealm 别名
    expect(router.closeRealm('a')).toBe(true)
    expect(router.closeRealm('a')).toBe(false)
    expect(router.size).toBe(0)
    router.dispose()
  })
})
