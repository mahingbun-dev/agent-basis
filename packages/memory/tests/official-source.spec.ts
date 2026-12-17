/**
 * WP2.7 memory 提取官方数据源:快照 logPath=null 时经 ctx.sessionQuery.readSession
 * 读事件流(与旧 zstd 日志共用 transcript/checkpoint 口径);服务缺席/legacy
 * 回退旧盘面读取;环境开关 ETERNA_SESSION_SOURCE=legacy 显式回退。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createMemory, type Memory } from '../src/memory.ts'
import { createExtractionTask } from '../src/extraction.ts'
import type { ConsolidationSnapshot } from '../src/consolidation.ts'
import { resolveSessionSource } from '../src/session-source.ts'
import type { OfficialSessionQueryLike } from '../src/session-source.ts'

function fakeLlm(reply: string): { readonly llm: unknown; readonly streamed: unknown[] } {
  const streamed: unknown[] = []
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'p' }],
    listModels: async () => [{ provider: 'deepseek-official', id: 'deepseek-flash', name: 'Flash' }],
    prepareCall: async (config: unknown) => ({
      config: { ...(config as Record<string, unknown>) },
      stream: (options: unknown): AsyncIterable<unknown> => (async function* () {
        streamed.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    }),
  }
  return { llm, streamed }
}

const EVENTS = [
  { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
  {
    type: 'user/message', seq: 2, time: 1100,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后周报用中文' }], id: 'u1' },
  },
  {
    type: 'assistant/message', seq: 3, time: 1300,
    data: {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '好的,之后周报都用中文。' }] },
    },
  },
  { type: 'turn/end', seq: 4, time: 1400, data: { turn: 1, reason: { kind: 'completed' } } },
] as const

function snapshot(overrides: Partial<ConsolidationSnapshot> = {}): ConsolidationSnapshot {
  return Object.freeze({
    sessionId: 'session-a',
    logPath: null,
    lastTurn: 1,
    endedAt: 1400,
    facts: Object.freeze({ memoryWriteCalls: 0, maxUserProseWords: 7, approvalAsks: 0 }),
    ...overrides,
  })
}

function fakeSessions(): { readonly sessions: unknown; readonly flushed: string[] } {
  const flushed: string[] = []
  return {
    flushed,
    sessions: {
      get: () => ({ id: 'session-a' }),
      flush: async (session: { readonly id?: unknown }) => {
        if (typeof session?.id === 'string') flushed.push(session.id)
        return true
      },
    },
  }
}

describe('WP2.7 memory 提取官方数据源', () => {
  let dir = ''
  let disposers: Array<() => void> = []
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-memory-official-'))
    disposers = []
  })
  afterEach(() => {
    for (const dispose of disposers) dispose()
    rmSync(dir, { recursive: true, force: true })
    delete process.env.ETERNA_SESSION_SOURCE
    delete process.env.ETERNA_SESSION_SOURCE_MEMORY
  })

  function makeMemory(suffix: string): Memory {
    const memory = createMemory({ workspaceDir: join(dir, 'NOTES'), dbPath: join(dir, `memory-${suffix}.sqlite3`) })
    disposers.push(() => { memory.dispose() })
    return memory
  }

  function officialQuery(events: readonly unknown[] = EVENTS): { readonly query: OfficialSessionQueryLike; readonly readIds: string[] } {
    const readIds: string[] = []
    const query: OfficialSessionQueryLike = {
      readSession: async (id) => {
        readIds.push(id)
        return {
          session: { id, createdAt: 1, cwd: '/w', isSeeded: false },
          events,
        }
      },
    }
    return { query, readIds }
  }

  it('logPath=null + sessionQuery 在场:经 readSession 读事件,先 flush,transcript 进 curator 输入', async () => {
    const memory = makeMemory('official')
    const fake = fakeLlm(JSON.stringify([
      { op: 'add', scope: 'user', kind: 'semantic', key: 'weekly-report-language', content: '周报用中文。', summary: '周报用中文', confidence: 0.9 },
    ]))
    const { query, readIds } = officialQuery()
    const { sessions, flushed } = fakeSessions()
    const ctx = {
      get: (name: string) => (name === 'sessionQuery' ? query : undefined),
      llm: fake.llm,
      sessions,
    } as unknown as Context
    const task = createExtractionTask({ ctx, memory })
    const result = await task(snapshot(), new AbortController().signal)
    expect(result.kind).toBe('ran')
    expect(flushed).toEqual(['session-a'])
    expect(readIds).toEqual(['session-a'])
    expect(fake.streamed).toHaveLength(1)
    const options = fake.streamed[0] as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(options.messages[0]?.content[0]?.text).toContain('[用户] 以后周报用中文')
    expect(options.messages[0]?.content[0]?.text).toContain('[助手] 好的,之后周报都用中文。')
    expect(memory.readEntity('user', 'weekly-report-language')).not.toBeNull()
  })

  it('logPath=null 且无 sessionQuery:保持 nothing-to-save,不 flush 不调 LLM', async () => {
    const memory = makeMemory('absent')
    const fake = fakeLlm('Nothing to save')
    const { sessions, flushed } = fakeSessions()
    const ctx = { llm: fake.llm, sessions } as unknown as Context
    const task = createExtractionTask({ ctx, memory })
    const result = await task(snapshot(), new AbortController().signal)
    expect(result.kind).toBe('nothing-to-save')
    expect(result.detail).toContain('会话日志缺席')
    expect(flushed).toEqual([])
    expect(fake.streamed).toHaveLength(0)
  })

  it('官方事件含压缩 checkpoint → 提案来源强制 compaction(强制 pending)', async () => {
    const memory = makeMemory('checkpoint')
    const fake = fakeLlm(JSON.stringify([
      { op: 'add', scope: 'user', kind: 'semantic', key: 'from-checkpoint', content: '来自二手摘要的断言。', confidence: 0.8 },
    ]))
    const events = [
      {
        type: 'user/message', seq: 1, time: 1100,
        data: {
          role: 'user', source: { kind: 'compact-checkpoint' },
          content: [{ type: 'text', text: '本会话前段:用户确认部署采用蓝绿策略' }], id: 'u1',
        },
      },
      ...EVENTS,
    ]
    const { query } = officialQuery(events)
    const ctx = {
      get: (name: string) => (name === 'sessionQuery' ? query : undefined),
      llm: fake.llm,
      sessions: fakeSessions().sessions,
    } as unknown as Context
    const task = createExtractionTask({ ctx, memory })
    await task(snapshot(), new AbortController().signal)
    const row = memory.readEntity('user', 'from-checkpoint')
    expect(row).not.toBeNull()
    expect(row?.source).toBe('compaction')
    expect(row?.reviewState).toBe('pending')
  })

  it('显式 ETERNA_SESSION_SOURCE=legacy 时回退旧盘面日志读取(logPath 冻结路径)', async () => {
    const memory = makeMemory('legacy')
    const fake = fakeLlm('Nothing to save')
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    const lines = EVENTS.map(event => JSON.stringify(event))
    writeFileSync(logPath, zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')))
    process.env.ETERNA_SESSION_SOURCE = 'legacy'
    const { query, readIds } = officialQuery()
    const ctx = {
      get: (name: string) => (name === 'sessionQuery' ? query : undefined),
      llm: fake.llm,
      sessions: fakeSessions().sessions,
    } as unknown as Context
    const task = createExtractionTask({ ctx, memory })
    await task(snapshot({ logPath }), new AbortController().signal)
    expect(readIds).toEqual([])
    // 走旧日志读取路径:transcript 仍进入 curator 输入
    const options = fake.streamed[0] as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(options.messages[0]?.content[0]?.text).toContain('[用户] 以后周报用中文')
    // 包级开关优先于全局 official
    process.env.ETERNA_SESSION_SOURCE = 'official'
    process.env.ETERNA_SESSION_SOURCE_MEMORY = 'legacy'
    expect(resolveSessionSource(ctx).mode).toBe('legacy')
  })
})
