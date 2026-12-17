/**
 * 快照组装:从宿主侧活状态读只读投影。
 * - governance:优先 ctx.governance 服务(glue governance-plugin),缺席时解析同一规则文件;
 *   审计读 .eterna/audit-YYYYMMDD.jsonl 按日轮转文件 + 旧版单文件 .eterna/audit.jsonl
 *   (@eterna/audit 未装载且 glue 未接审计投影时文件不存在 = 0 条)。
 * - memory:@eterna/memory buildMemoryAccountView(T-D 合一后的唯一真相源,只读);
 *   knowledge:node:sqlite 只读打开 glue 约定库路径(@eterna/knowledge wiki 存储契约)。
 * - @event 工具:CTX tools 注册表活过滤 + hitl.yaml 风险档(packs/event-planning/hitl.yaml)。
 * - 可观测:官方 `ctx.sessionQuery` listSessions/readSession 事件折叠(WP2.7 默认);
 *   服务缺席或 ETERNA_SESSION_SOURCE=legacy 时回退 ~/.dsh/sessions 盘面日志直读。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RuleEngine } from '@eterna/governance'
import { buildMemoryAccountView } from '@eterna/memory'
import type { Context } from '@deepseek-ai/cordis'
import type {
  EternaPanelSnapshot, GovernanceSnapshot, KnowledgeSnapshot,
  MemorySnapshot, ObservabilitySnapshot, ToolCard,
} from './types.ts'
import { readRecentSessionUsage, readRecentSessionUsageFromOfficial } from './session-logs.ts'
import { resolveSessionSource } from './session-source.ts'

/** @event/pack 模型面工具全集(packs/event-planning/plugin.ts ctx.tools.register 名单)。 */
const EVENT_TOOLS: readonly string[] = [
  'budget_calc',
  'schedule_conflict_check',
  'template_search',
  'venue_search',
  'budget_change',
  'pay_deposit',
  'send_email',
  'transfer_money',
  'sign_contract',
  'vendor_award',
]

/** hitl.yaml 风险档(packs/event-planning/hitl.yaml 的 tools 通配;R3=资金/法务/定标/预算变更)。 */
export function riskOfTool(name: string): 'R0' | 'R1' | 'R2' | 'R3' {
  if (/^(pay_|sign_|transfer_)/.test(name) || name === 'vendor_award' || name === 'budget_change') return 'R3'
  if (/^(send_|submit_|publish_)/.test(name)) return 'R2'
  if (/^(write_|draft_)/.test(name)) return 'R1'
  return 'R0'
}

/** glue governance-plugin 在 ctx 上的服务形状(最小结构子集)。 */
interface GovernanceWorldLike {
  readonly rules?: { readonly policy?: { readonly rules?: readonly unknown[] }; readonly toString?: () => string }
}

function readGovernance(ctx: Context, cwd: string, rulesPath: string): GovernanceSnapshot {
  const world = ctx.get('governance') as GovernanceWorldLike | undefined
  let ruleCount = 0
  let ruleSource = '未配置(.eterna/governance.rules.yml 不存在且 governance 服务未挂载)'
  if (world?.rules?.policy?.rules !== undefined) {
    ruleCount = world.rules.policy.rules.length
    ruleSource = 'ctx.governance 服务(glue governance-plugin 活实例)'
  } else if (existsSync(rulesPath)) {
    try {
      ruleCount = RuleEngine.parse(readFileSync(rulesPath, 'utf8'), rulesPath).policy.rules.length
      ruleSource = rulesPath
    } catch {
      ruleSource = `${rulesPath}(解析失败,按 0 计)`
    }
  }
  // 审计读数:@eterna/audit 按日轮转 .eterna/audit-YYYYMMDD.jsonl(DailyFileAuditSink 约定)
  // + 旧版单文件 .eterna/audit.jsonl(FileAuditSink/glue 旧约定),全部非空行合计。
  // audit 插件未装载且 glue 未接审计投影时这些文件不存在 = 0 条(panel 既有口径)。
  const auditDir = join(cwd, '.eterna')
  let auditEntries = 0
  let auditSource: string | null = null
  const auditFiles = existsSync(auditDir)
    ? readdirSync(auditDir).filter(name => /^audit-\d{8}\.jsonl$/.test(name) || name === 'audit.jsonl').sort()
    : []
  for (const name of auditFiles) {
    try {
      auditEntries += readFileSync(join(auditDir, name), 'utf8').split('\n').filter(line => line.trim().length > 0).length
    } catch {
      // 单文件读不了(权限/并发重写)按 0 计,不影响其余文件
    }
  }
  if (auditFiles.length === 1) {
    auditSource = join(auditDir, auditFiles[0] ?? '')
  } else if (auditFiles.length > 1) {
    auditSource = auditDir
  }
  return { mounted: world?.rules !== undefined, ruleCount, ruleSource, auditEntries, auditSource }
}

function queryCount(db: DatabaseSync, sql: string): number | undefined {
  try {
    const row = db.prepare(sql).get() as { c?: unknown } | undefined
    return typeof row?.c === 'number' ? row.c : undefined
  } catch {
    return undefined
  }
}

/**
 * 记忆区快照(T-D 合一,2026-11-16):唯一真相源在 @eterna/memory 的
 * buildMemoryAccountView(账号路由 viewForAccount 消费同一函数)——panel
 * 原自带一份同构实现,两者曾漂移(旧库 review_state 缺列回落 panel 有/
 * account-view 无),此为合并根因。本函数仅保留「缺省路径解析」语义。
 */
function readMemory(dbPath: string): MemorySnapshot {
  return buildMemoryAccountView(dbPath)
}

function readKnowledge(dbPath: string): KnowledgeSnapshot {
  const available = existsSync(dbPath)
  if (!available) {
    return {
      available, dbPath, wikiDocCount: 0, proposalCount: 0,
      weknora: { status: 'not-mounted', detail: 'glue knowledge-plugin 仅装配 wiki-local 后端' },
    }
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return {
      available, dbPath, wikiDocCount: 0, proposalCount: 0,
      weknora: { status: 'not-mounted', detail: 'glue knowledge-plugin 仅装配 wiki-local 后端' },
    }
  }
  try {
    const wikiDocCount = queryCount(db, 'SELECT COUNT(*) AS c FROM pages') ?? 0
    const proposalCount = queryCount(db, 'SELECT COUNT(*) AS c FROM proposals') ?? 0
    return {
      available, dbPath, wikiDocCount, proposalCount,
      weknora: { status: 'not-mounted', detail: 'glue knowledge-plugin 仅装配 wiki-local 后端(WeKnora 需 enabled+baseUrl+token,见 @eterna/knowledge weknora.ts)' },
    }
  } finally {
    db.close()
  }
}

interface ToolDefinitionLike {
  readonly name?: unknown
  readonly description?: unknown
}

function readEventTools(ctx: Context): readonly ToolCard[] {
  // rc.2 已移除 ToolsService.definitions()，查询面改为 get/getAll(scope?)；无作用域
  // 视图列出全部已注册定义（目录用途）。缺失/异常一律降级为空表。
  const tools = ctx.get('tools') as { getAll?: (scope?: unknown) => readonly ToolDefinitionLike[] } | undefined
  if (tools?.getAll === undefined) return []
  let definitions: readonly ToolDefinitionLike[]
  try {
    definitions = tools.getAll()
  } catch {
    return []
  }
  const byName = new Map<string, ToolDefinitionLike>()
  for (const definition of definitions) {
    if (typeof definition.name === 'string') byName.set(definition.name, definition)
  }
  const cards: ToolCard[] = []
  for (const name of EVENT_TOOLS) {
    const definition = byName.get(name)
    if (definition === undefined) continue
    const risk = riskOfTool(name)
    const description = typeof definition.description === 'string' ? definition.description : ''
    cards.push({ name, risk, r3: risk === 'R3', summary: description.split('\n')[0] ?? '' })
  }
  return cards
}

function readObservability(sessionsRoot?: string, scope: BuildSnapshotScope = {}): ObservabilitySnapshot {
  const home = process.env.DSH_HOME
  const root = sessionsRoot ?? join(home ?? join(homedir(), '.dsh'), 'sessions')
  // 归属过滤(多租户):先按扩大读窗取最近日志再过滤再截断——保证「本人最近 5 条」
  // 语义,而不是「全局最近 5 条 ∩ 本人」(后者在他账号活跃时会显示空)。
  const filter = scope.sessionFilter
  const sessions = filter === undefined
    ? readRecentSessionUsage(root)
    : readRecentSessionUsage(root, OWN_SESSION_SCAN_LIMIT)
      .filter(card => filter(card.id))
      .slice(0, RECENT_SESSION_LIMIT)
  if (sessions.length === 0) {
    return { sessions: [], note: '未读到可用会话用量(无可用会话或均无 usage 事件)' }
  }
  return { sessions }
}

/**
 * WP2.7 可观测读面(官方优先):sessionQuery 在场走官方事件源;归属过滤在
 * listSessions 结果上按 id 读取前应用(不读他人会话事件);服务缺席/显式
 * legacy 回退旧盘面直读(保留原 24 条扩大读窗语义)。
 */
async function readObservabilityAsync(
  ctx: Context,
  sessionsRoot?: string,
  scope: BuildSnapshotScope = {},
): Promise<ObservabilitySnapshot> {
  const source = resolveSessionSource(ctx)
  if (source.mode !== 'official' || source.query === undefined) {
    return readObservability(sessionsRoot, scope)
  }
  const filter = scope.sessionFilter
  const sessions = await readRecentSessionUsageFromOfficial(source.query, {
    limit: RECENT_SESSION_LIMIT,
    ...(filter !== undefined && { filter }),
  })
  if (sessions.length === 0) {
    return { sessions: [], note: '未读到可用会话用量(无可用会话或均无 usage 事件)' }
  }
  return { sessions }
}

/** 本人会话展示条数(与 session-logs.ts RECENT_SESSION_LIMIT 同口径)。 */
const RECENT_SESSION_LIMIT = 5

/** 归属过滤时的扫描窗(过滤后取前 5,20+ 窗口避免多账号环境下自见为空)。 */
const OWN_SESSION_SCAN_LIMIT = 24

/** 多租户调用者作用域(由 host 网关按 principal 组装;缺省=全局视角,零行为变化)。 */
export interface BuildSnapshotScope {
  /** 记忆区覆盖:非 admin 调用者=本人账号库视图(缺省读全局库;账号不可解析时传空态)。 */
  readonly memory?: MemorySnapshot
  /** 知识库快照覆盖:非 admin 调用者传本人账号分库状态(缺省读全局库)。 */
  readonly knowledge?: KnowledgeSnapshot
  /** 会话用量归属过滤:非 admin 调用者传本人会话判定(缺省=全局)。 */
  readonly sessionFilter?: (sessionDirName: string) => boolean
}

/**
 * 账号记忆库不可解析时的 fail-closed 空态(多租户):available=false 的空视图,
 * 明示不可用——**绝不回落全局库**(全局库=跨账号泄露面)。
 */
export function unavailableMemorySnapshot(): MemorySnapshot {
  return buildMemoryAccountView(join('(账号记忆库不可用)', 'memory.sqlite3'))
}

/** 会话 id 归一(归属账本与日志目录名都可能带/不带 `session-` 前缀)。 */
export function normalizeSessionId(id: string): string {
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

/** 知识库账号状态面(glue knowledge-plugin provide 的结构子集)。 */
interface KnowledgeAccountsFaceLike {
  statusForAccount(account: string): {
    readonly account: string
    readonly available: boolean
    readonly dbPath: string
    readonly wikiDocCount: number
    readonly proposalCount: number
  } | undefined
}

/**
 * 账号知识库快照(非 admin 视图;face/账号目录缺席 → fail-closed 空态)。
 * 不读全局库——全局知识库是管理员视角,出现在普通用户面板即跨账号信息泄露。
 */
export function knowledgeSnapshotForAccount(ctx: Context, account: string | undefined): KnowledgeSnapshot {
  const weknora = {
    status: 'not-mounted' as const,
    detail: '账号知识库仅装配 wiki-local 后端(WeKnora 为全局基础设施,不对普通账号开放)',
  }
  if (account === undefined) {
    return {
      available: false, dbPath: '(账号知识库不可用)', wikiDocCount: 0, proposalCount: 0,
      weknora: { status: 'error', detail: '账号知识库路由面缺席(多租户 fail-closed):未展示任何知识库数据' },
    }
  }
  const face = ctx.get('eterna-knowledge-accounts') as KnowledgeAccountsFaceLike | undefined
  const status = face?.statusForAccount(account)
  if (status === undefined) {
    return { available: false, dbPath: `(账号 ${account} 知识库未开通)`, wikiDocCount: 0, proposalCount: 0, weknora }
  }
  return {
    available: status.available,
    dbPath: status.dbPath,
    wikiDocCount: status.wikiDocCount,
    proposalCount: status.proposalCount,
    weknora,
  }
}

/** 登录身份作用域(access 守卫 /api/eternaPanel/snapshot 组装;身份在守卫 cookie)。 */
export interface ScopedSnapshotIdentity {
  readonly account: string
  readonly admin: boolean
  /** 守卫按 access 归属账本(sessionsOfOwner)解析出的本人会话 id(scoped 模式用)。 */
  readonly ownedSessionIds: readonly string[]
}

/**
 * 按登录身份组装快照(2026-11-17,unary principal 恒 owner 的守卫协同版):
 * - admin:全局视野(知识库/会话全局;记忆=本人账号库,与既有口径一致);
 * - 普通账号:记忆=本人账号库视图(不可解析 → fail-closed 空态)、知识库=本人分库、
 *   会话历史=仅本人会话。任何分支都不向普通账号返回全局记忆/知识库/他人会话。
 */
export function buildSnapshotForIdentity(
  ctx: Context,
  identity: ScopedSnapshotIdentity,
  sessionsRoot?: string,
): EternaPanelSnapshot {
  if (identity.admin) {
    const accounts = ctx.get('eterna-memory-accounts') as { dbPathForAccount?(account: string): string | undefined } | undefined
    return buildSnapshot(ctx, undefined, sessionsRoot, accounts?.dbPathForAccount?.(identity.account))
  }
  const accounts = ctx.get('eterna-memory-accounts') as { viewForAccount?(account: string): MemorySnapshot | undefined } | undefined
  const memory = accounts?.viewForAccount?.(identity.account) ?? unavailableMemorySnapshot()
  const owned = new Set(identity.ownedSessionIds.map(normalizeSessionId))
  return buildSnapshot(ctx, undefined, sessionsRoot, undefined, {
    memory,
    knowledge: knowledgeSnapshotForAccount(ctx, identity.account),
    sessionFilter: (sessionDirName: string) => owned.has(normalizeSessionId(sessionDirName)),
  })
}

/** buildSnapshotForIdentity 的官方数据源版本(守卫身份通道运行时入口)。 */
export async function buildSnapshotForIdentityAsync(
  ctx: Context,
  identity: ScopedSnapshotIdentity,
  sessionsRoot?: string,
): Promise<EternaPanelSnapshot> {
  if (identity.admin) {
    const accounts = ctx.get('eterna-memory-accounts') as { dbPathForAccount?(account: string): string | undefined } | undefined
    return buildSnapshotAsync(ctx, undefined, sessionsRoot, accounts?.dbPathForAccount?.(identity.account))
  }
  const accounts = ctx.get('eterna-memory-accounts') as { viewForAccount?(account: string): MemorySnapshot | undefined } | undefined
  const memory = accounts?.viewForAccount?.(identity.account) ?? unavailableMemorySnapshot()
  const owned = new Set(identity.ownedSessionIds.map(normalizeSessionId))
  return buildSnapshotAsync(ctx, undefined, sessionsRoot, undefined, {
    memory,
    knowledge: knowledgeSnapshotForAccount(ctx, identity.account),
    sessionFilter: (sessionDirName: string) => owned.has(normalizeSessionId(sessionDirName)),
  })
}

/** 组装完整快照的同步主体(observability 由调用方给定,其余区块同步读取)。 */
function assembleSnapshot(
  ctx: Context,
  cwd: string,
  memoryDbPath: string | undefined,
  scope: BuildSnapshotScope,
  observability: ObservabilitySnapshot,
): EternaPanelSnapshot {
  const rulesPath = join(cwd, '.eterna', 'governance.rules.yml')
  return {
    generatedAt: new Date().toISOString(),
    workspace: cwd,
    governance: readGovernance(ctx, cwd, rulesPath),
    memory: scope.memory ?? readMemory(memoryDbPath ?? join(cwd, '.eterna', 'memory.sqlite3')),
    knowledge: scope.knowledge ?? readKnowledge(join(cwd, '.eterna', 'knowledge.sqlite3')),
    tools: readEventTools(ctx),
    observability,
  }
}

/** 组装完整快照(旧同步入口:盘面直读可观测,保留给校验/测试与显式 legacy 路径)。 */
export function buildSnapshot(
  ctx: Context,
  cwd = process.cwd(),
  sessionsRoot?: string,
  memoryDbPath?: string,
  scope: BuildSnapshotScope = {},
): EternaPanelSnapshot {
  return assembleSnapshot(ctx, cwd, memoryDbPath, scope, readObservability(sessionsRoot, scope))
}

/** 组装完整快照(WP2.7 运行时入口:官方 sessionQuery 优先,服务缺席自动回退旧直读)。 */
export async function buildSnapshotAsync(
  ctx: Context,
  cwd = process.cwd(),
  sessionsRoot?: string,
  memoryDbPath?: string,
  scope: BuildSnapshotScope = {},
): Promise<EternaPanelSnapshot> {
  const observability = await readObservabilityAsync(ctx, sessionsRoot, scope)
  return assembleSnapshot(ctx, cwd, memoryDbPath, scope, observability)
}
