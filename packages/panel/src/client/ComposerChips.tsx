/**
 * 流程启动条 Dock(对话框输入卡上方):挂 DSH 官方席位 `conversation.input.dock`
 * (composer 卡上方整宽常驻条,list,session 作用域;hero 首屏同样渲染)。
 * 席位变更史见 index.ts 注册处注释(2026-11-17:input.right 紧凑席位放不下
 * 整宽工具条,溢出视口)。
 *
 * 2026-12-21 对齐快捷词文档 §7.1/§7.2:
 * - 单行横向滚动 + 左右箭头 + 溢出渐隐(此前 flex-wrap 换行,条目多时把输入卡
 *   越推越低);
 * - 每个条目带类型图标(常用技能/常用提问/提问组合),title 给类型、技能前缀与
 *   截断预览;
 * - 带技能的条目只在当前会话技能目录里确有这些技能时展示(目录未就绪暂不展示,
 *   纯提问不受影响);
 * - 输入冻结(裁决中/提交中/发送中)时整条禁用——此时 insertText 也被编辑器拒;
 * - 条右端「管理」跳设置分区(本仓规范:设置类功能 = 设置弹窗分区,不另造管理弹窗);
 * - 条上直接拖拽排序(Pointer Events,5px 阈值;松手即落盘)。
 *
 * 点击语义(2026-12-02 用户定版):只把内容填入输入框草稿(整段替换),不自动发送
 * ——启动语里常有需要按实际情况填的空。填草稿走宿主 captureInsertion +
 * insertText 两步:草稿在捕获后被改动、或编辑器处于提交锁时写入返回 false。
 * 不调 inputActions.submit(),也不监视草稿落位。
 */
import {
  useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type PointerEvent as ReactPointerEvent,
} from 'react'
import { Icon } from '@eterna/ui/icons'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  chipFillText, chipKind, isInputFrozen, visibleChips, type ChipConfig, type ChipKind, type InputPhase,
} from '../chips.ts'
import { catalogStateOf } from './chips-model.ts'
import { dragShifts, dragTargetIndex, reorderItems, scrollEdges, scrollStep, type ChipBox } from './chips-dock.ts'
import type {
  ChipsClientState, ExternalSource, InputActionsFace, SkillCatalogClientState,
} from './client-types.ts'

/** 官方 dock 注入的输入状态面(宿主 InputState 结构子集;phase 冻结判定见 chips.ts)。 */
export interface InputStateFace {
  readonly phase: InputPhase
  /** 当前草稿全文(整段替换的范围 = [0, draft.length))。 */
  readonly draft: string
}

/** session 作用域插槽的标准 props 官方注入面(结构子集)。 */
export interface ComposerDockProps {
  readonly inputActions?: InputActionsFace
  /** 官方 owner share(点时间快照;冻结判定用 phase)。 */
  readonly input?: InputStateFace
  readonly t?: (key: string) => string
  /** 触发条配置源(index.ts apply() 注入;缺席=旧宿主,整条隐藏)。 */
  readonly chipsSource?: ExternalSource<ChipsClientState>
  /** 会话技能目录源(按会话;缺席=不校验技能可用性)。 */
  readonly skillCatalogSource?: ExternalSource<SkillCatalogClientState>
  /** 本包文案函数(index.ts 注入;优先于官方 t)。 */
  readonly translate?: (key: string) => string
  /** 条上「管理」点击回调(index.ts 注入;跳设置分区;返回 false=壳未就绪)。 */
  readonly openManager?: () => boolean
  /** 拖拽排序落盘(index.ts 注入;缺席=条上不可拖,只能去设置分区排序)。 */
  readonly reorderChips?: (chips: readonly ChipConfig[]) => Promise<boolean>
}

/** chipsSource 缺席时的稳定回退(不渲染;hooks 参数必须引用稳定)。 */
const NO_SOURCE_STATE: ChipsClientState = { status: 'loading' }
const subscribeNoop = (): (() => void) => () => undefined
const getSnapshotNoop = (): ChipsClientState => NO_SOURCE_STATE
const NO_CATALOG_STATE: SkillCatalogClientState = { status: 'unsupported' }
const subscribeCatalogNoop = (): (() => void) => () => undefined
const getCatalogNoop = (): SkillCatalogClientState => NO_CATALOG_STATE

/** 拖拽阈值(px):移动超过它才算拖拽,避免误触点击。 */
const DRAG_THRESHOLD = 5
/** FLIP 落位时长(ms;与样式 --et-motion-base 对齐)。 */
const SETTLE_MS = 220
/** 标签间距(px;与样式 chips-scroll 的 gap 一致,让位计算用同一值)。 */
const GUTTER = 8
/** 预览截断长度(字符)。 */
const PREVIEW_LIMIT = 120

type Translate = (key: string) => string

/** 条目类型图标(技能=星,提问=气泡,组合=气泡+星;@eterna/ui/icons 统一图标库)。 */
function ChipTypeIcon(props: { readonly kind: ChipKind }): ReactElement {
  const { kind } = props
  const name = kind === 'skill' ? 'star' : kind === 'combo' ? 'combo' : 'comment'
  return <Icon name={name} size={14} />
}

function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** 条目 title:类型 · 技能前缀 · 截断预览(技能条目无预览)。 */
function chipTitle(chip: ChipConfig, kind: ChipKind, t: Translate): string {
  const typeLabel = t(kind === 'skill' ? 'chips.kindSkill' : kind === 'combo' ? 'chips.kindCombo' : 'chips.kindPrompt')
  const skills = kind === 'prompt' ? '' : `${(chip.skills ?? []).map(name => `/${name}`).join(' ')}`
  const preview = kind === 'skill' ? '' : clipChars(chip.kickoff.replace(/\s+/gu, ' ').trim(), PREVIEW_LIMIT)
  return [typeLabel, skills, preview].filter(part => part !== '').join(' · ')
}

/** 点击成功后的提示文案(按三态区分;文档 §6.2)。 */
function insertedNotice(chip: ChipConfig, kind: ChipKind, t: Translate): string {
  const count = (chip.skills ?? []).length
  if (kind === 'skill') {
    return count === 1
      ? t('chips.insertedSkill').replace('{name}', `/${chip.skills?.[0] ?? ''}`)
      : t('chips.insertedSkills').replace('{count}', String(count))
  }
  if (kind === 'combo') return t('chips.insertedCombo').replace('{count}', String(count))
  return t('chips.insertedPrompt')
}

/** dock 条(React 实现,与 PanelPage 同构建)。 */
export function ComposerChips(props: ComposerDockProps): ReactElement | null {
  const { inputActions, input, chipsSource, skillCatalogSource, translate, openManager, reorderChips } = props
  const t: Translate = translate ?? ((): string => '')
  // 触发条配置(每用户;守卫端点拉取,设置分区保存后经源发布刷新)
  const chipsState: ChipsClientState = useSyncExternalStore(
    chipsSource?.subscribe ?? subscribeNoop,
    chipsSource?.getSnapshot ?? getSnapshotNoop,
  )
  const catalogState: SkillCatalogClientState = useSyncExternalStore(
    skillCatalogSource?.subscribe ?? subscribeCatalogNoop,
    skillCatalogSource?.getSnapshot ?? getCatalogNoop,
  )
  const frozen = isInputFrozen(input?.phase)
  const filter = catalogStateOf(catalogState)
  // 目录缺席(旧宿主/取不到会话)= 不校验,带技能条目照常展示;目录未就绪时带技能
  // 条目暂不展示——宁可晚出现,也不让点击后填入当前会话不认的 /技能。
  const names = filter.status === 'ready' ? filter.names : undefined
  const config = chipsState.status === 'ready' ? chipsState.config : undefined
  const entries = config === undefined ? [] : visibleChips(config, names, filter.status === 'ready')
  const hasAnyChip = config !== undefined && config.chips.length > 0

  // 滚动区:左右箭头由 scrollLeft/scrollWidth/clientWidth 推导。
  const scrollRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })
  const measure = useCallback((): void => {
    const node = scrollRef.current
    if (node === null) return
    setEdges(scrollEdges(node.scrollLeft, node.scrollWidth, node.clientWidth))
  }, [])
  useLayoutEffect(() => {
    measure()
    const node = scrollRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((): void => { measure() })
    observer.observe(node)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [measure, entries.length])
  const scrollBy = (direction: 1 | -1): void => {
    const node = scrollRef.current
    if (node === null) return
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    node.scrollBy({ left: direction * scrollStep(node.clientWidth), behavior: reduced ? 'auto' : 'smooth' })
  }

  // FLIP 第二、三步(Invert → Play):新顺序渲染后,各标签从松手时的屏幕位置
  // 过渡到新位置(220ms;reduced-motion 下不动画,直接落位)。
  const orderKey = entries.map(chip => chip.id).join('\u0000')
  useLayoutEffect(() => {
    const first = flipFirst.current
    flipFirst.current = null
    if (first === null) return
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    const nodes = scrollRef.current?.querySelectorAll<HTMLElement>('[data-eterna-panel="chip"]') ?? []
    Array.from(nodes).forEach((node) => {
      const before = first.get(node.dataset.eternaPanelChip ?? '')
      if (before === undefined || reduced) return
      const delta = before - node.getBoundingClientRect().left
      if (delta === 0) return
      node.style.transition = 'none'
      node.style.transform = `translate3d(${delta}px, 0, 0)`
      void node.getBoundingClientRect()
      node.style.transition = `transform ${SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
      node.style.transform = ''
    })
  }, [orderKey])

  // toast:{seq,text} | null;同一文案再次提示靠换 key 重新挂载宿主 Toast。
  const [notice, setNotice] = useState<{ seq: number; text: string } | null>(null)
  const noticeSeq = useRef(0)
  const notify = (text: string): void => {
    noticeSeq.current += 1
    setNotice({ seq: noticeSeq.current, text })
  }

  // 拖拽:ref 持有高频状态(pointermove 不触发重渲染),React 态只记是否在拖。
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    from: number
    to: number
    boxes: ChipBox[]
    active: boolean
    startXOffset: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  /** FLIP 第一步(First):松手时各标签的屏幕 left;下一次布局变化后消费并清空。 */
  const flipFirst = useRef<Map<string, number> | null>(null)
  const suppressClickUntil = useRef(0)
  const [savingOrder, setSavingOrder] = useState(false)

  const applyShifts = (shifts: readonly number[]): void => {
    const nodes = scrollRef.current?.querySelectorAll<HTMLElement>('[data-eterna-panel="chip"]') ?? []
    Array.from(nodes).forEach((node, index) => {
      const shift = shifts[index] ?? 0
      node.style.transform = shift === 0 ? '' : `translate3d(${shift}px, 0, 0)`
    })
  }
  const clearShifts = (): void => { applyShifts(entries.map(() => 0)) }

  const onPointerDown = (index: number) => (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0 || frozen || reorderChips === undefined || entries.length < 2) return
    const target = event.currentTarget
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      from: index,
      to: index,
      boxes: [],
      active: false,
      startXOffset: event.clientX - target.getBoundingClientRect().left,
    }
    try { target.setPointerCapture(event.pointerId) } catch { /* 捕获失败:仍可拖,只是出界不跟手 */ }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const state = dragRef.current
    if (state === null || state.pointerId !== event.pointerId) return
    if (!state.active) {
      if (Math.abs(event.clientX - state.startX) < DRAG_THRESHOLD && Math.abs(event.clientY - state.startY) < DRAG_THRESHOLD) return
      // 刚进入拖拽:测量全部可见标签(此刻尚未让位,位置即原始顺序)。
      const nodes = scrollRef.current?.querySelectorAll<HTMLElement>('[data-eterna-panel="chip"]') ?? []
      state.boxes = Array.from(nodes).map(node => ({ left: node.offsetLeft, width: node.offsetWidth }))
      state.active = true
      state.to = state.from
      setDragging(true)
      event.preventDefault()
    }
    const node = event.currentTarget
    // 被拖标签跟手:横向按指针位移,上抬 2px + 放大 1.04 表明"被拿起"。
    node.style.transform = `translate3d(${event.clientX - state.startX}px, -2px, 0) scale(1.04)`
    // 判定用被拖标签的左缘(而非指针位置)扫过哪些标签的中心,与让位几何一致。
    const contentX = pointerContentX(event.clientX, state.startX, state.startXOffset, scrollRef.current)
    state.to = dragTargetIndex(state.boxes, contentX)
    const shifts = dragShifts(state.boxes, state.from, state.to, GUTTER)
    // 被拖标签自己跟手,让位只作用于其余标签。
    applyShifts(shifts.map((shift, index) => (index === state.from ? 0 : shift)))
  }
  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const state = dragRef.current
    if (state === null || state.pointerId !== event.pointerId) return
    dragRef.current = null
    const wasActive = state.active
    const to = state.to
    setDragging(false)
    clearShifts()
    if (!wasActive) return
    suppressClickUntil.current = Date.now() + 300
    if (to === state.from) return
    // FLIP 第一步(First):记下各标签此刻(让位态)的屏幕位置(按 id 记,重排后
    // 下标会变);新顺序渲染后再从这些位置动画到新位置(Invert → Play)。
    const nodes = scrollRef.current?.querySelectorAll<HTMLElement>('[data-eterna-panel="chip"]') ?? []
    flipFirst.current = new Map(Array.from(nodes).map(node => [node.dataset.eternaPanelChip ?? '', node.getBoundingClientRect().left]))
    const next = reorderItems(entries, state.from, to)
    void persistOrder(next)
  }
  const onPointerCancel = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (dragRef.current === null || dragRef.current.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    clearShifts()
  }
  const persistOrder = async (next: readonly ChipConfig[]): Promise<void> => {
    setSavingOrder(true)
    try {
      const ok = reorderChips !== undefined && await reorderChips(next)
      if (!ok) notify(t('chips.reorderFailed'))
    } finally {
      setSavingOrder(false)
    }
  }

  const start = (chip: ChipConfig): void => {
    if (inputActions === undefined) return
    if (frozen) { notify(t('chips.frozen')); return }
    const text = chipFillText(chip)
    if (text.trim() === '') return
    // 整段替换:捕获当前草稿版本,以 [0, 草稿长度) 为替换范围(不按光标位置追加);
    // 草稿在捕获后被改、或编辑器提交锁中 → insertText 返回 false。
    const span = inputActions.captureInsertion()
    const draftLength = input?.draft.length ?? span.end
    const ok = inputActions.insertText(text, { start: 0, end: draftLength, draftRev: span.draftRev })
    if (ok) notify(insertedNotice(chip, chipKind(chip), t))
    else notify(t('chips.insertFailed'))
  }

  const onChipClick = (chip: ChipConfig): void => {
    if (Date.now() < suppressClickUntil.current) return
    start(chip)
  }

  // 空态分流(2026-12-21 实机验收修正:此前"无可见条目即整条不渲染"把添加入口
  // 一并藏掉,新用户发现不了这个功能):
  // - 配置未载入 / 总开关关 / 配置源缺席:不渲染(用户明确关掉的不该占位);
  // - 配置里一条都没有,或全部停用:渲染仅含「添加快捷入口」的细条;
  // - 有启用条目但全因技能目录未就绪暂不可见:不渲染(避免目录到达前后闪一下)。
  const nothingConfigured = config !== undefined && config.chips.every(chip => !chip.enabled)
  if (config === undefined || !config.visible || (entries.length === 0 && !nothingConfigured)) return null
  const bare = entries.length === 0

  return (
    <div data-eterna-panel="chips" role="toolbar" aria-label={t('chips.barAria')} data-bare={bare || undefined} data-frozen={frozen || undefined} data-dragging={dragging || undefined}>
      {notice !== null && (
        <Toast key={notice.seq} text={notice.text} holdMs={2600} tone="success" onDone={(): void => { setNotice(null) }} />
      )}
      {edges.left && (
        <button type="button" data-eterna-panel="chips-arrow" data-direction="left" aria-label={t('chips.scrollLeft')} title={t('chips.scrollLeft')} disabled={frozen} onClick={() => { scrollBy(-1) }}>
          <Icon name="chevron-left" size={16} />
        </button>
      )}
      <div ref={scrollRef} data-eterna-panel="chips-scroll" data-edge-left={edges.left || undefined} data-edge-right={edges.right || undefined} onScroll={(): void => { measure() }}>
        {entries.map((chip, index) => {
          const kind = chipKind(chip)
          return (
            <button
              key={chip.id}
              ref={(node): void => { if (node !== null) node.dataset.index = String(index) }}
              type="button"
              data-eterna-panel="chip"
              data-eterna-panel-chip={chip.id}
              data-kind={kind}
              disabled={inputActions === undefined || frozen || savingOrder}
              aria-disabled={undefined}
              title={chipTitle(chip, kind, t)}
              draggable={false}
              onPointerDown={onPointerDown(index)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              onClick={(): void => { onChipClick(chip) }}
            >
              <ChipTypeIcon kind={kind} />
              <span data-eterna-panel="chip-label">{chip.title}</span>
            </button>
          )
        })}
      </div>
      {edges.right && (
        <button type="button" data-eterna-panel="chips-arrow" data-direction="right" aria-label={t('chips.scrollRight')} title={t('chips.scrollRight')} disabled={frozen} onClick={() => { scrollBy(1) }}>
          <Icon name="chevron-right" size={16} />
        </button>
      )}
      {openManager !== undefined && (
        <button type="button" data-eterna-panel="chips-manage" onClick={(): void => { if (!openManager()) notify(t('chips.settingsUnavailable')) }}>
          <Icon name={hasAnyChip ? 'settings' : 'plus'} size={14} />
          <span>{t(hasAnyChip ? 'chips.manage' : 'chips.addFirst')}</span>
        </button>
      )}
    </div>
  )
}

/** 指针相对滚动内容区的横坐标(offsetLeft 与同一坐标系;加上当前滚动偏移)。 */
function pointerContentX(clientX: number, _startX: number, startXOffset: number, container: HTMLElement | null): number {
  const scrollLeft = container?.scrollLeft ?? 0
  const containerLeft = container?.getBoundingClientRect().left ?? 0
  return clientX - startXOffset - containerLeft + scrollLeft
}
