/**
 * 60 号 WP1-b:账号路由器与单注册工具代理(§5.2 约束 1/2 的可独立验证切片)。
 *
 * 覆盖:
 * - 会话 → 账号解析 fail-closed(匿名会话不落任何默认账号);
 * - 同账号并发 route 共享 in-flight(工具并发调用不双建 runtime);
 * - 装配失败结构化(带 realm 与原因),且不冒充解析失败;
 * - routedTool 名字/描述/schema 来自模板(宿主层单次注册的前提),执行委派到内层;
 * - 内层工具每次现取(热改/不同账号不同实例),agent 原样透传。
 */
import { describe, expect, it } from 'vitest'
import { AccountRouter, AccountRouteToolError, accountRouteFailureMessage, routedTool, routeFailureOf, sessionIdOfAgent } from '../src/session/account-router.ts'
import { AccountRuntimeError, AccountRuntimeManager } from '../src/session/account-runtime.ts'
import type { AccountContext } from '../src/session/account.ts'
import { tool } from '../src/tools/tool.ts'
import { z } from 'zod'

const ctx = (realm: string, ownerId = 1): AccountContext => ({ realm, ownerId, workspaceRoot: `/srv/workspaces/${realm}` })

/** 会话归属:两个账号各一个主会话 + 一个不属于任何账号的宿主内部会话。 */
const directory = {
  accountOfSession: (sessionId: string): AccountContext | undefined => {
    if (sessionId === 'orchestrator-alice') return ctx('alice', 1)
    if (sessionId === 'orchestrator-bob') return ctx('bob', 2)
    return undefined
  },
}

const managerOf = (created: string[]): AccountRuntimeManager<{ readonly realm: string; dispose(): void }> =>
  new AccountRuntimeManager({ create: (account) => { created.push(account.realm); return { realm: account.realm, dispose: () => {} } } })

describe('会话 → 账号解析', () => {
  it('归一化会话 id:空白与未知会话一律 undefined(不猜账号)', () => {
    const router = new AccountRouter({ manager: managerOf([]), directory })
    expect(router.accountOf('orchestrator-alice')?.realm).toBe('alice')
    expect(router.accountOf('')).toBeUndefined()
    expect(router.accountOf('orchestrator-carol')).toBeUndefined()
    expect(router.accountOf('subagent-1')).toBeUndefined()
  })

  it('route 到正确账号,并为每个账号各建一次 runtime', async () => {
    const created: string[] = []
    const router = new AccountRouter({ manager: managerOf(created), directory })
    const a = await router.route('orchestrator-alice')
    const b = await router.route('orchestrator-bob')
    expect(a.ok && a.runtime.realm).toBe('alice')
    expect(b.ok && b.runtime.realm).toBe('bob')
    expect(created).toEqual(['alice', 'bob'])
  })

  it('匿名/未知会话:route 失败为 anonymous,且不建任何 runtime', async () => {
    const created: string[] = []
    const router = new AccountRouter({ manager: managerOf(created), directory })
    const result = await router.route('subagent-1')
    expect(result.ok ? undefined : result.failure).toEqual({ code: 'anonymous' })
    expect(created).toEqual([])
  })

  it('同账号并发 route 只建一次(工具并发调用共享 in-flight)', async () => {
    let built = 0
    const manager = new AccountRuntimeManager<{ readonly realm: string; dispose(): void }>({
      create: async (account) => {
        built += 1
        await new Promise((resolve) => { setTimeout(resolve, 5) })
        return { realm: account.realm, dispose: () => {} }
      },
    })
    const router = new AccountRouter({ manager, directory })
    const results = await Promise.all(Array.from({ length: 4 }, () => router.route('orchestrator-alice')))
    expect(built).toBe(1)
    const realms = new Set(results.map(result => (result.ok ? result.runtime.realm : 'failed')))
    expect(realms).toEqual(new Set(['alice']))
  })

  it('装配失败:结构化 runtimeUnavailable(带 realm),不是 anonymous', async () => {
    const manager = new AccountRuntimeManager<{ readonly realm: string; dispose(): void }>({
      create: () => { throw new Error('库打不开') },
    })
    const router = new AccountRouter({ manager, directory })
    const result = await router.route('orchestrator-alice')
    const failure = result.ok ? undefined : result.failure
    expect(failure?.code).toBe('runtimeUnavailable')
    if (failure?.code !== 'runtimeUnavailable') throw new Error('应为 runtimeUnavailable')
    expect(failure.realm).toBe('alice')
    expect(failure.detail).toContain('库打不开')
  })
})

describe('routedTool:单次注册、执行期分派', () => {
  const template = tool({
    name: 'orchestrator_demo',
    description: '演示工具',
    schema: z.object({ value: z.string() }).strict(),
    execute: () => Promise.resolve('template'),
  })

  it('名字/描述/schema 与模板一致(宿主层注册不需要账号)', () => {
    const proxy = routedTool(template, () => Promise.resolve(template))
    expect(proxy.name).toBe(template.name)
    expect(proxy.description).toBe(template.description)
    expect(proxy.schema).toBe(template.schema)
  })

  it('执行委派到 resolve 现取的内层工具,agent 原样透传', async () => {
    const seen: unknown[] = []
    const inner = tool({
      name: template.name,
      description: template.description,
      schema: z.object({ value: z.string() }).strict(),
      execute: (args, _signal, agent) => { seen.push([args, agent]); return Promise.resolve('inner') },
    })
    const proxy = routedTool(template, () => Promise.resolve(inner))
    const agent = { id: 'orchestrator-alice' }
    const result = await proxy.execute({ value: 'x' }, new AbortController().signal, agent)
    expect(result).toBe('inner')
    expect(seen).toEqual([[{ value: 'x' }, agent]])
  })

  it('resolve 抛路由错误时原样上抛(装配面映射成可行动文案,不静默回退)', async () => {
    const proxy = routedTool(template, () => Promise.reject(new AccountRouteToolError({ code: 'anonymous' })))
    await expect(proxy.execute({ value: 'x' }, new AbortController().signal)).rejects.toBeInstanceOf(AccountRouteToolError)
  })
})

describe('错误面', () => {
  it('routeFailureOf:路由错误取原 failure;装配错误映射为 runtimeUnavailable', () => {
    const routed = new AccountRouteToolError({ code: 'missingWorkspace', realm: 'alice', expected: '/srv/alice' })
    expect(routeFailureOf('alice', routed)).toEqual({ code: 'missingWorkspace', realm: 'alice', expected: '/srv/alice' })
    const assembled = routeFailureOf('bob', new AccountRuntimeError('bob', new Error('boom')))
    expect(assembled.code).toBe('runtimeUnavailable')
    expect(assembled.code === 'runtimeUnavailable' ? assembled.detail : '').toContain('boom')
  })

  it('失败文案可行动且不泄露其他账号(每种码都有中文提示)', () => {
    for (const failure of [
      { code: 'anonymous' } as const,
      { code: 'unknownAccount', principal: 'u1' } as const,
      { code: 'missingWorkspace', realm: 'alice', expected: '/srv/alice' } as const,
      { code: 'workspaceMismatch', realm: 'alice', expected: '/a', actual: '/b' } as const,
      { code: 'runtimeUnavailable', realm: 'alice', detail: '库打不开' } as const,
    ]) {
      const message = accountRouteFailureMessage(failure)
      expect(message.length).toBeGreaterThan(0)
      // 不泄露「另一个账号」的存在:只有本账号名可以出现。
      expect(message).not.toContain('bob')
    }
  })

  it('sessionIdOfAgent:容忍非字符串/缺席(宿主桩与真实 Agent 同一读法)', () => {
    expect(sessionIdOfAgent({ id: 'orchestrator-alice' })).toBe('orchestrator-alice')
    expect(sessionIdOfAgent({ id: 42 })).toBeUndefined()
    expect(sessionIdOfAgent({})).toBeUndefined()
    expect(sessionIdOfAgent(undefined)).toBeUndefined()
    expect(sessionIdOfAgent(null)).toBeUndefined()
  })
})
