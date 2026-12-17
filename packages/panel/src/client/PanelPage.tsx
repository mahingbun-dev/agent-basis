/**
 * 基座面板主页面(2026-12-16 重设计):
 * 分区标签导航(总览 / 待审批 / 记忆库 / 能力状态 / 使用指南 / 用量与压缩)替代
 * 平铺长列表——首屏总览只呈重点(待审批关注项、关键数字、能力状态、最近记忆),
 * 完整信息按标签分区按需展开;所有长列表分组折叠 + 分批显示,避免滚动过长。
 *
 * 待审批队列按「需要你确认 / 常规待审」分诊:支持单选、全选当前筛选、批量
 * 记住与批量跳过(跳过两击确认);只有影响画像、低置信与压缩摘要来源属于
 * 需要确认(与 @eterna/memory 的自动生效策略同口径)。
 *
 * 数据经 inject 面到达(props.useSnapshot / props.refresh / props.review /
 * props.reviewBatch),不触 ctx。DOM 全部带 data-eterna-panel* 结构化锚点,
 * 供 E2E 严断言定位(非全文匹配)。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { Icon } from '@eterna/ui/icons'
import type { EternaPanelSnapshot, MemoryPendingView, ToolCard } from '../types.ts'
import { GUIDE_PROMPTS } from '../prompts.ts'
import { toolLocale } from './locales.ts'
import { correctionPrefillText, setCorrectionPrefill } from './correction-bridge.ts'
import type { ReviewBatchFn, ReviewFn, TrackCorrectionFn } from './index.ts'
import {
  filterPending, pendingConfidenceOf, pendingPriorityOf, pendingScopeOf, pendingSignalOf,
  pruneSelection, selectAllOf, selectionState, splitPending, toggleSelected,
  type PendingFilter,
} from './pending-triage.ts'

/** 区块头图标名(@eterna/ui/icons 的 Icon name 联合类型)。 */
type SectionIcon = ComponentProps<typeof Icon>['name']

/** 快照加载状态(inject hooks 份额的快照值)。 */
export type PanelSnapshotState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready', readonly snapshot: EternaPanelSnapshot }
  | { readonly status: 'error', readonly message: string }

/** 面板组件 props(inject 面注入:hooks.snapshot → useSnapshot 选择器钩子,加 refresh/review 回调)。 */
export interface PanelPageProps {
  /**
   * hooks 份额绑定的选择器钩子(SnapshotSelectorHook 形态:必传 selector,
   * dsh-client-store contract.ts:`<S>(sel: (s: T) => S) => S`)。
   */
  readonly useSnapshot: <S>(selector: (state: PanelSnapshotState) => S) => S
  /** 重新拉取快照。 */
  readonly refresh: () => void
  /**
   * 记忆裁决回调(M-M2 T9):批/拒待审记忆,经宿主 eternaPanel/review 端点
   * (Memory.review 软失效语义);成功后自动刷新快照。
   */
  readonly review: ReviewFn
  /** 批量裁决回调(2026-12-16 多选/全选);缺省时退回逐条 review。 */
  readonly reviewBatch?: ReviewBatchFn
  /** 画像纠正留痕回调(T13 指标埋点):fire-and-forget,失败静默不打断纠正。 */
  readonly trackCorrection?: TrackCorrectionFn
  /**
   * 最近压缩 checkpoint 拉取回调(M-C4 视图):走 eternaCompaction/
   * recentCheckpoints(管理员可见);缺席=宿主未提供该端点(老宿主),卡片不渲染。
   */
  readonly loadCheckpoints?: () => Promise<CheckpointsOutcome>
  /** 标准语言席位(locale 插件绑定)。 */
  readonly t: (key: string) => string
  /** 当前语言(工具名/说明本地化用)。 */
  readonly lang?: 'zh' | 'en'
}

type TabId = 'overview' | 'pending' | 'memory' | 'services' | 'guide' | 'observability'

/** 区块头(统一骨架):图标 + 标题(h2) + 可选计数徽标 + 右侧动作位。 */
function SectionHead({ icon, title, count, actions }: {
  readonly icon: SectionIcon
  readonly title: string
  readonly count?: ReactNode
  readonly actions?: ReactNode
}): ReactElement {
  return (
    <div data-eterna-panel="section-head" className="ep-section-head">
      <span data-eterna-panel="section-icon" className="ep-section-icon" aria-hidden="true"><Icon name={icon} size={18} /></span>
      <h2 data-eterna-panel="section-title" className="ep-section-title">{title}</h2>
      {count !== undefined && <span data-eterna-panel="section-count" className="ep-count">{count}</span>}
      {actions !== undefined && <div data-eterna-panel="section-actions" className="ep-section-actions">{actions}</div>}
    </div>
  )
}

/** 子卡头(待审/画像/功能域/指标共用骨架):图标 + 标题(h3) + 右侧计数/动作。 */
function SubCardHead({ icon, title, tail }: {
  readonly icon: SectionIcon
  readonly title: string
  readonly tail?: ReactNode
}): ReactElement {
  return (
    <div data-eterna-panel="mem-pending-head" className="ep-sub-head">
      <span data-eterna-panel="mem-pending-title" className="ep-sub-title">
        <span data-eterna-panel="sub-icon" className="ep-sub-icon" aria-hidden="true"><Icon name={icon} size={16} /></span>
        <h3>{title}</h3>
      </span>
      {tail}
    </div>
  )
}

function Metric({ label, value, muted = false }: {
  readonly label: string
  readonly value: ReactNode
  /** 无数据(「暂无」语义,不是 0):数值弱化为 muted。 */
  readonly muted?: boolean
}): ReactElement {
  return (
    <span data-eterna-panel="metric" className="ep-metric" {...(muted && { 'data-eterna-panel-muted': 'true' })}>
      <span data-eterna-panel="metric-value" className="ep-metric-value">{value}</span>
      <span data-eterna-panel="metric-label" className="ep-metric-label">{label}</span>
    </span>
  )
}

/** 秒/分/小时/天友好时长。 */
function formatClock(date: Date | null): string {
  if (date === null || Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function timeOf(ms: number): string {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : formatClock(date)
}

/**
 * 两击确认按钮(access confirm-button.tsx TwoClickButton 同款语义,面板本地轻量版):
 * 首次点击进入待确认态,4s 无操作或移出/失焦自动解除;确认后执行并复位。
 * 破坏性操作统一走两击(禁用原生 confirm:内嵌 webview 卡死实测)。
 */
function ConfirmButton({ label, confirmLabel, className, anchor, disabled, onConfirm }: {
  readonly label: string
  readonly confirmLabel: string
  readonly className: string
  /** E2E 结构化锚点(data-eterna-panel 值;缺省不带)。 */
  readonly anchor?: string
  readonly disabled: boolean
  readonly onConfirm: () => void
}): ReactElement {
  const [armed, setArmed] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const disarm = useCallback((): void => {
    window.clearTimeout(timer.current)
    setArmed(false)
  }, [])
  useEffect(() => () => { window.clearTimeout(timer.current) }, [])
  const handleClick = (): void => {
    if (disabled) return
    if (!armed) {
      setArmed(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => { setArmed(false) }, 4000)
      return
    }
    disarm()
    onConfirm()
  }
  return (
    <button
      type="button"
      className={armed ? `${className} is-armed` : className}
      disabled={disabled}
      {...(anchor !== undefined && { 'data-eterna-panel': anchor })}
      data-armed={armed ? 'true' : undefined}
      onMouseLeave={disarm}
      onBlur={disarm}
      onClick={handleClick}
    >{armed ? confirmLabel : label}</button>
  )
}

/** 单条记忆渲染:key chip/时间 meta 行 + 内容(默认 2 行截断,点击展开全文)。 */
function MemoryEntityRow({ entity, dense = false }: {
  readonly entity: EternaPanelSnapshot['memory']['entities'][number]
  readonly dense?: boolean
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const long = entity.content.length > 120 || entity.content.includes('\n')
  return (
    <div data-eterna-panel="mem-entity" data-eterna-panel-mem-entity={entity.subject + '/' + entity.key} className={dense ? 'ep-memory-row ep-memory-row-dense' : 'ep-memory-row'}>
      <div data-eterna-panel="mem-entity-head" className="ep-memory-head">
        <span data-eterna-panel="mem-entity-key" className="ep-key">{entity.key}</span>
        <span data-eterna-panel="mem-entity-time" className="ep-memory-time">{timeOf(entity.updatedAt)}</span>
      </div>
      <div
        data-eterna-panel="mem-entity-content"
        className="ep-content"
        data-eterna-panel-clamped={(!expanded && long) ? 'true' : undefined}
      >
        {entity.content}
      </div>
      {long && !dense && (
        <div className="ep-row-foot">
          <button
            type="button"
            className="ep-link"
            data-eterna-panel="mem-expand"
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? '收起' : '显示全文'}
          </button>
        </div>
      )}
    </div>
  )
}

function pendingKindLabel(kind: string | undefined, t: (key: string) => string): string {
  if (kind === 'procedural') return t('memory.pendingKindProcedural')
  if (kind === 'episodic') return t('memory.pendingKindEpisodic')
  return t('memory.pendingKindSemantic')
}

function pendingSubjectLabel(item: MemoryPendingView, t: (key: string) => string): string {
  const scope = pendingScopeOf(item)
  if (scope === 'user') return t('memory.pendingSubjectUser')
  const domain = typeof item.domainKey === 'string' && item.domainKey !== ''
    ? item.domainKey
    : item.subject.replace(/^domain:/, '')
  return t('memory.pendingSubjectDomain').replace('{key}', domain === '' ? item.subject : domain)
}

/**
 * 单条待审记忆:勾选框 + key chip + 分诊徽标行 / 出处 meta / 内容(默认折叠为
 * 2 行或压缩摘要隐藏) / 记住·跳过按钮;跳过两击确认;防重复点击。
 */
function MemoryPendingRow({ item, selected, onToggle, review, t }: {
  readonly item: MemoryPendingView
  readonly selected: boolean
  readonly onToggle: (checked: boolean) => void
  readonly review: ReviewFn
  readonly t: (key: string) => string
}): ReactElement {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fromCompaction = item.source === 'compaction'
  const signal = pendingSignalOf(item)
  const priority = pendingPriorityOf(item)
  const confidence = pendingConfidenceOf(item)
  const long = item.content.length > 160 || item.content.includes('\n')
  const [expanded, setExpanded] = useState(false)
  const time = timeOf(item.updatedAt)
  const showContent = !fromCompaction || expanded
  const isClamped = showContent && !expanded && long
  const toggleVisible = fromCompaction || long
  const decide = (decision: 'approved' | 'rejected'): void => {
    setBusy(true)
    setError(null)
    void review(item.id, decision).then((outcome) => {
      if (!outcome.ok) {
        setError(outcome.message ?? t('state.error'))
        setBusy(false)
        return
      }
      setBusy(false)
    })
  }
  const signalLabel = signal === 'compaction'
    ? t('memory.pendingCompaction')
    : signal === 'priority-p0'
      ? t('memory.pendingTagP0')
      : signal === 'profile'
        ? t('memory.pendingTagProfile')
        : signal === 'low-confidence'
          ? t('memory.pendingTagLowConfidence').replace('{value}', confidence.toFixed(2))
          : t('memory.pendingTagRoutine')
  const evidence = typeof item.evidenceQuote === 'string' && item.evidenceQuote.trim() !== '' ? item.evidenceQuote : null
  return (
    <div
      data-eterna-panel="mem-pending-row"
      data-eterna-panel-pending={String(item.id)}
      data-eterna-panel-pending-compaction={fromCompaction ? 'true' : undefined}
      data-eterna-panel-pending-signal={signal}
      data-selected={selected ? 'true' : undefined}
      className="ep-pending-row"
    >
      <label className="ep-check">
        <input
          type="checkbox"
          checked={selected}
          onChange={(event) => { onToggle(event.target.checked) }}
          data-eterna-panel="mem-select"
          data-eterna-panel-select-id={String(item.id)}
          aria-label={t('memory.pendingSelectRow').replace('{key}', item.key)}
        />
      </label>
      <div className="ep-pending-main">
        <div data-eterna-panel="mem-pending-top" className="ep-row-head">
          <span data-eterna-panel="mem-entity-key" className="ep-key">{item.key}</span>
          {priority !== null && (
            <span data-eterna-panel="mem-pending-priority" data-priority={priority} className="ep-tag ep-tag-priority">
              {t(`memory.pendingPriority${priority}`)}
            </span>
          )}
          <span data-eterna-panel="mem-pending-tag" data-signal={signal} className="ep-tag">{signalLabel}</span>
          <span data-eterna-panel="mem-pending-kind" className="ep-tag ep-tag-soft">{pendingKindLabel(item.kind, t)}</span>
        </div>
        <div data-eterna-panel="mem-pending-meta" className="ep-meta">
          <span>{pendingSubjectLabel(item, t)}</span>
          {item.originSessionId !== null && (
            <span data-eterna-panel="mem-pending-session" title={item.originSessionId}>{item.originSessionId.slice(0, 13)}</span>
          )}
          <span>{time}</span>
        </div>
        {showContent && (
          <div
            data-eterna-panel="mem-entity-content"
            data-eterna-panel-clamped={isClamped ? 'true' : undefined}
            className="ep-content"
          >{item.content}</div>
        )}
        {evidence !== null && (
          <div data-eterna-panel="mem-pending-evidence" className="ep-evidence">
            <span className="ep-evidence-label">{t('memory.pendingEvidenceLabel')}</span>
            <span className="ep-evidence-quote">{evidence}</span>
          </div>
        )}
        <div className="ep-row-foot">
          {toggleVisible && (
            <button
              type="button"
              className="ep-link"
              data-eterna-panel="mem-pending-detail-toggle"
              data-eterna-panel-expanded={expanded ? 'true' : undefined}
              aria-expanded={expanded}
              onClick={() => { setExpanded(v => !v) }}
            >{expanded ? t('memory.pendingCollapse') : t('memory.pendingExpand')}</button>
          )}
          {error !== null && <span data-eterna-panel="mem-pending-error" className="ep-row-error">{error}</span>}
          <div data-eterna-panel="mem-pending-actions" className="ep-row-actions">
            <button
              type="button"
              className="ep-btn"
              data-eterna-panel="mem-approve"
              disabled={busy}
              onClick={() => { decide('approved') }}
            >{busy ? t('memory.deciding') : (<><Icon name="check" size={14} />{t('memory.approve')}</>)}</button>
            <ConfirmButton
              label={t('memory.reject')}
              confirmLabel={t('memory.rejectConfirm')}
              className="ep-btn ep-btn-danger"
              anchor="mem-reject"
              disabled={busy}
              onConfirm={() => { decide('rejected') }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

/** 待审批记忆队列(2026-12-16 重设计:分诊筛选 + 多选/全选 + 批量记住/跳过 + 分批显示)。 */
function MemoryPendingSection({ snapshot, filter, onFilterChange, review, onBatch, bulkBusy, bulkError, t }: {
  readonly snapshot: EternaPanelSnapshot
  readonly filter: PendingFilter
  readonly onFilterChange: (filter: PendingFilter) => void
  readonly review: ReviewFn
  readonly onBatch: (ids: readonly number[], decision: 'approved' | 'rejected') => Promise<boolean>
  readonly bulkBusy: boolean
  readonly bulkError: string | null
  readonly t: (key: string) => string
}): ReactElement {
  const memory = snapshot.memory
  const pending = useMemo(() => memory.pending ?? [], [memory.pending])
  const { attention, routine } = useMemo(() => splitPending(pending), [pending])
  // 当前筛选为空但另一个分组有内容时,自动落到有内容的分组(不显示空列表)。
  const effectiveFilter: PendingFilter = filter === 'attention' && attention.length === 0 && routine.length > 0
    ? 'routine'
    : filter === 'routine' && routine.length === 0 && attention.length > 0
      ? 'attention'
      : filter
  const candidates = useMemo(() => filterPending(pending, effectiveFilter), [pending, effectiveFilter])
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [visibleCount, setVisibleCount] = useState(12)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const selectState = selectionState(selected, candidates)

  useEffect(() => {
    setSelected(prev => pruneSelection(prev, candidates))
    setVisibleCount(12)
  }, [pending, effectiveFilter, candidates])

  useEffect(() => {
    if (selectAllRef.current !== null) selectAllRef.current.indeterminate = selectState === 'partial'
  }, [selectState])

  const visible = candidates.slice(0, visibleCount)
  const selectedIds = candidates.filter(item => selected.has(item.id)).map(item => item.id)
  const selectedCount = selectedIds.length
  const attentionIds = new Set(attention.map(item => item.id))
  const groupOf = (item: MemoryPendingView): 'attention' | 'routine' => (attentionIds.has(item.id) ? 'attention' : 'routine')
  const hasBothGroups = effectiveFilter === 'all' && attention.length > 0 && routine.length > 0

  const toggleAll = (): void => {
    if (selectState === 'all') setSelected(new Set())
    else setSelected(selectAllOf(candidates))
  }
  const approveSelected = (): void => {
    if (selectedCount === 0 || bulkBusy) return
    void onBatch(selectedIds, 'approved').then((ok) => { if (ok) setSelected(new Set()) })
  }
  const rejectSelected = (): void => {
    if (selectedCount === 0 || bulkBusy) return
    void onBatch(selectedIds, 'rejected').then((ok) => { if (ok) setSelected(new Set()) })
  }
  const approveRoutine = (): void => {
    if (routine.length === 0 || bulkBusy) return
    void onBatch(routine.map(item => item.id), 'approved')
  }
  const loadedNote = memory.pendingCount > pending.length
    ? t('memory.pendingLoadedPartial').replace('{loaded}', String(pending.length)).replace('{total}', String(memory.pendingCount))
    : t('memory.pendingLoadedNote').replace('{shown}', String(Math.min(visibleCount, candidates.length))).replace('{total}', String(candidates.length))

  return (
    <section data-eterna-panel="section" data-eterna-panel-section="pending" className="ep-section" aria-label={t('memory.pendingTitle')}>
      <SectionHead
        icon="memory"
        title={t('memory.pendingTitle')}
        count={<span data-eterna-panel="mem-pending-count">{t('memory.pendingCountLabel').replace('{count}', String(memory.pendingCount))}</span>}
      />
      <p data-eterna-panel="mem-pending-hint" className="ep-note">{t('memory.pendingHint')}</p>
      <p data-eterna-panel="mem-pending-strategy" className="ep-note ep-note-soft">{t('memory.pendingStrategy')}</p>
      <div data-eterna-panel="mem-pending" className="ep-pending" aria-label={t('memory.pendingTitle')}>
        {pending.length === 0
          ? <span data-eterna-panel="placeholder" className="ep-placeholder">{t('memory.pendingEmptyAll')}</span>
          : (
            <>
              <div data-eterna-panel="pending-toolbar" className="ep-pending-toolbar">
                <div data-eterna-panel="pending-filters" className="ep-filter-row" role="group" aria-label={t('memory.pendingTitle')}>
                  <button
                    type="button"
                    className={`ep-filter${effectiveFilter === 'all' ? ' is-active' : ''}`}
                    data-eterna-panel="mem-pending-filter"
                    data-filter="all"
                    aria-pressed={effectiveFilter === 'all'}
                    onClick={() => { onFilterChange('all') }}
                  >{t('memory.pendingFilterAll')} <span className="ep-filter-count">{pending.length}</span></button>
                  <button
                    type="button"
                    className={`ep-filter${effectiveFilter === 'attention' ? ' is-active' : ''}`}
                    data-eterna-panel="mem-pending-filter"
                    data-filter="attention"
                    aria-pressed={effectiveFilter === 'attention'}
                    onClick={() => { onFilterChange('attention') }}
                  >{t('memory.pendingFilterAttention')} <span className="ep-filter-count">{attention.length}</span></button>
                  <button
                    type="button"
                    className={`ep-filter${effectiveFilter === 'routine' ? ' is-active' : ''}`}
                    data-eterna-panel="mem-pending-filter"
                    data-filter="routine"
                    aria-pressed={effectiveFilter === 'routine'}
                    onClick={() => { onFilterChange('routine') }}
                  >{t('memory.pendingFilterRoutine')} <span className="ep-filter-count">{routine.length}</span></button>
                </div>
                <div className="ep-pending-tools">
                  <label className="ep-select-all">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      checked={selectState === 'all'}
                      disabled={candidates.length === 0 || bulkBusy}
                      onChange={toggleAll}
                      data-eterna-panel="mem-select-all"
                      aria-label={t('memory.pendingSelectAllCount').replace('{count}', String(candidates.length))}
                    />
                    <span>{t('memory.pendingSelectAllCount').replace('{count}', String(candidates.length))}</span>
                  </label>
                  {routine.length > 0 && (
                    <button
                      type="button"
                      className="ep-btn"
                      data-eterna-panel="mem-approve-routine"
                      disabled={bulkBusy}
                      onClick={approveRoutine}
                    ><Icon name="check" size={14} />{t('memory.pendingApproveRoutine').replace('{count}', String(routine.length))}</button>
                  )}
                </div>
              </div>
              <div className="ep-pending-meta-row">
                <span data-eterna-panel="mem-pending-loaded" className="ep-note ep-note-soft">{loadedNote}</span>
              </div>
              {(selectedCount > 0 || bulkBusy || bulkError !== null) && (
                <div data-eterna-panel="mem-bulk" className="ep-bulkbar" data-selected-count={String(selectedCount)}>
                  <div className="ep-bulkbar-info">
                    {bulkBusy
                      ? <span role="status" aria-live="polite">{t('memory.pendingWorking')}</span>
                      : <span data-eterna-panel="mem-selected-count" className="ep-selected-count">{t('memory.pendingSelectedCount').replace('{count}', String(selectedCount))}</span>}
                    {bulkError !== null && <span data-eterna-panel="mem-bulk-error" className="ep-row-error">{bulkError}</span>}
                  </div>
                  <div className="ep-bulkbar-actions">
                    <button
                      type="button"
                      className="ep-btn ep-btn-primary"
                      data-eterna-panel="mem-bulk-approve"
                      disabled={bulkBusy || selectedCount === 0}
                      onClick={approveSelected}
                    ><Icon name="check" size={14} />{t('memory.pendingApproveSelected').replace('{count}', String(selectedCount))}</button>
                    <ConfirmButton
                      label={t('memory.pendingRejectSelected').replace('{count}', String(selectedCount))}
                      confirmLabel={t('memory.pendingRejectConfirm').replace('{count}', String(selectedCount))}
                      className="ep-btn ep-btn-danger"
                      anchor="mem-bulk-reject"
                      disabled={bulkBusy || selectedCount === 0}
                      onConfirm={rejectSelected}
                    />
                    <button
                      type="button"
                      className="ep-btn ep-btn-quiet"
                      data-eterna-panel="mem-clear-selection"
                      disabled={bulkBusy || selectedCount === 0}
                      onClick={() => { setSelected(new Set()) }}
                    >{t('memory.pendingClearSelection')}</button>
                  </div>
                </div>
              )}
              {candidates.length === 0
                ? (
                  <span data-eterna-panel="placeholder" className="ep-placeholder">
                    {effectiveFilter === 'attention'
                      ? t('memory.pendingEmptyAttention')
                      : effectiveFilter === 'routine' ? t('memory.pendingEmptyRoutine') : t('memory.pendingEmptyAll')}
                  </span>
                )
                : (
                  <div data-eterna-panel="pending-list" className="ep-pending-list">
                    {visible.map((item, index) => {
                      const group = groupOf(item)
                      const previous = index > 0 ? groupOf(visible[index - 1] as MemoryPendingView) : undefined
                      const showGroupHead = hasBothGroups && group !== previous
                      return (
                        <div key={item.id} className="ep-pending-group-wrap">
                          {showGroupHead && (
                            <div data-eterna-panel="mem-pending-group" data-group={group} className="ep-group-head">
                              <span className="ep-group-title">{group === 'attention' ? t('memory.pendingGroupAttention') : t('memory.pendingGroupRoutine')}</span>
                              <span className="ep-group-desc">{group === 'attention' ? t('memory.pendingGroupAttentionDesc') : t('memory.pendingGroupRoutineDesc')}</span>
                            </div>
                          )}
                          <MemoryPendingRow
                            item={item}
                            selected={selected.has(item.id)}
                            onToggle={(checked) => { setSelected(prev => toggleSelected(prev, item.id, checked)) }}
                            review={review}
                            t={t}
                          />
                        </div>
                      )
                    })}
                    {candidates.length > visible.length && (
                      <div className="ep-load-more">
                        <button
                          type="button"
                          className="ep-btn"
                          data-eterna-panel="mem-pending-more"
                          onClick={() => { setVisibleCount(count => count + 12) }}
                        >{t('memory.pendingShowMore').replace('{count}', String(Math.min(12, candidates.length - visible.length)))}</button>
                      </div>
                    )}
                  </div>
                )}
            </>
          )}
      </div>
    </section>
  )
}

/**
 * 画像卡(M-M3 T12-②):分节 2 列栅格展示画像摘要 + 逐节「纠正此项」——
 * 写入纠正预填桥(memory 域 chip 消费,显式通道闭环);纠正必须落到事实源
 * (只改视图会在下次再生时回弹),故面板**不直接改画像**。
 */
function PortraitSection({ snapshot, trackCorrection, t }: {
  readonly snapshot: EternaPanelSnapshot
  readonly trackCorrection?: TrackCorrectionFn
  readonly t: (key: string) => string
}): ReactElement {
  const portrait = snapshot.memory.portrait
  const [corrected, setCorrected] = useState<string | null>(null)
  const correct = (section: string): void => {
    setCorrectionPrefill({ section, text: correctionPrefillText(section) })
    trackCorrection?.(section)
    setCorrected(section)
  }
  return (
    <div data-eterna-panel="portrait" className="ep-subcard" aria-label={t('memory.portraitTitle')}>
      <SubCardHead icon="bookmark" title={t('memory.portraitTitle')}
        tail={portrait.version !== null ? <span data-eterna-panel="portrait-version" className="ep-badge">v{portrait.version}</span> : undefined} />
      <p data-eterna-panel="mem-pending-hint" className="ep-note">{portrait.available ? t('memory.portraitHint') : t('memory.portraitEmpty')}</p>
      {portrait.available && (
        <div data-eterna-panel="portrait-grid" className="ep-portrait-grid">
          {portrait.sections.map(section => (
            <div key={section.title} data-eterna-panel="portrait-section" data-eterna-panel-portrait-section={section.title} className="ep-portrait-section">
              <div data-eterna-panel="portrait-section-head" className="ep-portrait-section-head">
                <span data-eterna-panel="portrait-section-title" className="ep-portrait-title">{section.title}</span>
                <button
                  type="button"
                  className="ep-btn ep-btn-quiet"
                  data-eterna-panel="portrait-correct"
                  data-eterna-panel-correct={section.title}
                  onClick={() => { correct(section.title) }}
                >{t('memory.portraitCorrect')}</button>
              </div>
              {section.lines.length === 0 && (
                <span data-eterna-panel="portrait-line" className="ep-portrait-line ep-portrait-empty" data-eterna-panel-portrait-empty="true">{t('memory.portraitSectionEmpty')}</span>
              )}
              {section.lines.map((line, index) => (
                <span key={index} data-eterna-panel="portrait-line" className="ep-portrait-line">{line}</span>
              ))}
            </div>
          ))}
        </div>
      )}
      {corrected !== null && (
        <span data-eterna-panel="portrait-corrected" className="ep-portrait-corrected" role="status" aria-live="polite">
          {t('memory.portraitCorrectReady').replace('{section}', corrected)}
        </span>
      )}
    </div>
  )
}

/** 域浏览行(域名/条数/最近使用/待审;候选域标记)。 */
function DomainBrowseRow({ domain, t }: {
  readonly domain: EternaPanelSnapshot['memory']['domains'][number]
  readonly t: (key: string) => string
}): ReactElement {
  const date = domain.lastUsedAt === null ? null : new Date(domain.lastUsedAt)
  const lastUsed = formatClock(date)
  return (
    <div data-eterna-panel="domain-row" data-eterna-panel-domain={domain.domainKey}
      data-eterna-panel-domain-candidate={domain.registered === null ? 'true' : undefined}
      className="ep-domain-row">
      <span data-eterna-panel="domain-label" className="ep-domain-label">
        <span data-eterna-panel="domain-name" className="ep-domain-name">{domain.label}</span>
        {domain.registered === null && <span data-eterna-panel="domain-candidate-flag" className="ep-domain-flag">{t('memory.domainCandidate')}</span>}
      </span>
      <span data-eterna-panel="domain-meta" className="ep-domain-meta">
        <span data-eterna-panel="domain-stat" className="ep-domain-stat">{t('memory.domainMemories').replace('{count}', String(domain.memoryCount))}</span>
        <span data-eterna-panel="domain-stat" className="ep-domain-stat">{t('memory.domainSessions').replace('{count}', String(domain.sessionCount))}</span>
        <span data-eterna-panel="domain-stat" className="ep-domain-stat">{t('memory.domainLastUsed').replace('{value}', lastUsed)}</span>
        {domain.pendingCount > 0 && <span data-eterna-panel="domain-pending" className="ep-domain-pending">{t('memory.domainPending').replace('{count}', String(domain.pendingCount))}</span>}
      </span>
    </div>
  )
}

/** 域浏览区块:按域分组的记忆分布(候选域一并列出);默认显示前 6 个。 */
function DomainBrowseSection({ snapshot, t }: {
  readonly snapshot: EternaPanelSnapshot
  readonly t: (key: string) => string
}): ReactElement {
  const domains = snapshot.memory.domains
  const [showAll, setShowAll] = useState(false)
  const visible = showAll ? domains : domains.slice(0, 6)
  return (
    <div data-eterna-panel="domain-browse" className="ep-subcard" aria-label={t('memory.domainTitle')}>
      <SubCardHead icon="domain" title={t('memory.domainTitle')}
        tail={<span data-eterna-panel="mem-pending-count" className="ep-badge">{domains.length} {t('memory.domainUnit')}</span>} />
      {domains.length === 0 && <p data-eterna-panel="mem-pending-hint" className="ep-note">{t('memory.domainEmpty')}</p>}
      {visible.map(domain => <DomainBrowseRow key={domain.domainKey} domain={domain} t={t} />)}
      {domains.length > 6 && (
        <div className="ep-load-more">
          <button
            type="button"
            className="ep-btn ep-btn-quiet"
            data-eterna-panel="domain-more"
            onClick={() => { setShowAll(v => !v) }}
          >{showAll ? t('memory.domainShowLess') : t('memory.domainShowMore').replace('{count}', String(domains.length))}</button>
        </div>
      )}
    </div>
  )
}

/** 「记忆」独立区块:当前工作区全部有效记忆,按主体分组,折叠展示。 */
const SUBJECT_KINDS: readonly { match: (s: string) => boolean, label: string, desc: string, order: number, tone: 'normal' | 'test' }[] = [
  // 裸 `user` 与 `user:<id>` 两种历史形态都要收(存量库实测存在裸 user)。
  { match: s => s === 'user' || s.startsWith('user:'), label: '你的偏好与习惯', desc: 'Agent 从对话中沉淀的、关于你个人的记忆', order: 1, tone: 'normal' },
  { match: s => s.startsWith('project:'), label: '项目记忆', desc: '当前项目/工作区的事实、决定与结论', order: 2, tone: 'normal' },
  { match: s => s.startsWith('org:'), label: '团队约定', desc: '组织层面的约定与口径', order: 3, tone: 'normal' },
  // domain:<域键> 是记忆系统的默认落库形态(功能域归档),不是未分类残渣。
  { match: s => s.startsWith('domain:'), label: '功能域记忆', desc: '按功能域归档的会话事实与结论', order: 4, tone: 'normal' },
  { match: s => /^e2e:|^test:|^qa:/i.test(s), label: '测试数据', desc: '验收测试写入的记忆(可安全清理)', order: 99, tone: 'test' },
]

function subjectKind(subject: string): { label: string, desc: string, order: number, tone: 'normal' | 'test' } {
  const hit = SUBJECT_KINDS.find(k => k.match(subject))
  if (hit !== undefined) return hit
  const stripped = subject.replace(/^[a-z][a-z0-9_-]*:/i, '')
  return { label: stripped === '' ? subject : stripped, desc: '', order: 50, tone: 'normal' as const }
}

/**
 * T13 指标区:五项验收指标的面板投影——审批采纳率/响应中位/纠正率/域绑定
 * 分布/索引分区占用;「暂无」= 尚无数据(率 null 语义,不是 0,数值弱化为 muted)。
 */
function MemoryMetricsSection({ snapshot, t }: { readonly snapshot: EternaPanelSnapshot, readonly t: (key: string) => string }): ReactElement {
  const metrics = snapshot.memory.metrics
  const percent = (rate: number | null): string => (rate === null ? t('memory.metricsNoData') : `${Math.round(rate * 100)}%`)
  const duration = (ms: number | null): string => {
    if (ms === null) return t('memory.metricsNoData')
    if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
    return `${Math.round(ms / 3_600_000)} 小时`
  }
  const zones = metrics.indexZones
  const decided = metrics.reviews.approved + metrics.reviews.rejected
  return (
    <div data-eterna-panel="mem-metrics" className="ep-metrics" aria-label={t('memory.metricsTitle')}>
      <SubCardHead icon="chart" title={t('memory.metricsTitle')} />
      <p data-eterna-panel="mem-pending-hint" className="ep-note">{t('memory.metricsHint')}</p>
      <div data-eterna-panel="mem-metrics-grid" className="ep-metrics-grid">
        <Metric muted={metrics.reviews.acceptanceRate === null} label={t('memory.metricsAcceptance')} value={`${percent(metrics.reviews.acceptanceRate)} · ${metrics.reviews.approved}/${decided}`} />
        <Metric muted={metrics.reviewLatencyMs.medianMs === null} label={t('memory.metricsLatency')} value={duration(metrics.reviewLatencyMs.medianMs)} />
        <Metric muted={metrics.corrections.correctionRate === null} label={t('memory.metricsCorrections')} value={`${percent(metrics.corrections.correctionRate)} · ${metrics.corrections.count}/${metrics.corrections.portraitEntries}`} />
        <Metric label={t('memory.metricsDomains')} value={`${metrics.domainResolves.bound}/${metrics.domainResolves.total}`} />
        <Metric muted={zones === null} label={t('memory.metricsIndexZonePortrait')} value={zones === null ? t('memory.metricsNoData') : String(zones.portrait)} />
        <Metric muted={zones === null} label={t('memory.metricsIndexZoneDomain')} value={zones === null ? t('memory.metricsNoData') : String(zones.domain)} />
        <Metric muted={zones === null} label={t('memory.metricsIndexZoneFallback')} value={zones === null ? t('memory.metricsNoData') : String(zones.fallback)} />
      </div>
    </div>
  )
}

/** 记忆库页签:指标 + 画像/域 + 全部记忆分组(搜索 + 每组折叠)。 */
function MemoryLibrarySection({ snapshot, trackCorrection, t }: {
  readonly snapshot: EternaPanelSnapshot
  readonly trackCorrection?: TrackCorrectionFn
  readonly t: (key: string) => string
}): ReactElement {
  const memory = snapshot.memory
  const [query, setQuery] = useState('')
  const [limits, setLimits] = useState<Record<string, number>>({})
  const entities = useMemo(() => [...(memory.entities ?? [])], [memory.entities])
  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    if (normalizedQuery === '') return entities
    return entities.filter(entity =>
      entity.key.toLowerCase().includes(normalizedQuery)
      || entity.content.toLowerCase().includes(normalizedQuery)
      || entity.summary.toLowerCase().includes(normalizedQuery)
      || entity.subject.toLowerCase().includes(normalizedQuery),
    )
  }, [entities, normalizedQuery])
  type Entity = EternaPanelSnapshot['memory']['entities'][number]
  type MemGroup = { label: string, desc: string, order: number, tone: 'normal' | 'test', items: Entity[] }
  const groups = new Map<string, MemGroup>()
  for (const e of filtered) {
    const kind = subjectKind(e.subject)
    const g = groups.get(kind.label) ?? { label: kind.label, desc: kind.desc, order: kind.order, tone: kind.tone, items: [] as Entity[] }
    g.items.push(e)
    groups.set(kind.label, g)
  }
  const ordered = [...groups.values()].sort((a, b) => a.order - b.order)
  const defaultLimit = 4
  const shownCount = ordered.reduce((sum, group) => sum + Math.min(group.items.length, limits[group.label] ?? defaultLimit), 0)
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="memory" className="ep-section" aria-label={t('memory')}>
      <SectionHead icon="memory" title={t('tab.memory')} count={t('memory.countLabel').replace('{count}', String(memory.entityCount))} />
      <MemoryMetricsSection snapshot={snapshot} t={t} />
      <div data-eterna-panel="profile-domains" className="ep-split">
        <PortraitSection snapshot={snapshot} {...(trackCorrection !== undefined && { trackCorrection })} t={t} />
        <DomainBrowseSection snapshot={snapshot} t={t} />
      </div>
      <div data-eterna-panel="mem-library" className="ep-subcard">
        <SubCardHead icon="folder" title={t('memory.entitiesTitle')} />
        <p data-eterna-panel="mem-pending-hint" className="ep-note">{t('memory.entitiesHint')}</p>
        <div className="ep-search-row">
          <label className="ep-search-label" htmlFor="ep-memory-search">{t('memory.searchPlaceholder')}</label>
          <input
            id="ep-memory-search"
            type="search"
            className="ep-input"
            data-eterna-panel="mem-search"
            placeholder={t('memory.searchPlaceholder')}
            value={query}
            onChange={(event) => { setQuery(event.target.value) }}
          />
          <span data-eterna-panel="mem-total-summary" className="ep-note ep-note-soft">
            {t('memory.totalSummary').replace('{total}', String(filtered.length)).replace('{shown}', String(Math.min(shownCount, filtered.length)))}
          </span>
        </div>
        {entities.length === 0 && <span data-eterna-panel="placeholder" className="ep-placeholder">{t('state.empty')}</span>}
        {entities.length > 0 && filtered.length === 0 && (
          <span data-eterna-panel="placeholder" className="ep-placeholder">{t('memory.searchEmpty')}</span>
        )}
        {ordered.map(g => {
          const limit = limits[g.label] ?? defaultLimit
          const visibleItems = g.items.slice(0, limit)
          const expanded = limit >= g.items.length
          return (
            <div key={g.label} data-eterna-panel="mem-group" data-eterna-panel-mem-subject={g.label} data-eterna-panel-mem-tone={g.tone} className="ep-mem-group">
              <div data-eterna-panel="mem-subject" className="ep-mem-group-head">
                <span className="ep-mem-group-title">{g.label}</span>
                <span data-eterna-panel="mem-count" className="ep-badge">{t('memory.countLabel').replace('{count}', String(g.items.length))}</span>
              </div>
              {g.desc !== '' && <p data-eterna-panel="mem-group-desc" className="ep-mem-group-desc">{g.desc}</p>}
              <div className="ep-mem-group-body">
                {visibleItems.map(e => <MemoryEntityRow key={e.subject + '/' + e.key} entity={e} />)}
              </div>
              {g.items.length > defaultLimit && (
                <div className="ep-load-more">
                  <button
                    type="button"
                    className="ep-btn ep-btn-quiet"
                    data-eterna-panel="mem-group-more"
                    onClick={() => {
                      setLimits(prev => ({ ...prev, [g.label]: expanded ? defaultLimit : g.items.length }))
                    }}
                  >{expanded
                      ? t('memory.groupCollapse')
                      : t('memory.groupExpandAll').replace('{count}', String(g.items.length))}</button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function GovernanceCard({ snapshot, t }: { readonly snapshot: EternaPanelSnapshot, readonly t: (key: string) => string }): ReactElement {
  const governance = snapshot.governance
  return (
    <section data-eterna-panel="card" data-eterna-panel-card="governance" className="ep-card" aria-label={t('services.governance')}>
      <div data-eterna-panel="card-kicker" className="ep-card-kicker">{t('services.governance')}</div>
      <div data-eterna-panel="tile-row" className="ep-tile-row">
        <Metric label={t('services.rules')} value={<span data-eterna-panel="rule-count">{governance.ruleCount}</span>} />
        <Metric label={t('services.audit')} value={<span data-eterna-panel="audit-count">{governance.auditEntries}</span>} />
      </div>
      <div data-eterna-panel="kv" className="ep-kv">
        <span data-eterna-panel="kv-key" className="ep-kv-key">{t('services.ruleSource')}</span>
        <span data-eterna-panel="kv-value" className="ep-kv-value" data-eterna-panel-detail="rule-source" title={governance.ruleSource}>{governance.ruleSource}</span>
      </div>
    </section>
  )
}

function KnowledgeCard({ snapshot, t }: { readonly snapshot: EternaPanelSnapshot, readonly t: (key: string) => string }): ReactElement {
  const knowledge = snapshot.knowledge
  const weknora = knowledge.weknora
  const weknoraLabel = weknora.status === 'ok'
    ? t('services.weknora.ok')
    : weknora.status === 'error' ? t('services.weknora.error') : t('services.weknora.off')
  return (
    <section data-eterna-panel="card" data-eterna-panel-card="knowledge" className="ep-card" aria-label={t('services.knowledge')}>
      <div data-eterna-panel="card-kicker" className="ep-card-kicker">{t('services.knowledge')}</div>
      <div data-eterna-panel="tile-row" className="ep-tile-row">
        <Metric label={t('services.wikiDocs')} value={<span data-eterna-panel="wiki-doc-count">{knowledge.wikiDocCount}</span>} />
        <Metric label={t('services.proposals')} value={<span data-eterna-panel="proposal-count">{knowledge.proposalCount}</span>} />
      </div>
      <div data-eterna-panel="kv" className="ep-kv">
        <span data-eterna-panel="kv-key" className="ep-kv-key">{t('services.weknora')}</span>
        <span data-eterna-panel="kv-value" className="ep-kv-value" data-eterna-panel-detail="weknora-status">
          <span data-eterna-panel="status-pill" data-eterna-panel-status={weknora.status} className="ep-status-pill" title={weknora.detail}>{weknoraLabel}</span>
        </span>
      </div>
    </section>
  )
}

function riskRank(risk: ToolCard['risk']): number {
  if (risk === 'R3') return 3
  if (risk === 'R2') return 2
  if (risk === 'R1') return 1
  return 0
}

function ToolRow({ tool, lang }: { readonly tool: ToolCard, readonly lang: 'zh' | 'en' }): ReactElement {
  const loc = toolLocale(lang, tool.name)
  const risk = tool.r3 ? 'R3' : tool.risk
  return (
    <li data-eterna-panel="tool" data-eterna-panel-tool={tool.name} data-eterna-panel-risk={risk} className="ep-tool">
      <span data-eterna-panel="tool-head" className="ep-tool-head">
        <span data-eterna-panel="tool-label" className="ep-tool-label">{loc.label}</span>
        <span data-eterna-panel="tool-id" className="ep-tool-id">{tool.name}</span>
      </span>
      <span data-eterna-panel="tool-desc" className="ep-tool-desc">{loc.desc}</span>
      {risk !== 'R0' && <span data-eterna-panel="risk" data-eterna-panel-risk={risk} className="ep-risk">{risk}</span>}
    </li>
  )
}

function ToolsCard({ snapshot, t, lang }: { readonly snapshot: EternaPanelSnapshot, readonly t: (key: string) => string, readonly lang: 'zh' | 'en' }): ReactElement {
  const tools = useMemo(
    () => [...snapshot.tools].sort((a, b) => riskRank((b.r3 ? 'R3' : b.risk)) - riskRank((a.r3 ? 'R3' : a.risk))),
    [snapshot.tools],
  )
  const [showAll, setShowAll] = useState(false)
  const visible = showAll ? tools : tools.slice(0, 6)
  return (
    <section data-eterna-panel="card" data-eterna-panel-card="event-tools" className="ep-card ep-card-wide" aria-label={t('services.tools')}>
      <div data-eterna-panel="card-kicker" className="ep-card-kicker">{t('services.tools')} <span data-eterna-panel="card-count" className="ep-card-count">· {tools.length}</span></div>
      {tools.length === 0
        ? <span data-eterna-panel="placeholder" className="ep-placeholder">{t('state.empty')}</span>
        : (
          <>
            <ul data-eterna-panel="tool-list" className="ep-tool-list">
              {visible.map(tool => <ToolRow key={tool.name} tool={tool} lang={lang} />)}
            </ul>
            {tools.length > 6 && (
              <div className="ep-load-more">
                <button
                  type="button"
                  className="ep-btn ep-btn-quiet"
                  data-eterna-panel="tools-more"
                  onClick={() => { setShowAll(v => !v) }}
                >{showAll ? t('services.toolsShowLess') : t('services.toolsShowAll').replace('{count}', String(tools.length))}</button>
              </div>
            )}
          </>
        )}
    </section>
  )
}

function PromptRow({ id, capability, title, prompt, note, t }: {
  readonly id: string
  readonly capability: string
  readonly title: string
  readonly prompt: string
  readonly note: string | undefined
  readonly t: (key: string) => string
}): ReactElement {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(() => {
    // 剪贴板双路径:clipboard API(需 user activation,真实点击路径)+
    // execCommand 文本域回退(合成点击/受限环境);两条路径都不可达时至少给出反馈态。
    const markCopied = (): void => {
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 2000)
    }
    const fallbackCopy = (): boolean => {
      const area = document.createElement('textarea')
      area.value = prompt
      area.setAttribute('readonly', 'true')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.append(area)
      area.select()
      let ok = false
      try { ok = document.execCommand('copy') } catch { ok = false }
      area.remove()
      return ok
    }
    const clipboard: Clipboard | undefined = navigator.clipboard
    if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
      clipboard.writeText(prompt).then(markCopied, () => { fallbackCopy(); markCopied() })
    } else {
      fallbackCopy()
      markCopied()
    }
  }, [prompt])
  return (
    <div data-eterna-panel="prompt" data-eterna-panel-prompt={id} className="ep-prompt">
      <div data-eterna-panel="prompt-head" className="ep-prompt-head">
        <span data-eterna-panel="prompt-title" className="ep-prompt-title">{title}</span>
        <span data-eterna-panel="prompt-capability" className="ep-prompt-cap">{capability}</span>
        <button type="button" className="ep-btn ep-btn-quiet" data-eterna-panel="prompt-copy" data-eterna-panel-copy={id} onClick={onCopy}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? t('guide.copied') : t('guide.copy')}
        </button>
      </div>
      <p data-eterna-panel="prompt-text" className="ep-prompt-text">{prompt}</p>
      {note !== undefined && <p data-eterna-panel="prompt-note" className="ep-prompt-note">{note}</p>}
    </div>
  )
}

function SessionRow({ session, t }: {
  readonly session: EternaPanelSnapshot['observability']['sessions'][number]
  readonly t: (key: string) => string
}): ReactElement {
  return (
    <div data-eterna-panel="session" data-eterna-panel-session={session.id} className="ep-session">
      <div className="ep-session-head">
        <span data-eterna-panel="session-id" className="ep-session-id" title={session.id}>{session.id}</span>
        <span data-eterna-panel="session-last" className="ep-session-last">{session.lastAt}</span>
      </div>
      <span data-eterna-panel="session-metrics" className="ep-session-metrics">
        <span>{t('observability.turns')} {session.turns}</span>
        <span>{t('observability.input')} {session.inputTokens}</span>
        <span>{t('observability.output')} {session.outputTokens}</span>
        <span>{t('observability.cacheRead')} {session.cacheReadTokens}</span>
        <span data-eterna-panel="cache-hit-rate" className="ep-session-hit">
          {t('observability.cacheHit')} {session.cacheHitRate === null ? '—' : `${(session.cacheHitRate * 100).toFixed(1)}%`}
        </span>
      </span>
    </div>
  )
}

/** 总览页签:关键数字 + 需要你确认 + 能力状态摘要 + 最近记忆。 */
function OverviewTab({ snapshot, t, onGoPending, onGoTab, onApproveRoutine, bulkBusy, bulkError }: {
  readonly snapshot: EternaPanelSnapshot
  readonly t: (key: string) => string
  readonly onGoPending: (filter: PendingFilter) => void
  readonly onGoTab: (tab: TabId) => void
  readonly onApproveRoutine: () => void
  readonly bulkBusy: boolean
  readonly bulkError: string | null
}): ReactElement {
  const memory = snapshot.memory
  const pending = memory.pending ?? []
  const { attention, routine } = splitPending(pending)
  const metrics = memory.metrics
  const acceptance = metrics.reviews.acceptanceRate === null
    ? t('memory.metricsNoData')
    : `${Math.round(metrics.reviews.acceptanceRate * 100)}%`
  const decided = metrics.reviews.approved + metrics.reviews.rejected
  const domainsWithPending = memory.domains.filter(domain => domain.pendingCount > 0).length
  const r3Tools = snapshot.tools.filter(tool => tool.r3 || tool.risk === 'R3').length
  const recent = memory.entities.slice(0, 4)
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="overview" className="ep-section" aria-label={t('panel')}>
      <div data-eterna-panel="stat-grid" className="ep-stats">
        <div data-eterna-panel="stat" data-stat="pending" data-tone={memory.pendingCount > 0 ? 'attention' : 'normal'} className="ep-stat">
          <span data-eterna-panel="stat-label" className="ep-stat-label">{t('overview.statPending')}</span>
          <span data-eterna-panel="stat-value" className="ep-stat-value">{memory.pendingCount}</span>
          <span data-eterna-panel="stat-sub" className="ep-stat-sub">
            {memory.pendingCount > 0
              ? t('overview.statPendingSub').replace('{attention}', String(attention.length)).replace('{routine}', String(routine.length))
              : t('overview.pendingEmpty')}
          </span>
        </div>
        <div data-eterna-panel="stat" data-stat="live" className="ep-stat">
          <span data-eterna-panel="stat-label" className="ep-stat-label">{t('overview.statLive')}</span>
          <span data-eterna-panel="stat-value" className="ep-stat-value">{memory.entityCount}</span>
          <span data-eterna-panel="stat-sub" className="ep-stat-sub">{t('overview.statHistory').replace('{count}', String(memory.totalRows))}</span>
        </div>
        <div data-eterna-panel="stat" data-stat="domains" className="ep-stat">
          <span data-eterna-panel="stat-label" className="ep-stat-label">{t('overview.statDomains')}</span>
          <span data-eterna-panel="stat-value" className="ep-stat-value">{memory.domains.length}</span>
          <span data-eterna-panel="stat-sub" className="ep-stat-sub">{t('overview.statDomainsSub').replace('{count}', String(domainsWithPending))}</span>
        </div>
        <div data-eterna-panel="stat" data-stat="acceptance" className="ep-stat">
          <span data-eterna-panel="stat-label" className="ep-stat-label">{t('overview.statAcceptance')}</span>
          <span data-eterna-panel="stat-value" className="ep-stat-value">{acceptance}</span>
          <span data-eterna-panel="stat-sub" className="ep-stat-sub">{t('overview.statAcceptanceSub').replace('{approved}', String(metrics.reviews.approved)).replace('{decided}', String(decided))}</span>
        </div>
      </div>

      <div data-eterna-panel="attention-card" className="ep-card ep-card-attention">
        <div className="ep-card-head">
          <div>
            <h2 className="ep-card-title">{t('overview.attentionTitle')}</h2>
            <p className="ep-note">{t('overview.attentionHint')}</p>
          </div>
          {attention.length > 0 && (
            <button
              type="button"
              className="ep-btn ep-btn-primary"
              data-eterna-panel="overview-go-pending"
              onClick={() => { onGoPending('attention') }}
            ><Icon name="arrow-right" size={14} />{t('overview.goPending').replace('{count}', String(attention.length))}</button>
          )}
        </div>
        {attention.length > 0
          ? (
            <div data-eterna-panel="attention-list" className="ep-attention-list">
              {attention.slice(0, 3).map(item => (
                <div key={item.id} data-eterna-panel="attention-item" className="ep-attention-item">
                  <span className="ep-key">{item.key}</span>
                  <span className="ep-attention-content">{item.content}</span>
                </div>
              ))}
            </div>
          )
          : <p data-eterna-panel="attention-empty" className="ep-placeholder">{t('overview.attentionEmpty')}</p>}
        {routine.length > 0 && (
          <div data-eterna-panel="routine-nudge" className="ep-nudge">
            <span>{t('overview.routineNudge').replace('{count}', String(routine.length))}</span>
            <div className="ep-nudge-actions">
              <button
                type="button"
                className="ep-btn"
                data-eterna-panel="overview-approve-routine"
                disabled={bulkBusy}
                onClick={onApproveRoutine}
              ><Icon name="check" size={14} />{t('overview.approveRoutine')}</button>
              <button
                type="button"
                className="ep-btn ep-btn-quiet"
                data-eterna-panel="overview-view-routine"
                onClick={() => { onGoPending('routine') }}
              >{t('memory.pendingFilterRoutine')}</button>
            </div>
          </div>
        )}
        {bulkError !== null && <span data-eterna-panel="overview-bulk-error" className="ep-row-error">{bulkError}</span>}
      </div>

      <div className="ep-split">
        <div data-eterna-panel="overview-services" className="ep-card">
          <div className="ep-card-head">
            <h2 className="ep-card-title">{t('overview.serviceSummary')}</h2>
            <button type="button" className="ep-btn ep-btn-quiet" data-eterna-panel="overview-go-services" onClick={() => { onGoTab('services') }}>
              {t('overview.viewServices')}<Icon name="chevron-right" size={14} />
            </button>
          </div>
          <div className="ep-service-list">
            <div className="ep-service-row">
              <span className="ep-service-label">{t('services.governance')}</span>
              <span className="ep-service-value">{t('overview.governanceRules').replace('{rules}', String(snapshot.governance.ruleCount)).replace('{audit}', String(snapshot.governance.auditEntries))}</span>
            </div>
            <div className="ep-service-row">
              <span className="ep-service-label">{t('services.knowledge')}</span>
              <span className="ep-service-value">{t('overview.knowledgeStats').replace('{docs}', String(snapshot.knowledge.wikiDocCount)).replace('{proposals}', String(snapshot.knowledge.proposalCount))}</span>
            </div>
            <div className="ep-service-row">
              <span className="ep-service-label">{t('services.tools')}</span>
              <span className="ep-service-value">{t('overview.toolsStats').replace('{count}', String(snapshot.tools.length)).replace('{r3}', String(r3Tools))}</span>
            </div>
          </div>
        </div>
        <div data-eterna-panel="overview-recent" className="ep-card">
          <div className="ep-card-head">
            <h2 className="ep-card-title">{t('overview.recentTitle')}</h2>
            <button type="button" className="ep-btn ep-btn-quiet" data-eterna-panel="overview-go-memory" onClick={() => { onGoTab('memory') }}>
              {t('overview.viewMemory')}<Icon name="chevron-right" size={14} />
            </button>
          </div>
          {recent.length === 0
            ? <p className="ep-placeholder">{t('overview.recentEmpty')}</p>
            : (
              <div className="ep-recent-list">
                {recent.map(entity => <MemoryEntityRow key={entity.subject + '/' + entity.key} entity={entity} dense />)}
              </div>
            )}
        </div>
      </div>
    </section>
  )
}

function ServicesTab({ snapshot, t, lang }: {
  readonly snapshot: EternaPanelSnapshot
  readonly t: (key: string) => string
  readonly lang: 'zh' | 'en'
}): ReactElement {
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="services" className="ep-section" aria-label={t('services')}>
      <SectionHead icon="gauge" title={t('services')} />
      <div data-eterna-panel="cards" className="ep-cards">
        <GovernanceCard snapshot={snapshot} t={t} />
        <KnowledgeCard snapshot={snapshot} t={t} />
        <ToolsCard snapshot={snapshot} t={t} lang={lang} />
      </div>
    </section>
  )
}

function GuideTab({ t }: { readonly t: (key: string) => string }): ReactElement {
  const [showAll, setShowAll] = useState(false)
  const visible = showAll ? GUIDE_PROMPTS : GUIDE_PROMPTS.slice(0, 4)
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="guide" className="ep-section" aria-label={t('guide')}>
      <SectionHead icon="prompt" title={t('tab.guide')} />
      <p data-eterna-panel="section-note" className="ep-note">{t('guide.hint')}</p>
      <div data-eterna-panel="steps" data-eterna-panel-steps="true" className="ep-steps">
        <div data-eterna-panel="step" className="ep-step"><span data-eterna-panel="step-no" className="ep-step-no">1</span><span data-eterna-panel="step-text" className="ep-step-text">{t('steps.one')}</span></div>
        <div data-eterna-panel="step" className="ep-step"><span data-eterna-panel="step-no" className="ep-step-no">2</span><span data-eterna-panel="step-text" className="ep-step-text">{t('steps.two')}</span></div>
        <div data-eterna-panel="step" className="ep-step"><span data-eterna-panel="step-no" className="ep-step-no">3</span><span data-eterna-panel="step-text" className="ep-step-text">{t('steps.three')}</span></div>
      </div>
      <div data-eterna-panel="cards" data-eterna-panel-prompts="true" className="ep-cards ep-prompts">
        {visible.map(entry => (
          <PromptRow key={entry.id} id={entry.id} capability={entry.capability} title={entry.title} prompt={entry.prompt} note={entry.note} t={t} />
        ))}
      </div>
      {GUIDE_PROMPTS.length > 4 && (
        <div className="ep-load-more">
          <button
            type="button"
            className="ep-btn"
            data-eterna-panel="guide-more"
            onClick={() => { setShowAll(v => !v) }}
          >{showAll ? t('guide.showLess') : t('guide.showAll').replace('{count}', String(GUIDE_PROMPTS.length))}</button>
        </div>
      )}
    </section>
  )
}

function ObservabilityTab({ snapshot, loadCheckpoints, t }: {
  readonly snapshot: EternaPanelSnapshot
  readonly loadCheckpoints?: () => Promise<CheckpointsOutcome>
  readonly t: (key: string) => string
}): ReactElement {
  const observability = snapshot.observability
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="observability" className="ep-section" aria-label={t('observability')}>
      <SectionHead icon="chart" title={t('tab.observability')} />
      {observability.note !== undefined && (
        <p data-eterna-panel="section-note" data-eterna-panel-observability-note="true" className="ep-note">{observability.note}</p>
      )}
      {observability.sessions.length === 0
        ? <span data-eterna-panel="placeholder" className="ep-placeholder">{t('observability.empty')}</span>
        : (
          <div data-eterna-panel="session-list" className="ep-session-list">
            {observability.sessions.map(session => <SessionRow key={session.id} session={session} t={t} />)}
          </div>
        )}
      {loadCheckpoints !== undefined && <CompactionCard loadCheckpoints={loadCheckpoints} t={t} />}
    </section>
  )
}

/** 面板根组件。 */
export function PanelPage({ useSnapshot, refresh, review, reviewBatch, trackCorrection, loadCheckpoints, t, lang }: PanelPageProps): ReactElement {
  const state = useSnapshot(snapshot => snapshot)
  // 语言跟随 DSH 系统(官方把当前语言写在 <html lang>;切换即时生效,字典更新触发重渲染)
  const uiLang: 'zh' | 'en' = lang ?? ((document.documentElement.lang || '').toLowerCase().startsWith('zh') ? 'zh' : 'en')
  const [tab, setTab] = useState<TabId>('overview')
  const [pendingFilter, setPendingFilter] = useState<PendingFilter>('attention')
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkError, setBulkError] = useState<string | null>(null)

  const runBatch = useCallback(async (ids: readonly number[], decision: 'approved' | 'rejected'): Promise<boolean> => {
    if (ids.length === 0 || bulkBusy) return false
    setBulkBusy(true)
    setBulkError(null)
    try {
      if (reviewBatch !== undefined) {
        const outcome = await reviewBatch(ids, decision)
        if (!outcome.ok) {
          setBulkError(outcome.message ?? t('state.error'))
          return false
        }
        return true
      }
      // 老宿主无批量端点:逐条回退(每条 review 内部都会 refresh)。
      for (const id of ids) {
        const outcome = await review(id, decision)
        if (!outcome.ok) {
          setBulkError(outcome.message ?? t('state.error'))
          return false
        }
      }
      return true
    } catch (error) {
      setBulkError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBulkBusy(false)
    }
  }, [bulkBusy, review, reviewBatch, t])

  const ready = state.status === 'ready'
  const snapshot = ready ? state.snapshot : undefined
  const pendingCount = snapshot?.memory.pendingCount ?? 0
  const entityCount = snapshot?.memory.entityCount ?? 0
  const tabs: readonly { readonly id: TabId, readonly label: string, readonly count?: number, readonly alert?: boolean }[] = [
    { id: 'overview', label: t('tab.overview') },
    { id: 'pending', label: t('tab.pending'), count: pendingCount, alert: pendingCount > 0 },
    { id: 'memory', label: t('tab.memory'), count: entityCount },
    { id: 'services', label: t('tab.services') },
    { id: 'guide', label: t('tab.guide') },
    { id: 'observability', label: t('tab.observability') },
  ]
  const goPending = (filter: PendingFilter): void => {
    setPendingFilter(filter)
    setTab('pending')
  }
  const approveRoutineFromOverview = (): void => {
    if (snapshot === undefined) return
    const routine = splitPending(snapshot.memory.pending ?? []).routine
    if (routine.length === 0) return
    void runBatch(routine.map(item => item.id), 'approved')
  }
  return (
    <div data-eterna-panel="root" aria-label={t('panel')}>
      <div data-eterna-panel="shell" className="ep-shell">
        <header data-eterna-panel="topbar" className="ep-topbar">
          <div data-eterna-panel="toolbar" className="ep-toolbar">
            <div className="ep-title-block">
              <h1 data-eterna-panel="heading" className="ep-heading">{t('panel')}</h1>
              <p data-eterna-panel="sub" className="ep-sub">{t('subtitle')}</p>
            </div>
            <button type="button" className="ep-btn" data-eterna-panel="refresh" onClick={refresh}>
              <Icon name="replay" size={14} />{t('refresh')}
            </button>
          </div>
          <nav data-eterna-panel="tabs" className="ep-tabs" role="tablist" aria-label={t('panel')}>
            {tabs.map(entry => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                id={`ep-tab-${entry.id}`}
                aria-selected={tab === entry.id}
                aria-controls={`ep-panel-${entry.id}`}
                data-eterna-panel="tab"
                data-tab={entry.id}
                data-active={tab === entry.id ? 'true' : undefined}
                className={`ep-tab${tab === entry.id ? ' is-active' : ''}`}
                onClick={() => { setTab(entry.id) }}
              >
                <span>{entry.label}</span>
                {entry.count !== undefined && entry.count > 0 && (
                  <span className="ep-tab-count" data-alert={entry.alert === true ? 'true' : undefined}>{entry.count}</span>
                )}
              </button>
            ))}
          </nav>
        </header>
        <main data-eterna-panel="content" className="ep-content">
          {state.status !== 'ready'
            ? (
              <section data-eterna-panel="section" data-eterna-panel-section="memory" className="ep-section" aria-label={t('memory')}>
                <SectionHead icon="memory" title={t('memory')} />
                <span data-eterna-panel="placeholder" className={state.status === 'error' ? 'ep-placeholder ep-placeholder-error' : 'ep-placeholder'} data-eterna-panel-error={state.status === 'error' ? 'true' : undefined}>
                  {state.status === 'error' ? `${t('state.error')}: ${state.message}` : t('state.loading')}
                </span>
              </section>
            )
            : (
              <div id={`ep-panel-${tab}`} role="tabpanel" aria-labelledby={`ep-tab-${tab}`} className="ep-tabpanel">
                {tab === 'overview' && (
                  <OverviewTab
                    snapshot={state.snapshot}
                    t={t}
                    onGoPending={goPending}
                    onGoTab={setTab}
                    onApproveRoutine={approveRoutineFromOverview}
                    bulkBusy={bulkBusy}
                    bulkError={bulkError}
                  />
                )}
                {tab === 'pending' && (
                  <MemoryPendingSection
                    snapshot={state.snapshot}
                    filter={pendingFilter}
                    onFilterChange={setPendingFilter}
                    review={review}
                    onBatch={runBatch}
                    bulkBusy={bulkBusy}
                    bulkError={bulkError}
                    t={t}
                  />
                )}
                {tab === 'memory' && (
                  <MemoryLibrarySection snapshot={state.snapshot} {...(trackCorrection !== undefined && { trackCorrection })} t={t} />
                )}
                {tab === 'services' && (
                  <ServicesTab snapshot={state.snapshot} t={t} lang={uiLang} />
                )}
                {tab === 'guide' && <GuideTab t={t} />}
                {tab === 'observability' && (
                  <ObservabilityTab snapshot={state.snapshot} {...(loadCheckpoints !== undefined && { loadCheckpoints })} t={t} />
                )}
              </div>
            )}
        </main>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// M-C4 上下文压缩 checkpoint 视图(21 号 §3-C4「压缩可回溯」):
// 最近压缩列表(时间/会话/释放量/模型)+ 摘要正文展开。数据走
// eternaCompaction/recentCheckpoints(管理员可见;非 admin 由端点返回
// forbidden,卡片降级为提示行)。
// ---------------------------------------------------------------------------

/** 单条最近压缩(checkpoint 视图行;与 admin RecentCheckpoint 同形)。 */
export interface CompactionCheckpointRow {
  readonly at: number | null
  readonly session: string
  readonly shadowedTokenCount: number
  readonly provider: string
  readonly model: string
  readonly summary: string
}

/** loadCheckpoints 回调结果(端点封套的客户端消费面)。 */
export type CheckpointsOutcome =
  | { ok: true; checkpoints: readonly CompactionCheckpointRow[] }
  | { ok: false; message: string }

interface CompactionCardState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly rows: readonly CompactionCheckpointRow[]
  readonly message: string
}

/** 最近压缩卡片:懒加载一次 + 手动刷新;空列表给"尚未发生"占位。 */
function CompactionCard({ loadCheckpoints, t }: {
  readonly loadCheckpoints: () => Promise<CheckpointsOutcome>
  readonly t: (key: string) => string
}): ReactElement {
  const [state, setState] = useState<CompactionCardState>({ status: 'loading', rows: [], message: '' })
  const [expanded, setExpanded] = useState<number | null>(null)
  const load = useCallback((): void => {
    setState({ status: 'loading', rows: [], message: '' })
    loadCheckpoints().then((outcome) => {
      if (outcome.ok) setState({ status: 'ready', rows: outcome.checkpoints, message: '' })
      else setState({ status: 'error', rows: [], message: outcome.message })
    }).catch((error: unknown) => {
      setState({ status: 'error', rows: [], message: error instanceof Error ? error.message : String(error) })
    })
  }, [loadCheckpoints])
  useEffect(load, [load])
  return (
    <section data-eterna-panel="section" data-eterna-panel-section="compaction" className="ep-section" aria-label={t('compaction.title')}>
      <SectionHead
        icon="trace"
        title={t('compaction.title')}
        actions={(
          <button type="button" className="ep-btn" data-eterna-panel="refresh" data-eterna-panel-refresh="checkpoints" onClick={load}>{t('compaction.refresh')}</button>
        )}
      />
      <p data-eterna-panel="section-note" className="ep-note">{t('compaction.hint')}</p>
      {state.status === 'loading' && <span data-eterna-panel="placeholder" className="ep-placeholder">{t('compaction.loading')}</span>}
      {state.status === 'error' && (
        <span data-eterna-panel="placeholder" className="ep-placeholder ep-placeholder-error" data-eterna-panel-error="true">
          {state.message.includes('管理员') ? t('compaction.forbidden') : t('compaction.error').replace('{message}', state.message)}
        </span>
      )}
      {state.status === 'ready' && state.rows.length === 0 && (
        <span data-eterna-panel="placeholder" className="ep-placeholder">{t('compaction.empty')}</span>
      )}
      {state.status === 'ready' && state.rows.length > 0 && (
        <div data-eterna-panel="cards" data-eterna-panel-checkpoints="true" className="ep-cards">
          {state.rows.map((row, index) => (
            <section key={`${row.session}-${row.at ?? index}`} data-eterna-panel="card" data-eterna-panel-card="checkpoint" className="ep-card">
              <div data-eterna-panel="card-kicker" className="ep-card-kicker">
                {row.at === null ? t('compaction.timeUnknown') : new Date(row.at).toLocaleString('zh-CN', { hour12: false })}
              </div>
              <div data-eterna-panel="kv" className="ep-kv ep-kv-wrap">
                <span>{t('compaction.session').replace('{id}', row.session)}</span>
                <span>{t('compaction.released').replace('{tokens}', row.shadowedTokenCount.toLocaleString('zh-CN'))}</span>
                <span>{row.model === '' ? t('compaction.modelAbsent') : t('compaction.model').replace('{model}', row.model)}</span>
              </div>
              <button
                type="button"
                className="ep-btn ep-btn-quiet"
                data-eterna-panel="checkpoint-toggle"
                aria-expanded={expanded === index}
                onClick={() => { setExpanded(previous => previous === index ? null : index) }}
              >
                {expanded === index ? t('compaction.hideSummary') : t('compaction.viewSummary')}
              </button>
              {expanded === index && (
                <pre data-eterna-panel="checkpoint-summary" className="ep-checkpoint-summary">{row.summary}</pre>
              )}
            </section>
          ))}
        </div>
      )}
    </section>
  )
}
