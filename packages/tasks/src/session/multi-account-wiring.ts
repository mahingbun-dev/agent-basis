/**
 * 多账号装配编排——单次注册的工具面 / webchat 入口 / [active-tickets] section 按会话分派
 * (60 号 §5.2 约束 2 的装配实现;WP1-b)。
 *
 * ## 三件事,每件都只做一次
 * 1. **orchestrator 工具面**:模板(名字/描述/schema)来自 `orchestratorTools`,与账号无关;
 *    每次 execute 经 `TasksHub.forSession(agent.session)` 取该账号 runtime,再取该 runtime
 *    现建的内层同名工具执行(`routedTool`)。宿主层注册 14 个名字,与账号数无关。
 * 2. **webchat 入口**:监听所有会话事件,只放行「某账号的 orchestrator 主会话」× 用户亲口
 *    消息,归一化后进**该账号**的 Engine(§5.2 约束 2「执行时按 agent.session 动态解析」)。
 * 3. **[active-tickets] section**:宿主 systemPrompt 只注册一次,文本按装配主体(agent)解析
 *    到账号 runtime 的清单——每账号自己的清单,不跨账号泄露工单标题。
 *
 * ## 为什么不在装配期枚举账号
 * 账号是运行期事实(登录开通/删除),boot 时不可知。工具/section 的注册面必须与账号数
 * 解耦;账号的创建发生在首次使用(`AccountRuntimeManager.forAccount` 并发共享)。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ActorRef } from '../core/index.ts'
import { orchestratorTools, type OrchestratorToolsHost } from '../tools/orchestrator.ts'
import type { Tool } from '../tools/tool.ts'
import { ticketOfSession } from '../executor/dsh.ts'
import type { ActiveTicketsSection } from './sections.ts'
import { AccountRouteToolError, routedTool, sessionIdOfAgent } from './account-router.ts'
import { agentIdOf } from '../tools/scoped.ts'
import type { TasksHub } from './tasks-hub.ts'
import type { AccountRuntimePort } from './tasks-hub.ts'
import { WEBSCHAT_SOURCE, normalizeWebchatTrigger } from '../sources/webchat.ts'

/** 多账号 runtime 的最小形状(生产为 TasksRuntime;测试用桩)。 */
export interface MultiAccountRuntimePort extends AccountRuntimePort {
  readonly engine: { receive(trigger: ReturnType<typeof normalizeWebchatTrigger>): 'stored' | 'duplicate' | 'filtered' }
  readonly activeTickets: ActiveTicketsSection
  pass(): void
  readonly board: { claim(name: string, entry: { state: 'ready'; detail: string; at: string }): unknown }
}

/** 一个账号的 orchestrator 工具宿主(account 由装配面按 runtime 构造)。 */
export type RuntimeHostOf<Runtime> = (runtime: Runtime) => OrchestratorToolsHost

/**
 * 单次注册的 orchestrator 工具面(14 个名字,与账号数无关)。
 *
 * - 模板取自 `orchestratorTools(unavailable)`:模板 host 的任何方法被调用都会抛错——
 *   模板只贡献 name/description/schema,execute 永远走内层(真 host);
 * - 内层工具按 (runtime, name) 缓存(WeakMap):同一账号的热路径不重复构造 14 个闭包;
 * - 账号解析失败抛 {@link AccountRouteToolError},装配面映射成可行动文案。
 */
export function routedOrchestratorTools<Runtime extends MultiAccountRuntimePort>(
  hub: TasksHub<Runtime>,
  hostOf: RuntimeHostOf<Runtime>,
): Tool[] {
  const cache = new WeakMap<Runtime, Map<string, Tool>>()
  const unavailable = new Proxy({}, {
    get: (_target, property): never => {
      throw new Error(`模板宿主不可执行(${String(property)}):路由工具只借用 name/description/schema`)
    },
  }) as OrchestratorToolsHost
  const templates = orchestratorTools(unavailable)
  const innerOf = (runtime: Runtime, name: string): Tool => {
    let tools = cache.get(runtime)
    if (tools === undefined) { tools = new Map(); cache.set(runtime, tools) }
    const cached = tools.get(name)
    if (cached !== undefined) return cached
    const built = orchestratorTools(hostOf(runtime)).find(candidate => candidate.name === name)
    if (built === undefined) throw new Error(`工具 ${name} 不在 orchestrator 工具面(装配不一致)`)
    tools.set(name, built)
    return built
  }
  return templates.map(template => routedTool(template, async (agent) => {
    const sessionId = sessionIdOfAgent(agent)
    if (sessionId === undefined) throw new AccountRouteToolError({ code: 'anonymous' })
    const route = await hub.forSession(sessionId)
    if (!route.ok) throw new AccountRouteToolError(route.failure)
    return innerOf(route.runtime, template.name)
  }))
}

/**
 * 工具在给定会话上的可见性(角色分面;§5.2 约束 2「worker 会话不见主会话工具」)。
 *
 * - worker 会话(`worker-<realm>\0<ticketId>`)只见 shareRead 面(共享 read 双模);
 * - 某账号的 orchestrator 主会话见全部;
 * - 其余会话(匿名/宿主内部)一律不见(fail-closed——多账号下不再有「缺 masterId 就
 *   退回非 worker 会话」的宽松基线:那会让陌生会话看到全部路由工具)。
 */
export function toolVisibleOn<Runtime extends AccountRuntimePort>(hub: TasksHub<Runtime>,
  kind: { readonly shareRead: boolean }): (agent: unknown) => boolean {
  return (agent) => {
    const id = agentIdOf(agent)
    if (id === undefined) return false
    if (kind.shareRead && ticketOfSession(id) !== undefined) return true
    return hub.isMasterSession(id)
  }
}

/** webchat 入口的宿主依赖(多账号形态:一次安装、逐事件分派)。 */
export interface MultiAccountWebchatHost<Runtime extends MultiAccountRuntimePort> {
  readonly hub: TasksHub<Runtime>
  /** 该账号 webchat 消息的发送者(缺省 `{source:'webchat', id: realm}`)。 */
  readonly actorFor?: (realm: string) => ActorRef
  readonly now?: () => number
  /** 一条 Trigger 入引擎后的回调(排一轮该账号的 pass)。 */
  readonly onStored?: (realm: string) => void
  /** 处理失败(装配面写健康项;不外溢宿主事件总线)。 */
  readonly onError?: (realm: string, error: unknown) => void
}

/**
 * 多账号 webchat 入口(§5.2 约束 2 的会话面;替代单账号的 `WebchatDelegationEntry`)。
 *
 * 判据与单账号版逐条同构,只把「唯一 masterId」换成「任一账号的 master」:
 * 会话是某账号主会话 × `user/message` × `source.kind === 'user'` × 有文本 × 有主人。
 * 分派到该账号的 Engine(`hub.forSession` 的 runtime),失败不外溢。
 */
export function installMultiAccountWebchat<Runtime extends MultiAccountRuntimePort>(
  context: Context, host: MultiAccountWebchatHost<Runtime>,
): () => void {
  const at = (): string => new Date((host.now ?? (() => Date.now()))()).toISOString()
  return context.on('session/event', (session, event) => {
    const sessionId = String(session.id)
    try {
      if (!host.hub.isMasterSession(sessionId)) return
      if (event.type !== 'user/message') return
      if (event.data.source.kind !== 'user') return
      const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      if (!text) return
      const account = host.hub.accountOf(sessionId)
      if (account === undefined) return
      const actor = host.actorFor?.(account.realm) ?? { source: WEBSCHAT_SOURCE, id: account.realm }
      const messageAt = typeof event.time === 'number' ? new Date(event.time).toISOString() : at()
      void (async (): Promise<void> => {
        const route = await host.hub.forSession(sessionId)
        if (!route.ok) { host.onError?.(account.realm, new AccountRouteToolError(route.failure)); return }
        const trigger = normalizeWebchatTrigger({ sessionId, messageId: event.data.id, text, at: messageAt, actor })
        const result = route.runtime.engine.receive(trigger)
        if (result === 'stored') {
          route.runtime.pass()
          host.onStored?.(account.realm)
        }
      })().catch((error: unknown) => { host.onError?.(account.realm, error) })
    } catch (error) {
      // 账号未知时也要有归属:用 'unknown' 而不是静默(SQL/事件层的异常不该消失)。
      host.onError?.(host.hub.accountOf(sessionId)?.realm ?? 'unknown', error)
    }
  })
}

/**
 * 多账号 [active-tickets] section:宿主只注册一次,文本按装配主体解析账号。
 *
 * 每账号 runtime 自己的 section 已按 masterId 做会话过滤——本聚合面**委托**给对应
 * runtime 的 `text(assembly)`,不重写过滤逻辑(单一真源);解析不到账号即空段。
 */
export function multiAccountActiveTickets<Runtime extends MultiAccountRuntimePort>(
  hub: TasksHub<Runtime>,
): ActiveTicketsSection {
  return {
    name: 'active-tickets',
    order: 0,
    interpolate: false,
    refresh: (): void => { for (const realm of hub.view().realms) hub.get(realm)?.activeTickets.refresh() },
    currentText: (): string => {
      // 探针面:没有装配主体时给出全部账号的清单(空格分隔)会让清单跨账号泄露,
      // 因此只回第一段一致的空串——探针应改用 hub.view() 逐账号读。
      return ''
    },
    text: (assembly: { agent?: unknown }): string => {
      const sessionId = sessionIdOfAgent(assembly.agent)
      if (sessionId === undefined) return ''
      const account = hub.accountOf(sessionId)
      if (account === undefined) return ''
      const section = hub.get(account.realm)?.activeTickets
      if (section === undefined) return ''
      // 委托给该账号自己的 section(其 text 已按 masterId 做会话过滤,单一真源)。
      const text = section.text
      return typeof text === 'function' ? text(assembly as Parameters<typeof text>[0]) : text
    },
  }
}
