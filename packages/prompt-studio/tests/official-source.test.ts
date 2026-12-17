/**
 * WP2.7 prompt-studio 官方数据源对账:同一会话样本分别走旧盘面直读与官方
 * sessionQuery 适配(listTraceSessionsFromOfficial/readSessionTraceFromOfficial),
 * 会话卡与轮次树逐字段一致;显式 ETERNA_SESSION_SOURCE=legacy 回退旧直读。
 */
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LoopPromptGateway } from '../src/index.ts'
import { listTraceSessions, listTraceSessionsFromOfficial, readSessionTrace, readSessionTraceFromOfficial } from '../src/trace.ts'
import { resolveSessionSource } from '../src/session-source.ts'
import type { OfficialSessionQueryLike } from '../src/session-source.ts'

interface SampleSession {
  readonly id: string
  readonly area: string
  readonly cwd: string
  readonly createdAt: number
  readonly events: ReadonlyArray<Record<string, unknown>>
}

const SAMPLE: readonly SampleSession[] = [
  {
    id: 'session-alpha', area: '--work-alice--', cwd: '/work/alice', createdAt: 1_000,
    events: [
      { type: 'session/title', seq: 1, time: 1_100, data: { title: '旧标题' } },
      { type: 'turn/start', seq: 2, time: 1_200, data: { turn: 1 } },
      { type: 'step/start', seq: 3, time: 1_250, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 4, time: 1_500, data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } } },
      { type: 'session/title', seq: 5, time: 1_600, data: { title: '精修标题' } },
      { type: 'turn/end', seq: 6, time: 2_000, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  },
  {
    id: 'session-beta', area: '--work-bob--', cwd: '/work/bob', createdAt: 2_000,
    events: [
      { type: 'turn/start', seq: 1, time: 2_100, data: { turn: 1 } },
      { type: 'step/start', seq: 2, time: 2_150, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 3, time: 2_300, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5 } } },
      { type: 'turn/end', seq: 4, time: 2_500, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  },
]

function writeLegacy(root: string, sample: readonly SampleSession[]): void {
  for (const session of sample) {
    const dir = join(root, session.area, session.id)
    mkdirSync(dir, { recursive: true })
    const header = JSON.stringify({ type: 'session', version: 4, id: session.id, createdAt: session.createdAt, cwd: session.cwd })
    const lines = [header, ...session.events.map(event => JSON.stringify(event))].join('\n') + '\n'
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(logPath, zstdCompressSync(Buffer.from(lines, 'utf8')))
    const at = new Date(session.createdAt)
    utimesSync(logPath, at, at)
  }
}

function officialQuery(sample: readonly SampleSession[]): OfficialSessionQueryLike {
  return {
    listSessions: async () => [...sample]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(session => ({
        header: {
          id: session.id, createdAt: session.createdAt, cwd: session.cwd, isSeeded: false,
        },
        live: false,
        persisted: true,
      })),
    readSession: async (id) => {
      const session = sample.find(candidate => candidate.id === id)
      if (session === undefined) throw new Error(`missing ${id}`)
      return {
        session: {
          id: session.id, createdAt: session.createdAt, cwd: session.cwd,
          isSeeded: false, version: 4 as const,
        },
        events: session.events,
      }
    },
  }
}

describe('WP2.7 prompt-studio 官方数据源对账', () => {
  let dir = ''
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
    dir = ''
    delete process.env.ETERNA_SESSION_SOURCE
    delete process.env.ETERNA_SESSION_SOURCE_PROMPT_STUDIO
  })

  it('同一样本:官方会话卡/轮次树与旧盘面直读逐字段一致', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-studio-official-'))
    writeLegacy(dir, SAMPLE)
    const legacyCards = listTraceSessions(dir, 10)
    const officialCards = await listTraceSessionsFromOfficial(officialQuery(SAMPLE), 10)
    expect(officialCards).toEqual(legacyCards)
    expect(officialCards.map(card => card.sessionId)).toEqual(['session-beta', 'session-alpha'])
    expect(officialCards[1]).toMatchObject({
      area: '--work-alice--', title: '精修标题', turns: 1,
      inputTokens: 100, outputTokens: 40, cacheReadTokens: 0,
      lastAt: new Date(2_000).toISOString(),
    })

    const legacyTrace = readSessionTrace(dir, 'session-alpha')
    const officialTrace = await readSessionTraceFromOfficial(officialQuery(SAMPLE), 'session-alpha')
    expect(officialTrace).toEqual(legacyTrace)
    // 兼容无 session- 前缀输入(与旧口径一致)
    expect(await readSessionTraceFromOfficial(officialQuery(SAMPLE), 'alpha')).toEqual(legacyTrace)
    expect(await readSessionTraceFromOfficial(officialQuery(SAMPLE), 'session-none')).toBeNull()
  })

  it('官方会话读失败跳过/详情返回 null;列表失败返回空数组', async () => {
    const broken: OfficialSessionQueryLike = {
      listSessions: async () => [
        { header: { id: 'session-broken', createdAt: 1, cwd: '/work/a' } },
        { header: { id: 'session-ok', createdAt: 1, cwd: '/work/a' } },
      ],
      readSession: async (id) => {
        if (id === 'session-broken') throw new Error('corrupt log')
        return { events: [{ type: 'turn/end', time: 10, data: { turn: 1 } }] }
      },
    }
    const cards = await listTraceSessionsFromOfficial(broken, 10)
    expect(cards.map(card => card.sessionId)).toEqual(['session-ok'])
    expect(await readSessionTraceFromOfficial(broken, 'session-broken')).toBeNull()
    const unavailable: OfficialSessionQueryLike = {
      listSessions: async () => { throw new Error('backend unavailable') },
      readSession: async () => ({ events: [] }),
    }
    expect(await listTraceSessionsFromOfficial(unavailable)).toEqual([])
    expect(await readSessionTraceFromOfficial(unavailable, 'session-any')).toBeNull()
  })

  it('gateway.trace 在 sessionQuery 在场时走官方数据源(sessionsRoot 为空仍返回官方会话)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-studio-official-gw-'))
    const emptyRoot = join(dir, 'sessions')
    mkdirSync(emptyRoot, { recursive: true })
    const ctx = new Context()
    ctx.provide('sessionQuery', officialQuery(SAMPLE))
    const gateway = new LoopPromptGateway(ctx as never, {
      patchPath: join(dir, 'cordis.patch.yml'),
      auditFilePath: join(dir, 'audit.jsonl'),
      sessionsRoot: emptyRoot,
      dryRunVerify: false,
    })
    try {
      const report = await gateway.trace({ limit: 10 })
      expect(report.sessions.map(card => card.sessionId)).toEqual(['session-beta', 'session-alpha'])
      const selected = await gateway.trace({ sessionId: 'session-alpha' })
      expect(selected.selected?.sessionId).toBe('session-alpha')
      expect(selected.selected?.turns).toHaveLength(1)
      process.env.ETERNA_SESSION_SOURCE = 'legacy'
      const fallback = await gateway.trace({ limit: 10 })
      expect(fallback.sessions).toEqual([])
      // 包级开关优先于全局 official
      process.env.ETERNA_SESSION_SOURCE = 'official'
      process.env.ETERNA_SESSION_SOURCE_PROMPT_STUDIO = 'legacy'
      expect(resolveSessionSource(ctx).mode).toBe('legacy')
    } finally {
      await gateway.dispose()
    }
  })
})
