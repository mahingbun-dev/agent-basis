/**
 * 模型选择单主面板+供应商子面板(2026-11-12 二轮:对齐 ZCode ComposerModelMenu 设计):
 * - 主面板:当前供应商行(点击右飞供应商子面板)+「模型」区块(当前组列表 max-h-60
 *   滚动,当前项 ✓)+「思考强度」区块(档位名+渐变滑杆,非当前组禁用)+「管理模型」
 * - 供应商子面板:RadioGroup 列表(✓=当前,N 模型计数)——顶对齐主面板、
 *   右侧飞出(溢出翻左),高度自适应视口(修复一轮版 B 继承 bottom 定位的破碎)
 * - 锚定:主面板 above 触发按钮优先;子面板定位=主面板渲染后实测 rect(方案对齐
 *   ZCode ComposerProviderMenu 的 offset 补偿:side=menu.right-row.right+4)
 * - 数据面:同窗 RPC(信封与上游 typert 同构);提交=selectModel;
 *   回显=ctx.sessions 投影单键本地写(rename 先例)
 * - 思考偏置可见面(2026-11-18 V2):「自动」chip 区域展示**本会话有效偏置**
 *   (thinkingFeedback 读支 {bias,effectiveBias};只显示实际参与判档的
 *   effectiveBias,正=调深/负=调浅),右侧「重置」两击确认 →
 *   direction='reset' 只清偏置(不清 thinking_auto、不改模型档位)
 * - 能力标签(2026-11-13):模型行 badge(上游 ModelCatalogModel 既有字段;
 *   服务端 access 网关在 /api/session/modelCatalog 上按 llm-pi-ai 配置富化
 *   「视觉」,见 src/model-catalog.ts)渲染为名后 chip——上游菜单位次;
 *   文案按 navigator.language 解析 LocalizedText(en 兜底,镜像上游 resolveText)
 * - 模糊搜索(2026-11-23,ZCode 模型菜单搜索同构):「模型」标题行右侧常驻搜索框
 *   (放大镜+胶囊输入,上游 chat.toolbar.model.searchPlaceholder 文案)。语义见
 *   model-search.ts——**只按展示名**做大小写不敏感子序列匹配(上游明确修正过
 *   「不得命中分组名/模型值」)。与上游的一处自觉扩展:查询非空时跨**全部供应商**
 *   搜索(菜单已有完整目录),来自非当前供应商的行补供应商名;否则用户在 A 供应商
 *   下搜 B 的模型会得到「未找到」的假空态。输入框内 ↑↓ 移动高亮、Enter 选中、
 *   Esc 先清查询再关面板;空结果给「未找到匹配模型」。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '@eterna/ui/icons'
import { biasLabel, biasVisible } from './bias-view.ts'
import { TwoClickButton } from './confirm-button.tsx'
import { fuzzyMatch, normalizeQuery, stepIndex } from './model-search.ts'
import { findModelTrigger } from './model-trigger.ts'
import { IMAGE_GEN_PRESET_ID, VIDEO_GEN_PRESET_ID, filterModelCatalogForPreset } from '../model-catalog.ts'

/** typert RPC 同构信封(POST /api/session/<method>)。 */
async function rpc<T>(method: string, args: Record<string, unknown>): Promise<T> {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: crypto.randomUUID(),
    method,
    payload: { args },
  })
  const r = await fetch(`/api/session/${method}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body,
  })
  const d = await r.json() as { result?: { ok?: boolean; value?: T; error?: { message?: string } } }
  if (d?.result?.ok !== true) throw new Error(d?.result?.error?.message ?? `RPC ${method} 失败`)
  return d.result.value as T
}

interface ReasoningEffort { readonly id: string; readonly name: string; readonly description?: string }
/** 上游 LlmModelBadge 同构;text=字面或按小写 locale id 键的翻译(必含 en)。 */
type CatalogBadgeTone = 'neutral' | 'info' | 'success' | 'warning'
interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: { readonly efforts: readonly ReasoningEffort[]; readonly defaultEffort?: string }
  readonly badge?: { readonly text: string | { readonly en: string; readonly [locale: string]: string }; readonly tone?: CatalogBadgeTone }
}
interface CatalogProvider { readonly id: string; readonly name?: string; readonly models?: readonly CatalogModel[] }
interface CatalogValue { readonly groups?: readonly CatalogProvider[] }
interface Selected { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }

const S = {
  panel: {
    position: 'fixed', zIndex: 100, width: 264,
    background: 'var(--et-surface)',
    color: 'var(--et-fg)',
    border: '1px solid var(--et-border)',
    borderRadius: 'var(--et-radius-lg)', boxShadow: 'var(--et-shadow-raised)',
    padding: '6px 0', fontFamily: 'var(--et-font-body, system-ui, sans-serif)',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  row: {
    width: '100%', display: 'flex', alignItems: 'center', gap: 8,
    /* v4 §6:锚定弹层行 = 40 高(36 在触屏偏小) */
    padding: '0 var(--et-space-3)', border: 'none', background: 'transparent',
    color: 'inherit', cursor: 'pointer', fontSize: 'var(--et-text-body)', textAlign: 'left',
    boxSizing: 'border-box', minHeight: 40,
  } as React.CSSProperties,
  section: {
    padding: 'var(--et-space-2) var(--et-space-3) var(--et-space-1)', fontSize: 'var(--et-text-meta)',
    color: 'var(--et-muted)',
  } as React.CSSProperties,
  // 「模型」标题行 = 左标题 + 右搜索框(2026-11-23);标题与输入同基线居中
  sectionRow: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    gap: 'var(--et-space-2)',
    padding: 'var(--et-space-2) var(--et-space-3) var(--et-space-1)',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  // 标题行内的字形标签:内距已由 sectionRow 提供,这里不再重复
  sectionLabel: {
    fontSize: 'var(--et-text-meta)', color: 'var(--et-muted)', flexShrink: 0,
  } as React.CSSProperties,
  // 搜索框:胶囊 + 1px 描边 + 放大镜前缀(上游同形);聚焦光环走 .ea-model-search
  searchWrap: {
    display: 'inline-flex', alignItems: 'center', gap: 'var(--et-space-1)',
    padding: '0 var(--et-space-2)', minWidth: 0, flex: '0 1 148px',
    border: '1px solid var(--et-border)', borderRadius: 'var(--et-radius-pill)',
    background: 'var(--et-surface-2)', color: 'var(--et-muted)',
    boxSizing: 'border-box', height: 28,
  } as React.CSSProperties,
  searchInput: {
    border: 'none', outline: 'none', background: 'transparent',
    color: 'var(--et-fg)', font: 'inherit', fontSize: 'var(--et-text-micro)',
    width: '100%', minWidth: 0, padding: 0, height: '100%',
  } as React.CSSProperties,
  divider: { height: 1, background: 'var(--et-border-soft)', margin: '5px 0' } as React.CSSProperties,
  logo: {
    width: 18, height: 18, borderRadius: 'var(--et-radius-sm)', flexShrink: 0,
    background: 'var(--et-accent-soft)',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 'var(--et-text-micro)', fontWeight: 'var(--et-weight-display)',
  } as React.CSSProperties,
  check: { color: 'var(--et-success)', marginLeft: 'auto' } as React.CSSProperties,
  // 思考强度自动模式 chip(2026-11-18):小号 pill 开关,全令牌着色
  autoChip: {
    flexShrink: 0, fontSize: 'var(--et-text-meta)', lineHeight: '20px', fontWeight: 'var(--et-weight-emphasis)',
    padding: '1px 10px', borderRadius: 'var(--et-radius-pill)', minHeight: 28,
    border: '1px solid var(--et-border)', background: 'var(--et-surface-2)',
    color: 'var(--et-muted)', cursor: 'pointer',
  } as React.CSSProperties,
  autoChipOn: {
    background: 'var(--et-accent-soft)', borderColor: 'var(--et-accent)', color: 'var(--et-accent)',
  } as React.CSSProperties,
  // 思考偏置行(chip + 重置):布局与间距走内联,可交互态(focus/hover/armed)
  // 走 styles.ts 的 .ea-bias-*(需 :focus-visible 与 prefers-reduced-motion)
  biasRow: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
    padding: '2px var(--et-space-3) var(--et-space-1)', boxSizing: 'border-box',
  } as React.CSSProperties,
  // 重置 + 就地错误文案(aria-live)合成右侧一组:错误出现时不挤动 chip
  biasActions: {
    display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0,
  } as React.CSSProperties,
  // 能力 tag chip(上游 ui-model-selection .badge 同位次:菜单位=名后;
  // 全令牌着色,零字面色值——frontend-style 铁律)
  badge: {
    flexShrink: 0, fontSize: 'var(--et-text-micro)', lineHeight: '16px', fontWeight: 'var(--et-weight-emphasis)',
    padding: '1px 7px', borderRadius: 'var(--et-radius-pill)',
    border: '1px solid transparent', whiteSpace: 'nowrap',
  } as React.CSSProperties,
}

/** badge tone→令牌映射(neutral=ZCode 参考图灰 chip;warning 无专属令牌借 danger 语义)。 */
const BADGE_TONES: Record<CatalogBadgeTone, React.CSSProperties> = {
  neutral: { background: 'var(--et-surface-2)', borderColor: 'var(--et-border)', color: 'var(--et-muted)' },
  info: { background: 'var(--et-accent-soft)', color: 'var(--et-accent)' },
  success: { background: 'color-mix(in oklab, var(--et-success), transparent 88%)', color: 'var(--et-success)' },
  warning: { background: 'color-mix(in oklab, var(--et-danger), transparent 88%)', color: 'var(--et-danger)' },
}

/** LocalizedText 解析(镜像上游 locale resolveText 语义):字面直用;
 *  字典按 navigator.language 全 tag → 基语言 → en 兜底。 */
function resolveBadgeText(text: NonNullable<CatalogModel['badge']>['text']): string {
  if (typeof text === 'string') return text
  const tag = (typeof navigator === 'object' && typeof navigator.language === 'string'
    ? navigator.language : 'en').toLowerCase()
  const base = tag.split('-')[0] ?? 'en'
  return text[tag] ?? text[base] ?? text.en ?? ''
}

export interface ModelMenuOwner {
  /** 会话 id(当前 composer 绑定)。 */
  readonly sessionId: string
  /** 当前会话激活的预设 id(用于按预设过滤多模态模型;缺席时由服务端按 sessionId 解析)。 */
  readonly agentPreset?: string
  /** 触发按钮 rect(锚定)。 */
  readonly anchor: { x: number; y: number; width: number; top: number }
  /** 关闭并聚焦回触发器。 */
  readonly dismiss: () => void
  /** 回显写面(投影 store 单键 apply;缺席=仅切换不回显)。 */
  readonly applySelection?: (sessionId: string, selected: Selected) => void
  /** 「管理模型」:打开设置弹窗「模型」分区(settings.section id='models')。
   *  返回 false=设置壳未就绪——不静默吞,面板留驻并提示。 */
  readonly openModelsSettings?: () => boolean
}

/** max 档气泡种子(ZCode EFFORT_BUBBLES 同构):固定种子避免重渲染错峰跳动。 */
const EFFORT_BUBBLES = [
  { top: 4, size: 2, duration: 2.6, delay: -0.4 },
  { top: 14, size: 3, duration: 3.2, delay: -2.1 },
  { top: 8, size: 4, duration: 2.8, delay: -1.1 },
  { top: 18, size: 2, duration: 3.6, delay: -0.8 },
  { top: 3, size: 3, duration: 3, delay: -2.5 },
  { top: 12, size: 2, duration: 3.4, delay: -1.7 },
  { top: 6, size: 3, duration: 3.1, delay: -0.9 },
  { top: 17, size: 4, duration: 2.9, delay: -2.3 },
  { top: 10, size: 2, duration: 3.5, delay: -0.2 },
  { top: 2, size: 2, duration: 2.7, delay: -1.8 },
  { top: 15, size: 3, duration: 3.3, delay: -1.2 },
  { top: 7, size: 4, duration: 3.6, delay: -3.1 },
]

export function ModelMenu(props: ModelMenuOwner): React.JSX.Element {
  const { anchor, dismiss } = props
  const [groups, setGroups] = useState<readonly CatalogProvider[] | null>(null)
  const [current, setCurrent] = useState<Selected | null>(null)
  const [subOpen, setSubOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 思考强度自动模式(2026-11-18):null=读取中(chip 不渲染,避免闪错态);
  // 服务端列默认 1 ⇒ 新/存量会话默认开启。读取失败保持 null(本菜单不误标状态)。
  const [autoOn, setAutoOn] = useState<boolean | null>(null)
  // 思考偏置(2026-11-18 V2):null=读取中/读取失败(整行不渲染,不误标「无偏置」);
  // 只显示 effectiveBias——判档(thinking-auto)用的就是衰减后的值,原值 bias
  // 仅作可观测字段,菜单不拿它显示(否则显示的是陈旧值)。
  const [bias, setBias] = useState<{ readonly bias: number; readonly effectiveBias: number } | null>(null)
  const [biasError, setBiasError] = useState<string | null>(null)
  // 模型模糊搜索(2026-11-23):query=输入值;hit=键盘高亮(过滤后列表下标,
  // null=无高亮 ⇒ 回车不选任何项,避免「随手输入+回车」误切模型)
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState<number | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const searching = normalizeQuery(query) !== ''
  // 偏置显示口径(声明在一切 effect 之前:主面板 rect 重测依赖 biasShown)。
  // 只认 effectiveBias(与服务端 decayBias 同源),可见阈值与判档死区严格同值
  // (0.01,bias-view.BIAS_VISIBLE_MIN)——四舍五入到 0.1 会把仍在生效的
  // 0.01–0.04 偏置整行藏掉,用户既看不到也清不掉(复核 F2)。
  const biasView = bias === null ? null : biasLabel(bias.effectiveBias)
  const biasShown = bias !== null && biasVisible(bias.effectiveBias)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const mainRef = useRef<HTMLDivElement | null>(null)
  const [mainRect, setMainRect] = useState<{ left: number; top: number; right: number } | null>(null)

  // 自动模式开关初值(独立 effect:目录读取失败不应连坐开关态)
  useEffect(() => {
    let alive = true
    rpc<{ enabled: boolean }>('thinkingAuto', { request: { sessionId: props.sessionId } })
      .then(value => { if (alive) setAutoOn(value?.enabled === true) })
      .catch(() => { /* 读取失败=本菜单不显示开关,不误标 */ })
    return () => { alive = false }
  }, [props.sessionId])

  /** 自动开关切换(防重复点击复用 busy;失败就地 role=alert,不关面板)。 */
  const toggleAuto = (): void => {
    if (busy || autoOn === null) return
    const next = !autoOn
    setBusy(true); setError(null)
    rpc<{ enabled: boolean }>('thinkingAuto', { request: { sessionId: props.sessionId, enabled: next } })
      .then(value => { setAutoOn(value?.enabled ?? next); setBusy(false) })
      .catch((e: unknown) => { setBusy(false); setError(e instanceof Error ? e.message : String(e)) })
  }

  // 思考偏置读支(独立 effect:与自动开关/目录互不连坐)。读 = POST 同一路由
  // 但无 direction ⇒ 服务端走只读支({bias,effectiveBias}),**零审计**(读支不记账);
  // 读取失败=不显示偏置行(旧宿主无读支/网络抖动),不弹错、不改其他控件。
  useEffect(() => {
    let alive = true
    rpc<{ bias: number; effectiveBias: number }>('thinkingFeedback', { request: { sessionId: props.sessionId } })
      .then(value => {
        if (!alive) return
        setBias({
          bias: typeof value?.bias === 'number' ? value.bias : 0,
          effectiveBias: typeof value?.effectiveBias === 'number' ? value.effectiveBias : 0,
        })
      })
      .catch(() => { /* 读失败:本菜单不显示偏置行 */ })
    return () => { alive = false }
  }, [props.sessionId])

  /** 重置本会话偏置(两击确认在按钮内):成功即本地归零 ⇒ 偏置行随即消失。
   *  失败只显示中文固定文案(原始异常不展示——浏览器/网关英文会透传给用户)。 */
  const resetBias = (): void => {
    if (busy) return
    setBusy(true); setBiasError(null)
    rpc<{ bias: number; effectiveBias: number }>('thinkingFeedback', {
      request: { sessionId: props.sessionId, direction: 'reset' },
    }).then(value => {
      setBias({
        bias: typeof value?.bias === 'number' ? value.bias : 0,
        effectiveBias: typeof value?.effectiveBias === 'number' ? value.effectiveBias : 0,
      })
      setBusy(false)
    }).catch((e: unknown) => {
      setBusy(false)
      console.warn('[eterna-access] 重置思考偏置失败:', e)
      setBiasError('重置失败，请稍后重试')
    })
  }

  // 初始 current:触发按钮 aria「…当前 X，推理等级 Y」+catalog 匹配 id/name;
  // 传 sessionId(及已知 agentPreset)给 modelCatalog,并在客户端做同构二次兜底过滤:
  // 文生图预设只显「图片生成」模型、视频生成预设只显「视频生成」模型、普通预设隐藏纯生成模型。
  useEffect(() => {
    let alive = true
    const catalogRequest: Record<string, unknown> = { sessionId: props.sessionId }
    if (props.agentPreset !== undefined && props.agentPreset !== '') catalogRequest.agentPreset = props.agentPreset
    rpc<CatalogValue>('modelCatalog', { request: catalogRequest }).then(value => {
      if (!alive) return
      const filtered = props.agentPreset !== undefined
        ? filterModelCatalogForPreset(value ?? {}, props.agentPreset)
        : (value ?? {})
      const gs = filtered.groups ?? []
      setGroups(gs)
      // 回填当前项:按钮 aria 的「当前 X」只在已选模型时存在;空会话是「请选择模型」
      // 无当前项 ⇒ modelMatch 为空串,下面按过滤后首个模型定位(顶栏 chip 文案同步
      // 由上游负责)。谓词走 model-trigger.ts,与劫持挂载同一口径(2026-12-01)。
      const btn = findModelTrigger()
      const aria = btn?.getAttribute('aria-label') ?? ''
      const modelMatch = /当前 ([^，]+)/.exec(aria)?.[1]?.trim() ?? ''
      const effortMatch = /推理等级 ([^，\s]+)/.exec(aria)?.[1]?.trim() ?? ''
      for (const g of gs) {
        for (const m of g.models ?? []) {
          if (m.id === modelMatch || m.name === modelMatch) {
            const effort = m.reasoning?.efforts.find(e => e.id === effortMatch || e.name === effortMatch)?.id
            setCurrent({ provider: g.id, model: m.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
            return
          }
        }
      }
      // 刚切入文生图/视频生成预设且按钮 aria 仍为旧对话模型时,默认定位到过滤后首个可用供应商/模型
      const firstGroup = gs[0]
      const firstModel = firstGroup?.models?.[0]
      if (firstGroup !== undefined && firstModel !== undefined) {
        setCurrent({ provider: firstGroup.id, model: firstModel.id })
      }
    }).catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [props.sessionId, props.agentPreset])

  // 全局点击/ESC 关闭(子面板点行不关——面板内导航)
  // isConnected 守卫(2026-11-12 防御):宿主若被外部 remove 而未 unmount,监听器
  // 会带着脱离文档的 rootRef 存活——对任何真实目标 contains 恒 false,把下一次
  // 打开的面板在 mousedown 阶段误关(「一点就消失」泄漏链的组件侧断路器)。
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current === null || !rootRef.current.isConnected) return
      if (e.target instanceof Node && rootRef.current.contains(e.target)) return
      dismiss()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (rootRef.current === null || !rootRef.current.isConnected) return
      e.preventDefault(); dismiss()
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [dismiss])

  const curProvider = useMemo(() => groups?.find(g => g.id === current?.provider) ?? null, [groups, current])
  const curModels = curProvider?.models ?? []
  // —— 搜索可见行(2026-11-23):空查询=当前供应商(原行为);有查询=跨全部供应商 ——
  // 跨供应商是相对上游的自觉扩展:菜单本就持有完整目录,只搜当前组会让
  // 「在 A 供应商下搜 B 的模型」恒得空态(假阴),用户无从判断是拼错了还是
  // 模型不在本组。来自非当前供应商的行补供应商名,避免同名模型无法区分。
  interface SearchRow { readonly provider: string; readonly providerName: string; readonly model: CatalogModel }
  const searchRows = useMemo<readonly SearchRow[]>(() => {
    const q = normalizeQuery(query)
    if (q === '') {
      return curModels.map(m => ({ provider: curProvider?.id ?? '', providerName: curProvider?.name ?? curProvider?.id ?? '', model: m }))
    }
    const rows: SearchRow[] = []
    for (const group of groups ?? []) {
      for (const model of group.models ?? []) {
        if (fuzzyMatch(model.name, q)) rows.push({ provider: group.id, providerName: group.name ?? group.id, model })
      }
    }
    return rows
  }, [groups, curModels, curProvider, query])
  // 高亮下标夹紧:过滤后列表收缩/清空时旧下标失效(=无高亮),回车不误选
  const hitIdx = hit !== null && hit >= 0 && hit < searchRows.length ? hit : null

  // 主面板实测 rect(子面板定位基准;above=bottom 定位时 top 由渲染结果给出)。
  // 偏置行异步出现/消失会改变主面板高度 ⇒ 行显隐也触发重测(F8);
  // 搜索改变可见行数(列表高度)同理(mainRect 供子面板顶部对齐)。
  useLayoutEffect(() => {
    if (mainRef.current === null) return
    const r = mainRef.current.getBoundingClientRect()
    setMainRect({ left: r.left, top: r.top, right: r.right })
  }, [subOpen, biasShown, searching, searchRows.length])
  const curModel = useMemo(() => curModels.find(m => m.id === current?.model) ?? null, [curModels, current])
  const curEfforts = curModel?.reasoning?.efforts ?? []
  // 档位语义:未显式选档=跟随 defaultEffort;两者都缺显示「默认」不误标第一档
  const explicitEffort = current?.reasoningEffort
  const curEffortId = explicitEffort ?? curModel?.reasoning?.defaultEffort
  const curEffortIdx = curEffortId === undefined ? -1 : curEfforts.findIndex(e => e.id === curEffortId)
  const curEffortName = curEffortId === undefined ? '默认'
    : (curEfforts[curEffortIdx >= 0 ? curEffortIdx : 0]?.name ?? curEffortId)

  // 滑杆(ZCode ComposerModelMenu 同构):拖动只更新视觉 draft,手势完成
  // (onPointerUp/onKeyUp)才提交;提交后清 draft 回归投影值。
  const sliderRef = useRef<HTMLInputElement | null>(null)
  const [draftIdx, setDraftIdx] = useState<number | null>(null)
  const visualIdx = draftIdx ?? (curEffortIdx >= 0 ? curEffortIdx : 0)
  const visualProgress = curEfforts.length > 1 ? (visualIdx / (curEfforts.length - 1)) * 100 : 0
  const visualEffortName = (curEfforts[visualIdx]?.name ?? curEffortName)
  const commitSlider = (index: number): void => {
    setDraftIdx(null)
    const effort = curEfforts[index]
    if (effort === undefined || current === null || busy) return
    if (effort.id === curEffortId) return
    // 自动开启时拖滑杆=显式手动选档 ⇒ 先落开关(false)再选档;开关写失败则
    // 不提交选档(状态一致优先,错误就地展示)。
    if (autoOn === true) {
      setBusy(true); setError(null)
      rpc<{ enabled: boolean }>('thinkingAuto', { request: { sessionId: props.sessionId, enabled: false } })
        .then(() => {
          setAutoOn(false); setBusy(false)
          submit({ provider: current.provider, model: current.model, reasoningEffort: effort.id }, { closeAfter: false })
        })
        .catch((e: unknown) => { setBusy(false); setError(e instanceof Error ? e.message : String(e)) })
      return
    }
    submit({ provider: current.provider, model: current.model, reasoningEffort: effort.id }, { closeAfter: false })
  }

  const submit = (selected: Selected, options: { readonly closeAfter: boolean }): void => {
    if (busy) return
    setBusy(true); setError(null)
    rpc<{ selected?: Selected }>('selectModel', { request: { sessionId: props.sessionId, ...selected } })
      .then(value => {
        const confirmed = value?.selected ?? selected
        setCurrent(confirmed)
        props.applySelection?.(props.sessionId, confirmed)
        setBusy(false)
        setSubOpen(false)
        // 关闭语义(2026-11-12 用户裁定):切供应商面板保留(继续选模型/调档);
        // 选模型/调档完成即收。
        if (options.closeAfter) props.dismiss()
      })
      .catch((e: unknown) => {
        setBusy(false)
        setError(e instanceof Error ? e.message : String(e))
      })
  }

  // —— 锚定:主面板 above/below 自适应 ——
  // 先按空间预估,渲染后实测高度越界即翻转(2026-11-12 用户实测:固定阈值 460
  // 在按钮 y≈443 的 composer 下误判 below,面板朝下盖输入框)。
  const [place, setPlace] = useState<'above' | 'below'>(anchor.top > 400 ? 'above' : 'below')
  // 挂载时一次定位(2026-11-12:每渲染跑的翻转会在 catalog 回来重渲染时挪位——
  // 用户点击瞬间面板移走=点到空处 onDown 关闭且无操作,即「点任意位置消失」根因)
  useLayoutEffect(() => {
    if (mainRef.current === null) return
    const r = mainRef.current.getBoundingClientRect()
    if (place === 'below' && r.bottom > window.innerHeight - 8) setPlace('above')
    else if (place === 'above' && r.top < 8) setPlace('below')
    // 空依赖:仅挂载时定一次位(理由见上,不可每渲染重跑)。
  }, [])
  // 偏置行是异步读回才出现的(读支返回非 0 才渲染),会给面板加上一行高度。
  // 上面「仅挂载定位」不能每渲染重跑,否则 catalog/偏置回包时面板挪位;这里只做
  // **双向**越界纠正(below↔above),deps 只含行的显隐与当前位次,不随普通渲染抖动。
  useLayoutEffect(() => {
    if (!biasShown || mainRef.current === null) return
    const r = mainRef.current.getBoundingClientRect()
    if (place === 'below' && r.bottom > window.innerHeight - 8) setPlace('above')
    else if (place === 'above' && r.top < 8) setPlace('below')
  }, [biasShown, place])
  const mainStyle: React.CSSProperties = (() => {
    const left = Math.max(8, Math.min(anchor.x - 40, window.innerWidth - 272))
    return {
      ...S.panel, left,
      ...(place === 'above' ? { bottom: window.innerHeight - anchor.top + 8 } : { top: anchor.top + 44 }),
    }
  })()
  // —— 子面板:顶对齐主面板、右侧飞出(溢出翻左);高度自适应 ——
  const subStyle: React.CSSProperties = (() => {
    if (mainRect === null) return { ...S.panel, visibility: 'hidden', left: mainStyle.left as number + 268, top: mainStyle.top ?? 40 }
    const subLeft = mainRect.right + 6
    const flip = subLeft + 264 > window.innerWidth - 8
    const availAbove = mainRect.top - 8
    const availBelow = window.innerHeight - mainRect.top - 8
    const maxH = Math.max(200, Math.max(availAbove, availBelow) - 4)
    return {
      ...S.panel, width: 240,
      left: flip ? mainRect.left - 240 - 6 : subLeft,
      top: availBelow >= availAbove ? mainRect.top : undefined,
      bottom: availBelow >= availAbove ? undefined : window.innerHeight - mainRect.top + 0,
      maxHeight: maxH, overflowY: 'auto',
    }
  })()

  return <div ref={rootRef} role="presentation" data-eterna-model-menu>
    {/* —— 主面板 —— */}
    <div ref={mainRef} role="menu" aria-label="模型与思考强度" style={mainStyle}>
      {/* 当前供应商行 → 右飞供应商子面板 */}
      <button type="button" role="menuitem" aria-expanded={subOpen}
        style={{ ...S.row, justifyContent: 'space-between', fontWeight: 'var(--et-weight-display)' }}
        onClick={() => { setSubOpen(v => !v) }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span aria-hidden="true" style={S.logo}>{(curProvider?.name ?? '?').slice(0, 1)}</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{curProvider?.name ?? '选择供应商'}</span>
        </span>
        <span aria-hidden="true" style={{ opacity: 0.55, flexShrink: 0 }}>›</span>
      </button>
      <div style={S.divider} />
      {/* 「模型」标题行 + 搜索框(2026-11-23):搜索常驻不折叠,避免多一次展开成本;
          输入框内 ↑↓ 移高亮、Enter 选、Esc 先清空查询(空查询时 Esc 才关面板)。 */}
      <div style={S.sectionRow}>
        <span style={S.sectionLabel}>
          {props.agentPreset === IMAGE_GEN_PRESET_ID
            ? '图片生成模型'
            : props.agentPreset === VIDEO_GEN_PRESET_ID
              ? '视频生成模型'
              : '模型'}
        </span>
        <span className="ea-model-search" style={S.searchWrap}>
          <Icon name="search" size={14} />
          <input
            ref={searchRef}
            type="search"
            className="ea-model-search-input"
            value={query}
            placeholder="搜索模型..."
            aria-label="搜索模型"
            autoComplete="off"
            spellCheck={false}
            style={S.searchInput}
            onChange={e => { setQuery(e.target.value); setHit(null) }}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                // 有查询先清查询(菜单留驻);空查询放行给文档级监听器关面板
                if (searching) { e.preventDefault(); e.stopPropagation(); setQuery(''); setHit(null) }
                return
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                setHit(stepIndex(hitIdx, e.key === 'ArrowDown' ? 1 : -1, searchRows.length))
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                const row = hitIdx === null ? undefined : searchRows[hitIdx]
                if (row !== undefined) submit({ provider: row.provider, model: row.model.id }, { closeAfter: true })
              }
            }}
          />
          {query !== '' && (
            <button type="button" className="ea-model-search-clear" aria-label="清除搜索"
              onClick={() => { setQuery(''); setHit(null); searchRef.current?.focus() }}>
              <Icon name="close" size={12} />
            </button>
          )}
        </span>
      </div>
      <div style={{ maxHeight: 240, overflowY: 'auto' }} role="group" aria-label="模型列表">
        {searchRows.map((row, index) => {
          const active = row.model.id === current?.model && row.provider === current?.provider
          const isHit = index === hitIdx
          return <button key={`${row.provider}/${row.model.id}`} type="button" role="menuitemradio" aria-checked={active} disabled={busy}
            data-model-hit={isHit ? 'true' : undefined}
            style={{
              ...S.row, justifyContent: 'space-between',
              ...(isHit ? { background: 'var(--et-accent-soft)', color: 'var(--et-accent)' } : {}),
            }}
            onMouseEnter={() => { setHit(index) }}
            onClick={() => { submit({ provider: row.provider, model: row.model.id }, { closeAfter: true }) }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.model.name}</span>
              {row.model.badge !== undefined &&
                <span style={{ ...S.badge, ...BADGE_TONES[row.model.badge.tone ?? 'neutral'] }}>
                  {resolveBadgeText(row.model.badge.text)}
                </span>}
              {/* 跨供应商命中时补供应商名(同上区分同名模型) */}
              {searching && row.provider !== current?.provider &&
                <span style={{ fontSize: 'var(--et-text-micro)', color: 'var(--et-muted)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {row.providerName}
                </span>}
            </span>
            {active && <span aria-hidden="true" style={S.check}>✓</span>}
          </button>
        })}
        {searchRows.length === 0 && (
          <div style={{ ...S.row, opacity: 0.5, cursor: 'default' }}>
            {groups === null ? '目录读取中…' : searching ? '未找到匹配模型' : '当前供应商暂无模型'}
          </div>
        )}
      </div>
      {/* 思考偏置行(2026-11-18 V2 收尾):放在「思考强度」条件块之外——偏置是会话
          属性,不依赖当前模型的档位表。显隐阈值与判档死区同值(0.01);自动关闭时
          行内给可见说明(不再只藏 title);重置=两击确认,成功即本地归零让本行消失。 */}
      {biasShown && biasView !== null && <>
        <div style={S.divider} />
        <div style={S.biasRow}>
          <span
            className="ea-bias-chip"
            data-sign={biasView.direction}
            title={`本会话思考偏置（${biasView.text}）`}
          >
            {biasView.text}
          </span>
          {autoOn === false && <span className="ea-bias-hint">自动选档已关闭，偏置暂不参与判档</span>}
          <span style={S.biasActions}>
            <TwoClickButton
              label="重置"
              confirmLabel="再点一次确认重置"
              className="ea-bias-reset"
              armedClassName="ea-bias-reset ea-bias-reset-armed"
              ariaLabel="重置本会话思考偏置"
              role="menuitem"
              disabled={busy}
              onConfirm={resetBias}
            />
            <span className="ea-bias-error" role="status" aria-live="polite">{biasError ?? ''}</span>
          </span>
        </div>
      </>}
      {curEfforts.length > 0 && <>
        <div style={S.divider} />
        <div style={S.section}>思考强度</div>
        {/* 自动模式 chip 行(2026-11-18):开关只在本菜单——access 记账 +
            宿主入箱钩子自动选档;aria-pressed 语义,防重复点击复用 busy。 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 14px 6px', gap: 8 }}>
          <span style={{ fontSize: 'var(--et-text-meta)', color: 'var(--et-muted)' }}>
            {autoOn === true ? '已按每轮消息自动选档' : '按每轮消息自动选档'}
          </span>
          {autoOn !== null && <button type="button" aria-pressed={autoOn} disabled={busy}
            style={{ ...S.autoChip, ...(autoOn ? S.autoChipOn : {}) }}
            onClick={toggleAuto}>自动</button>}
        </div>
        {/* 滑杆=ZCode ComposerModelMenu 同构(2026-11-12):
            可视轨道(填充+档位圆点+白 thumb)+透明原生 range 叠加;
            提交只在手势完成时(onPointerUp/onKeyUp),onChange 仅视觉——
            拖动不提交、不关面板;事件全部 stopPropagation 防冒泡关闭链。
            自动开启时视觉降饱和(data-disabled 复用),仍可拖动=退出自动。 */}
        <div style={{ padding: '4px 14px 12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--et-text-caption)', marginBottom: 4 }}>
            <span>{visualEffortName}</span>
          </div>
          <div className="et-thought-slider" data-disabled={busy || autoOn === true}>
            {/* 可视轨道 */}
            <div aria-hidden="true" style={{ position: 'absolute', inset: 0 }}>
              <div style={{ position: 'absolute', left: 0, right: 0, top: 4, height: 24, borderRadius: 'var(--et-radius-pill)',
                background: 'var(--et-surface-2)',
                border: '1px solid var(--et-border)', overflow: 'hidden' }}>
                {/* 填充(低档绿→高档蓝渐变,贴 ZCode 参考图;thumb 半径 14px 补偿公式) */}
                <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0,
                  width: `calc(14px + (100% - 28px) * ${visualProgress / 100})`,
                  background: 'linear-gradient(90deg, var(--et-success), var(--et-accent))',
                  transition: 'width var(--et-motion-fast) var(--et-ease)' }} />
                {/* max 档气泡流动(ZCode composer-thought-bubbles 质感) */}
                {visualIdx >= curEfforts.length - 1 && curEfforts.length > 1 && (
                  <div aria-hidden="true" className="et-thought-bubbles" style={{ position: 'absolute', inset: 0 }}>
                    {EFFORT_BUBBLES.map((bubble, index) => (
                      <span key={index} className="et-thought-bubble"
                        style={{ top: bubble.top, animationDuration: `${bubble.duration}s`, animationDelay: `${bubble.delay}s`, position: 'absolute', left: 0, right: 0, pointerEvents: 'none' }}>
                        <span style={{ display: 'block', width: bubble.size, height: bubble.size, borderRadius: '50%', background: 'var(--et-accent-on)' }} />
                      </span>
                    ))}
                  </div>
                )}
                {/* 档位圆点(均布;已过档白色半透) */}
                <div style={{ position: 'absolute', left: 14, right: 14, top: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  {curEfforts.map((level, index) => (
                    <span key={level.id} className="et-thought-stop"
                      data-filled={index <= visualIdx}
                      style={{ width: 4, height: 4, borderRadius: '50%', flexShrink: 0,
                        background: index <= visualIdx ? 'color-mix(in oklab, var(--et-accent-on), transparent 45%)' : 'var(--et-muted)',
                        transition: 'scale var(--et-motion-fast) var(--et-ease), opacity var(--et-motion-fast) var(--et-ease)' }} />
                  ))}
                </div>
              </div>
              {/* 白色 thumb */}
              <div aria-hidden="true" style={{ position: 'absolute', top: 2, width: 28, height: 28, borderRadius: '50%',
                left: `calc((100% - 28px) * ${visualProgress / 100})`,
                background: 'var(--et-accent-on)', border: '1px solid var(--et-border)',
                boxShadow: '0 1px 2px var(--et-border)',
                transition: 'left var(--et-motion-fast) var(--et-ease)' }} />
            </div>
            {/* 透明原生 range(交互层) */}
            <input ref={sliderRef} type="range" min={0} max={Math.max(0, curEfforts.length - 1)} step={1}
              value={visualIdx}
              aria-label="思考强度" aria-valuetext={visualEffortName} aria-disabled={busy || undefined}
              className="et-thought-range"
              onClick={e => { e.stopPropagation() }}
              onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation() }}
              onChange={e => { e.stopPropagation(); setDraftIdx(Number(e.target.value)) }}
              onPointerUp={e => { commitSlider(Number(e.currentTarget.value)) }}
              onKeyUp={e => {
                if (['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) {
                  commitSlider(Number(e.currentTarget.value))
                }
              }} />
          </div>
        </div>
      </>}
      {error !== null && <div role="alert" style={{ padding: '6px 14px', color: 'var(--et-danger)', fontSize: 'var(--et-text-meta)' }}>{error}</div>}
      <div style={S.divider} />
      <button type="button" role="menuitem" style={{ ...S.row, fontWeight: 'var(--et-weight-emphasis)' }}
        onClick={() => {
          // 2026-11-12 用户反馈:该按钮此前只 dismiss(),点下去面板消失而无任何操作
          // =空按钮。ZCode 同一入口切设置页「模型」分区(SettingsPage.tsx:704
          // handleOpenModelProviderSettings),此处同构走 settings.section id='models'。
          const opened = props.openModelsSettings?.() ?? false
          if (opened) props.dismiss()
          else setError('设置弹窗尚未就绪，请稍后重试')
        }}>
        管理模型
      </button>
    </div>

    {/* —— 供应商子面板(右飞;顶对齐主面板) —— */}
    {subOpen && <div role="menu" aria-label="选择供应商" style={subStyle}>
      {(groups ?? []).map(g => {
        const active = g.id === current?.provider
        const modelCount = g.models?.length ?? 0
        return <button key={g.id} type="button" role="menuitemradio" aria-checked={active}
          style={{ ...S.row, justifyContent: 'space-between' }}
          onClick={() => {
            // 选供应商=切到该供应商(沿用其当前/首个模型),子面板收起——对齐 ZCode
            // ProviderMenu「供应商页只负责导航」+ 上游 onSelect 立即落选择语义。
            if (current === null || g.id !== current.provider) {
              const model = g.models?.[0]
              if (model !== undefined) submit({ provider: g.id, model: model.id }, { closeAfter: false })
              else { setSubOpen(false) }
            } else { setSubOpen(false) }
          }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span aria-hidden="true" style={S.logo}>{(g.name ?? g.id).slice(0, 1)}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name ?? g.id}</span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--et-text-meta)', opacity: 0.7, flexShrink: 0 }}>
            {modelCount > 0 ? `${modelCount} 模型` : ''}
            {active && <span aria-hidden="true" style={S.check}>✓</span>}
          </span>
        </button>
      })}
    </div>}
  </div>
}
