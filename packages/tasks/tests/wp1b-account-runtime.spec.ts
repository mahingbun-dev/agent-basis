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
  dispose(): void | Promise<void> { this.disposed = true }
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

  it('回收不存在的账号返回 false(无可回收实例)', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({ create: account => new FakeRuntime(account.realm) })
    await expect(manager.disposeAccount('ghost')).resolves.toBe(false)
  })

  it('显式回收在册实例返回 true,二次回收返回 false', async () => {
    const manager = new AccountRuntimeManager<FakeRuntime>({ create: account => new FakeRuntime(account.realm) })
    await manager.forAccount(ctx('alice'))
    await expect(manager.disposeAccount('alice')).resolves.toBe(true)
    await expect(manager.disposeAccount('alice')).resolves.toBe(false)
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

  it('进程关闭全量回收:disposeAll({ includePinned: true }) 连 pinned 账号一并回收(关停必须关库)', async () => {
    const seen: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      pinned: () => true,
      onDispose: (realm) => { seen.push(realm) },
    })
    const alice = await manager.forAccount(ctx('alice'))
    const bob = await manager.forAccount(ctx('bob'))
    const result = await manager.disposeAll({ includePinned: true })
    expect(result).toEqual({ disposed: ['bob', 'alice'], pinned: [] })
    expect(alice.disposed).toBe(true)
    expect(bob.disposed).toBe(true)
    expect(seen).toEqual(['bob', 'alice'])
    expect(manager.realms()).toEqual([])
  })

  it('disposeAll 串行 await 每个 runtime 的异步 dispose(逆序)', async () => {
    const events: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        runtime.dispose = async () => {
          events.push(`start:${account.realm}`)
          await new Promise(resolve => setTimeout(resolve, 5))
          runtime.disposed = true
          events.push(`end:${account.realm}`)
        }
        return runtime
      },
    })
    await manager.forAccount(ctx('alice'))
    await manager.forAccount(ctx('bob'))
    const result = await manager.disposeAll({ includePinned: true })
    expect(result.disposed).toEqual(['bob', 'alice'])
    expect(events).toEqual(['start:bob', 'end:bob', 'start:alice', 'end:alice'])
    expect(manager.realms()).toEqual([])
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

describe('onCreate 生命周期与选项校验', () => {
  it('onCreate 仅在新建实例时调用一次(重复 forAccount 不重复订阅),回收时调用其清理函数', async () => {
    const created: string[] = []
    const cleaned: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      onCreate: (account) => {
        created.push(account.realm)
        return () => { cleaned.push(account.realm) }
      },
    })
    const first = await manager.forAccount(ctx('alice'))
    expect(await manager.forAccount(ctx('alice'))).toBe(first)
    expect(created).toEqual(['alice'])
    await manager.disposeAccount('alice')
    expect(cleaned).toEqual(['alice'])
    // 重建后再次 onCreate,再次回收再次清理。
    await manager.forAccount(ctx('alice'))
    expect(created).toEqual(['alice', 'alice'])
    await manager.disposeAll()
    expect(cleaned).toEqual(['alice', 'alice'])
  })

  it('非法 maxRealms / idleMs 构造期抛错', () => {
    expect(() => new AccountRuntimeManager<FakeRuntime>({ create: a => new FakeRuntime(a.realm), maxRealms: 0 }))
      .toThrow(/maxRealms/)
    expect(() => new AccountRuntimeManager<FakeRuntime>({ create: a => new FakeRuntime(a.realm), idleMs: -1 }))
      .toThrow(/idleMs/)
  })
})

describe('池上限(LRU)与闲置回收', () => {
  it('N > maxRealms:按最久未使用回收(被访问过的实例保留),回收调用 dispose', async () => {
    let now = 100
    const disposed: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        const original = runtime.dispose.bind(runtime)
        runtime.dispose = () => { disposed.push(account.realm); return original() }
        return runtime
      },
      maxRealms: 2,
      now: () => now,
    })
    const a = await manager.forAccount(ctx('a'))
    now = 110
    const b = await manager.forAccount(ctx('b'))
    now = 120
    // 访问 a 刷新 lastUsedAt:此后 b 才是最久未使用。
    await manager.forAccount(ctx('a'))
    now = 130
    const c = await manager.forAccount(ctx('c'))
    expect([...manager.realms()].sort()).toEqual(['a', 'c'])
    expect(disposed).toEqual(['b'])
    expect(b.disposed).toBe(true)
    expect(a.disposed).toBe(false)
    expect(c.disposed).toBe(false)
  })

  it('闲置超过 idleMs 的实例在下一次 forAccount 惰性回收;最近使用的不回收', async () => {
    let now = 1_000
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      idleMs: 100,
      now: () => now,
    })
    const a = await manager.forAccount(ctx('a'))
    now = 1_050
    const b = await manager.forAccount(ctx('b'))
    now = 1_200
    // 访问 b:刷新 b 的 lastUsedAt 并触发回收,reapIdle 跳过 b、回收 a(闲置 200ms > 100ms)。
    const bAgain = await manager.forAccount(ctx('b'))
    expect(bAgain).toBe(b)
    expect(a.disposed).toBe(true)
    expect(manager.get('a')).toBeUndefined()
    expect(manager.get('b')).toBe(b)
    // 未到阈值前不回收。
    now = 1_250
    await manager.forAccount(ctx('c'))
    expect(manager.get('b')).toBe(b)
    now = 1_400
    await manager.forAccount(ctx('c'))
    expect(b.disposed).toBe(true)
  })

  it('LRU 回收跳过 pinned 账号,改逐出下一个非 pinned;解除 pin 后可回收', async () => {
    let now = 100
    let pinnedRealm: string | undefined = 'a'
    const disposed: string[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        const original = runtime.dispose.bind(runtime)
        runtime.dispose = () => { disposed.push(account.realm); return original() }
        return runtime
      },
      pinned: (_account, runtime) => runtime.realm === pinnedRealm,
      maxRealms: 2,
      now: () => now,
    })
    await manager.forAccount(ctx('a'))
    now = 110
    await manager.forAccount(ctx('b'))
    now = 120
    // 池超限:keep c;a 最旧但 pinned → 跳过,逐出 b。
    await manager.forAccount(ctx('c'))
    expect([...manager.realms()].sort()).toEqual(['a', 'c'])
    expect(disposed).toEqual(['b'])
    // 解除 pin:新建 d 时 a(最旧且非 pinned)被逐出。
    pinnedRealm = undefined
    now = 130
    await manager.forAccount(ctx('d'))
    expect([...manager.realms()].sort()).toEqual(['c', 'd'])
    expect(disposed).toEqual(['b', 'a'])
  })

  it('闲置回收跳过 pinned 账号;解除 pin 后再次触发可回收', async () => {
    let now = 1_000
    let pinnedRealm: string | undefined = 'a'
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: account => new FakeRuntime(account.realm),
      pinned: (_account, runtime) => runtime.realm === pinnedRealm,
      idleMs: 100,
      now: () => now,
    })
    const a = await manager.forAccount(ctx('a'))
    now = 1_050
    const b = await manager.forAccount(ctx('b'))
    now = 1_200
    // 访问 b 触发惰性回收:a 已闲置但 pinned → 保留。
    await manager.forAccount(ctx('b'))
    expect(a.disposed).toBe(false)
    expect(manager.get('a')).toBe(a)
    // 解除 pin 后再次触发:闲置的 a 被回收。
    pinnedRealm = undefined
    now = 1_210
    await manager.forAccount(ctx('b'))
    expect(a.disposed).toBe(true)
    expect(manager.get('a')).toBeUndefined()
    expect(b.disposed).toBe(false)
  })

  it('evict 与并发装配竞态:等 in-flight 收敛,建出实例立即回收不残留', async () => {
    let started: (() => void) | undefined
    let release: (() => void) | undefined
    const startedGate = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let buildCount = 0
    const built: FakeRuntime[] = []
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: async (account) => {
        buildCount += 1
        started?.()
        await gate
        const runtime = new FakeRuntime(account.realm)
        built.push(runtime)
        return runtime
      },
    })
    const building = manager.forAccount(ctx('alice'))
    await startedGate
    const evicting = manager.disposeAccount('alice')
    release?.()
    await expect(building).rejects.toThrow(/回收/)
    await expect(evicting).resolves.toBe(true)
    expect(manager.get('alice')).toBeUndefined()
    expect(manager.realms()).toEqual([])
    expect(built).toHaveLength(1)
    expect(built[0]?.disposed).toBe(true)
    expect(buildCount).toBe(1)
    // 回收不缓存:之后可按同 realm 重建。
    const rebuilt = await manager.forAccount(ctx('alice'))
    expect(rebuilt.disposed).toBe(false)
  })
})


describe('M-1 并发回收/关停竞态', () => {
  it('M-1a:回收候选在 await 窗口内被重新访问 → 跳过不关库', async () => {
    let now = 1_000
    let releaseA: (() => void) | undefined
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    let aDisposeStarted: (() => void) | undefined
    const startedA = new Promise<void>((resolve) => { aDisposeStarted = resolve })
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        if (account.realm === 'a') {
          runtime.dispose = async () => {
            aDisposeStarted?.()
            await gateA
            runtime.disposed = true
          }
        }
        return runtime
      },
      idleMs: 100,
      now: () => now,
    })
    const a = await manager.forAccount(ctx('a'))
    now = 1_100
    const b = await manager.forAccount(ctx('b'))
    now = 1_300 // a(闲置 300ms)、b(闲置 200ms)均超阈值
    // 建 c 触发惰性回收:候选 [a, b],先 await a 的异步 dispose。
    const buildingC = manager.forAccount(ctx('c'))
    await startedA
    // 窗口内 b 被再次访问(刷新 lastUsedAt),a 回收完成后不得继续回收 b。
    const bAgain = await manager.forAccount(ctx('b'))
    expect(bAgain).toBe(b)
    releaseA?.()
    const c = await buildingC
    expect(a.disposed).toBe(true)
    expect(b.disposed).toBe(false)
    expect(manager.get('b')).toBe(b)
    expect(manager.get('c')).toBe(c)
  })

  it('M-1a:回收候选在 await 窗口内被 pin → 跳过不关库', async () => {
    let now = 1_000
    let pinned = false
    let releaseA: (() => void) | undefined
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    let aDisposeStarted: (() => void) | undefined
    const startedA = new Promise<void>((resolve) => { aDisposeStarted = resolve })
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        if (account.realm === 'a') {
          runtime.dispose = async () => {
            aDisposeStarted?.()
            await gateA
            runtime.disposed = true
          }
        }
        return runtime
      },
      pinned: (_account, runtime) => runtime.realm === 'b' && pinned,
      idleMs: 100,
      now: () => now,
    })
    await manager.forAccount(ctx('a'))
    now = 1_100
    const b = await manager.forAccount(ctx('b'))
    now = 1_300
    const buildingC = manager.forAccount(ctx('c'))
    await startedA
    pinned = true // 窗口内 b 变为活动(pin)
    releaseA?.()
    await buildingC
    expect(b.disposed).toBe(false)
    expect(manager.get('b')).toBe(b)
  })

  it('M-1b:maxRealms=1 并发装配不返回已 dispose 的 runtime,终态收敛到上限内', async () => {
    let releaseA: (() => void) | undefined
    let releaseC: (() => void) | undefined
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    const gateC = new Promise<void>((resolve) => { releaseC = resolve })
    let tick = 0
    const manager = new AccountRuntimeManager<FakeRuntime>({
      maxRealms: 1,
      now: () => (tick += 10),
      create: async (account) => {
        await (account.realm === 'a' ? gateA : gateC)
        return new FakeRuntime(account.realm)
      },
    })
    const seenDisposedAtReturn: boolean[] = []
    const track = (promise: Promise<FakeRuntime>): Promise<FakeRuntime> =>
      promise.then((runtime) => {
        seenDisposedAtReturn.push(runtime.disposed)
        return runtime
      })
    const pendingA = track(manager.forAccount(ctx('a')))
    const pendingC = track(manager.forAccount(ctx('c')))
    releaseA?.()
    releaseC?.()
    const [a, c] = await Promise.all([pendingA, pendingC])
    expect(a.realm).toBe('a')
    expect(c.realm).toBe('c')
    // 交付窗口保护:并发首建返回给调用方时两个实例都不得已 disposed。
    expect(seenDisposedAtReturn).toEqual([false, false])
    // 终态池大小收敛到 maxRealms 以内,且按 LRU 逐出最旧的 a(保留 c)。
    expect(manager.realms().length).toBeLessThanOrEqual(1)
    expect(manager.realms()).toEqual(['c'])
    expect(a.disposed).toBe(true)
    expect(c.disposed).toBe(false)
  })

  it('M-1b:3 个 realm 并发 maxRealms=2,逐出最旧且返回实例当时未 dispose,终态不超上限', async () => {
    const releases = new Map<string, () => void>()
    const gates = new Map<string, Promise<void>>()
    for (const realm of ['a', 'b', 'c']) {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      releases.set(realm, release)
      gates.set(realm, gate)
    }
    let tick = 0
    const manager = new AccountRuntimeManager<FakeRuntime>({
      maxRealms: 2,
      now: () => (tick += 10),
      create: async (account) => {
        await gates.get(account.realm)
        return new FakeRuntime(account.realm)
      },
    })
    const seenDisposedAtReturn: boolean[] = []
    const track = (promise: Promise<FakeRuntime>): Promise<FakeRuntime> =>
      promise.then((runtime) => {
        seenDisposedAtReturn.push(runtime.disposed)
        return runtime
      })
    const pendingA = track(manager.forAccount(ctx('a')))
    const pendingB = track(manager.forAccount(ctx('b')))
    const pendingC = track(manager.forAccount(ctx('c')))
    // 控制首建完成序 a→b→c(最旧 = a)。
    releases.get('a')?.()
    releases.get('b')?.()
    releases.get('c')?.()
    const [a, b, c] = await Promise.all([pendingA, pendingB, pendingC])
    expect(seenDisposedAtReturn).toEqual([false, false, false])
    expect(manager.realms().length).toBeLessThanOrEqual(2)
    expect([...manager.realms()].sort()).toEqual(['b', 'c'])
    expect(a.disposed).toBe(true)
    expect(b.disposed).toBe(false)
    expect(c.disposed).toBe(false)
  })

  it('M-1b:existing 分支发现池超限(size>max,此前被 pinned 挡住)也触发容量回收', async () => {
    let now = 100
    let pinned = true
    const manager = new AccountRuntimeManager<FakeRuntime>({
      maxRealms: 1,
      now: () => now,
      pinned: () => pinned,
      create: account => new FakeRuntime(account.realm),
    })
    const a = await manager.forAccount(ctx('a'))
    now = 110
    const b = await manager.forAccount(ctx('b'))
    // 两个都 pinned:容量回收无可回收候选,池暂时超限。
    expect(manager.realms()).toEqual(['a', 'b'])
    expect(a.disposed).toBe(false)
    expect(b.disposed).toBe(false)
    // 解除 pin 后经 existing 分支访问 b:保留 b,按 LRU 逐出 a。
    pinned = false
    now = 120
    const bAgain = await manager.forAccount(ctx('b'))
    expect(bAgain).toBe(b)
    expect(manager.realms()).toEqual(['b'])
    expect(a.disposed).toBe(true)
    expect(b.disposed).toBe(false)
  })

  it('M-1c:disposeAll 等待在飞 createTasks 完成并回收,不再 post-close 创建', async () => {
    let releaseCreate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseCreate = resolve })
    let createCalls = 0
    let created: FakeRuntime | undefined
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: async (account) => {
        createCalls += 1
        await gate
        created = new FakeRuntime(account.realm)
        return created
      },
    })
    const building = manager.forAccount(ctx('alice'))
    await Promise.resolve() // 让 #build 进入 create
    let closeSettled = false
    const closing = manager.disposeAll().then((result) => {
      closeSettled = true
      return result
    })
    await Promise.resolve()
    expect(manager.disposed).toBe(true)
    expect(createCalls).toBe(1)
    releaseCreate?.()
    await expect(building).rejects.toThrow('已关闭')
    const result = await closing
    expect(closeSettled).toBe(true)
    expect(result).toEqual({ disposed: [], pinned: [] })
    expect(created?.disposed).toBe(true)
    expect(createCalls).toBe(1)
    expect(manager.realms()).toEqual([])
  })

  it('M-1c:已登记实例仍在装配收尾时 disposeAll 等待装配收敛后回收其 runtime', async () => {
    let now = 1_000
    let releaseSlow: (() => void) | undefined
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
    let slowStarted: (() => void) | undefined
    const startedSlow = new Promise<void>((resolve) => { slowStarted = resolve })
    const manager = new AccountRuntimeManager<FakeRuntime>({
      create: (account) => {
        const runtime = new FakeRuntime(account.realm)
        if (account.realm === 'old') {
          runtime.dispose = async () => {
            slowStarted?.()
            await slowGate
            runtime.disposed = true
          }
        }
        return runtime
      },
      idleMs: 100,
      now: () => now,
    })
    const old = await manager.forAccount(ctx('old'))
    now = 1_300
    // 'new' 注册后会在 #build 内 awaitold 的慢 dispose;期间调用 disposeAll。
    const buildingNew = manager.forAccount(ctx('new'))
    await startedSlow
    let closeSettled = false
    const closing = manager.disposeAll().then((result) => { closeSettled = true; return result })
    await Promise.resolve()
    expect(closeSettled).toBe(false)
    releaseSlow?.()
    await expect(buildingNew).rejects.toThrow(/已关闭|回收/)
    await closing
    expect(old.disposed).toBe(true)
    expect(manager.realms()).toEqual([])
    expect(manager.get('new')).toBeUndefined()
  })
})
