/**
 * 设置分区「流程启动条」(settings.section 席位,2026-11-20;2026-12-21 对齐快捷词
 * 文档 §7.3/§7.4):对话框触发条的每用户管理面——三态条目(常用提问/常用技能/
 * 提问组合)的增删改排序、逐条启停、批量启停、总开关、内置模板导入、清空,
 * 以及会话技能目录状态(刷新技能列表)。
 *
 * 交互纪律(v4):资料类字段**合并保存**(全部编辑暂存本地态,脏检查 + 单保存
 * 钮,CAS revision 防并发互踩);删除/清空**两击确认**(禁原生 confirm);行内
 * 展开编辑,无弹层无新增叠层(文档的管理弹窗/编辑弹窗在本仓落为设置分区内的
 * 行内形态——设置类功能 = 设置弹窗分区)。数据面经 access 守卫
 * (/api/eternaPanel/chips|chipsSave)按 cookie 身份落到本人用户根,保存成功调
 * refreshChips() 同步 composer 触发条。
 *
 * DOM 全部带 data-eterna-panel='chipcfg*' 结构化锚点(E2E 严断言定位);
 * 样式见 styles.ts CHIPS_SETTINGS_CSS(--et-* 令牌,无字面色值)。
 */
import {
  useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ChangeEvent as ReactChangeEvent, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactElement,
} from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  CHIP_LIMITS, DEFAULT_CHIPS_CONFIG, parseChipsConfig, type ChipsConfig, type ChipsSaveOutcome,
} from '../chips.ts'
import { BUILTIN_CHIP_TEMPLATES } from '../prompts.ts'
import {
  chipsDirty, deriveDraftType, draftsFromConfig, draftsToConfig, filterSkillOptions, firstDraftIssue,
  genChipId, newDraft, type ChipDraft,
} from './chips-model.ts'
import type {
  ConnectionFace, ExternalSource, SkillCatalogClientState, SkillCatalogEntry,
} from './client-types.ts'
import { CHIPS_ENDPOINT, CHIPS_SAVE_ENDPOINT } from './index.ts'

/** skillCatalogSource 缺席时的稳定回退(不校验;hooks 参数必须引用稳定)。 */
const NO_CATALOG_STATE: SkillCatalogClientState = { status: 'unsupported' }
const subscribeCatalogNoop = (): (() => void) => () => undefined
const getCatalogNoop = (): SkillCatalogClientState => NO_CATALOG_STATE

/** 设置分区 props(inject 面注入;宿主另传 close,本分区不消费)。 */
export interface ChipsSettingsSectionProps {
  readonly t: (key: string) => string
  readonly connection: ConnectionFace
  /** 保存成功后同步 composer 触发条(apply() 注入)。 */
  readonly refreshChips?: () => void
  /** 保存成功后通知同浏览器其它标签重拉(apply() 注入;缺席=只同步本页)。 */
  readonly broadcastChipsChange?: () => void
  /** 会话技能目录源(取最近加载过目录的会话;缺席=选择器提示尚无目录)。 */
  readonly skillCatalogSource?: ExternalSource<SkillCatalogClientState>
  /** 「刷新技能列表」(apply() 注入)。 */
  readonly refreshSkillCatalog?: () => void
}

/** 开关(button role=switch;access plugins-manager 同式,触达 ≥36px)。 */
function ToggleSwitch(props: {
  readonly checked: boolean
  readonly label: string
  readonly disabled?: boolean
  readonly onChange: (next: boolean) => void
}): ReactElement {
  const { checked, label, disabled, onChange } = props
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-eterna-panel="chipcfg-switch"
      data-checked={checked || undefined}
      disabled={disabled === true}
      onClick={() => { onChange(!checked) }}
    >
      <span data-eterna-panel="chipcfg-thumb" />
    </button>
  )
}

/**
 * 两击确认按钮(armed 4s 自动解除,失焦解除;删除/清空用;access
 * confirm-button 语义的本包自含版——客户端半边不跨包 import)。
 */
function TwoClickButton(props: {
  readonly label: string
  readonly confirmLabel: string
  readonly disabled?: boolean
  readonly onConfirm: () => void
  readonly onCancel?: () => void
}): ReactElement {
  const { label, confirmLabel, disabled, onConfirm, onCancel } = props
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => { setArmed(false) }, 4000)
    return () => { clearTimeout(timer) }
  }, [armed])
  return (
    <button
      type="button"
      data-eterna-panel="chipcfg-danger"
      data-armed={armed || undefined}
      disabled={disabled === true}
      onBlur={() => { setArmed(false) }}
      onClick={() => {
        if (armed) { setArmed(false); onConfirm() } else { setArmed(true) }
      }}
      onKeyDown={(event: ReactKeyboardEvent<HTMLButtonElement>): void => {
        if (armed && event.key === 'Escape') { setArmed(false); onCancel?.() }
      }}
    >
      {armed ? confirmLabel : label}
    </button>
  )
}

/** 复选框(原生 input;全选用 indeterminate 半选态)。 */
function Checkbox(props: {
  readonly checked: boolean
  readonly indeterminate?: boolean
  readonly label: string
  readonly onChange: (next: boolean) => void
}): ReactElement {
  const { checked, indeterminate, label, onChange } = props
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = indeterminate === true
  }, [indeterminate])
  return (
    <input
      ref={ref}
      type="checkbox"
      data-eterna-panel="chipcfg-check"
      aria-label={label}
      checked={checked}
      onChange={(event) => { onChange(event.target.checked) }}
    />
  )
}

/** 条目类型标签文案键(常用技能/常用提问/提问组合)。 */
function kindLabelKey(kind: 'skill' | 'prompt' | 'combo'): string {
  return kind === 'skill' ? 'chips.kindSkill' : kind === 'combo' ? 'chips.kindCombo' : 'chips.kindPrompt'
}

function kindOfDraft(draft: ChipDraft): 'skill' | 'prompt' | 'combo' {
  if (draft.type === 'skill') return 'skill'
  return draft.skills.length > 0 ? 'combo' : 'prompt'
}

/** 类型图标(与停靠位同一套:技能=星,提问=气泡,组合=气泡+星)。 */
function KindIcon(props: { readonly kind: 'skill' | 'prompt' | 'combo' }): ReactElement {
  const { kind } = props
  return <Icon name={kind === 'skill' ? 'star' : kind === 'combo' ? 'combo' : 'comment'} size={16} />
}

/**
 * 技能搜索选择器(文档 SkillSearchPicker 的行内版):输入框 + 结果面板内嵌在
 * 编辑表单流中(无叠层);按名称/描述搜索,↑/↓ 选择、Enter 确认、Esc 关闭并回焦。
 */
function SkillSearchPicker(props: {
  readonly t: (key: string) => string
  readonly skills: readonly SkillCatalogEntry[]
  readonly selected: readonly string[]
  readonly disabled: boolean
  readonly disabledHint: string
  readonly onPick: (name: string) => void
}): ReactElement {
  const { t, skills, selected, disabled, disabledHint, onPick } = props
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const results = useMemo(() => filterSkillOptions(skills, query), [skills, query])
  const available = results.filter(entry => !selected.includes(entry.name))
  const allAttached = available.length === 0 && selected.length > 0

  useEffect(() => { setActive(0) }, [query, open])

  const commit = (entry: SkillCatalogEntry | undefined): void => {
    if (entry === undefined) return
    onPick(entry.name)
    setQuery('')
    setOpen(false)
    inputRef.current?.focus()
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActive(prev => (available.length === 0 ? 0 : (prev + delta + available.length) % available.length))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      commit(available[active])
      return
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      setOpen(false)
      inputRef.current?.focus()
    }
  }

  return (
    <div data-eterna-panel="chipcfg-picker" data-open={open || undefined}>
      <div data-eterna-panel="chipcfg-picker-row">
        <Icon name="search" size={14} />
        <input
          ref={inputRef}
          type="text"
          data-eterna-panel="chipcfg-input"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-label={t('chips.skillSearch')}
          placeholder={disabled ? disabledHint : t('chips.skillSearchPlaceholder')}
          value={query}
          disabled={disabled}
          onFocus={() => { setOpen(true) }}
          onBlur={() => { setOpen(false) }}
          onChange={(event) => { setQuery(event.target.value); setOpen(true) }}
          onKeyDown={onKeyDown}
        />
      </div>
      {open && !disabled && (
        <ul data-eterna-panel="chipcfg-picker-list" role="listbox" aria-label={t('chips.skillSearch')}>
          {available.length === 0
            ? <li data-eterna-panel="chipcfg-picker-empty">{t(allAttached ? 'chips.skillsAllAttached' : 'chips.skillsNoMatch')}</li>
            : available.map((entry, index) => (
              <li key={entry.name} role="option" aria-selected={index === active} data-eterna-panel="chipcfg-picker-option" data-active={index === active || undefined}>
                <button
                  type="button"
                  data-eterna-panel="chipcfg-picker-btn"
                  tabIndex={-1}
                  // mousedown 先于 blur:先提交再关面板,否则选项按钮在点击前就随面板卸载。
                  onMouseDown={(event) => { event.preventDefault(); commit(entry) }}
                >
                  <span data-eterna-panel="chipcfg-skill-name">/{entry.name}</span>
                  {entry.description !== '' && <span data-eterna-panel="chipcfg-skill-desc">{entry.description}</span>}
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  )
}

/** 设置分区「流程启动条」(每用户各自一套;初始为空)。 */
export function ChipsSettingsSection(props: ChipsSettingsSectionProps): ReactElement {
  const { t, connection, refreshChips, broadcastChipsChange, skillCatalogSource, refreshSkillCatalog } = props
  const [saved, setSaved] = useState<ChipsConfig | null>(null)
  const [visible, setVisible] = useState(true)
  const [drafts, setDrafts] = useState<readonly ChipDraft[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean | null; text: string }>({ ok: null, text: '' })
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  /** 行卡拖拽:被拖行 id 与目标行 id/落点(插入指示线)。 */
  const [rowDrag, setRowDrag] = useState<{ id: string; over: string; where: 'before' | 'after' } | null>(null)
  const dragRowId = useRef<string | null>(null)
  /** 行节点引用表(手柄 mousedown 时打开所在行的 draggable;dragend 关闭)。 */
  const gripRows = useRef(new Map<string, HTMLLIElement>())
  const catalogState: SkillCatalogClientState = useSyncExternalStore(
    skillCatalogSource?.subscribe ?? subscribeCatalogNoop,
    skillCatalogSource?.getSnapshot ?? getCatalogNoop,
  )
  const catalogReadyNow = catalogState.status === 'ready'
  const catalogSkills = catalogState.status === 'ready' ? catalogState.skills : []
  const skillNames = useMemo(() => new Set(catalogSkills.map(entry => entry.name)), [catalogSkills])

  // 载入本人配置(守卫端点;坏值防御性回落默认——与服务端 fail-closed 双保险)。
  useEffect(() => {
    let alive = true
    connection.rpc.call('/api', CHIPS_ENDPOINT, { args: {} }).then(result => {
      if (!alive) return
      if (result.ok && typeof result.value === 'object' && result.value !== null) {
        const config = parseChipsConfig(result.value) ?? DEFAULT_CHIPS_CONFIG
        setSaved(config)
        setVisible(config.visible)
        setDrafts(draftsFromConfig(config))
      } else {
        setLoadError(result.error?.message ?? t('chips.loadError'))
      }
    }).catch((error: unknown) => {
      if (alive) setLoadError(error instanceof Error ? error.message : t('chips.loadError'))
    })
    return () => { alive = false }
  }, [connection, t])

  const dirty = chipsDirty(saved, visible, drafts)
  const issue = firstDraftIssue(drafts)
  const enabledCount = drafts.filter(draft => draft.enabled).length

  // 条目被删除后,选择集合与删除确认态里残留的 id 自动清理(文档 §7.3 末条)。
  useEffect(() => {
    const ids = new Set(drafts.map(draft => draft.id))
    setSelected(prev => {
      const kept = [...prev].filter(id => ids.has(id))
      return kept.length === prev.size ? prev : new Set(kept)
    })
    if (confirmDelete !== null && !ids.has(confirmDelete)) setConfirmDelete(null)
  }, [drafts, confirmDelete])

  const updateDraft = (id: string, patch: Partial<ChipDraft>): void => {
    setDrafts(prev => prev.map(draft => (draft.id === id ? { ...draft, ...patch } : draft)))
  }
  const moveDraft = (id: string, delta: -1 | 1): void => {
    setDrafts(prev => {
      const index = prev.findIndex(draft => draft.id === id)
      const target = index + delta
      if (index < 0 || target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const row = next[index]
      if (row === undefined) return prev
      next.splice(index, 1)
      next.splice(target, 0, row)
      return next
    })
  }
  /** 把某行移到另一行之前/之后(列表拖拽落点)。 */
  const placeDraft = (id: string, overId: string, where: 'before' | 'after'): void => {
    setDrafts(prev => {
      if (id === overId) return prev
      const without = prev.filter(draft => draft.id !== id)
      const moved = prev.find(draft => draft.id === id)
      if (moved === undefined) return prev
      const overIndex = without.findIndex(draft => draft.id === overId)
      if (overIndex < 0) return prev
      without.splice(overIndex + (where === 'after' ? 1 : 0), 0, moved)
      return without
    })
  }
  const addDraft = (): void => {
    setFeedback({ ok: null, text: '' })
    setConfirmDelete(null)
    setDrafts(prev => [...prev.map(draft => ({ ...draft, editing: false })), newDraft()])
  }
  const importTemplates = (): void => {
    setFeedback({ ok: null, text: '' })
    setDrafts(prev => [...prev, ...BUILTIN_CHIP_TEMPLATES.map(template => ({
      id: genChipId(),
      type: 'prompt' as const,
      title: template.title,
      kickoff: template.kickoff,
      skills: [],
      note: template.note ?? '',
      enabled: true,
      editing: false,
      lockedType: true,
    }))])
  }
  const setEnabledFor = (ids: ReadonlySet<string>, enabled: boolean): void => {
    setDrafts(prev => prev.map(draft => (ids.has(draft.id) ? { ...draft, enabled } : draft)))
  }
  const allSelected = drafts.length > 0 && selected.size === drafts.length
  const someSelected = selected.size > 0 && !allSelected

  const save = async (): Promise<void> => {
    if (!dirty || saving || issue !== null) return
    setSaving(true)
    setFeedback({ ok: null, text: '' })
    try {
      const config = draftsToConfig(visible, drafts, saved?.revision ?? 0)
      const result = await connection.rpc.call('/api', CHIPS_SAVE_ENDPOINT, { args: { input: config } })
      const value = result.ok && typeof result.value === 'object' && result.value !== null
        ? result.value as ChipsSaveOutcome
        : undefined
      if (result.ok && value?.ok === true && typeof value.config === 'object' && value.config !== null) {
        const next = parseChipsConfig(value.config) ?? DEFAULT_CHIPS_CONFIG
        setSaved(next)
        setVisible(next.visible)
        setDrafts(draftsFromConfig(next))
        setSelected(new Set())
        setFeedback({ ok: true, text: t('chips.saved') })
        refreshChips?.()
        broadcastChipsChange?.()
      } else if (result.ok && value?.ok === false && value.code === 'conflict' && typeof value.config === 'object' && value.config !== null) {
        // 并发互踩:载入最新 revision(保存钮随即恢复可用,再按即以本人草稿覆盖
        // 最新版——last-writer-wins,文案如实告知)。
        const next = parseChipsConfig(value.config) ?? DEFAULT_CHIPS_CONFIG
        setSaved(next)
        setFeedback({ ok: false, text: t('chips.conflict') })
      } else {
        const message = value?.ok === false ? value.message : result.error?.message ?? 'unknown'
        setFeedback({ ok: false, text: `${t('chips.error')}:${message}` })
      }
    } catch (error) {
      setFeedback({ ok: false, text: `${t('chips.error')}:${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setSaving(false)
    }
  }

  // 行卡 HTML5 拖拽排序:只允许从手柄起拖(draggable 由手柄 mousedown 打开);
  // 落点按指针相对目标行中点判 before/after;结束后 placeDraft。
  const onRowDragStart = (id: string) => (event: ReactDragEvent<HTMLLIElement>): void => {
    dragRowId.current = id
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', id)
  }
  const onRowDragOver = (overId: string) => (event: ReactDragEvent<HTMLLIElement>): void => {
    const dragged = dragRowId.current
    if (dragged === null) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const where = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    setRowDrag(prev => (prev !== null && prev.id === dragged && prev.over === overId && prev.where === where ? prev : { id: dragged, over: overId, where }))
  }
  const onRowDrop = (overId: string): void => {
    const dragged = dragRowId.current
    dragRowId.current = null
    setRowDrag(null)
    if (dragged === null) return
    const where = rowDrag?.over === overId ? rowDrag.where : 'before'
    placeDraft(dragged, overId, where)
  }
  const endRowDrag = (): void => {
    dragRowId.current = null
    setRowDrag(null)
    // 关掉所有行的 draggable(只允许从手柄起拖)。
    for (const row of gripRows.current.values()) {
      row.draggable = false
      delete row.dataset.dragging
    }
  }

  const catalogStatusText = catalogState.status === 'ready'
    ? t('chips.skillsReady').replace('{count}', String(catalogSkills.length))
    : catalogState.status === 'loading'
      ? t('chips.skillsLoading')
      : catalogState.status === 'error' ? t('chips.skillsError').replace('{message}', catalogState.message) : t('chips.skillsUnsupported')

  return (
    <div data-eterna-panel="chipcfg" aria-label={t('chips.section')}>
      <div data-eterna-panel="chipcfg-head">
        <div data-eterna-panel="chipcfg-title-row"><Icon name="settings" size={16} /><h3>{t('chips.section')}</h3></div>
        <p data-eterna-panel="chipcfg-hint">{t('chips.hint')}</p>
        <ul data-eterna-panel="chipcfg-tips">
          <li>{t('chips.tipClick')}</li>
          <li>{t('chips.tipDrag')}</li>
          <li>{t('chips.tipSwitch')}</li>
        </ul>
      </div>
      {loadError !== null
        ? <p data-eterna-panel="chipcfg-loaderr">{loadError}</p>
        : (
          <>
            <div data-eterna-panel="chipcfg-bar">
              <span data-eterna-panel="chipcfg-visible">
                <ToggleSwitch checked={visible} label={t('chips.visible')} onChange={setVisible} />
                <span data-eterna-panel="chipcfg-vislabel">{t('chips.visible')}</span>
              </span>
              <span data-eterna-panel="chipcfg-summary">{t('chips.summary').replace('{on}', String(enabledCount)).replace('{all}', String(drafts.length))}</span>
              <span data-eterna-panel="chipcfg-gap" />
              <button type="button" data-eterna-panel="chipcfg-btn" onClick={addDraft}>{t('chips.add')}</button>
              <button type="button" data-eterna-panel="chipcfg-btn" onClick={importTemplates}>{t('chips.importTemplates')}</button>
              <TwoClickButton
                label={t('chips.clearAll')}
                confirmLabel={t('chips.clearConfirm')}
                disabled={drafts.length === 0}
                onConfirm={() => { setDrafts([]); setFeedback({ ok: null, text: '' }) }}
              />
            </div>
            <div data-eterna-panel="chipcfg-catalog" data-status={catalogState.status}>
              <span data-eterna-panel="chipcfg-catalog-dot" />
              <span data-eterna-panel="chipcfg-catalog-text">{catalogStatusText}</span>
              {refreshSkillCatalog !== undefined && (
                <button type="button" data-eterna-panel="chipcfg-op" onClick={refreshSkillCatalog}>{t('chips.refreshSkills')}</button>
              )}
            </div>
            {drafts.length === 0
              ? (
                <div data-eterna-panel="chipcfg-empty">
                  <Icon name="comment" size={24} />
                  <p data-eterna-panel="chipcfg-empty-title">{t('chips.emptyTitle')}</p>
                  <p data-eterna-panel="chipcfg-empty-text">{t('chips.empty')}</p>
                  <button type="button" data-eterna-panel="chipcfg-btn" onClick={addDraft}><Icon name="plus" size={14} />{t('chips.add')}</button>
                </div>
              )
              : (
                <>
                  <div data-eterna-panel="chipcfg-listhead">
                    <Checkbox
                      checked={allSelected}
                      indeterminate={someSelected}
                      label={t('chips.selectAll')}
                      onChange={(next) => { setSelected(next ? new Set(drafts.map(draft => draft.id)) : new Set()) }}
                    />
                    {selected.size > 0 && (
                      <span data-eterna-panel="chipcfg-bulk">
                        <span data-eterna-panel="chipcfg-bulk-count">{t('chips.selectedCount').replace('{count}', String(selected.size))}</span>
                        <button
                          type="button"
                          data-eterna-panel="chipcfg-op"
                          disabled={drafts.every(draft => !selected.has(draft.id) || draft.enabled)}
                          onClick={() => { setEnabledFor(selected, true); setSelected(new Set()) }}
                        >
                          {t('chips.enableSelected')}
                        </button>
                        <button
                          type="button"
                          data-eterna-panel="chipcfg-op"
                          disabled={drafts.every(draft => !selected.has(draft.id) || !draft.enabled)}
                          onClick={() => { setEnabledFor(selected, false); setSelected(new Set()) }}
                        >
                          {t('chips.disableSelected')}
                        </button>
                        <button type="button" data-eterna-panel="chipcfg-op" onClick={() => { setSelected(new Set()) }}>{t('chips.clearSelection')}</button>
                      </span>
                    )}
                  </div>
                  <ol data-eterna-panel="chipcfg-list" onDragLeave={(event: ReactDragEvent<HTMLOListElement>): void => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) endRowDrag() }}>
                    {drafts.map((draft) => {
                      const kind = kindOfDraft(draft)
                      const unavailable = (kind === 'skill' || kind === 'combo') && catalogReadyNow && !(draft.skills.length > 0 && draft.skills.every(name => skillNames.has(name)))
                      return draft.editing
                        ? (
                          <li key={draft.id} data-eterna-panel="chipcfg-row" data-editing="true">
                            <ChipEditor
                              draft={draft}
                              skills={catalogSkills}
                              catalogStatus={catalogState.status}
                              t={t}
                              onChange={(patch) => { updateDraft(draft.id, patch) }}
                              onDone={() => { updateDraft(draft.id, { editing: false }) }}
                            />
                          </li>
                        )
                        : (
                          <li
                            key={draft.id}
                            ref={(node): void => {
                              if (node === null) gripRows.current.delete(draft.id)
                              else gripRows.current.set(draft.id, node)
                            }}
                            data-eterna-panel="chipcfg-row"
                            data-enabled={draft.enabled ? undefined : 'false'}
                            data-drop={rowDrag !== null && rowDrag.over === draft.id ? rowDrag.where : undefined}
                            data-selected={selected.has(draft.id) || undefined}
                            draggable={false}
                            onDragStart={onRowDragStart(draft.id)}
                            onDragEnd={endRowDrag}
                            onDragOver={onRowDragOver(draft.id)}
                            onDrop={(): void => { onRowDrop(draft.id) }}
                          >
                            <span
                              data-eterna-panel="chipcfg-grip"
                              role="button"
                              tabIndex={0}
                              aria-label={t('chips.gripLabel')}
                              title={t('chips.gripLabel')}
                              onMouseDown={(): void => {
                                // 只允许从手柄起拖:mousedown 打开所在行的 draggable,dragend 关闭。
                                const row = gripRows.current.get(draft.id)
                                if (row !== undefined) { row.draggable = true; row.dataset.dragging = 'true' }
                              }}
                              onKeyDown={(event: ReactKeyboardEvent<HTMLSpanElement>): void => {
                                if (event.key === 'ArrowUp') { event.preventDefault(); moveDraft(draft.id, -1) }
                                if (event.key === 'ArrowDown') { event.preventDefault(); moveDraft(draft.id, 1) }
                              }}
                            >
                              <Icon name="grip" size={16} />
                            </span>
                            <Checkbox
                              checked={selected.has(draft.id)}
                              label={t('chips.selectRow')}
                              onChange={(next) => {
                                setSelected(prev => {
                                  const nextSet = new Set(prev)
                                  if (next) nextSet.add(draft.id)
                                  else nextSet.delete(draft.id)
                                  return nextSet
                                })
                              }}
                            />
                            <KindIcon kind={kind} />
                            <div data-eterna-panel="chipcfg-main">
                              <div data-eterna-panel="chipcfg-nameline">
                                <span data-eterna-panel="chipcfg-name">{draft.title.trim() === '' ? t('chips.untitled') : draft.title}</span>
                                <span data-eterna-panel="chipcfg-kind" data-kind={kind}>{t(kindLabelKey(kind))}</span>
                                {!draft.enabled && <span data-eterna-panel="chipcfg-badge" data-tone="muted">{t('chips.badgeDisabled')}</span>}
                                {(kind === 'skill' || kind === 'combo') && !catalogReadyNow && <span data-eterna-panel="chipcfg-badge" data-tone="pending">{t('chips.badgePending')}</span>}
                                {unavailable && <span data-eterna-panel="chipcfg-badge" data-tone="warn">{t('chips.badgeUnavailable')}</span>}
                              </div>
                              {kind !== 'prompt' && (
                                <div data-eterna-panel="chipcfg-skillpills">
                                  {draft.skills.map(name => (
                                    <span key={name} data-eterna-panel="chipcfg-skillpill" data-missing={catalogReadyNow && !skillNames.has(name) || undefined}>/{name}</span>
                                  ))}
                                </div>
                              )}
                              {kind !== 'skill' && <span data-eterna-panel="chipcfg-kickoff">{draft.kickoff}</span>}
                              {draft.note.trim() !== '' && <span data-eterna-panel="chipcfg-notetext">{draft.note}</span>}
                            </div>
                            <div data-eterna-panel="chipcfg-ops">
                              <ToggleSwitch
                                checked={draft.enabled}
                                label={t('chips.enabled')}
                                onChange={(next) => { updateDraft(draft.id, { enabled: next }) }}
                              />
                              <button type="button" data-eterna-panel="chipcfg-op" aria-label={t('chips.edit')} title={t('chips.edit')} onClick={() => { updateDraft(draft.id, { editing: true }); setFeedback({ ok: null, text: '' }); setConfirmDelete(null) }}><Icon name="edit" size={14} /></button>
                              {confirmDelete === draft.id
                                ? (
                                  <span data-eterna-panel="chipcfg-confirm" role="group" aria-label={t('chips.deleteConfirm')}>
                                    <span>{t('chips.deleteConfirm')}</span>
                                    <button type="button" data-eterna-panel="chipcfg-danger" onClick={() => { setDrafts(prev => prev.filter(row => row.id !== draft.id)); setConfirmDelete(null) }}>{t('chips.delete')}</button>
                                    <button type="button" data-eterna-panel="chipcfg-op" onClick={() => { setConfirmDelete(null) }}>{t('chips.cancel')}</button>
                                  </span>
                                )
                                : (
                                  <button type="button" data-eterna-panel="chipcfg-op" aria-label={t('chips.delete')} title={t('chips.delete')} onClick={() => { setConfirmDelete(draft.id) }}><Icon name="trash" size={14} /></button>
                                )}
                            </div>
                          </li>
                        )
                    })}
                  </ol>
                </>
              )}
            <div data-eterna-panel="chipcfg-actions">
              <button type="button" data-eterna-panel="chipcfg-save" disabled={!dirty || saving || issue !== null} onClick={() => { void save() }}>
                {saving ? t('chips.saving') : t('chips.save')}
              </button>
              {issue !== null && <span data-eterna-panel="chipcfg-issue" role="alert">{issue}</span>}
              <span
                data-eterna-panel="chipcfg-note"
                role="status"
                aria-live="polite"
                data-ok={feedback.ok === null ? undefined : String(feedback.ok)}
              >{feedback.text}</span>
            </div>
          </>
        )}
    </div>
  )
}

/**
 * 行内编辑器(文档 QuickPromptEditorDialog 的行内版):统一入口,新建时类型由填写
 * 内容自动成形——只选技能 → 常用技能;填了启动语 → 常用提问;启动语 + 技能 →
 * 提问组合。编辑已保存条目时类型锁定(顶部展示类型图标与名称),但可在提问上
 * 继续附加/移除技能(常用提问 ⇄ 提问组合之间允许互转;技能条目不显示启动语框)。
 */
function ChipEditor(props: {
  readonly draft: ChipDraft
  readonly skills: readonly SkillCatalogEntry[]
  readonly catalogStatus: SkillCatalogClientState['status']
  readonly t: (key: string) => string
  readonly onChange: (patch: Partial<ChipDraft>) => void
  readonly onDone: () => void
}): ReactElement {
  const { draft, skills, catalogStatus, t, onChange, onDone } = props
  // 新建态:技能条目一旦写了启动语就转成提问(可继续带技能 = 组合);提问清空
  // 启动语但还有技能则转成技能。已保存条目:技能条目保持技能,提问保持提问。
  const kickoff = (event: ReactChangeEvent<HTMLTextAreaElement>): void => {
    const next = event.target.value
    if (draft.lockedType) { onChange({ kickoff: next }); return }
    onChange({ kickoff: next, type: deriveDraftType(next, draft.skills) })
  }
  const pickSkill = (name: string): void => {
    if (draft.skills.length >= CHIP_LIMITS.skills || draft.skills.includes(name)) return
    const nextSkills = [...draft.skills, name]
    // 新建态只选了技能(没写启动语)→ 常用技能;已保存的提问条目加技能即成组合。
    onChange(!draft.lockedType && draft.kickoff.trim() === ''
      ? { skills: nextSkills, type: 'skill' }
      : { skills: nextSkills })
  }
  const removeSkill = (name: string): void => {
    const nextSkills = draft.skills.filter(skill => skill !== name)
    // 新建态技能被清空且没有启动语 → 回到提问(让用户去写启动语)。
    onChange(!draft.lockedType && nextSkills.length === 0
      ? { skills: nextSkills, type: 'prompt' }
      : { skills: nextSkills })
  }
  const kind = kindOfDraft(draft)
  const showKickoff = draft.type === 'prompt' || !draft.lockedType
  const pickerDisabled = draft.skills.length >= CHIP_LIMITS.skills || catalogStatus !== 'ready'
  const pickerHint = draft.skills.length >= CHIP_LIMITS.skills
    ? t('chips.skillsLimit').replace('{max}', String(CHIP_LIMITS.skills))
    : catalogStatus === 'loading'
      ? t('chips.skillsLoading')
      : catalogStatus === 'error' ? t('chips.skillsUnavailable') : t('chips.skillsUnsupported')
  const single = draft.skills.length === 1 ? skills.find(entry => entry.name === draft.skills[0]) : undefined
  const issues = editorIssues(draft, t)

  return (
    <div data-eterna-panel="chipcfg-edit" data-kind={kind}>
      <div data-eterna-panel="chipcfg-edit-head">
        <KindIcon kind={kind} />
        <span data-eterna-panel="chipcfg-kind" data-kind={kind}>{t(kindLabelKey(kind))}</span>
        {draft.lockedType && <span data-eterna-panel="chipcfg-edit-locked">{t('chips.typeLocked')}</span>}
      </div>
      {showKickoff && (
        <label data-eterna-panel="chipcfg-field">
          <span data-eterna-panel="chipcfg-flabel">
            {t('chips.fieldKickoff')}
            <span data-eterna-panel="chipcfg-fieldhint" title={t('chips.fieldKickoffHint')}><Icon name="info" size={13} /></span>
          </span>
          <textarea
            data-eterna-panel="chipcfg-textarea"
            rows={4}
            value={draft.kickoff}
            maxLength={CHIP_LIMITS.kickoff}
            placeholder={t('chips.kickoffPlaceholder')}
            onChange={kickoff}
          />
        </label>
      )}
      <div data-eterna-panel="chipcfg-field">
        <span data-eterna-panel="chipcfg-flabel">
          {t('chips.fieldSkills')}
          <span data-eterna-panel="chipcfg-fieldhint" title={t('chips.fieldSkillsHint')}><Icon name="info" size={13} /></span>
        </span>
        {draft.skills.length > 0 && (
          <div data-eterna-panel="chipcfg-skillpills">
            {draft.skills.map(name => (
              <span key={name} data-eterna-panel="chipcfg-skillpill" data-missing={catalogStatus === 'ready' && !skills.some(entry => entry.name === name) || undefined}>
                <span data-eterna-panel="chipcfg-skill-name">/{name}</span>
                {catalogStatus === 'ready' && !skills.some(entry => entry.name === name) && <span data-eterna-panel="chipcfg-skill-missing">{t('chips.skillUnavailable')}</span>}
                <button type="button" data-eterna-panel="chipcfg-pill-remove" aria-label={t('chips.removeSkill').replace('{name}', name)} onClick={() => { removeSkill(name) }}><Icon name="close" size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {single !== undefined && <p data-eterna-panel="chipcfg-skill-desc-single">{single.description}</p>}
        <SkillSearchPicker
          t={t}
          skills={skills}
          selected={draft.skills}
          disabled={pickerDisabled}
          disabledHint={pickerHint}
          onPick={pickSkill}
        />
      </div>
      {draft.skills.length > 0 && draft.kickoff.trim() !== '' && (
        <div data-eterna-panel="chipcfg-preview">
          <span data-eterna-panel="chipcfg-flabel">{t('chips.comboPreview')}</span>
          <pre data-eterna-panel="chipcfg-preview-text">{chipFillPreview(draft.skills, draft.kickoff)}</pre>
        </div>
      )}
      <label data-eterna-panel="chipcfg-field">
        <span data-eterna-panel="chipcfg-flabel">
          {t('chips.fieldTitle')}
          <span data-eterna-panel="chipcfg-fieldhint" title={t('chips.fieldTitleHint')}><Icon name="info" size={13} /></span>
        </span>
        <input
          data-eterna-panel="chipcfg-input"
          type="text"
          value={draft.title}
          maxLength={CHIP_LIMITS.title}
          placeholder={t('chips.titlePlaceholder')}
          onChange={(event) => { onChange({ title: event.target.value }) }}
        />
      </label>
      <label data-eterna-panel="chipcfg-field">
        <span data-eterna-panel="chipcfg-flabel">{t('chips.fieldNote')}</span>
        <input
          data-eterna-panel="chipcfg-input"
          type="text"
          value={draft.note}
          maxLength={CHIP_LIMITS.note}
          onChange={(event) => { onChange({ note: event.target.value }) }}
        />
      </label>
      {issues !== null && <p data-eterna-panel="chipcfg-issue" role="alert">{issues}</p>}
      <div data-eterna-panel="chipcfg-editdone">
        <button type="button" data-eterna-panel="chipcfg-btn" onClick={onDone}>{t('chips.done')}</button>
      </div>
    </div>
  )
}

/** 编辑器内的问题提示(保存前的第一道提示;不阻止"完成",由列表的保存钮统一把关)。 */
function editorIssues(draft: ChipDraft, t: (key: string) => string): string | null {
  if (draft.type === 'skill' && draft.skills.length === 0) return t('chips.editorPickSkill')
  if (draft.type === 'prompt' && draft.kickoff.trim() === '') return t('chips.editorNeedKickoff')
  return null
}

/** 组合预览文本(与点击条目时填入输入框的内容同形)。 */
function chipFillPreview(skills: readonly string[], kickoff: string): string {
  return `${skills.map(name => `/${name}`).join(' ')}\n${kickoff}`
}
