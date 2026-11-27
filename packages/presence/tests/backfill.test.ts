/**
 * 冷会话回填的测试。
 *
 * ## 为什么要专门测这块
 * 回填把「磁盘上扫出来的会话」变成「花名册里的一行」。它有三个必须钉住的边界:
 * 1. **归属证据**:只有 cwd 落在本部署租户根下(或账本认得)的会话才能进缓存——
 *    否则一台机器上跑两个部署时,会把别人的会话列进你的花名册;
 * 2. **时间窗**:太老的会话不该出现在"现在在做什么"里(那是历史,不是进行中);
 * 3. **活 Agent 优先**:缓存里的 header 不能覆盖活 Agent 的当前真相。
 */
import { describe, expect, it } from 'vitest'
import { createSessionProbe } from '../src/session-probe.ts'
import type { Context } from '@deepseek-ai/cordis'

const T0 = 1_760_000_000_000
const TENANT_ROOT = '/srv/tenants'

/** 冷会话记录(测试用形状)。 */
type SessionRecord = {
  readonly id: string
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: string
  readonly agentPreset?: string
  readonly createdAt?: number
}

/** 造一个假 ctx:只提供回填需要的服务面。 */
function fakeCtx(options: {
  readonly sessions?: readonly SessionRecord[]
  readonly agents?: readonly { readonly id: string; readonly header?: Record<string, unknown>; readonly status?: string }[]
  readonly ledgerOwned?: Readonly<Record<string, string>>
  readonly listThrows?: boolean
}): Context {
  const sessionQuery = {
    async listSessions() {
      if (options.listThrows === true) throw new Error('库被锁')
      return (options.sessions ?? []).map(record => ({
        header: {
          id: record.id,
          ...record.cwd === undefined ? {} : { cwd: record.cwd },
          ...record.parentSession === undefined ? {} : { parentSession: record.parentSession },
          ...record.origin === undefined ? {} : { origin: record.origin },
          ...record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset },
          ...record.createdAt === undefined ? {} : { createdAt: record.createdAt },
        },
      }))
    },
  }
  const agents = {
    get: (id: string) => {
      const found = (options.agents ?? []).find(agent => agent.id === id)
      return found === undefined ? undefined : { id: found.id, status: found.status ?? 'idle', session: { header: found.header ?? {} }, followup() {} }
    },
    list: () => (options.agents ?? []).map(agent => ({ id: agent.id, status: agent.status ?? 'idle', session: { header: agent.header ?? {} }, followup() {} })),
  }
  const ledger = options.ledgerOwned === undefined
    ? undefined
    : {
      sessionOwner: (sessionId: string) => {
        const account = options.ledgerOwned?.[sessionId]
        return account === undefined ? undefined : 1
      },
      getUserById: () => {
        // 单一账号世界:账本只回答"认不认得",账号名由 cwd 决定。
        return { account: 'alice' }
      },
    }
  return {
    get(id: string) {
      if (id === 'sessionQuery') return sessionQuery
      if (id === 'agents') return agents
      if (id === 'eternaAccessStore') return ledger
      return undefined
    },
    logger: undefined,
  } as unknown as Context
}

describe('冷会话回填', () => {
  it('租户根下的冷会话被回填,并能出现在 knownSessions', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [
        { id: 'cold-1', cwd: `${TENANT_ROOT}/alice/proj-a`, createdAt: T0 - 60_000 },
        { id: 'cold-2', cwd: `${TENANT_ROOT}/bob/proj-b`, createdAt: T0 - 60_000 },
      ],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    const added = await probe.backfill()
    expect(added).toBe(2)
    expect(probe.knownSessions('alice')).toContain('cold-1')
    // 别人账号的会话不进 alice 的花名册
    expect(probe.knownSessions('alice')).not.toContain('cold-2')
    expect(probe.knownSessions('bob')).toContain('cold-2')
  })

  it('cwd 不在租户根下的会话被排除(防同机多部署串租户)', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [
        { id: 'foreign', cwd: '/somewhere/else/proj', createdAt: T0 - 60_000 },
      ],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    const added = await probe.backfill()
    expect(added).toBe(0)
    expect(probe.knownSessions('alice')).not.toContain('foreign')
  })

  it('账本认得的会话即使 cwd 不在租户根下也收,且能出现在花名册', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [{ id: 'worktree', cwd: '/tmp/worktree', createdAt: T0 - 60_000 }],
      ledgerOwned: { worktree: 'alice' },
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    const added = await probe.backfill()
    expect(added).toBe(1)
    // 关键:入缓存时的归属证据必须与花名册的选取口径同源。
    // 曾经的缺陷是「按账本收进来、再按 cwd 段筛出去」——会话进了缓存却永远看不见。
    expect(probe.knownSessions('alice')).toContain('worktree')
  })

  it('超过时间窗的老会话不回填(历史不该混进"现在在做什么")', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [{ id: 'ancient', cwd: `${TENANT_ROOT}/alice/proj`, createdAt: T0 - 30 * 86_400_000 }],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    expect(await probe.backfill()).toBe(0)
    // 放开时间窗后才收
    expect(await probe.backfill({ maxAgeMs: 0 })).toBe(1)
  })

  it('列举失败不抛(保留已有缓存,下一轮再试)', async () => {
    const probe = createSessionProbe(fakeCtx({ sessions: [], listThrows: true }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    await expect(probe.backfill()).resolves.toBe(0)
  })

  it('重复回填不重复计数(幂等)', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [{ id: 'cold-1', cwd: `${TENANT_ROOT}/alice/proj`, createdAt: T0 - 60_000 }],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    expect(await probe.backfill()).toBe(1)
    expect(await probe.backfill()).toBe(0)
    expect(probe.knownSessions('alice')).toEqual(['cold-1'])
  })

  it('活 Agent 的 header 优先于缓存(缓存不能覆盖当前真相)', async () => {
    const probe = createSessionProbe(fakeCtx({
      // 缓存里 preset 是旧的 'legacy',活 Agent 已改成 'standard':前者必须被覆盖。
      sessions: [{ id: 'live-1', cwd: `${TENANT_ROOT}/alice/proj`, agentPreset: 'legacy', createdAt: T0 - 60_000 }],
      agents: [{ id: 'live-1', header: { cwd: `${TENANT_ROOT}/alice/proj`, agentPreset: 'standard' } }],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    await probe.backfill()
    // 冲突字段以活 Agent 为准(逐字段合并的先后顺序必须钉住)
    expect(probe.headerOf('live-1')?.agentPreset).toBe('standard')
    // 活 header 缺的字段由缓存补上
    expect(probe.headerOf('live-1')?.createdAt).toBe(T0 - 60_000)
    // 事实里也是活 Agent 的(activity=idle 而不是 offline)
    expect(probe.factsOf('live-1').live).toBe(true)
    expect(probe.factsOf('cold-1').live).toBe(false)
  })

  it('冷会话被回填后能给出离线事实(cold-1 出现在 factsOf 里)', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [{ id: 'cold-1', cwd: `${TENANT_ROOT}/alice/proj`, createdAt: T0 - 60_000 }],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    await probe.backfill()
    const facts = probe.factsOf('cold-1')
    expect(facts.role).toBe('main')
    expect(facts.activity).toBe('offline')
    expect(facts.cwd).toBe(`${TENANT_ROOT}/alice/proj`)
  })

  it('活 Agent 存在但 header 读不出时退回缓存(活着但缺 header 也要留在花名册)', async () => {
    const probe = createSessionProbe(fakeCtx({
      sessions: [{ id: 'live-1', cwd: `${TENANT_ROOT}/alice/proj`, agentPreset: 'standard', createdAt: T0 - 60_000 }],
      // Agent 在场但 header 为空对象:活 Agent 分支读不出字段,应退回缓存摘要。
      agents: [{ id: 'live-1', header: {} }],
    }), { tenantRoot: TENANT_ROOT, now: () => T0 })
    await probe.backfill()
    expect(probe.headerOf('live-1')?.cwd).toBe(`${TENANT_ROOT}/alice/proj`)
    expect(probe.headerOf('live-1')?.agentPreset).toBe('standard')
  })

  it('会话从列举里消失后,保活窗口外被淘汰(已删的会话不会永远留在花名册)', async () => {
    // 可变列表:第一轮有 cold-1,之后它被删了。
    let sessions: readonly SessionRecord[] = [{ id: 'cold-1', cwd: `${TENANT_ROOT}/alice/proj`, createdAt: T0 - 60_000 }]
    let clock = T0
    const probe = createSessionProbe({
      get(id: string) {
        if (id !== 'sessionQuery') return undefined
        return { async listSessions() { return sessions.map(record => ({ header: { id: record.id, cwd: record.cwd } })) } }
      },
      logger: undefined,
    } as unknown as Context, { tenantRoot: TENANT_ROOT, now: () => clock })
    expect(await probe.backfill()).toBe(1)
    expect(probe.knownSessions('alice')).toContain('cold-1')

    sessions = []
    // 保活窗口(48h)内:仍在缓存里(容忍临时列举缺失,不闪断花名册)
    clock = T0 + 60 * 60_000
    expect(await probe.backfill()).toBe(0)
    expect(probe.knownSessions('alice')).toContain('cold-1')

    // 超过保活窗口:淘汰
    clock = T0 + 49 * 3_600_000
    expect(await probe.backfill()).toBe(0)
    expect(probe.knownSessions('alice')).not.toContain('cold-1')
  })
})
