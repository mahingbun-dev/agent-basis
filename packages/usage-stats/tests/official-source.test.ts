/**
 * WP2.7 官方数据源对账:同一事件样本分别经旧盘面直读(aggregate)与官方
 * sessionQuery 事件面(aggregateFromOfficial)折叠,数字逐项一致;归属账本
 * 注入口径不变;显式 ETERNA_SESSION_SOURCE=legacy 时回退旧数据源。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { aggregate, aggregateFromOfficial, type OwnershipLedger } from '../src/aggregate.ts'
import { EternaUsageStatsGateway } from '../src/index.ts'
import { resolveSessionSource, type OfficialSessionQueryLike } from '../src/session-source.ts'

interface SampleSession {
  readonly id: string
  readonly area: string
  readonly events: ReadonlyArray<Record<string, unknown>>
}

const SAMPLE: readonly SampleSession[] = [
  {
    id: 'session-a1',
    area: '--work-alice--',
    events: [
      { type: 'turn/end', seq: 1, time: Date.UTC(2026, 10, 9, 10), data: { turn: 1 } },
      {
        type: 'assistant/message', seq: 2, time: Date.UTC(2026, 10, 9, 10, 5),
        data: { message: { source: { model: 'mimo-v2.6-pro' } }, usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800 } },
      },
      { type: 'turn/end', seq: 3, time: Date.UTC(2026, 10, 10, 9), data: { turn: 2 } },
      {
        type: 'assistant/message', seq: 4, time: Date.UTC(2026, 10, 10, 9, 5),
        data: { model: 'deepseek-flash', usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0 } },
      },
    ],
  },
  {
    id: 'session-b1',
    area: '--work-bob--',
    events: [
      { type: 'turn/end', seq: 1, time: Date.UTC(2026, 10, 10, 12), data: { turn: 1 } },
      {
        type: 'assistant/message', seq: 2, time: Date.UTC(2026, 10, 10, 12, 1),
        data: { model: 'glm-5.3-flash', usage: { inputTokens: 700, outputTokens: 90, cacheReadTokens: 0 } },
      },
    ],
  },
  {
    id: 'session-orphan',
    area: '--work-orphan--',
    events: [
      { type: 'turn/end', seq: 1, time: Date.UTC(2026, 10, 10, 13), data: { turn: 1 } },
      {
        type: 'assistant/message', seq: 2, time: Date.UTC(2026, 10, 10, 13, 1),
        data: { model: 'mimo-v2.6-pro', usage: { inputTokens: 999, outputTokens: 99, cacheReadTokens: 0 } },
      },
    ],
  },
]

const LEDGER: OwnershipLedger & { accountOf(userId: number): string | undefined } = {
  sessionOwner: id => ({ 'session-a1': 1, 'session-b1': 2 })[id],
  sessionsOfOwner: owner => Object.entries({ 'session-a1': 1, 'session-b1': 2 })
    .filter(([, value]) => value === owner)
    .map(([key]) => key),
  accountOf: id => ({ 1: 'alice', 2: 'bob' })[id],
}

function queryOf(sample: readonly SampleSession[]): OfficialSessionQueryLike {
  return {
    listSessions: async () => sample.map(session => ({
      header: { id: session.id, createdAt: (session.events[0]?.time as number | undefined) ?? 0, cwd: `/work/${session.area}` },
      live: false,
      persisted: true,
    })),
    readSession: async (id) => {
      const session = sample.find(candidate => candidate.id === id)
      if (session === undefined) throw new Error(`missing ${id}`)
      return {
        session: { id: session.id, createdAt: (session.events[0]?.time as number | undefined) ?? 0 },
        events: session.events,
      }
    },
  }
}

function writeLegacy(root: string, sample: readonly SampleSession[]): void {
  for (const session of sample) {
    const dir = join(root, session.area, session.id)
    mkdirSync(dir, { recursive: true })
    const header = JSON.stringify({ type: 'session', version: 4, id: session.id, createdAt: session.events[0]?.time ?? 0 })
    const lines = [header, ...session.events.map(event => JSON.stringify(event))].join('\n') + '\n'
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines, 'utf8')))
  }
}

describe('WP2.7 usage-stats 官方数据源对账', () => {
  let dir = ''
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
    dir = ''
    delete process.env.ETERNA_SESSION_SOURCE
    delete process.env.ETERNA_SESSION_SOURCE_USAGE_STATS
  })

  it('同一样本:官方 sessionQuery 折叠与旧盘面直读逐字段一致(总/按天/按模型/byAccount)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-usage-official-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    const legacy = aggregate(root, LEDGER)
    const official = await aggregateFromOfficial(queryOf(SAMPLE), LEDGER)
    expect({ ...official, generatedAt: 0 }).toEqual({ ...legacy, generatedAt: 0 })
    expect(official.total.sessions).toBe(3)
    expect(official.sessionsTotal).toBe(3)
    expect(official.byAccount.alice?.inputTokens).toBe(1700)
    expect(official.byAccount.bob?.inputTokens).toBe(700)
    expect(Object.keys(official.byAccount).sort()).toEqual(['alice', 'bob'])
  })

  it('官方读失败的会话按旧容错口径跳过;listSessions 失败返回空聚合', async () => {
    const query: OfficialSessionQueryLike = {
      listSessions: async () => [
        { header: { id: 'session-ok', createdAt: 1 } },
        { header: { id: 'session-broken', createdAt: 2 } },
      ],
      readSession: async (id) => {
        if (id === 'session-broken') throw new Error('corrupt log')
        return {
          events: [
            { type: 'turn/end', time: 10 },
            { type: 'assistant/message', time: 20, data: { model: 'm', usage: { inputTokens: 5, outputTokens: 2 } } },
          ],
        }
      },
    }
    const result = await aggregateFromOfficial(query, LEDGER)
    expect(result.sessionsTotal).toBe(2)
    expect(result.sessionsScanned).toBe(1)
    expect(result.total.inputTokens).toBe(5)
    const broken = await aggregateFromOfficial({
      listSessions: async () => { throw new Error('backend unavailable') },
      readSession: async () => ({ events: [] }),
    }, LEDGER)
    expect(broken.total.inputTokens).toBe(0)
    expect(broken.sessionsTotal).toBe(0)
  })

  it('数据源选择:auto 在有 sessionQuery 时走官方;服务缺席或显式 legacy 回退盘面', () => {
    const query = queryOf(SAMPLE)
    const ctx = { get: (name: string) => (name === 'sessionQuery' ? query : undefined) }
    expect(resolveSessionSource(ctx).mode).toBe('official')
    expect(resolveSessionSource({}).mode).toBe('legacy')
    process.env.ETERNA_SESSION_SOURCE = 'legacy'
    expect(resolveSessionSource(ctx).mode).toBe('legacy')
    process.env.ETERNA_SESSION_SOURCE = 'auto'
    expect(resolveSessionSource(ctx).mode).toBe('official')
    // 包级开关优先于全局开关(WP2.7 按包独立回退)
    process.env.ETERNA_SESSION_SOURCE = 'official'
    process.env.ETERNA_SESSION_SOURCE_USAGE_STATS = 'legacy'
    expect(resolveSessionSource(ctx).mode).toBe('legacy')
    delete process.env.ETERNA_SESSION_SOURCE_USAGE_STATS
    expect(resolveSessionSource(ctx).mode).toBe('official')
  })

  it('WP3.2 双账号日志隔离:官方数据源下 stats() 按 invocation principal 裁剪(普通用户仅本人/admin 全局)', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eterna-usage-official-gw-'))
    const root = join(configDir, 'sessions')
    writeLegacy(root, SAMPLE)
    const query = queryOf(SAMPLE)
    const ctx = new Context()
    ctx.provide('sessionQuery', query)
    const gateway = new EternaUsageStatsGateway(ctx, {
      sessionsRoot: root,
      ledger: LEDGER,
      userRole: (userId: number) => ({ 1: 'user', 2: 'user', 3: 'admin' } as const)[userId as 1 | 2 | 3],
    })
    const asPrincipal = (userId: number) => {
      // 真实网关在调用点注入 invocation;此处以调用点上下文模拟,数据源仍走官方 query。
      ;(gateway as unknown as { ctx: unknown }).ctx = {
        invocation: { peer: { principal: { kind: 'eterna-user', userId } } },
        get: (name: string) => (name === 'sessionQuery' ? query : undefined),
      }
    }
    try {
      asPrincipal(1)
      const alice = await gateway.stats() as {
        scope: string
        account: string
        aggregates: {
          total: { inputTokens: number; sessions: number }
          byAccount: Record<string, unknown>
        }
      }
      expect(alice.scope).toBe('self')
      expect(alice.account).toBe('alice')
      expect(alice.aggregates.total.inputTokens).toBe(1700)
      expect(alice.aggregates.total.sessions).toBe(1)
      expect(Object.keys(alice.aggregates.byAccount)).toEqual(['alice'])

      asPrincipal(2)
      const bob = await gateway.stats() as typeof alice
      expect(bob.account).toBe('bob')
      expect(bob.aggregates.total.inputTokens).toBe(700)
      expect(Object.keys(bob.aggregates.byAccount)).toEqual(['bob'])

      asPrincipal(3)
      const admin = await gateway.stats() as typeof alice
      expect(admin.scope).toBe('global')
      // 全局与旧口径一致:含未归属会话(orphan 999);按账号视图只列已归属账号。
      expect(admin.aggregates.total.inputTokens).toBe(3399)
      expect(admin.aggregates.total.sessions).toBe(3)
      expect(Object.keys(admin.aggregates.byAccount).sort()).toEqual(['alice', 'bob'])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
