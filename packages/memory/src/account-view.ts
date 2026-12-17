/**
 * 账号记忆视图组装(23 号 M-T2,S-6 修复):给定账号库路径,只读组装面板
 * memory 区全量视图(实体/待审/画像/域浏览/指标)——access 守卫路由消费
 * (unary 通道 principal 不带 userId,身份面在守卫;glue 的 accounts face
 * viewForAccount 调本函数)。T-D 合一(2026-11-16):本函数是记忆视图唯一
 * 真相源,panel 包 readMemory 已改为本函数的薄适配(双实现曾经漂移:
 * 旧库 review_state 缺列回落 panel 有/本函数无)——结构由
 * glue tests/memory-routing.spec 与 panel snapshot 测试双侧钉住。
 *
 * 只读纪律:DatabaseSync readOnly 打开(绝不触发迁移写);库缺席/旧 schema
 * 逐级回落(available:false / 计数 0 / 率 null),不炸面板。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parsePortraitDocument } from './portrait.ts'
import { buildMemoryMetrics, computeIndexZoneTokens, readMemoryAuditEvents } from './metrics.ts'
import type { MemoryIndexZoneTokens, MemoryMetricsReport } from './metrics.ts'

/** 组装结果(panel EternaPanelSnapshot.memory 区的同构视图;纯 JSON)。 */
export interface MemoryAccountView {
  readonly available: boolean
  readonly dbPath: string
  readonly entityCount: number
  readonly totalRows: number
  readonly recentKeys: { readonly subject: string; readonly key: string; readonly updatedAt: number }[]
  readonly entities: {
    readonly subject: string
    readonly key: string
    readonly content: string
    readonly summary: string
    readonly updatedAt: number
  }[]
  readonly pendingCount: number
  readonly pending: {
    readonly id: number
    readonly subject: string
    readonly key: string
    readonly content: string
    readonly summary: string
    readonly source: string
    readonly originSessionId: string | null
    readonly updatedAt: number
    /** 作用域(user/domain;审批分诊:user 层画像偏好重点待审)。 */
    readonly scope: string
    /** 认知类型(semantic/episodic/procedural)。 */
    readonly kind: string
    /** 置信度 0..1(低置信待审重点展示)。 */
    readonly confidence: number
    /** 域键(domain 层;无/null 为 user 层)。 */
    readonly domainKey: string | null
    readonly createdAt: number
    /** 待审优先级(PRD 路线 A:P0 安全/冲突/摘要,P1 画像,P2 域事实;旧宿主/null=未分级)。 */
    readonly reviewPriority: 'P0' | 'P1' | 'P2' | null
    /** 信任状态(candidate/provisional/...;旧宿主/null)。 */
    readonly trustStatus: string | null
    /** 路由/待审原因码(旧宿主/null)。 */
    readonly reasonCode: string | null
    /** 待审过期时刻(epoch ms;旧宿主/null)。 */
    readonly expiresAt: number | null
    /** 证据引文(逐字摘录;旧宿主/null)。 */
    readonly evidenceQuote: string | null
  }[]
  readonly portrait: {
    readonly available: boolean
    readonly version: number | null
    readonly generatedAt: string | null
    readonly sections: { readonly title: string; readonly lines: readonly string[] }[]
  }
  readonly domains: {
    readonly domainKey: string
    readonly label: string
    readonly source: string
    readonly registered: number | null
    readonly sessionCount: number
    readonly memoryCount: number
    readonly lastUsedAt: number | null
    readonly pendingCount: number
  }[]
  /** T13 指标(indexZones 收敛为恒在场 `| null`,与 panel MemoryMetricsView 同构)。 */
  readonly metrics: MemoryAccountMetrics
}

/**
 * 账号视图指标(Omit 而非交叉:MemoryMetricsReport.indexZones 可选不可空,
 * 与「恒在场 | null」直接交叉会得到不可空交集,赋 null 不合法)。
 */
export type MemoryAccountMetrics = Omit<MemoryMetricsReport, 'indexZones'> & {
  readonly indexZones: MemoryIndexZoneTokens | null
}

function emptyMetrics(): MemoryAccountMetrics {
  return {
    reviews: { approved: 0, rejected: 0, acceptanceRate: null },
    reviewLatencyMs: { count: 0, medianMs: null, maxMs: null },
    corrections: { count: 0, portraitEntries: 0, correctionRate: null },
    domainResolves: { total: 0, bound: 0, workspace: 0, merged: 0, promoted: 0, candidate: 0, none: 0 },
    indexZones: null,
  }
}

/**
 * 组装账号记忆视图(只读):库缺席/打不开 → available:false 空视图(面板显示
 * 「尚未生成」),指标区空语义(率 null ≠ 0)。
 */
export function buildMemoryAccountView(dbPath: string): MemoryAccountView {
  const available = existsSync(dbPath)
  if (!available) {
    return {
      available, dbPath, entityCount: 0, totalRows: 0, recentKeys: [], entities: [],
      pendingCount: 0, pending: [],
      portrait: { available: false, version: null, generatedAt: null, sections: [] },
      domains: [],
      metrics: emptyMetrics(),
    }
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return {
      available, dbPath, entityCount: 0, totalRows: 0, recentKeys: [], entities: [],
      pendingCount: 0, pending: [],
      portrait: { available: false, version: null, generatedAt: null, sections: [] },
      domains: [],
      metrics: emptyMetrics(),
    }
  }
  try {
    const totalRows = countOr(db, 'SELECT COUNT(*) AS c FROM memory_entity') ?? 0
    const entityCount = countOr(db, "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'")
      ?? countOr(db, 'SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL') ?? 0
    const recentKeys: { subject: string; key: string; updatedAt: number }[] = []
    const entities: MemoryAccountView['entities'] = []
    const pending: MemoryAccountView['pending'] = []
    let pendingCount = 0
    try {
      for (const row of db.prepare(
        'SELECT subject, key, updated_at FROM memory_entity WHERE invalid_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 5',
      ).all() as unknown[]) {
        const record = row as { subject?: unknown; key?: unknown; updated_at?: unknown }
        if (typeof record.subject === 'string' && typeof record.key === 'string' && typeof record.updated_at === 'number') {
          recentKeys.push({ subject: record.subject, key: record.key, updatedAt: record.updated_at })
        }
      }
      // 有效实体全量(approved;旧库无 review_state 列回落 invalid_at IS NULL 全量)
      let entityRows: unknown[]
      try {
        entityRows = db.prepare(
          'SELECT subject, key, content, summary, updated_at FROM memory_entity'
          + " WHERE invalid_at IS NULL AND review_state = 'approved'"
          + ' ORDER BY updated_at DESC, id DESC',
        ).all()
      } catch {
        // 旧 schema 缺 review_state 列:回落无评审过滤全量
        entityRows = db.prepare(
          'SELECT subject, key, content, summary, updated_at FROM memory_entity'
          + ' WHERE invalid_at IS NULL ORDER BY updated_at DESC, id DESC',
        ).all()
      }
      for (const row of entityRows) {
        const record = row as { subject?: unknown; key?: unknown; content?: unknown; summary?: unknown; updated_at?: unknown }
        if (typeof record.subject === 'string' && typeof record.key === 'string' && typeof record.content === 'string' && typeof record.updated_at === 'number') {
          entities.push({
            subject: record.subject,
            key: record.key,
            content: record.content,
            summary: typeof record.summary === 'string' ? record.summary : '',
            updatedAt: record.updated_at,
          })
        }
      }
      // 待审队列(≤200,支持多选/全选批量审批)。与 PRD 路线 A 治理同口径:
      // 只列活跃待审(排除已过期/已归档/暂缓未到期/已过 TTL),按优先级 P0→P2
      // 再 updated_at 降序;旧库无治理列时回落基础查询(兼容旧 schema)。
      const columns = tableColumnsOf(db, 'memory_entity')
      const hasGovernance = hasPendingGovernanceColumns(columns)
      const pendingFilter = activePendingWhere(hasGovernance, Date.now())
      pendingCount = countOrParams(
        db,
        `SELECT COUNT(*) AS c FROM memory_entity WHERE ${pendingFilter.sql}`,
        pendingFilter.params,
      ) ?? 0
      const baseSelect = 'id, subject, key, content, summary, source, origin_session_id, updated_at,'
        + ' scope, kind, confidence, domain_key, created_at'
      const governanceSelect = hasGovernance
        ? ', review_priority, trust_status, reason_code, expires_at, evidence_quote'
        : ''
      const pendingOrder = hasGovernance
        ? " ORDER BY CASE review_priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,"
          + ' updated_at DESC, id DESC LIMIT 200'
        : ' ORDER BY updated_at DESC, id DESC LIMIT 200'
      for (const row of db.prepare(
        `SELECT ${baseSelect}${governanceSelect} FROM memory_entity WHERE ${pendingFilter.sql}${pendingOrder}`,
      ).all(...pendingFilter.params) as unknown[]) {
        const record = row as {
          id?: unknown
          subject?: unknown
          key?: unknown
          content?: unknown
          summary?: unknown
          source?: unknown
          origin_session_id?: unknown
          updated_at?: unknown
          scope?: unknown
          kind?: unknown
          confidence?: unknown
          domain_key?: unknown
          created_at?: unknown
          review_priority?: unknown
          trust_status?: unknown
          reason_code?: unknown
          expires_at?: unknown
          evidence_quote?: unknown
        }
        if (typeof record.id === 'number' && typeof record.subject === 'string' && typeof record.key === 'string'
          && typeof record.content === 'string' && typeof record.updated_at === 'number') {
          const priority: 'P0' | 'P1' | 'P2' | null =
            record.review_priority === 'P0' || record.review_priority === 'P1' || record.review_priority === 'P2'
              ? record.review_priority
              : null
          pending.push({
            id: record.id,
            subject: record.subject,
            key: record.key,
            content: record.content,
            summary: typeof record.summary === 'string' ? record.summary : '',
            source: typeof record.source === 'string' ? record.source : 'agent',
            originSessionId: typeof record.origin_session_id === 'string' ? record.origin_session_id : null,
            updatedAt: record.updated_at,
            scope: typeof record.scope === 'string' ? record.scope : (record.subject === 'user' || record.subject.startsWith('user:') ? 'user' : 'domain'),
            kind: typeof record.kind === 'string' ? record.kind : 'semantic',
            confidence: typeof record.confidence === 'number' ? record.confidence : 0.8,
            domainKey: typeof record.domain_key === 'string' ? record.domain_key : null,
            createdAt: typeof record.created_at === 'number' ? record.created_at : record.updated_at,
            reviewPriority: priority,
            trustStatus: typeof record.trust_status === 'string' ? record.trust_status : null,
            reasonCode: typeof record.reason_code === 'string' ? record.reason_code : null,
            expiresAt: typeof record.expires_at === 'number' ? record.expires_at : null,
            evidenceQuote: typeof record.evidence_quote === 'string' ? record.evidence_quote : null,
          })
        }
      }
    } catch {
      // 旧库缺列:pending/recent 留空
    }
    const portrait = readPortraitView(join(dirname(dbPath), 'portrait.md'))
    const domains = readDomainBrowse(db)
    return {
      available,
      dbPath,
      entityCount,
      totalRows,
      recentKeys,
      entities,
      pendingCount,
      pending,
      portrait,
      domains,
      metrics: readAccountMetrics(dbPath, db),
    }
  } finally {
    db.close()
  }
}

function countOr(db: DatabaseSync, sql: string): number | undefined {
  return countOrParams(db, sql, [])
}

function countOrParams(db: DatabaseSync, sql: string, params: ReadonlyArray<number | string>): number | undefined {
  try {
    const row = db.prepare(sql).get(...params) as { c?: unknown } | undefined
    return typeof row?.c === 'number' ? row.c : undefined
  } catch {
    return undefined
  }
}

/** 表的列名集合(旧库兼容探测;表不存在返回空集)。 */
function tableColumnsOf(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown[]
    const names = new Set<string>()
    for (const row of rows) {
      const record = row as { name?: unknown }
      if (typeof record.name === 'string') names.add(record.name)
    }
    return names
  } catch {
    return new Set()
  }
}

const PENDING_GOVERNANCE_COLUMNS = [
  'trust_status', 'deferred_until', 'review_priority', 'expires_at', 'evidence_quote', 'reason_code',
] as const

function hasPendingGovernanceColumns(columns: ReadonlySet<string>): boolean {
  return PENDING_GOVERNANCE_COLUMNS.every(name => columns.has(name))
}

/** 活跃待审过滤(与 PRD 路线 A 的 countActivePending/expireDue 同口径)。 */
function activePendingWhere(hasGovernance: boolean, nowMs: number): { sql: string; params: number[] } {
  if (!hasGovernance) return { sql: "review_state = 'pending' AND invalid_at IS NULL", params: [] }
  return {
    sql: "review_state = 'pending' AND invalid_at IS NULL"
      + " AND trust_status NOT IN ('expired', 'archived')"
      + ' AND (deferred_until IS NULL OR deferred_until <= ?)'
      + ' AND (expires_at IS NULL OR expires_at > ?)',
    params: [nowMs, nowMs],
  }
}

/** 画像视图(与生成器 parsePortraitDocument 同真值;文件缺席 = available:false)。 */
function readPortraitView(portraitPath: string): MemoryAccountView['portrait'] {
  if (!existsSync(portraitPath)) return { available: false, version: null, generatedAt: null, sections: [] }
  try {
    const parsed = parsePortraitDocument(readFileSync(portraitPath, 'utf8'))
    return {
      available: parsed.sections.length > 0,
      version: parsed.version,
      generatedAt: parsed.generatedAt,
      sections: [...parsed.sections],
    }
  } catch {
    return { available: false, version: null, generatedAt: null, sections: [] }
  }
}

/**
 * 域浏览投影(registry 全量 + 每域待审/已生效计数;防御旧库缺表/缺列)。
 * 2026-12-15 修复:域注册表按账号分库后账号库可能尚未回填/旧库无表——从
 * memory_entity.domain_key 派生兜底(memoryCount 不再信任恒 0 的废弃列)。
 */
function readDomainBrowse(db: DatabaseSync): MemoryAccountView['domains'] {
  let rows: unknown[] = []
  try {
    rows = db.prepare(
      'SELECT domain_key, label, source, registered, session_count, memory_count, last_used_at'
      + ' FROM domain_registry ORDER BY (registered IS NULL), COALESCE(last_used_at, created_at) DESC, domain_key ASC',
    ).all()
  } catch {
    rows = [] // 账号库无 domain_registry 表(旧库/未回填):走记忆派生兜底
  }
  const pendingByDomain = new Map<string, number>()
  try {
    const filter = activePendingWhere(hasPendingGovernanceColumns(tableColumnsOf(db, 'memory_entity')), Date.now())
    for (const row of db.prepare(
      'SELECT domain_key, COUNT(*) AS c FROM memory_entity'
      + ` WHERE ${filter.sql} AND domain_key IS NOT NULL`
      + ' GROUP BY domain_key',
    ).all(...filter.params) as unknown[]) {
      const record = row as { domain_key?: unknown; c?: unknown }
      if (typeof record.domain_key === 'string' && typeof record.c === 'number') {
        pendingByDomain.set(record.domain_key, record.c)
      }
    }
  } catch {
    // 旧库无 review_state 列:待审数留 0
  }
  const liveByDomain = new Map<string, number>()
  const sessionsByDomain = new Map<string, number>()
  const lastAtByDomain = new Map<string, number>()
  try {
    for (const row of db.prepare(`
      SELECT domain_key, COUNT(*) AS c, COUNT(DISTINCT origin_session_id) AS sessions, MAX(updated_at) AS last_at
      FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'
      AND scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default' GROUP BY domain_key
    `).all()) {
      const record = row as { domain_key?: unknown; c?: unknown; sessions?: unknown; last_at?: unknown }
      if (typeof record.domain_key !== 'string') continue
      if (typeof record.c === 'number') liveByDomain.set(record.domain_key, record.c)
      if (typeof record.sessions === 'number') sessionsByDomain.set(record.domain_key, record.sessions)
      if (typeof record.last_at === 'number') lastAtByDomain.set(record.domain_key, record.last_at)
    }
  } catch {
    // 旧 schema:liveByDomain 留空,退回 registry.memory_count
  }
  const views: MemoryAccountView['domains'] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const record = row as {
      domain_key?: unknown
      label?: unknown
      source?: unknown
      registered?: unknown
      session_count?: unknown
      memory_count?: unknown
      last_used_at?: unknown
    }
    if (typeof record.domain_key !== 'string' || typeof record.label !== 'string') continue
    seen.add(record.domain_key)
    const rawMemoryCount = typeof record.memory_count === 'number' ? record.memory_count : 0
    views.push({
      domainKey: record.domain_key,
      label: record.label,
      source: typeof record.source === 'string' ? record.source : 'free',
      registered: typeof record.registered === 'number' ? record.registered : null,
      sessionCount: typeof record.session_count === 'number' ? record.session_count : 0,
      memoryCount: liveByDomain.get(record.domain_key) ?? rawMemoryCount,
      lastUsedAt: typeof record.last_used_at === 'number'
        ? record.last_used_at
        : (lastAtByDomain.get(record.domain_key) ?? null),
      pendingCount: pendingByDomain.get(record.domain_key) ?? 0,
    })
  }
  let derivedRows: Record<string, unknown>[] = []
  try {
    derivedRows = db.prepare(`
      SELECT domain_key, MIN(created_at) AS first_at, MAX(updated_at) AS last_at
      FROM memory_entity WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default'
      AND invalid_at IS NULL GROUP BY domain_key
    `).all()
  } catch {
    derivedRows = []
  }
  for (const row of derivedRows) {
    const key = typeof row['domain_key'] === 'string' ? row['domain_key'] : ''
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    const lastAt = typeof row['last_at'] === 'number' ? row['last_at'] : null
    views.push({
      domainKey: key,
      label: key,
      source: 'free',
      registered: lastAt ?? 1,
      sessionCount: sessionsByDomain.get(key) ?? 0,
      memoryCount: liveByDomain.get(key) ?? 0,
      lastUsedAt: lastAt,
      pendingCount: pendingByDomain.get(key) ?? 0,
    })
  }
  views.sort((a, b) => {
    if ((a.registered === null) !== (b.registered === null)) return a.registered === null ? 1 : -1
    const left = a.lastUsedAt ?? a.registered ?? 0
    const right = b.lastUsedAt ?? b.registered ?? 0
    if (left !== right) return right - left
    return a.domainKey < b.domainKey ? -1 : a.domainKey > b.domainKey ? 1 : 0
  })
  return views
}

/**
 * T13 在线指标(审计账本四项 + 现算注入):分母 portraitEntries = user 层
 * approved semantic live 行数(画像事实源口径);indexZones 按当前库只读现算
 * (最近使用域 + 库同目录 portrait.md)。账本路径与库同目录(audit.ts 约定)。
 */
function readAccountMetrics(dbPath: string, db: DatabaseSync): MemoryAccountMetrics {
  const portraitEntries = countOr(
    db,
    "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'"
      + " AND scope = 'user' AND kind = 'semantic'",
  ) ?? countOr(
    db,
    "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'",
  ) ?? 0
  const indexZones = computeIndexZoneTokens(dbPath)
  const report = buildMemoryMetrics(readMemoryAuditEvents(join(dirname(dbPath), 'memory-audit.jsonl')), {
    portraitEntries,
    ...(indexZones !== null ? { indexZones } : {}),
  })
  return {
    reviews: report.reviews,
    reviewLatencyMs: report.reviewLatencyMs,
    corrections: report.corrections,
    domainResolves: report.domainResolves,
    indexZones: report.indexZones ?? null,
  }
}
