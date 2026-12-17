/**
 * WP2.9 / D9:presence 消息前缀对齐官方 agent-message(flag `presence.messageSource`).
 *
 * ## 钉住的不变量
 * - 缺省 `legacy`:正文前缀与既有行为逐字一致(兼容旧格式/旧测试);
 * - `official-prefix`:直投 UserMessage 对齐上游 `createAgentMessage`
 *   (`Agent <name> sent a message: ` 首块 + 原始正文块),来源字段两种形态都是
 *   官方 `{kind:'agent-message',form:'relay',senderSessionId}`;
 * - 同树 `subagents.sendMessage` 通道由上游自己包官方前缀(rc.2 manager.ts:587),
 *   official-prefix 下 presence 只交原始正文,避免双前缀;legacy 保持原中文前缀;
 * - 补投、幂等重试、重叠通知都沿用同一配置;授权矩阵(跨账号/参谋/子→外部主/
 *   子树收窄)不因前缀切换而放宽;
 * - 不存在的裸 `session_send_message` 永不注册(本包只注册 7 个 `presence_*` 工具);
 * - 用户设置不能覆盖 `messageSource`(部署级协议开关,环境变量优先)。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { agentMessage, type HostAgent, type PresencePorts, type SessionFacts } from '../src/host.ts'
import { definePresencePlugin } from '../src/plugin.ts'
import {
  PresenceService,
  PRESENCE_MESSAGE_SOURCE_ENV,
  resolveConfig,
  resolveMessageSource,
} from '../src/service.ts'
import { PresenceRealmRouter } from '../src/store/realm.ts'
import { PresenceStore } from '../src/store/store.ts'
import { deliver } from '../src/transport.ts'
import { TOOL_NAMES } from '../src/tools.ts'
import { mergeUserSettings, normalizeSettingsPatch } from '../src/user-settings.ts'
import type { PresenceConfig, PresenceMessage } from '../src/types.ts'

const T0 = 1_760_000_000_000

function bodyContent(body: unknown): readonly { readonly type?: string; readonly text?: string }[] {
  const content = (body as { content?: readonly { type?: string; text?: string }[] }).content
  return content ?? []
}

function bodyText(body: unknown): string {
  return bodyContent(body).map(block => block.text ?? '').join('')
}

function sourceOf(body: unknown): unknown {
  return (body as { source?: unknown }).source
}

interface SentRecord {
  readonly to: string
  readonly kind: string
  readonly body: unknown
}

function makeAgent(id: string, sent: SentRecord[], status = 'idle'): HostAgent {
  return {
    id,
    status,
    followup(body: unknown) { sent.push({ to: id, kind: 'followup', body }) },
    inject(body: unknown) { sent.push({ to: id, kind: 'inject', body }) },
    steer(body: unknown) { sent.push({ to: id, kind: 'steer', body }) },
  }
}

function world(input: {
  readonly accountOf: Readonly<Record<string, string>>
  readonly sessions: Readonly<Record<string, Partial<SessionFacts> & { readonly role: 'main' | 'sub' }>>
  readonly config?: PresenceConfig
  readonly agents?: readonly string[]
  readonly coldAgents?: Readonly<Record<string, HostAgent>>
  readonly ledger?: boolean
}) {
  const root = mkdtempSync(join(tmpdir(), 'presence-wp29-'))
  for (const account of new Set(Object.values(input.accountOf))) {
    mkdirSync(join(root, account, '.eterna'), { recursive: true })
  }
  const stores = new Map<string, PresenceStore>()
  const router = new PresenceRealmRouter({
    dirOf: account => (Object.values(input.accountOf).includes(account) ? join(root, account) : undefined),
    now: () => T0,
    create: (dir, account) => {
      const store = new PresenceStore(account, { workspaceDir: dir, tenantRoot: root, now: () => T0 })
      stores.set(account, store)
      return store
    },
  })

  const sent: SentRecord[] = []
  const liveAgents = new Map<string, HostAgent>()
  const addAgent = (id: string): HostAgent => {
    const agent = makeAgent(id, sent)
    liveAgents.set(id, agent)
    return agent
  }
  for (const id of input.agents ?? []) addAgent(id)

  const factsOf = (sessionId: string): SessionFacts => {
    const known = input.sessions[sessionId]
    if (known === undefined) {
      return { sessionId, role: 'main', live: false, activity: 'offline', rootSessionId: sessionId }
    }
    const live = liveAgents.has(sessionId)
    return {
      sessionId,
      role: known.role,
      live: known.live ?? live,
      activity: known.activity ?? (live ? 'idle' : 'offline'),
      rootSessionId: known.rootSessionId ?? sessionId,
      ...known.parentSessionId === undefined ? {} : { parentSessionId: known.parentSessionId },
      ...known.agentPreset === undefined ? {} : { agentPreset: known.agentPreset },
      ...known.title === undefined ? {} : { title: known.title },
    }
  }

  const coldAgents = input.coldAgents ?? {}
  const ports: PresencePorts = {
    agents: () => ({ get: id => liveAgents.get(id), list: () => [...liveAgents.values()] }),
    subagents: () => undefined,
    sessionQuery: () => undefined,
    sessionController: () => Object.keys(coldAgents).length === 0
      ? undefined
      : {
        resolveAgent: async (id: string) => {
          const agent = coldAgents[id]
          return agent === undefined ? { error: { message: '不可恢复(测试)' } } : { agent }
        },
      },
    accessLedger: () => (input.ledger === true
      ? {
        sessionOwner: (sessionId: string) => Object.keys(input.accountOf).indexOf(sessionId),
        getUserById: (userId: number) => {
          const sessionId = Object.keys(input.accountOf)[userId]
          return sessionId === undefined ? undefined : { account: input.accountOf[sessionId] ?? '' }
        },
      }
      : undefined),
    log: () => {},
    now: () => T0,
  }

  let seq = 0
  const config: Required<PresenceConfig> = {
    enabled: true,
    defaultMode: 'queue',
    allowSubToForeignMain: false,
    messageSource: 'legacy',
    claimTtlMs: 30 * 60_000,
    messageTtlMs: 24 * 3_600_000,
    overlapThreshold: 0.5,
    topicWeight: 0.6,
    ...input.config,
  }
  const service = new PresenceService({
    router,
    ports,
    accountOfSession: sessionId => input.accountOf[sessionId],
    factsOf,
    projectTarget: (caller, target) => {
      const targetFacts = factsOf(target)
      const callerFacts = factsOf(caller)
      return {
        facts: targetFacts,
        sameTree: callerFacts.rootSessionId === targetFacts.rootSessionId,
        continuable: targetFacts.role === 'sub',
      }
    },
    knownSessions: account => Object.entries(input.accountOf)
      .filter(([, value]) => value === account)
      .map(([sessionId]) => sessionId),
    config,
    now: () => T0,
    newId: (prefix) => { const n = seq++; return `${prefix}-${n}` },
  })

  return {
    service,
    stores,
    sent,
    addAgent,
    close() {
      for (const store of stores.values()) store.close()
      router.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function denialCode(verdict: { readonly ok: boolean; readonly code?: string }): string | undefined {
  return verdict.ok ? undefined : verdict.code
}

describe('presence.messageSource 配置与环境变量', () => {
  it('缺省 legacy;行配置生效;环境变量优先;非法值 fail-closed', () => {
    expect(resolveMessageSource(undefined, '')).toBe('legacy')
    expect(resolveMessageSource(undefined, undefined)).toBe('legacy')
    expect(resolveMessageSource('official-prefix', '')).toBe('official-prefix')
    expect(resolveMessageSource('legacy', 'official-prefix')).toBe('official-prefix')
    expect(resolveMessageSource('official-prefix', 'legacy')).toBe('legacy')
    expect(() => resolveMessageSource('bogus' as never, '')).toThrow(/仅支持 legacy\|official-prefix/)
    expect(() => resolveMessageSource('legacy', 'bogus')).toThrow(PRESENCE_MESSAGE_SOURCE_ENV)

    expect(resolveConfig({}, '').messageSource).toBe('legacy')
    expect(resolveConfig({ messageSource: 'official-prefix' }, '').messageSource).toBe('official-prefix')
    expect(resolveConfig({ messageSource: 'legacy' }, 'official-prefix').messageSource).toBe('official-prefix')
    expect(() => resolveConfig({ messageSource: 'bogus' as never }, '')).toThrow(/messageSource/)
  })

  it('用户设置不能覆盖 messageSource(部署级协议开关)', () => {
    const base = resolveConfig({ messageSource: 'official-prefix' }, '')
    const merged = mergeUserSettings(base, {
      defaultMode: 'steer',
      ...{ messageSource: 'legacy' },
    } as never)
    expect(merged.messageSource).toBe('official-prefix')
    expect(merged.defaultMode).toBe('steer')
    expect(normalizeSettingsPatch({ messageSource: 'legacy' } as never)).toEqual({})
  })
})

describe('agentMessage 前缀形态', () => {
  it('legacy(缺省)逐字保持旧前缀,来源仍是官方 agent-message 形状', () => {
    const main = agentMessage({ id: 'm-1', fromSessionId: 's-1', fromRole: 'main', text: '正文' })
    expect(bodyContent(main)).toEqual([{ type: 'text', text: '[会话协作] 另一个主会话(s-1)发来消息(#m-1):\n正文' }])
    expect(sourceOf(main)).toEqual({ kind: 'agent-message', form: 'relay', senderSessionId: 's-1' })

    const sub = agentMessage({ id: 'm-2', fromSessionId: 's-2', fromRole: 'sub', text: '子正文' })
    expect(bodyText(sub)).toBe('[会话协作] 一个子会话(s-2)发来消息(#m-2):\n子正文')
  })

  it('official-prefix 对齐上游 createAgentMessage(首块 Agent <name> sent a message: )', () => {
    const body = agentMessage({
      id: 'm-1',
      fromSessionId: 's-1',
      fromRole: 'sub',
      text: '正文',
      messageSource: 'official-prefix',
    })
    expect(bodyContent(body)).toEqual([
      { type: 'text', text: 'Agent s-1 sent a message: ' },
      { type: 'text', text: '正文' },
    ])
    expect(sourceOf(body)).toEqual({ kind: 'agent-message', form: 'relay', senderSessionId: 's-1' })
    expect((body as { id?: string }).id).toBe('m-1')
    expect(bodyText(body)).not.toContain('[会话协作]')

    const named = agentMessage({
      id: 'm-2',
      fromSessionId: 's-1',
      fromRole: 'main',
      text: '正文',
      messageSource: 'official-prefix',
      senderName: 'worker-7',
    })
    expect(bodyContent(named)[0]).toEqual({ type: 'text', text: 'Agent worker-7 sent a message: ' })
  })
})

describe('official-prefix 投递路径', () => {
  it('活目标直投:前缀/来源对齐、收件箱保留原文、幂等重试不重复发送', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
      config: { messageSource: 'official-prefix' },
    })
    try {
      const first = await w.service.sendMessage('a-1', { to: 'a-2', text: '你也在改投递层?', clientRef: 'k-1' })
      expect(first.delivered).toBe(true)
      expect(w.sent).toHaveLength(1)
      expect(w.sent[0]?.to).toBe('a-2')
      expect(bodyContent(w.sent[0]?.body)).toEqual([
        { type: 'text', text: 'Agent a-1 sent a message: ' },
        { type: 'text', text: '你也在改投递层?' },
      ])
      expect(sourceOf(w.sent[0]?.body)).toEqual({ kind: 'agent-message', form: 'relay', senderSessionId: 'a-1' })

      const second = await w.service.sendMessage('a-1', { to: 'a-2', text: '你也在改投递层?', clientRef: 'k-1' })
      expect(second.message.id).toBe(first.message.id)
      expect(w.sent).toHaveLength(1)
      expect(w.service.inbox('a-2')).toHaveLength(1)
      expect(w.service.inbox('a-2')[0]?.text).toBe('你也在改投递层?')
    } finally {
      w.close()
    }
  })

  it('冷主会话复用 sessionController.resolveAgent 后仍用 official-prefix', async () => {
    const sent: SentRecord[] = []
    const coldAgent = makeAgent('a-2', sent)
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1'],
      coldAgents: { 'a-2': coldAgent },
      config: { messageSource: 'official-prefix' },
    })
    try {
      // factsOf 以 liveAgents 为准:把 a-2 强制标成离线,走 cold-resume 分支。
      const outcome = await w.service.sendMessage('a-1', { to: 'a-2', text: '冷会话你好' })
      expect(outcome.delivered).toBe(true)
      expect(outcome.channel).toBe('cold-resume')
      expect(sent).toHaveLength(1)
      expect(sent[0]?.to).toBe('a-2')
      expect(bodyContent(sent[0]?.body)[0]).toEqual({ type: 'text', text: 'Agent a-1 sent a message: ' })
      expect(bodyContent(sent[0]?.body)[1]).toEqual({ type: 'text', text: '冷会话你好' })
    } finally {
      w.close()
    }
  })

  it('补投沿用 official-prefix(pending → 目标上线 → replayAccount),且不重复建消息', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1'],
      config: { messageSource: 'official-prefix' },
    })
    try {
      const first = await w.service.sendMessage('a-1', { to: 'a-2', text: '离线补投', clientRef: 'k-2' })
      expect(first.delivered).toBe(false)
      expect(first.message.state).toBe('pending')
      expect(w.sent).toHaveLength(0)

      const before = await w.service.replayAccount('alice')
      expect(before.delivered).toBe(0)
      expect(before.stillPending).toBe(1)

      w.addAgent('a-2')
      const after = await w.service.replayAccount('alice')
      expect(after.delivered).toBe(1)
      expect(after.stillPending).toBe(0)
      expect(w.sent).toHaveLength(1)
      expect(bodyContent(w.sent[0]?.body)[0]).toEqual({ type: 'text', text: 'Agent a-1 sent a message: ' })
      expect(bodyContent(w.sent[0]?.body)[1]).toEqual({ type: 'text', text: '离线补投' })

      const retry = await w.service.sendMessage('a-1', { to: 'a-2', text: '离线补投', clientRef: 'k-2' })
      expect(retry.message.id).toBe(first.message.id)
      expect(w.service.inbox('a-2')).toHaveLength(1)
      expect(w.sent).toHaveLength(1)
    } finally {
      w.close()
    }
  })

  it('授权矩阵不因 official-prefix 放宽:跨账号/参谋/子→外部主/子树收窄', async () => {
    const w = world({
      accountOf: {
        'a-1': 'alice',
        'a-2': 'alice',
        'sub-a': 'alice',
        'a-1--adviser-1': 'alice',
        'b-1': 'bob',
      },
      sessions: {
        'a-1': { role: 'main' },
        'a-2': { role: 'main' },
        'sub-a': { role: 'sub', parentSessionId: 'a-1', rootSessionId: 'a-1' },
        'a-1--adviser-1': { role: 'sub', agentPreset: 'eterna-adviser', parentSessionId: 'a-1', rootSessionId: 'a-1' },
        'b-1': { role: 'main' },
      },
      agents: ['a-1', 'a-2', 'sub-a', 'b-1'],
      ledger: true,
      config: { messageSource: 'official-prefix' },
    })
    try {
      expect(denialCode(w.service.check('a-1', 'b-1'))).toBe('cross-tenant')
      await expect(w.service.sendMessage('a-1', { to: 'b-1', text: '越界' })).rejects.toThrow(/其它账号/)
      expect(w.sent).toHaveLength(0)

      expect(denialCode(w.service.check('a-1', 'a-1--adviser-1'))).toBe('adviser-reserved')
      expect(w.service.roster('a-1').entries.map(entry => entry.sessionId)).not.toContain('a-1--adviser-1')

      expect(denialCode(w.service.check('sub-a', 'a-2'))).toBe('sub-to-foreign-main-disabled')
      // 子会话仍可联系同树父会话;花名册仍只收窄到自己树。
      expect(w.service.check('sub-a', 'a-1').ok).toBe(true)
      const roster = w.service.roster('sub-a')
      expect(roster.entries.map(entry => entry.sessionId)).toContain('a-1')
      expect(roster.entries.map(entry => entry.sessionId)).not.toContain('a-2')

      // 被拒请求不落库:alice 库没有发给 bob 的幽灵消息。
      expect(w.stores.get('alice')?.allPending(100) ?? []).toHaveLength(0)
    } finally {
      w.close()
    }
  })

  it('同树子会话通道:official-prefix 交原始正文(上游自包官方前缀);legacy 保持中文前缀', async () => {
    for (const messageSource of ['legacy', 'official-prefix'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'presence-wp29-sub-'))
      const dir = join(root, 'eterna')
      mkdirSync(join(dir, '.eterna'), { recursive: true })
      const store = new PresenceStore('eterna', { workspaceDir: dir, tenantRoot: root, now: () => T0 })
      try {
        const content: Array<readonly { readonly type: 'text'; readonly text: string }[]> = []
        const message: PresenceMessage = store.insertMessage({
          id: 'm-1',
          fromSessionId: 'a',
          toSessionId: 'b',
          text: '原始正文',
          mode: 'queue',
          createdAt: new Date(T0).toISOString(),
        })
        const sender: HostAgent = { id: 'a', status: 'idle', followup: () => {} }
        const ports: PresencePorts = {
          agents: () => ({ get: id => (id === 'a' ? sender : undefined), list: () => [sender] }),
          subagents: () => ({
            sendMessage: async (_sender, _target, blocks) => {
              content.push(blocks)
              return 'upstream-id'
            },
            listDescendants: async () => [],
          }),
          sessionQuery: () => undefined,
          sessionController: () => undefined,
          accessLedger: () => undefined,
          log: () => {},
          now: () => T0,
        }
        const outcome = await deliver(store, ports, sender, {
          message,
          fromRole: 'main',
          messageSource,
        }, {
          facts: {
            sessionId: 'b',
            role: 'sub',
            live: true,
            activity: 'idle',
            parentSessionId: 'a',
            rootSessionId: 'a',
          },
          sameTree: true,
          continuable: true,
        })
        expect(outcome.delivered).toBe(true)
        expect(content).toHaveLength(1)
        if (messageSource === 'official-prefix') {
          expect(content[0]).toEqual([{ type: 'text', text: '原始正文' }])
        } else {
          expect(content[0]).toEqual([{
            type: 'text',
            text: '[会话协作] 另一个主会话(a)发来消息(#m-1):\n原始正文',
          }])
        }
      } finally {
        store.close()
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
})

describe('插件装配:rowConfig 接线与工具面边界', () => {
  function fakeCtx() {
    const provided = new Map<string, unknown>()
    const tools = new Map<string, ToolDefinition>()
    const sections: unknown[] = []
    const disposers: Array<() => void> = []
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      provide: (id: string, value: unknown) => {
        provided.set(id, value)
        return () => { provided.delete(id) }
      },
      tools: {
        register: (definition: ToolDefinition) => {
          tools.set(definition.name, definition)
          return () => { tools.delete(definition.name) }
        },
      },
      systemPrompt: {
        section: (section: unknown) => {
          sections.push(section)
          return () => { sections.pop() }
        },
      },
      on: () => () => {},
      get: () => undefined,
    } as unknown as Context
    return { ctx, provided, tools, sections, disposers }
  }

  it('apply 第二参 rowConfig 合并进配置;只注册 7 个 presence_* 工具,不含 session_send_message', () => {
    const fake = fakeCtx()
    const dispose = definePresencePlugin().apply(fake.ctx, { messageSource: 'official-prefix' })
    try {
      const service = fake.provided.get('eternaPresence') as PresenceService | undefined
      expect(service).toBeDefined()
      expect(service?.config.messageSource).toBe('official-prefix')
      expect([...fake.tools.keys()].sort()).toEqual(Object.values(TOOL_NAMES).sort())
      expect(fake.tools.has('session_send_message')).toBe(false)
      expect(fake.tools.has('send_message')).toBe(false)
      expect(fake.sections).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('环境变量优先于 rowConfig;非法值 fail-closed(服务不提供、工具不注册、记警告)', () => {
    const previous = process.env[PRESENCE_MESSAGE_SOURCE_ENV]
    process.env[PRESENCE_MESSAGE_SOURCE_ENV] = 'official-prefix'
    try {
      const fake = fakeCtx()
      const dispose = definePresencePlugin({ messageSource: 'legacy' }).apply(fake.ctx)
      try {
        const service = fake.provided.get('eternaPresence') as PresenceService | undefined
        expect(service?.config.messageSource).toBe('official-prefix')
      } finally {
        dispose()
      }
    } finally {
      if (previous === undefined) delete process.env.ETERNA_PRESENCE_MESSAGE_SOURCE
      else process.env.ETERNA_PRESENCE_MESSAGE_SOURCE = previous
    }

    const fake = fakeCtx()
    const warnings: string[] = []
    ;(fake.ctx as unknown as { logger: { warn: (message: string) => void } }).logger.warn = (message: string) => { warnings.push(message) }
    const dispose = definePresencePlugin().apply(fake.ctx, { messageSource: 'bogus' as never })
    try {
      expect(fake.provided.has('eternaPresence')).toBe(false)
      expect(fake.tools.size).toBe(0)
      expect(warnings.some(line => line.includes('presence.messageSource'))).toBe(true)
    } finally {
      dispose()
    }
  })
})
