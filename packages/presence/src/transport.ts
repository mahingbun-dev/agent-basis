/**
 * 投递层:通道选择 + 送达台账。
 *
 * ## 三条通道,按目标形态自动选(不让调用方选)
 * | 目标形态 | 通道 | 为什么 |
 * |---|---|---|
 * | 同树后可继续子会话 | `subagents.sendMessage` | 上游包办**冷恢复 + 授权**;自己实现 resume 会产出「会话起来了但没有正确 preset」的错配(adviser host.ts 头注同一结论) |
 *
 * 同树通道的**发送方**也可能不在线(HTTP 面从冷视角发送、系统补投):此时先用
 * `resolveAgent` 把发送方恢复成活句柄再交给上游——它的 sender 契约只要求
 * 「exact live root or resident continuable Agent」,恢复产物满足;恢复不出则留
 * pending 待发送方自然上线,不谎报已送达。 * | 活 Agent(任意) | `agent.followup / steer / inject` | 内核原生入箱面,消息带 `agent-message` 持久署名 |
 * | 冷主会话 | `sessionController.resolveAgent` → 再走活 Agent 通道 | 唯一正确的冷恢复入口(上游自带并发去重);解析不出就 `target-offline`,**不自造 resume** |
 *
 * ## 为什么 inject 在子会话通道上直接拒而不是静默降级
 * `subagents.sendMessage` 的语义是「投递给另一个 agent」,没有"不唤醒"的档。若把
 * inject 降级成 queue,调用方的意图(别打扰对方)会被静默改写——改写成**更打扰**的做法。
 * 宁可返回 unsupported-mode 让调用方换档。
 *
 * ## 台账为什么必须落库而不是内存
 * 「消息已发但对方没收到」是跨会话协作唯一的真实故障模式。内存台账在宿主重启后
 * 消失,那就等于告诉用户"发过了"却无从补投。落库 + pending 状态 + 启动补投,
 * 才能保证一条返回成功的投递最终一定被看到或被明确标为过期。
 */
import type { DeliveryMode, MessageState, PresenceMessage, PresenceMessageSource, PresenceRole } from './types.ts'
import {
  agentMessage,
  asHostAgent,
  asResolvedAgent,
  type HostAgent,
  type PresencePorts,
  type SessionFacts,
} from './host.ts'
import type { PresenceStore } from './store/store.ts'

/** 一次投递的企图(纯数据,便于测试构造)。 */
export interface DeliveryAttempt {
  readonly message: PresenceMessage
  readonly fromRole: PresenceRole
  /** 正文前缀形态(缺省 legacy;保留 fromRole/幂等语义不变)。 */
  readonly messageSource?: PresenceMessageSource
}

/** 通道选择结论。 */
export type ChannelChoice =
  | { readonly kind: 'subagents'; readonly reason: string }
  | { readonly kind: 'live-agent'; readonly reason: string }
  | { readonly kind: 'cold-resume'; readonly reason: string }
  | { readonly kind: 'unreachable'; readonly reason: string; readonly code: 'target-offline' | 'unsupported-mode' }

/**
 * 选通道(纯判定,不发消息)。
 *
 * @param target - 目标会话事实(role/activity/是否同树/是否可继续)。
 * @param mode - 投递档。
 * @returns 通道结论;不可达时给类型化 code。
 */
export function chooseChannel(
  target: { readonly facts: SessionFacts; readonly sameTree: boolean; readonly continuable: boolean },
  mode: DeliveryMode,
): ChannelChoice {
  // ① 同树后可继续子会话:交给上游(它负责恢复 + 授权)。
  if (target.sameTree && target.facts.role === 'sub' && target.continuable) {
    if (mode === 'inject') {
      return { kind: 'unreachable', code: 'unsupported-mode', reason: '子会话通道不支持 inject(只挂上下文不唤醒);请改用 queue 或 steer' }
    }
    return { kind: 'subagents', reason: '同树可继续子会话,交上游 subagents.sendMessage(含冷恢复与授权)' }
  }

  // ② 活 Agent:直接走内核入箱面。
  if (target.facts.activity === 'running' || target.facts.activity === 'idle') {
    if (mode === 'inject') {
      return { kind: 'live-agent', reason: '目标活跃,inject 只挂上下文不唤醒' }
    }
    if (mode === 'steer') {
      return { kind: 'live-agent', reason: '目标活跃,steer 在下一步边界插入' }
    }
    return { kind: 'live-agent', reason: '目标活跃,followup 排轮末(不打断当前轮)' }
  }

  // ③ 冷主会话:尝试恢复后再走活通道。inject 无法唤醒,冷会话上等于永远看不到。
  if (target.facts.role === 'main') {
    if (mode === 'inject') {
      // 冷会话的 inject 会停在入箱里直到对方下次被唤醒——那可能是一周后。
      // 这不是"不打扰",是"丢了但看不出来",故明确拒。
      return { kind: 'unreachable', code: 'unsupported-mode', reason: '目标会话当前不在运行,inject 无法被看到;请改用 queue(会在对方下次活跃时送达)' }
    }
    return { kind: 'cold-resume', reason: '目标主会话不在运行,尝试 sessionController 冷恢复' }
  }

  // ④ 冷子会话且不在自己树内:没有可用的恢复授权。
  return { kind: 'unreachable', code: 'target-offline', reason: '目标会话不在运行且不在当前 subagent 树内,无法安全恢复' }
}

/** 一次投递的结果。 */
export interface DeliveryOutcome {
  readonly message: PresenceMessage
  readonly channel: ChannelChoice['kind']
  /** 是否已确认进入目标入箱。 */
  readonly delivered: boolean
  /** 面向用户的中文说明。 */
  readonly note?: string
}

/**
 * 执行一次投递并推进台账。
 *
 * 失败**不抛**(投递失败是常态而非异常):落 note、保持 pending 由补投/过期兜底。
 *
 * @param store - 台账库。
 * @param ports - 宿主端口。
 * @param caller - 调用方 Agent(同树投递需要真 Agent 实例做身份校验)。
 * @param attempt - 待投递消息 + 调用方角色。
 * @param target - 目标事实(同树/可继续)。
 * @returns 投递结果(含最终台账状态)。
 */
export async function deliver(
  store: PresenceStore,
  ports: PresencePorts,
  caller: HostAgent | undefined,
  attempt: DeliveryAttempt,
  target: { readonly facts: SessionFacts; readonly sameTree: boolean; readonly continuable: boolean },
): Promise<DeliveryOutcome> {
  const { message } = attempt
  const choice = chooseChannel(target, message.mode)
  const at = new Date(ports.now()).toISOString()

  if (choice.kind === 'unreachable') {
    // 不可达:消息**留在 pending**(目标以后可能上线),note 记原因供 UI 展示。
    store.advanceMessage(message.id, 'pending', 'pending', at, choice.reason)
    return {
      message: { ...message, note: choice.reason },
      channel: 'unreachable',
      delivered: false,
      note: choice.reason,
    }
  }

  try {
    if (choice.kind === 'subagents') {
      const subagents = ports.subagents()
      if (subagents === undefined) throw new Error('subagents 服务未就绪')
      // 上游 sender 契约:「exact live root or resident continuable Agent」。
      // 工具面调用时发送方必然活着(工具在它的回合里执行);但 **HTTP 面从冷视角
      // 发送**(2026-11-30 真容器实证:冷主会话 → 自己的子会话恒"调用方 Agent
      // 不可用")与系统补投走的都是 caller=undefined 的路。此时用与冷目标同款的
      // 恢复阶梯把发送方解析成活句柄——resolveAgent 是唯一正确的恢复入口。
      let sender = caller
      if (sender === undefined) {
        const sessionController = ports.sessionController()
        if (sessionController === undefined) throw new Error('sessionController 未就绪,无法恢复发送方')
        const resolved = await sessionController.resolveAgent(message.fromSessionId)
        // resolveAgent 产物是 {agent}|{error} 包装(见 asResolvedAgent 注),不能直接用。
        sender = asResolvedAgent(resolved)
      }
      if (sender === undefined) throw new Error('调用方 Agent 不可用(同树投递需要活的发送方)')
      // official-prefix 模式下上游 subagents.sendMessage 会自行用
      // createAgentMessage 包 `Agent <senderName> sent a message: ` 前缀
      // (rc.2 manager.ts:587),这里只交原始正文,避免双前缀;legacy 保持原中文前缀。
      const content = attempt.messageSource === 'official-prefix'
        ? [{ type: 'text' as const, text: message.text }]
        : [{ type: 'text' as const, text: renderBody(message, attempt.fromRole) }]
      const signal = new AbortController().signal
      await subagents.sendMessage(sender, message.toSessionId, content, { signal })
      return settle(store, message, 'subagents', at)
    }

    if (choice.kind === 'live-agent') {
      const agent = resolveLiveAgent(ports, message.toSessionId)
      if (agent === undefined) throw new Error('目标 Agent 在选通道后消失(竞态)')
      sendToAgent(agent, message, attempt.fromRole, attempt.messageSource)
      return settle(store, message, 'live-agent', at)
    }

    // cold-resume:上游 sessionController 自带「live 复用 / 冷 resume」与并发去重。
    const controller = ports.sessionController()
    if (controller === undefined) throw new Error('sessionController 未就绪,无法恢复冷会话')
    const resolved = await controller.resolveAgent(message.toSessionId)
    // resolveAgent 产物是 {agent}|{error} 包装(见 asResolvedAgent 注):此前直接
    // asHostAgent(resolved) 恒 undefined,冷主会话目标从未真正送达(第 6 号真缺陷)。
    const agent = asResolvedAgent(resolved)
    if (agent === undefined) throw new Error('冷会话恢复未产出可用 Agent')
    sendToAgent(agent, message, attempt.fromRole, attempt.messageSource)
    return settle(store, message, 'cold-resume', at)
  } catch (error) {
    const reason = `投递失败:${errorText(error)}`
    store.advanceMessage(message.id, 'pending', 'pending', at, reason)
    ports.log('warn', `[eterna-presence] ${reason}(消息 ${message.id} → ${message.toSessionId},保持 pending 待补投)`)
    return { message: { ...message, note: reason }, channel: choice.kind, delivered: false, note: reason }
  }
}

/** 成功入箱:推进台账到 delivered。 */
function settle(
  store: PresenceStore,
  message: PresenceMessage,
  channel: DeliveryOutcome['channel'],
  at: string,
): DeliveryOutcome {
  const advanced = store.advanceMessage(message.id, 'pending', 'delivered', at)
  if (!advanced) {
    // 已被另一条路径推进(并发补投/用户确认):以库里的真相回话,不谎报。
    const current = store.messageById(message.id) ?? message
    return { message: current, channel, delivered: current.state !== 'pending', note: '该消息已由另一条路径处理' }
  }
  return { message: { ...message, state: 'delivered', deliveredAt: at }, channel, delivered: true }
}

/** 活 Agent 查找(端口无 get 时退化为 undefined)。 */
function resolveLiveAgent(ports: PresencePorts, sessionId: string): HostAgent | undefined {
  const agents = ports.agents()
  return agents === undefined ? undefined : asHostAgent(agents.get(sessionId))
}

/** 按投递档送进 Agent 入箱。 */
function sendToAgent(
  agent: HostAgent,
  message: PresenceMessage,
  fromRole: PresenceRole,
  messageSource?: PresenceMessageSource,
): void {
  const body = agentMessage({
    id: message.id,
    fromSessionId: message.fromSessionId,
    fromRole,
    text: message.text,
    ...messageSource === undefined ? {} : { messageSource },
  })
  if (message.mode === 'inject') {
    if (agent.inject === undefined) throw new Error('该 Agent 不支持 inject')
    agent.inject(body)
    return
  }
  if (message.mode === 'steer') {
    if (agent.steer === undefined) throw new Error('该 Agent 不支持 steer')
    agent.steer(body)
    return
  }
  agent.followup(body)
}

/** 子会话通道的正文(与 agentMessage 前缀同口径,但这里是纯文本块)。 */
function renderBody(message: PresenceMessage, fromRole: PresenceRole): string {
  const who = fromRole === 'main' ? '另一个主会话' : '一个子会话'
  return `[会话协作] ${who}(${message.fromSessionId})发来消息(#${message.id}):\n${message.text}`
}

/** 异常文本(空消息给类型名;不泄露堆栈)。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

// ── 补投与过期(启动时 + 定时调用)────────────────────────────────────

/** 补投结果汇总。 */
export interface ReplaySummary {
  readonly attempted: number
  readonly delivered: number
  readonly expired: number
  readonly stillPending: number
}

/**
 * 扫描 pending 消息并按 TTL 补投/过期。
 *
 * 由两处调用:①插件 apply 完立即跑一次(宿主重启后把上次没送到的补上);
 * ②定时器周期跑(目标冷会话被打开时能很快收到)。
 *
 * @param store - 台账库。
 * @param ports - 宿主端口。
 * @param options - `factsOf` 解析目标事实;`messageTtlMs` 过期时限;`limit` 单轮上限。
 * @returns 本轮汇总(供健康面/日志)。
 */
export async function replayPending(
  store: PresenceStore,
  ports: PresencePorts,
  options: {
    readonly factsOf: (sessionId: string) => { readonly facts: SessionFacts; readonly sameTree: boolean; readonly continuable: boolean }
    readonly messageTtlMs: number
    readonly limit?: number
    /** 正文前缀形态(缺省 legacy;补投沿用当前部署配置)。 */
    readonly messageSource?: PresenceMessageSource
  },
): Promise<ReplaySummary> {
  const now = ports.now()
  const pending = store.allPending(options.limit ?? 100)
  let delivered = 0
  let expired = 0
  let stillPending = 0

  for (const message of pending) {
    const createdAt = Date.parse(message.createdAt)
    const age = Number.isNaN(createdAt) ? 0 : now - createdAt
    // 过期判定在**补投前**做:一条早就该过期的消息不该再打扰任何人。
    if (options.messageTtlMs > 0 && age > options.messageTtlMs) {
      const at = new Date(now).toISOString()
      if (store.advanceMessage(message.id, 'pending', 'expired', at, `超过 ${Math.round(options.messageTtlMs / 3_600_000)} 小时未送达,已过期`)) {
        expired += 1
      }
      continue
    }
    const target = options.factsOf(message.toSessionId)
    // 补投不带发送方角色信息(库里没存):用目标视角的中性描述。
    const caller = resolveLiveAgent(ports, message.fromSessionId)
    const outcome = await deliver(store, ports, caller, {
      message,
      fromRole: 'main',
      ...options.messageSource === undefined ? {} : { messageSource: options.messageSource },
    }, target)
    if (outcome.delivered) delivered += 1
    else stillPending += 1
  }

  return { attempted: pending.length, delivered, expired, stillPending }
}

/** 消息状态是否属于「还需要行动」(UI 与工具面共用同一口径)。 */
export function needsAction(state: MessageState): boolean {
  return state === 'pending' || state === 'delivered'
}
