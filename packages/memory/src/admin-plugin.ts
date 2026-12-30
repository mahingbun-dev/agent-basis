/**
 * @eterna/memory Host 半边:设置分区「记忆」与域识别 chip 的 SRC 端点。
 * (M-M3 T12-①/②/③,19 号 §5-T12;形态照抄 packages/compaction/src/admin-plugin.ts。)
 *
 * 挂载位置(2026-11-12 生产走查结论,compaction admin 同款):**宿主层 insert 行**
 * ——api-gateway 的 SRC 发现只解析宿主可达的 reflect;profile 模板里挂
 * `- id: eterna-memory-admin, name: '@eterna/memory/admin-plugin'`。
 *
 * 数据面(与引擎的耦合只有 overrides 文件 + sqlite 只读连接 + glue 会话域面):
 * - state():生效配置(overrides 文件热改键叠加基线)+ 观测统计(sqlite 只读数);
 *   写入策略档位/画像/域开关的真实生效在 glue memory-plugin(每次写入/装配现读
 *   同一 overrides 文件,热生效,compaction 文件桥同款);
 * - updateConfig():防御校验后合并写 overrides 文件(.eterna/memory.config.json);
 * - domains():domain_registry 只读清单(域浏览/域 chip 数据面);
 * - sessionDomain()/selectDomain():会话域读取与切换(写 domain_registry
 *   last_used + 会话域 override,19 号 §5-T12.3「切换=写 last_used + 当前索引域
 *   更新」)——转发 glue memory-plugin 提供的 'eternaMemorySession' 会话域面,
 *   域键合法性(必须已转正注册)由该面校验。
 *
 * 鉴权(对齐 compaction/panel 现行口径):state/updateConfig 是租户配置面,
 * admin 专属(eterna-user 流通道查 access store 必须 admin;owner Peer 放行);
 * domains/sessionDomain/selectDomain 是会话 UI 数据面(能经网关到达必已过
 * access 守卫),不另设 admin 闸——切换域只影响当前会话的索引上下文,非敏感面。
 *
 * strip-only 纪律:全文件禁用参数属性。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { LedgerStore } from '@eterna/evolve'
import {
  memoryOverridesDirForDb, memoryOverridesPathForDb, parseMemoryOverrides, readMemoryOverridesFile,
  resolveEffectiveFlags,
} from './config-bridge.ts'
import type { MemoryOverrides } from './config-bridge.ts'
import {
  accountParticipatesInDistill, DEFAULT_DISTILL_MIN_USERS, distillRootOf, readLatestDistillReport,
  resolveDistillGate,
} from './distill.ts'
import type { DistillReport } from './distill.ts'
import {
  listDistillCandidates, rejectDistillCandidate, releaseDistillCandidate,
} from './distill-curate.ts'
import type { DistillCandidateMeta } from './distill-curate.ts'

export const ETERNA_MEMORY_SERVICE_ID = 'eternaMemory'

/** 端点字符串(客户端 connection.rpc.call('/api', …) 的 endpoint 段)。 */
export const MEMORY_STATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/state`
export const MEMORY_UPDATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/updateConfig`
export const MEMORY_DOMAINS_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/domains`
export const MEMORY_SESSION_DOMAIN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/sessionDomain`
export const MEMORY_SELECT_DOMAIN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/selectDomain`
export const MEMORY_DISTILL_VIEW_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillView`
export const MEMORY_DISTILL_SET_PARTICIPATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/setDistillParticipate`
export const MEMORY_DISTILL_REPORT_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillReport`
export const MEMORY_DISTILL_ENABLE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillEnable`
export const MEMORY_DISTILL_RUN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillRun`
export const MEMORY_DISTILL_CANDIDATES_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidates`
export const MEMORY_DISTILL_RELEASE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidateRelease`
export const MEMORY_DISTILL_REJECT_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidateReject`

/** glue memory-plugin 提供的会话域面服务名(记忆包与 glue 的字面量互为真值)。 */
export const ETERNA_MEMORY_SESSION_SERVICE_ID = 'eternaMemorySession'

/** glue memory-plugin 提供的账号路由面服务名(M-T2;panel/本网关共用)。 */
export const ETERNA_MEMORY_ACCOUNTS_SERVICE_ID = 'eterna-memory-accounts'

/** glue memory-plugin 提供的蒸馏面服务名(M-M4;runNow/门/阈值,字面量互为真值)。 */
export const ETERNA_MEMORY_DISTILL_SERVICE_ID = 'eternaMemoryDistill'

/** 会话域面的结构消费面(glue wireDomainContext 增广;结构子集,鸭子一致)。 */
export interface MemorySessionDomainFace {
  /** 会话当前绑定域(bound 才返回;候选期/未解析/无域=undefined)。 */
  readonly domainOf: (sessionId: string) => string | undefined
  /** 当前域视图(供 chip 展示:自动解析/人工切换/无域)。 */
  readonly sessionDomainView: (sessionId: string) => { domainKey: string | null; overridden: boolean }
  /** 切换会话域(已注册域键;null=清除 override 回自动)。非法域键抛 RangeError。 */
  readonly overrideDomain: (sessionId: string, domainKey: string | null) => { domainKey: string | null }
  /** 已转正注册域清单(域 chip 列表;与 domain_registry 同源;sessionId 用于按账号库解析)。 */
  readonly listRegisteredDomains: (sessionId?: string) => readonly { domainKey: string; label: string }[]
}

/** 蒸馏面的结构消费面(glue 'eternaMemoryDistill' provide;M-M4,鸭子一致)。 */
export interface MemoryDistillFace {
  /** 部署门(根 overrides distillEnabled ?? config.distill.enabled ?? false)。 */
  readonly gate: () => boolean
  /** 跨用户阈值 K(报告与 UI 展示口径同源)。 */
  readonly minUsers: number
  /** 聚合间隔毫秒(UI 展示「下次自动运行」口径)。 */
  readonly intervalMs: number
  /** 手动运行(单飞守卫;结果 detail 即任务 detail,错误以 ok:false 回)。 */
  readonly runNow: () => Promise<{ ok: true; detail: string } | { ok: false; message: string }>
}

/** 账号路由面的结构消费面('eterna-memory-accounts';结构子集,鸭子一致)。 */
export interface MemoryAccountsFaceLike {
  readonly accountOfUser: (userId: number) => string | undefined
  readonly dbPathForAccount: (account: string) => string | undefined
  /** 可选:会话 → 账号(记忆网关按会话解析账号库用,如 domains(sessionId))。 */
  readonly accountOfSession?: (sessionId: string) => string | undefined
  /** 缺席可选(开通面;setDistillParticipate 用它懒开通无库账号)。 */
  readonly memoryForAccount?: (account: string) => unknown
  /**
   * 可选:账号路由当前是否生效(动态判定,与写入路径同口径)。auto 模式身份库缺席
   * 时返回 false(单库回落),此时 domains 回落部署根库才能与写入一致。
   */
  readonly routingActive?: () => boolean
  /** 可选:身份源(access users.db)当前是否可用(诊断/测试观测面)。 */
  readonly identityDbAvailable?: () => boolean
}

/** 域清单条目(domains 端点与面板域浏览共用)。 */
export interface MemoryDomainView {
  readonly domainKey: string
  readonly label: string
  readonly source: string
  /** 转正时刻(epoch ms);null=候选中(未转正域不进域 chip 列表)。 */
  readonly registered: number | null
  readonly sessionCount: number
  readonly memoryCount: number
  readonly lastUsedAt: number | null
  /** 该域待审记忆条数(域浏览「待审」列;pending 且未失效)。 */
  readonly pendingCount: number
}

export interface MemoryStateView {
  ok: true
  viewer: 'admin'
  config: {
    portraitEnabled: boolean
    domainEnabled: boolean
    writePolicy: string
  }
  stats: {
    entityCount: number
    pendingCount: number
    domainCount: number
  }
}

export interface MemoryStateError {
  ok: false
  code: 'forbidden' | 'unauthorized' | 'invalid' | 'unavailable'
  message: string
}

export interface MemoryDomainsView {
  ok: true
  domains: readonly MemoryDomainView[]
}

/** 会话域视图(sessionDomain 端点;domainKey=null=该会话无绑定域)。 */
export interface MemorySessionDomainView {
  ok: true
  domainKey: string | null
  /** 是否人工切换中(override 生效;false=自动解析)。 */
  overridden: boolean
}

export interface MemorySelectDomainView {
  ok: true
  domainKey: string | null
  overridden: boolean
}

/** distillView 端点视图(登录即可;本人参与态 + 部署门,M-M4)。 */
export interface MemoryDistillView {
  ok: true
  deploymentEnabled: boolean
  /** 本人参与态(账号 overrides distillParticipate,缺省 true=默认参与)。 */
  participate: boolean
  /** 跨用户阈值 K(face 同源;face 缺席回落库内缺省 5)。 */
  minUsers: number
}

/** distillReport 端点视图(admin;latest.json 直读,未运行过为 null)。 */
export interface MemoryDistillReportView {
  ok: true
  report: DistillReport | null
}

/** distillCandidates 端点视图(admin;quarantine 清单 join 账本状态)。 */
export interface MemoryDistillCandidatesView {
  ok: true
  candidates: readonly { readonly meta: DistillCandidateMeta; readonly ledgerStatus: string }[]
}

/** 蒸馏候选决策端点视图(release/reject 共用;回更新后的 meta)。 */
export interface MemoryDistillCandidateDecisionView {
  ok: true
  meta: DistillCandidateMeta
}

/** distillRun 端点视图(admin 手动运行;detail 即任务 detail)。 */
export interface MemoryDistillRunView {
  ok: true
  detail: string
}

/** sqlite 只读数(state 统计与域清单共用;库缺席/表缺失一律 0,不炸面板)。 */
function countQuery(db: DatabaseSync, sql: string): number {
  try {
    const row = db.prepare(sql).get() as { c?: unknown } | undefined
    return typeof row?.c === 'number' ? row.c : 0
  } catch {
    return 0
  }
}

/** 统计面:有效实体/待审/注册域三数(与 panel snapshot 同口径;pending 不算生效)。 */
export function memoryStatsOf(dbPath: string): { entityCount: number; pendingCount: number; domainCount: number } {
  if (!existsSync(dbPath)) return { entityCount: 0, pendingCount: 0, domainCount: 0 }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return { entityCount: 0, pendingCount: 0, domainCount: 0 }
  }
  try {
    const entityCount = countQuery(
      db,
      "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'",
    )
    const pendingCount = countQuery(
      db,
      "SELECT COUNT(*) AS c FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL",
    )
    // 域数 = 注册表已转正域 ∪ 记忆里出现过的域键(账号库表尚未回填时也能如实计数)
    const keys = new Set<string>()
    try {
      for (const row of db.prepare(
        'SELECT domain_key FROM domain_registry WHERE registered IS NOT NULL',
      ).all() as { domain_key?: unknown }[]) {
        if (typeof row.domain_key === 'string') keys.add(row.domain_key)
      }
    } catch { /* 无注册表(旧库/未回填):走记忆派生 */ }
    try {
      for (const row of db.prepare(
        "SELECT DISTINCT domain_key FROM memory_entity WHERE scope = 'domain' AND domain_key IS NOT NULL"
        + " AND domain_key <> 'default' AND invalid_at IS NULL",
      ).all() as { domain_key?: unknown }[]) {
        if (typeof row.domain_key === 'string') keys.add(row.domain_key)
      }
    } catch { /* 旧 schema:保持注册表计数 */ }
    return { entityCount, pendingCount, domainCount: keys.size }
  } finally {
    db.close()
  }
}

/**
 * 域清单只读投影(转正+候选全列;待审/已生效数逐域计数)。
 * 2026-12-15 修复:域注册表按账号分库后,账号库与旧库可能尚无 registry 行或表
 * ——从 memory_entity 的 domain_key 派生兜底(registered 非 null 视作已生效域),
 * memoryCount 也不再信任恒 0 的废弃列,改为按 memory_entity 现算。
 */
export function listDomainViews(dbPath: string): readonly MemoryDomainView[] {
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return []
  }
  try {
    let rows: unknown[] = []
    try {
      rows = db.prepare(
        'SELECT domain_key, label, source, registered, session_count, memory_count, last_used_at'
        + ' FROM domain_registry ORDER BY COALESCE(last_used_at, created_at) DESC, domain_key ASC',
      ).all()
    } catch {
      rows = [] // domain_registry 表缺失(旧库/未回填):允许 memory_entity 派生兜底
    }
    const pendingByDomain = new Map<string, number>()
    try {
      const pendingRows = db.prepare(
        'SELECT domain_key, COUNT(*) AS c FROM memory_entity'
        + " WHERE review_state = 'pending' AND invalid_at IS NULL AND domain_key IS NOT NULL"
        + ' GROUP BY domain_key',
      ).all() as unknown[]
      for (const row of pendingRows) {
        const record = row as { domain_key?: unknown; c?: unknown }
        if (typeof record.domain_key === 'string' && typeof record.c === 'number') {
          pendingByDomain.set(record.domain_key, record.c)
        }
      }
    } catch {
      // memory_entity 无 review_state 列(旧库):待审数留 0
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
      // 旧 schema 缺 review_state 列:liveByDomain 留空,退回 registry.memory_count
    }
    const views: MemoryDomainView[] = []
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
    // 兜底:记忆里已有但注册表尚无行的域(账号库未回填/旧库)——派生为已生效域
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
  } finally {
    db.close()
  }
}

/** 手工施加 @Remote 装饰器(panel/compaction 同款;Node 24 type-stripping 不解析装饰器糖)。 */
function applyRemoteMarker(prototype: object, method: string, name: string): void {
  const initializers: Array<() => void> = []
  const context = {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    access: { has: () => true, get: (target: object) => Reflect.get(target, method) as unknown },
    addInitializer: (fn: () => void) => { initializers.push(fn) },
  }
  const decorator = Remote(name) as (method: unknown, context: unknown) => void
  decorator(Reflect.get(prototype, method) as unknown, context)
  const receiver = Object.create(prototype) as object
  for (const initialize of initializers) initialize.call(receiver)
}

/** 网关依赖(sqlite 路径 + 会话域/蒸馏/账号面读取器;测试可注入假面)。 */
export interface MemoryGatewayDeps {
  /** memory.sqlite3 路径(统计面只读数 + overrides 文件桥同源派生,config-bridge 唯一真值)。 */
  readonly dbPath: string
  /** 会话域面(glue memory-plugin provide 'eternaMemorySession';缺席=域 UI 降级)。 */
  readonly sessionDomainFace?: () => MemorySessionDomainFace | undefined
  /** 蒸馏面(glue provide 'eternaMemoryDistill';缺席=蒸馏 UI 降级,门回落根 overrides)。 */
  readonly distillFace?: () => MemoryDistillFace | undefined
  /** 账号路由面(glue provide 'eterna-memory-accounts';缺席=本人参与面不可用)。 */
  readonly accountsFace?: () => MemoryAccountsFaceLike | undefined
  /** 蒸馏产物目录(缺省 distillRootOf();测试注临时目录)。 */
  readonly distillRoot?: string
}

function defaultSessionDomainFace(ctx: Context): () => MemorySessionDomainFace | undefined {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_SESSION_SERVICE_ID) as MemorySessionDomainFace | undefined
    } catch {
      return undefined
    }
  }
}

function defaultDistillFace(ctx: Context): () => MemoryDistillFace | undefined {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_DISTILL_SERVICE_ID) as MemoryDistillFace | undefined
    } catch {
      return undefined
    }
  }
}

function defaultAccountsFace(ctx: Context): () => MemoryAccountsFaceLike | undefined {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_ACCOUNTS_SERVICE_ID) as MemoryAccountsFaceLike | undefined
    } catch {
      return undefined
    }
  }
}

/** 设置分区「记忆」+ 域识别 chip 的 SRC 网关(Typert Remote 端点 eternaMemory/*)。 */
export class EternaMemoryGateway extends TypertRemoteService {
  private readonly deps: MemoryGatewayDeps

  constructor(ctx: Context, deps: MemoryGatewayDeps) {
    super(ctx, ETERNA_MEMORY_SERVICE_ID)
    this.deps = {
      ...deps,
      sessionDomainFace: deps.sessionDomainFace ?? defaultSessionDomainFace(ctx),
      distillFace: deps.distillFace ?? defaultDistillFace(ctx),
      accountsFace: deps.accountsFace ?? defaultAccountsFace(ctx),
    }
  }

  /**
   * overrides 文件根目录(config-bridge 唯一真值,dbPath 派生:与 deps.dbPath 的
   * memory.sqlite3 **同目录**,glue memory-plugin 热读同款函数——缺省布局两端落
   * workspace 的 .eterna/)。
   */
  private overridesRoot(): string {
    return memoryOverridesDirForDb(this.deps.dbPath)
  }

  /** overrides 文件全路径(state 读与 updateConfig 写共用)。 */
  private overridesPath(): string {
    return memoryOverridesPathForDb(this.deps.dbPath)
  }

  /** 读存量 overrides(文件缺席/损坏 fail-open 为空表——热改键回落基线,不炸端点)。 */
  private readMemoryOverrides(): MemoryOverrides {
    return readMemoryOverridesFile(this.overridesPath())
  }

  /** 管理面放行判定(compaction admin-plugin adminAllowed 同款;eterna-user 流通道须 admin)。 */
  private adminAllowed(): boolean {
    // WP3.1:调用身份双形态——rc.2/rc.5 GatewayInvocation 身份在 peer.principal。
    const invocation = (this.ctx as {
      invocation?: { principal?: { kind?: string; userId?: number }; peer?: { principal?: { kind?: string; userId?: number } } }
    } | undefined)?.invocation
    const principal = invocation?.peer?.principal ?? invocation?.principal
    if (principal === undefined || principal.kind !== 'eterna-user' || typeof principal.userId !== 'number') return true
    const reflect = this.ctx as unknown as { reflect?: { get(name: string, strict?: boolean): unknown } }
    const store = reflect.reflect?.get('eternaAccessStore', false) as { getUserById(id: number): { role?: string } | undefined } | undefined
    return store?.getUserById(principal.userId)?.role === 'admin'
  }

  /** 会话域面(defensive get;缺席/未就绪/形状不符 → undefined,端点回 unavailable)。 */
  private sessionFace(): MemorySessionDomainFace | undefined {
    const resolve = this.deps.sessionDomainFace
    if (resolve === undefined) return undefined
    try {
      return resolve()
    } catch {
      return undefined
    }
  }

  state(): MemoryStateView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    const flags = resolveEffectiveFlags(this.readMemoryOverrides())
    return {
      ok: true,
      viewer: 'admin',
      config: {
        portraitEnabled: flags.portraitEnabled,
        domainEnabled: flags.domainEnabled,
        writePolicy: flags.writePolicy,
      },
      stats: this.viewerStats(),
    }
  }

  /**
   * 运行状态统计口径(分库后修正,2026-11-18):「待你审批/已生效记忆」读**登录者
   * 本人账号库**——T12 单库时代「根库=你的库」成立,多租户分库后设置卡读根库
   * 会显示面板永远看不到的回退遗留条目(生产 0.1.16 实测 4 条 11-16 根库遗留
   * 待审 vs 面板 0)。账号面缺席/账号未开通回落部署根库(本地 TUI 单库形态,
   * 行为不变)。
   */
  private viewerStats(): { entityCount: number; pendingCount: number; domainCount: number } {
    const face = this.accountsFace()
    const userId = this.viewerIdOf()
    if (face !== undefined && userId !== undefined) {
      try {
        const account = face.accountOfUser(userId)
        const dbPath = account !== undefined ? face.dbPathForAccount(account) : undefined
        if (dbPath !== undefined) return memoryStatsOf(dbPath)
      } catch {
        // 账号面异常回落根库(与 distillView 的 face 防御同口径)
      }
    }
    return memoryStatsOf(this.deps.dbPath)
  }

  updateConfig(payload: unknown): MemoryStateView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, code: 'invalid', message: '请求体必须是对象' }
    }
    const parsed = parseMemoryOverrides(payload)
    if ('error' in parsed) {
      return { ok: false, code: 'invalid', message: parsed.error }
    }
    const merged: MemoryOverrides = { ...this.readMemoryOverrides(), ...parsed }
    try {
      mkdirSync(this.overridesRoot(), { recursive: true })
      writeFileSync(this.overridesPath(), JSON.stringify(merged))
    } catch {
      // 持久化失败则本次不生效(state 如实反映存量;compaction 同款不隐瞒)
      return { ok: false, code: 'unavailable', message: '配置写入失败(.eterna 目录不可写)' }
    }
    return this.state()
  }

  /**
   * 域清单(域 chip 菜单数据面)。2026-12-15 修复:分库后域注册表/记忆都在账号库,
   * 不再只读部署根库——payload.sessionId 经账号面解析该会话所属账号库;缺席时
   * 用当前登录者账号库兜底;本地单库形态(账号路由面缺席)才回落部署根库。
   *
   * M-3(2026-12-30):账号面存在即账号路由生效;解析不到账号库时 fail-closed
   * 返回 unavailable,绝不回落 deps.dbPath(否则非法/未知会话可读全局域元数据)。
   *
   * m-B(2026-12-30):账号面显式声明路由未生效(routingActive()===false:auto
   * 模式身份库缺席)时回落部署根库——与写入路径 sessionResolver.forSession 的
   * 单库回退同口径,不在 face 在场但路由未启用时误报 unavailable。
   */
  domains(payload?: unknown): MemoryDomainsView | MemoryStateError {
    const sessionId = optionalSessionArgOf(payload)
    const face = this.accountsFace()
    if (face === undefined) {
      return { ok: true, domains: listDomainViews(this.deps.dbPath) }
    }
    let active = true
    try {
      active = face.routingActive?.() ?? true
    } catch {
      // 路由状态判定异常时保守按路由生效处理(fail-closed,不回落根库)。
      active = true
    }
    if (!active) {
      return { ok: true, domains: listDomainViews(this.deps.dbPath) }
    }
    let dbPath: string | undefined
    if (sessionId !== null && face.accountOfSession !== undefined) {
      try {
        const account = face.accountOfSession(sessionId)
        if (account !== undefined) dbPath = face.dbPathForAccount(account)
      } catch {
        // 账号面异常:继续尝试登录者账号库;仍不可解析则下方 fail-closed
      }
    }
    if (dbPath === undefined) dbPath = this.viewerAccountDbPath()
    if (dbPath === undefined) {
      return { ok: false, code: 'unavailable', message: '账号记忆库不可解析(已启用账号路由,不回落部署根库)' }
    }
    return { ok: true, domains: listDomainViews(dbPath) }
  }

  sessionDomain(payload: unknown): MemorySessionDomainView | MemoryStateError {
    const sessionId = sessionArgOf(payload)
    if (sessionId === null) {
      return { ok: false, code: 'invalid', message: 'sessionId 必须是非空字符串' }
    }
    const face = this.sessionFace()
    if (face === undefined) {
      return { ok: false, code: 'unavailable', message: '会话域服务未挂载(eterna-memory 域识别未启用)' }
    }
    try {
      const view = face.sessionDomainView(sessionId)
      return { ok: true, domainKey: view.domainKey, overridden: view.overridden }
    } catch (error) {
      return { ok: false, code: 'unavailable', message: `会话域读取失败:${error instanceof Error ? error.message : String(error)}` }
    }
  }

  selectDomain(payload: unknown): MemorySelectDomainView | MemoryStateError {
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, code: 'invalid', message: '请求体必须是对象' }
    }
    const input = payload as Record<string, unknown>
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : null
    if (sessionId === null) {
      return { ok: false, code: 'invalid', message: 'sessionId 必须是非空字符串' }
    }
    if (input.domainKey !== null && (typeof input.domainKey !== 'string' || input.domainKey.length === 0)) {
      return { ok: false, code: 'invalid', message: 'domainKey 必须是非空字符串或 null(清除切换)' }
    }
    const face = this.sessionFace()
    if (face === undefined) {
      return { ok: false, code: 'unavailable', message: '会话域服务未挂载(eterna-memory 域识别未启用)' }
    }
    try {
      // 域键合法性(必须已注册)由面校验:非法抛 RangeError → invalid。
      face.overrideDomain(sessionId, input.domainKey)
      const view = face.sessionDomainView(sessionId)
      return { ok: true, domainKey: view.domainKey, overridden: view.overridden }
    } catch (error) {
      return { ok: false, code: 'invalid', message: error instanceof Error ? error.message : String(error) }
    }
  }

  // ---------- M-M4 全局蒸馏端点(18 号 §8 + §13 Q4 授权链) ----------

  /** 蒸馏产物目录(deps 注入优先;缺省 $DSH_HOME/memory-distill 隔离目录)。 */
  private distillRoot(): string {
    return this.deps.distillRoot ?? distillRootOf()
  }

  /** 蒸馏面(defensive get;缺席 = 门回落根 overrides、run 不可用)。 */
  private distillFace(): MemoryDistillFace | undefined {
    const resolve = this.deps.distillFace
    if (resolve === undefined) return undefined
    try {
      return resolve()
    } catch {
      return undefined
    }
  }

  /** 账号路由面(defensive get;缺席 = 本人参与面不可用)。 */
  private accountsFace(): MemoryAccountsFaceLike | undefined {
    const resolve = this.deps.accountsFace
    if (resolve === undefined) return undefined
    try {
      return resolve()
    } catch {
      return undefined
    }
  }

  /** 当前 eterna-user 的 userId(owner peer/unary 流无 userId → undefined)。 */
  private viewerIdOf(): number | undefined {
    const invocation = (this.ctx as {
      invocation?: { principal?: { kind?: string; userId?: unknown }; peer?: { principal?: { kind?: string; userId?: unknown } } }
    } | undefined)?.invocation
    const principal = invocation?.peer?.principal ?? invocation?.principal
    return principal !== undefined && principal.kind === 'eterna-user' && typeof principal.userId === 'number'
      ? principal.userId
      : undefined
  }

  /** 本人账号的 memory.sqlite3 路径(domain 列表/统计面按登录者账号路由)。 */
  private viewerAccountDbPath(): string | undefined {
    const userId = this.viewerIdOf()
    if (userId === undefined) return undefined
    const face = this.accountsFace()
    if (face === undefined) return undefined
    try {
      const account = face.accountOfUser(userId)
      return account === undefined ? undefined : face.dbPathForAccount(account)
    } catch {
      return undefined
    }
  }

  /** 本人账号目录(principal → 账号 → workspace 根;不可解析/未开通 → undefined)。 */
  private viewerAccountDir(): string | undefined {
    const dbPath = this.viewerAccountDbPath()
    return dbPath === undefined ? undefined : dirname(dirname(dbPath))
  }

  /** 本人参与态(账号 overrides;目录不可解析 = 无库不聚合,按参与展示)。 */
  private viewerParticipates(): boolean {
    const dir = this.viewerAccountDir()
    return dir === undefined ? true : accountParticipatesInDistill(dir)
  }

  /**
   * 蒸馏参与视图:登录即可(普通用户可见 opt-out,Q4「设置分区提供用户级
   * opt-out」/18 §10);部署门 = 蒸馏面 gate(face 缺席回落根 overrides 基线)。
   */
  distillView(): MemoryDistillView | MemoryStateError {
    const face = this.distillFace()
    const deploymentEnabled = face !== undefined
      ? face.gate()
      : resolveDistillGate(undefined, this.readMemoryOverrides())
    return {
      ok: true,
      deploymentEnabled,
      participate: this.viewerParticipates(),
      minUsers: face?.minUsers ?? DEFAULT_DISTILL_MIN_USERS,
    }
  }

  /**
   * 本人参与开关(登录即可;写**本人账号** overrides distillParticipate——
   * 与部署根文件分文件归属,见 config-bridge 归属纪律)。无库账号先经
   * memoryForAccount 懒开通(懒建库先 mkdir 先例),保证退出意向持久。
   */
  setDistillParticipate(payload: unknown): MemoryDistillView | MemoryStateError {
    // 参与面登录即可(普通用户可见 opt-out,Q4);owner peer/TUI 通道无 userId
    // = 本地单库形态,无「本人账号参与」语义,如实回报。
    const userId = this.viewerIdOf()
    if (userId === undefined) {
      return { ok: false, code: 'invalid', message: '当前通道无本人账号(本地单库形态无 opt-out 语义)' }
    }
    const parsed = typeof payload === 'boolean' ? payload : boolArgOf(payload)
    if (parsed === null) {
      return { ok: false, code: 'invalid', message: 'participate 必须是布尔值' }
    }
    const face = this.accountsFace()
    if (face === undefined) {
      return { ok: false, code: 'unavailable', message: '账号路由面未挂载(本地单库形态)' }
    }
    const account = face.accountOfUser(userId)
    if (account === undefined) {
      return { ok: false, code: 'invalid', message: '登录账号不在账号路由面(账号不存在)' }
    }
    try {
      // 懒开通:无库账号先开通目录(空库),opt-out 落在账号 overrides 持久。
      face.memoryForAccount?.(account)
    } catch {
      // 开通失败不阻断:若目录本就不存在,写入面下方 mkdir 兜底。
    }
    const dbPath = face.dbPathForAccount(account)
    if (dbPath === undefined) {
      return { ok: false, code: 'unavailable', message: '账号记忆目录开通失败,无法持久参与偏好' }
    }
    const overridesPath = memoryOverridesPathForDb(dbPath)
    const merged: MemoryOverrides = { ...readMemoryOverridesFile(overridesPath), distillParticipate: parsed }
    try {
      mkdirSync(memoryOverridesDirForDb(dbPath), { recursive: true })
      writeFileSync(overridesPath, JSON.stringify(merged))
    } catch {
      return { ok: false, code: 'unavailable', message: '参与偏好写入失败(账号 .eterna 目录不可写)' }
    }
    return this.distillView()
  }

  /** 蒸馏报告(admin;latest.json 直读,未运行过 report=null)。 */
  distillReport(): MemoryDistillReportView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    return { ok: true, report: readLatestDistillReport(this.distillRoot()) }
  }

  /**
   * 部署门开关(admin 授权链,Q4「开启需管理员授权 + 隐私声明」):写**部署根**
   * overrides distillEnabled 热改键(UI 两击确认+隐私声明在客户端,端点幂等)。
   */
  distillEnable(payload: unknown): MemoryStateView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    const enabled = boolArgOf(payload)
    if (enabled === null) {
      return { ok: false, code: 'invalid', message: 'enabled 必须是布尔值' }
    }
    const merged: MemoryOverrides = { ...this.readMemoryOverrides(), distillEnabled: enabled }
    try {
      mkdirSync(this.overridesRoot(), { recursive: true })
      writeFileSync(this.overridesPath(), JSON.stringify(merged))
    } catch {
      return { ok: false, code: 'unavailable', message: '部署门写入失败(.eterna 目录不可写)' }
    }
    return this.state()
  }

  /** 手动运行(admin;转发 glue 蒸馏面 runNow,单飞守卫在 face 内)。 */
  async distillRun(): Promise<MemoryDistillRunView | MemoryStateError> {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    const face = this.distillFace()
    if (face === undefined) {
      return { ok: false, code: 'unavailable', message: '蒸馏任务未挂载(整固接线未启用)' }
    }
    try {
      const outcome = await face.runNow()
      return outcome.ok ? { ok: true, detail: outcome.detail } : { ok: false, code: 'unavailable', message: outcome.message }
    } catch (error) {
      return { ok: false, code: 'unavailable', message: `蒸馏运行失败:${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** 候选清单(admin;quarantine 目录 join 账本状态,默认不含已拒绝)。 */
  distillCandidates(): MemoryDistillCandidatesView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    // LedgerStore 不自建父目录:蒸馏从未运行时产物目录缺席,开账本即炸
    //(生产 0.1.21 实测「unable to open database file」)——先建目录再开库
    //(createDistillJob 侧同款修法的端点面镜像)。
    mkdirSync(this.distillRoot(), { recursive: true })
    const ledger = new LedgerStore(join(this.distillRoot(), 'ledger.sqlite3'))
    try {
      return { ok: true, candidates: listDistillCandidates({ outputDir: this.distillRoot(), ledger }) }
    } finally {
      ledger.close()
    }
  }

  /** 候选签发(admin = SME 人审动作;探针复检 fail-closed 在 distill-curate 内)。 */
  distillCandidateRelease(payload: unknown): MemoryDistillCandidateDecisionView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    const id = candidateIdArgOf(payload)
    if (id === null) {
      return { ok: false, code: 'invalid', message: 'id 必须是非空字符串' }
    }
    const userId = this.viewerIdOf()
    const approver = this.resolveAccountName(userId) ?? 'admin'
    try {
      const meta = releaseDistillCandidate({ outputDir: this.distillRoot(), id, approver })
      return { ok: true, meta }
    } catch (error) {
      return { ok: false, code: 'invalid', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 候选拒绝(admin;账本状态不变,meta 记 decision)。 */
  distillCandidateReject(payload: unknown): MemoryDistillCandidateDecisionView | MemoryStateError {
    if (!this.adminAllowed()) {
      return { ok: false, code: 'forbidden', message: '需要管理员权限' }
    }
    const id = candidateIdArgOf(payload)
    if (id === null) {
      return { ok: false, code: 'invalid', message: 'id 必须是非空字符串' }
    }
    const userId = this.viewerIdOf()
    const operator = this.resolveAccountName(userId) ?? 'admin'
    try {
      const meta = rejectDistillCandidate({ outputDir: this.distillRoot(), id, operator })
      return { ok: true, meta }
    } catch (error) {
      return { ok: false, code: 'invalid', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** admin 账号名(签发/拒绝记录 approver;解析失败回落 'admin')。 */
  private resolveAccountName(userId: number | undefined): string | undefined {
    if (userId === undefined) return undefined
    const face = this.accountsFace()
    if (face === undefined) return undefined
    try {
      return face.accountOfUser(userId)
    } catch {
      return undefined
    }
  }
}

/** sessionDomain 载荷防御收窄({ sessionId } 命名参数形态)。 */
function sessionArgOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const input = payload as Record<string, unknown>
  return typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : null
}

/** domains 的可选 sessionId(缺省/空 = 不按会话解析,回落登录者账号库/根库)。 */
function optionalSessionArgOf(payload: unknown): string | null {
  return sessionArgOf(payload)
}

/** 布尔载荷防御收窄(裸布尔或 { enabled }/{ participate } 命名参数形态)。 */
function boolArgOf(payload: unknown): boolean | null {
  if (typeof payload === 'boolean') return payload
  if (typeof payload !== 'object' || payload === null) return null
  const input = payload as Record<string, unknown>
  if (typeof input['enabled'] === 'boolean') return input['enabled']
  if (typeof input['participate'] === 'boolean') return input['participate']
  return null
}

/** 候选 id 载荷防御收窄(裸字符串或 { id } 命名参数形态)。 */
function candidateIdArgOf(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.length > 0) return payload
  if (typeof payload !== 'object' || payload === null) return null
  const input = payload as Record<string, unknown>
  return typeof input['id'] === 'string' && input['id'].length > 0 ? input['id'] : null
}

applyRemoteMarker(EternaMemoryGateway.prototype, 'state', 'state')
applyRemoteMarker(EternaMemoryGateway.prototype, 'updateConfig', 'updateConfig')
applyRemoteMarker(EternaMemoryGateway.prototype, 'domains', 'domains')
applyRemoteMarker(EternaMemoryGateway.prototype, 'sessionDomain', 'sessionDomain')
applyRemoteMarker(EternaMemoryGateway.prototype, 'selectDomain', 'selectDomain')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillView', 'distillView')
applyRemoteMarker(EternaMemoryGateway.prototype, 'setDistillParticipate', 'setDistillParticipate')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillReport', 'distillReport')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillEnable', 'distillEnable')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillRun', 'distillRun')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillCandidates', 'distillCandidates')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillCandidateRelease', 'distillCandidateRelease')
applyRemoteMarker(EternaMemoryGateway.prototype, 'distillCandidateReject', 'distillCandidateReject')

/**
 * 插件体:宿主层挂载(compaction admin 同款)。dbPath 与 glue memory-plugin 的
 * 缺省约定一致(cwd/.eterna/memory.sqlite3),overrides 文件桥与统计面同源派生
 * (config-bridge 唯一真值)——profile patch 自定义 dbPath 时需同步部署配置;
 * 现阶段部署两者都用缺省。
 */
export const name = 'eterna-memory-admin'

export function apply(ctx: Context): () => void {
  const dbPath = join(process.cwd(), '.eterna', 'memory.sqlite3')
  const gateway = new EternaMemoryGateway(ctx, { dbPath })
  return () => {
    void gateway
  }
}
