import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MEMORY_DEFERRED_MS, MEMORY_PENDING_MAX_PER_SCOPE, MEMORY_PROVISIONAL_TTL_MS,
  checkEvidenceSupport, createMemory, parseControlInstruction, routeMemoryAdmission,
} from '../src/index.ts'
import type { Memory } from '../src/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function openMemory(nowRef: { value: number }): Memory {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-memory-gov-'))
  dirs.push(dir)
  return createMemory({
    workspaceDir: dir,
    dbPath: join(dir, 'memory.sqlite3'),
    now: () => nowRef.value,
  })
}

describe('准入路由与证据准入', () => {
  it('L0/L1/L2/L3 分流与既有策略兼容', () => {
    const now = 1_000_000
    expect(routeMemoryAdmission(
      { subject: 'user', key: 'k', content: 'c', scope: 'user', source: 'explicit' },
      { now },
    )).toMatchObject({ route: 'L0', trustStatus: 'verified', reviewState: 'approved', trustLevel: 'user_explicit' })

    expect(routeMemoryAdmission(
      { subject: 'domain:deploy', key: 'k', content: '蓝绿发布', scope: 'domain', kind: 'semantic', source: 'agent', confidence: 0.9 },
      { now },
    )).toMatchObject({ route: 'L1', trustStatus: 'provisional', reviewState: 'approved', expiresAt: now + MEMORY_PROVISIONAL_TTL_MS })

    expect(routeMemoryAdmission(
      { subject: 'domain:deploy', key: 'k', content: '一般事实', scope: 'domain', kind: 'semantic', source: 'agent', confidence: 0.8 },
      { now },
    )).toMatchObject({ route: 'L2', trustStatus: 'candidate', reviewState: 'pending', priority: 'P2' })

    expect(routeMemoryAdmission(
      { subject: 'user', key: 'k', content: '偏好', scope: 'user', kind: 'semantic', source: 'agent' },
      { now },
    )).toMatchObject({ route: 'L2', priority: 'P1' })
  })

  it('压缩摘要来源在任何策略下强制候选待审(P0)，不受模型/调用方审核状态影响', () => {
    for (const policy of ['auto-review', 'full-auto', 'explicit-only'] as const) {
      expect(routeMemoryAdmission(
        { subject: 'domain:deploy', key: 'k', content: '二手摘要', scope: 'domain', kind: 'semantic', source: 'compaction', reviewState: 'approved' },
        { now: 10, policy, evidenceSupported: true },
      )).toMatchObject({ route: 'L2', trustStatus: 'candidate', reviewState: 'pending', priority: 'P0', trustLevel: 'compact_summary' })
    }
  })

  it('后台提案证据不足 → L3 不落库；证据支撑足够放行', () => {
    const transcript = '[用户] 以后周报都用中文写，周五发我。\n[助手] 好的，记住周报用中文。'
    const supported = checkEvidenceSupport('周报用中文', transcript)
    expect(supported.supported).toBe(true)
    expect(supported.quote).toBeTruthy()
    const unsupported = routeMemoryAdmission(
      { subject: 'domain:deploy', key: 'k', content: '部署采用蓝绿策略', scope: 'domain', kind: 'semantic', source: 'consolidation' },
      { now: 10, transcript },
    )
    expect(unsupported).toMatchObject({ route: 'L3', persist: false, reasonCode: 'unsupported_evidence' })
    expect(() => {
      const mem = openMemory({ value: 10 })
      try {
        mem.writeEntity({
          subject: 'domain:deploy', key: 'k', content: '部署采用蓝绿策略',
          scope: 'domain', kind: 'semantic', source: 'consolidation',
          originSessionId: 's1', transcript,
        })
      } finally {
        mem.dispose()
      }
    }).toThrow(/L3 tentative/)
  })
})

describe('信任状态生命周期与检索安全', () => {
  it('L1 自动暂定:检索带暂定标记；到期过期移出检索；确认后升级 verified', () => {
    const clock = { value: 1_000_000 }
    const memory = openMemory(clock)
    try {
      const result = memory.writeEntity({
        subject: 'domain:deploy', key: 'deploy-blue-green', content: '发布采用蓝绿策略',
        scope: 'domain', kind: 'semantic', source: 'agent', confidence: 0.92,
      })
      expect(result.record).toMatchObject({ trustStatus: 'provisional', reviewState: 'approved', trustLevel: 'agent_tool' })
      expect(result.record.expiresAt).toBe(clock.value + MEMORY_PROVISIONAL_TTL_MS)
      expect(memory.buildIndex({ now: () => clock.value }).text).toContain('[暂定]')

      clock.value += MEMORY_PROVISIONAL_TTL_MS + 1
      expect(memory.entities.expireDue(clock.value).expiredProvisional).toBe(1)
      expect(memory.readEntity('domain:deploy', 'deploy-blue-green')).toBeNull()
      expect(memory.entities.search('蓝绿')).toHaveLength(0)
    } finally {
      memory.dispose()
    }

    const clock2 = { value: 2_000_000 }
    const memory2 = openMemory(clock2)
    try {
      const written = memory2.writeEntity({
        subject: 'domain:deploy', key: 'deploy-blue-green', content: '发布采用蓝绿策略',
        scope: 'domain', kind: 'semantic', source: 'agent', confidence: 0.92,
      })
      const confirmed = memory2.review(written.record.id, 'approved')
      expect(confirmed).toMatchObject({ trustStatus: 'verified', reviewState: 'approved', expiresAt: null })
      expect(memory2.entities.search('蓝绿')[0]?.record.trustStatus).toBe('verified')
    } finally {
      memory2.dispose()
    }
  })

  it('待审 TTL 到期归档并隐藏；拒绝后不可检索、不可再审批', () => {
    const clock = { value: 5_000_000 }
    const memory = openMemory(clock)
    try {
      const { record } = memory.writeEntity({
        subject: 'user', key: 'pref', content: '偏好简洁回复', scope: 'user', kind: 'semantic', source: 'agent',
      })
      expect(record.reviewState).toBe('pending')
      expect(record.trustStatus).toBe('candidate')
      expect(record.expiresAt).toBe(clock.value + 14 * 86_400_000)
      expect(memory.listForReview('pending')).toHaveLength(1)
      clock.value += 14 * 86_400_000 + 1
      const expired = memory.expireDue(clock.value)
      expect(expired.archivedPending).toBe(1)
      expect(memory.listForReview('pending')).toHaveLength(0)
      expect(memory.entities.search('简洁')).toHaveLength(0)
    } finally {
      memory.dispose()
    }

    const clock2 = { value: 6_000_000 }
    const memory2 = openMemory(clock2)
    try {
      const { record } = memory2.writeEntity({
        subject: 'user', key: 'pref', content: '偏好简洁回复', scope: 'user', kind: 'semantic', source: 'agent',
      })
      const rejected = memory2.review(record.id, 'rejected')
      expect(rejected).toMatchObject({ reviewState: 'rejected', trustStatus: 'rejected' })
      expect(rejected?.invalidAt).not.toBeNull()
      expect(memory2.entities.search('简洁')).toHaveLength(0)
    } finally {
      memory2.dispose()
    }
  })
})

describe('待审批配额 deferred、优先级排序与摘要', () => {
  it('单主题活跃上限 10：超出进入 deferred，不进入当前队列；处理后释放', () => {
    const clock = { value: 3_000_000 }
    const memory = openMemory(clock)
    try {
      const records = []
      for (let i = 0; i < MEMORY_PENDING_MAX_PER_SCOPE + 1; i += 1) {
        records.push(memory.writeEntity({
          subject: 'user', key: `pending-${i}`, content: `待审 alpha${i} unique${i}`,
          scope: 'user', kind: 'semantic', source: 'agent',
        }).record)
      }
      expect(records[MEMORY_PENDING_MAX_PER_SCOPE - 1]?.deferredUntil).toBeNull()
      const overflow = records[MEMORY_PENDING_MAX_PER_SCOPE]!
      expect(overflow.deferredUntil).toBe(clock.value + MEMORY_DEFERRED_MS)
      expect(memory.listForReview('pending')).toHaveLength(MEMORY_PENDING_MAX_PER_SCOPE)
      expect(memory.listForReview('pending').some(row => row.key === overflow.key)).toBe(false)
      expect(memory.releaseDeferred(clock.value)).toBe(0)
      memory.review(records[0]!.id, 'approved')
      const pendingAfter = memory.listForReview('pending')
      expect(pendingAfter).toHaveLength(MEMORY_PENDING_MAX_PER_SCOPE)
      expect(pendingAfter.some(row => row.key === overflow.key)).toBe(true)
    } finally {
      memory.dispose()
    }
  })

  it('优先级 P0 排在 P1/P2 前；摘要按优先级计数并给出最老年龄', () => {
    const clock = { value: 4_000_000 }
    const memory = openMemory(clock)
    try {
      memory.writeEntity({
        subject: 'domain:deploy', key: 'normal', content: '普通域事实 alpha', scope: 'domain', kind: 'semantic', source: 'agent',
      })
      memory.writeEntity({
        subject: 'user', key: 'pref', content: '用户偏好 beta', scope: 'user', kind: 'semantic', source: 'agent',
      })
      memory.writeEntity({
        subject: 'domain:deploy', key: 'summary', content: '压缩摘要 gamma', scope: 'domain', kind: 'semantic',
        source: 'compaction', evidenceSupported: true,
      })
      const pending = memory.listForReview('pending')
      expect(pending[0]?.reviewPriority).toBe('P0')
      expect(pending.map(row => row.reviewPriority)).toEqual(['P0', 'P1', 'P2'])
      const digest = memory.pendingReviewDigest()
      expect(digest.total).toBe(3)
      expect(digest.byPriority).toEqual({ P0: 1, P1: 1, P2: 1 })
      const groups = memory.pendingReviewGroups()
      expect(groups.length).toBeGreaterThan(0)
    } finally {
      memory.dispose()
    }
  })
})

describe('用户控制指令与检索预算', () => {
  it('解析 incognito / withhold / scope_block，普通语句返回 null', () => {
    expect(parseControlInstruction('本次会话不记录新内容')).toEqual({ kind: 'incognito' })
    expect(parseControlInstruction('开启隐身模式')).toEqual({ kind: 'incognito' })
    expect(parseControlInstruction('本次先不用关于部署的记忆')).toEqual({ kind: 'withhold', keyword: '部署' })
    expect(parseControlInstruction('忽略主题:协作')).toEqual({ kind: 'scope_block', keyword: '协作' })
    expect(parseControlInstruction('今天天气怎么样')).toBeNull()
  })

  it('incognito 阻止当前会话写入；withhold 过滤检索与读取；scope_block 按关键词屏蔽', () => {
    const clock = { value: 7_000_000 }
    const memory = openMemory(clock)
    try {
      memory.recordControl({ kind: 'incognito', sessionId: 's-incognito' })
      expect(memory.isIncognito('s-incognito')).toBe(true)
      expect(() => memory.writeEntity({
        subject: 'user', key: 'secret', content: '不落盘内容', scope: 'user', kind: 'semantic',
        source: 'explicit', originSessionId: 's-incognito',
      })).toThrow(/incognito/)
      expect(memory.readEntity('user', 'secret')).toBeNull()

      memory.writeEntity({
        subject: 'domain:deploy', key: 'secret-addr', content: '临时地址在科技园', scope: 'domain', kind: 'episodic',
        source: 'agent', confidence: 0.9,
      })
      memory.recordControl({ kind: 'withhold', keyword: '临时地址', sessionId: 's-withhold' })
      expect(memory.entities.search('临时地址')).toHaveLength(1)
      expect(memory.isWithheld(memory.readEntity('domain:deploy', 'secret-addr')!, 's-withhold')).toBe(true)
      expect(memory.isWithheld(memory.readEntity('domain:deploy', 'secret-addr')!, 's-other')).toBe(false)

      memory.recordControl({ kind: 'scope_block', keyword: '科技园', sessionId: 's-block' })
      expect(memory.isWithheld(memory.readEntity('domain:deploy', 'secret-addr')!, 's-block')).toBe(true)
    } finally {
      memory.dispose()
    }
  })

  it('检索:字段权重排序、kind 过滤、token 预算裁剪且至少返回一条', async () => {
    const clock = { value: 8_000_000 }
    const memory = openMemory(clock)
    try {
      memory.entities.write({ subject: 'domain:deploy', key: 'alpha', content: '普通正文 conf 高', confidence: 0.95, kind: 'episodic', scope: 'domain', domainKey: 'deploy' })
      memory.entities.write({ subject: 'domain:deploy', key: 'keyword-hit', content: '另一段正文', confidence: 0.55, kind: 'semantic', scope: 'domain', domainKey: 'deploy' })
      const scoreHits = memory.entities.search('keyword')
      expect(scoreHits[0]?.record.key).toBe('keyword-hit')

      memory.entities.write({ subject: 'domain:deploy', key: 'ep-1', content: '预算关键词 一', summary: '预算摘要', confidence: 0.8, kind: 'episodic', scope: 'domain', domainKey: 'deploy' })
      memory.entities.write({ subject: 'domain:deploy', key: 'ep-2', content: '预算关键词 二', summary: '预算摘要', confidence: 0.8, kind: 'episodic', scope: 'domain', domainKey: 'deploy' })
      const episodic = memory.entities.search('预算关键词', { kind: 'episodic' })
      expect(episodic).toHaveLength(2)
      const semantic = memory.entities.search('预算关键词', { kind: 'semantic' })
      expect(semantic).toHaveLength(0)

      const all = await memory.search('预算关键词', { includeNotes: false })
      expect(all).toHaveLength(2)
      const budgeted = await memory.search('预算关键词', { includeNotes: false, maxTokens: 1 })
      expect(budgeted).toHaveLength(1)
    } finally {
      memory.dispose()
    }
  })

  it('validUntil 到期行不再出现在检索与 live 列表', () => {
    const clock = { value: 9_000_000 }
    const memory = openMemory(clock)
    try {
      memory.entities.write({
        subject: 'domain:deploy', key: 'temp', content: '临时有效事实',
        scope: 'domain', domainKey: 'deploy', kind: 'episodic',
        validUntil: clock.value + 1_000,
      })
      expect(memory.entities.search('临时有效')).toHaveLength(1)
      clock.value += 2_000
      expect(memory.entities.search('临时有效')).toHaveLength(0)
      expect(memory.entities.listLive('domain:deploy')).toHaveLength(0)
    } finally {
      memory.dispose()
    }
  })
})
