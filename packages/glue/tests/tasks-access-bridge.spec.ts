/**
 * tasks↔access 归属桥多账号路由单测(隔离② 2026-12-30)。
 *
 * 覆盖:
 * - 两账号各自 recordSession(masterId(account), userId(account), null);
 *   两账号两 realm 互不串号(约定派生 orchestrator-<realm>/masterIdFor 逐账号);
 * - 用户不在表 → 跳过 + console.error(同账号轮询不刷屏);
 * - 无 realmOf() 单值依赖(多账号形态不读 tasks.realmOf/masterId 单值);
 * - 新账号创建后轮询发现并登记;已登记归属正确不重复写;删账号后跳过不报错;
 * - 幂等重跑;枚举面缺席 fail-closed 只报错一次。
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
  }
}

interface FakeMultiTasks {
  readonly id: string
  readonly realm: string
  realms(): readonly string[]
  masterIdFor?(realm: string): string | undefined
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

  it('masterIdFor(realm) 返回值优先;未装载/undefined 时约定派生 orchestrator-<realm>', () => {
    const store = makeFakeStore({ alice: 1, bob: 2 })
    const tasks = makeMultiTasks(['alice', 'bob'], realm => realm === 'alice' ? 'custom-master-a' : undefined)
    const { dispose } = setup(store, tasks)
    dispose()
    expect(store.calls.map(call => call.sessionId)).toEqual(['custom-master-a', 'orchestrator-bob'])
  })

  it('用户不在表 → 跳过 + console.error(只报一次,不刷屏)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    const tasks = makeMultiTasks(['alice', 'ghost'])
    const { dispose } = setup(store, tasks)
    try {
      await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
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
    const harness = makeFakeContext()
    harness.provide('eternaAccessStore', store)
    harness.provide('tasks', tasks)
    const dispose = mount(harness, { pollIntervalMs: 5 })
    try {
      expect(store.calls).toEqual([{ sessionId: 'orchestrator-alice', ownerId: 1, workspaceId: null }])
      store.addUser('carol', 3)
      realms.push('carol')
      await new Promise<void>((resolve) => { setTimeout(resolve, 30) })
      expect(store.sessionOwner('orchestrator-carol')).toBe(3)
    } finally {
      dispose()
    }
  })

  it('删账号(隔离③):目录不再列出 → 跳过且不报错;用户表缺该账号也只跳过', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    const realms: string[] = ['alice']
    const tasks = { id: 'tasks', realm: '*', realms: () => [...realms] }
    const harness = makeFakeContext()
    harness.provide('eternaAccessStore', store)
    harness.provide('tasks', tasks)
    const dispose = mount(harness, { pollIntervalMs: 5 })
    try {
      store.removeUser('alice')
      realms.length = 0
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      // 已登记行不在桥侧撤销(持久),也不新增/报错
      expect(store.calls).toHaveLength(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('多账号形态缺枚举面 → fail-closed 只报一次 console.error,不写归属行', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = makeFakeStore({ alice: 1 })
    const tasks = { id: 'tasks', realm: '*' }
    const { dispose } = setup(store, tasks)
    dispose()
    expect(store.calls).toEqual([])
    expect(errorSpy).toHaveBeenCalledOnce()
  })
})
