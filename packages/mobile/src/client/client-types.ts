/**
 * 浏览器半边消费的上游服务面(结构子集,adviser/panel 同款纪律):
 * 浏览器运行的 cordis 服务面比本仓库安装类型宽,跨包类型导入会引入 dsh 客户端
 * 包依赖;运行时鸭子一致,构建期零外部类型依赖(@eterna/ui 打进 bundle)。
 */

/** slot 注册表(注册 shell.bottom;inject 的 list 语义与 adviser 一致)。 */
export interface SlotsFace {
  inject(slot: string, contribute: () => (() => void) | Generator<() => void>): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
  /** 读既有条目(ui-layout retainMainPanels 同款消费面;options 原样暴露)。 */
  entries(slot: string): readonly { readonly options: Record<string, unknown> }[]
}

/** locale 服务。 */
export interface LocaleFace {
  register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string) => string
}

/** rc.5 ILayout 结构子集(panelInfo 只读;动作用 selectPanel/toggleSidebar)。 */
export interface LayoutFace {
  readonly panelInfo: {
    getSnapshot(): { readonly activePanelId: string | null }
    subscribe(listener: () => void): () => void
  }
  selectPanel(panelId: string | null): void
  toggleSidebar(): void
}

/** rc.5 ISidebarRight 结构子集(参谋 tab 导航)。 */
export interface SidebarRightFace {
  openTab(kind: string, options?: Record<string, unknown>): void
}

/** 浏览器插件上下文(注入名见 package.json dsh.client.inject)。 */
export interface MobileClientContext {
  readonly slots: SlotsFace
  readonly locale: LocaleFace
  readonly layout?: LayoutFace
  readonly sidebarRight?: SidebarRightFace
  /** 官方 ui-responsive 服务(无公开成员;inject 位用于等待 `useMediaQuery`/`useMobile` 发布)。 */
  readonly uiResponsive?: unknown
}

/**
 * 官方 `@deepseek-ai/dsh-client-ui-responsive` 提交的根标准 props(结构子集):
 * 组件经 Slot renderer 自动收到,不需要也不应自行从包导入。
 */
export interface ResponsiveHooksFace {
  readonly useMediaQuery?: (query: string) => boolean
  readonly useMobile?: () => boolean
}

/** 官方 ui-renderer 提交的视口标准 prop(结构子集;`--et-frame-width` 来源)。 */
export interface ViewportHookFace {
  readonly useDocumentViewport?: () => { readonly width: number; readonly height: number }
}

/** 底部导航组件收到的 props(标准 props + 本包 inject face)。 */
export interface MobileNavProps extends ResponsiveHooksFace, ViewportHookFace {
  readonly t?: MobileNavInjected['t']
  readonly actions?: MobileNavInjected['actions']
}

/** 注入给底部导航组件的 face(经 slots.register 的 inject 回调发放)。 */
export interface MobileNavInjected {
  readonly t: (key: string) => string
  readonly actions: {
    readonly showConversation: () => void
    readonly openPanels: () => void
    readonly openAdviser: () => void
    readonly openSettings: () => void
  }
}
