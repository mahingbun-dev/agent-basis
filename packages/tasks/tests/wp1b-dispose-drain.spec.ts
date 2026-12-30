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
import { Context } from '@deepseek-ai/cordis'
import { awaitWithin, createTasks } from '../src/plugin.ts'
import { AccountRuntimeManager } from '../src/session/account-runtime.ts'
import type { AccountContext } from '../src/session/account.ts'
import type { ChannelsDelivery, Receipt, TasksRuntime } from '../src/index.ts'
import type { Reply, ScopeResult, SourceScope, Trigger } from '../src/core/index.ts'
import type { SessionHostPorts } from '../src/session/sessions.ts'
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

  it('m-8:awaitWithin 超时分支在注入上限后放行并记录 label/kind/key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const started = Date.now()
    await awaitWithin(new Promise<void>(() => {}), 15, 'effects drain', () => 'kind=reply key=reply-1')
    expect(Date.now() - started).toBeLessThan(1_000)
    const line = String(warn.mock.calls.at(-1)?.[0])
    expect(line).toContain('关停等待超时')
    expect(line).toContain('label=effects drain')
    expect(line).toContain('kind=reply')
    expect(line).toContain('key=reply-1')
  })

  it('m-8:awaitWithin 失败分支记录 label/kind/key 后继续不抛出', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(awaitWithin(
      Promise.reject(new Error('模拟关停失败')), 100, 'executor shutdown', () => 'kind=executor key=shutdown',
    )).resolves.toBeUndefined()
    const line = String(warn.mock.calls.at(-1)?.[0])
    expect(line).toContain('关停步骤异常')
    expect(line).toContain('label=executor shutdown')
    expect(line).toContain('kind=executor')
    expect(line).toContain('key=shutdown')
    expect(line).toContain('模拟关停失败')
  })

  it('m-8:注入的 effects drain 超时生效,日志含在跑 effect 的 kind/key', async () => {
    const d = deferredDelivery()
    mkdirSync(join(root, 'alice'), { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const runtime = createTasks({
      tenantRoot: root, realm: 'alice', passIntervalMs: 3_600_000, scope: testScope, channels: d.delivery,
      disposeEffectsDrainTimeoutMs: 20,
    })
    try {
      const reply = enqueueAnswer(runtime)
      await d.started
      const started = Date.now()
      await runtime.dispose()
      expect(Date.now() - started).toBeLessThan(1_000)
      const line = warn.mock.calls.map(args => String(args[0])).find(text => text.includes('关停等待超时'))
      expect(line).toBeDefined()
      expect(line).toContain('label=effects drain')
      expect(line).toContain('kind=reply')
      expect(line).toContain(`key=${reply.id}`)
    } finally {
      d.release()
      await runtime.dispose()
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

  it('m-7:关停悬置窗内 effects/pass 已先停(不误写 attempts/due、不派发新行、周期不触发)', async () => {
    mkdirSync(join(root, 'alice'), { recursive: true })
    // 失败投递面:send 停在 gate 上,由测试拒绝以模拟在飞 effect 失败。
    let notifyStart: (() => void) | undefined
    let rejectSend: ((error: Error) => void) | undefined
    let sends = 0
    const started = new Promise<void>((resolve) => { notifyStart = resolve })
    const gate = new Promise<'sent'>((_, reject) => { rejectSend = reject })
    const delivery: ChannelsDelivery = {
      available: () => true,
      channelAllowed: () => true,
      send: async (): Promise<'sent'> => { sends += 1; notifyStart?.(); return gate },
    }
    // 最小宿主 session 服务束:让装配走真实 DshExecutor 分支(executor 关停步可悬置)。
    const ctx = new Context()
    ctx.reflect.provide('agents', { get: () => undefined, list: () => [] })
    const runtime = createTasks({
      tenantRoot: root, realm: 'alice', passIntervalMs: 20, scope: testScope, channels: delivery,
      sessionHost: { context: ctx, masterId: 'orchestrator-main', ports: {} as unknown as SessionHostPorts },
    })
    try {
      // 关停前 pass 周期确实在触发(否则下面的「悬置窗内不触发」不具回归意义)。
      const evaluateDue = vi.spyOn(runtime.engine, 'evaluateDue')
      await vi.waitFor(() => { expect(evaluateDue.mock.calls.length).toBeGreaterThan(0) }, { timeout: 1_000 })
      evaluateDue.mockClear()

      const reply = enqueueAnswer(runtime)
      await started
      const db = runtime.store.db
      const row = (id: string): { attempts: number; due: number } | undefined =>
        db.prepare("SELECT attempts, due FROM effect WHERE kind = 'reply' AND key = ?").get(id) as { attempts: number; due: number } | undefined
      const before = row(reply.id)
      expect(before?.attempts).toBe(0)
      expect(typeof before?.due).toBe('number')

      // executor 关停悬置:真实 DshExecutor.shutdown 被替换为可控 gate,复现逆序回放中
      // executor 步 await 至 12s 的窗口(此时 sources 已停、其余步尚未轮到)。
      let notifyShutdown: (() => void) | undefined
      let releaseShutdown: (() => void) | undefined
      const shutdownStarted = new Promise<void>((resolve) => { notifyShutdown = resolve })
      const shutdownGate = new Promise<void>((resolve) => { releaseShutdown = resolve })
      vi.spyOn(runtime.executor as { shutdown: () => Promise<void> }, 'shutdown').mockImplementation(() => {
        notifyShutdown?.()
        return shutdownGate
      })
      const disposing = runtime.dispose()
      await shutdownStarted
      expect(runtime.shutdown).not.toContain('executor')
      expect(runtime.shutdown).not.toContain('effects')

      // ① pass 周期已停:悬置窗超过 4 个周期,不接受任何周期触发。
      //  不放行 gate、不调用 runtime.pass()(其不检查定时器,无法验证 stop)。
      await sleep(100)
      expect(evaluateDue).not.toHaveBeenCalled()

      // ② effects 已停:关停开始后新入队的到期 reply 不得被派发。
      const second = enqueueAnswer(runtime, '2')
      await sleep(20)
      expect(sends).toBe(1)
      expect(runtime.effects.pending('reply', second.id)).toBe(true)
      expect(runtime.effects.running().some(task => task.kind === 'reply' && task.key === second.id)).toBe(false)

      // ③ 在飞 effect 失败时不得回写 attempts/due(留给下次 start 重试)。
      rejectSend?.(new Error('模拟在飞投递失败'))
      await sleep(20)
      expect(row(reply.id)).toEqual(before)
      expect(runtime.effects.running()).toEqual([])

      releaseShutdown?.()
      await disposing
      expect(runtime.shutdown).toContain('store')
      expect(runtime.shutdown.at(-1)).toBe('store')
    } finally {
      rejectSend?.(new Error('清理'))
      await runtime.dispose()
    }
  })
})
