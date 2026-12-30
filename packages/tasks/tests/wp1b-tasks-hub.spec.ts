/**
 * 60 号 WP1-b:多账号 hub(§5.2 装配半边的可独立验证切片)。
 *
 * 覆盖:
 * - 会话 → 账号 → runtime 的分派(两个账号各得自己的实例,主会话判定按实例);
 * - 启动恢复 warm:有活动工作的账号先建、失败逐个隔离不阻断其他账号;
 * - 显式回收可重建、进程关闭逆序全量回收(pinned 仅约束闲置/容量回收);
 * - 观测面每账号带 realm(不认领同名全局项)。
 */
import { describe, expect, it } from 'vitest'
import { TasksHub } from '../src/session/tasks-hub.ts'
import type { AccountContext } from '../src/session/account.ts'
import { masterSessionId } from '../src/session/sessions.ts'

const ctx = (realm: string, ownerId = 1): AccountContext => ({ realm, ownerId, workspaceRoot: `/srv/workspaces/${realm}` })

class FakeRuntime {
  disposed = false
  constructor(readonly realm: string, readonly masterId: string | undefined) {}
  dispose(): void { this.disposed = true }
}

const directory = {
  accountOfSession: (sessionId: string): AccountContext | undefined => {
    for (const realm of ['alice', 'bob']) {
      if (sessionId === `orchestrator-${realm}` || sessionId === `worker-${realm}\u0000t-1`) return ctx(realm, realm === 'alice' ? 1 : 2)
    }
    return undefined
  },
}

const hubWith = (created: string[], overrides: { pinned?: (account: AccountContext, runtime: FakeRuntime) => boolean } = {}) =>
  new TasksHub<FakeRuntime>({
    create: (account) => { created.push(account.realm); return new FakeRuntime(account.realm, masterSessionId(account.realm)) },
    directory,
    ...overrides,
  })

describe('分派:会话 → 账号 → runtime', () => {
  it('两个账号各得自己的实例,主会话判定按实例而非全局单值', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const a = await hub.forSession('orchestrator-alice')
    const b = await hub.forSession('orchestrator-bob')
    expect(a.ok && a.runtime.realm).toBe('alice')
    expect(b.ok && b.runtime.realm).toBe('bob')
    expect(created).toEqual(['alice', 'bob'])
    expect(hub.masterOf('alice')).toBe('orchestrator-alice')
    expect(hub.masterOf('bob')).toBe('orchestrator-bob')
  })

  it('worker 会话归属其账号;未知会话不分派任何实例', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const worker = await hub.forSession('worker-alice\u0000t-1')
    expect(worker.ok && worker.runtime.realm).toBe('alice')
    const stranger = await hub.forSession('subagent-9')
    expect(stranger.ok ? undefined : stranger.failure).toEqual({ code: 'anonymous' })
    expect(created).toEqual(['alice'])
  })

  it('isMasterSession:主会话为真、worker/未知为假;实例未建时按确定性派生判定', async () => {
    const hub = hubWith([])
    expect(hub.isMasterSession('orchestrator-alice')).toBe(true)
    expect(hub.isMasterSession('orchestrator-bob')).toBe(true)
    expect(hub.isMasterSession('worker-alice\u0000t-1')).toBe(false)
    expect(hub.isMasterSession('subagent-9')).toBe(false)
  })
})

describe('启动恢复 warm(§5.2 约束 5)', () => {
  it('预建有活动工作的账号,不等用户打开页面', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const result = await hub.warm([ctx('alice', 1), ctx('bob', 2)])
    expect(result.warmed).toEqual(['alice', 'bob'])
    expect(result.failed).toEqual([])
    expect(hub.view().realms).toEqual(['alice', 'bob'])
  })

  it('单账号装配失败不阻断其他账号(失败带 realm,可重试)', async () => {
    const created: string[] = []
    const hub = new TasksHub<FakeRuntime>({
      create: (account) => {
        created.push(account.realm)
        if (account.realm === 'bob') throw new Error('库损坏')
        return new FakeRuntime(account.realm, masterSessionId(account.realm))
      },
      directory,
    })
    const result = await hub.warm([ctx('alice', 1), ctx('bob', 2)])
    expect(result.warmed).toEqual(['alice'])
    expect(result.failed).toEqual([{ realm: 'bob', detail: expect.stringContaining('库损坏') as unknown as string }])
    // bob 失败不缓存:alice 的实例在册,bob 可再试。
    expect(hub.view().realms).toEqual(['alice'])
    expect(created).toEqual(['alice', 'bob'])
  })
})

describe('生命周期', () => {
  it('显式回收后同账号可重建(注销/运维重置路径)', async () => {
    const hub = hubWith([])
    const first = await hub.forSession('orchestrator-alice')
    await hub.disposeAccount('alice')
    expect(first.ok && first.runtime.disposed).toBe(true)
    expect(hub.get('alice')).toBeUndefined()
    const second = await hub.forSession('orchestrator-alice')
    expect(second.ok && second.runtime).not.toBe(first.ok && first.runtime)
  })

  it('进程关闭逆序全量回收:pinned 只约束闲置/容量回收,关停时活动账号一并回收(关停必须关库)', async () => {
    const hub = hubWith([], { pinned: (_account, runtime) => runtime.realm === 'bob' })
    const alice = await hub.forSession('orchestrator-alice')
    const bob = await hub.forSession('orchestrator-bob')
    const result = await hub.dispose()
    expect(result).toEqual({ disposed: ['bob', 'alice'], pinned: [] })
    expect(alice.ok && alice.runtime.disposed).toBe(true)
    expect(bob.ok && bob.runtime.disposed).toBe(true)
    expect(hub.view().realms).toEqual([])
  })

  it('观测面每账号一项且带 realm;关闭后 forSession 拒绝', async () => {
    const hub = hubWith([])
    await hub.forSession('orchestrator-alice')
    expect(hub.view()).toEqual({ realms: ['alice'], building: [], masters: { alice: 'orchestrator-alice' } })
    await hub.dispose()
    const late = await hub.forSession('orchestrator-alice')
    expect(late.ok ? undefined : late.failure).toMatchObject({ code: 'runtimeUnavailable', realm: 'alice' })
  })
})

describe('池配置与 onCreate 生命周期(透传管理器语义)', () => {
  it('onCreate 仅新建时一次,disposeAccount 回收返回 bool 并触发清理', async () => {
    const events: string[] = []
    const hub = new TasksHub<FakeRuntime>({
      create: account => new FakeRuntime(account.realm, masterSessionId(account.realm)),
      directory,
      onCreate: (account) => {
        events.push(`open:${account.realm}`)
        return () => { events.push(`close:${account.realm}`) }
      },
    })
    const first = await hub.forSession('orchestrator-alice')
    const second = await hub.forSession('orchestrator-alice')
    expect(first.ok && second.ok && first.runtime === second.runtime).toBe(true)
    expect(events).toEqual(['open:alice'])
    await expect(hub.disposeAccount('alice')).resolves.toBe(true)
    expect(events).toEqual(['open:alice', 'close:alice'])
    await expect(hub.disposeAccount('alice')).resolves.toBe(false)
    await expect(hub.disposeAccount('ghost')).resolves.toBe(false)
    const again = await hub.forSession('orchestrator-alice')
    expect(again.ok).toBe(true)
    expect(events).toEqual(['open:alice', 'close:alice', 'open:alice'])
  })

  it('maxRealms 与 idleMs/now 透传:LRU 上限与时钟驱动闲置回收生效', async () => {
    const dir = {
      accountOfSession: (sessionId: string): AccountContext | undefined =>
        ['a', 'b', 'c'].includes(sessionId) ? ctx(sessionId) : undefined,
    }
    let now = 100
    const disposed: string[] = []
    const hub = new TasksHub<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm, masterSessionId(account.realm))
        runtime.dispose = () => { disposed.push(account.realm); runtime.disposed = true }
        return runtime
      },
      directory: { accountOfSession: (sessionId: string) => dir.accountOfSession(sessionId.replace('orchestrator-', '')) },
      maxRealms: 2,
      idleMs: 50,
      now: () => now,
    })
    await hub.forAccount(ctx('a'))
    now = 110
    await hub.forAccount(ctx('b'))
    now = 120
    await hub.forAccount(ctx('a'))
    now = 130
    await hub.forAccount(ctx('c'))
    expect([...hub.view().realms].sort()).toEqual(['a', 'c'])
    expect(disposed).toEqual(['b'])
    // 闲置回收:推进时钟后 c 超过 idleMs,访问 a 触发回收 c。
    now = 300
    await hub.forAccount(ctx('a'))
    expect(hub.get('c')).toBeUndefined()
    expect(disposed).toContain('c')
  })
})
