/**
 * 投递通道选择 + 台账推进的测试。
 *
 * ## 为什么先测 chooseChannel 而不先测 deliver
 * `chooseChannel` 是**纯判定**,它决定"这条消息走哪条路、还是根本不可达"。它错了的
 * 后果不是报错,而是**走错路**:比如 inject 落到子会话通道会变成"唤醒对方"——
 * 比丢弃更违反发送方意图。故把它按四种目标形态 × 三档投递穷举。
 *
 * `deliver` 则用假端口验证台账推进语义:CAS 失败不谎报、通道抛错保持 pending。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostAgent, PresencePorts, SessionFacts } from '../src/host.ts'
import { PresenceStore } from '../src/store/store.ts'
import { chooseChannel, deliver, replayPending } from '../src/transport.ts'
import type { DeliveryMode, PresenceMessage, PresenceRole } from '../src/types.ts'

const T0 = 1_760_000_000_000

/** 造一份会话事实(只填判定需要的字段)。 */
function facts(overrides: Partial<SessionFacts> & { role: PresenceRole }): SessionFacts {
  return {
    sessionId: 's-1',
    live: true,
    activity: 'idle',
    rootSessionId: 's-1',
    ...overrides,
  }
}

describe('chooseChannel', () => {
  it('同树可继续子会话 → subagents(不用 live-agent,交上游做冷恢复+授权)', () => {
    const choice = chooseChannel({ facts: facts({ role: 'sub', sessionId: 'child' }), sameTree: true, continuable: true }, 'queue')
    expect(choice.kind).toBe('subagents')
  })

  it('同树子会话 + inject → 明确拒(不静默降级成 queue)', () => {
    const choice = chooseChannel({ facts: facts({ role: 'sub' }), sameTree: true, continuable: true }, 'inject')
    expect(choice.kind).toBe('unreachable')
    expect(choice.kind === 'unreachable' && choice.code).toBe('unsupported-mode')
  })

  it('同树但一次性子会话 → 不交 subagents;活着的仍走 live-agent', () => {
    const choice = chooseChannel({ facts: facts({ role: 'sub', activity: 'running' }), sameTree: true, continuable: false }, 'queue')
    expect(choice.kind).toBe('live-agent')
  })

  it('活主会话:queue → followup 通道(同一 live-agent 通道,档位在 sendToAgent 内分流)', () => {
    const choice = chooseChannel({ facts: facts({ role: 'main', activity: 'running' }), sameTree: false, continuable: false }, 'queue')
    expect(choice.kind).toBe('live-agent')
  })

  it('活主会话 + inject → live-agent(只挂上下文不唤醒)', () => {
    const choice = chooseChannel({ facts: facts({ role: 'main', activity: 'idle' }), sameTree: false, continuable: false }, 'inject')
    expect(choice.kind).toBe('live-agent')
  })

  it('冷主会话 + queue → cold-resume', () => {
    const choice = chooseChannel({ facts: facts({ role: 'main', activity: 'offline', live: false }), sameTree: false, continuable: false }, 'queue')
    expect(choice.kind).toBe('cold-resume')
  })

  it('冷主会话 + inject → 拒(冷会话的 inject 等于永远看不到,不是"不打扰")', () => {
    const choice = chooseChannel({ facts: facts({ role: 'main', activity: 'offline', live: false }), sameTree: false, continuable: false }, 'inject')
    expect(choice.kind).toBe('unreachable')
    expect(choice.kind === 'unreachable' && choice.code).toBe('unsupported-mode')
  })

  it('冷子会话且不同树 → target-offline(不在自己树内没有恢复授权)', () => {
    const choice = chooseChannel({ facts: facts({ role: 'sub', activity: 'offline', live: false }), sameTree: false, continuable: true }, 'queue')
    expect(choice.kind).toBe('unreachable')
    expect(choice.kind === 'unreachable' && choice.code).toBe('target-offline')
  })
})

describe('deliver(假端口)', () => {
  /** 建临时库 + 一条消息;返回关闭函数。 */
  function setup(options: {
    readonly mode: DeliveryMode
    readonly inject?: boolean
    readonly agentStatus?: string
    /** 目标冷恢复(b)与发送方恢复(a)共用的假 resolveAgent,按 id 分流。 */
    readonly resolveAgent?: HostAgent | undefined
    readonly sendMessageThrows?: boolean
  }): {
    readonly store: PresenceStore
    readonly ports: PresencePorts
    readonly message: PresenceMessage
    readonly sent: Array<{ readonly kind: 'followup' | 'steer' | 'inject' | 'subagents'; readonly text: string }>
    readonly close: () => void
  } {
    const root = mkdtempSync(join(tmpdir(), 'presence-transport-'))
    const dir = join(root, 'eterna')
    mkdirSync(join(dir, '.eterna'), { recursive: true })
    const store = new PresenceStore('eterna', { workspaceDir: dir, tenantRoot: root })
    const sent: Array<{ readonly kind: 'followup' | 'steer' | 'inject' | 'subagents'; readonly text: string }> = []
    const agent: HostAgent = {
      id: 'b',
      status: options.agentStatus ?? 'idle',
      followup(body: unknown) {
        sent.push({ kind: 'followup', text: textOf(body) })
      },
      ...options.inject === false ? {} : {
        inject(body: unknown) {
          sent.push({ kind: 'inject', text: textOf(body) })
        },
      },
      steer(body: unknown) {
        sent.push({ kind: 'steer', text: textOf(body) })
      },
    }
    const msg = store.insertMessage({
      id: 'm-1',
      fromSessionId: 'a',
      toSessionId: 'b',
      text: '看看这个',
      mode: options.mode,
      createdAt: new Date(T0).toISOString(),
    })
    const ports: PresencePorts = {
      agents: () => ({
        get: (id: string) => (id === 'b' && options.agentStatus !== 'offline' ? agent : undefined),
        list: () => (options.agentStatus === 'offline' ? [] : [agent]),
      }),
      subagents: () => ({
        sendMessage: async (_sender: unknown, _target: string, content: readonly { type: 'text'; text: string }[]) => {
          if (options.sendMessageThrows === true) throw new Error('上游拒了')
          sent.push({ kind: 'subagents', text: content.map(chunk => chunk.text).join('') })
          return 'ok'
        },
        listDescendants: async () => [],
      }),
      sessionQuery: () => undefined,
      // 上游 resolveAgent 返回 { agent } | { error } 包装(ApiSessionAgentResult),
      // 不是直给 Agent——夹具必须与真形状一致,否则测不到「解包缺失」这类缺陷。
      sessionController: () => ({
        resolveAgent: async () => (options.resolveAgent === undefined
          ? { error: { message: 'session 不可恢复(假控制器)' } }
          : { agent: options.resolveAgent }),
      }),
      accessLedger: () => undefined,
      log: () => {},
      now: () => T0,
    }
    return {
      store,
      ports,
      message: msg,
      sent,
      close: () => { store.close(); rmSync(root, { recursive: true, force: true }) },
    }
  }

  /** 从 UserMessage 里取正文(测试断言用)。 */
  function textOf(body: unknown): string {
    const content = (body as { content?: readonly { text?: string }[] }).content
    return content?.map(chunk => chunk.text ?? '').join('') ?? ''
  }

  it('活目标 + queue → followup 入箱,台账推进到 delivered', async () => {
    const h = setup({ mode: 'queue' })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'main', sessionId: 'b', activity: 'idle' }), sameTree: false, continuable: false,
      })
      expect(outcome.delivered).toBe(true)
      expect(outcome.channel).toBe('live-agent')
      expect(h.sent.map(item => item.kind)).toEqual(['followup'])
      expect(h.store.messageById('m-1')?.state).toBe('delivered')
    } finally {
      h.close()
    }
  })

  it('inject 档真的走 inject(不换成 followup)', async () => {
    const h = setup({ mode: 'inject' })
    try {
      await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'main', sessionId: 'b', activity: 'idle' }), sameTree: false, continuable: false,
      })
      expect(h.sent.map(item => item.kind)).toEqual(['inject'])
    } finally {
      h.close()
    }
  })

  it('目标 Agent 不支持 inject → 投递失败但**保持 pending**(不谎报成功)', async () => {
    const h = setup({ mode: 'inject', inject: false })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'main', sessionId: 'b', activity: 'idle' }), sameTree: false, continuable: false,
      })
      expect(outcome.delivered).toBe(false)
      expect(h.store.messageById('m-1')?.state).toBe('pending')
      expect(h.store.messageById('m-1')?.note).toContain('inject')
    } finally {
      h.close()
    }
  })

  it('冷主会话 → 经 sessionController 恢复后投递', async () => {
    let followups = 0
    const resolved: HostAgent = { id: 'b', followup() { followups += 1 } }
    const h = setup({ mode: 'queue', agentStatus: 'offline', resolveAgent: resolved })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'main', sessionId: 'b', activity: 'offline', live: false }), sameTree: false, continuable: false,
      })
      expect(outcome.channel).toBe('cold-resume')
      expect(outcome.delivered).toBe(true)
      expect(followups).toBe(1)
    } finally {
      h.close()
    }
  })

  it('冷会话恢复失败 → 保持 pending,note 记原因(等补投)', async () => {
    const h = setup({ mode: 'queue', agentStatus: 'offline', resolveAgent: undefined })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'main', sessionId: 'b', activity: 'offline', live: false }), sameTree: false, continuable: false,
      })
      expect(outcome.delivered).toBe(false)
      expect(h.store.messageById('m-1')?.state).toBe('pending')
    } finally {
      h.close()
    }
  })

  it('不可达通道 → 留在 pending 并记原因(目标以后上线仍能补投)', async () => {
    const h = setup({ mode: 'queue', agentStatus: 'offline' })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'sub', sessionId: 'b', activity: 'offline', live: false, rootSessionId: 'other' }),
        sameTree: false,
        continuable: true,
      })
      expect(outcome.channel).toBe('unreachable')
      expect(h.store.messageById('m-1')?.state).toBe('pending')
      expect(h.store.messageById('m-1')?.note).toContain('不在运行')
    } finally {
      h.close()
    }
  })

  it('同树子会话 + 活发送方 → subagents 通道送达(上游做冷恢复+授权)', async () => {
    const h = setup({ mode: 'queue', agentStatus: 'offline' })
    try {
      // 发送方 'a' 活着(工具面调用时必然如此:工具在它的回合里执行)。
      const sender: HostAgent = { id: 'a', followup() {} }
      const outcome = await deliver(h.store, h.ports, sender, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'sub', sessionId: 'b', activity: 'offline', live: false }),
        sameTree: true,
        continuable: true,
      })
      expect(outcome.delivered).toBe(true)
      expect(outcome.channel).toBe('subagents')
      expect(h.sent.map(item => item.kind)).toEqual(['subagents'])
      expect(h.store.messageById('m-1')?.state).toBe('delivered')
    } finally {
      h.close()
    }
  })

  it('同树子会话 + 冷发送方 → 先经 resolveAgent 恢复发送方再投(HTTP 面冷视角实证的修复)', async () => {
    // 2026-11-30 真容器实证:HTTP 面从冷主会话向自己的子会话发送,恒"调用方
    // Agent 不可用"。修复 = sender 缺席时走与冷目标同款的 resolveAgent 阶梯。
    const h = setup({ mode: 'queue', agentStatus: 'offline', resolveAgent: { id: 'a', followup() {} } })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'sub', sessionId: 'b', activity: 'offline', live: false }),
        sameTree: true,
        continuable: true,
      })
      expect(outcome.delivered).toBe(true)
      expect(outcome.channel).toBe('subagents')
      expect(h.sent.map(item => item.kind)).toEqual(['subagents'])
      expect(h.store.messageById('m-1')?.state).toBe('delivered')
    } finally {
      h.close()
    }
  })

  it('同树子会话 + 冷发送方且恢复不出 → 留 pending(不谎报已送达)', async () => {
    const h = setup({ mode: 'queue', agentStatus: 'offline', resolveAgent: undefined })
    try {
      const outcome = await deliver(h.store, h.ports, undefined, { message: h.message, fromRole: 'main' }, {
        facts: facts({ role: 'sub', sessionId: 'b', activity: 'offline', live: false }),
        sameTree: true,
        continuable: true,
      })
      expect(outcome.delivered).toBe(false)
      expect(h.sent).toEqual([])
      expect(h.store.messageById('m-1')?.state).toBe('pending')
      expect(h.store.messageById('m-1')?.note).toContain('调用方')
    } finally {
      h.close()
    }
  })
})

describe('replayPending', () => {
  it('超过 TTL 的 pending 直接判过期(**不投递**,不打扰任何人)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'presence-replay-'))
    const dir = join(root, 'eterna')
    mkdirSync(join(dir, '.eterna'), { recursive: true })
    const store = new PresenceStore('eterna', { workspaceDir: dir, tenantRoot: root })
    try {
      const old = store.insertMessage({
        id: 'm-old',
        fromSessionId: 'a',
        toSessionId: 'b',
        text: '陈旧问候',
        mode: 'queue',
        createdAt: new Date(T0).toISOString(),
      })
      let followups = 0
      const agent: HostAgent = { id: 'b', followup() { followups += 1 } }
      const ports: PresencePorts = {
        agents: () => ({ get: (id: string) => (id === 'b' ? agent : undefined), list: () => [agent] }),
        subagents: () => undefined,
        sessionQuery: () => undefined,
        sessionController: () => undefined,
        accessLedger: () => undefined,
        log: () => {},
        // 时钟推后 48 小时(TTL 24 小时)
        now: () => T0 + 48 * 3_600_000,
      }
      const summary = await replayPending(store, ports, {
        factsOf: () => ({
          facts: facts({ role: 'main', sessionId: 'b', activity: 'idle' }),
          sameTree: false,
          continuable: false,
        }),
        messageTtlMs: 24 * 3_600_000,
      })
      expect(summary.expired).toBe(1)
      expect(summary.delivered).toBe(0)
      expect(followups).toBe(0)
      expect(store.messageById(old.id)?.state).toBe('expired')
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('TTL 内的 pending 补投成功后台账转 delivered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'presence-replay2-'))
    const dir = join(root, 'eterna')
    mkdirSync(join(dir, '.eterna'), { recursive: true })
    const store = new PresenceStore('eterna', { workspaceDir: dir, tenantRoot: root })
    try {
      store.insertMessage({
        id: 'm-1',
        fromSessionId: 'a',
        toSessionId: 'b',
        text: '补投一次',
        mode: 'queue',
        createdAt: new Date(T0).toISOString(),
      })
      const agent: HostAgent = { id: 'b', followup() {} }
      const ports: PresencePorts = {
        agents: () => ({ get: (id: string) => (id === 'b' ? agent : undefined), list: () => [agent] }),
        subagents: () => undefined,
        sessionQuery: () => undefined,
        sessionController: () => undefined,
        accessLedger: () => undefined,
        log: () => {},
        now: () => T0 + 60_000,
      }
      const summary = await replayPending(store, ports, {
        factsOf: () => ({
          facts: facts({ role: 'main', sessionId: 'b', activity: 'idle' }),
          sameTree: false,
          continuable: false,
        }),
        messageTtlMs: 24 * 3_600_000,
      })
      expect(summary.delivered).toBe(1)
      expect(store.messageById('m-1')?.state).toBe('delivered')
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
