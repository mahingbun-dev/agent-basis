/**
 * 待审记忆分诊纯逻辑(2026-12-16):重点/常规分组、筛选、多选/全选与
 * 新面板文案键面(zh/en 齐备)。
 */
import { describe, expect, it } from 'vitest'
import type { MemoryPendingView } from '../src/types.ts'
import {
  filterPending, isAttentionPending, pendingConfidenceOf, pendingPriorityOf, pendingScopeOf, pendingSignalOf,
  pruneSelection, selectAllOf, selectionState, splitPending, toggleSelected, PENDING_ATTENTION_CONFIDENCE,
} from '../src/client/pending-triage.ts'
import { en, zh } from '../src/client/locales.ts'

function item(overrides: Partial<MemoryPendingView> & { id: number }): MemoryPendingView {
  return {
    subject: 'domain:deploy',
    key: `k-${overrides.id}`,
    content: '内容',
    summary: '',
    source: 'consolidation',
    originSessionId: null,
    updatedAt: 1000,
    scope: 'domain',
    kind: 'semantic',
    confidence: 0.9,
    domainKey: 'deploy',
    createdAt: 1000,
    ...overrides,
  }
}

describe('pending triage(重点/常规)', () => {
  it('阈值与 @eterna/memory 自动生效阈值对齐(0.75)', () => {
    expect(PENDING_ATTENTION_CONFIDENCE).toBe(0.75)
  })

  it('分诊信号:压缩摘要 > 画像 > 低置信 > 常规', () => {
    expect(pendingSignalOf(item({ id: 1, source: 'compaction', scope: 'user' }))).toBe('compaction')
    expect(pendingSignalOf(item({ id: 2, scope: 'user' }))).toBe('profile')
    expect(pendingSignalOf(item({ id: 3, confidence: 0.5 }))).toBe('low-confidence')
    expect(pendingSignalOf(item({ id: 4, confidence: 0.75 }))).toBe('routine')
    expect(isAttentionPending(item({ id: 5, confidence: 0.4 }))).toBe(true)
    expect(isAttentionPending(item({ id: 6, scope: 'user' }))).toBe(true)
    expect(isAttentionPending(item({ id: 7, source: 'compaction' }))).toBe(true)
    expect(isAttentionPending(item({ id: 8, confidence: 0.9 }))).toBe(false)
  })

  it('上游治理优先级优先:P0 高优先、P1 画像、P2 常规', () => {
    expect(pendingPriorityOf(item({ id: 1, reviewPriority: 'P0' }))).toBe('P0')
    expect(pendingPriorityOf(item({ id: 2, reviewPriority: 'P1' }))).toBe('P1')
    expect(pendingPriorityOf(item({ id: 3, reviewPriority: 'P2', confidence: 0.4 }))).toBe('P2')
    expect(pendingPriorityOf(item({ id: 4 }))).toBeNull()
    // P0(冲突/敏感/摘要类)即使域层也算需要确认;P2 域事实即使低置信也归常规(按上游分级)
    expect(pendingSignalOf(item({ id: 10, reviewPriority: 'P0' }))).toBe('priority-p0')
    expect(isAttentionPending(item({ id: 10, reviewPriority: 'P0' }))).toBe(true)
    expect(pendingSignalOf(item({ id: 11, reviewPriority: 'P1', scope: 'domain' }))).toBe('profile')
    expect(isAttentionPending(item({ id: 11, reviewPriority: 'P1' }))).toBe(true)
    expect(pendingSignalOf(item({ id: 12, reviewPriority: 'P2', confidence: 0.4 }))).toBe('routine')
    expect(isAttentionPending(item({ id: 12, reviewPriority: 'P2', confidence: 0.4 }))).toBe(false)
  })

  it('旧宿主缺 scope/confidence 字段:按 subject 前缀与缺省置信 0.8 兜底', () => {
    const legacyItem = (id: number, subject: string): MemoryPendingView => ({
      id,
      subject,
      key: `k-${id}`,
      content: '内容',
      summary: '',
      source: 'consolidation',
      originSessionId: null,
      updatedAt: 1000,
    })
    const legacyUser = legacyItem(1, 'user')
    const legacyDomain = legacyItem(2, 'domain:deploy')
    expect(pendingScopeOf(legacyUser)).toBe('user')
    expect(pendingScopeOf(legacyDomain)).toBe('domain')
    expect(pendingConfidenceOf(legacyDomain)).toBe(0.8)
    expect(pendingSignalOf(legacyUser)).toBe('profile')
    expect(pendingSignalOf(legacyDomain)).toBe('routine')
  })

  it('splitPending 保持组内原顺序,attention 在前', () => {
    const items = [
      item({ id: 1, confidence: 0.9 }),
      item({ id: 2, scope: 'user' }),
      item({ id: 3, confidence: 0.3 }),
      item({ id: 4, source: 'compaction' }),
    ]
    const split = splitPending(items)
    expect(split.attention.map(entry => entry.id)).toEqual([2, 3, 4])
    expect(split.routine.map(entry => entry.id)).toEqual([1])
  })

  it('filterPending 按筛选键过滤', () => {
    const items = [item({ id: 1 }), item({ id: 2, scope: 'user' }), item({ id: 3, confidence: 0.2 })]
    expect(filterPending(items, 'all').map(entry => entry.id)).toEqual([1, 2, 3])
    expect(filterPending(items, 'attention').map(entry => entry.id)).toEqual([2, 3])
    expect(filterPending(items, 'routine').map(entry => entry.id)).toEqual([1])
  })
})

describe('多选/全选纯逻辑', () => {
  const items = [item({ id: 1 }), item({ id: 2 }), item({ id: 3 })]

  it('toggleSelected 增删指定 id,不修改原集合', () => {
    const initial = new Set<number>()
    const added = toggleSelected(initial, 2, true)
    expect([...added]).toEqual([2])
    expect(initial.size).toBe(0)
    expect([...toggleSelected(added, 2, false)]).toEqual([])
  })

  it('selectAllOf / selectionState 三分态', () => {
    expect(selectionState(new Set(), items)).toBe('none')
    expect(selectionState(new Set([1]), items)).toBe('partial')
    expect(selectionState(selectAllOf(items), items)).toBe('all')
    expect(selectionState(new Set(), [])).toBe('none')
  })

  it('pruneSelection 移除已不在待审列表中的 id(刷新/动作后防幽灵选中)', () => {
    const pruned = pruneSelection(new Set([1, 2, 3]), [item({ id: 1 }), item({ id: 3 })])
    expect([...pruned].sort()).toEqual([1, 3])
  })
})

describe('新面板文案键面(zh/en)', () => {
  const keys = [
    'tab.overview', 'tab.pending', 'tab.memory', 'tab.services', 'tab.guide', 'tab.observability',
    'overview.statPending', 'overview.attentionTitle', 'overview.attentionHint', 'overview.goPending',
    'overview.approveRoutine', 'overview.routineNudge',
    'memory.pendingStrategy', 'memory.pendingFilterAll', 'memory.pendingFilterAttention',
    'memory.pendingFilterRoutine', 'memory.pendingSelectAllCount', 'memory.pendingApproveSelected',
    'memory.pendingRejectSelected', 'memory.pendingApproveRoutine', 'memory.pendingTagProfile',
    'memory.pendingTagLowConfidence', 'memory.pendingTagRoutine', 'memory.pendingShowMore',
    'memory.pendingTagP0', 'memory.pendingPriorityP0', 'memory.pendingPriorityP1', 'memory.pendingPriorityP2',
    'memory.pendingEvidenceLabel',
    'memory.searchPlaceholder', 'memory.totalSummary', 'memory.groupExpandAll',
    'services.toolsShowAll', 'guide.showAll', 'compaction.title', 'compaction.hint',
  ] as const

  it('zh 新键齐备且为中文(占位符键保留 {count}/{attention} 等)', () => {
    for (const key of keys) {
      expect(zh[key], `zh.${key} 缺失`).toBeTruthy()
      expect(zh[key], `zh.${key} 应为中文`).toMatch(/\p{Script=Han}/u)
    }
    expect(zh['memory.pendingSelectAllCount']).toContain('{count}')
    expect(zh['overview.statPendingSub']).toContain('{attention}')
    expect(zh['memory.pendingTagLowConfidence']).toContain('{value}')
  })

  it('en 新键齐备', () => {
    for (const key of keys) {
      expect(en[key], `en.${key} 缺失`).toBeTruthy()
    }
  })
})
