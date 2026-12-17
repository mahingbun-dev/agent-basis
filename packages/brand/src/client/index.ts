/**
 * @eterna/brand 浏览器半边 v3（WP2.4）：品牌呈现收敛到官方槽位，不再扫描/改写
 * DOM 文本、置换鲸鱼 svg、注入 favicon 或覆写 locale 字典。
 *
 * 四个官方槽位（与 `ui-brand-official` 同一契约，属主为 ui-sidebar / ui-conversation；
 * 产品 profile 显式禁用 `ui-brand-official`，避免 hero 鲸鱼层叠加与 single 槽冲突）：
 * 1. `sidebar.brand.mark`（single）：侧栏/折叠轨恒灵标（owner 传 size）。
 * 2. `sidebar.brand.name`（single）：侧栏组合名「恒灵·EternaAgent」。
 * 3. `conversation.hero.frame`（hoc）：首屏装饰层（hero=false 零 DOM 增量）。
 * 4. `conversation.hero.brand.mark`（single）：首屏标题前恒灵标。
 *
 * 样式边界（D14）：hero 样式与令牌桥接仍由本包幂等自注入 `<style>`（见 styles.ts），
 * 不统一改 `meta().stylesheets`。
 *
 * 运行时标题守卫：rc.2 官方预构建 `@deepseek-ai/dsh-client-ui-layout/lib/client.js`
 * 把 `DSH_CLIENT_TITLE` 构建期固化为字面量 `DeepSeek Harness`（`productTitle`），
 * slot 系统无标题席位；Host `tapIndex` 只改写首屏 HTML，无法覆盖 SPA 启动后
 * `document.title` 的写入。故仅拦截 `document.title` 写入路径替换产品名（不建
 * MutationObserver、不扫描 DOM、不改其它节点），撤销时恢复原属性描述符。
 */
import { createElement } from 'react'
import { BRAND_BOLT_PATH } from '@eterna/ui/icon-data'
import { BRAND } from './state.ts'
import { HeroFrame } from './hero.ts'
import { injectHeroStyles } from './styles.ts'
import type { BrandClientContext } from './state.ts'

export const inject = ['slots']

/** 恒灵标组件（sidebar.brand.mark / conversation.hero.brand.mark slot；属主传 size）。
 * 必须返回 React 元素——返回 SVG 字符串会被 React 当纯文本渲染，页面直接显示标签源码
 * （v2 实测教训）。同一组件也是 conversation.hero.brand.mark 的占用方（属主传
 * size=34 与宿主 className；size 缺省 24 供侧栏使用）。 */
function BrandMark(props: { size?: number; className?: string } = {}): ReturnType<typeof createElement> {
  const size = props.size ?? 24
  return createElement(
    'svg',
    {
      className: props.className,
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': true,
      focusable: 'false',
    },
    createElement('path', {
      d: BRAND_BOLT_PATH,
      fill: 'currentColor',
    }),
  )
}

/** 品牌名组件（sidebar.brand.name slot；只渲染组合名，无版本号）。 */
function BrandName(): ReturnType<typeof createElement> {
  return createElement('span', {
    style: { fontSize: 13, fontWeight: 600, letterSpacing: 0.2, whiteSpace: 'nowrap' },
  }, BRAND.display)
}

/** 替换标题里的上游产品名（保留会话前缀形态 `${title} — ${product}`）。 */
function rewriteTitle(raw: string): string {
  return raw.split(BRAND.upstream).join(BRAND.full)
}

/**
 * 运行时标题守卫：只拦截 `document.title` 写入路径，不扫描 DOM、不建观察器。
 * @returns 撤销函数（恢复原属性描述符）。
 */
function guardDocumentTitle(): () => void {
  if (typeof Document === 'undefined' || typeof document === 'undefined') return () => {}
  const proto = Object.getOwnPropertyDescriptor(Document.prototype, 'title')
  if (proto === undefined || typeof proto.get !== 'function' || typeof proto.set !== 'function'
    || proto.configurable === false) return () => {}
  const own = Object.getOwnPropertyDescriptor(document, 'title')
  try {
    Object.defineProperty(document, 'title', {
      configurable: true,
      enumerable: true,
      get(): string {
        const native = Object.getOwnPropertyDescriptor(Document.prototype, 'title')
        return typeof native?.get === 'function' ? native.get.call(document) as string : ''
      },
      set(value: string): void {
        const native = Object.getOwnPropertyDescriptor(Document.prototype, 'title')
        if (typeof native?.set === 'function') native.set.call(document, rewriteTitle(value))
      },
    })
  } catch {
    return () => {}
  }
  // 启动前若已有写入（如官方 DocumentTitle 先行或登录页），立即纠正。
  const current = document.title
  if (current.includes(BRAND.upstream)) document.title = rewriteTitle(current)
  return () => {
    if (own === undefined) Reflect.deleteProperty(document, 'title')
    else Object.defineProperty(document, 'title', own)
  }
}

/**
 * 浏览器插件体：占用官方品牌槽位并守护运行时标题。
 * @param ctx - 浏览器插件上下文（slots）。
 * @returns 撤销函数（标题守卫恢复 + slot 贡献随插件 fiber 自撤）。
 */
export function apply(ctx: BrandClientContext): () => void {
  const disposeTitle = guardDocumentTitle()
  const disposers: Array<() => void> = []
  try {
    const slots = ctx.slots
    if (slots === undefined) throw new Error('slots 面缺席')
    disposers.push(slots.inject('sidebar.brand.mark', () => slots.register(
      { name: 'sidebar.brand.mark' },
      BrandMark,
    )))
    // 品牌名区（上游显示 buildVersion「DSH 本地构建 + 版本号」）→ 只渲染组合名
    // （用户 2026-11-09：本地构建与版本号去掉）。
    disposers.push(slots.inject('sidebar.brand.name', () => slots.register(
      { name: 'sidebar.brand.name' },
      BrandName,
    )))
    // 首屏品牌浮层（B19）：hoc 层只在声明出现时注入样式表（令牌桥接 + hero 样式），
    // 未装载 ui-conversation 的产品面不留全局副作用。
    disposers.push(slots.inject('conversation.hero.frame', () => {
      injectHeroStyles()
      return slots.register({
        name: 'conversation.hero.frame',
        // 自有 id：新 id 追加一层；复用上游 'pixel-whale' 会替换掉官方鲸鱼层。
        id: 'eterna-hero-skin',
        order: 0,
      }, HeroFrame)
    }))
    // 首屏品牌标（single）：替换上游鱼回退，size/className 由宿主下发。
    disposers.push(slots.inject('conversation.hero.brand.mark', () => slots.register(
      { name: 'conversation.hero.brand.mark' },
      BrandMark,
    )))
  } catch {
    // slot 声明缺席（上游重排）→ 仍保留标题守卫；disposer 统一回收已注册面。
  }
  return () => {
    disposeTitle()
    for (const dispose of disposers) dispose()
  }
}
