/**
 * 60 号 WP1-b:多账号插件工厂(`defineMultiAccountTasksPlugin`)。
 *
 * 重点两条:
 * 1. **opt-in 不破旧形态**:未配置 `multiAccount` 时回落单账号装配,`ctx.tasks` 的域面
 *    (engine/settingsFace)与改造前同形——这是「同一模板行两种部署共用」的前提;
 * 2. **多账号形态**:`ctx.tasks.realm` 恒 `'*'`(不冒充某账号),域面按账号经 hub 取;
 *    健康键带 realm(§5.2 约束 3);工具面只注册一次(数量与账号数无关)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineMultiAccountTasksPlugin, type TasksHubWorld } from '../src/multi-plugin.ts'
import type { AccountContext } from '../src/session/account.ts'
import { masterSessionId } from '../src/session/sessions.ts'
import { MEMBER, SOURCE, humanTrigger } from './fixtures/host.ts'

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

/** 最小 cordis ctx 桩:provide/tools.include/on/systemPrompt 记录调用。 */
type ScopedTool = {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<unknown>
}
type ScopedSource = {
  get(name: string, scope?: unknown): ScopedTool | undefined
  getAll(scope?: unknown): readonly ScopedTool[]
}
let savedMaxRealms: string | undefined

beforeEach(() => {
  savedMaxRealms = process.env.ETERNA_TASKS_MAX_REALMS
  delete process.env.ETERNA_TASKS_MAX_REALMS
})

afterEach(() => {
  if (savedMaxRealms === undefined) delete process.env.ETERNA_TASKS_MAX_REALMS
  else process.env.ETERNA_TASKS_MAX_REALMS = savedMaxRealms
})

function fakeContext(): {
  ctx: never
  provided: { id: string; value: unknown }[]
  registered: { name: string }[]
  sources: { source: ScopedSource; disposed: boolean }[]
  sections: unknown[]
  disposers: (() => void)[]
} {
  const provided: { id: string; value: unknown }[] = []
  const registered: { name: string }[] = []
  const sources: { source: ScopedSource; disposed: boolean }[] = []
  const sections: unknown[] = []
  const disposers: (() => void)[] = []
  const ctx = {
    provide: (id: string, value: unknown) => { provided.push({ id, value }); return (): void => { provided.pop() } },
    tools: {
      include: (source: ScopedSource): (() => void) => {
        const row = { source, disposed: false }
        sources.push(row)
        for (const definition of source.getAll()) registered.push({ name: definition.name })
        return (): void => { row.disposed = true }
      },
    },
    on: (_event: string, _listener: unknown) => { const dispose = (): void => {}; disposers.push(dispose); return dispose },
    systemPrompt: { section: (section: unknown) => { sections.push(section); return (): void => { sections.pop() } } },
  }
  return { ctx: ctx as never, provided, registered, sources, sections, disposers }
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
      await dispose()
    } finally { cleanup() }
  })
})

describe('defineMultiAccountTasksPlugin:多账号形态', () => {
  it('ctx.tasks.realm 恒 * ;工具面只注册一次且数量与账号数无关', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice', 'bob'])
    try {
      const { ctx, provided, registered, sources } = fakeContext()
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
      // 域面不伪造:多账号聚合服务没有单账号的 engine;设置面/模型策略面为按 realm 分派的聚合面。
      expect(service?.engine).toBeUndefined()
      expect((service?.settingsFace as { readonly realm?: string } | undefined)?.realm).toBe('*')
      expect(service?.modelPolicyFace).toBeDefined()
      expect(typeof service?.hub).toBe('object')
      // 14 个工具名字,与 2 个账号无关(单次注册)。
      expect(registered).toHaveLength(14)
      expect(registered.filter(entry => entry.name === 'orchestrator_route')).toHaveLength(1)
      expect(sources).toHaveLength(1)
      const source = sources[0]!.source
      // 分面按 hub.isMasterSession:各账号主会话可见,陌生/worker(非 read)不可见。
      const route = source.get('orchestrator_route', { id: masterSessionId('alice') })
      expect(route).toBeDefined()
      expect(source.get('orchestrator_route', { id: masterSessionId('bob') })).toBeDefined()
      expect(source.get('orchestrator_route', { id: 'subagent-1' })).toBeUndefined()
      expect(source.get('orchestrator_route', { id: 'worker-alice\u0000t-1' })).toBeUndefined()
      expect(source.getAll({ id: masterSessionId('alice') })).toHaveLength(14)
      expect(source.getAll({ id: 'subagent-1' })).toEqual([])
      const read = source.get('orchestrator_read', { id: 'worker-alice\u0000t-1' })
      expect(read).toBeDefined()
      expect(source.get('orchestrator_read', { id: masterSessionId('alice') })).toBeDefined()
      expect(source.get('orchestrator_read', { id: 'subagent-1' })).toBeUndefined()
      // execute 失败关闭:即使绕过作用域拿到定义,陌生会话也不执行
      await expect(read!.execute({ resource: 'ticket/t-1/files' }, { agent: { id: 'subagent-1' } }))
        .rejects.toThrow('当前会话不可用')
      await expect(read!.execute({ resource: 'ticket/t-1/files' }, {}))
        .rejects.toThrow('当前会话不可用')
      await dispose()
      expect(sources[0]!.disposed).toBe(true)
      expect(source.getAll()).toEqual([])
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
      await dispose()
    } finally { cleanup() }
  })

  it('某账号工作区缺失:预热失败逐账号隔离、日志/health 暴露账号与原因,修复后可重建恢复', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // bob 的工作区不存在 → 该账号装配失败(createTasks 的 dirOf 解析不到目录即抛)。
      const broken: AccountContext = { realm: 'bob', ownerId: 9, workspaceRoot: join(accounts[0]!.workspaceRoot, 'missing') }
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        multiAccount: { accounts: () => [accounts[0]!, broken], directory: { accountOfSession: () => undefined } },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service.warm.failed.map(entry => entry.realm)).toEqual(['bob']) })
      expect(service.warm.warmed).toEqual(['alice'])
      const health = service.health()
      expect(health.state).toBe('error')
      expect(Object.keys(health.accounts).sort()).toEqual(['tasks:alice', 'tasks:bob'])
      expect(health.accounts['tasks:bob']).toMatchObject({ state: 'error' })
      expect(String((health.accounts['tasks:bob'] as { detail?: unknown }).detail)).toContain('预热失败')
      expect(String((health.accounts['tasks:bob'] as { detail?: unknown }).detail)).toContain('bob')
      // 失败日志带账号 + 原因,不静默吞掉。
      expect(errors.mock.calls.some(args =>
        String(args[0]).includes('账号 bob') && String(args[0]).includes('预热失败'))).toBe(true)
      // 修复工作区后按需预热成功:health 错误项清除。
      mkdirSync(broken.workspaceRoot, { recursive: true })
      const rebuilt = await service.warmAccount('bob')
      expect(rebuilt.realm).toBe('bob')
      expect(service.health().state).toBe('ready')
      expect(service.health().accounts['tasks:bob']).toMatchObject({ state: 'ready' })
      await dispose()
    } finally {
      errors.mockRestore()
      cleanup()
    }
  })
})

describe('defineMultiAccountTasksPlugin:冷账号按需ensure / 事件订阅仅一次 / 池配置', () => {
  it('ensure 装配冷账号(启动后新开通),非法/未知 realm fail-closed', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    try {
      const list: AccountContext[] = [accounts[0]!]
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        multiAccount: { accounts: () => list, directory: { accountOfSession: () => undefined } },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service.warm.warmed).toEqual(['alice']) })
      // 新账号在启动预热之后出现:runtime 仍冷,ensure 现场装配。
      const bob: AccountContext = { realm: 'bob', ownerId: 2, workspaceRoot: join(accounts[0]!.workspaceRoot, '..', 'bob') }
      mkdirSync(bob.workspaceRoot, { recursive: true })
      list.push(bob)
      expect(service.hub.get('bob')).toBeUndefined()
      await service.settingsFace.ensure?.('bob')
      expect(service.hub.get('bob')).toBeDefined()
      expect(service.settingsFace.read('bob').realm).toBe('bob')
      // 已装载的 quickly no-op
      await service.settingsFace.ensure?.('bob')
      // 未知/非法 realm 仍 fail-closed
      await expect(service.settingsFace.ensure?.('charisse')).rejects.toThrow(/未登记或不存在|未登记/)
      for (const bad of ['../x', '..', '_x', '.x', '-x', 'a/b', ' alice ']) {
        await expect(service.settingsFace.ensure?.(bad), `ensure(${JSON.stringify(bad)})`).rejects.toThrow(/非法|未登记/)
        await expect(service.warmAccount(bad), `warmAccount(${JSON.stringify(bad)})`).rejects.toThrow(/非法|未登记/)
      }
      await expect(service.settingsFace.ensure?.()).rejects.toThrow(/必须显式提供/)
      await dispose()
    } finally { cleanup() }
  })

  it('重复 forSession 不重复订阅:每个账号只订阅一次、事件只转发一次;unsubscribe 后退订', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    try {
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        scope: { scope: () => ({ listened: true, observed: true, row: 'main' as const }) },
        multiAccount: {
          accounts: () => accounts,
          directory: {
            accountOfSession: sessionId => accounts.find(entry => sessionId === masterSessionId(entry.realm)),
          },
        },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await service.warmAccount('alice')
      const runtime = service.hub.get('alice')!
      const events: Array<{ type: string; realm: string }> = []
      const unsubscribe = service.subscribe((event) => { events.push({ type: event.type, realm: event.realm }) })
      // 多次 forSession 共享同一 runtime,不得重复挂订阅监听。
      for (let i = 0; i < 5; i += 1) {
        const route = await service.hub.forSession(masterSessionId('alice'))
        expect(route.ok).toBe(true)
      }
      expect(runtime.engine.receive(humanTrigger('1', 'hello'))).toBe('stored')
      expect(events.filter(event => event.type === 'trigger.received')).toEqual([{ type: 'trigger.received', realm: 'alice' }])
      unsubscribe()
      runtime.engine.receive(humanTrigger('2', 'hello again'))
      expect(events.filter(event => event.type === 'trigger.received')).toHaveLength(1)
      await dispose()
    } finally { cleanup() }
  })

  it('活动工作保护:open 工单/未结算 effect 的账号在 LRU/idle 回收中保留,空闲账号被回收', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tasks-multi-pinned-'))
    const mk = (realm: string, ownerId: number): AccountContext => {
      const workspaceRoot = join(root, realm)
      mkdirSync(workspaceRoot, { recursive: true })
      return { realm, ownerId, workspaceRoot }
    }
    const a = mk('aa', 1)
    const b = mk('bb', 2)
    const c = mk('cc', 3)
    const d = mk('dd', 4)
    const e = mk('ee', 5)
    const list: AccountContext[] = [a, b]
    const { ctx, provided } = fakeContext()
    let now = 100
    try {
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        maxRealms: 3,
        idleMs: 50,
        now: () => now,
        scope: { scope: () => ({ listened: true, observed: true, row: 'main' as const }) },
        multiAccount: { accounts: () => list, directory: { accountOfSession: () => undefined } },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service.warm.warmed).toEqual(['aa', 'bb']) })
      const rtA = service.hub.get('aa')!
      const rtB = service.hub.get('bb')!
      // a:开出一张 open 工单(pinned 判据 1)。
      rtA.store.saveSettings({ policy: { sources: { [SOURCE]: { allowed: [{ id: MEMBER, name: 'Alice' }] } } } })
      const trigger = humanTrigger('1', '@bot 修复登录回归')
      expect(rtA.engine.receive(trigger)).toBe('stored')
      rtA.pass()
      const candidate = rtA.engine.candidate(trigger.id)
      expect(candidate).toBeDefined()
      rtA.engine.candidateDelivered(candidate!.evalId)
      const decision = rtA.engine.decide(trigger.id, {
        kind: 'accept', title: '修复登录回归', scope: 'Do the work described by the request.', reason: 'explicit request',
        delegation: {
          objective: 'Fix the reported regression.', outputFormat: 'A patch plus a summary.',
          toolGuidance: 'Use tools.', taskBoundaries: 'Only the reported defect.',
        },
      })
      expect(decision.ticketId).toBeDefined()
      expect(rtA.stats().tickets.open).toBeGreaterThan(0)
      // b:未结算 effect 行(notice 无 handler → 保持排队;pinned 判据 2)。
      rtB.effects.enqueue('notice', 'pinned-notice', { value: {}, summary: 'pinned' })
      expect(rtB.query('SELECT 1 FROM effect LIMIT 1')).toHaveLength(1)

      // LRU:池上限 3,加入 c、d 后超限;c 最旧且空闲被逐出,a/b 活动保留。
      list.push(c)
      await service.warmAccount('cc')
      list.push(d)
      await service.warmAccount('dd')
      expect(service.hub.get('cc')).toBeUndefined()
      expect(service.hub.get('aa')).toBe(rtA)
      expect(service.hub.get('bb')).toBe(rtB)
      expect(service.hub.get('dd')).toBeDefined()

      // idle:推进时钟后加入 e;空闲 d 被回收,a/b 虽闲置但活动仍保留。
      now = 1_000
      list.push(e)
      await service.warmAccount('ee')
      expect(service.hub.get('dd')).toBeUndefined()
      expect(service.hub.get('aa')).toBe(rtA)
      expect(service.hub.get('bb')).toBe(rtB)
      expect(service.hub.get('ee')).toBeDefined()
      await dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('accounts() 抛错:已装载账号仍可用,未装载抛 directory-unavailable(不误报 unknown-account),health 暴露目录错误', async () => {
    const { accounts, cleanup } = tenantRootOf(['alice'])
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let failing = false
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        multiAccount: {
          accounts: () => {
            if (failing) throw new Error('账号目录 IO 失败')
            return accounts
          },
          directory: { accountOfSession: () => undefined },
        },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service.warm.warmed).toEqual(['alice']) })
      expect(service.health().state).toBe('ready')

      failing = true
      // 已装载 runtime 不依赖目录可读性:ensure 仍 no-op,读写照常。
      await expect(service.settingsFace.ensure?.('alice')).resolves.toBeUndefined()
      expect(service.settingsFace.read('alice').realm).toBe('alice')

      // 未装载账号:目录读取失败必须区别于 unknown-account。
      await expect(service.settingsFace.ensure?.('bob')).rejects.toMatchObject({
        name: 'TasksRealmFailure', code: 'directory-unavailable', realm: 'bob',
      })
      await expect(service.warmAccount('bob')).rejects.toMatchObject({
        name: 'TasksRealmFailure', code: 'directory-unavailable', realm: 'bob',
      })
      const health = service.health()
      expect(health.state).toBe('error')
      expect(health.accounts['tasks:directory']).toMatchObject({ state: 'error' })
      expect(health.accounts['tasks:bob']).toMatchObject({ state: 'error' })
      expect(String((health.accounts['tasks:bob'] as { detail?: unknown }).detail)).toContain('目录读取失败')
      // 日志按一次去重,不随请求刷屏。
      expect(errors.mock.calls.filter(args => String(args[0]).startsWith('[tasks] 账号目录读取失败'))).toHaveLength(1)

      // 目录恢复:健康错误清除,新账号可按需预热。
      failing = false
      expect(service.realms()).toContain('alice')
      const recovered = service.health()
      expect(recovered.state).toBe('ready')
      expect(recovered.accounts['tasks:directory']).toBeUndefined()
      expect(recovered.accounts['tasks:bob']).toBeUndefined()
      await dispose()
    } finally {
      errors.mockRestore()
      cleanup()
    }
  })

  it('maxRealms/idleMs/now 与 ETERNA_TASKS_MAX_REALMS 在 hub 侧生效', async () => {
    const { accounts, cleanup } = tenantRootOf(['aa', 'bb', 'cc'])
    try {
      let now = 100
      const { ctx, provided } = fakeContext()
      const plugin = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        maxRealms: 2,
        idleMs: 50,
        now: () => now,
        multiAccount: { accounts: () => accounts, directory: { accountOfSession: () => undefined } },
      })
      const dispose = plugin.apply(ctx)
      const service = provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service.warm.warmed).toEqual(['aa', 'bb', 'cc']) })
      // 预热 c 后超过上限,最久未使用的 a 被逐出;b/c 保留。
      expect([...service.hub.view().realms].sort()).toEqual(['bb', 'cc'])
      // 闲置回收:推进时钟超过 idleMs 后访问 c 触发回收 b。
      now = 1_000
      await service.warmAccount('cc')
      await service.settingsFace.ensure?.('cc')
      expect(service.hub.get('bb')).toBeUndefined()
      await dispose()

      // env 优先于 options:ETERNA_TASKS_MAX_REALMS=1 时池上限为 1。
      process.env.ETERNA_TASKS_MAX_REALMS = '1'
      const second = fakeContext()
      const plugin2 = defineMultiAccountTasksPlugin({
        realm: 'ignored',
        maxRealms: 3,
        multiAccount: { accounts: () => accounts, directory: { accountOfSession: () => undefined } },
      })
      const dispose2 = plugin2.apply(second.ctx)
      const service2 = second.provided.find(entry => entry.id === 'tasks')?.value as TasksHubWorld
      await vi.waitFor(() => { expect(service2.warm.warmed).toEqual(['aa', 'bb', 'cc']) })
      expect(service2.hub.view().realms).toEqual(['cc'])
      await dispose2()
    } finally {
      Reflect.deleteProperty(process.env, 'ETERNA_TASKS_MAX_REALMS')
      cleanup()
    }
  })
})
