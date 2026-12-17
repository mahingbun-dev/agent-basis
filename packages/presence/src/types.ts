/**
 * @eterna/presence 共享类型面(零运行时依赖;Host 半边/客户端半边/测试三方共用)。
 *
 * ## 为什么类型全在这里而不是分散
 * 本包的核心是**判定**(授权/重叠/投递通道),三个判定的输入输出必须能被单测
 * 直接构造。把类型收在一处、把实现放在只吃类型的纯函数里,是让「判定可测」
 * 成立的最低成本做法(tasks 的 core/ 零 I/O 同款纪律)。
 */

/** 会话在花名册里的角色。 */
export type PresenceRole = 'main' | 'sub'

/** 会话活跃度:running = 有 live Agent 且正在跑轮次;idle = live 但空闲;offline = 无 live Agent。 */
export type PresenceActivity = 'running' | 'idle' | 'offline'

/** 一条工作声明(claim)的状态。 */
export type ClaimStatus = 'active' | 'done' | 'dropped'

/**
 * 一条工作声明。
 *
 * `topic` 是给**人和模型**看的主题句(一句话);`paths` 是机器比对的路径前缀。
 * 两者分工:topic 做语义相似度(词元 Jaccard),paths 做位置冲突判定——只比 topic
 * 会把「同一模块两件不同的事」误报,只比 paths 会漏掉「同一件事不同文件」。
 */
export interface Claim {
  readonly id: string
  /** 所属会话 id。 */
  readonly sessionId: string
  /** 主题句(一句话说清在做什么)。 */
  readonly topic: string
  /** 涉及路径前缀(相对或绝对;比对时做归一化)。 */
  readonly paths: readonly string[]
  readonly status: ClaimStatus
  /** ISO 8601。 */
  readonly createdAt: string
  /** ISO 8601;每次声明续期都会刷新。 */
  readonly updatedAt: string
}

/** 投递方式。queue=对方空闲就起新轮、正在跑就排轮末(不打断);steer=在对方下一步插入;inject=只挂上下文不唤醒。 */
export type DeliveryMode = 'queue' | 'steer' | 'inject'

/**
 * 会话消息的正文前缀形态。
 *
 * - `legacy`: presence 自有的 `[会话协作] …(#id):` 中文前缀(缺省,兼容旧格式);
 * - `official-prefix`: 对齐上游 subagent `agent-message` 的 `Agent <name> sent a message: `
 *   前缀(来源字段两者都已是官方 `{kind:'agent-message',form:'relay',senderSessionId}`)。
 *   走上游 `subagents.sendMessage` 通道时由上游自行加该前缀,presence 不再重复前缀。
 */
export type PresenceMessageSource = 'legacy' | 'official-prefix'

/** 消息台账状态。 */
export type MessageState = 'pending' | 'delivered' | 'answered' | 'acked' | 'expired'

/** 一条会话间消息。 */
export interface PresenceMessage {
  readonly id: string
  readonly fromSessionId: string
  readonly toSessionId: string
  /** 正文(模型面可见文本)。 */
  readonly text: string
  readonly mode: DeliveryMode
  readonly state: MessageState
  /** 发送方自带的幂等键(可选);同 (from, clientRef) 命中即复用既有单。 */
  readonly clientRef?: string
  /** 回复所针对的消息 id(回复消息自身也是消息,故本条为回复时填)。 */
  readonly replyTo?: string
  /** 台账里记录的投递失败/过期原因(中文,面向用户)。 */
  readonly note?: string
  readonly createdAt: string
  readonly deliveredAt?: string
  readonly settledAt?: string
}

/** 花名册一行。 */
export interface RosterEntry {
  readonly sessionId: string
  readonly role: PresenceRole
  readonly activity: PresenceActivity
  /** 会话标题(冷会话可能缺席)。 */
  readonly title?: string
  /** 直接父会话(子会话才有)。 */
  readonly parentSessionId?: string
  /** 当前 active 声明(每会话至多一条;重声明即替换)。 */
  readonly claim?: Claim
  /** 最近一次可观测动作的一句话摘要(被动推断,不要求模型配合)。 */
  readonly recentAction?: string
  /** 最近活动时间(epoch ms;用于排序与「多久没动」判断)。 */
  readonly lastActiveAt?: number
}

/** 重叠告警一行。 */
export interface OverlapWarning {
  /** 与哪条声明/哪个会话重叠。 */
  readonly withSessionId: string
  readonly withClaimId?: string
  /** 加权分(0..1)。 */
  readonly score: number
  /** 触发原因。 */
  readonly reasons: readonly OverlapReason[]
  /** 人类可读说明(中文)。 */
  readonly summary: string
}

/** 重叠成因。 */
export type OverlapReason = 'topic' | 'path'

/** 查重/声明返回。 */
export interface OverlapReport {
  readonly warnings: readonly OverlapWarning[]
  /** 参与比对的其它 active 声明条数(0 表示确实没人声明,与「没重叠」区分开)。 */
  readonly comparedAgainst: number
}

/** 拒绝原因(类型化;调用方按码分支,不解析文案)。 */
export type PresenceDenialCode =
  | 'self'
  | 'cross-tenant'
  | 'unsupported-target'
  | 'adviser-reserved'
  | 'sub-to-foreign-main-disabled'
  | 'target-unknown'

/** 授权判定的目标形态(由调用方从花名册投影得出)。 */
export interface TargetFacts {
  readonly sessionId: string
  readonly role: PresenceRole
  /** 与调用方同租户(账本判定);账本缺席时为 undefined(单租户语义)。 */
  readonly sameTenant: boolean | undefined
  /** 与调用方同 subagent 树。 */
  readonly sameTree: boolean
  /** 目标是否是可继续执行(而非一次性)子会话。 */
  readonly continuable?: boolean
  /** 目标是否为参谋等保留子会话。 */
  readonly reserved?: boolean
}

/** 判定结论。 */
export type PresenceVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: PresenceDenialCode; readonly message: string }

/** 调用方形态。 */
export interface CallerFacts {
  readonly sessionId: string
  readonly role: PresenceRole
}

/** 插件配置(部署级;每用户覆盖只在 P2 设置面出现)。 */
export interface PresenceConfig {
  /** 总开关(admin 停用仍走 TOGGLEABLE_PLUGINS;这个是软开关)。 */
  readonly enabled?: boolean
  /** 默认投递档(缺省 queue)。 */
  readonly defaultMode?: DeliveryMode
  /**
   * 会话消息前缀形态(部署级,用户设置不可覆盖;缺省 legacy)。
   * 环境变量 `ETERNA_PRESENCE_MESSAGE_SOURCE` 优先于本字段。
   */
  readonly messageSource?: PresenceMessageSource
  /** 允许子会话向同租户的其它主会话发消息(默认 false)。 */
  readonly allowSubToForeignMain?: boolean
  /** 声明过期时长 ms(缺省 30 分钟;超时不再参与查重)。 */
  readonly claimTtlMs?: number
  /** 离线消息补投时限 ms(缺省 24 小时;超时转 expired)。 */
  readonly messageTtlMs?: number
  /** 重叠告警阈值(0..1;缺省 0.5)。 */
  readonly overlapThreshold?: number
  /** topic 词元权重(0..1;缺省 0.6,paths 占其余)。 */
  readonly topicWeight?: number
}
