/**
 * 会话探针:把「这个会话属于谁、是什么角色、和谁同树」收成一处同步投影。
 *
 * ## 为什么单独成文件(而不是塞在 plugin.apply 里)
 * 同一组问题有**两处**要问:投递判定(相对调用方的树关系)与花名册(绝对角色/状态)。
 * 塞在 apply 里会写两遍,两遍迟早给出不同答案——而它们的答案决定「能不能发」,
 * 不一致就是越权或误拒。收成一处、只此一份实现。
 *
 * ## 为什么必须是同步的
 * 工具 `execute` 的调用方解析、`authorize` 的判定都要在**一次 SQL 写之前**完成,
 * 而 `observeSession` 是异步的。故本文件只读**已经活着**的 Agent 的 header
 * (同步可得),冷会话一律降级为「主会话 + 离线」。这个降级的后果是可接受的:
 * 冷子会话本来就不可投递(不在任何活树里),冷主会话本来也走 cold-resume。
 * 真正的冷会话回填是 P3 的批量预热(`sessionQuery.listSessions`),那里的可见性
 * 才需要异步——花名册可以异步,授权不能。
 *
 * ## 账号解析的两条腿
 * ① access 账本 `sessionOwner` → `getUserById().account`:它沿子代理父链上溯
 *   32 跳,是子会话唯一能归到账号的路;② 活 Agent 的 `header.cwd` 反推
 *   `<tenantRoot>/<account>/...` 的账号段。两条都拿不到 → undefined(fail-closed)。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  createHostPorts,
  sessionFactsOf,
  type PresencePorts,
  type SessionFacts,
} from './host.ts'
import type { PresenceRole } from './types.ts'

/** 一个会话的原始 header(冷会话可能缺席)。 */
export interface HeaderFacts {
  readonly parentSession?: string
  readonly origin?: string
  readonly agentPreset?: string
  readonly cwd?: string
  readonly createdAt?: number
}

/** `listSessions` 单条记录的 header(比 HeaderFacts 多一个 id)。 */
type ListSessionsHeader = HeaderFacts & { readonly id?: string }

/** 目标投影:目标自己的事实 + 相对调用方的树关系。 */
export interface TargetProjection {
  readonly facts: SessionFacts
  readonly sameTree: boolean
  readonly continuable: boolean
}

/** 会话探针(同步;服务面与装配方共用)。 */
export interface SessionProbe {
  readonly ports: PresencePorts
  /** 账号工作区目录(供 realm 拼库路径);账号名非法或解析不出 → undefined。 */
  workspaceDirFor(account: string): string | undefined
  /** 会话 → 账号(fail-closed)。 */
  accountOfSession(sessionId: string): string | undefined
  /** 会话 header(只从活 Agent 读;冷会话 undefined)。 */
  headerOf(sessionId: string): HeaderFacts | undefined
  /** 会话事实(角色/活跃度/树根)。 */
  factsOf(sessionId: string): SessionFacts
  /** 相对调用方的目标投影(sameTree 按两边树根比,continuable 按角色推)。 */
  targetFor(callerSessionId: string, targetSessionId: string): TargetProjection
  /**
   * 该账号下本进程可见的会话:活 Agent ∪ **已回填的冷会话**。
   *
   * 同步、只读缓存 —— 花名册可以在同步路径里用它;冷会话的发现由
   * {@link backfill} 异步预热,在这里只读结果。
   */
  knownSessions(account: string): readonly string[]
  /**
   * 异步冷会话回填:枚举 `sessionQuery.listSessions()` 的语料,把 cwd 落在
   * `<tenantRoot>/<account>/` 下、且近 `maxAgeMs` 内有活动的会话记进缓存。
   *
   * @param options.maxAgeMs - 只看这么久以内有新会话记录(0 = 全部;上限由调用方控)。
   * @returns 本轮新增的会话数(供日志/健康面)。
   */
  backfill(options?: { readonly maxAgeMs?: number }): Promise<number>
  /** 本进程当前可见的账号集合(补投定时器用)。 */
  accountsNow(): readonly string[]
  /** 从 Agent 对象取会话 id(非字符串一律空串)。 */
  sessionIdOf(value: unknown): string
}

/** 账号名合法性(拼路径前唯一断言点;与 store 的 assertAccountName 同口径)。 */
export function isSafeAccountName(account: string): boolean {
  if (account === '' || account === '.' || account === '..') return false
  return !account.includes('/') && !account.includes('\\') && !account.includes('\0')
}

/** 从对象上取字符串字段(非字符串 → undefined)。 */
function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 从 Agent 对象取 id(非字符串 → 空串)。 */
function sessionIdOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const id = (value as { readonly id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

/**
 * 构造探针。
 *
 * @param ctx - 插件上下文(服务每次现读,与 host.ts 同纪律)。
 * @param options.tenantRoot - 租户根目录(`$ETERNA_TENANT_ROOT ?? $DSH_HOME/workspaces`)。
 * @param options.now - 时钟。
 */
export function createSessionProbe(
  ctx: Context,
  options: { readonly tenantRoot: string; readonly now: () => number },
): SessionProbe {
  const ports = createHostPorts(ctx, options.now)
  const tenantRoot = options.tenantRoot

  /**
   * 会话 header:活 Agent 优先,缺字段则**逐字段**回退到已回填的冷会话缓存。
   *
   * 为什么逐字段而不是整体二选一:活 Agent 的 header 是稀疏的——刚创建的 Agent
   * 常常只有 `id`,cwd/preset 要等会话配置装载后才出现。整体二选一会出现两种
   * 都错的结果:活 header 在场但字段空 → 花名册丢了 cwd(preset 判定也跟着错);
   * 或者退回缓存 → 覆盖掉活 Agent 已经更新的字段。逐字段合并两头都对。
   */
  const headerOf = (sessionId: string): HeaderFacts | undefined => {
    const cached = coldCache.get(sessionId)?.header
    const agents = ports.agents()
    if (agents === undefined) return cached
    const raw = agents.get(sessionId)
    if (typeof raw !== 'object' || raw === null) return cached
    const header = (raw as { readonly session?: { readonly header?: unknown } }).session?.header
    if (typeof header !== 'object' || header === null) return cached
    const record = header as Record<string, unknown>
    const createdAt = record.createdAt
    const live: HeaderFacts = {
      ...stringField(record, 'parentSession') === undefined ? {} : { parentSession: stringField(record, 'parentSession') as string },
      ...stringField(record, 'origin') === undefined ? {} : { origin: stringField(record, 'origin') as string },
      ...stringField(record, 'agentPreset') === undefined ? {} : { agentPreset: stringField(record, 'agentPreset') as string },
      ...stringField(record, 'cwd') === undefined ? {} : { cwd: stringField(record, 'cwd') as string },
      ...typeof createdAt === 'number' ? { createdAt } : {},
    }
    if (cached === undefined) return live
    return { ...cached, ...live }
  }

  /** 会话事实(header 缺席 ⇒ 主会话 + 离线:唯一安全降级)。 */
  const factsOf = (sessionId: string): SessionFacts =>
    sessionFactsOf(sessionId, ports.agents(), headerOf)

  /** 账号:账本优先,其次 cwd 反推。 */
  const accountOfSession = (sessionId: string): string | undefined => {
    const ledger = ports.accessLedger()
    if (ledger !== undefined && typeof ledger.getUserById === 'function') {
      try {
        const owner = ledger.sessionOwner(sessionId)
        if (owner !== undefined) {
          const account = ledger.getUserById(owner)?.account
          if (typeof account === 'string' && account !== '') return account
        }
      } catch {
        // 账本形态异常:继续走 cwd 反推(不因一条异常丢掉整个归属判定)。
      }
    }
    const cwd = headerOf(sessionId)?.cwd
    if (cwd === undefined) return undefined
    const prefix = `${tenantRoot}/`
    if (!cwd.startsWith(prefix)) return undefined
    const first = cwd.slice(prefix.length).split('/')[0] ?? ''
    return first === '' ? undefined : first
  }

  /**
   * 冷会话缓存(账号 → 会话 id → header 摘要)。
   *
   * ## 为什么冷会话必须回填
   * 生产里绝大多数会话是冷的(只有当前在跑的那几个会话是活 Agent)。不回填时
   * 花名册恒为「只有活着的几个」,而用户问的恰恰是「另一件事是谁在做」——
   * 那件事的会话八成是冷会话或已经空闲结束。不回填等于功能在最需要的场景里失效。
   *
   * ## 为什么缓存而不是每次现查
   * `listSessions()` 是异步的、扫全库的。花名册与授权判定都在**同步路径**上
   * (工具 execute / SQL 写之前)。所以:异步预热、同步读缓存。缓存里只放
   * **header 摘要**(不带事件日志),内存占用是会话数量的线性量级。
   *
   * ## 缓存内容的可信度
   * 缓存只用于「花名册可见性 + 会话事实」,**不用于授权**:授权仍然走
   * accountOfSession(账本优先)。缓存可能略旧(最多一个回填周期),但旧的
   * header 只会让花名册少几行,不会让谁多看到谁。
   */
  const coldCache = new Map<string, { readonly header: HeaderFacts; readonly account: string; readonly seenAt: number }>()

  /**
   * 缓存条目保活窗口。
   *
   * 比回填时间窗(24h)宽一倍:一个会话可能在 24h 内没有活动但依然该在花名册里,
   * 连续两轮都见不到才淘汰。淘汰是必须的——`listSessions` 不再返回一个会话
   * 就说明它被删了或归档了,缓存不淘汰会让已删除的会话永远在花名册里。
   */
  const COLD_RETENTION_MS = 48 * 3_600_000

  /** 缓存里按账号挑会话(归属在入缓存时已判定,直接读记录值)。 */
  const coldSessionsOf = (account: string): readonly string[] => {
    const out: string[] = []
    for (const [sessionId, entry] of coldCache) {
      if (entry.account === account) out.push(sessionId)
    }
    return out
  }

  const knownSessions = (account: string): readonly string[] => {
    const agents = ports.agents()
    const live: string[] = []
    if (agents !== undefined) {
      for (const agent of agents.list()) {
        const id = sessionIdOf(agent)
        if (id !== '' && accountOfSession(id) === account) live.push(id)
      }
    }
    const cold = coldSessionsOf(account)
    if (cold.length === 0) return live
    const seen = new Set(live)
    for (const id of cold) if (!seen.has(id)) live.push(id)
    return live
  }

  /**
   * 异步回填一轮。
   *
   * 归属证据两条任一成立即收:**账本认得它**(cwd 可能在任意位置——用户可以把
   * 工作区建在租户根外),或它的 **cwd 落在本部署租户根下**。判定结果连账号一起
   * 写进缓存,花名册直接读该字段(口径同源,不会被二次过滤掉)。
   *
   * 不在结果里的会话按保活窗口淘汰(见 {@link COLD_RETENTION_MS})。
   *
   * @param options.maxAgeMs - 时间窗(缺省 24 小时;0 = 不限)。
   * @returns 新增条数。
   */
  const backfill = async (backfillOptions: { readonly maxAgeMs?: number } = {}): Promise<number> => {
    const query = ports.sessionQuery()
    if (query === undefined || typeof query.listSessions !== 'function') return 0
    const maxAgeMs = backfillOptions.maxAgeMs ?? 24 * 3_600_000
    let records: readonly { readonly header?: ListSessionsHeader }[]
    try {
      records = await query.listSessions()
    } catch {
      // 列举失败(库不可读/被锁):保留已有缓存,下一轮再试。
      return 0
    }
    const now = options.now()
    let added = 0
    /** 本轮仍然存在的会话 id:淘汰只清掉「列举里彻底消失」的条目,不误删刚过时间窗的。 */
    const present = new Set<string>()
    for (const record of records.slice(0, 500)) {
      const id = record.header?.id
      if (typeof id !== 'string' || id === '') continue
      present.add(id)
      const createdAt = record.header?.createdAt
      if (maxAgeMs > 0 && typeof createdAt === 'number' && now - createdAt > maxAgeMs) continue
      const existing = coldCache.get(id)
      if (existing !== undefined) {
        coldCache.set(id, { header: existing.header, account: existing.account, seenAt: now })
        continue
      }
      const cwd = record.header?.cwd
      // 归属一次判定、连账号一起存:入缓存时的证据(账本 or cwd 段)与
      // 花名册的选取口径必须同源,否则账本认得的会话会被 cwd 口径二次滤掉。
      const account = accountOfSession(id)
        ?? (typeof cwd === 'string' && cwd.startsWith(`${tenantRoot}/`)
          ? cwd.slice(`${tenantRoot}/`.length).split('/')[0] ?? ''
          : '')
      if (account === '') continue
      coldCache.set(id, {
        header: {
          ...typeof cwd === 'string' && cwd !== '' ? { cwd } : {},
          ...typeof record.header?.parentSession === 'string' ? { parentSession: record.header.parentSession } : {},
          ...typeof record.header?.origin === 'string' ? { origin: record.header.origin } : {},
          ...typeof record.header?.agentPreset === 'string' ? { agentPreset: record.header.agentPreset } : {},
          ...typeof createdAt === 'number' ? { createdAt } : {},
        },
        account,
        seenAt: now,
      })
      added += 1
    }
    // 淘汰:不再出现在列举结果里的条目(会话已删/归档)清出去;
    // 保活窗口比回填窗口宽,避免「恰好在窗口边界」的会话每次都被抖掉再收回来。
    for (const [id, entry] of coldCache) {
      if (present.has(id)) continue
      if (now - entry.seenAt > COLD_RETENTION_MS) coldCache.delete(id)
    }
    return added
  }

  return {
    ports,
    workspaceDirFor: account => (isSafeAccountName(account) ? `${tenantRoot}/${account}` : undefined),
    accountOfSession,
    headerOf,
    factsOf,
    targetFor: (callerSessionId, targetSessionId) => {
      const facts = factsOf(targetSessionId)
      const caller = factsOf(callerSessionId)
      const sameTree = caller.rootSessionId !== '' && caller.rootSessionId === facts.rootSessionId
      // continuable:子会话在 P1 一律视为可继续——上游 one-shot 子会话没有稳定 id,
      // 不会成为寻址目标;冷子会话本就走不到 subagents 分支(需要活调用方)。
      const continuable = facts.role === 'sub'
      return { facts, sameTree, continuable }
    },
    knownSessions,
    backfill,
    accountsNow: () => {
      const agents = ports.agents()
      if (agents === undefined) return []
      const set = new Set<string>()
      for (const agent of agents.list()) {
        const id = sessionIdOf(agent)
        if (id === '') continue
        const account = accountOfSession(id)
        if (account !== undefined) set.add(account)
      }
      // **刻意不把冷会话的账号加进来**(尽管缓存里有):补投对冷主会话走
      // cold-resume,followup 会**唤醒它跑一轮**——那是真金白银的模型开销。
      // 定时器每分钟醒一个睡着的会话,是用户没授权的花费。唤醒只该由
      // 两个有意的入口触发:发送方当场投递(presence_send 的 cold-resume),
      // 或该账号有 Agent 起来(agent/created 订阅)。
      return [...set]
    },
    sessionIdOf,
  }
}

/** 角色标签(工具结果/日志用)。 */
export function roleLabel(role: PresenceRole): string {
  return role === 'main' ? '主会话' : '子会话'
}
