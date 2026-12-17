/**
 * WP2.7 panel 官方数据源对账:同一会话样本分别走旧盘面直读(buildSnapshot)
 * 与官方 sessionQuery(buildSnapshotAsync)折出相同可观测卡片;归属过滤在
 * 读取前应用(不读他人会话);显式 legacy 或服务缺席回退旧直读。
 */
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSnapshot, buildSnapshotAsync, buildSnapshotForIdentityAsync } from '../src/snapshot.ts'
import { readRecentSessionUsageFromOfficial } from '../src/session-logs.ts'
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
      { type: 'turn/end', seq: 1, time: 1_500, data: { turn: 1 } },
      {
        type: 'assistant/message', seq: 2, time: 1_600,
        data: { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5120 } },
      },
      { type: 'turn/end', seq: 3, time: 2_500, data: { turn: 2 } },
      {
        type: 'assistant/message', seq: 4, time: 2_600,
        data: { usage: { inputTokens: 500, outputTokens: 300, cacheReadTokens: 1200 } },
      },
      { type: 'turn/end', seq: 5, time: 2_700, data: { turn: 3 } },
    ],
  },
  {
    id: 'session-beta', area: '--work-bob--', cwd: '/work/bob', createdAt: 2_000,
    events: [
      { type: 'turn/end', seq: 1, time: 2_900, data: { turn: 1 } },
      {
        type: 'assistant/message', seq: 2, time: 2_950,
        data: { usage: { inputTokens: 40, outputTokens: 10 } },
      },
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
        header: { id: session.id, createdAt: session.createdAt, cwd: session.cwd },
        live: false,
        persisted: true,
      })),
    readSession: async (id) => {
      const session = sample.find(candidate => candidate.id === id)
      if (session === undefined) throw new Error(`missing ${id}`)
      return { session: { id: session.id, createdAt: session.createdAt, cwd: session.cwd }, events: session.events }
    },
  }
}

function ctxWith(query: OfficialSessionQueryLike | undefined): { get(name: string): unknown } {
  return {
    get(name: string): unknown {
      if (name === 'sessionQuery') return query
      return undefined
    },
  }
}

describe('WP2.7 panel 官方数据源对账', () => {
  let dir = ''
  let workspace = ''
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
    if (workspace !== '') rmSync(workspace, { recursive: true, force: true })
    dir = ''
    workspace = ''
    delete process.env.ETERNA_SESSION_SOURCE
    delete process.env.ETERNA_SESSION_SOURCE_PANEL
  })

  it('同一样本:buildSnapshotAsync(官方) observability 与 buildSnapshot(旧直读)一致', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-official-'))
    workspace = mkdtempSync(join(tmpdir(), 'eterna-panel-official-ws-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    const legacy = buildSnapshot(ctxWith(undefined) as never, workspace, root)
    const official = await buildSnapshotAsync(ctxWith(officialQuery(SAMPLE)) as never, workspace, root)
    expect(official.observability).toEqual(legacy.observability)
    expect(official.observability.sessions.map(card => card.id)).toEqual(['session-beta', 'session-alpha'])
    const alpha = official.observability.sessions.find(card => card.id === 'session-alpha')
    expect(alpha).toMatchObject({
      area: '--work-alice--', turns: 3, inputTokens: 1500, outputTokens: 500, cacheReadTokens: 6320,
      lastAt: new Date(2_700).toISOString(),
    })
    expect(alpha?.cacheHitRate).toBeCloseTo(6320 / (1500 + 6320), 4)
  })

  it('归属过滤在读取前应用:只 readSession 本人会话;scope 过滤结果与旧直读一致', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-official-scope-'))
    workspace = mkdtempSync(join(tmpdir(), 'eterna-panel-official-scope-ws-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    const read: string[] = []
    const base = officialQuery(SAMPLE)
    const query: OfficialSessionQueryLike = {
      listSessions: () => base.listSessions(),
      readSession: async (id) => {
        read.push(id)
        return base.readSession(id)
      },
    }
    const filter = (sessionId: string): boolean => sessionId === 'session-alpha'
    const legacy = buildSnapshot(ctxWith(undefined) as never, workspace, root, undefined, { sessionFilter: filter })
    const official = await buildSnapshotAsync(ctxWith(query) as never, workspace, root, undefined, { sessionFilter: filter })
    expect(official.observability).toEqual(legacy.observability)
    expect(official.observability.sessions.map(card => card.id)).toEqual(['session-alpha'])
    expect(read).toEqual(['session-alpha'])
  })

  it('buildSnapshotForIdentityAsync:普通账号仅本人会话,admin 全局;与同步版本一致', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-official-identity-'))
    workspace = mkdtempSync(join(tmpdir(), 'eterna-panel-official-identity-ws-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    const ctx = ctxWith(officialQuery(SAMPLE)) as never
    const user = await buildSnapshotForIdentityAsync(ctx, { account: 'alice', admin: false, ownedSessionIds: ['session-alpha'] }, root)
    expect(user.observability.sessions.map(card => card.id)).toEqual(['session-alpha'])
    const admin = await buildSnapshotForIdentityAsync(ctx, { account: 'root', admin: true, ownedSessionIds: [] }, root)
    expect(admin.observability.sessions.map(card => card.id)).toEqual(['session-beta', 'session-alpha'])
  })

  it('WP3.2 双账号日志隔离:buildSnapshotForIdentityAsync 只 readSession 本人会话（不读他人日志）', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-official-dual-'))
    workspace = mkdtempSync(join(tmpdir(), 'eterna-panel-official-dual-ws-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    const base = officialQuery(SAMPLE)
    const reads: string[] = []
    const query: OfficialSessionQueryLike = {
      listSessions: () => base.listSessions(),
      readSession: async (id) => {
        reads.push(id)
        return base.readSession(id)
      },
    }
    const ctx = ctxWith(query) as never
    const alice = await buildSnapshotForIdentityAsync(ctx, { account: 'alice', admin: false, ownedSessionIds: ['session-alpha'] }, root)
    expect(alice.observability.sessions.map(card => card.id)).toEqual(['session-alpha'])
    expect(reads).toEqual(['session-alpha'])
    reads.length = 0
    const bob = await buildSnapshotForIdentityAsync(ctx, { account: 'bob', admin: false, ownedSessionIds: ['session-beta'] }, root)
    expect(bob.observability.sessions.map(card => card.id)).toEqual(['session-beta'])
    expect(reads).toEqual(['session-beta'])
    reads.length = 0
    const nobody = await buildSnapshotForIdentityAsync(ctx, { account: 'unowned', admin: false, ownedSessionIds: [] }, root)
    expect(nobody.observability.sessions).toEqual([])
    expect(reads).toEqual([])
    reads.length = 0
    const admin = await buildSnapshotForIdentityAsync(ctx, { account: 'root', admin: true, ownedSessionIds: [] }, root)
    expect(admin.observability.sessions.map(card => card.id)).toEqual(['session-beta', 'session-alpha'])
    expect([...reads].sort()).toEqual(['session-alpha', 'session-beta'])
  })

  it('显式 ETERNA_SESSION_SOURCE=legacy 时即使 sessionQuery 在场也回退旧盘面直读', async () => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-official-legacy-'))
    workspace = mkdtempSync(join(tmpdir(), 'eterna-panel-official-legacy-ws-'))
    const root = join(dir, 'sessions')
    writeLegacy(root, SAMPLE)
    process.env.ETERNA_SESSION_SOURCE = 'legacy'
    const broken: OfficialSessionQueryLike = {
      listSessions: async () => { throw new Error('should not be used') },
      readSession: async () => { throw new Error('should not be used') },
    }
    const snapshot = await buildSnapshotAsync(ctxWith(broken) as never, workspace, root)
    expect(snapshot.observability.sessions).toHaveLength(2)
    // 包级开关优先于全局 official
    process.env.ETERNA_SESSION_SOURCE = 'official'
    process.env.ETERNA_SESSION_SOURCE_PANEL = 'legacy'
    expect(resolveSessionSource(ctxWith(broken)).mode).toBe('legacy')
  })

  it('官方读失败会话跳过、无 usage 会话跳过;官方列表失败返回空卡片', async () => {
    const query: OfficialSessionQueryLike = {
      listSessions: async () => [
        { header: { id: 'session-empty', cwd: '/work/a' } },
        { header: { id: 'session-broken', cwd: '/work/a' } },
        { header: { id: 'session-ok', cwd: '/work/a' } },
      ],
      readSession: async (id) => {
        if (id === 'session-broken') throw new Error('corrupt log')
        if (id === 'session-empty') return { events: [] }
        return {
          events: [
            { type: 'turn/end', time: 10 },
            { type: 'assistant/message', time: 20, data: { usage: { inputTokens: 5, outputTokens: 2 } } },
          ],
        }
      },
    }
    const cards = await readRecentSessionUsageFromOfficial(query)
    expect(cards.map(card => card.id)).toEqual(['session-ok'])
    expect(cards[0]).toMatchObject({ area: '--work-a--', turns: 1, inputTokens: 5, outputTokens: 2, lastAt: new Date(20).toISOString() })
    const empty = await readRecentSessionUsageFromOfficial({
      listSessions: async () => { throw new Error('backend unavailable') },
      readSession: async () => ({ events: [] }),
    })
    expect(empty).toEqual([])
  })
})
