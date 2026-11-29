/**
 * @eterna/mobile Host 半边插件入口(DSH bundle loader 契约,56 号 §10)。
 *
 * 职责边界:本包不注册任何 Web/fetch/RPC 路由(铁律 T2,packctl tenant-scan CI 强制)。
 * 只通过 `webServer.tapIndex` 在每次 index.html 渲染时做**幂等改写**:
 *   1. viewport meta 追加 `viewport-fit=cover`(刘海/底部横条不遮内容)与
 *      `interactive-widget=resizes-content`(Android Chrome 键盘收缩布局视口);
 *   2. 注入深浅两条 theme-color(独立页令牌的 --et-bg;色值经正则从令牌 CSS 提取,
 *      本文件零字面色值——lint-ui-tokens 纪律)。
 *
 * 上游只读纪律:不改 title、不改 __DSH_BOOT__、不碰上游脚本/资源引用——那是
 * @eterna/brand 的地盘,两包 tapIndex 各自幂等、可共存(cordis tapIndex 链按注册
 * 顺序依次过水,任意一包缺席另一包照常)。
 */
import type { Context } from '@deepseek-ai/cordis'
import { extractTokenColor, rewriteViewport, THEME_META_HTML } from './theme.ts'

export { extractTokenColor, rewriteViewport, THEME_META_HTML }

/** 本插件消费的 Web 载体 seam(brand 同款结构子集;inject 非空键会计入就绪判定)。 */
interface WebServerFace {
  tapIndex(transform: (html: string) => string): () => void
}

/** DSH bundle loader 取 default export 插件实例(对齐 glue/adviser 插件形态)。 */
export default {
  name: 'eterna-mobile',
  apply(ctx: Context): () => void {
    let disposeTap: (() => void) | undefined
    try {
      // brand 同款 seam:子 fiber 等 webServer 就绪(embed 档无 Web 层则永挂起,
      // 插件本体照常活动——客户端半边不受影响)。失败降级:没有 viewport 改写,
      // 移动端退回「桌面壳被挤压」现状,不炸 profile。
      ;(ctx as unknown as {
        inject(deps: readonly string[], callback: (ctx: { webServer?: WebServerFace }) => void): unknown
      }).inject(['webServer'], (scoped) => {
        const webServer = scoped.webServer
        if (webServer === undefined || typeof webServer.tapIndex !== 'function') return
        disposeTap = webServer.tapIndex(html => rewriteViewport(html) + (html.includes('name="theme-color"') ? '' : THEME_META_HTML))
      })
    } catch {
      return () => { /* 未装成,无资源需要撤销 */ }
    }
    return () => { disposeTap?.() }
  },
}
