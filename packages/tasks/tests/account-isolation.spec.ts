/**
 * 60 号 WP1 账号隔离内核门禁:AccountContext 解析与 MasterRegistry。
 *
 * 每条用例对应 60 号 §3.2 的一条不变量,并同时断言**旧形态会失败**的方向:
 * - #1 一切请求先由 principal 得到 AccountContext,禁止直接传 realm;
 * - #2 realm 是稳定账号键,解析失败 fail-closed,不用默认账号/固定 Mr.Ma 兜底;
 * - #3 每账号至多一个 master,只能内部 ensure,公网创建路径一律拒;
 * - #12 宿主级 ID 全局唯一且可反查 realm。
 */
import { describe, expect, it } from 'vitest'
import {
  MasterRegistry, MemoryMasterLedger, accountFailureMessage, guardSessionCreate, resolveAccount,
  type AccountContext, type AccountDirectory,
} from '../src/index.ts'

/** 三账号的目录桩:alice 正常、bob 无归属行、carol 工作区缺失。 */
const directory = (overrides: Partial<AccountDirectory> = {}): AccountDirectory => ({
  lookup: (principal) => {
    if (principal === 'alice') return { realm: 'alice', ownerId: 7, workspaceRoot: '/data/workspaces/alice' }
    if (principal === 'carol') return { realm: 'carol', ownerId: 9, workspaceRoot: '/data/workspaces/carol' }
    if (principal === 'bob') return null
    return undefined
  },
  workspaceExists: path => path !== '/data/workspaces/carol',
  ...overrides,
})

describe('resolveAccount:principal → AccountContext 唯一收敛(60 号 §3.2-#1)', () => {
  it('已认证且有归属行:给出 realm/ownerId/workspaceRoot 三元组', () => {
    const result = resolveAccount('alice', directory())
    expect(result).toEqual({ ok: true, account: { realm: 'alice', ownerId: 7, workspaceRoot: '/data/workspaces/alice' } })
  })

  it('匿名(空 principal)一律拒绝:不得用默认账号兜底', () => {
    for (const principal of [undefined, '']) {
      const result = resolveAccount(principal, directory())
      expect(result).toEqual({ ok: false, failure: { code: 'anonymous' } })
    }
  })

  it('有主体但无归属行:unknownAccount,不静默落到某个默认 realm', () => {
    const result = resolveAccount('bob', directory())
    expect(result).toEqual({ ok: false, failure: { code: 'unknownAccount', principal: 'bob' } })
  })

  it('归属行存在但工作区目录缺失:missingWorkspace,拒绝开库(不隐式建目录)', () => {
    const result = resolveAccount('carol', directory())
    expect(result).toEqual({ ok: false, failure: { code: 'missingWorkspace', realm: 'carol', expected: '/data/workspaces/carol' } })
  })

  it('归属行的工作区为空串同样拒绝(不把 cwd 当工作区)', () => {
    const result = resolveAccount('dave', directory({
      lookup: () => ({ realm: 'dave', ownerId: 11, workspaceRoot: '' }),
    }))
    expect(result).toEqual({ ok: false, failure: { code: 'missingWorkspace', realm: 'dave', expected: '' } })
  })

  it('失败文案可行动且不泄露其他账号信息', () => {
    const messages = [
      accountFailureMessage({ code: 'anonymous' }),
      accountFailureMessage({ code: 'unknownAccount', principal: 'bob' }),
      accountFailureMessage({ code: 'missingWorkspace', realm: 'carol', expected: '/data/workspaces/carol' }),
      accountFailureMessage({ code: 'workspaceMismatch', realm: 'x', expected: '/a', actual: '/b' }),
    ]
    for (const message of messages) {
      expect(message).toMatch(/[\u4e00-\u9fff]/)
      // 不泄露绝对路径与其他账号的 workspace(只提 realm 名)。
      expect(message).not.toContain('/data/workspaces')
    }
  })
})

const account = (realm: string, ownerId = 7): AccountContext => ({ realm, ownerId, workspaceRoot: `/data/workspaces/${realm}` })

describe('MasterRegistry:每账号唯一主会话(60 号 §3.2-#3 / §5.3)', () => {
  const registry = (): { registry: MasterRegistry; ledger: MemoryMasterLedger } => {
    const ledger = new MemoryMasterLedger()
    return { registry: new MasterRegistry({ ledger, now: () => '2026-12-01T00:00:00.000Z' }), ledger }
  }

  it('首次 ensure 建立归属行:session id 为 orchestrator-<realm>,created=true', () => {
    const { registry: masters } = registry()
    const result = masters.ensure(account('alice'))
    expect(result).toMatchObject({ ok: true, created: true,
      record: { realm: 'alice', sessionId: 'orchestrator-alice', ownerId: 7 } })
  })

  it('幂等:同账号反复 ensure 返回同一记录,created 只在首次为 true(多标签页/并发首进)', () => {
    const { registry: masters, ledger } = registry()
    const first = masters.ensure(account('alice'))
    const second = masters.ensure(account('alice'))
    const third = masters.ensure(account('alice'))
    expect(second).toMatchObject({ ok: true, created: false })
    expect(third).toMatchObject({ ok: true, created: false })
    expect((second as { record: unknown }).record).toEqual((first as { record: unknown }).record)
    expect(ledger.list()).toHaveLength(1)
  })

  it('两账号各自得到自己的 master,互不覆盖', () => {
    const { registry: masters, ledger } = registry()
    expect(masters.ensure(account('alice', 7))).toMatchObject({ ok: true, created: true })
    expect(masters.ensure(account('bob', 8))).toMatchObject({ ok: true, created: true })
    expect(ledger.list().map(row => row.sessionId).sort()).toEqual(['orchestrator-alice', 'orchestrator-bob'])
    expect(masters.ownerOf('orchestrator-alice')?.realm).toBe('alice')
    expect(masters.ownerOf('orchestrator-bob')?.realm).toBe('bob')
  })

  it('会话 id 反查:非 master 会话查不到归属(分面谓词依赖它)', () => {
    const { registry: masters } = registry()
    masters.ensure(account('alice'))
    expect(masters.ownerOf('orchestrator-alice')?.realm).toBe('alice')
    expect(masters.ownerOf('plain-chat-session')).toBeUndefined()
    expect(masters.ownerOf('worker-t1')).toBeUndefined()
  })

  it('owner 变更(账号重建)保留 session id,createdAt 不动而 updatedAt 前进', () => {
    const ledger = new MemoryMasterLedger()
    let clock = '2026-12-01T00:00:00.000Z'
    const masters = new MasterRegistry({ ledger, now: () => clock })
    const first = masters.ensure(account('alice', 7)) as { record: { createdAt: string; sessionId: string } }
    clock = '2026-12-02T00:00:00.000Z'
    const rebuilt = masters.ensure(account('alice', 99))
    expect(rebuilt).toMatchObject({ ok: true, created: false })
    const record = (rebuilt as { record: { ownerId: number; sessionId: string; createdAt: string; updatedAt: string } }).record
    expect(record.ownerId).toBe(99)
    expect(record.sessionId).toBe(first.record.sessionId)
    expect(record.createdAt).toBe(first.record.createdAt)
    expect(record.updatedAt).toBe('2026-12-02T00:00:00.000Z')
  })

  it('台账里该账号的 session 被外部改成别的 id:拒(foreignMaster),不静默覆写', () => {
    const { registry: masters, ledger } = registry()
    ledger.save({ realm: 'alice', sessionId: 'someone-elses-session', ownerId: 7, createdAt: 'x', updatedAt: 'x' })
    const result = masters.ensure(account('alice'))
    expect(result).toMatchObject({ ok: false, reason: 'foreignMaster', existing: { sessionId: 'someone-elses-session' } })
  })

  it('forget 后可重建同 id(历史 Ticket 不改主);重复 forget 返回 false', () => {
    const { registry: masters } = registry()
    masters.ensure(account('alice'))
    expect(masters.forget('alice')).toBe(true)
    expect(masters.forget('alice')).toBe(false)
    expect(masters.get('alice')).toBeUndefined()
    expect(masters.ensure(account('alice'))).toMatchObject({ ok: true, created: true,
      record: { sessionId: 'orchestrator-alice' } })
  })

  it('all() 按 realm 稳定序给出全部归属行(启动恢复面)', () => {
    const { registry: masters } = registry()
    masters.ensure(account('zed'))
    masters.ensure(account('alice'))
    expect(masters.all().map(row => row.realm)).toEqual(['alice', 'zed'])
  })

  it('绕过 resolveAccount 的非法输入直接抛错(空 realm / 非正 ownerId)', () => {
    const { registry: masters } = registry()
    expect(() => masters.ensure({ realm: '', ownerId: 1, workspaceRoot: '/x' })).toThrow('非空 realm')
    expect(() => masters.ensure({ realm: 'alice', ownerId: 0, workspaceRoot: '/x' })).toThrow('正数 ownerId')
    expect(() => masters.ensure({ realm: 'alice', ownerId: 1.5, workspaceRoot: '/x' })).toThrow('正数 ownerId')
  })

  it('同 session id 不得指向两个 realm(内存实现同样维持唯一性)', () => {
    const ledger = new MemoryMasterLedger()
    ledger.save({ realm: 'alice', sessionId: 'orchestrator-shared', ownerId: 1, createdAt: 'x', updatedAt: 'x' })
    ledger.save({ realm: 'bob', sessionId: 'orchestrator-shared', ownerId: 2, createdAt: 'x', updatedAt: 'x' })
    expect(ledger.bySession('orchestrator-shared')?.realm).toBe('bob')
    expect(ledger.byRealm('alice')).toBeUndefined()
  })
})

describe('guardSessionCreate:公网创建不得伪造 master(60 号 §3.2-#3)', () => {
  const setup = (): MasterRegistry => {
    const masters = new MasterRegistry({ ledger: new MemoryMasterLedger() })
    masters.ensure(account('alice'))
    return masters
  }

  it('系统 preset 一律拒绝(该 preset 不对外提供)', () => {
    expect(guardSessionCreate({ agentPreset: 'eterna-tasks-orchestrator' }, setup()))
      .toEqual({ allowed: false, reason: 'systemPreset' })
  })

  it('已存在的 master session id 拒绝(不能把已有主会话当普通会话再建)', () => {
    expect(guardSessionCreate({ sessionId: 'orchestrator-alice' }, setup()))
      .toEqual({ allowed: false, reason: 'masterSessionId' })
  })

  it('未在台账但形如 orchestrator-<任意> 的 id 同样拒绝(防止先占位后接管)', () => {
    expect(guardSessionCreate({ sessionId: 'orchestrator-nobody' }, setup()))
      .toEqual({ allowed: false, reason: 'masterSessionId' })
  })

  it('普通会话与 worker 会话照常放行', () => {
    const masters = setup()
    expect(guardSessionCreate({ sessionId: 'plain-chat' }, masters)).toEqual({ allowed: true })
    expect(guardSessionCreate({ sessionId: 'worker-t1' }, masters)).toEqual({ allowed: true })
    expect(guardSessionCreate({}, masters)).toEqual({ allowed: true })
    expect(guardSessionCreate({ agentPreset: 'standard' }, masters)).toEqual({ allowed: true })
  })
})
