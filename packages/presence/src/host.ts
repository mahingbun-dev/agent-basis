/**
 * Host 端口层:把宿主服务面收窄成 {@link PresencePorts},并**每次读服务、不缓存快照**。
 *
 * ## 为什么必须每次现读(不是 apply 时快照)
 * 插件装载顺序由**服务可用性**驱动。presence 常常在 `agents` / `subagents` /
 * `sessionQuery` 注册之前 apply——它们属于 web-app 装配,而本包在根 insert 行。
 * 若在 apply 时把服务存成闭包常量,它会永久是 undefined,表现为「花名册恒空、
 * 投递恒 target-offline」,而 `ctx.get('subagents')` 明明早已就绪。
 *
 * 这不是假设:参谋面板(`packages/adviser/src/host.ts`)在 2026-11-24 实机 E2E 踩过
 * 同一坑,并把结论写进了那个文件的头注。本包照抄同一纪律:所有服务读取都经
 * {@link readService},在**使用瞬间**解析。
 *
 * ## 为什么用结构面而不 import 上游类型
 * 本包 Tier1,运行时依赖面刻意压到最小(只有 cordis)。上游 service 的运行时形状
 * 稳定、类型面随版本漂移(alpha 线/rc 线之间 `startActivation` 的 spec 形态已经变过
 * 一次,见 adviser host.ts 的 activationSpec 注),所以按结构面消费 + 形状检查 fail-closed,
 * 是让「换个宿主版本仍能装载」成立的做法。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Claim, DeliveryMode, PresenceMessage, PresenceMessageSource, PresenceRole } from './types.ts'

/** 宿主 Agent 的最小可投递面(只认真正用到的方法)。 */
export interface HostAgent {
  readonly id: string
  readonly status?: string
  /** 自成一轮(排队唤醒):空闲即起新轮,正在跑则排轮末。 */
  followup(message: unknown): void
  /** 在最近的步骤边界插入(会打断当前步的注意力)。 */
  steer?(message: unknown): void
  /** 只挂上下文、不唤醒。 */
  inject?(message: unknown): void
}

/** `ctx.subagents` 的最小面(同树投递 + 后代枚举)。 */
export interface SubagentsFace {
  sendMessage(
    sender: unknown,
    targetId: string,
    content: readonly { readonly type: 'text'; readonly text: string }[],
    options: { readonly signal: AbortSignal },
  ): Promise<string>
  listDescendants(rootSessionId: string): Promise<readonly Record<string, unknown>[]>
  /** 解析名字 → 会话 id(上游 send_message 同款入口;不在树内返回 undefined)。 */
  resolveName?(rootAgent: unknown, name: string): string | undefined
}

/**
 * `ctx.sessionQuery` 的最小面(标题 + 冷会话语料 + 会话状态投影)。
 *
 * 三个方法**全部可选**:本包实际只消费 `listSessions`(冷会话回填枚举),其余是为
 * 未来接线保留的声明。把任何一个写成硬需求都会让能力更少的宿主整体失去本包的服务面,
 * 而调用点各自会再判一次(见 `session-probe.ts` 的 `backfill`)。
 */
export interface SessionQueryFace {
  observeSession?(sessionId: string, options?: {
    readonly projectionMode?: 'all' | 'none'
    readonly signal?: AbortSignal
  }): Promise<{
    readonly projections?: {
      readonly values?: {
        readonly modelSelection?: unknown
        readonly inbox?: unknown
      }
    }
    readonly header?: SessionHeaderFacts
    readonly [Symbol.dispose]?: () => void
  }>
  readTitle?(sessionId: string, signal?: AbortSignal): Promise<{ readonly title?: unknown; readonly updatedAt?: unknown } | undefined>
  listSessions?(signal?: AbortSignal): Promise<readonly {
    readonly header?: SessionHeaderFacts & { readonly id?: string }
    readonly live?: boolean
    readonly persisted?: boolean
  }[]>
}

/** `ctx.sessionController` 的最小面(冷会话恢复)。 */
export interface SessionControllerFace {
  resolveAgent(sessionId: string): Promise<unknown>
}

/** access 归属账本的最小面(租户判定;结构面,不 import access)。 */
export interface AccessLedgerFace {
  sessionOwner(sessionId: string): number | undefined
  getUserById?(userId: number): { readonly account?: string } | undefined
}

/** 会话 header 的可消费字段(上游 header 的超集子集;全部可选)。 */
export interface SessionHeaderFacts {
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: string
  readonly agentPreset?: string
  readonly createdAt?: number
}

/** header 查询函数签名(同步;冷会话返回 undefined)。 */
export type HeaderLookup = (id: string) => (SessionHeaderFacts & { readonly origin?: string }) | undefined

/** 本包消费的宿主服务集合(全部可缺席,缺席即降级)。 */
export interface PresencePorts {
  /** 活 Agent 注册表。 */
  readonly agents: () => { get(id: string): unknown; list(): readonly unknown[] } | undefined
  /** subagent 运行时。 */
  readonly subagents: () => SubagentsFace | undefined
  /** 会话语料(标题/冷会话)。 */
  readonly sessionQuery: () => SessionQueryFace | undefined
  /** 会话控制器(冷恢复)。 */
  readonly sessionController: () => SessionControllerFace | undefined
  /** access 账本(租户判定)。 */
  readonly accessLedger: () => AccessLedgerFace | undefined
  /** 宿主 logger(可缺席)。 */
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  /** 时钟(测试注入用)。 */
  readonly now: () => number
}

/** 宿主侧统一服务读取入口(cordis 过滤上下文对未声明服务直读会抛)。 */
function readService(ctx: Context, name: string): unknown {
  try {
    return (ctx as unknown as { get(id: string): unknown }).get(name)
  } catch {
    return undefined
  }
}

/** `agents` 形状检查(get + list 都要在)。 */
function asAgentRegistry(value: unknown): { get(id: string): unknown; list(): readonly unknown[] } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.get === 'function' && typeof candidate.list === 'function'
    ? value as { get(id: string): unknown; list(): readonly unknown[] }
    : undefined
}

/** `subagents` 形状检查(sendMessage 是硬需求;其余可选)。 */
function asSubagents(value: unknown): SubagentsFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.sendMessage === 'function'
    ? value as unknown as SubagentsFace
    : undefined
}

/**
 * `sessionQuery` 形状检查:observeSession / listSessions 任一在场即收。
 *
 * 为什么放宽到「任一」:两者服务于不同用途——`observeSession` 读单个会话的冷语料,
 * `listSessions` 是冷会话回填(枚举)。把硬需求钉在 observeSession 会让「只装了
 * 枚举后端」的宿主整体失去回填能力,而调用点各自本来就会再查一次方法是否存在。
 * 放宽后 fail-closed 的粒度落在**调用点**,比让整个服务面消失更精确。
 */
function asSessionQuery(value: unknown): SessionQueryFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.observeSession === 'function' || typeof candidate.listSessions === 'function'
    ? candidate
    : undefined
}

/** `sessionController` 形状检查。 */
function asSessionController(value: unknown): SessionControllerFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.resolveAgent === 'function'
    ? value as SessionControllerFace
    : undefined
}

/** 账本形状检查。 */
function asAccessLedger(value: unknown): AccessLedgerFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.sessionOwner === 'function'
    ? value as AccessLedgerFace
    : undefined
}

/** 把宿主 Agent 收窄成本包可投递的最小面。 */
export function asHostAgent(value: unknown): HostAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== 'string' || typeof candidate.followup !== 'function') return undefined
  return value as HostAgent
}

/**
 * 把 `sessionController.resolveAgent` 的产物收窄成可用句柄。
 *
 * 上游 `ApiSessionAgentResult = { agent } | { error }`(dsh-api-session-controller
 * agent.d.ts:59)——**直接把结果对象当 Agent 用恒为 undefined**,冷恢复臂因此整体
 * 失效(2026-11-30 真容器实证;adviser host.ts 的 `resolved?.agent` 是在库先例)。
 * 这里同时兼容 `{agent}` 包装与直给 Agent 两种形态。
 */
export function asResolvedAgent(value: unknown): HostAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.agent === 'object' && candidate.agent !== null) return asHostAgent(candidate.agent)
  return asHostAgent(value)
}

/** 造一条 UserMessage(inject/followup/steer 的入参形态;不新增事件类型)。 */
export function agentMessage(input: {
  readonly id: string
  readonly fromSessionId: string
  readonly fromRole: PresenceRole
  readonly text: string
  /** 前缀形态(缺省 legacy;来源字段在两种形态下都是官方 agent-message 形状)。 */
  readonly messageSource?: PresenceMessageSource
  /** 官方前缀里的发送方显示名;缺省 fromSessionId(不编造模型侧花名)。 */
  readonly senderName?: string
}): unknown {
  const source = {
    // 与上游 dsh-subagent 的 AgentMessageSource 同形:kind='agent-message',
    // form='relay',senderSessionId。客户端已渲染 relay 行(非本包自造形态)。
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: input.fromSessionId,
  }
  if (input.messageSource === 'official-prefix') {
    // 对齐 upstream createAgentMessage(rc.2 continuation-messages.ts:64):
    // 首个 text 块为 `Agent <senderName> sent a message: `,正文在后续块里。
    const senderName = input.senderName === undefined || input.senderName === ''
      ? input.fromSessionId
      : input.senderName
    return {
      id: input.id,
      role: 'user',
      content: [
        { type: 'text', text: `Agent ${senderName} sent a message: ` },
        { type: 'text', text: input.text },
      ],
      source,
    }
  }
  const who = input.fromRole === 'main' ? '另一个主会话' : '一个子会话'
  // legacy 前缀里带发送方 id 与消息 id,让接收方能用 `presence_reply` 精确回信——
  // 上游 send_message 同样把 sender 写进正文("Agent <name> sent a message:").
  const prefix = `[会话协作] ${who}(${input.fromSessionId})发来消息(#${input.id}):`
  return {
    id: input.id,
    role: 'user',
    content: [{ type: 'text', text: `${prefix}\n${input.text}` }],
    source,
  }
}

/**
 * 构造连到真实主机的端口。
 *
 * @param ctx - 插件上下文(apply 时捕获,但每次操作重新解析服务)。
 * @param now - 时钟(缺省 Date.now;测试注入)。
 * @returns 端口实现;依赖缺席时各方法自行降级(不抛)。
 */
export function createHostPorts(ctx: Context, now: () => number = () => Date.now()): PresencePorts {
  const hostLogger = (ctx as unknown as { readonly logger?: Record<string, unknown> }).logger
  return {
    agents: () => asAgentRegistry(readService(ctx, 'agents')),
    subagents: () => asSubagents(readService(ctx, 'subagents')),
    sessionQuery: () => asSessionQuery(readService(ctx, 'sessionQuery')),
    sessionController: () => asSessionController(readService(ctx, 'sessionController')),
    accessLedger: () => asAccessLedger(readService(ctx, 'eternaAccessStore')),
    log(level, message) {
      const fn = hostLogger?.[level]
      if (typeof fn === 'function') {
        try {
          (fn as (...args: unknown[]) => void).call(hostLogger, message)
          return
        } catch {
          // 宿主 logger 形态异常:退到 console(不让日志面炸掉投递面)。
        }
      }
      const fallback = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info
      fallback(message)
    },
    now,
  }
}

// ── 会话事实投影(端口 → 判定所需的原始事实)──────────────────────────────

/** 一个会话的原始事实(花名册/授权判定的共同输入)。 */
export interface SessionFacts {
  readonly sessionId: string
  readonly role: PresenceRole
  readonly live: boolean
  readonly activity: 'running' | 'idle' | 'offline'
  readonly parentSessionId?: string
  readonly agentPreset?: string
  readonly title?: string
  readonly cwd?: string
  readonly createdAt?: number
  /** 该会话所在的 subagent 树根(= 顶层主会话 id)。 */
  readonly rootSessionId: string
}

/** Agent 状态 → 活跃度(running 才算 running;live 但非 running = idle)。 */
function activityOf(agent: HostAgent | undefined): 'running' | 'idle' | 'offline' {
  if (agent === undefined) return 'offline'
  return agent.status === 'running' ? 'running' : 'idle'
}

/**
 * 从一个活 Agent + 冷会话 header 合成会话事实。
 *
 * 树的根 = 沿 `parentSession` 一路上溯(上限 32 跳,与 access 的 ownerOfAncestor 同口径,
 * 防异常数据死循环)。
 *
 * @param sessionId - 目标会话。
 * @param liveAgents - 活 Agent 注册表(可缺席)。
 * @param headers - `id → header` 的查询函数(冷会话读,返回 undefined 表示无此会话)。
 */
export function sessionFactsOf(
  sessionId: string,
  liveAgents: { get(id: string): unknown; list(): readonly unknown[] } | undefined,
  headerOf: HeaderLookup,
): SessionFacts {
  const agent = liveAgents === undefined ? undefined : asHostAgent(liveAgents.get(sessionId))
  const header = headerOf(sessionId)
  const parent = header?.parentSession
  const root = rootOf(sessionId, headerOf)
  const role: PresenceRole = header?.origin === 'subagent' || (parent !== undefined && parent !== '') ? 'sub' : 'main'
  return {
    sessionId,
    role,
    live: agent !== undefined,
    activity: activityOf(agent),
    ...parent === undefined || parent === '' ? {} : { parentSessionId: parent },
    ...header?.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
    ...header?.cwd === undefined ? {} : { cwd: header.cwd },
    ...header?.createdAt === undefined ? {} : { createdAt: header.createdAt },
    rootSessionId: root,
  }
}

/** 沿 parentSession 上溯到没父亲的会话(上限 32 跳)。 */
export function rootOf(
  sessionId: string,
  headerOf: (id: string) => { readonly parentSession?: string; readonly origin?: string } | undefined,
): string {
  let current = sessionId
  const visited = new Set<string>()
  for (let hop = 0; hop < 32; hop += 1) {
    if (visited.has(current)) return current
    visited.add(current)
    const header = headerOf(current)
    const parent = header?.parentSession
    if (parent === undefined || parent === '') return current
    // 只认 subagent 边:普通 fork 的 parentSession 是血缘不是树(上游 header 注:
    // 「普通 forks 省略此字段;历史 forks 可能保留」)。origin 不是 subagent 时视为根。
    if (header?.origin !== 'subagent') return current
    current = parent
  }
  return current
}

/** 三元组 → 便于诊断的文本(工具结果用)。 */
export function describeFacts(facts: SessionFacts): string {
  const bits = [facts.role === 'main' ? '主会话' : '子会话', facts.activity === 'running' ? '运行中' : facts.activity === 'idle' ? '空闲' : '离线']
  if (facts.title !== undefined && facts.title !== '') bits.push(facts.title)
  return bits.join(' · ')
}

/** 类型再导出(工具层只 import 本文件即可拿到全部端口类型)。 */
export type { Claim, DeliveryMode, PresenceMessage }
