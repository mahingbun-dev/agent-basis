/**
 * WebchatDelivery——webchat 来源的回执投递适配器(60 号 §11.4,WP2)。
 *
 * ## 与 relay 的分工(§11.4 明令)
 * - **worker report → 主会话的 relay** 是内部通知(`Sessions.relay` 经 Effects 'relay'),
 *   不面向用户消息;
 * - **WebchatDelivery** 面向**来源那条用户消息**的回执(acknowledgement/reply/notice),
 *   经 Outbox 的 'reply' effect 投递并**结算回执状态**。
 * 二者不得重复向用户发同一内容——本适配器只处理 `channel.source === 'webchat'` 的回执,
 * 其余来源一律交回既有 channels 适配器(`UNWIRED`/glue 注入面)。
 *
 * ## 三条硬约束(§11.4)
 * 1. `available`/`channelAllowed` 必须校验**会话存在 × 账号归属 × 来源绑定**;
 * 2. 回投以 receipt id 幂等;成功落 `sent`,永久不可达落 `dropped`,**不得无限 pending**;
 * 3. 账号 B 的 WebchatDelivery 不能解析或投递账号 A 的回执。
 *
 * 第 3 条由装配面保证:每个账号 runtime 拿到的是**绑定了该账号 master 会话**的实例;
 * 本文件的 `belongs` 端口再把「这条回执指向的会话是否属于本账号」再校验一次(纵深防御,
 * 不依赖上层只喂对的回执)。
 */
import type { ChannelRef } from '../core/index.ts'
import type { ChannelsDelivery } from './outbox.ts'
import type { Receipt } from '../store/store.ts'

/** webchat 来源名(与 sources/webchat.ts 的 WEBSCHAT_SOURCE 同值;此处独立常量避免循环)。 */
const WEBSCHAT = 'webchat'

/**
 * 从回执的 channel 解析目标会话 id。
 *
 * 入站归一化(sources/webchat.ts normalizeWebchatTrigger)把会话写在**线程**里
 * (`webchat:<sessionId>`,address 只有 messageId);Outbox 回执继承触发器的 channel,
 * 所以会话只能从 thread 反解。address.sessionId 作为显式覆盖面保留(装配面可直给)。
 */
export function webchatSessionOf(channel: ChannelRef): string | undefined {
  const explicit = channel.address.sessionId
  if (explicit !== undefined && explicit !== '') return explicit
  const prefix = `${WEBSCHAT}:`
  return channel.thread.startsWith(prefix) ? channel.thread.slice(prefix.length) : undefined
}

/** 宿主会话面(结构端口;本包不 import 宿主服务实例)。 */
export interface WebchatSessionPort {
  /** 该会话是否存在(已创建且未被删除)。 */
  exists(sessionId: string): boolean
  /** 向该会话投递一条文本(注入史中/排队到下一回合,由实现决定)。 */
  deliver(sessionId: string, receiptId: string, text: string): Promise<void>
}

/** WebchatDelivery 装配面。 */
export interface WebchatDeliveryHost {
  /** 本适配器所属账号的 realm(日志/审计归账用;不参与投递判定)。 */
  readonly realm: string
  /**
   * 这条回执的目标是否属于本账号(§11.4 第 3 条纵深防御)。
   * 实现通常是 `channel.address.sessionId` 的账号解析——装配面用 TasksHub.accountOf。
   */
  belongs(channel: ChannelRef): boolean
  /** 宿主会话面。 */
  readonly sessions: WebchatSessionPort
  /** 观测:投递失败(筛选后仍抛出的异常)经此上报,不外溢 Effects。 */
  readonly onError?: (receiptId: string, error: unknown) => void
}

/**
 * webchat 回执投递面(实现 Outbox 的 `ChannelsDelivery` 端口)。
 *
 * - `available('webchat')` 恒 true:webchat 是产品内渠道,不需要外部适配器注册;
 *   其他来源一律 false,使 Outbox 交回 channels 适配器或等待(不抢别的渠道)。
 * - `channelAllowed`:目标会话必须在册且属于本账号;否则 Outbox 落 `channelIgnored`。
 * - `send`:幂等(按 receipt id 投递,宿主侧去重)——成功 `sent`;会话不存在/不属于本
 *   账号 → `gone`(Outbox 落 `channelGone`);投递抛错 → 上抛,由 Effects 重试,
 *   超过 `FAILURES_BEFORE_ERROR` 后 Outbox 转 error 健康项(不会无限 pending)。
 */
export class WebchatDelivery implements ChannelsDelivery {
  readonly #host: WebchatDeliveryHost
  constructor(host: WebchatDeliveryHost) {
    this.#host = host
  }

  /** webchat 恒可用;其他来源不归本适配器(交回 channels / 等待)。 */
  available(source: string): boolean { return source === WEBSCHAT }

  /** 会话存在 × 账号归属 × 来源绑定三者同时成立才允许投递。 */
  channelAllowed(channel: ChannelRef): boolean {
    if (channel.source !== WEBSCHAT) return false
    if (!this.#host.belongs(channel)) return false
    const sessionId = webchatSessionOf(channel)
    if (sessionId === undefined) return false
    return this.#host.sessions.exists(sessionId)
  }

  async send(receipt: Receipt): Promise<'sent' | 'waiting' | 'gone'> {
    const channel = receipt.channel
    if (channel.source !== WEBSCHAT) return 'waiting'
    // 归属在投递时再判一次:会话可能在 channelAllowed 之后被注销/移交。
    if (!this.#host.belongs(channel)) return 'gone'
    const sessionId = webchatSessionOf(channel)
    if (sessionId === undefined) return 'gone'
    if (!this.#host.sessions.exists(sessionId)) return 'gone'
    try {
      // 幂等键 = receipt id(§11.4「回投以 receipt id 幂等」):宿主侧同一 id 重复投递不重发。
      await this.#host.sessions.deliver(sessionId, receipt.id, receipt.text)
      return 'sent'
    } catch (error) {
      this.#host.onError?.(receipt.id, error)
      // 上抛由 Effects 按退避重试;持续失败会以 error 健康项暴露,不是静默 pending。
      throw error
    }
  }
}

/**
 * 组合两个投递面:webchat 归 WebchatDelivery,其余来源归既有面(通常是 channels 派生面)。
 *
 * Outbox 只接受一个 `ChannelsDelivery`,而生产同时有产品内 webchat 与外部渠道——按
 * `source` 分流是唯一不改变 Outbox 契约的做法(§11.4 第 3 条「不抢别的渠道」)。
 */
export function withWebchatDelivery(
  webchat: WebchatDelivery | undefined,
  fallback: ChannelsDelivery,
): ChannelsDelivery {
  if (webchat === undefined) return fallback
  return {
    available: source => (source === WEBSCHAT ? webchat.available(source) : fallback.available(source)),
    channelAllowed: channel => (channel.source === WEBSCHAT ? webchat.channelAllowed(channel) : fallback.channelAllowed(channel)),
    send: receipt => (receipt.channel.source === WEBSCHAT ? webchat.send(receipt) : fallback.send(receipt)),
  }
}
