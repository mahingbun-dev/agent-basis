/**
 * 待审记忆分诊纯逻辑(2026-12-16 审批队列治理):
 * - 需要你确认(attention):影响画像(user 层)、来源为压缩摘要(安全底线)、
 *   或置信度低于自动生效阈值(0.75)的低可信条目;
 * - 常规(routine):高置信主题事实/做法(新策略下已自动生效;仅旧策略遗留
 *   积压或 explicit-only 档位下才会出现在待审队列,可批量记住)。
 *
 * 与 @eterna/memory 的 MEMORY_AUTO_APPROVE_CONFIDENCE 同口径;面板包不引
 * memory 运行时依赖,常量在此显式对齐(单测钉住)。
 */
import type { MemoryPendingView } from '../types.ts'

/** 与 @eterna/memory MEMORY_AUTO_APPROVE_CONFIDENCE 对齐的自动生效阈值。 */
export const PENDING_ATTENTION_CONFIDENCE = 0.75

/** 待审条目分诊优先级。 */
export type PendingPriority = 'attention' | 'routine'

/** 待审条目标签信号(用于徽标文案与测试)。 */
export type PendingSignal = 'compaction' | 'priority-p0' | 'profile' | 'low-confidence' | 'routine'

/** 上游治理给出的待审优先级(P0/P1/P2;旧宿主或未分级返回 null)。 */
export function pendingPriorityOf(item: MemoryPendingView): 'P0' | 'P1' | 'P2' | null {
  return item.reviewPriority === 'P0' || item.reviewPriority === 'P1' || item.reviewPriority === 'P2'
    ? item.reviewPriority
    : null
}

/** 条目作用域(旧宿主缺 scope 字段时按 subject 前缀兜底)。 */
export function pendingScopeOf(item: MemoryPendingView): string {
  if (typeof item.scope === 'string' && item.scope !== '') return item.scope
  return item.subject === 'user' || item.subject.startsWith('user:') ? 'user' : 'domain'
}

/** 条目置信度(旧宿主缺字段时按写入口缺省 0.8)。 */
export function pendingConfidenceOf(item: MemoryPendingView): number {
  return typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? item.confidence : 0.8
}

/** 主信号:压缩摘要 > P0 > 画像/P1 > P2 常规 > 低置信(旧宿主兜底) > 常规。 */
export function pendingSignalOf(item: MemoryPendingView): PendingSignal {
  if (item.source === 'compaction') return 'compaction'
  const priority = pendingPriorityOf(item)
  if (priority === 'P0') return 'priority-p0'
  if (priority === 'P1' || pendingScopeOf(item) === 'user') return 'profile'
  if (priority === 'P2') return 'routine'
  // 旧宿主无 reviewPriority:用置信度兜底区分重点/常规
  if (pendingConfidenceOf(item) < PENDING_ATTENTION_CONFIDENCE) return 'low-confidence'
  return 'routine'
}

/** 是否需要用户重点确认。 */
export function isAttentionPending(item: MemoryPendingView): boolean {
  return pendingSignalOf(item) !== 'routine'
}

/** 分诊:重点在前、常规在后(组内保持快照顺序——updated_at 降序)。 */
export function splitPending(items: readonly MemoryPendingView[]): {
  readonly attention: readonly MemoryPendingView[]
  readonly routine: readonly MemoryPendingView[]
} {
  const attention: MemoryPendingView[] = []
  const routine: MemoryPendingView[] = []
  for (const item of items) {
    if (isAttentionPending(item)) attention.push(item)
    else routine.push(item)
  }
  return { attention, routine }
}

/** 筛选键。 */
export type PendingFilter = 'all' | 'attention' | 'routine'

/** 按筛选键过滤(保持原顺序)。 */
export function filterPending(items: readonly MemoryPendingView[], filter: PendingFilter): readonly MemoryPendingView[] {
  if (filter === 'all') return items
  if (filter === 'attention') return items.filter(isAttentionPending)
  return items.filter(item => !isAttentionPending(item))
}

/** 勾选集合变更(纯函数;用于全选/取消/单条切换与防误删已消失 id)。 */
export function toggleSelected(current: ReadonlySet<number>, id: number, checked: boolean): Set<number> {
  const next = new Set(current)
  if (checked) next.add(id)
  else next.delete(id)
  return next
}

/** 全选当前候选集(仅保留候选集内 id)。 */
export function selectAllOf(items: readonly MemoryPendingView[]): Set<number> {
  return new Set(items.map(item => item.id))
}

/** 清理勾选集合:移除已不在当前待审列表中的 id。 */
export function pruneSelection(current: ReadonlySet<number>, items: readonly MemoryPendingView[]): Set<number> {
  const valid = new Set(items.map(item => item.id))
  let changed = false
  const next = new Set<number>()
  for (const id of current) {
    if (valid.has(id)) next.add(id)
    else changed = true
  }
  return changed ? next : new Set(current)
}

/** 选择框三分态:'all' | 'partial' | 'none'。 */
export function selectionState(selected: ReadonlySet<number>, candidates: readonly MemoryPendingView[]): 'all' | 'partial' | 'none' {
  if (candidates.length === 0) return 'none'
  let hit = 0
  for (const item of candidates) {
    if (selected.has(item.id)) hit += 1
  }
  if (hit === 0) return 'none'
  return hit === candidates.length ? 'all' : 'partial'
}
