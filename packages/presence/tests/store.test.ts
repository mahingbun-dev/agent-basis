/**
 * Store 单测:建库/schema 守卫/声明替换/消息单向状态机/幂等/TTL/租户池隔离。
 *
 * 用真实 `node:sqlite`(不 mock):这些行为恰恰是 SQL 语义(部分唯一索引、LIMIT、
 * 时间比较)在起作用,mock 掉 SQL 等于不测。
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PresenceRealmRouter } from '../src/store/realm.ts'
import { KV, PresenceStore, assertAccountName } from '../src/store/store.ts'

const temps: string[] = []

/** 建一个临时租户根(每个用例独立,避免库文件互扰)。 */
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'presence-test-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 固定时钟(过期判定可测,不抖)。 */
function clock(start = Date.parse('2026-11-27T00:00:00.000Z')): { now: () => number; tick: (ms: number) => void } {
  let current = start
  return { now: () => current, tick: (ms) => { current += ms } }
}

describe('PresenceStore 建库与守卫', () => {
  it('库落 <root>/<account>/.eterna/presence.sqlite3,权限 0600', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    expect(store.path).toBe(join(root, 'alice', '.eterna', 'presence.sqlite3'))
    const mode = statSync(store.path).mode & 0o777
    expect(mode).toBe(0o600)
    expect(store.readKV(KV.store.schema)).toBe('1')
    store.close()
  })

  it('非法账号名 fail-closed(路径逃逸防护)', () => {
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
      expect(() => { assertAccountName(bad) }).toThrow(/非法租户账号/)
    }
    expect(() => new PresenceStore('../escape', { tenantRoot: tempRoot() })).toThrow(/非法租户账号/)
  })

  it('库版本高于本版本拒开(前向守卫)', () => {
    const root = tempRoot()
    const store = new PresenceStore('bob', { tenantRoot: root })
    store.writeKV(KV.store.schema, '99')
    store.close()
    expect(() => new PresenceStore('bob', { tenantRoot: root })).toThrow(/不支持的 presence 数据库版本/)
  })

  it('库版本过老拒开并提示换目录', () => {
    const root = tempRoot()
    const store = new PresenceStore('bob', { tenantRoot: root })
    store.writeKV(KV.store.schema, '0')
    store.close()
    expect(() => new PresenceStore('bob', { tenantRoot: root })).toThrow(/请换用新的状态目录/)
  })
})

describe('claim:每会话至多一条 active', () => {
  it('新声明把旧的置 dropped(声明是当前意图,不是历史列表)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    const first = store.declareClaim({ id: 'c1', sessionId: 's1', topic: '旧任务', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    const second = store.declareClaim({ id: 'c2', sessionId: 's1', topic: '新任务', paths: ['src'], createdAt: '2026-11-27T00:01:00.000Z' })
    expect(second.topic).toBe('新任务')
    expect(store.activeClaimOf('s1')?.id).toBe('c2')
    const all = store.db.prepare('SELECT id, status FROM claim ORDER BY id').all() as Array<{ id: string; status: string }>
    expect(all).toEqual([{ id: 'c1', status: 'dropped' }, { id: 'c2', status: 'active' }])
    expect(first.id).toBe('c1')
    store.close()
  })

  it('endClaim 结束 active 声明,返回受影响条数(0 不是错误)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.declareClaim({ id: 'c1', sessionId: 's1', topic: 'x', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    expect(store.endClaim('s1', 'done', '2026-11-27T00:02:00.000Z')).toBe(1)
    expect(store.activeClaimOf('s1')).toBeUndefined()
    expect(store.endClaim('s1', 'dropped', '2026-11-27T00:03:00.000Z')).toBe(0)
    store.close()
  })

  it('空串 topic 里的脏路径 JSON 不炸(降级为空 paths)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.db.prepare(
      'INSERT INTO claim (id, session_id, topic, paths, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('c1', 's1', 'topic', 'not-json', 'active', '2026-11-27T00:00:00.000Z', '2026-11-27T00:00:00.000Z')
    expect(store.activeClaimOf('s1')?.paths).toEqual([])
    store.close()
  })
})

describe('claim:TTL 与查询', () => {
  it('liveClaims 排除自己并过滤过期声明', () => {
    const root = tempRoot()
    const c = clock()
    const store = new PresenceStore('alice', { tenantRoot: root, now: c.now })
    store.declareClaim({ id: 'c1', sessionId: 's1', topic: '我', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    store.declareClaim({ id: 'c2', sessionId: 's2', topic: '别人', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    c.tick(31 * 60 * 1000) // 31 分钟
    const live = store.liveClaims('s1', 30 * 60 * 1000)
    expect(live).toHaveLength(0) // 全部过期
    c.tick(-2 * 60 * 1000) // 回到 29 分钟
    const liveAgain = store.liveClaims('s1', 30 * 60 * 1000)
    expect(liveAgain.map(item => item.id)).toEqual(['c2']) // 只排除自己
    store.close()
  })

  it('liveClaims 按 updated_at 降序(最近的声明优先参与比对)', () => {
    const root = tempRoot()
    // 必须注入时钟:否则真实 now 已远晚于种子时间戳,两条都判过期,
    // 测试会因为「跑得比 TTL 早/晚」而随机变绿变红。
    const c = clock()
    const store = new PresenceStore('alice', { tenantRoot: root, now: c.now })
    store.declareClaim({ id: 'old', sessionId: 's-old', topic: 'a', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    store.declareClaim({ id: 'new', sessionId: 's-new', topic: 'b', paths: [], createdAt: '2026-11-27T00:10:00.000Z' })
    expect(store.liveClaims('s-self', 60 * 60 * 1000).map(item => item.id)).toEqual(['new', 'old'])
    store.close()
  })
})

describe('message:单向状态机', () => {
  const base = {
    fromSessionId: 's-a',
    toSessionId: 's-b',
    text: '你好',
    mode: 'queue' as const,
    createdAt: '2026-11-27T00:00:00.000Z',
  }

  it('pending → delivered → answered 正常推进并记时间戳', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    const msg = store.insertMessage({ ...base, id: 'm1' })
    expect(msg.state).toBe('pending')
    expect(msg.deliveredAt).toBeUndefined()
    expect(store.advanceMessage('m1', 'pending', 'delivered', '2026-11-27T00:01:00.000Z')).toBe(true)
    const delivered = store.messageById('m1')
    expect(delivered?.state).toBe('delivered')
    expect(delivered?.deliveredAt).toBe('2026-11-27T00:01:00.000Z')
    expect(store.advanceMessage('m1', 'delivered', 'answered', '2026-11-27T00:02:00.000Z')).toBe(true)
    expect(store.messageById('m1')?.settledAt).toBe('2026-11-27T00:02:00.000Z')
    store.close()
  })

  it('状态不倒退:delivered → pending 被拒(防重复投递)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1' })
    store.advanceMessage('m1', 'pending', 'delivered', '2026-11-27T00:01:00.000Z')
    expect(store.advanceMessage('m1', 'delivered', 'pending', '2026-11-27T00:02:00.000Z')).toBe(false)
    expect(store.messageById('m1')?.state).toBe('delivered')
    store.close()
  })

  it('越级推进允许(如 pending → answered:目标离线时不代表「没送达」也是终态)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1' })
    expect(store.advanceMessage('m1', 'pending', 'answered', '2026-11-27T00:01:00.000Z')).toBe(true)
    expect(store.messageById('m1')?.state).toBe('answered')
    store.close()
  })

  it('同秩终态之间可覆盖(answered ↔ acked 不是倒退)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1' })
    store.advanceMessage('m1', 'pending', 'answered', '2026-11-27T00:01:00.000Z')
    expect(store.advanceMessage('m1', 'answered', 'acked', '2026-11-27T00:02:00.000Z')).toBe(true)
    store.close()
  })

  it('note 只在首次写入时落,不被后续推进覆盖(COALESCE)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1' })
    store.advanceMessage('m1', 'pending', 'expired', '2026-11-27T00:01:00.000Z', '超过 24 小时未送达')
    store.advanceMessage('m1', 'pending', 'expired', '2026-11-27T00:02:00.000Z', '另一原因')
    expect(store.messageById('m1')?.note).toBe('超过 24 小时未送达')
    store.close()
  })
})

describe('message:幂等与收件箱', () => {
  const base = {
    fromSessionId: 's-a',
    toSessionId: 's-b',
    text: 'hi',
    mode: 'queue' as const,
    createdAt: '2026-11-27T00:00:00.000Z',
  }

  it('同 (from, clientRef) 唯一:byClientRef 命中既有单', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    const first = store.insertMessage({ ...base, id: 'm1', clientRef: 'ref-1' })
    expect(store.byClientRef('s-a', 'ref-1')?.id).toBe(first.id)
    // 直接再插同 ref 会撞唯一索引——证明约束真的在库上,不只是应用层约定。
    expect(() => store.insertMessage({ ...base, id: 'm2', clientRef: 'ref-1' })).toThrow()
    store.close()
  })

  it('clientRef 缺席时多条共存(唯一索引是部分索引)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1' })
    store.insertMessage({ ...base, id: 'm2' })
    expect(store.inboxOf('s-b')).toHaveLength(2)
    store.close()
  })

  it('inboxOf 按状态过滤;pendingTo 旧在前(不插队)', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm2', createdAt: '2026-11-27T00:02:00.000Z' })
    store.insertMessage({ ...base, id: 'm1', createdAt: '2026-11-27T00:01:00.000Z' })
    store.advanceMessage('m2', 'pending', 'delivered', '2026-11-27T00:03:00.000Z')
    expect(store.inboxOf('s-b', ['pending']).map(m => m.id)).toEqual(['m1'])
    expect(store.pendingTo('s-b').map(m => m.id)).toEqual(['m1'])
    // 收件箱总览新在前(给人看)
    expect(store.inboxOf('s-b').map(m => m.id)).toEqual(['m2', 'm1'])
    store.close()
  })

  it('收件箱按 to 隔离:别人的消息读不到', () => {
    const root = tempRoot()
    const store = new PresenceStore('alice', { tenantRoot: root })
    store.insertMessage({ ...base, id: 'm1', toSessionId: 's-b' })
    store.insertMessage({ ...base, id: 'm2', toSessionId: 's-c' })
    expect(store.inboxOf('s-b').map(m => m.id)).toEqual(['m1'])
    expect(store.inboxOf('s-c').map(m => m.id)).toEqual(['m2'])
    store.close()
  })
})

describe('PresenceRealmRouter(租户池)', () => {
  it('dirOf 返回 undefined 时 fail-closed:不建库、不猜目录', () => {
    const root = tempRoot()
    const router = new PresenceRealmRouter({ dirOf: () => undefined })
    expect(router.get('ghost')).toBeUndefined()
    expect(router.size).toBe(0)
    // 没有隐式建目录
    expect(() => statSync(join(root, 'ghost'))).toThrow()
    router.dispose()
  })

  it('同账号复用同一实例;不同账号是不同库(物理隔离)', () => {
    const root = tempRoot()
    const router = new PresenceRealmRouter({ dirOf: account => join(root, account) })
    const alice = router.get('alice')
    const aliceAgain = router.get('alice')
    expect(alice).toBe(aliceAgain)
    const bob = router.get('bob')
    expect(bob).not.toBe(alice)
    expect(alice?.path).toContain('alice')
    expect(bob?.path).toContain('bob')
    // 一个账号的声明在另一个账号的库里不存在
    alice?.declareClaim({ id: 'c1', sessionId: 's1', topic: 'alice 的活', paths: [], createdAt: '2026-11-27T00:00:00.000Z' })
    expect(bob?.activeClaims(60 * 60 * 1000)).toEqual([])
    router.dispose()
  })

  it('池满逐出最久未用(容量 2)', () => {
    const root = tempRoot()
    const router = new PresenceRealmRouter({ dirOf: account => join(root, account), maxInstances: 2 })
    router.get('a')
    router.get('b')
    router.get('a') // a 变最近
    router.get('c') // 逐出 b
    expect(router.size).toBe(2)
    // b 被关:再取会新建实例(路径相同,故用 size 与 dispose 后的行为间接验证)
    const b = router.get('b')
    expect(b).toBeDefined()
    router.dispose()
    expect(router.size).toBe(0)
    expect(router.get('a')).toBeUndefined() // dispose 后 deny
  })

  it('idleMs 到期回收', () => {
    const root = tempRoot()
    const c = clock()
    const router = new PresenceRealmRouter({ dirOf: account => join(root, account), idleMs: 1000, now: c.now })
    router.get('a')
    c.tick(1001)
    router.get('b') // 触发 sweep,回收 a
    expect(router.size).toBe(1)
    router.dispose()
  })
})
