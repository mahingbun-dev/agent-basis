/**
 * 移动端适配样式(56 号 §3 适配规格)。三条注入纪律:
 * 1. 令牌:颜色一律 var(--et-*) / var(--dsw-*),零字面色值(lint-ui-tokens 纪律);
 *    injectDesignTokens({bridge:true}) 由 index.ts 统一调用(契约有测试)。
 * 2. 锚点:只允许上游稳定属性([data-*] 状态属性与 data-shortcut-modal),每条规则
 *    注明依据的 rc.5 属性名;哈希类一律不用(构建即碎)。上游升级由
 *    tests/anchors.test.ts 把关(锚消失即红)。
 * 3. 几何:不覆盖上游几何常量(768/1024/列宽)——显示条件跟随上游帧属性
 *    ([data-sidebar-drawer]),不写宽度媒体查询(与上游判定永远一致)。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
/* ── 底部导航(挂上游空闲席位 shell.bottom;56 号 §2.1)────────────────
   显示条件 = 上游帧处于抽屉态([data-sidebar-drawer],帧宽<768 的判定即上游自己的)。
   非抽屉态 display:none → shell.bottom 行空,上游「empty content reserves no space」
   保证桌面/平板零占位。抽屉打开时上游把 bottomRow 设为 inert,导航天然不可点。 */
.et-m-nav{display:none}
[data-sidebar-drawer] .et-m-nav{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));
  padding:var(--et-space-1) var(--et-space-2) max(var(--et-space-1), env(safe-area-inset-bottom, 0px));
  background:color-mix(in oklab, var(--et-surface) 94%, transparent);
  border-top:1px solid var(--et-border-soft);backdrop-filter:blur(20px)}
.et-m-nav-item{min-height:52px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
  border:0;background:none;cursor:pointer;-webkit-tap-highlight-color:transparent;
  color:var(--et-muted);font-size:var(--et-text-meta);font-weight:var(--et-weight-emphasis);letter-spacing:.02em;
  font-family:var(--et-font-body)}
.et-m-nav-item.is-active{color:var(--et-accent)}
.et-m-nav-item:active{opacity:.72}
.et-m-nav-item svg{display:block}

/* ── 安全区(上游 README 明确不做;viewport-fit=cover 由 Host 半边 tapIndex 注入)── */
html body{padding-top:env(safe-area-inset-top, 0px)}
/* 平板与桌面无底部导航(iPad 有 home indicator),body 兜底;手机由导航自带 padding。 */
@media (min-width: 768px) {
  html body{padding-bottom:env(safe-area-inset-bottom, 0px)}
}

/* ── 软键盘让位(56 号 §3):JS(env.ts)把键盘遮挡高度写进 --et-kb-overlap,
   body padding-bottom 收缩整帧(iOS 布局视口不随键盘收缩的补齐);
   键盘在场时隐藏底部导航(与原型一致)。Android resizes-content 下 overlap≈0,无感。 */
html body{padding-bottom:var(--et-kb-overlap, 0px)}
html[data-eterna-keyboard="on"] [data-sidebar-drawer] .et-m-nav{display:none}

/* ── 触屏纪律(56 号 §3)──────────────────────────────────────────── */
/* 点按高亮交给自绘 :active;上游未设置该属性,触屏会有灰色闪烁。 */
html body{-webkit-tap-highlight-color:transparent}
/* 44px 命中区扩large:rc.5 稳定属性锚上的 28px 图标钮(opener=左上开抽屉,
   right-expand=会话头开右栏,right-toggle=右栏收起)。伪元素外扩 8px 命中,
   不改布局尺寸;按钮需 position:relative 承载伪元素。 */
[data-sidebar-opener], [data-sidebar-right-expand], [data-sidebar-right-toggle] { position: relative; }
[data-sidebar-opener]::after, [data-sidebar-right-expand]::after, [data-sidebar-right-toggle]::after {
  content: ''; position: absolute; inset: -8px; border-radius: 50%;
}
/* 粗指针下上游 composer 与自研输入 16px 防聚焦缩放(上游 InputBar.module.css:88
   只覆盖了自家输入框;统一收口到 composer 卡内全部文本入口)。 */
@media (pointer: coarse) {
  [data-composer-card] textarea, [data-composer-card] [contenteditable="true"] { font-size: 16px !important; }
}
/* 触屏隐藏桌面快捷键提示(抽屉内 kbd 元素;56 号 §7-7,锚=[data-sidebar-drawer]。 */
[data-sidebar-drawer] kbd { display: none; }

/* ── 悬停门控:本包自身样式不含 :hover;共享基础件的门控随 ui 包下发 ── */
@media (prefers-reduced-motion: reduce) {
  .et-m-nav, .et-m-nav-item { transition: none !important; animation: none !important; }
}
`

/** 注入移动端样式;幂等(重复调用返回既有节点的 disposer)。 */
export function injectMobileStyles(doc: Document = document): () => void {
  const disposeTokens = injectDesignTokens({ bridge: true, doc })
  const existing = doc.getElementById('eterna-mobile-styles')
  if (existing !== null) return () => { existing.remove(); disposeTokens() }
  const style = doc.createElement('style')
  style.id = 'eterna-mobile-styles'
  style.textContent = CSS
  doc.head.append(style)
  return () => {
    style.remove()
    disposeTokens()
  }
}
