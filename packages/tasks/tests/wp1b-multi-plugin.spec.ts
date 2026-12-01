/**
 * 60 号 WP1-b:多账号插件工厂(`defineMultiAccountTasksPlugin`)。
 *
 * 重点两条:
 * 1. **opt-in 不破旧形态**:未配置 `multiAccount` 时回落单账号装配,`ctx.tasks` 的域面
 *    (engine/settingsFace)与改造前同形——这是「同一模板行两种部署共用」的前提;
 * 2. **多账号形态**:`ctx.tasks.realm` 恒 `'*'`(不冒充某账号),域面按账号经 hub 取;
 *    健康键带 realm(§5.2 约束 3);工具面只注册一次(数量与账号数无关)。
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineMultiAccountTasksPlugin } from '../src/multi-plugin.ts'
import type { AccountContext } from '../src/session/account.ts'
import { masterSessionId } from '../src/session/sessions.ts'

/** 临时租户根:每账号工作区目录必须先存在(fail-closed 不开库)。 */
function tenantRootOf(realms: readonly string[]): { root: string; accounts: AccountContext[]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'tasks-multi-'))
  const accounts = realms.map((realm, index) => {
    const workspaceRoot = join(root, realm)
    mkdirSync(workspaceRoot, { recursive: true })
    return { realm, ownerId: index + 1, workspaceRoot }
  })
  return { root, accounts, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}

/** 最小 cordis ctx 桩:provide/tools.register/on/systemPrompt 记录调用。 */
function fakeContext(): {
  ctx: never
  provided: { id: string; value: unknown }[]
  registered: { name: string; when?: (activation: { agent: { id: string } }) => boolean }[]
  sections: unknown[]
  disposers: (() => void)[]
} {
  const provided: { id: string; value: unknown }[] = []
  const registered: { name: string; when?: (activation: { agent: { id: string } }) => boolean }[] = []
  const sections: unknown[] = []
  const disposers: (() => void)[] = []
  const ctx = {
    provide: (id: string, value: unknown) => { provided.push({ id, value }); return (): void => { provided.pop() } },
    tools: {
      register: (definition: { name: string }, options?: { when?: (activation: { agent: { id: string } }) => boolean }) => {
        registered.push({ name: definition.name, ...(options?.when === undefined ? {} : { when: options.when }) })
        return (): void => { registered.splice(registered.findIndex(entry => entry.name === definition.name), 1) }
      },
    },
    on: (_event: string, _listener: unknown) => { const dispose = (): void => {}; disposers.push(dispose); return dispose },
    systemPrompt: { section: (section: unknown) => { sections.push(section); return (): void => { sections.pop() } } },
  }
  return { ctx: ctx as never, provided, registered, sections, disposers }
}

describe('defineMultiAccountTasksPlugin:单账号回落', () => {
  it('未配置 multiAccount:ctx.tasks 是单账号 runtime(engine/settingsFace 俱在)', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    try {
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({ realm: 'alice', dirOf: () => accounts[0]!.workspaceRoot })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as Record<string, unknown> | undefined
      expect(service).toBeDefined()
      expect(service?.realm).toBe('alice')
      expect(typeof service?.engine).toBe('object')
      expect(service?.settingsFace).toBeDefined()
      expect(service?.hub).toBeUndefined()
      dispose()
    } finally { cleanup() }
  })
})

describe('defineMultiAccountTasksPlugin:多账号形态', () => {
  it('ctx.tasks.realm 恒 * ;工具面只注册一次且数量与账号数无关', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice', 'bob'])
    try {
      const { ctx, provided, registered } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        multiAccount: {
          accounts: () => accounts,
          directory: { accountOfSession: sessionId => accounts.find(entry => sessionId === masterSessionId(entry.realm)) },
        },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as Record<string, unknown> | undefined
      expect(service).toBeDefined()
      expect(service?.realm).toBe('*')
      // 域面不伪造:多账号聚合服务没有单账号的 engine/settingsFace。
      expect(service?.engine).toBeUndefined()
      expect(service?.settingsFace).toBeUndefined()
      expect(typeof service?.hub).toBe('object')
      // 14 个工具名字,与 2 个账号无关(单次注册)。
      expect(registered).toHaveLength(14)
      expect(registered.filter(entry => entry.name === 'orchestrator_route')).toHaveLength(1)
      // 分面谓词按 hub.isMasterSession:陌生会话不可见。
      const route = registered.find(entry => entry.name === 'orchestrator_route')
      expect(route?.when?.({ agent: { id: masterSessionId('alice') } })).toBe(true)
      expect(route?.when?.({ agent: { id: 'subagent-1' } })).toBe(false)
      const read = registered.find(entry => entry.name === 'orchestrator_read')
      expect(read?.when?.({ agent: { id: 'worker-alice\u0000t-1' } })).toBe(true)
      dispose()
    } finally { cleanup() }
  })

  it('健康键带 realm(§5.2 约束 3);启动预热按账号恢复', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice', 'bob'])
    try {
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        channelClients: undefined,
        multiAccount: { accounts: () => accounts, directory: { accountOfSession: () => undefined } },
      } as never)
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as {
        health(): { state: string; accounts: Record<string, unknown> }
        warm: { warmed: readonly string[] }
        hub: { view(): { realms: readonly string[] } }
      }
      await vi.waitFor(() => { expect(service.warm.warmed).toEqual(['alice', 'bob']) })
      const health = service.health()
      expect(Object.keys(health.accounts).sort()).toEqual(['tasks:alice', 'tasks:bob'])
      expect(health.state).toBe('ready')
      expect(service.hub.view().realms).toEqual(['alice', 'bob'])
      dispose()
    } finally { cleanup() }
  })

  it('某账号工作区缺失:预热失败逐账号隔离,其他账号照常就绪', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    try {
      // bob 的工作区不存在 → 该账号装配失败(createTasks 的 dirOf 解析不到目录即抛)。
      const broken: AccountContext = { realm: 'bob', ownerId: 9, workspaceRoot: join(accounts[0]!.workspaceRoot, 'missing') }
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        multiAccount: { accounts: () => [accounts[0]!, broken], directory: { accountOfSession: () => undefined } },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as {
        warm: { warmed: readonly string[]; failed: readonly { realm: string }[] }
        health(): { state: string; accounts: Record<string, unknown> }
      }
      await vi.waitFor(() => { expect(service.warm.failed.map(entry => entry.realm)).toEqual(['bob']) })
      expect(service.warm.warmed).toEqual(['alice'])
      expect(Object.keys(service.health().accounts)).toEqual(['tasks:alice'])
      dispose()
    } finally { cleanup() }
  })
})
