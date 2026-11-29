/**
 * theme-color 提取与 viewport 改写(纯函数,Node 侧无 DOM)。
 * 色值唯一事实源 = @eterna/ui 的 WEBFLOW_TOKENS_CSS(--et-bg 的浅色值与深色块值);
 * 这里只做机械提取,不手抄色值(lint-ui-tokens 纪律:字面 hex 只允许在 tokens.ts)。
 */
import { WEBFLOW_TOKENS_CSS } from '@eterna/ui'

/**
 * 从令牌 CSS 提取某令牌的颜色值。返回按出现顺序的取值列表:
 * WEBFLOW_TOKENS_CSS 的结构是 `:root, [data-eterna-theme='light'] {...浅...}` +
 * 深色两块,所以 --et-bg 依次出现浅色值、深色值(深色定义两处,取值相同)。
 * @param css - 令牌 CSS 文本。
 * @param name - 令牌名(如 `--et-bg`)。
 * @returns 出现顺序的去重取值;无命中为空。
 */
export function extractTokenColor(css: string, name: string): readonly string[] {
  const values: string[] = []
  for (const match of css.matchAll(new RegExp(`${name}:\\s*([^;]+)`, 'gu'))) {
    const raw = match[1]
    if (raw === undefined) continue
    const value = raw.trim()
    if (!values.includes(value)) values.push(value)
  }
  return values
}

/** theme-color 两行 meta(浅/深;浏览器按 color-scheme 选择,standalone 生效)。 */
const bgValues = extractTokenColor(WEBFLOW_TOKENS_CSS, '--et-bg')
export const THEME_META_HTML = bgValues.length >= 2
  ? `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${bgValues[0] ?? ''}">` +
    `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${bgValues[1] ?? ''}">`
  : ''

/**
 * viewport 改写:幂等。上游 rc.5 index.html 的 viewport 是
 * `width=device-width, initial-scale=1`(缺 viewport-fit 与 interactive-widget)。
 * 已含 viewport-fit 时原样返回(重复渲染/两包叠加安全)。
 * @param html - 上游 dsh-web-frontend 渲染的 index.html。
 * @returns 改写后的 HTML(无命中时原文)。
 */
export function rewriteViewport(html: string): string {
  const pattern = /(<meta\s+name="viewport"\s+content=")([^"]*)(")/iu
  return html.replace(pattern, (full, before: string, content: string, after: string) => {
    if (content.includes('viewport-fit')) return full
    const extra = [
      content.includes('viewport-fit') ? '' : 'viewport-fit=cover',
      content.includes('interactive-widget') ? '' : 'interactive-widget=resizes-content',
    ].filter(part => part !== '').join(', ')
    return `${before}${content}, ${extra}${after}`
  })
}
