/**
 * 服务面测试:授权前置、租户过滤、参谋排除、幂等、收件箱/回复。
 *
 * ## 为什么这些断言值得写(而不是靠 E2E)
 * 它们全是**不可逆错误的护栏**:
 * - 跨租户投递 = 数据外泄;
 * - 给参谋发消息 = 拆掉 adviser 的纪律;
 * - 被拒请求落库 = 收件箱出现永不可达的幽灵消息;
 * - 幂等键失效 = 模型重试导致对方被唤醒两次。
 * 这些在 E2E 里很难稳定复现(要真开两个账号),在单测里用假端口 + 假账本就精确可复现。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostAgent, PresencePorts, SessionFacts } from '../src/host.ts'
import { PresenceService } from '../src/service.ts'
import { PresenceRealmRouter } from '../src/store/realm.ts'
import { PresenceStore } from '../src/store/store.ts'
import type { PresenceConfig } from '../src/types.ts'

const T0 = 1_760_000_000_000

/** 一个假世界:两个账号 + 若干会话 + 活 Agent。 */
interface World {
  readonly service: PresenceService
  readonly stores: Map<string, PresenceStore>
  readonly sent: Array<{ readonly to: string; readonly kind: string; readonly text: string }>
  readonly close: () => void
}

/**
 * 构造假世界。
 *
 * @param input.accountOf - 会话 → 账号映射(未列出的会话视为解析不出)。
 * @param input.sessions - 会话事实(角色/活跃度/父/树根/preset)。
 * @param input.config - 部署配置。
 * @param input.ledger - 是否提供账本面(测试同租户判定)。
 */
function world(input: {
  readonly accountOf: Readonly<Record<string, string>>
  readonly sessions: Readonly<Record<string, Partial<SessionFacts> & { readonly role: 'main' | 'sub' }>>
  readonly config?: PresenceConfig
  readonly ledger?: boolean
  readonly agents?: readonly string[]
  readonly failDeliverFor?: readonly string[]
}): World {
  const root = mkdtempSync(join(tmpdir(), 'presence-service-'))
  for (const account of new Set(Object.values(input.accountOf))) {
    mkdirSync(join(root, account, '.eterna'), { recursive: true })
  }
  const stores = new Map<string, PresenceStore>()
  const router = new PresenceRealmRouter({
    dirOf: account => (Object.values(input.accountOf).includes(account) ? join(root, account) : undefined),
    now: () => T0,
    // 注意参数序:realm 的 create 是 (dir, account),不是 (account, dir)。
    create: (dir, account) => {
      // 时钟必须与 service 同源:store 自己的 #now 用于 claim/message 的 TTL 过滤,
      // 用真实时钟会让所有注入 T0 的数据看起来"早就过期"。
      const store = new PresenceStore(account, { workspaceDir: dir, tenantRoot: root, now: () => T0 })
      stores.set(account, store)
      return store
    },
  })

  const factsOf = (sessionId: string): SessionFacts => {
    const known = input.sessions[sessionId]
    if (known === undefined) {
      // 未登记的会话:主会话 + 离线(唯一安全降级)。
      return { sessionId, role: 'main', live: false, activity: 'offline', rootSessionId: sessionId }
    }
    return {
      sessionId,
      live: known.live ?? true,
      activity: known.activity ?? 'idle',
      role: known.role,
      rootSessionId: known.rootSessionId ?? sessionId,
      ...known.parentSessionId === undefined ? {} : { parentSessionId: known.parentSessionId },
      ...known.agentPreset === undefined ? {} : { agentPreset: known.agentPreset },
      ...known.title === undefined ? {} : { title: known.title },
    }
  }

  let seq = 0
  const sent: Array<{ readonly to: string; readonly kind: string; readonly text: string }> = []
  const liveAgents = new Map<string, HostAgent>()
  for (const id of input.agents ?? []) {
    liveAgents.set(id, {
      id,
      status: 'idle',
      followup(body: unknown) { sent.push({ to: id, kind: 'followup', text: bodyText(body) }) },
      inject(body: unknown) { sent.push({ to: id, kind: 'inject', text: bodyText(body) }) },
      steer(body: unknown) { sent.push({ to: id, kind: 'steer', text: bodyText(body) }) },
    })
  }

  const ports: PresencePorts = {
    agents: () => ({
      get: (id: string) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    }),
    subagents: () => undefined,
    sessionQuery: () => undefined,
    sessionController: () => undefined,
    accessLedger: () => (input.ledger === true
      ? {
        sessionOwner: (sessionId: string) => {
          const account = input.accountOf[sessionId]
          return account === undefined ? undefined : Object.keys(input.accountOf).indexOf(sessionId)
        },
        getUserById: (userId) => {
          const sessionId = Object.keys(input.accountOf)[userId]
          const account = sessionId === undefined ? undefined : input.accountOf[sessionId]
          return account === undefined ? undefined : { account }
        },
      }
      : undefined),
    log: () => {},
    now: () => T0,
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
    config: {
      enabled: true,
      defaultMode: 'queue',
      allowSubToForeignMain: false,
      messageSource: 'legacy',
      claimTtlMs: 30 * 60_000,
      messageTtlMs: 24 * 3_600_000,
      overlapThreshold: 0.5,
      topicWeight: 0.6,
      ...input.config,
    },
    now: () => T0,
    // 计数器式 id:常量 id 会在同账号第二条消息上撞 message 主键(真实实现是时间戳+随机,
    // 这里保持"每条唯一"这一同样多余的语义,避免测试自身制造假故障)。
    newId: (prefix) => { const n = seq++; return `${prefix}-${n}` },
  })

  return {
    service,
    stores,
    sent,
    close() {
      for (const store of stores.values()) store.close()
      router.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 取拒绝码(判定是联合类型:ok 为 true 时没有 code)。 */
function denialCode(verdict: { readonly ok: boolean; readonly code?: string }): string | undefined {
  return verdict.ok ? undefined : verdict.code
}

/** 从投递体里取正文。 */
function bodyText(body: unknown): string {
  const content = (body as { content?: readonly { text?: string }[] }).content
  return content?.map(chunk => chunk.text ?? '').join('') ?? ''
}

describe('授权前置(被拒请求不落库)', () => {
  it('跨账号投递被拒,且台账里**没有**这条消息', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'b-1': 'bob' },
      sessions: { 'a-1': { role: 'main' }, 'b-1': { role: 'main' } },
      ledger: true,
      agents: ['a-1', 'b-1'],
    })
    try {
      const verdict = w.service.check('a-1', 'b-1')
      expect(verdict.ok).toBe(false)
      expect(denialCode(verdict)).toBe('cross-tenant')
      await expect(w.service.sendMessage('a-1', { to: 'b-1', text: 'hi' })).rejects.toThrow(/其它账号/)
      // 关键断言:库是干净的(不是"写了但没送到")
      // 库可能根本没被打开(授权先于取库)——那更干净;打开过也必须是空的。
      const store = w.stores.get('alice')
      expect(store?.inboxOf('b-1').length ?? 0).toBe(0)
      expect(w.sent.length).toBe(0)
    } finally {
      w.close()
    }
  })

  it('给参谋发消息被拒(即使同租户同树)', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-1--adviser-1': 'alice' },
      sessions: {
        'a-1': { role: 'main' },
        'a-1--adviser-1': { role: 'sub', agentPreset: 'eterna-adviser', parentSessionId: 'a-1', rootSessionId: 'a-1' },
      },
      agents: ['a-1'],
    })
    try {
      const verdict = w.service.check('a-1', 'a-1--adviser-1')
      expect(verdict.ok).toBe(false)
      expect(denialCode(verdict)).toBe('adviser-reserved')
      // 参谋不出现在花名册
      const roster = w.service.roster('a-1')
      expect(roster.entries.map(entry => entry.sessionId)).not.toContain('a-1--adviser-1')
    } finally {
      w.close()
    }
  })

  it('子会话→其它主会话默认拒;配置放开后放行', async () => {
    const base = {
      accountOf: { 'main-a': 'alice', 'main-b': 'alice', 'sub-a': 'alice' },
      sessions: {
        'main-a': { role: 'main' as const },
        'main-b': { role: 'main' as const },
        'sub-a': { role: 'sub' as const, parentSessionId: 'main-a', rootSessionId: 'main-a' },
      },
      agents: ['main-a', 'main-b'],
    }
    const closed = world(base)
    try {
      const verdict = closed.service.check('sub-a', 'main-b')
      expect(verdict.ok).toBe(false)
      expect(denialCode(verdict)).toBe('sub-to-foreign-main-disabled')
    } finally {
      closed.close()
    }
    const open = world({ ...base, config: { allowSubToForeignMain: true } })
    try {
      expect(open.service.check('sub-a', 'main-b').ok).toBe(true)
    } finally {
      open.close()
    }
  })

  it('自己发给自己被拒(循环唤醒)', () => {
    const w = world({
      accountOf: { 'a-1': 'alice' },
      sessions: { 'a-1': { role: 'main' } },
    })
    try {
      const verdict = w.service.check('a-1', 'a-1')
      expect(verdict.ok).toBe(false)
      expect(denialCode(verdict)).toBe('self')
    } finally {
      w.close()
    }
  })
})

describe('全局视角候选(sessionsFor)', () => {
  it('主会话优先于子会话;同层级内新会话在前', () => {
    const w = world({
      accountOf: { 'm-old': 'alice', 's-child': 'alice', 'm-new': 'alice' },
      sessions: {
        'm-old': { role: 'main' },
        's-child': { role: 'sub', parentSessionId: 'm-old', rootSessionId: 'm-old' },
        'm-new': { role: 'main' },
      },
      ledger: true,
      agents: ['m-old', 's-child', 'm-new'],
    })
    try {
      const ids = w.service.sessionsFor('alice')
      // 两个主会话在子会话之前;主会话之间按 createdAt 降序(假世界统一 createdAt,
      // 故顺序由 knownSessions 给出——这条断言只钉「子会话排在主会话之后」这一硬规则)。
      expect(ids.indexOf('m-old')).toBeLessThan(ids.indexOf('s-child'))
      expect(ids.indexOf('m-new')).toBeLessThan(ids.indexOf('s-child'))
      expect(ids).toHaveLength(3)
    } finally {
      w.close()
    }
  })

  it('参谋会话被排除(私人旁注不得变成协作入口)', () => {
    const w = world({
      accountOf: { 'm-1': 'alice', 'm-1--adviser-1': 'alice' },
      sessions: {
        'm-1': { role: 'main' },
        'm-1--adviser-1': { role: 'sub', parentSessionId: 'm-1', agentPreset: 'eterna-adviser' },
      },
      ledger: true,
      agents: ['m-1', 'm-1--adviser-1'],
    })
    try {
      const ids = w.service.sessionsFor('alice')
      expect(ids).toEqual(['m-1'])
    } finally {
      w.close()
    }
  })

  it('账号没有会话时给空数组(不是抛错)', () => {
    const w = world({
      accountOf: { 'a-1': 'alice' },
      sessions: { 'a-1': { role: 'main' } },
      ledger: true,
      agents: ['a-1'],
    })
    try {
      expect(w.service.sessionsFor('bob')).toEqual([])
    } finally {
      w.close()
    }
  })
})

describe('花名册', () => {
  it('只列同账号会话;跨账号不可见', () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice', 'b-1': 'bob' },
      sessions: {
        'a-1': { role: 'main' },
        'a-2': { role: 'main' },
        'b-1': { role: 'main' },
      },
      ledger: true,
      agents: ['a-1', 'a-2', 'b-1'],
    })
    try {
      const roster = w.service.roster('a-1')
      expect(roster.entries.map(entry => entry.sessionId).sort()).toEqual(['a-2'])
    } finally {
      w.close()
    }
  })

  it('子会话的花名册收窄到自己树(看不到其它主会话)', () => {
    const w = world({
      accountOf: { 'main-a': 'alice', 'main-b': 'alice', 'sub-a': 'alice' },
      sessions: {
        'main-a': { role: 'main' },
        'main-b': { role: 'main' },
        'sub-a': { role: 'sub', parentSessionId: 'main-a', rootSessionId: 'main-a' },
      },
      agents: ['main-a', 'main-b', 'sub-a'],
    })
    try {
      const roster = w.service.roster('sub-a')
      // 同树的父会话可见;其它主会话不可见
      expect(roster.entries.map(entry => entry.sessionId)).toContain('main-a')
      expect(roster.entries.map(entry => entry.sessionId)).not.toContain('main-b')
    } finally {
      w.close()
    }
  })

  it('账号解析不出 → 空花名册(不抛、不退回全局库)', () => {
    const w = world({ accountOf: {}, sessions: {} })
    try {
      const roster = w.service.roster('unknown')
      expect(roster.entries).toEqual([])
      expect(roster.inbox).toEqual([])
    } finally {
      w.close()
    }
  })
})

describe('声明与查重', () => {
  it('声明后其它会话查重能命中(同主题)', () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      w.service.declare('a-1', { topic: '重构会话投递的持久化层', paths: ['packages/presence/src/store'] })
      const report = w.service.checkOverlap('a-2', { topic: '重构会话投递的持久化层' })
      expect(report.comparedAgainst).toBe(1)
      expect(report.warnings.length).toBe(1)
      expect(report.warnings[0]?.withSessionId).toBe('a-1')
    } finally {
      w.close()
    }
  })

  it('同一模块的不同工作不告警(路径相同但主题不同 → 分数不足阈值)', () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      w.service.declare('a-1', { topic: '给花名册加排序', paths: ['packages/presence/src'] })
      const report = w.service.checkOverlap('a-2', { topic: '修收件箱的分页', paths: ['packages/presence/src'] })
      expect(report.warnings).toEqual([])
    } finally {
      w.close()
    }
  })

  it('跨账号的声明不参与查重(租户隔离)', () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'b-1': 'bob' },
      sessions: { 'a-1': { role: 'main' }, 'b-1': { role: 'main' } },
      ledger: true,
      agents: ['a-1', 'b-1'],
    })
    try {
      w.service.declare('b-1', { topic: '重构会话投递的持久化层', paths: ['packages/presence/src'] })
      const report = w.service.checkOverlap('a-1', { topic: '重构会话投递的持久化层', paths: ['packages/presence/src'] })
      // 物理分库 ⇒ 连候选都看不见
      expect(report.comparedAgainst).toBe(0)
      expect(report.warnings).toEqual([])
    } finally {
      w.close()
    }
  })
})

describe('投递与收件箱', () => {
  it('同租户主↔主:queue 档走 followup,收件箱能看到', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      const outcome = await w.service.sendMessage('a-1', { to: 'a-2', text: '你也在改投递层?' })
      expect(outcome.delivered).toBe(true)
      expect(w.sent.length).toBe(1)
      expect(w.sent[0]?.to).toBe('a-2')
      const inbox = w.service.inbox('a-2')
      expect(inbox.length).toBe(1)
      expect(inbox[0]?.text).toBe('你也在改投递层?')
    } finally {
      w.close()
    }
  })

  it('幂等键:同 clientRef 重发不产生第二条消息', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      const first = await w.service.sendMessage('a-1', { to: 'a-2', text: '同一件事', clientRef: 'k-1' })
      const second = await w.service.sendMessage('a-1', { to: 'a-2', text: '同一件事', clientRef: 'k-1' })
      expect(second.message.id).toBe(first.message.id)
      expect(w.service.inbox('a-2').length).toBe(1)
    } finally {
      w.close()
    }
  })

  it('回复把原消息标 answered,并把回复投给对方', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      const sent = await w.service.sendMessage('a-1', { to: 'a-2', text: '冲突吗?' })
      await w.service.reply('a-2', { to: 'a-1', text: '不冲突,我做别的', replyTo: sent.message.id })
      const store = w.stores.get('alice')
      expect(store?.messageById(sent.message.id)?.state).toBe('answered')
      // 回复本身出现在发送方收件箱
      expect(w.service.inbox('a-1').some(message => message.text === '不冲突,我做别的')).toBe(true)
    } finally {
      w.close()
    }
  })

  it('ack 标记 acked;ack 别人的消息被拒', async () => {
    const w = world({
      accountOf: { 'a-1': 'alice', 'a-2': 'alice', 'a-3': 'alice' },
      sessions: { 'a-1': { role: 'main' }, 'a-2': { role: 'main' }, 'a-3': { role: 'main' } },
      agents: ['a-1', 'a-2'],
    })
    try {
      const sent = await w.service.sendMessage('a-1', { to: 'a-2', text: '知会一声' })
      expect(w.service.ack('a-2', sent.message.id)).toBe(true)
      expect(() => w.service.ack('a-3', sent.message.id)).toThrow(/不是发给当前会话/)
    } finally {
      w.close()
    }
  })
})
