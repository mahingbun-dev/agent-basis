/**
 * 60 号 WP2(§11.4):WebchatDelivery——webchat 来源回执的投递与结算。
 *
 * 覆盖 §11.4 三条硬约束与 MA-09 验收项:
 * - 会话存在 × 账号归属 × 来源绑定三重校验;
 * - 成功 sent / 永久不可达 gone(Outbox 落 dropped),不无限 pending;
 * - 账号 B 的适配器不解析、不投递账号 A 的回执;
 * - 与 relay 分工:只碰 webchat 来源,其他来源交回既有渠道面。
 */
import { describe, expect, it } from 'vitest'
import { WebchatDelivery, webchatSessionOf, withWebchatDelivery } from '../src/effects/webchat-delivery.ts'
import type { ChannelsDelivery } from '../src/effects/outbox.ts'
import type { ChannelRef } from '../src/core/index.ts'
import type { Receipt } from '../src/store/store.ts'

const channelOf = (sessionId: string, source = 'webchat'): ChannelRef => ({
  source, thread: `${source}:${sessionId}`, address: { messageId: 'm-1' },
})

const receiptOf = (id: string, sessionId: string, source = 'webchat'): Receipt => ({
  id, channel: channelOf(sessionId, source), text: `回执 ${id}`, kind: 'reply', status: 'pending',
})

/** 账号归属桩:A 拥有 orchestrator-alice,B 拥有 orchestrator-bob。 */
const ownerOf = (sessionId: string): string | undefined => {
  if (sessionId === 'orchestrator-alice') return 'alice'
  if (sessionId === 'orchestrator-bob') return 'bob'
  return undefined
}

const sessionsOf = (existing: readonly string[], delivered: { sessionId: string; receiptId: string }[] = []) => ({
  exists: (sessionId: string): boolean => existing.includes(sessionId),
  deliver: (sessionId: string, receiptId: string): Promise<void> => {
    delivered.push({ sessionId, receiptId })
    return Promise.resolve()
  },
})

const deliveryFor = (realm: string, existing: readonly string[], delivered: { sessionId: string; receiptId: string }[] = []) =>
  new WebchatDelivery({
    realm,
    belongs: channel => ownerOf(webchatSessionOf(channel) ?? '') === realm,
    sessions: sessionsOf(existing, delivered),
  })

describe('webchatSessionOf:从回执 channel 解析目标会话', () => {
  it('会话在线程里(入站归一化形态),address.sessionId 亦可直给', () => {
    expect(webchatSessionOf(channelOf('orchestrator-alice'))).toBe('orchestrator-alice')
    expect(webchatSessionOf({ source: 'webchat', thread: 'x', address: { sessionId: 's-1' } })).toBe('s-1')
    expect(webchatSessionOf({ source: 'webchat', thread: 'other:1', address: {} })).toBeUndefined()
    expect(webchatSessionOf({ source: 'webchat', thread: 'webchat:', address: {} })).toBe('')
  })
})

describe('channelAllowed:会话存在 × 账号归属 × 来源绑定', () => {
  it('本账号且会话存在 → 允许;非 webchat 来源一律不归本面', () => {
    const delivery = deliveryFor('alice', ['orchestrator-alice'])
    expect(delivery.channelAllowed(channelOf('orchestrator-alice'))).toBe(true)
    expect(delivery.channelAllowed(channelOf('orchestrator-alice', 'feishu'))).toBe(false)
  })

  it('★跨账号:B 的适配器不允许 A 的会话(§11.4 第 3 条)', () => {
    const delivery = deliveryFor('bob', ['orchestrator-alice', 'orchestrator-bob'])
    expect(delivery.channelAllowed(channelOf('orchestrator-bob'))).toBe(true)
    expect(delivery.channelAllowed(channelOf('orchestrator-alice'))).toBe(false)
  })

  it('会话不存在(已删除/未创建)→ 不允许,由 Outbox 落 channelIgnored', () => {
    const delivery = deliveryFor('alice', [])
    expect(delivery.channelAllowed(channelOf('orchestrator-alice'))).toBe(false)
  })

  it('无法解析会话(地址形态破损)→ 不允许,不猜', () => {
    const delivery = deliveryFor('alice', ['orchestrator-alice'])
    expect(delivery.channelAllowed({ source: 'webchat', thread: 'junk', address: {} })).toBe(false)
  })
})

describe('send:幂等投递与结算(MA-09)', () => {
  it('归属与存在均成立 → 投递并按 receipt id 幂等,返回 sent', async () => {
    const delivered: { sessionId: string; receiptId: string }[] = []
    const delivery = deliveryFor('alice', ['orchestrator-alice'], delivered)
    await expect(delivery.send(receiptOf('r-1', 'orchestrator-alice'))).resolves.toBe('sent')
    expect(delivered).toEqual([{ sessionId: 'orchestrator-alice', receiptId: 'r-1' }])
  })

  it('会话已不存在 → gone(Outbox 落 channelGone),不投递', async () => {
    const delivered: { sessionId: string; receiptId: string }[] = []
    const delivery = deliveryFor('alice', [], delivered)
    await expect(delivery.send(receiptOf('r-1', 'orchestrator-alice'))).resolves.toBe('gone')
    expect(delivered).toEqual([])
  })

  it('★跨账号:B 的适配器收到 A 的回执 → gone,不投递、不报错外溢', async () => {
    const delivered: { sessionId: string; receiptId: string }[] = []
    const delivery = deliveryFor('bob', ['orchestrator-alice'], delivered)
    await expect(delivery.send(receiptOf('r-1', 'orchestrator-alice'))).resolves.toBe('gone')
    expect(delivered).toEqual([])
  })

  it('非 webchat 来源 → waiting(交回 channels 面,不抢别的渠道)', async () => {
    const delivery = deliveryFor('alice', ['orchestrator-alice'])
    await expect(delivery.send(receiptOf('r-1', 'orchestrator-alice', 'feishu'))).resolves.toBe('waiting')
  })

  it('投递抛错 → 上抛给 Effects 重试,并经 onError 上报(不静默 pending)', async () => {
    const errors: unknown[] = []
    const delivery = new WebchatDelivery({
      realm: 'alice',
      belongs: () => true,
      sessions: { exists: () => true, deliver: () => Promise.reject(new Error('宿主会话写入失败')) },
      onError: (_id, error) => { errors.push(error) },
    })
    await expect(delivery.send(receiptOf('r-1', 'orchestrator-alice'))).rejects.toThrow('宿主会话写入失败')
    expect(errors).toHaveLength(1)
  })

  it('available:webchat 恒可用(产品内渠道),其余来源不归本面', () => {
    const delivery = deliveryFor('alice', [])
    expect(delivery.available('webchat')).toBe(true)
    expect(delivery.available('feishu')).toBe(false)
  })
})

describe('withWebchatDelivery:按来源分流,不改变 Outbox 契约', () => {
  const fallbackCalls: string[] = []
  const fallback: ChannelsDelivery = {
    available: (source) => { fallbackCalls.push(`available:${source}`); return true },
    channelAllowed: (channel) => { fallbackCalls.push(`allowed:${channel.source}`); return true },
    send: () => { fallbackCalls.push('send'); return Promise.resolve('sent') },
  }

  it('webchat 归 WebchatDelivery,其他来源归兜底面', async () => {
    const delivered: { sessionId: string; receiptId: string }[] = []
    const combined = withWebchatDelivery(deliveryFor('alice', ['orchestrator-alice'], delivered), fallback)
    expect(combined.available('webchat')).toBe(true)
    expect(fallbackCalls).toEqual([])
    expect(combined.available('feishu')).toBe(true)
    expect(fallbackCalls).toEqual(['available:feishu'])
    await expect(combined.send(receiptOf('r-1', 'orchestrator-alice'))).resolves.toBe('sent')
    await expect(combined.send(receiptOf('r-2', 'x', 'feishu'))).resolves.toBe('sent')
    expect(fallbackCalls).toEqual(['available:feishu', 'send'])
    expect(delivered).toEqual([{ sessionId: 'orchestrator-alice', receiptId: 'r-1' }])
  })

  it('没有 webchat 面时原样返回兜底面(单渠道部署零变化)', () => {
    expect(withWebchatDelivery(undefined, fallback)).toBe(fallback)
  })
})
