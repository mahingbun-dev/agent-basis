/**
 * P3(2026-11-11)用量聚合核心:折叠互斥四桶 usage(observe/metrics 同口径),
 * 归属=access 账本唯一事实源(X2:日志路径不含账号;无账本行的历史会话=
 * 「未归属」,只计入 admin 全局)。
 *
 * WP2.7 数据源:默认经官方 `ctx.sessionQuery`(listSessions/readSession)读事件;
 * 旧盘面直读 `$DSH_HOME/sessions/**\/session.v4.jsonl.zstd` 仅作校验期回退
 * (ETERNA_SESSION_SOURCE=legacy 或服务缺席),两条路径共用同一事件折叠口径。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type {
  OfficialSessionLogSnapshotLike, OfficialSessionQueryLike, OfficialSessionRecordLike,
} from './session-source.ts'

const ZSTD_MAGIC = 4247762216

function scanZstdFrames(buffer: Buffer): Array<{ start: number; end: number }> {
  const frames: Array<{ start: number; end: number }> = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset); offset += 1
    if ((descriptor & 24) !== 0) break
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) break
    offset += remainingHeaderBytes
    let lastBlock = false
    for (;;) {
      if (buffer.length - offset < 3) { lastBlock = true; break }
      const blockHeader = buffer.readUIntLE(offset, 3); offset += 3
      lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) { lastBlock = false; break }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) { lastBlock = true; break }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!lastBlock) break
    if (checksum) { if (buffer.length - offset < 4) break; offset += 4 }
    frames.push({ start, end: offset })
  }
  return frames
}

export function decodeZstdLog(buffer: Buffer): string {
  const frames = scanZstdFrames(buffer)
  return frames.map(f => zstdDecompressSync(buffer.subarray(f.start, f.end)).toString('utf8')).join('')
}

/** 单会话折叠(observe/metrics 互斥四桶口径)。 */
export interface SessionUsage {
  readonly sessionId: string
  readonly mtimeMs: number
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  lastAt: number
  byModel: Record<string, { input: number; output: number; cacheRead: number; turns: number }>
}

/** 单事件折叠(盘面文本与官方事件数组共用同一口径)。 */
function foldSessionEvent(usage: SessionUsage, parsed: unknown): void {
  if (parsed === null || typeof parsed !== 'object') return
  const event = parsed as { type?: string; time?: number; data?: unknown }
  if (event.type === 'turn/end') usage.turns += 1
  if (event.type === 'assistant/message' && typeof event.time === 'number' && event.time > usage.lastAt) usage.lastAt = event.time
  if (event.type !== 'assistant/message') return
  const data = event.data as { usage?: Record<string, unknown>; model?: string; message?: { source?: { model?: unknown } } } | undefined
  const u: Record<string, unknown> | undefined = data?.usage
  if (u === undefined) return
  const num = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? v : 0
  usage.inputTokens += num(u.inputTokens)
  usage.outputTokens += num(u.outputTokens)
  usage.cacheReadTokens += num(u.cacheReadTokens)
  usage.cacheWriteTokens += num(u.cacheWriteTokens)
  usage.reasoningTokens += num(u.reasoningTokens)
  // 模型归因(2026-11-11 E2E 修复):真实 assistant/message 事件的模型在
  // data.message.source.model(实测 deepseek-flash);顶层 data.model 从未出现——
  // 旧读法使按模型表恒为 unknown。顶层字段保留为兜底。
  const sourceModel = typeof data?.message?.source?.model === 'string' ? data.message.source.model : ''
  const model = sourceModel !== '' ? sourceModel : (typeof data?.model === 'string' && data.model !== '' ? data.model : 'unknown')
  const existingModelBucket = usage.byModel[model]
  const bucket = existingModelBucket ?? (usage.byModel[model] = { input: 0, output: 0, cacheRead: 0, turns: 0 })
  bucket.input += num(u.inputTokens)
  bucket.output += num(u.outputTokens)
  bucket.cacheRead += num(u.cacheReadTokens)
  bucket.turns += 1
}

export function foldSession(sessionId: string, mtimeMs: number, text: string): SessionUsage {
  const usage: SessionUsage = {
    sessionId, mtimeMs, turns: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, lastAt: 0, byModel: {},
  }
  for (const line of text.split('\n')) {
    if (line.length === 0) continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    foldSessionEvent(usage, parsed)
  }
  return usage
}

/** 官方 sessionQuery 事件数组折叠(与 foldSession 同口径;fallbackTimeMs 供按天归桶兜底)。 */
export function foldOfficialSession(
  sessionId: string,
  fallbackTimeMs: number,
  events: readonly unknown[],
): SessionUsage {
  const usage: SessionUsage = {
    sessionId, mtimeMs: fallbackTimeMs, turns: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, lastAt: 0, byModel: {},
  }
  for (const event of events) foldSessionEvent(usage, event)
  return usage
}

/** 归属账本最小面(T2 新增的 sessionsOfOwner + sessionOwner)。 */
export interface OwnershipLedger {
  sessionOwner(sessionId: string): number | undefined
  sessionsOfOwner(ownerId: number): string[]
}

export interface AccountOf {
  accountOf(userId: number): string | undefined
}

export interface UsageBucket {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turns: number
  sessions: number
}

export interface UsageAggregates {
  generatedAt: number
  sessionsScanned: number
  sessionsTotal: number
  /** 全部会话(admin 全局视图;含未归属)。 */
  total: UsageBucket
  /** per-account 视图(账本归属;未归属不进任何账号)。 */
  byAccount: Record<string, UsageBucket>
  /** 按天(ISO 日期,全部会话口径)。 */
  byDay: Record<string, { inputTokens: number; outputTokens: number; turns: number }>
  /** 按模型(全部会话口径)。 */
  byModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; turns: number }>
}

function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

/** 空聚合骨架。 */
function emptyAggregates(): UsageAggregates {
  return {
    generatedAt: Date.now(), sessionsScanned: 0, sessionsTotal: 0,
    total: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, sessions: 0 },
    byAccount: {}, byDay: {}, byModel: {},
  }
}

/** 单会话折叠结果并入聚合(总/按天/按模型/归属账本;总与 byAccount 共用同一口径)。 */
function addSessionUsage(
  aggregates: UsageAggregates,
  usage: SessionUsage,
  ledger: OwnershipLedger & AccountOf,
): void {
  aggregates.sessionsScanned += 1
  if (usage.turns === 0 && usage.inputTokens === 0 && usage.outputTokens === 0) return
  aggregates.total.inputTokens += usage.inputTokens
  aggregates.total.outputTokens += usage.outputTokens
  aggregates.total.cacheReadTokens += usage.cacheReadTokens
  aggregates.total.cacheWriteTokens += usage.cacheWriteTokens
  aggregates.total.turns += usage.turns
  aggregates.total.sessions += 1
  const day = dayOf(usage.lastAt > 0 ? usage.lastAt : usage.mtimeMs)
  const existingDay = aggregates.byDay[day]
  const dayBucket = existingDay ?? (aggregates.byDay[day] = { inputTokens: 0, outputTokens: 0, turns: 0 })
  dayBucket.inputTokens += usage.inputTokens
  dayBucket.outputTokens += usage.outputTokens
  dayBucket.turns += usage.turns
  for (const [model, bucket] of Object.entries(usage.byModel)) {
    const existingModel = aggregates.byModel[model]
    const modelBucket = existingModel ?? (aggregates.byModel[model] = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, turns: 0 })
    modelBucket.inputTokens += bucket.input
    modelBucket.outputTokens += bucket.output
    modelBucket.cacheReadTokens += bucket.cacheRead
    modelBucket.turns += bucket.turns
  }
  // 归属(X2):账本唯一事实源;未归属只进 total
  const ownerId = ledger.sessionOwner(usage.sessionId)
  if (ownerId === undefined) return
  const account = ledger.accountOf(ownerId)
  if (account === undefined) return
  const existingAccount = aggregates.byAccount[account]
  const accountBucket = existingAccount ?? (aggregates.byAccount[account] = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, sessions: 0,
  })
  accountBucket.inputTokens += usage.inputTokens
  accountBucket.outputTokens += usage.outputTokens
  accountBucket.cacheReadTokens += usage.cacheReadTokens
  accountBucket.cacheWriteTokens += usage.cacheWriteTokens
  accountBucket.turns += usage.turns
  accountBucket.sessions += 1
}

/** 旧数据源:全量扫描磁盘日志(仅 ETERNA_SESSION_SOURCE=legacy 或 sessionQuery 缺席时使用)。 */
export function aggregate(
  sessionsRoot: string,
  ledger: OwnershipLedger & AccountOf,
): UsageAggregates {
  const aggregates = emptyAggregates()
  let areas: string[] = []
  try { areas = readdirSync(sessionsRoot) } catch { return aggregates }
  for (const area of areas) {
    let sessions: string[] = []
    try { sessions = readdirSync(join(sessionsRoot, area)) } catch { continue }
    for (const dir of sessions) {
      if (!dir.startsWith('session-')) continue
      aggregates.sessionsTotal += 1
      const logPath = join(sessionsRoot, area, dir, 'session.v4.jsonl.zstd')
      let mtimeMs = 0
      try { mtimeMs = statSync(logPath).mtimeMs } catch { continue }
      let text: string
      try { text = decodeZstdLog(readFileSync(logPath)) } catch { continue }
      addSessionUsage(aggregates, foldSession(dir, mtimeMs, text), ledger)
    }
  }
  return aggregates
}

/**
 * 官方数据源(WP2.7):经 ctx.sessionQuery 的 listSessions/readSession 折叠,
 * 字段口径与旧扫描一致;单会话读/校验失败按旧容错口径跳过(不炸全局)。
 * 时间归桶兜底取 SessionHeader.createdAt(官方无 mtime 字段;有 assistant/message
 * 时间时仍以最后消息时间归日,与旧口径一致)。归属账本注入不变:sessionId 用
 * 官方 header.id(与旧目录名同形 session-<id>),未归属只进 total。
 */
export async function aggregateFromOfficial(
  query: OfficialSessionQueryLike,
  ledger: OwnershipLedger & AccountOf,
): Promise<UsageAggregates> {
  const aggregates = emptyAggregates()
  let records: readonly OfficialSessionRecordLike[]
  try {
    records = await query.listSessions()
  } catch {
    return aggregates
  }
  for (const record of records) {
    const id = record.header.id
    if (typeof id !== 'string' || id === '') continue
    aggregates.sessionsTotal += 1
    let snapshot: OfficialSessionLogSnapshotLike
    try {
      snapshot = await query.readSession(id)
    } catch {
      continue
    }
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const fallbackTime = typeof record.header.createdAt === 'number' ? record.header.createdAt : 0
    addSessionUsage(aggregates, foldOfficialSession(id, fallbackTime, events), ledger)
  }
  return aggregates
}
