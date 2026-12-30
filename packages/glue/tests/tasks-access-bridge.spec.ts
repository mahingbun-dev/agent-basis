/**
 * tasks↔access 归属桥多账号路由单测(隔离② 2026-12-30)。
 *
 * 覆盖:
 * - 两账号各自 recordSession(masterId(account), userId(account), null);
 *   两账号两 realm 互不串号(masterIdFor 逐账号;无 masterIdFor 的旧结构面才约定派生);
 * - masterIdFor 返回 undefined/空串或抛错 = 未知账号/未就绪 → fail-closed 跳过,
 *   **不落回约定派生**(多 tick 只报一次,解析恢复后再登记);
 * - 用户不在表 → 跳过 + console.error(同账号轮询不刷屏);
 * - 无 realmOf() 单值依赖(多账号形态不读 tasks.realmOf/masterId 单值);
 * - 新账号:轮询发现 → 登记归属 → warmAccount 按需预热(每账号一次;归属行被清后
 *   重新登记会再预热;预热失败只报一次,不阻断登记);
 * - 已登记归属正确不重复写;删账号后跳过不报错(eternaAccounts 枚举主路径);
 * - 枚举失败日志去重(首败一次、恢复清零、再败再报);枚举面缺席 fail-closed 只报一次;
 * - 查询失败与登记失败各自去重:查询恢复后登记失败仍会打日志,各自成功清零;
 * - 全部「只报一次」断言都在真实多 tick 轮询(pollIntervalMs:5)下验证轮询确实跑过;
 * - 不符合 canonical 账号白名单(2-32 位,字母/数字开头,..、_x、.x、-x、路径分隔符/空白)
 *   的 realm 不登记、不预热、不崩,fail-closed 日志含账号与原因(每非法项只报一次)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { defineTasksAccessBridgePlugin } from '../src/plugins/tasks-access-bridge-plugin.ts'
import { makeFakeContext, type FakeContextHarness } from './fake-context.ts'

interface FakeStore {
  readonly calls: Array<{ sessionId: string; ownerId: number; workspaceId: string | null }>
  sessionOwner(id: string): number | undefined
  recordSession(sessionId: string, ownerId: number, workspaceId: string | null): void
  userIdByAccount(account: string): number | undefined
  addUser(account: string, id: number): void
  removeUser(account: string): void
  /** 清掉一条归属行(隔离③清理面的最小形状)。 */
  deleteSession(sessionId: string): void
}

function makeFakeStore(users: Record<string, number> = {}, sessions: Record<string, number> = {}): FakeStore {
  const usersMap = new Map(Object.entries(users))
  const sessionsMap = new Map(Object.entries(sessions))
  const calls: FakeStore['calls'] = []
  return {
    calls,
    sessionOwner: id => sessionsMap.get(id),
    recordSession: (sessionId, ownerId, workspaceId) => {
      calls.push({ sessionId, ownerId, workspaceId })
      sessionsMap.set(sessionId, ownerId)
    },
    userIdByAccount: account => usersMap.get(account),
    addUser: (account, id) => { usersMap.set(account, id) },
    removeUser: (account) => { usersMap.delete(account) },
    deleteSession: (sessionId) => { sessionsMap.delete(sessionId) },
  }
}

interface FakeMultiTasks {
  readonly id: string
  readonly realm: string
  realms(): readonly string[]
  masterIdFor?(realm: string): string | undefined
  warmAccount?(realm: string): Promise<unknown>
}

function makeMultiTasks(realms: string[], masterIdFor?: (realm: string) => string | undefined): FakeMultiTasks {
  const list = [...realms]
  return {
    id: 'tasks',
    realm: '*',
    realms: () => [...list],
    ...(masterIdFor === undefined ? {} : { masterIdFor }),
  }
}

/** 可轮询的挂载(真实计时器;适合「等几个 tick」的用例)。 */
function setupPolling(store: FakeStore, tasks: object, directory?: object): () => void {
  const harness = makeFakeContext()
  harness.provide('eternaAccessStore', store)
  harness.provide('tasks', tasks)
  if (directory !== undefined) harness.provide('eternaAccounts', directory)
  return mount(harness, { pollIntervalMs: 5 })
}

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

function mount(
  harness: FakeContextHarness,
  options: Parameters<typeof defineTasksAccessBridgePlugin>[0] = { pollIntervalMs: 0 },
): () => void {
  return defineTasksAccessBridgePlugin(options).apply(harness.fake as unknown as Context)
}

function setup(
  store: FakeStore,
  tasks: object,
  directory?: { list(): readonly { realm: string }[] },
): { harness: FakeContextHarness; dispose: () => void } {
  const harness = makeFakeContext()
  harness.provide('eternaAccessStore', store)
  harness.provide('tasks', tasks)
  if (directory !== undefined) harness.provide('eternaAccounts', directory)
  return { harness, dispose: mount(harness) }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tasks-access-bridge 多账号路由(隔离②)', () => {
  it('两账号各自 recordSession(masterId(account), userId(account), null)', () => {
    const store = makeFakeStore({ alice: 1, bob: 2 })
    const tasks = makeMultiTasks(['alice', 'bob'], realm => `orchestrator-${realm}`)
    const { dispose } = setup(store, tasks)
    dispose()
    expect(store.calls).toEqual([
      { sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null },
      { sessionId: 'orchestrator-bob', ownerId: 2, workspaceId: null },
    ])
    expect(store.sessionOwner('orchestrator-alice')).toBe(1)
    expect(store.sessionOwner('orchestrator-bob')).toBe(2)
    expect(store.sessionOwner('orchestrator-alice')).not.toBe(2)
  })

  it('账号目录 eternaAccounts.list() 优先枚举;无 realmOf()/masterId 单值依赖', () => {
    const store = makeFakeStore({ alice: 1, bob: 2 })
    // 刻意不放 realmOf/masterId/masterIdFor:多账号形态不应依赖单值面
    const tasks = {
      id: 'tasks',
      realm: '*',
      realms: () => [],
      realmOf: () => { throw new Error('bridge 不应调用 realmOf 单值') },
      masterId: undefined,
    }
    const directory = { list: () => [{ realm: 'alice' }, { realm: 'bob' }] }
    const { dispose } = setup(store, tasks, directory)
    dispose()
    expect(store.calls).toEqual([
      { sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null },
      { sessionId: 'orchestrator-bob', ownerId: 2, workspaceId: null },
    ])
  })

  it('masterIdFor(realm) 返回值优先;返回 undefined/空串 = 未知账号/未就绪 → fail-closed 跳过,不落回约定派生', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1, bob: 2, carol: 3 })
    const tasks = makeMultiTasks(['alice', 'bob', 'carol'], (realm) => {
      if (realm === 'alice') return 'custom-master-a'
      return realm === 'bob' ? undefined : ''
    })
    const { dispose } = setup(store, tasks)
    dispose()
    // 只有显式返回非空字符串的账号被登记;bob/carol 不登记、不猜 orchestrator-<realm>。
    expect(store.calls.map(call => call.sessionId)).toEqual(['custom-master-a'])
    expect(store.sessionOwner('orchestrator-bob')).toBeUndefined()
    expect(store.sessionOwner('orchestrator-carol')).toBeUndefined()
    expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('未就绪'))).toHaveLength(2)
  })

  it('masterIdFor 返回 undefined:多 tick 只报一次;解析恢复后补登记', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let resolved: string | undefined
    let masterCalls = 0
    const tasks = makeMultiTasks(['alice'], () => { masterCalls += 1; return resolved })
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(masterCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls).toEqual([])
      expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('未就绪'))).toHaveLength(1)
      resolved = 'orchestrator-alice'
      await sleep(40)
      expect(masterCalls).toBeGreaterThanOrEqual(3)
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
    } finally {
      dispose()
    }
  })

  it('masterIdFor 抛错:fail-closed 跳过(不猜主会话),带账号的 console.error 只报一次', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let masterCalls = 0
    const tasks = makeMultiTasks(['alice'], () => { masterCalls += 1; throw new Error('目录读失败') })
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(masterCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls).toEqual([])
      expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('「alice」主会话 id 解析失败'))).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('无 masterIdFor 函数的旧结构面:才按约定派生 orchestrator-<realm>', () => {
    const store = makeFakeStore({ alice: 1 })
    const { dispose } = setup(store, makeMultiTasks(['alice']))
    dispose()
    expect(store.calls.map(call => call.sessionId)).toEqual(['orchestrator-alice'])
  })

  it('非法 realm(../_x/.x/-x/路径分隔符/首尾空白):不登记、不预热、不崩,fail-closed 日志含账号与原因', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = ['..', 'a/b', ' alice ', '_x', '.x', '-x']
    const store = makeFakeStore({ alice: 1, '..': 9, 'a/b': 7, _x: 8, '.x': 6, '-x': 5 })
    const warmed: string[] = []
    let realmCalls = 0
    const tasks: FakeMultiTasks = {
      id: 'tasks', realm: '*', realms: () => { realmCalls += 1; return ['alice', ...bad] },
      masterIdFor: realm => `orchestrator-${realm}`,
      warmAccount: async (realm) => { warmed.push(realm) },
    }
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls.map(call => call.sessionId)).toEqual(['orchestrator-alice'])
      expect(warmed).toEqual(['alice'])
      // 每个非法 realm 只报一次(六个非法项 → 六条;多 tick 不累加)。
      const logs = errorSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('忽略非法账号 realm'))
      expect(logs).toHaveLength(bad.length)
      for (const realm of bad) {
        const line = logs.find(entry => entry.includes(`realm=${JSON.stringify(realm)}`))
        expect(line).toBeDefined()
        expect(line).toContain('reason=')
      }
      expect(logs.find(entry => entry.includes('realm=".."'))).toContain('reason=点路径')
      expect(logs.find(entry => entry.includes('realm="_x"'))).toContain('reason=不符合账号名白名单')
    } finally {
      dispose()
    }
  })

  it('用户不在表 → 跳过 + console.error(只报一次,不刷屏)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let realmCalls = 0
    const tasks = { id: 'tasks', realm: '*', realms: () => { realmCalls += 1; return ['alice', 'ghost'] } }
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      expect(store.sessionOwner('orchestrator-ghost')).toBeUndefined()
      const ghostErrors = errorSpy.mock.calls.filter(call => String(call[0]).includes('ghost'))
      expect(ghostErrors).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('已登记归属正确 → 不重复写(幂等)', () => {
    const store = makeFakeStore({ alice: 1, bob: 2 }, { 'orchestrator-alice': 1, 'orchestrator-bob': 2 })
    const tasks = makeMultiTasks(['alice', 'bob'])
    const { dispose } = setup(store, tasks)
    dispose()
    expect(store.calls).toEqual([])
  })

  it('幂等重跑:归属正确跳过,归属错误覆写', () => {
    const store = makeFakeStore({ alice: 1 }, { 'orchestrator-alice': 99 })
    const tasks = makeMultiTasks(['alice'])
    const { dispose } = setup(store, tasks)
    dispose()
    expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
    expect(store.sessionOwner('orchestrator-alice')).toBe(1)
  })

  it('新账号创建后轮询发现并登记(无需重启)', async () => {
    const store = makeFakeStore({ alice: 1 })
    const realms: string[] = ['alice']
    const tasks = { id: 'tasks', realm: '*', realms: () => [...realms] }
    const dispose = setupPolling(store, tasks)
    try {
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      store.addUser('carol', 3)
      realms.push('carol')
      await sleep(40)
      expect(store.sessionOwner('orchestrator-carol')).toBe(3)
    } finally {
      dispose()
    }
  })

  it('新账号:登记归属后调用 warmAccount 按需预热(每账号一次;后续 tick 不重复;归属行被清后重新登记会再预热)', async () => {
    const store = makeFakeStore({ alice: 1 })
    const realms: string[] = ['alice']
    const warmed: string[] = []
    const tasks: FakeMultiTasks = {
      id: 'tasks', realm: '*', realms: () => [...realms],
      masterIdFor: realm => `orchestrator-${realm}`,
      warmAccount: async (realm) => { warmed.push(realm) },
    }
    const dispose = setupPolling(store, tasks)
    try {
      // 首个 tick:已见账号首次见到 → 预热一次。
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      expect(warmed).toEqual(['alice'])
      await sleep(40)
      // 稳态 tick:归属行正确,不重复预热(闲置回收后的账号不会被轮询反复拉起)。
      expect(warmed).toEqual(['alice'])
      store.addUser('carol', 3)
      realms.push('carol')
      await sleep(40)
      expect(store.sessionOwner('orchestrator-carol')).toBe(3)
      expect(warmed).toEqual(['alice', 'carol'])
      await sleep(40)
      expect(warmed).toEqual(['alice', 'carol'])
      // 归属行被清(隔离③清理后重新开通):下一 tick 重新登记 → 再预热一次。
      store.deleteSession('orchestrator-carol')
      await sleep(40)
      expect(warmed).toEqual(['alice', 'carol', 'carol'])
      expect(store.sessionOwner('orchestrator-carol')).toBe(3)
    } finally {
      dispose()
    }
  })

  it('warmAccount 失败:归属行照常登记,带账号的 console.error 只报一次(轮询不刷屏、不无限重试)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let attempts = 0
    let realmCalls = 0
    const tasks: FakeMultiTasks = {
      id: 'tasks', realm: '*', realms: () => { realmCalls += 1; return ['alice'] },
      masterIdFor: realm => `orchestrator-${realm}`,
      warmAccount: async () => { attempts += 1; throw new Error('库打不开') },
    }
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(60)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      expect(attempts).toBe(1)
      const failures = errorSpy.mock.calls.filter(call => String(call[0]).includes('账号「alice」任务内核按需预热失败'))
      expect(failures).toHaveLength(1)
      expect(String(failures[0]?.[1])).toContain('库打不开')
    } finally {
      dispose()
    }
  })

  it('warmAccount 同步抛错:同样只报一次,不崩轮询', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let realmCalls = 0
    const tasks: FakeMultiTasks = {
      id: 'tasks', realm: '*', realms: () => { realmCalls += 1; return ['alice'] },
      masterIdFor: realm => `orchestrator-${realm}`,
      warmAccount: () => { throw new Error('同步失败') },
    }
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(store.calls).toHaveLength(1)
      expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('任务内核按需预热失败'))).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('枚举失败日志去重:首次失败报一次,恢复成功后清零,再失败再报一次', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let failing = true
    let listCalls = 0
    const directory = {
      list: () => {
        listCalls += 1
        if (failing) throw new Error('目录读失败')
        return [{ realm: 'alice' }]
      },
    }
    const dispose = setupPolling(store, makeMultiTasks(['alice']), directory)
    const failures = (): number => errorSpy.mock.calls.filter(call => String(call[0]).includes('eternaAccounts.list 调用失败')).length
    try {
      await sleep(60)
      // 多个 tick 都失败:只报一次;失败轮不登记。
      expect(listCalls).toBeGreaterThanOrEqual(2)
      expect(failures()).toBe(1)
      expect(store.calls).toEqual([])
      failing = false
      await sleep(60)
      expect(failures()).toBe(1)
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      failing = true
      await sleep(60)
      expect(failures()).toBe(2)
    } finally {
      dispose()
    }
  })

  it('tasks.realms() 枚举失败同样去重(首败一次,恢复后登记)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let failing = true
    let realmCalls = 0
    const tasks: FakeMultiTasks = {
      id: 'tasks', realm: '*',
      realms: () => { realmCalls += 1; if (failing) throw new Error('tasks 目录异常'); return ['alice'] },
    }
    const dispose = setupPolling(store, tasks)
    const failures = (): number => errorSpy.mock.calls.filter(call => String(call[0]).includes('ctx.tasks.realms 调用失败')).length
    try {
      await sleep(60)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(failures()).toBe(1)
      failing = false
      await sleep(60)
      expect(failures()).toBe(1)
      expect(store.sessionOwner('orchestrator-alice')).toBe(1)
    } finally {
      dispose()
    }
  })

  it('删账号(隔离③,eternaAccounts 枚举主路径):目录不再列出 → 跳过且不报错;已登记行不在桥侧撤销', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    const listed: { realm: string }[] = [{ realm: 'alice' }]
    const dispose = setupPolling(store, makeMultiTasks([]), { list: () => [...listed] })
    try {
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      store.removeUser('alice')
      listed.length = 0
      await sleep(40)
      expect(store.calls).toHaveLength(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('删账号(隔离③,tasks.realms 回退路径):目录不再列出 → 跳过且不报错;用户表缺该账号也只跳过', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    const realms: string[] = ['alice']
    const tasks = { id: 'tasks', realm: '*', realms: () => [...realms] }
    const dispose = setupPolling(store, tasks)
    try {
      store.removeUser('alice')
      realms.length = 0
      await sleep(40)
      // 已登记行不在桥侧撤销(持久),也不新增/报错
      expect(store.calls).toHaveLength(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('多账号形态缺枚举面 → fail-closed 只报一次 console.error,不写归属行', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    let realmReads = 0
    // getter 每次 tick 都会被读取(桥检测 runtime.realms 是否在位),用于证明轮询确实执行了多轮。
    const tasks = { id: 'tasks', realm: '*', get realms(): undefined { realmReads += 1; return undefined } }
    const dispose = setupPolling(store, tasks)
    try {
      await sleep(40)
      expect(realmReads).toBeGreaterThanOrEqual(2)
      expect(store.calls).toEqual([])
      expect(errorSpy).toHaveBeenCalledOnce()
    } finally {
      dispose()
    }
  })

  it('查询失败与登记失败分开去重:查询恢复后登记抛错仍打日志,恢复后各自清零', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const base = makeFakeStore({ alice: 1 })
    let lookupFails = true
    let registerFails = false
    let realmCalls = 0
    const store: FakeStore = {
      ...base,
      userIdByAccount: (account) => {
        if (lookupFails) throw new Error('账号表读取失败')
        return base.userIdByAccount(account)
      },
      recordSession: (sessionId, ownerId, workspaceId) => {
        if (registerFails) throw new Error('归属写入失败')
        base.recordSession(sessionId, ownerId, workspaceId)
      },
    }
    const tasks = { id: 'tasks', realm: '*', realms: () => { realmCalls += 1; return ['alice'] } }
    const dispose = setupPolling(store, tasks)
    const lookupErrors = (): number => errorSpy.mock.calls.filter(call => String(call[0]).includes('「alice」userIdByAccount 查询失败')).length
    const registerErrors = (): number => errorSpy.mock.calls.filter(call => String(call[0]).includes('「alice」主会话归属登记失败')).length
    try {
      await sleep(40)
      expect(realmCalls).toBeGreaterThanOrEqual(2)
      expect(lookupErrors()).toBe(1)
      expect(registerErrors()).toBe(0)
      expect(store.calls).toEqual([])

      // 查询恢复,但登记仍抛错:必须打出登记失败日志(旧实现与查询共用去重会被吞)。
      lookupFails = false
      registerFails = true
      await sleep(40)
      expect(lookupErrors()).toBe(1)
      expect(registerErrors()).toBe(1)
      expect(store.calls).toEqual([])

      // 登记恢复:成功落行;查询失败状态已清零,若之后再次查询失败会重新报一次。
      registerFails = false
      await sleep(40)
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      expect(registerErrors()).toBe(1)

      store.deleteSession('orchestrator-alice')
      lookupFails = true
      await sleep(40)
      expect(lookupErrors()).toBe(2)
    } finally {
      dispose()
    }
  })
})
