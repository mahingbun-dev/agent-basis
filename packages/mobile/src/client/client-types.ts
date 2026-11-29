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
