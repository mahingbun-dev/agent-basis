/**
 * M-1 回归:账号 runtime 显式逐出/全量回收必须等待在飞写入排空(有界)后再关 SQLite。
 *
 * 场景:reply 回执 effect 正停在 `await channels.send(receipt)`：
 * - `runtime.evict` / `manager.disposeAccount` 不得在 send 返回前关库;
 * - send 返回后 receipt 先落 `sent`(settle 成功),随后才 close;
 * - 重建 runtime 后同一回执不重复投递(send 只调用过 1 次);
 * - `disposeAll` 串行 await,且顺序为 settle → close。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTasks } from '../src/plugin.ts'
import { AccountRuntimeManager } from '../src/session/account-runtime.ts'
import type { AccountContext } from '../src/session/account.ts'
import type { ChannelsDelivery, Receipt, TasksRuntime } from '../src/index.ts'
import type { Reply, ScopeResult, SourceScope, Trigger } from '../src/core/index.ts'
import { SOURCE, humanTrigger } from './fixtures/host.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tasks-dispose-drain-')) })
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

const testScope: SourceScope = {
  scope: ({ source }): ScopeResult =>
    source === SOURCE ? { listened: true, observed: true, row: 'main' } : { listened: false, reason: 'not_listened' },
}

const channelTrigger = (id: string, text: string): Trigger => humanTrigger(id, text, {
  channel: { source: 'feishu', thread: 'tasks:thread-1', address: { channelUserId: 'fs-user-1' } },
})

const enqueueAnswer = (runtime: TasksRuntime, id = '1'): Reply => {
  const trigger = channelTrigger(id, '@bot 修复登录回归')
  expect(runtime.engine.receive(trigger)).toBe('stored')
  return runtime.engine.reply({ purpose: 'answer', triggerId: trigger.id, text: '已安排修复,稍后回报' })
}

interface DeferredDelivery {
  readonly delivery: ChannelsDelivery
  readonly started: Promise<void>
  release(): void
  calls(): number
}

/** 可控 channels 投递面:send 停在 gate 上直到测试放行(模拟挂起的在飞回执)。 */
function deferredDelivery(): DeferredDelivery {
  let notifyStart: (() => void) | undefined
  let releaseGate: (() => void) | undefined
  const started = new Promise<void>((resolve) => { notifyStart = resolve })
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  let count = 0
  const delivery: ChannelsDelivery = {
    available: () => true,
    channelAllowed: () => true,
    send: async (_receipt: Receipt): Promise<'sent'> => {
      count += 1
      notifyStart?.()
      await gate
      return 'sent'
    },
  }
  return { delivery, started, release: () => { releaseGate?.() }, calls: () => count }
}

const mkAccount = (realm = 'alice'): AccountContext => ({
  realm, ownerId: 1, workspaceRoot: join(root, realm),
})

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('M-1:显式逐出等待在飞写入排空后再关库', () => {
  it('evict 等挂起 channels.send 落库(receipt=sent)再关库;重建 runtime 不重复投递', async () => {
    const d = deferredDelivery()
    mkdirSync(join(root, 'alice'), { recursive: true })
    const boot = (): TasksRuntime => createTasks({
      tenantRoot: root, realm: 'alice', passIntervalMs: 3_600_000, scope: testScope, channels: d.delivery,
    })
    const runtime = boot()
    try {
      const reply = enqueueAnswer(runtime)
      await d.started
      let evictSettled = false
      const eviction = runtime.evict('alice').then((value) => { evictSettled = true; return value })
      await sleep(20)
      // send 尚未返回:evict 不得提前完成,库仍可读写(receipt 仍 pending)。
      expect(evictSettled).toBe(false)
      expect(runtime.store.receipts.get(reply.id)?.status).toBe('pending')
      expect(d.calls()).toBe(1)
      d.release()
      await expect(eviction).resolves.toBe(true)
      // 重建 runtime:回执已持久化为 sent,不再重放(reply effect 行已删除)。
      const rebuilt = boot()
      try {
        await rebuilt.effects.idle('reply')
        expect(d.calls()).toBe(1)
        expect(rebuilt.store.receipts.get(reply.id)?.status).toBe('sent')
        expect(rebuilt.effects.pending('reply', reply.id)).toBe(false)
      } finally {
        await rebuilt.dispose()
      }
    } finally {
      await runtime.dispose()
    }
  })

  it('disposeAccount 串行等待异步 dispose:同 realm 重入等回收完成后再重建,不双建', async () => {
    const d = deferredDelivery()
    mkdirSync(join(root, 'alice'), { recursive: true })
    let builds = 0
    const manager = new AccountRuntimeManager<TasksRuntime>({
      create: (account) => {
        builds += 1
        return createTasks({
          tenantRoot: root, realm: account.realm, passIntervalMs: 3_600_000,
          scope: testScope, channels: d.delivery,
        })
      },
    })
    try {
      const account = mkAccount()
      const runtime = await manager.forAccount(account)
      const reply = enqueueAnswer(runtime)
      await d.started
      const closing = manager.disposeAccount('alice')
      let reentryDone = false
      const reentry = manager.forAccount(account).then((rt) => { reentryDone = true; return rt })
      await sleep(20)
      // 在册表已摘除(先停新活),但同 realm 新组装与回收 Promise 都在等 drain。
      expect(manager.get('alice')).toBeUndefined()
      expect(reentryDone).toBe(false)
      expect(builds).toBe(1)
      expect(runtime.store.receipts.get(reply.id)?.status).toBe('pending')
      d.release()
      await expect(closing).resolves.toBe(true)
      const rebuilt = await reentry
      expect(builds).toBe(2)
      expect(rebuilt).not.toBe(runtime)
      await rebuilt.effects.idle('reply')
      expect(d.calls()).toBe(1)
      expect(rebuilt.store.receipts.get(reply.id)?.status).toBe('sent')
      expect(rebuilt.effects.pending('reply', reply.id)).toBe(false)
    } finally {
      await manager.disposeAll({ includePinned: true })
    }
  })

  it('disposeAll 有在跑 effect 时先 drain(settle 落库)再关库', async () => {
    const d = deferredDelivery()
    mkdirSync(join(root, 'alice'), { recursive: true })
    const manager = new AccountRuntimeManager<TasksRuntime>({
      create: account => createTasks({
        tenantRoot: root, realm: account.realm, passIntervalMs: 3_600_000,
        scope: testScope, channels: d.delivery,
      }),
    })
    try {
      const runtime = await manager.forAccount(mkAccount())
      const reply = enqueueAnswer(runtime)
      await d.started
      const order: string[] = []
      const originalSettle = runtime.store.receipts.settle.bind(runtime.store.receipts)
      vi.spyOn(runtime.store.receipts, 'settle').mockImplementation((message, outcome) => {
        order.push('settle')
        originalSettle(message, outcome)
      })
      const originalClose = runtime.store.close.bind(runtime.store)
      vi.spyOn(runtime.store, 'close').mockImplementation(() => {
        order.push('close')
        originalClose()
      })
      let closingDone = false
      const closing = manager.disposeAll({ includePinned: true }).then((result) => { closingDone = true; return result })
      await sleep(20)
      expect(closingDone).toBe(false)
      expect(order).toEqual([])
      d.release()
      const result = await closing
      expect(result.disposed).toEqual(['alice'])
      expect(result.pinned).toEqual([])
      expect(order).toEqual(['settle', 'close'])
      // 落库结果可被新库连接读回(sent 已持久化)。
      const reopened = createTasks({
        tenantRoot: root, realm: 'alice', passIntervalMs: 3_600_000, scope: testScope, channels: d.delivery,
      })
      try {
        expect(reopened.store.receipts.get(reply.id)?.status).toBe('sent')
        expect(reopened.effects.pending('reply', reply.id)).toBe(false)
        expect(d.calls()).toBe(1)
      } finally {
        await reopened.dispose()
      }
    } finally {
      await manager.disposeAll({ includePinned: true })
    }
  })
})
