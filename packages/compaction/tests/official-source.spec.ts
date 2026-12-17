/**
 * WP2.7 compaction admin 官方数据源对账:同一压缩事件样本分别走旧盘面直读
 * 与官方 sessionQuery,统计/checkpoint 逐字段一致;gateway.state()/recentCheckpoints()
 * 在 sessionQuery 在场时走官方数据源;legacy 开关回退旧扫描。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EternaCompactionGateway, resetStatsCache, scanCompactionStats, scanCompactionStatsFromOfficial,
  scanRecentCheckpoints, scanRecentCheckpointsFromOfficial,
} from '../src/admin-plugin.ts'
import { resolveSessionSource } from '../src/session-source.ts'
import type { OfficialSessionQueryLike } from '../src/session-source.ts'
import { STALE_PRUNE_MARKER } from '../src/stale/config.ts'

interface SampleSession {
  readonly id: string
  readonly events: ReadonlyArray<Record<string, unknown>>
}

const SAMPLE: readonly SampleSession[] = [
  {
    id: 'session-one',
    events: [
      { type: 'compaction/summary', seq: 1, time: 1_000, data: { compactionId: 'c', turn: 1, shadowedTokenCount: 3_000, provider: 'deepseek', model: 'deepseek-flash', summary: [{ type: 'text', text: '摘要一' }] } },
      { type: 'compaction/prune', seq: 2, time: 2_000, data: { shadowedSeqs: [7], shadowedTokenCount: 500 } },
      {
        type: 'tool/result', seq: 3, time: 2_001,
        data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: STALE_PRUNE_MARKER }], toolCallId: 'c1' } },
        surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
      },
      { type: 'compaction/end', seq: 4, time: 3_000, data: { compactionId: 'c', turn: 1, error: 'invalid-summary: missing section' } },
    ],
  },
  {
    id: 'session-two',
    events: [
      { type: 'compaction/summary', seq: 1, time: 4_000, data: { compactionId: 'c2', turn: 1, shadowedTokenCount: 900, provider: 'deepseek', model: 'deepseek-flash', summary: [{ type: 'text', text: '摘要二' }] } },
    ],
  },
]

function writeLegacy(root: string, sample: readonly SampleSession[]): void {
  for (const session of sample) {
    const dir = join(root, session.id)
    mkdirSync(dir, { recursive: true })
    const body = `${session.events.map(event => JSON.stringify(event)).join('\n')}\n`
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(body, 'utf8')))
  }
}

function officialQuery(sample: readonly SampleSession[]): OfficialSessionQueryLike {
  return {
    listSessions: async () => sample.map(session => ({ header: { id: session.id, createdAt: 1, cwd: '/x' }, persisted: true })),
    readSession: async (id) => {
      const session = sample.find(candidate => candidate.id === id)
      if (session === undefined) throw new Error(`missing ${id}`)
      return { session: { id: session.id, createdAt: 1, cwd: '/x' }, events: session.events }
    },
  }
}

describe('WP2.7 compaction admin 官方数据源对账', () => {
  let homeDir = ''
  let sessionsRoot = ''
  beforeEach(() => {
    homeDir = join(tmpdir(), `eterna-compaction-official-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    mkdirSync(join(homeDir, 'sessions'), { recursive: true })
    process.env.DSH_HOME = homeDir
    sessionsRoot = join(homeDir, 'sessions')
    resetStatsCache()
  })
  afterEach(() => {
    delete process.env.DSH_HOME
    delete process.env.ETERNA_SESSION_SOURCE
    delete process.env.ETERNA_SESSION_SOURCE_COMPACTION
    resetStatsCache()
    rmSync(homeDir, { recursive: true, force: true })
  })

  it('同一样本:官方统计/checkpoint 与旧盘面直读逐字段一致', async () => {
    writeLegacy(sessionsRoot, SAMPLE)
    const legacyStats = scanCompactionStats(sessionsRoot)
    const officialStats = await scanCompactionStatsFromOfficial(officialQuery(SAMPLE))
    expect(officialStats).toEqual(legacyStats)
    expect(officialStats.summaryCount).toBe(2)
    expect(officialStats.pruneCount).toBe(1)
    expect(officialStats.shadowedTokenCount).toBe(4_400)
    expect(officialStats.invalidSummaryCount).toBe(1)
    expect(officialStats.stalePruneCount).toBe(1)
    expect(officialStats.staleSavedTokens).toBe(500)
    expect(officialStats.lastCompactedAt).toBe(new Date(4_000).toISOString())

    const legacyCheckpoints = scanRecentCheckpoints(sessionsRoot, 8)
    const officialCheckpoints = await scanRecentCheckpointsFromOfficial(officialQuery(SAMPLE), 8)
    expect(officialCheckpoints).toEqual(legacyCheckpoints)
    expect(officialCheckpoints.map(row => row.session)).toEqual(['session-two', 'session-one'])
  })

  it('官方读失败会话跳过;listSessions 失败返回零值/空列表', async () => {
    const partial: OfficialSessionQueryLike = {
      listSessions: async () => [
        { header: { id: 'session-broken', createdAt: 1 } },
        { header: { id: 'session-ok', createdAt: 1 } },
      ],
      readSession: async (id) => {
        if (id === 'session-broken') throw new Error('corrupt log')
        return { events: [{ type: 'compaction/summary', time: 10, data: { shadowedTokenCount: 7 } }] }
      },
    }
    const stats = await scanCompactionStatsFromOfficial(partial)
    expect(stats.summaryCount).toBe(1)
    expect(stats.shadowedTokenCount).toBe(7)
    resetStatsCache()
    const unavailable: OfficialSessionQueryLike = {
      listSessions: async () => { throw new Error('backend unavailable') },
      readSession: async () => ({ events: [] }),
    }
    const empty = await scanCompactionStatsFromOfficial(unavailable)
    expect(empty.summaryCount).toBe(0)
    expect(await scanRecentCheckpointsFromOfficial(unavailable)).toEqual([])
  })

  it('gateway.state/recentCheckpoints 走官方 sessionQuery;legacy 开关回退盘面直扫', async () => {
    writeLegacy(sessionsRoot, SAMPLE)
    const ctx = new Context()
    ctx.provide('sessionQuery', officialQuery(SAMPLE))
    const gateway = new EternaCompactionGateway(ctx, { sessionsRoot })
    const view = await gateway.state()
    expect(view.ok).toBe(true)
    if (!view.ok) return
    expect(view.stats.summaryCount).toBe(2)
    expect(view.stats.stalePruneCount).toBe(1)
    const checkpoints = await gateway.recentCheckpoints({ limit: 1 })
    expect(checkpoints.ok).toBe(true)
    if (!checkpoints.ok) return
    expect(checkpoints.checkpoints.map(row => row.session)).toEqual(['session-two'])

    process.env.ETERNA_SESSION_SOURCE = 'legacy'
    resetStatsCache()
    const legacyView = await gateway.state()
    expect(legacyView.ok).toBe(true)
    if (!legacyView.ok) return
    expect(legacyView.stats.summaryCount).toBe(2)
    // 包级开关优先于全局 official
    process.env.ETERNA_SESSION_SOURCE = 'official'
    process.env.ETERNA_SESSION_SOURCE_COMPACTION = 'legacy'
    expect(resolveSessionSource(ctx).mode).toBe('legacy')
  })
})
