'use strict'
/**
 * 恒灵 EternaAgent 移动端原型 —— 共享底座。
 * 只在 Node(生成脚本)里运行;产物是预渲染的 HTML 字符串与一段作用域化的 CSS。
 * 画布与可交互原型共用这里的一切,两份文件不会走样。
 *
 * 颜色、字族、间距、圆角一律引用 --et-* 令牌(由生成脚本从 packages/ui/src/tokens.ts 注入);
 * 这里不出现任何字面色值。
 */

/** 触控目标下限(iOS 44pt;WCAG 2.5.8 的 AA 下限是 24,44 是 AAA)。 */
const TAP = 44

let ICON_INNER = {}
/** 由生成脚本注入:@eterna/ui/icon-data 的图标内层标记。 */
function setIcons(map) { ICON_INNER = map }

/** 线性图标:24 网格、1.6 描边、圆头,与产品图标集同源。 */
function ic(name, size = 20) {
  const inner = ICON_INNER[name]
  if (inner === undefined) throw new Error(`icon not found: ${name}`)
  return `<svg class="m-ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${inner}</svg>`
}

/**
 * 上游壳自带的界面图形(开侧栏、发送、权限盾、模型库、图钉、导入)。
 * 这些属于上游 chrome,不在 @eterna/ui 的图标集里;原型里照其形状临摹,产品实现时仍由上游自己画。
 */
const UPSTREAM = {
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  shield: '<path d="M12 3.5l7 2.6v5.4c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6.1z"/><path d="M9.2 12l2 2 3.8-3.8"/>',
  db: '<ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8"/>',
  pin: '<path d="M9.5 4.5h5l-.8 5 3.3 3.2v1.3h-4.2v5l-.8.8-.8-.8v-5H7v-1.3L10.3 9.5z"/>',
  upload: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15"/>',
  filter: '<path d="M4 7h16M7 12h10M10 17h4"/>',
  plugin: '<path d="M12 3.5c1.3 4.2 3 5.9 7.2 7.2-4.2 1.3-5.9 3-7.2 7.2-1.3-4.2-3-5.9-7.2-7.2 4.2-1.3 5.9-3 7.2-7.2z"/>',
  terminal: '<path d="M5 7l5 5-5 5M13 17h6"/>',
  box: '<path d="M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7zM12 12l7.5-4.3M12 12L4.5 7.7M12 12v8.5"/>',
  blocks: '<path d="M4.5 4.5h5v5h-5zM14.5 4.5h5v5h-5zM4.5 14.5h5v5h-5zM14.5 14.5h5v5h-5z"/>',
  expand: '<path d="M4 15v4a1 1 0 0 0 1 1h4M14 20h4a1 1 0 0 0 1-1v-4"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="M15.2 8.8l-2 4.4-4.4 2 2-4.4z"/>',
  dots: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
}
/** 上游图形的临摹(仅原型用)。键不存在即抛错:静默输出空 svg 会让图标栏整排空白。 */
function up(name, size = 20) {
  const inner = UPSTREAM[name]
  if (inner === undefined) throw new Error(`upstream glyph not found: ${name}(该名字若是 @eterna/ui 图标,请用 ic())`)
  return `<svg class="m-ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${inner}</svg>`
}

/** 品牌闪电(实心;路径与 @eterna/ui/icon-data 的 BRAND_BOLT_PATH 同源,由生成脚本注入)。 */
let BOLT_PATH = ''
function setBolt(path) { BOLT_PATH = path }
function bolt(size = 24) {
  return `<svg class="m-ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true" focusable="false"><path d="${BOLT_PATH}"/></svg>`
}

const esc = (text) => String(text).replace(/[&<>"]/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/* ─── 系统栏(真实图形符号,不是文字) ─────────────────────────────── */
const GLYPH_SIGNAL = '<svg viewBox="0 0 17 11" width="17" height="11"><rect x="0" y="7" width="3" height="4" rx=".6"/><rect x="4" y="5" width="3" height="6" rx=".6"/><rect x="8" y="3" width="3" height="8" rx=".6"/><rect x="12" y="0" width="3" height="11" rx=".6"/></svg>'
const GLYPH_WIFI = '<svg viewBox="0 0 17 11" width="17" height="11"><path d="M8.5 1.5C5.5 1.5 2.7 2.6.5 4.6L2 6.1C3.8 4.5 6.1 3.6 8.5 3.6c2.4 0 4.7.9 6.5 2.5l1.5-1.5c-2.2-2-5-3.1-8-3.1zM3.5 7.6L5 9.1c1-.9 2.2-1.4 3.5-1.4 1.3 0 2.5.5 3.5 1.4l1.5-1.5c-1.4-1.3-3.1-2-5-2-1.9 0-3.6.7-5 2zM6.5 10.6l2 2 2-2c-.5-.5-1.2-.8-2-.8s-1.5.3-2 .8z"/></svg>'
const GLYPH_BATTERY = '<svg viewBox="0 0 25 11" width="25" height="11"><rect x=".5" y=".5" width="21" height="10" rx="2.5" fill="none" stroke="currentColor" stroke-opacity=".45"/><rect x="22" y="3.5" width="1.5" height="4" rx=".4" fill="currentColor" fill-opacity=".45"/><rect x="2" y="2" width="18" height="7" rx="1.4"/></svg>'

function statusbar() {
  return `<div class="m-status" aria-hidden="true"><span class="m-num">9:41</span><span class="m-status-glyphs">${GLYPH_SIGNAL}${GLYPH_WIFI}${GLYPH_BATTERY}</span></div>`
}
function homeIndicator() { return '<div class="m-home" aria-hidden="true"></div>' }

/** 图标按钮:命中区固定 44×44,图标居中。cls 用于追加自己的类(如 m-tool)。 */
function iconBtn(label, glyph, attrs = '', cls = '') {
  return `<button type="button" class="m-ibtn${cls === '' ? '' : ` ${cls}`}" aria-label="${esc(label)}"${attrs === '' ? '' : ` ${attrs}`}>${glyph}</button>`
}

/** 一屏的最外层:系统栏 + 内容 + 底部横条指示器。 */
function frame(inner, { title, theme = 'light', attrs = '' }) {
  return `<section class="m-screen" data-eterna-theme="${theme}"${attrs ? ` ${attrs}` : ''}><h1 class="m-sr">${esc(title)}</h1>${statusbar()}${inner}${homeIndicator()}</section>`
}

/* ─── 应用壳:左栏 / 中栏 / 右栏 / 底部导航 ─────────────────────── */
const NAV = [
  ['conversation', '会话', 'list', 'home'],
  ['panels', '面板', 'grid', null],
  ['adviser', '参谋', 'comment', 'adviser-empty'],
  ['settings', '设置', 'settings', 'settings'],
]
function bottomNav(active) {
  return `<nav class="m-nav" aria-label="主导航">${NAV.map(([id, label, icon, go]) => {
    const activeAttr = id === active ? ' aria-current="page"' : ''
    const goAttr = go === null ? 'data-go="panels"' : `data-go="${go}"`
    return `<button type="button" class="m-nav-item${id === active ? ' is-active' : ''}"${activeAttr} ${goAttr}>${ic(icon, 22)}<span>${label}</span></button>`
  }).join('')}</nav>`
}

/** 中栏顶栏:左上开侧栏(或返回),标题,右上开右栏。 */
function topbar({ title = '', back = false, right = true, backTo = 'home', extra = '' } = {}) {
  const lead = back
    ? iconBtn('返回', ic('chevron-left', 22), `data-go="${backTo}"`)
    : iconBtn('打开侧边栏', ic('panel-left', 22), 'data-toggle="sidebar" class="m-opener"')
  return `<header class="m-top">${lead}<h2 class="m-top-title">${esc(title)}</h2>${extra}${right ? iconBtn('打开右侧边栏', ic('panel-right', 22), 'data-toggle="right"') : ''}</header>`
}

/** 右栏默认内容:空会话下打开右栏时上游展示的导引页。 */
function rightGuide() {
  const card = (glyph, title, hint, go = null) => `<button type="button" class="m-guide-card"${go === null ? '' : ` data-go="${go}"`}><span class="m-guide-icon">${glyph}</span><span><strong>${title}</strong><small>${hint}</small></span></button>`
  return `<div class="m-rp-head">${iconBtn('收起右侧栏', ic('panel-right', 22), 'data-toggle="right"')}<span class="m-rp-title">开始</span></div>
<div class="m-rp-body"><div class="m-guide">
${card(ic('folder', 22), '工作区文件', '浏览会话工作区的文件', 'files-pane')}
${card(up('terminal', 22), '新建终端', '在会话工作区运行命令', 'terminal-pane')}
${card(ic('globe', 22), '浏览器', '浏览网页')}
${card(ic('comment', 22), '参谋', '开一个独立上下文的辅助对话', 'adviser-empty')}
${card(ic('more', 22), '更多工具', '')}
</div></div>`
}

/**
 * 应用壳。sidebar: closed|open;right: none|fullscreen|track。
 * 布局全靠容器查询:同一份标记在手机是抽屉 + 全屏右栏 + 底部导航,
 * 平板竖屏是图标栏 + 推开式右栏,平板横屏起是三栏。
 */
function app({ sidebar = 'closed', right = 'none', main, side = '', rightHtml = '', nav = 'conversation', navHidden = false, overlay = '' }) {
  const rightContent = rightHtml === '' ? rightGuide() : rightHtml
  return `<div class="m-app" data-sidebar="${sidebar}" data-right="${right}">
<main class="m-main">${main}</main>
<aside class="m-side" aria-label="会话与面板">${side}</aside>
<div class="m-mask" data-toggle="sidebar" aria-hidden="true"></div>
<aside class="m-right" aria-label="右侧栏">${rightContent}</aside>
${navHidden ? '' : bottomNav(nav)}
${overlay}
</div>`
}

export { TAP, setIcons, setBolt, ic, up, bolt, esc, statusbar, homeIndicator, iconBtn, frame, bottomNav, topbar, app, NAV }
