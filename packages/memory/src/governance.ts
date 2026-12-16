/**
 * 记忆准入与审批治理(PRD 路线 A：准入 → 风险路由 → 生命周期)。
 *
 * 设计目标(PRD §3-§4、技术方案 9 章):
 * 1. 准入前筛：后台提案先过证据支撑检查，不足者进入 tentative，不落库不排队；
 * 2. 风险路由：L0 自动整理 / L1 自动暂定 / L2 人工待审 / L3 暂存；
 * 3. 信任生命周期：candidate / provisional / verified / rejected / archived / expired；
 * 4. 待审减负：优先级、TTL、配额(deferred)、合并分组与摘要。
 *
 * 纯函数模块(不读盘、不摸时钟)：路由/证据/分组/摘要全部以入参驱动，便于单测与
 * 调用方(工具、整固、Dream、面板)共享同一口径。
 */
import type {
  EntityKind, EntityRecord, EntityReviewState, EntityScope, EntitySource, EntityWriteInput,
} from './entity-store.ts'
import type { MemoryWritePolicy } from './config-bridge.ts'

/** 信任状态(PRD 3.3/技术方案 4 章)：运行时权威状态；review_state 保留兼容语义。 */
export type MemoryTrustStatus =
  | 'candidate'
  | 'provisional'
  | 'verified'
  | 'rejected'
  | 'disputed'
  | 'superseded'
  | 'expired'
  | 'archived'

/** 来源信任等级(PRD 3.2)：值由来源映射，不允许模型手写。 */
export type MemoryTrustLevel =
  | 'user_explicit'
  | 'agent_tool'
  | 'background'
  | 'compact_summary'
  | 'external'
  | 'legacy'

/** 待审优先级(PRD 3.4/技术方案 6.2)：P0 安全/冲突/删除/画像/全局规则。 */
export type MemoryReviewPriority = 'P0' | 'P1' | 'P2'

/** 风险路由级别(PRD 3.4)。 */
export type MemoryAdmissionRoute = 'L0' | 'L1' | 'L2' | 'L3'

/** 准入与审批治理常量(PRD 附录 B)。 */
export const MEMORY_PENDING_TTL_MS = 14 * 86_400_000
export const MEMORY_PENDING_P0_TTL_MS = 30 * 86_400_000
export const MEMORY_PROVISIONAL_TTL_MS = 14 * 86_400_000
export const MEMORY_AUTO_PROVISIONAL_MIN_CONFIDENCE = 0.85
export const MEMORY_EVIDENCE_MIN_SUPPORT = 0.35
export const MEMORY_PENDING_MAX_ACTIVE = 50
export const MEMORY_PENDING_MAX_PER_SCOPE = 10
export const MEMORY_DEFERRED_MS = 24 * 3_600_000

/** 准入决策(tools/extraction/memory 共用)。 */
export interface MemoryAdmissionDecision {
  readonly route: MemoryAdmissionRoute
  /** L3 暂存不落库(调用方应跳过写入，仅留日志/计数)。 */
  readonly persist: boolean
  readonly trustStatus: MemoryTrustStatus
  readonly reviewState: 'pending' | 'approved' | 'rejected'
  readonly trustLevel: MemoryTrustLevel
  readonly priority: MemoryReviewPriority | null
  readonly reasonCode: string
  readonly reason: string
  readonly evidenceQuote?: string | null
  readonly expiresAt?: number
}

export interface MemoryAdmissionContext {
  readonly now: number
  readonly policy?: MemoryWritePolicy
  /** 会话快照/原文(后台提案证据核对面；缺席不核验)。 */
  readonly transcript?: string
  /** 显式覆盖证据核验结果(测试/内部调用面)。 */
  readonly evidenceSupported?: boolean
  readonly evidenceQuote?: string
}

/** 证据支撑检查结果。 */
export interface MemoryEvidenceCheck {
  readonly supported: boolean
  readonly score: number
  readonly matchedTokens: number
  readonly totalTokens: number
  readonly quote?: string
}

/** 查重/证据分词(与 memory.dedupTokens 同口径；此模块为纯函数依赖基座)。 */
export function memoryDedupTokens(content: string): Set<string> {
  return new Set(content.toLowerCase().match(/[\p{Script=Han}]|[a-z0-9]+/gu) ?? [])
}

/**
 * 证据支撑检查(ADMIT 式准入的确定性版本)：
 * - 把提案内容分词，计算与来源文本的重叠覆盖率；
 * - 在来源逐行中选出覆盖率最高的一行作为 quote；
 * - 覆盖率 >= 阈值(memory or 2+)视为有证据支撑。
 */
export function checkEvidenceSupport(
  content: string,
  transcript: string,
  minSupport: number = MEMORY_EVIDENCE_MIN_SUPPORT,
): MemoryEvidenceCheck {
  const contentTokens = memoryDedupTokens(content)
  const total = contentTokens.size
  if (total === 0) return { supported: false, score: 0, matchedTokens: 0, totalTokens: 0 }
  const allTokens = memoryDedupTokens(transcript)
  if (allTokens.size === 0) return { supported: false, score: 0, matchedTokens: 0, totalTokens: total }
  let matched = 0
  for (const token of contentTokens) {
    if (allTokens.has(token)) matched += 1
  }
  const score = matched / total
  let quote: string | undefined
  let bestMatched = 0
  for (const rawLine of transcript.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const lineTokens = memoryDedupTokens(line)
    let lineMatched = 0
    for (const token of contentTokens) {
      if (lineTokens.has(token)) lineMatched += 1
    }
    if (lineMatched > bestMatched) {
      bestMatched = lineMatched
      quote = line.length > 200 ? `${line.slice(0, 200)}…` : line
    }
  }
  const supported = score >= minSupport && (matched >= 1)
  return {
    supported,
    score,
    matchedTokens: matched,
    totalTokens: total,
    ...(supported && quote !== undefined ? { quote } : {}),
  }
}

/** 来源 → 信任等级(PRD 3.2；模型不可改写)。 */
export function trustLevelOfSource(source: EntitySource | undefined): MemoryTrustLevel {
  switch (source) {
    case 'explicit': return 'user_explicit'
    case 'compaction': return 'compact_summary'
    case 'consolidation': return 'background'
    case 'agent':
    default: return 'agent_tool'
  }
}

/** 待审优先级：P0 强制/高风险 → P1 用户层/高影响 → P2 普通域事实/做法。 */
export function reviewPriorityOf(input: {
  readonly source?: EntitySource
  readonly scope?: EntityScope
  readonly kind?: EntityKind
  readonly reasonCode?: string
}): MemoryReviewPriority {
  const source = input.source ?? 'agent'
  const scope = input.scope ?? 'domain'
  if (source === 'compaction' || input.reasonCode === 'conflict' || input.reasonCode === 'sensitive') return 'P0'
  if (scope === 'user') return 'P1'
  return 'P2'
}

function ttlForPriority(priority: MemoryReviewPriority): number {
  return priority === 'P0' ? MEMORY_PENDING_P0_TTL_MS : MEMORY_PENDING_TTL_MS
}

/**
 * 准入路由(PRD 3.4)：
 * - 证据不足的后台提案 → L3 tentative(persist=false)；
 * - explicit / full-auto 例外 / domain+episodic → L0 verified；
 * - auto-review 域内 semantic/procedural 高置信有证据 → L1 provisional；
 * - compaction 来源/用户层/其余 → L2 candidate(带优先级/TTL)。
 *
 * 既有分级规则兼容：input.reviewState 显式传入(内部调用面)优先；
 * 显式/compaction 的强制规则不随策略放宽。
 */
export function routeMemoryAdmission(
  input: EntityWriteInput,
  context: MemoryAdmissionContext,
): MemoryAdmissionDecision {
  const now = context.now
  const policy = context.policy ?? 'auto-review'
  const source = input.source ?? 'agent'
  const scope = input.scope ?? 'domain'
  const kind = input.kind ?? 'semantic'
  const confidence = input.confidence ?? 0.8
  const trustLevel = trustLevelOfSource(source)
  const needsEvidence = (source === 'consolidation' || source === 'compaction') && kind !== 'episodic'

  let evidenceSupported = true
  let evidenceQuote = context.evidenceQuote ?? input.evidenceQuote
  if (context.evidenceSupported !== undefined) {
    evidenceSupported = context.evidenceSupported
  } else if (needsEvidence && context.transcript !== undefined && context.transcript.trim().length > 0) {
    const check = checkEvidenceSupport(input.content, context.transcript)
    evidenceSupported = check.supported
    if (check.quote !== undefined) evidenceQuote = check.quote
  }

  // L3 证据不足：不落库不排队(只留调用方日志/审计)
  if (needsEvidence && !evidenceSupported) {
    return {
      route: 'L3',
      persist: false,
      trustStatus: 'candidate',
      reviewState: 'pending',
      trustLevel,
      priority: reviewPriorityOf({ source, scope, kind, reasonCode: 'unsupported_evidence' }),
      reasonCode: 'unsupported_evidence',
      reason: '后台提案缺少来源证据支撑，暂存不落库(tentative)',
    }
  }

  // 策略档位与既有 resolveWriteReviewState 保持同序：显式策略/全自动优先，
  // compaction 强制待审不随档位放宽；auto-review 下内部传入 reviewState 优先。
  if (policy === 'explicit-only') {
    if (source === 'explicit') {
      return { route: 'L0', persist: true, trustStatus: 'verified', reviewState: 'approved', trustLevel, priority: null, reasonCode: 'explicit', reason: '用户显式要求记住，直接生效', ...(evidenceQuote !== undefined ? { evidenceQuote } : {}) }
    }
    const priority = reviewPriorityOf({ source, scope, kind, ...(source === 'compaction' ? { reasonCode: 'compaction_source' } : {}) })
    return {
      route: 'L2', persist: true, trustStatus: 'candidate', reviewState: 'pending', trustLevel,
      priority, reasonCode: source === 'compaction' ? 'compaction_source' : 'explicit_only_policy',
      reason: source === 'compaction' ? '压缩摘要来源(二手证据)强制待审' : '仅显式策略下非显式写入待审',
      expiresAt: now + ttlForPriority(priority),
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }
  if (source === 'compaction') {
    const priority = reviewPriorityOf({ source, scope, kind })
    return {
      route: 'L2', persist: true, trustStatus: 'candidate', reviewState: 'pending', trustLevel,
      priority, reasonCode: 'compaction_source', reason: '压缩摘要来源(二手证据)强制待审',
      expiresAt: now + ttlForPriority(priority),
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }
  if (policy === 'full-auto') {
    return {
      route: 'L0', persist: true, trustStatus: 'verified', reviewState: 'approved', trustLevel,
      priority: null, reasonCode: 'full_auto_policy', reason: '全自动策略直接生效',
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }
  if (input.reviewState === 'pending') {
    const priority = reviewPriorityOf({ source, scope, kind, reasonCode: 'explicit_review_state' })
    return {
      route: 'L2', persist: true, trustStatus: 'candidate', reviewState: 'pending', trustLevel,
      priority, reasonCode: 'explicit_review_state', reason: '调用方指定待审',
      expiresAt: now + ttlForPriority(priority),
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }
  if (input.reviewState === 'approved') {
    return {
      route: 'L0', persist: true, trustStatus: 'verified', reviewState: 'approved', trustLevel,
      priority: null, reasonCode: 'explicit_review_state', reason: '调用方指定生效',
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }

  // auto-review：显式直接生效
  if (source === 'explicit') {
    return { route: 'L0', persist: true, trustStatus: 'verified', reviewState: 'approved', trustLevel, priority: null, reasonCode: 'explicit', reason: '用户显式要求记住，直接生效', ...(evidenceQuote !== undefined ? { evidenceQuote } : {}) }
  }
  // 域内事件：沿用既有静默档
  if (scope === 'domain' && kind === 'episodic') {
    return { route: 'L0', persist: true, trustStatus: 'verified', reviewState: 'approved', trustLevel, priority: null, reasonCode: 'domain_episodic', reason: '域内事件记录，沿用静默档', ...(evidenceQuote !== undefined ? { evidenceQuote } : {}) }
  }
  // L1 自动暂定：域内 semantic/procedural + 高置信 + 有证据
  if (scope === 'domain' && (kind === 'semantic' || kind === 'procedural')
    && confidence >= MEMORY_AUTO_PROVISIONAL_MIN_CONFIDENCE && evidenceSupported) {
    return {
      route: 'L1', persist: true, trustStatus: 'provisional', reviewState: 'approved', trustLevel,
      priority: null, reasonCode: 'auto_provisional',
      reason: '域内高置信有证据事实，自动暂定生效(可确认/拒绝/到期归档)',
      expiresAt: now + MEMORY_PROVISIONAL_TTL_MS,
      ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
    }
  }
  const priority = reviewPriorityOf({ source, scope, kind })
  const reasonCode = scope === 'user' ? 'user_layer_review' : 'domain_fact_review'
  const reason = scope === 'user' ? '用户层事实/偏好需人工确认' : '域内事实/做法需人工确认'
  return {
    route: 'L2', persist: true, trustStatus: 'candidate', reviewState: 'pending', trustLevel,
    priority, reasonCode, reason,
    expiresAt: now + ttlForPriority(priority),
    ...(evidenceQuote !== undefined ? { evidenceQuote } : {}),
  }
}

/** 趋势：将过期/归档等既存字段映射为信任状态摘要。 */
export function trustStatusOfRecord(record: {
  readonly reviewState: EntityReviewState
  readonly trustStatus?: MemoryTrustStatus
}): MemoryTrustStatus {
  if (record.trustStatus !== undefined) return record.trustStatus
  if (record.reviewState === 'pending') return 'candidate'
  if (record.reviewState === 'rejected') return 'rejected'
  return 'verified'
}

/** 待审分组(PRD 技术方案 6.2)：按主体 + 域 + 优先级聚合，便于面板合并展示。 */
export interface PendingReviewGroup {
  readonly groupKey: string
  readonly subject: string
  readonly domainKey: string | null
  readonly priority: MemoryReviewPriority
  readonly count: number
  readonly keys: readonly string[]
  readonly oldestUpdatedAt: number
  readonly newestUpdatedAt: number
  readonly reasonCodes: readonly string[]
}

export function groupPendingReviews(records: readonly EntityRecord[]): readonly PendingReviewGroup[] {
  const map = new Map<string, { subject: string; domainKey: string | null; priority: MemoryReviewPriority; rows: EntityRecord[] }>()
  for (const record of records) {
    if (record.reviewState !== 'pending') continue
    const priority = record.reviewPriority ?? 'P2'
    const domainKey = record.domainKey ?? null
    const key = `${record.subject}::${domainKey ?? ''}::${priority}`
    const existing = map.get(key)
    if (existing === undefined) {
      map.set(key, { subject: record.subject, domainKey, priority, rows: [record] })
    } else {
      existing.rows.push(record)
    }
  }
  const priorityOrder: Record<MemoryReviewPriority, number> = { P0: 0, P1: 1, P2: 2 }
  return [...map.entries()].map(([groupKey, value]) => {
    const rows = value.rows
    return {
      groupKey,
      subject: value.subject,
      domainKey: value.domainKey,
      priority: value.priority,
      count: rows.length,
      keys: rows.map(row => row.key),
      oldestUpdatedAt: Math.min(...rows.map(row => row.updatedAt)),
      newestUpdatedAt: Math.max(...rows.map(row => row.updatedAt)),
      reasonCodes: [...new Set(rows.map(row => row.reasonCode ?? 'unknown'))],
    }
  }).sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || b.newestUpdatedAt - a.newestUpdatedAt)
}

/** 待审摘要(PRD 技术方案 6.2 摘要投递；面板/管理员周报消费)。 */
export interface PendingReviewDigest {
  readonly total: number
  readonly byPriority: Readonly<Record<MemoryReviewPriority, number>>
  readonly oldestUpdatedAt: number | null
  readonly oldestAgeDays: number
  readonly groups: readonly PendingReviewGroup[]
}

export function buildPendingReviewDigest(
  records: readonly EntityRecord[],
  options: { readonly now?: number } = {},
): PendingReviewDigest {
  const pending = records.filter(record => record.reviewState === 'pending')
  const now = options.now ?? Date.now()
  const byPriority = { P0: 0, P1: 0, P2: 0 }
  for (const record of pending) {
    const priority = record.reviewPriority ?? 'P2'
    byPriority[priority] += 1
  }
  const oldest = pending.length === 0 ? null : Math.min(...pending.map(record => record.updatedAt))
  return {
    total: pending.length,
    byPriority,
    oldestUpdatedAt: oldest,
    oldestAgeDays: oldest === null ? 0 : Math.max(0, Math.floor((now - oldest) / 86_400_000)),
    groups: groupPendingReviews(pending),
  }
}
