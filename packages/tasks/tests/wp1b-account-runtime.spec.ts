/**
 * 60 号 WP1-b:账号 runtime 管理器(§5.2)——单次装配、按账号惰性建实例。
 *
 * 覆盖:同 realm 并发共享 in-flight(绝不双建)、工厂失败不缓存、显式回收可重建、
 * disposeAll 逆序且跳过 pinned、关停竞态(建出即关)、状态面。
 */
import { describe, expect, it, vi } from 'vitest'
import { AccountRuntimeError, AccountRuntimeManager, type AccountRuntimeHandle } from '../src/session/account-runtime.ts'
import type { AccountContext } from '../src/session/account.ts'

const ctx = (realm: string, ownerId = 1): AccountContext => ({
  realm, ownerId, workspaceRoot: `/srv/workspaces/${realm}`,
})

class FakeRuntime implements AccountRuntimeHandle {
  disposed = false
  constructor(readonly realm: string) {}
  dispose(): void { this.disposed = true }
}

describe('forAccount:懒建 + 并发共享 in-flight', () => {
  it('同 realm 并发 5 次只建一次(同一个实例)', async () => {
    let created = 0
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: async (account) => {
        created += 1
        await new Promise(resolve => setTimeout(resolve, 5))
        return new FakeRuntime(account.realm)
      },
    })
    const results = await Promise.all(Array.from({ length: 5 }, () => manager.forAccount(ctx('alice'))))
    expect(created).toBe(1)
    expect(new Set(results).size).toBe(1)
    expect(manager.realms()).toEqual(['alice'])
  })

  it('不同 realm 各建一次,互不复用', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({ create: account => new FakeRuntime(account.realm) })
    const a = await manager.forAccount(ctx('alice'))
    const b = await manager.forAccount(ctx('bob'))
    expect(a).not.toBe(b)
    expect(manager.realms()).toEqual(['alice', 'bob'])
    expect(manager.get('alice')).toBe(a)
  })

  it('工厂抛错 → AccountRuntimeError(带 realm),且不缓存失败:修复后同键可重试', async () => {
    let attempt = 0
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        attempt += 1
        if (attempt === 1) throw new Error('库打不开')
        return new FakeRuntime(account.realm)
      },
    })
    const failure = await manager.forAccount(ctx('alice')).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AccountRuntimeError)
    expect((failure as AccountRuntimeError).realm).toBe('alice')
    expect((failure as Error).message).toContain('库打不开')
    const retried = await manager.forAccount(ctx('alice'))
    expect(retried.realm).toBe('alice')
    expect(attempt).toBe(2)
  })

  it('并发失败也只建一次(失败同样共享 in-flight)', async () => {
    let created = 0
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: () => { created += 1; throw new Error('boom') },
    })
    await Promise.all(Array.from({ length: 3 }, () => manager.forAccount(ctx('alice')).catch(() => undefined)))
    expect(created).toBe(1)
  })
})

describe('disposeAccount / disposeAll', () => {
  it('显式回收:dispose 被调用,可同 realm 重建', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({ create: account => new FakeRuntime(account.realm) })
    const first = await manager.forAccount(ctx('alice'))
    await manager.disposeAccount('alice')
    expect(first.disposed).toBe(true)
    expect(manager.get('alice')).toBeUndefined()
    const second = await manager.forAccount(ctx('alice'))
    expect(second).not.toBe(first)
  })

  it('回收不存在的账号是无操作', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({ create: account => new FakeRuntime(account.realm) })
    await expect(manager.disposeAccount('ghost')).resolves.toBeUndefined()
  })

  it('disposeAll 逆序回收,并跳过 pinned 账号(仍在活动的不能被拆)', async () => {
    const seen: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      pinned: (_account, runtime) => runtime.realm === 'bob',
      onDispose: (realm) => { seen.push(realm) },
    })
    const alice = await manager.forAccount(ctx('alice'))
    const bob = await manager.forAccount(ctx('bob'))
    const carol = await manager.forAccount(ctx('carol'))
    const result = await manager.disposeAll()
    expect(result.disposed).toEqual(['carol', 'alice'])
    expect(result.pinned).toEqual(['bob'])
    expect(alice.disposed).toBe(true)
    expect(carol.disposed).toBe(true)
    expect(bob.disposed).toBe(false)
    expect(seen).toEqual(['carol', 'alice'])
  })

  it('关停后 forAccount 拒绝;in-flight 建出的实例当场回收', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: async (account) => { await gate; return new FakeRuntime(account.realm) },
    })
    const building = manager.forAccount(ctx('alice'))
    const closing = manager.disposeAll()
    release?.()
    await expect(building).rejects.toThrow('已关闭')
    await closing
    // 实例已建但不留在册(避免无人管理的实例)。
    expect(manager.realms()).toEqual([])
    await expect(manager.forAccount(ctx('alice'))).rejects.toThrow('已关闭')
  })
})

describe('状态面', () => {
  it('stats 反映在册与 building;accountOf 给出账号上下文', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: async (account) => {
        if (account.realm === 'bob') await gate
        return new FakeRuntime(account.realm)
      },
    })
    await manager.forAccount(ctx('alice', 7))
    const bobPending = manager.forAccount(ctx('bob', 8))
    expect(manager.stats()).toEqual({ realms: ['alice'], building: ['bob'] })
    release?.()
    await bobPending
    expect(manager.stats()).toEqual({ realms: ['alice', 'bob'], building: [] })
    expect(manager.accountOf('alice')?.ownerId).toBe(7)
    expect(manager.disposed).toBe(false)
  })

  it('onDispose 回调异常不外溢', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      onDispose: vi.fn(() => { throw new Error('log sink 挂了') }),
    })
    await manager.forAccount(ctx('alice'))
    // 回调异常必须被吞掉:回收失败会连带宿主关停失败。
    await expect(manager.disposeAll()).resolves.toBeDefined()
  })
})
