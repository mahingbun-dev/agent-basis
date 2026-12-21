/**
 * @eterna/panel 浏览器半边:侧栏「基座面板」入口(sidebar.panellist)+ main keyed
 * slot 上的面板页(三区块)。快照数据经官方 Connection RPC 通道拉取宿主
 * eternaPanel/snapshot 端点(Typert 网关 SRC 模式,由本包 Host 半边提供)。
 *
 * 面板是全局面板(root scope),不属于任何会话:注册经 ctx.slots.inject 等待
 * ui-sidebar / ui-layout 的既有 slot 声明,声明坍塌即随链路撤销(dsh 客户端
 * slot 纪律第 4 条)。可变事实只有快照一个,走 inject 面的保留 hooks 份额
 * (裸 observable 源,渲染器绑成 useSnapshot),不建 store、不写订阅机制。
 *
 * 类型采用本地结构面(client-types.ts):浏览器运行的 cordis(宿主壳的
 * 4.0.6-alpha.2)服务面比本仓库安装的 alpha.1 类型宽,跨包类型导入会引入
 * dsh 客户端包依赖;运行时鸭子类型一致,构建期零外部类型依赖。
 */
import { PanelIcon } from './PanelIcon.tsx'
import { PanelPage, type CheckpointsOutcome, type CompactionCheckpointRow, type PanelSnapshotState } from './PanelPage.tsx'
import { ComposerChips } from './ComposerChips.tsx'
import { NS, en, zh } from './locales.ts'
import { injectPanelStyles } from './styles.ts'
import { DEFAULT_CHIPS_CONFIG, parseChipsConfig, type ChipConfig, type ChipsSaveOutcome } from '../chips.ts'
import { parseSkillCatalog } from './chips-model.ts'
import type { EternaPanelSnapshot } from '../types.ts'
import type {
  ChipsClientState, ExternalSource, PanelClientContext, SkillCatalogClientState, SlotsFace,
} from './client-types.ts'
import { ChipsSettingsSection } from './chips-settings.tsx'

/** 侧栏入口与 main 面板共享的 id(MainPanelId 为品牌化字符串,自定值合法)。 */
export const PANEL_ID = 'eterna-panel'

/** 宿主只读快照端点(eternaPanel 命名空间,Host 半边 EternaPanelGateway)。 */
export const SNAPSHOT_ENDPOINT = 'eternaPanel/snapshot'

/** 记忆裁决端点(M-M2 T9 审批闭环:待审记忆批/拒,Host 半边同网关)。 */
export const REVIEW_ENDPOINT = 'eternaPanel/review'

/** 流程启动条配置·读端点(2026-11-20,每用户各自一套;access 守卫按 cookie 路由)。 */
export const CHIPS_ENDPOINT = 'eternaPanel/chips'

/** 流程启动条配置·写端点(守卫落本人用户根;wire args={input:{revision,visible,chips}})。 */
export const CHIPS_SAVE_ENDPOINT = 'eternaPanel/chipsSave'

/** 会话技能目录·读端点(access 守卫 /api/skills/list:按会话归属鉴权,委派上游目录)。 */
export const SKILLS_LIST_ENDPOINT = 'skills/list'

/** 流程启动条设置分区 id(条上「管理」按钮经设置壳 actions.openSection 跳转)。 */
export const CHIPS_SETTINGS_SECTION_ID = 'eternaPanel.chips'

/**
 * 打开设置弹窗并切到指定分区(ui-settings-general 把设置壳 store 钉在
 * `sidebar.settings` 席位的单例上,actions.openSection(id) = 切换分区 + 打开面板;
 * access 包 settings-nav.ts 同款实现——客户端半边不跨包 import,这里自含一份)。
 * 壳未注册/结构变化 → false,由调用方提示而非静默。
 */
export function openSettingsSection(seats: Pick<SlotsFace, 'entries'>, id: string): boolean {
  try {
    const seated = seats.entries?.('sidebar.settings') ?? []
    for (const entry of seated) {
      const handle = entry.store as { create?: () => { actions?: { openSection?: (id: string) => void } } } | undefined
      const actions = handle?.create?.().actions
      if (typeof actions?.openSection === 'function') {
        actions.openSection(id)
        return true
      }
    }
  } catch { /* 座位结构变化:降级为 false,由调用方提示 */ }
  return false
}

/** 流程启动条跨标签同步频道(同浏览器多标签;board 的 'eterna-board' 同式)。 */
export const CHIPS_BROADCAST_CHANNEL = 'eterna-chips'

// ── 登录账号路由三端点(23 号 M-T2/S-6:access 守卫面,身份=cookie)────────
// endpoint 段不带 `/api` 前缀:dsh 浏览器 caller assertTarget 禁空段(前导 `/`
// 必抛 "invalid RPC target /api//api/…"),wire 路径由 channel('/api')+endpoint 拼出,
// 恰好命中守卫注册的全路径 /api/eternaMemory/*。
/** 裁决端点。 */
export const REVIEW_ACCOUNT_ENDPOINT = 'eternaMemory/review'

/** 批量裁决端点(2026-12-16 多选/全选:ids + decision,逐条回报)。 */
export const REVIEW_BATCH_ACCOUNT_ENDPOINT = 'eternaMemory/reviewBatch'

/** 登录账号记忆区快照端点(S-6:memory 区按登录账号路由)。 */
export const MEMORY_ACCOUNT_SNAPSHOT_ENDPOINT = 'eternaMemory/accountSnapshot'

/** 画像纠正留痕端点。 */
export const CORRECTION_ACCOUNT_ENDPOINT = 'eternaMemory/trackCorrection'

/** 画像纠正留痕端点(T13 纠正率分子:纠正动作写审计行,Host 半边同网关)。 */
export const CORRECTION_ENDPOINT = 'eternaPanel/trackCorrection'

/** 最近压缩 checkpoint 端点(M-C4 视图;eternaCompaction 命名空间,admin 网关)。 */
export const COMPACTION_CHECKPOINTS_ENDPOINT = 'eternaCompaction/recentCheckpoints'

/** 裁决结果(客户端消费面;失败带宿主中文 message)。 */
export interface ReviewOutcome {
  readonly ok: boolean
  readonly message?: string
}

/** 裁决回调(注入面;成功后自动 refresh 快照,队列即时出队)。 */
export type ReviewFn = (id: number, decision: 'approved' | 'rejected') => Promise<ReviewOutcome>

/** 批量裁决回调(注入面;一次 RPC 处理所选/全选条目,成功后自动 refresh)。 */
export type ReviewBatchFn = (ids: readonly number[], decision: 'approved' | 'rejected') => Promise<ReviewOutcome>

/** 纠正留痕回调(T13;fire-and-forget——埋点失败不打断纠正预填主流程)。 */
export type TrackCorrectionFn = (section: string, keyHint?: string) => void

/** 依赖服务:slot 注册表、语言、布局(main 面板选择)、连接(宿主 RPC 通道)。 */
export const inject = ['slots', 'locale', 'layout', 'connection']

/**
 * 面板插件体:注册字典与两个 slot 贡献,并经 Connection RPC 拉快照。
 * @param ctx - 浏览器插件上下文。
 * @returns 撤销字典注册的 disposer(slot 贡献随插件 fiber 自撤)。
 */
export function apply(ctx: PanelClientContext): () => void {
  injectPanelStyles()
  const disposeLocale = ctx.locale.register(NS, { zh, en })
  const t = ctx.locale.bind(NS)

  let state: PanelSnapshotState = { status: 'loading' }
  const listeners = new Set<() => void>()
  const source = {
    getSnapshot: (): PanelSnapshotState => state,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const publish = (next: PanelSnapshotState): void => {
    state = next
    for (const listener of listeners) listener()
  }
  const refresh = (): void => {
    // 网关 unary 载荷形状:{ args: <命名参数对象> }(无参端点传空对象;数组形态会被
    // gateway/internal 拒绝——"exactly one plain-object args field")。
    ctx.connection.rpc.call('/api', SNAPSHOT_ENDPOINT, { args: {} }).then((result) => {
      if (result.ok && typeof result.value === 'object' && result.value !== null) {
        const snapshot = result.value as EternaPanelSnapshot
        publish({ status: 'ready', snapshot })
        // S-6/M-T2:memory 区按登录账号路由(access 守卫 /api/eternaMemory/*,
        // 身份=守卫 cookie;eternaPanel/unary 通道 principal 不带 userId)。
        // 守卫失败/缺席保留宿主区(全局库回落),不 publish error。
        ctx.connection.rpc.call('/api', MEMORY_ACCOUNT_SNAPSHOT_ENDPOINT, { args: {} }).then((memoryResult) => {
          if (memoryResult.ok && typeof memoryResult.value === 'object' && memoryResult.value !== null) {
            publish({ status: 'ready', snapshot: { ...snapshot, memory: memoryResult.value as EternaPanelSnapshot['memory'] } })
          }
        }).catch(() => undefined)
      } else {
        const message = result.error?.message ?? result.error?.code ?? 'unknown'
        publish({ status: 'error', message })
      }
    }).catch((error: unknown) => {
      publish({ status: 'error', message: error instanceof Error ? error.message : String(error) })
    })
  }
  refresh()

  // ── 流程启动条配置(2026-11-20,每用户各自一套):平行 observable(与快照源
  // 同式),composer 触发条经 useSyncExternalStore 订阅,设置分区保存成功后调
  // refreshChips() 同步。守卫失败/网关缺席 → error 态(触发条隐藏,不炸输入区)。
  let chipsState: ChipsClientState = { status: 'loading' }
  const chipsListeners = new Set<() => void>()
  /** 设置分区保存成功后广播给同浏览器其它标签(index.ts 下方跨标签块回填)。 */
  let broadcastChipsChange: () => void = () => undefined
  /** 跨标签同步的监听回收(visibilitychange + BroadcastChannel)。 */
  let chipsSyncDispose: () => void = () => undefined
  const chipsSource = {
    getSnapshot: (): ChipsClientState => chipsState,
    subscribe: (listener: () => void): (() => void) => {
      chipsListeners.add(listener)
      return () => { chipsListeners.delete(listener) }
    },
  }
  const publishChips = (next: ChipsClientState): void => {
    chipsState = next
    for (const listener of chipsListeners) listener()
  }
  const refreshChips = (): void => {
    ctx.connection.rpc.call('/api', CHIPS_ENDPOINT, { args: {} }).then((result) => {
      if (result.ok && typeof result.value === 'object' && result.value !== null) {
        // 防御性再解析:守卫值结构不符 → 默认空配置(触发条隐藏,不渲染坏数据)。
        publishChips({ status: 'ready', config: parseChipsConfig(result.value) ?? DEFAULT_CHIPS_CONFIG })
      } else {
        publishChips({ status: 'error', message: result.error?.message ?? result.error?.code ?? 'unknown' })
      }
    }).catch((error: unknown) => {
      publishChips({ status: 'error', message: error instanceof Error ? error.message : String(error) })
    })
  }
  refreshChips()

  // 跨标签同步(2026-12-02):配置是每用户的远端状态,别的标签页/设备保存后本页
  // 的 chipsState 还是旧快照——切回本页时重拉(visibilitychange,board 同式),
  // 同浏览器保存时再经 BroadcastChannel 立刻通知其它标签。两者都只读守卫端点,
  // 失败静默保留旧值(触发条不因一次网络抖动消失)。
  {
    const onVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') refreshChips()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    let chipsChannel: { close(): void } | undefined
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel(CHIPS_BROADCAST_CHANNEL)
        channel.onmessage = (): void => { refreshChips() }
        chipsChannel = channel
      }
    } catch {
      chipsChannel = undefined // 隐私模式等:靠 visibilitychange
    }
    // 保存成功侧(设置分区)经此广播;disposer 与文档监听一起回收。
    broadcastChipsChange = (): void => {
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          new BroadcastChannel(CHIPS_BROADCAST_CHANNEL).postMessage('changed')
        }
      } catch {
        // 广播不可用:其它标签回车/切页时仍会拉到
      }
    }
    chipsSyncDispose = (): void => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      chipsChannel?.close()
    }
  }

  // ── 会话技能目录(2026-12-21):触发条里带技能的条目(常用技能/提问组合)只在
  // 该会话确实有这些技能时才展示,设置分区的技能选择器也从这里取候选。守卫
  // 端点按会话归属鉴权(他人会话一律拒)。仓库里没有订阅宿主事件的先例,故不接
  // agent-preset/changed 一类失效信号——发现目录变更靠:重新进入会话、设置分区
  // 「刷新技能列表」、保存配置后重拉。每个会话一个 observable 源(hero 首屏与
  // 对话内可能同时渲染两个停靠位,各自订阅,互不覆盖)。
  interface SkillCatalogCell {
    state: SkillCatalogClientState
    readonly listeners: Set<() => void>
    loading: boolean
  }
  const catalogCells = new Map<string, SkillCatalogCell>()
  const notifyCatalog = (cell: SkillCatalogCell): void => {
    for (const listener of cell.listeners) listener()
  }
  const loadSkills = (cell: SkillCatalogCell, sessionId: string): void => {
    if (cell.loading) return
    cell.loading = true
    cell.state = { status: 'loading' }
    notifyCatalog(cell)
    ctx.connection.rpc.call('/api', SKILLS_LIST_ENDPOINT, { args: { sessionId } }).then((result) => {
      if (result.ok) {
        const skills = parseSkillCatalog(result.value)
        cell.state = skills === undefined
          ? { status: 'error', message: '技能目录返回格式不正确' }
          : { status: 'ready', skills }
      } else {
        // 守卫拒(会话不存在/不属于本人)或网关缺席:落 error 态(带技能条目暂不
        // 展示),原因用宿主回的,不吞成"没有技能"。
        cell.state = { status: 'error', message: result.error?.message ?? result.error?.code ?? 'unknown' }
      }
      cell.loading = false
      notifyCatalog(cell)
    }).catch((error: unknown) => {
      cell.state = { status: 'error', message: error instanceof Error ? error.message : String(error) }
      cell.loading = false
      notifyCatalog(cell)
    })
  }
  /** 按会话取源;首次取即加载,之后沿用缓存(刷新走 refreshSkillCatalog)。 */
  const skillCatalogSourceFor = (sessionId: string): ExternalSource<SkillCatalogClientState> => {
    // 记下最近取过目录的会话:设置分区不绑定会话,技能候选沿用它。
    latestSkillSessionId = sessionId
    let cell = catalogCells.get(sessionId)
    if (cell === undefined) {
      cell = { state: { status: 'loading' }, listeners: new Set(), loading: false }
      catalogCells.set(sessionId, cell)
      loadSkills(cell, sessionId)
    }
    const owned = cell
    return {
      getSnapshot: (): SkillCatalogClientState => owned.state,
      subscribe: (listener: () => void): (() => void) => {
        owned.listeners.add(listener)
        return () => { owned.listeners.delete(listener) }
      },
    }
  }
  /** 目录失效(设置分区手动刷新 / 保存配置后):已加载过的会话全部重拉。 */
  const refreshSkillCatalog = (): void => {
    for (const [sessionId, cell] of catalogCells) loadSkills(cell, sessionId)
  }
  /**
   * 设置分区不绑定会话,技能候选取"最近一次加载过目录的会话"(停靠位按会话
   * 首次取源时记下)。一个会话目录都没加载过时返回 undefined:选择器显示
   * "尚无会话技能目录"的占位,由用户点刷新或先打开任一会话。
   */
  let latestSkillSessionId: string | undefined
  const latestSkillCatalogSource = (): ExternalSource<SkillCatalogClientState> | undefined => {
    return latestSkillSessionId === undefined ? undefined : skillCatalogSourceFor(latestSkillSessionId)
  }

  // 条上「管理」→ 设置分区(设置壳 actions.openSection;壳未就绪时回调返回 false,
  // 停靠位以 toast 提示,不静默)。
  const openChipsSettings = (): boolean => openSettingsSection(ctx.slots, CHIPS_SETTINGS_SECTION_ID)

  // 条上拖拽排序落盘(2026-12-21):直接操作型写入,不走设置分区的合并保存,但沿用
  // 同一把 CAS 锁——以当前配置的 revision 保存全量条目(仅顺序变化);revision 已
  // 变(别处刚保存过)则不覆盖,返回 false 由停靠位提示到设置分区处理。
  const reorderChips = async (chips: readonly ChipConfig[]): Promise<boolean> => {
    const current = chipsState.status === 'ready' ? chipsState.config : undefined
    if (current === undefined) return false
    const result = await ctx.connection.rpc.call('/api', CHIPS_SAVE_ENDPOINT, {
      args: { input: { revision: current.revision, visible: current.visible, chips } },
    })
    const value = result.ok && typeof result.value === 'object' && result.value !== null
      ? result.value as ChipsSaveOutcome
      : undefined
    if (result.ok && value?.ok === true) {
      publishChips({ status: 'ready', config: parseChipsConfig(value.config) ?? current })
      broadcastChipsChange()
      return true
    }
    return false
  }

  // 记忆裁决(M-M2 T9 审批闭环):调宿主 eternaPanel/review;成功后立即刷新
  // 快照(队列即时出队)。防重复点击由调用侧 busy 态负责,这里不改全局态。
  const review = async (id: number, decision: 'approved' | 'rejected'): Promise<ReviewOutcome> => {
    try {
      const result = await ctx.connection.rpc.call('/api', REVIEW_ACCOUNT_ENDPOINT, { args: { id, decision } })
      if (result.ok) {
        refresh()
        return { ok: true }
      }
      return { ok: false, message: result.error?.message ?? result.error?.code ?? 'unknown' }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  // 批量裁决(2026-12-16 审批队列多选/全选):走守卫端一次 RPC,服务端逐条
  // review 并汇报失败明细;无论部分失败都 refresh 一次,让队列状态与库一致。
  const reviewBatch: ReviewBatchFn = async (ids, decision) => {
    if (ids.length === 0) return { ok: true }
    try {
      const result = await ctx.connection.rpc.call('/api', REVIEW_BATCH_ACCOUNT_ENDPOINT, {
        args: { ids: [...ids], decision },
      })
      if (!result.ok) {
        return { ok: false, message: result.error?.message ?? result.error?.code ?? 'unknown' }
      }
      const value = result.value as {
        ok?: boolean
        reviewed?: number
        changed?: number
        failures?: readonly { id?: number; message?: string }[]
      } | null
      refresh()
      const failures: readonly { id?: number; message?: string }[] = Array.isArray(value?.failures)
        ? (value.failures as readonly { id?: number; message?: string }[])
        : []
      if (value?.ok === false || failures.length > 0) {
        const detail = failures.slice(0, 3)
          .map((item: { id?: number; message?: string }) => `#${String(item.id ?? '?')} ${item.message ?? '失败'}`)
          .join(';')
        return { ok: false, message: detail === '' ? '批量处理失败' : `部分条目处理失败:${detail}` }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  // 画像纠正留痕(T13 指标埋点):fire-and-forget——纠正主流程是预填桥(本地),
  // 埋点失败只在 console 留痕,不弹错不打断;纠正率经审计账本进快照指标区。
  const trackCorrection = (section: string, keyHint?: string): void => {
    void ctx.connection.rpc
      .call('/api', CORRECTION_ACCOUNT_ENDPOINT, { args: { section, ...(keyHint !== undefined && { keyHint }) } })
      .catch(() => undefined)
  }

  // 最近压缩 checkpoint(M-C4 视图):管理员可见(eternaCompaction 网关鉴权),
  // 非 admin 由端点回 forbidden,卡片降级为提示行。端点缺席(老宿主)时
  // RPC 报错走 outcome.ok=false 同一降级面。
  const loadCheckpoints = async (): Promise<CheckpointsOutcome> => {
    try {
      const result = await ctx.connection.rpc.call('/api', COMPACTION_CHECKPOINTS_ENDPOINT, { args: { payload: { limit: 8 } } })
      if (result.ok && typeof result.value === 'object' && result.value !== null) {
        const value = result.value as { ok?: boolean; checkpoints?: unknown; message?: string; code?: string }
        if (value.ok === true && Array.isArray(value.checkpoints)) {
          return { ok: true, checkpoints: value.checkpoints as readonly CompactionCheckpointRow[] }
        }
        return { ok: false, message: value.message ?? value.code ?? 'unknown' }
      }
      return { ok: false, message: result.error?.message ?? result.error?.code ?? 'unknown' }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: () => ({
      hooks: { snapshot: source },
      refresh,
      review,
      reviewBatch,
      trackCorrection,
      loadCheckpoints,
      t,
    }),
  }, PanelPage))
  // 对话框一键触发条(官方席位 conversation.input.dock:composer 卡上方整宽常驻条,
  // session 作用域;hero 首屏与对话内都渲染,官方 Todo/Goal/Queue 同席位先例)。
  // 官方 SessionStandardProps 注入 inputActions(setDraft = 只填草稿;发送仍由
  // 用户按 Enter 走同一条路径,R3 照常走审批;2026-12-02 起点击不再自动发送)。
  //
  // 席位选择记录(2026-11-17 实测):曾挂 conversation.input.right,但该席位契约是
  // "submit 前的紧凑控件",宿主把整组包进 .trailing{flex:0 0 auto}(不可收缩);
  // 本触发条实测 655px,把右侧组撑到 921px > 卡片 712px(1080 宽)——整组溢出视口
  // 被静默裁切,发送/模型钮被挤出卡片。conversation.composer.dock(卡片下方)在
  // hero(新会话首屏,variant==='composer' 才渲染)不显示,首屏正是触发条主场,
  // 故取 input.dock。条几何与自适应见 styles.ts chips 段。
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'eterna-panel-trigger',
    locale: NS,
    // session 作用域槽位的 inject 收到 sessionId:按会话取技能目录源(首次取即加载)。
    // inject 面在 register 时求值一次;sessionId 取自运行时注入参数,取不到时降级为
    // 不校验技能(目录缺席 = 带技能条目照常展示,见 chips.ts visibleChips)。
    inject: (sessionId?: unknown) => ({
      chipsSource,
      translate: t,
      openManager: openChipsSettings,
      reorderChips,
      skillCatalogSource: typeof sessionId === 'string' && sessionId !== '' ? skillCatalogSourceFor(sessionId) : undefined,
    }),
  }, ComposerChips))
  // 设置分区「流程启动条」(2026-11-20,每用户各自一套;settings.section 席位,
  // order 46——40/41/43/44/45 已被 access/memory 占用;登录即可,数据面按 cookie
  // 路由到本人用户根,保存成功经 refreshChips() 同步 composer 触发条)。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: CHIPS_SETTINGS_SECTION_ID,
    order: 46,
    locale: NS,
    inject: () => ({
      t,
      connection: ctx.connection,
      refreshChips,
      broadcastChipsChange,
      // 技能目录:设置分区不绑定会话,取"最近一次加载过的会话"的目录做候选。
      skillCatalogSource: latestSkillCatalogSource(),
      refreshSkillCatalog,
    }),
    label: () => t('chips.section'),
  }, ChipsSettingsSection))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 20,
    locale: NS,
    label: () => t('panel'),
  }, PanelIcon))
  return () => { chipsSyncDispose(); disposeLocale() }
}
