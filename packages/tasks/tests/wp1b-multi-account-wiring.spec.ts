/**
 * 60 号 WP1-b:多账号装配编排(单次注册、按会话分派)与跨账号负向守卫。
 *
 * 这组用例直接对应 60 号 §16.1 的验收项:
 * - MA-04:B 打开工作台/SSE 只见自己的 runtime,A 的 Ticket/master/worker 不可见;
 * - MA-05:B 猜 A 的 session id 调工具 → 拒绝(不落到 A 的 runtime);
 * - MA-07:工具/webchat/section 只注册一次,按账号正确分派。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  installMultiAccountWebchat, multiAccountActiveTickets, routedOrchestratorTools, toolVisibleOn,
} from '../src/session/multi-account-wiring.ts'
import { TasksHub } from '../src/session/tasks-hub.ts'
import { AccountRouteToolError } from '../src/session/account-router.ts'
import type { AccountContext } from '../src/session/account.ts'
import { masterSessionId } from '../src/session/sessions.ts'
import type { OrchestratorToolsHost } from '../src/tools/orchestrator.ts'

const ctx = (realm: string, ownerId: number): AccountContext => ({ realm, ownerId, workspaceRoot: `/srv/workspaces/${realm}` })

/** 会话归属:每账号 orchestrator 主会话 + 一个 worker 会话;其余未知。 */
const directory = {
  accountOfSession: (sessionId: string): AccountContext | undefined => {
    for (const [realm, ownerId] of [['alice', 1], ['bob', 2]] as const) {
      if (sessionId === masterSessionId(realm) || sessionId === `worker-${realm}\u0000t-1`) return ctx(realm, ownerId)
    }
    return undefined
  },
}

interface FakeRuntime {
  readonly realm: string
  readonly masterId: string
  readonly received: { actorId: string; text: string }[]
  passes: number
  disposed: boolean
  readonly board: { claim(name: string, entry: { state: 'ready'; detail: string; at: string }): unknown }
  readonly engine: { receive(trigger: { actor: { id: string }; text: string }): 'stored' | 'duplicate' | 'filtered' }
  readonly activeTickets: {
    readonly name: string
    readonly order: number
    readonly interpolate: false
    refresh(): void
    currentText(): string
    text(assembly: { agent?: unknown }): string
  }
  pass(): void
  dispose(): void
}

const runtimeOf = (account: AccountContext): FakeRuntime => {
  const received: { actorId: string; text: string }[] = []
  const runtime: FakeRuntime = {
    realm: account.realm,
    masterId: masterSessionId(account.realm),
    received,
    passes: 0,
    disposed: false,
    board: { claim: (): unknown => ({}) },
    engine: {
      receive: (trigger) => {
        received.push({ actorId: trigger.actor.id, text: trigger.text })
        return 'stored'
      },
    },
    activeTickets: {
      name: 'active-tickets',
      order: 0,
      interpolate: false,
      refresh: (): void => {},
      currentText: (): string => `${account.realm} 的清单`,
      text: (assembly: { agent?: unknown }): string =>
        (assembly.agent as { readonly id?: string } | undefined)?.id === masterSessionId(account.realm)
          ? `${account.realm} 的清单`
          : '',
    },
    pass: (): void => { runtime.passes += 1 },
    dispose: (): void => { runtime.disposed = true },
  }
  return runtime
}

const hubWith = (calls: string[]): TasksHub<FakeRuntime> =>
  new TasksHub<FakeRuntime>({
    create: (account) => { calls.push(account.realm); return runtimeOf(account) },
    directory,
  })

/** 最小 OrchestratorToolsHost 桩:requestStatus 记录 realm;其余方法按需抛错(未用到即不炸)。 */
const requestStatusHost = (runtime: FakeRuntime, seen: string[]): OrchestratorToolsHost => ({
  engine: { requestStatus: () => { seen.push(runtime.realm); return false } },
  // routed() 回包会按 tickId 取工单卡;桩里没有工单 → undefined(回包不带 ticket 节)。
  store: { tickets: { get: () => undefined } },
  requestPass: (): void => {},
} as unknown as OrchestratorToolsHost)

describe('routedOrchestratorTools:单次注册、执行期分派(MA-07)', () => {
  it('工具集合与账号数无关:14 个名字一次给出', () => {
    const hub = hubWith([])
    const tools = routedOrchestratorTools(hub, () => { throw new Error('不应构造模板宿主') })
    expect(tools.map(entry => entry.name).sort()).toEqual([
      'orchestrator_eval', 'orchestrator_eval_decide', 'orchestrator_eval_read', 'orchestrator_policy_sync',
      'orchestrator_prompts_save', 'orchestrator_read', 'orchestrator_reply', 'orchestrator_route',
      'orchestrator_settings_save', 'orchestrator_thread_unsubscribe', 'orchestrator_ticket_note',
      'orchestrator_ticket_request_status', 'orchestrator_ticket_retry', 'orchestrator_trigger_requeue',
    ])
  })

  it('A 的会话执行 → A 的 runtime;B 的会话执行 → B 的 runtime(不串)', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const seen: string[] = []
    const tools = routedOrchestratorTools(hub, runtime => requestStatusHost(runtime, seen))
    const requestStatus = tools.find(entry => entry.name === 'orchestrator_ticket_request_status')
    if (requestStatus === undefined) throw new Error('缺 orchestrator_ticket_request_status')
    const signal = new AbortController().signal
    await requestStatus.execute({ ticket_id: 't-1' }, signal, { id: masterSessionId('alice') })
    await requestStatus.execute({ ticket_id: 't-1' }, signal, { id: masterSessionId('bob') })
    expect(seen).toEqual(['alice', 'bob'])
    expect(created).toEqual(['alice', 'bob'])
  })

  it('MA-05:B 用陌生会话 id(含 A 的 worker id 前缀)调用 → 拒绝,不碰 A 的 runtime', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const hostOf = vi.fn(() => ({}) as OrchestratorToolsHost)
    const tools = routedOrchestratorTools(hub, hostOf)
    const tool = tools.find(entry => entry.name === 'orchestrator_ticket_retry')
    if (tool === undefined) throw new Error('缺 orchestrator_ticket_retry')
    const failure = await tool.execute({ ticket_id: 't-9' }, new AbortController().signal, { id: 'subagent-1' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AccountRouteToolError)
    expect((failure as AccountRouteToolError).failure).toEqual({ code: 'anonymous' })
    expect(created).toEqual([])
    expect(hostOf).not.toHaveBeenCalled()
  })

  it('agent 缺席(非宿主执行上下文)同样拒绝,而不是落到某个默认账号', async () => {
    const hub = hubWith([])
    const tools = routedOrchestratorTools(hub, () => ({}) as OrchestratorToolsHost)
    const tool = tools.find(entry => entry.name === 'orchestrator_ticket_retry')
    if (tool === undefined) throw new Error('缺 orchestrator_ticket_retry')
    const failure = await tool.execute({ ticket_id: 't-1' }, new AbortController().signal, undefined).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AccountRouteToolError)
  })

  it('同账号重复调用不重复构造内层工具(WeakMap 缓存)', async () => {
    const hub = hubWith([])
    let built = 0
    const hostOf = (runtime: FakeRuntime): OrchestratorToolsHost => {
      built += 1
      return requestStatusHost(runtime, [])
    }
    const tools = routedOrchestratorTools(hub, hostOf)
    const tool = tools.find(entry => entry.name === 'orchestrator_ticket_request_status')
    if (tool === undefined) throw new Error('缺工具')
    const signal = new AbortController().signal
    await tool.execute({ ticket_id: 't-1' }, signal, { id: masterSessionId('alice') })
    await tool.execute({ ticket_id: 't-1' }, signal, { id: masterSessionId('alice') })
    expect(built).toBe(1)
  })
})

describe('toolVisibleOn:角色分面(MA-04)', () => {
  const hub = hubWith([])

  it('各账号主会话可见;worker 会话只见共享 read;陌生会话一律不可见', () => {
    const router = toolVisibleOn(hub, { shareRead: false })
    expect(router({ id: masterSessionId('alice') })).toBe(true)
    expect(router({ id: masterSessionId('bob') })).toBe(true)
    expect(router({ id: 'worker-alice\u0000t-1' })).toBe(false)
    expect(router({ id: 'subagent-1' })).toBe(false)
    const shared = toolVisibleOn(hub, { shareRead: true })
    expect(shared({ id: 'worker-alice\u0000t-1' })).toBe(true)
    expect(shared({ id: 'subagent-1' })).toBe(false)
  })

  it('★多账号下不再有「无 masterId 就放宽」的基线:陌生会话不得看到路由工具', () => {
    // 单账号时代 masterId 缺席会把「非 worker 会话」全放行;多账号下那等于把 A 的主会话
    // 工具面暴露到任意会话。本判定按 hub.isMasterSession fail-closed。
    expect(toolVisibleOn(hub, { shareRead: false })({ id: 'orchestrator-carol' })).toBe(false)
  })

  it('缺 agent/无会话 id fail-closed;session.id 兼容取径', () => {
    const router = toolVisibleOn(hub, { shareRead: false })
    expect(router(undefined)).toBe(false)
    expect(router(null)).toBe(false)
    expect(router({})).toBe(false)
    expect(router({ id: '' })).toBe(false)
    expect(router({ session: { id: masterSessionId('alice') } })).toBe(true)
    const shared = toolVisibleOn(hub, { shareRead: true })
    expect(shared(undefined)).toBe(false)
    expect(shared({ id: '' })).toBe(false)
  })
})

describe('installMultiAccountWebchat:一次安装、按账号分派', () => {
  const fakeContext = (): { context: never; emit: (sessionId: string, text: string) => void } => {
    const listeners: ((session: { id: string }, event: never) => void)[] = []
    const context = { on: (_event: string, listener: (session: { id: string }, event: never) => void) => {
      listeners.push(listener)
      return () => { listeners.splice(listeners.indexOf(listener), 1) }
    } } as never
    return {
      context,
      emit: (sessionId, text) => {
        for (const listener of listeners) {
          listener({ id: sessionId }, { type: 'user/message', time: 1, data: {
            id: `m-${text}`, source: { kind: 'user' }, content: [{ type: 'text', text }],
          } } as never)
        }
      },
    }
  }

  it('A 主会话的用户消息进 A 的 runtime;B 主会话的进 B(各自 pass 一次)', async () => {
    const created: string[] = []
    const hub = hubWith(created)
    const { context, emit } = fakeContext()
    const stored: string[] = []
    installMultiAccountWebchat(context, { hub, onStored: (realm) => { stored.push(realm) } })
    emit(masterSessionId('alice'), '帮我调研两个竞品')
    emit(masterSessionId('bob'), '帮我改个 bug')
    await vi.waitFor(() => { expect(stored).toEqual(['alice', 'bob']) })
    expect((await hub.forSession(masterSessionId('alice'))).ok).toBe(true)
    const alice = hub.get('alice')
    const bob = hub.get('bob')
    expect(alice?.received.map(entry => entry.text)).toEqual(['帮我调研两个竞品'])
    expect(bob?.received.map(entry => entry.text)).toEqual(['帮我改个 bug'])
    expect(alice?.received[0]?.actorId).toBe('alice')
    expect(bob?.received[0]?.actorId).toBe('bob')
  })

  it('非主会话、非用户消息、空文本、内部 source 一律不产 Trigger', async () => {
    const hub = hubWith([])
    const { context, emit } = fakeContext()
    installMultiAccountWebchat(context, { hub })
    emit('subagent-1', '不是主会话')
    emit(masterSessionId('alice'), '   ')
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(hub.view().realms).toEqual([])
  })
})

describe('multiAccountActiveTickets:宿主一次注册、文本按装配主体', () => {
  const textOf = (section: ReturnType<typeof multiAccountActiveTickets<FakeRuntime>>, agent: unknown): string => {
    const text = section.text
    return typeof text === 'function' ? text({ agent: agent as never }) : text
  }

  it('A 的会话拿到 A 的清单,B 的拿到 B 的,陌生会话空段', async () => {
    const hub = hubWith([])
    const section = multiAccountActiveTickets(hub)
    // 未建实例前一律空段(不猜账号、不跨账号拼清单)。
    expect(textOf(section, { id: masterSessionId('alice') })).toBe('')
    expect(textOf(section, { id: 'subagent-1' })).toBe('')
    expect(section.currentText()).toBe('')
    // 建实例后:各账号拿到自己的清单文本。
    await hub.forSession(masterSessionId('alice'))
    await hub.forSession(masterSessionId('bob'))
    expect(textOf(section, { id: masterSessionId('alice') })).toBe('alice 的清单')
    expect(textOf(section, { id: masterSessionId('bob') })).toBe('bob 的清单')
    expect(textOf(section, { id: 'subagent-1' })).toBe('')
    // 探针面:refresh 不炸。
    expect(() => { section.refresh() }).not.toThrow()
  })
})
