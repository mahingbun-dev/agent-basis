/**
 * 浏览器半边本地结构类型与品牌常量（零跨包类型依赖；对齐 panel client-types 纪律）。
 */

/** 槽位贡献 API（ctx.slots 消费面；panel 同款）。 */
export interface SlotsFace {
  inject(name: string, contribute: () => (() => void) | Generator<() => void>): () => void
  /**
   * 注册槽位占用方。
   * - hoc 槽位（`conversation.hero.frame`）必须带自己的 `id`（新 id 追加一层，
   *   复用上游 id 会替换该层）与可选的 `order`（升序，最小者最外层）；
   * - single 槽位（`sidebar.brand.mark` / `sidebar.brand.name` /
   *   `conversation.hero.brand.mark`）不带 id。
   */
  register(options: {
    name: string
    id?: string
    order?: number
    inject?: () => Record<string, unknown>
  }, component: (props: never) => unknown): () => void
}

/** 浏览器插件上下文（本包消费面；仅 slots 服务）。 */
export interface BrandClientContext {
  readonly slots?: SlotsFace
}

/** 品牌常量（中文名恒灵，英文名 EternaAgent，用户 2026-11-09 定名——
 * 突出企业永恒基因（恒）与 Agent 智能体特质（灵）；两轮侵权检索：EternaAgent
 * 铸词全网零冲突，恒灵字号数家小公司无知名产品/无电力业重叠/无第 9 类在先商标）。 */
export const BRAND = {
  /** 英文名（tab 标题/about 用）。 */
  en: 'EternaAgent',
  /** 显示名（tab 标题/about 用）。 */
  full: 'EternaAgent',
  /** 左上角组合名（格式=中文·英文，用户 2026-11-09 指定）。 */
  display: '恒灵·EternaAgent',
  /** 被替换的上游产品名（官方 ui-layout productTitle 构建期字面量）。 */
  upstream: 'DeepSeek Harness',
} as const
