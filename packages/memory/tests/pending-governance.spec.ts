/**
 * 待审队列治理(2026-12-16):
 * - 写入侧分诊:高置信(≥0.75)主题事实/做法自动生效;画像偏好/低置信/摘要待审;
 * - 队列侧兜底:超 TTL(14 天)或超上限(50 条)自动软失效,低优先级/最旧先出;
 * - 自动清理记 pending-prune 审计,不混入人工审批采纳率。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryAuditLedger } from '../src/audit.ts'
import {
  createMemory, MEMORY_AUTO_APPROVE_CONFIDENCE, MEMORY_PENDING_TTL_DAYS,
} from '../src/index.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(options: {
  now?: () => number
  pendingMaxItems?: number
  pendingTtlMs?: number
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-memory-pending-'))
  dirs.push(dir)
  const ledger = new MemoryAuditLedger({
    path: join(dir, 'memory-audit.jsonl'),
    ...(options.now !== undefined && { now: options.now }),
  })
  const memory = createMemory({
    workspaceDir: join(dir, 'NOTES'),
    dbPath: join(dir, 'memory.sqlite3'),
    audit: ledger,
    ...(options.now !== undefined && { now: options.now }),
    ...(options.pendingMaxItems !== undefined && { pendingMaxItems: options.pendingMaxItems }),
    ...(options.pendingTtlMs !== undefined && { pendingTtlMs: options.pendingTtlMs }),
  })
  return { memory, ledger }
}

describe('写入侧分诊(自动+审批档)', () => {
  it('高置信主题事实/做法自动生效;低置信主题事实与画像偏好待审', () => {
    const { memory } = setup()
    const high = memory.writeEntity({
      subject: 'domain:deploy', key: 'deploy-window', content: '发布窗口固定在周四凌晨',
      scope: 'domain', kind: 'semantic', confidence: MEMORY_AUTO_APPROVE_CONFIDENCE,
    })
    expect(high.record.reviewState).toBe('approved')
    const low = memory.writeEntity({
      subject: 'domain:deploy', key: 'deploy-rumor', content: '据说下周可能会切流量',
      scope: 'domain', kind: 'procedural', confidence: 0.4,
    })
    expect(low.record.reviewState).toBe('pending')
    const profile = memory.writeEntity({
      subject: 'user', key: 'weekly-report-language', content: '周报用中文',
      scope: 'user', kind: 'semantic', confidence: 0.95,
    })
    expect(profile.record.reviewState).toBe('pending')
    const compaction = memory.writeEntity({
      subject: 'domain:deploy', key: 'compacted-claim', content: '压缩摘要里的断言',
      scope: 'domain', kind: 'semantic', confidence: 0.95, source: 'compaction',
    })
    expect(compaction.record.reviewState).toBe('pending')
    memory.dispose()
  })
})

describe('待审队列兜底治理(prunePending)', () => {
  it('超过 TTL 未处理自动软失效,记 pending-prune 审计且不计入 review 采纳率', () => {
    let clock = 1_700_000_000_000
    const { memory, ledger } = setup({ now: () => clock })
    memory.writeEntity({ subject: 'user', key: 'stale-pref', content: '很久以前待审的偏好', scope: 'user', kind: 'semantic' })
    expect(memory.listForReview('pending').filter(row => row.invalidAt === null)).toHaveLength(1)
    clock += (MEMORY_PENDING_TTL_DAYS + 1) * DAY_MS
    const result = memory.prunePending()
    expect(result.expired).toBe(1)
    expect(result.overflow).toBe(0)
    expect(memory.listForReview('pending').filter(row => row.invalidAt === null)).toHaveLength(0)
    const row = memory.entities.listForReview('rejected').find(item => item.key === 'stale-pref')
    expect(row?.reviewState).toBe('rejected')
    expect(row?.invalidAt).not.toBeNull()
    const events = ledger.readAll()
    expect(events.map(event => event.kind)).toEqual(['pending-prune'])
    expect(events[0]).toMatchObject({
      kind: 'pending-prune',
      reason: 'ttl',
      items: [expect.objectContaining({ key: 'stale-pref' })],
    })
    // 自动清理不写 review 事件 → 人工审批采纳率保持无分母(null),不被污染
    expect(memory.metrics().reviews).toEqual({ approved: 0, rejected: 0, acceptanceRate: null })
    memory.dispose()
  })

  it('超上限按低优先级/最旧先软失效:低置信主题事实 → 画像偏好 → 压缩摘要', () => {
    let clock = 1_700_000_000_000
    const { memory, ledger } = setup({ now: () => clock, pendingMaxItems: 2 })
    memory.writeEntity({ subject: 'domain:ops', key: 'low-conf', content: '低置信主题事实待审', scope: 'domain', kind: 'semantic', confidence: 0.4 })
    clock += 1000
    memory.writeEntity({ subject: 'user', key: 'profile-pref', content: '画像偏好待审', scope: 'user', kind: 'semantic' })
    clock += 1000
    // 第三条写入触发自动清理:低置信主题事实(rank1)先出,保留画像与压缩摘要
    memory.writeEntity({ subject: 'domain:ops', key: 'compaction-claim', content: '压缩摘要断言', scope: 'domain', kind: 'semantic', confidence: 0.9, source: 'compaction' })
    const livePending = memory.listForReview('pending').filter(row => row.invalidAt === null).map(row => row.key)
    expect(livePending.sort()).toEqual(['compaction-claim', 'profile-pref'])
    expect(memory.entities.listForReview('rejected').find(item => item.key === 'low-conf')?.reviewState).toBe('rejected')
    const prune = ledger.readAll().find(event => event.kind === 'pending-prune')
    expect(prune).toMatchObject({ kind: 'pending-prune', reason: 'overflow' })
    memory.dispose()
  })

  it('prunePending 可显式指定 maxItems / ttlMs / now(不依赖写入口触发)', () => {
    const clock = 1_700_000_000_000
    const { memory } = setup({ now: () => clock })
    memory.writeEntity({ subject: 'user', key: 'a', content: '偏好甲', scope: 'user', kind: 'semantic' })
    memory.writeEntity({ subject: 'user', key: 'b', content: '偏好乙', scope: 'user', kind: 'semantic' })
    memory.writeEntity({ subject: 'user', key: 'c', content: '偏好丙', scope: 'user', kind: 'semantic' })
    const result = memory.prunePending({ maxItems: 1, now: clock })
    expect(result.overflow).toBe(2)
    expect(result.expired).toBe(0)
    expect(memory.listForReview('pending').filter(row => row.invalidAt === null)).toHaveLength(1)
    memory.dispose()
  })
})
