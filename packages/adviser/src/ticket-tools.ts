/**
 * 工单概览工具(P4 收尾,2026-11-24)——**仅 super 形态**,base 优雅缺席。
 *
 * ## 为什么由宿主半边注册,而不是像守门那样挂在 preset 里
 * 实机定谳(2026-11-24,真实 eterna-super profile):**预设 scope 是 isolate 的**,
 * `ctx.reflect.get('tasks', false)` 在预设内恒为 `undefined`。上游
 * `agentPresetRegistry.serviceForMount` 只认「本 preset 子树自己提供的」服务,
 * 宿主根 ctx 的 `tasks` 不在其中。诊断实证:
 *
 * ```
 * [extras-DIAG] reflect=false get=false hasTools=true     ← 预设内读不到 tasks
 * 根 ctx reflect.get('tasks')=true / tasks.snapshot 是函数  ← 宿主层读得到
 * ```
 *
 * 因此工单工具必须在**宿主半边**(`host.ts` 的上下文,它能读 `tasks`)注册,并且
 * 注册到**参谋会话自己的 scope** 上——这样它才只出现在参谋的工具面里,不进主会话。
 *
 * ## 为什么是 Tier1-合规的反射读
 * `@eterna/tasks` 在 `docs/tiers.yml` 是 **Tier2**,adviser 属 Tier1:
 * **Tier1 永不 import Tier2**(31 号 §2.2 铁律 1,`packctl TIER001` CI 强制)。
 * 故只经 `ctx.reflect.get('tasks', false)` 消费 `ctx.tasks.snapshot()` 结构面
 * (access 的 `TasksSettingsFace` 同一手法:结构声明 + 不 import)。
 *
 * ## 为什么只用 snapshot()
 * `TasksWorld` 还有 `query(sql)`,但那是「给模型任意查询面」——即使有 SELECT 白名单
 * 也可能扫出别的 realm 的行。`snapshot()` 已按本栈 realm 归账(38 号 T15 SSE 快照
 * 同源),是唯一适合给参谋的读取面。
 */
import type { Context } from '@deepseek-ai/cordis'

/** `ctx.tasks` 的最小结构子集(不 import Tier2 包;字段按实际消费收窄)。 */
interface TasksFace {
  snapshot(): {
    readonly realm?: unknown
    readonly tickets?: readonly TicketFace[]
  }
}

/** 工单的最小字段集(参谋只需要「是什么、到哪一步、卡在谁那」)。 */
interface TicketFace {
  readonly id?: unknown
  readonly title?: unknown
  readonly ended?: { readonly at?: unknown; readonly outcome?: unknown } | undefined
  readonly attention?: { readonly question?: unknown } | undefined
  readonly delivery?: { readonly error?: unknown } | undefined
  readonly assignments?: readonly {
    readonly state?: unknown
    readonly report?: { readonly state?: unknown; readonly summary?: unknown } | undefined
  }[]
  readonly updatedAt?: unknown
}

/** 本工具在模型面的名字(与主会话的 `orchestrator_read` 区分,避免混淆)。 */
export const ADVISER_TICKETS_TOOL_NAME = 'adviser_tickets'

/** 返回条数上限(参谋是顾问,不需要全量工单库;翻页价值低于概览)。 */
const MAX_TICKETS = 50

/** 每个宿主 ctx 只告警一次(避免参谋多开时重复刷屏);按对象身份弱引用。 */
const warnedHostCtx = new WeakSet<object>()

/** 单条摘要长度上限(与 tasks 的 report 摘要口径一致:开头即可判断)。 */
const SUMMARY_CHARS = 400

/** 安全取串(未知值一律空串,避免把 undefined 泄进模型面)。 */
function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 截断(保留开头;参谋靠开头判断性质,不需要全文)。 */
function clip(text: string): string {
  return text.length <= SUMMARY_CHARS ? text : `${text.slice(0, SUMMARY_CHARS)}…`
}

/**
 * 推导工单阶段(照 `packages/tasks/src/core/stage.ts` 的 `ticketStage` 语义,
 * 但不 import——Tier1 不能依赖 Tier2)。**这里只做参谋视角的近似**:把原始字段
 * 归纳成一个中文短语,让模型不必自己推理状态机。
 *
 * ⚠ 与上游 `ticketStage` 的偏离:上游是权威状态机(含 `waitsForPerson` 等细节),
 * 本函数是**给模型看的摘要**。若两处口径出现分歧,以 tasks 的实现为准(它是
 * 单一事实源),本函数只需保证「不把卡点误报成正常」。
 */
function stageOf(ticket: TicketFace): string {
  if (ticket.ended !== undefined) {
    const outcome = asText(ticket.ended.outcome)
    return outcome === '' ? '已结束' : `已结束(${outcome})`
  }
  if (ticket.delivery !== undefined) return '卡点:投递失败'
  if (ticket.attention !== undefined) return '卡点:等待回答'
  const assignments = ticket.assignments ?? []
  const latest = assignments.length === 0 ? undefined : assignments[assignments.length - 1]
  const report = asText(latest?.report?.state)
  if (report === 'ready') return '待审阅'
  if (report === 'blocked') return '卡点:blocked'
  if (report === 'failed') return '卡点:failed'
  if (latest === undefined || latest.state === 'pending') return '排队中'
  if (report === 'waiting' || latest.state === 'ended') return '空闲'
  return '工作中'
}

/** 投影一条工单给模型(纯 JSON,字段可控)。 */
function projectTicket(ticket: TicketFace): Record<string, unknown> {
  const assignments = ticket.assignments ?? []
  const latest = assignments.length === 0 ? undefined : assignments[assignments.length - 1]
  const summary = asText(latest?.report?.summary)
  return {
    id: asText(ticket.id),
    title: asText(ticket.title),
    stage: stageOf(ticket),
    ...summary === '' ? {} : { latest_report: clip(summary) },
    ...ticket.attention === undefined ? {} : { question: asText(ticket.attention.question) },
    ...ticket.delivery === undefined ? {} : { delivery_error: asText(ticket.delivery.error) },
    ...asText(ticket.updatedAt) === '' ? {} : { updated_at: asText(ticket.updatedAt) },
  }
}

/** 读 tasks 服务原文;reflect 缺席/抛错返回 undefined。 */
function readTasksService(ctx: Context): unknown {
  try {
    const reflect = (ctx as unknown as { readonly reflect?: { get(name: string, strict?: boolean): unknown } }).reflect
    return reflect?.get('tasks', false)
  } catch {
    return undefined
  }
}

/** 工单工具可用性健康项(多账号聚合过渡期可观测面:避免工具静默不注册)。 */
export interface TicketToolHealthItem {
  readonly component: typeof ADVISER_TICKETS_TOOL_NAME
  readonly state: 'ready' | 'warning' | 'disabled'
  readonly detail: string
  readonly at: string
}

/**
 * 评估 `adviser_tickets` 当前可用性:
 * - `disabled`:base 形态 tasks 服务未装配(预期缺席,不告警);
 * - `warning`:tasks 服务在场但无 `snapshot()` 面(隔离② 多账号聚合形态尚未按账号投影
 *   ——工具不会注册,必须可观测而非静默);
 * - `ready`:可注册且快照可读。
 */
export function ticketToolHealth(ctx: Context): TicketToolHealthItem {
  const at = new Date().toISOString()
  const raw = readTasksService(ctx)
  if (raw === undefined || raw === null) {
    return {
      component: ADVISER_TICKETS_TOOL_NAME,
      state: 'disabled',
      detail: 'tasks 服务未装配(base 形态):adviser_tickets 不注册',
      at,
    }
  }
  const snapshot = typeof raw === 'object' ? (raw as { snapshot?: unknown }).snapshot : undefined
  if (typeof snapshot !== 'function') {
    return {
      component: ADVISER_TICKETS_TOOL_NAME,
      state: 'warning',
      detail: 'tasks 服务在场但无 snapshot 面(多账号聚合形态,尚未按账号投影):adviser_tickets 不注册',
      at,
    }
  }
  if (readTasksSnapshot(ctx) === undefined) {
    return {
      component: ADVISER_TICKETS_TOOL_NAME,
      state: 'warning',
      detail: 'tasks.snapshot() 当前不可用:adviser_tickets 不注册',
      at,
    }
  }
  return { component: ADVISER_TICKETS_TOOL_NAME, state: 'ready', detail: 'adviser_tickets 可用', at }
}

/** 读工单快照;tasks 服务缺席或形状不对时返回 undefined(优雅缺席)。 */
export function readTasksSnapshot(ctx: Context): ReturnType<TasksFace['snapshot']> | undefined {
  try {
    const raw = readTasksService(ctx)
    if (typeof raw !== 'object' || raw === null) return undefined
    const snapshot = (raw as { snapshot?: unknown }).snapshot
    if (typeof snapshot !== 'function') return undefined
    return (snapshot as () => ReturnType<TasksFace['snapshot']>).call(raw)
  } catch {
    return undefined
  }
}

/** 构造工具定义(纯数据;注册由调用方按会话做)。 */
function ticketToolDefinition(getContext: () => Context | undefined): Record<string, unknown> {
  return {
    name: ADVISER_TICKETS_TOOL_NAME,
    description:
      '读取本租户的工单概览(只读):每条工单的标题、当前阶段、最近一次报告开头、待答问题。'
      + '参谋用来了解主会话正在推进哪些事项。工单系统的完整资源语法由主会话的 orchestrator_read 提供,本工具只给概览。',
    parameters: {
      type: 'object',
      properties: {
        include_ended: {
          type: 'boolean',
          description: '是否包含已结束的工单,默认 false(只看在办的)。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TICKETS,
          description: `最多返回几条,默认 20,至多 ${MAX_TICKETS}。`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          realm: { type: 'string' },
          count: { type: 'integer' },
          total: { type: 'integer' },
          tickets: { type: 'array', items: { type: 'object' } },
        },
        required: ['ok', 'count', 'tickets'],
      },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args: unknown): Promise<unknown> => {
      const options = (typeof args === 'object' && args !== null ? args : {}) as {
        include_ended?: unknown
        limit?: unknown
      }
      const includeEnded = options.include_ended === true
      const rawLimit = typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : 20
      const limit = Math.min(Math.max(rawLimit, 1), MAX_TICKETS)

      const ctx = getContext()
      const snapshot = ctx === undefined ? undefined : readTasksSnapshot(ctx)
      if (snapshot === undefined) {
        // 运行期服务消失(宿主关停 / tasks 卸载):如实回 unavailable,不抛。
        return Promise.resolve({ ok: false, count: 0, total: 0, tickets: [], reason: '工单服务当前不可用' })
      }
      const all = snapshot.tickets ?? []
      const visible = includeEnded ? all : all.filter(ticket => ticket.ended === undefined)
      // 在办的排前面、最近更新的排前面(参谋关心「现在」)。
      const ordered = [...visible].sort((left, right) =>
        asText(right.updatedAt).localeCompare(asText(left.updatedAt)))
      return Promise.resolve({
        ok: true,
        realm: asText(snapshot.realm),
        count: Math.min(ordered.length, limit),
        total: all.length,
        tickets: ordered.slice(0, limit).map(projectTicket),
      })
    },
  }
}

/**
 * 给一个参谋会话注册工单工具。
 *
 * **必须由宿主半边调用**:预设 scope 是 isolate 的,那里读不到宿主根 ctx 的 `tasks`
 * (见本文件头注的实机实证)。rc.2 的 `ctx.tools.register(tool)` 只接受定义并按调用
 * 上下文 scope 归属,不再有 `{when}` 可见性选项:注册到**参谋 agent 的 scoped ctx**
 * (`agentCtx`) 即天然只出现在该参谋的工具面,不进主会话、也不进其它参谋。
 *
 * @param hostCtx - 宿主半边上下文(能 `reflect.get('tasks')`)。
 * @param agentCtx - 参谋 agent 的 scoped ctx(`ctx.tools.register` 落在该 scope)。
 * @param _agent - 参谋 agent(兼容既有调用签名;可见性由 `agentCtx` scope 承担)。
 * @returns disposer;tasks 缺席时返回空的(优雅缺席,不注册坏工具)。
 */
export function registerTicketTool(
  hostCtx: Context,
  agentCtx: Context,
  _agent?: { readonly id?: unknown; readonly ctx?: Context },
): () => void {
  // tasks 服务缺席(base 形态)→ 不注册(预期优雅缺席,静默)。
  // tasks 服务在场但缺 snapshot 面(多账号聚合形态尚未按账号投影)→ 工具不再注册,
  // 但必须留下可观测告警(每宿主 ctx 一次 console.warn;m-2 起这是唯一生产信号,
  // ticketToolHealth 仅被 AdviserService.health() 供测试/嵌入聚合读取,无生产端点)。
  const health = ticketToolHealth(hostCtx)
  if (health.state !== 'ready') {
    if (health.state === 'warning' && !warnedHostCtx.has(hostCtx)) {
      warnedHostCtx.add(hostCtx)
      console.warn(`[adviser] ${health.detail}`)
    }
    return () => {}
  }

  const tools = (agentCtx as unknown as {
    readonly tools?: { register(definition: unknown): () => void }
  }).tools
  if (tools === undefined || typeof tools.register !== 'function') return () => {}

  let dispose: (() => void) | undefined
  try {
    dispose = tools.register(ticketToolDefinition(() => hostCtx))
  } catch {
    // output 形状不被接受 / 同名已注册:跳过,不影响其余工具面。
    dispose = undefined
  }
  return () => {
    try { dispose?.() } catch { /* scope 已关停 */ }
  }
}
