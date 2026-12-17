/**
 * 移动端适配样式(56 号 §3 适配规格;WP2.5 接官方 uiResponsive 后规则不变)。三条注入纪律:
 * 1. 令牌:颜色一律 var(--et-*) / var(--dsw-*),零字面色值(lint-ui-tokens 纪律);
 *    injectDesignTokens({bridge:true}) 由 index.ts 统一调用(契约有测试)。
 * 2. 锚点:只允许上游稳定属性([data-*] 状态属性与 data-shortcut-modal),每条规则
 *    注明依据的 rc.5 属性名;哈希类一律不用(构建即碎)。上游升级由
 *    tests/anchors.test.ts 把关(锚消失即红)。
 * 3. 几何:不覆盖上游几何常量(768/1024/列宽)——显示条件跟随上游帧属性
 *    ([data-sidebar-drawer]),不写宽度媒体查询(与上游判定永远一致);产品页面级
 *    断点保持 v4 唯一集合 1100/760/640(仅下载页用)。设备形态/键盘属性由 nav.tsx
 *    经官方 useMediaQuery/useMobile 发布(env.ts),CSS 只消费其数据状态。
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
html body { padding-top: env(safe-area-inset-top, 0px); }

/* ── 底部让位:安全区 + 软键盘(单一声明点,避免两条规则互相覆盖) ──────────
   安全区部分:手机档(帧处于上游抽屉态)由底部导航自带 padding 承担;平板/桌面
   无导航,body 兜底(iPad home indicator)。判定用上游抽屉态属性,不写 768 视口
   断点——上游阈値即 <768,重复声明会在分屏/容器场景失准(56 号 §3)。
   键盘部分:官方 useMobile() 判为手机/平板时,JS(nav.tsx→env.ts)才观察
   visualViewport 并把遮挡高度写进 --et-kb-overlap;iOS 布局视口不随键盘收缩,
   需要 body 内距补齐;Android resizes-content 下 overlap≈0,无感。 */
html body { padding-bottom: var(--et-kb-overlap, 0px); }
html:not(:has([data-sidebar-drawer])) body {
  padding-bottom: max(var(--et-kb-overlap, 0px), env(safe-area-inset-bottom, 0px));
}
html[data-eterna-keyboard="on"] [data-sidebar-drawer] .et-m-nav { display: none; }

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

/* ── 粗指针下的通用命中区补足(上游侧栏/会话头/工具条 28–40px 控件)─────────
   上游按桌面鼠标设计,侧栏与工具条里大量 32–40px 图标钮。逐个列举会在上游
   改结构时静默失效,故用一条范围明确的规则:只在触屏、只在上游壳的两个稳定
   容器内(侧栏与对话主区)给 button/[role=button] 补 44 命中区。
   排除 input/select/textarea(伪元素会挡住输入)与已单独处理过的 composer 座位
   (那里横纵外扩值不同)。 */
@media (pointer: coarse) {
  [data-slot='sidebar'] button,
  [data-slot='sidebar'] [role='button'],
  [data-slot='main'] button,
  [data-slot='main'] [role='button'] { position: relative; }
  [data-slot='sidebar'] button::after,
  [data-slot='sidebar'] [role='button']::after,
  [data-slot='main'] button::after,
  [data-slot='main'] [role='button']::after { content: ''; position: absolute; inset: -6px; }
}

/* ── 上游面的触控补足(只加命中区,不改视觉尺寸)─────────────────────────
   设置弹窗左侧分区列表(class 后缀 _navCell)实测 108×40(2026-11-30 iPhone 14
   仿真):40px 高度在触屏上差 4px。类名是 CSS Modules 哈希,故用后缀段
   [class*='_navCell'] 定位(与 access 既有 [class$='_options'] 同款先例);外层
   [data-shortcut-modal='settings'] 是 rc.5 稳定锚,限定在设置弹窗内,
   不会波及别处的同名后缀。用伪元素纵向外扩而非加高:加高会挤动上游布局,
   分区多时把「更新记录」挤出可视区。 */
[data-shortcut-modal='settings'] [class*='_navCell'] { position: relative; }
[data-shortcut-modal='settings'] [class*='_navCell']::after {
  content: ''; position: absolute; inset: -2px 0;
}
/* 设置弹窗里的图标钮(关闭 28×28)与字号控件(17×12,上游 intrinsic)同属上游,
   补命中区不补视觉。-10px 让 12px 高的字号按钮达到 32…仍不足 44,
   故字号按钮单独给 -16px 纵向(它们上下无相邻可点元素,不会误吞)。 */
[data-shortcut-modal='settings'] button { position: relative; }
[data-shortcut-modal='settings'] button::after { content: ''; position: absolute; inset: -6px; }
[data-shortcut-modal='settings'] button[aria-label*='字号']::after { inset: -16px -12px; }
/* 上面这条会给 _navCell 也铺 -6px;分区行高 40 + 双侧 6 = 52 已达标,但相邻行会重叠
   2px,故 _navCell 收敛回纵向 2px(视觉不变、命中区 44)。后出现,优先级相同,后者胜。 */
[data-shortcut-modal='settings'] [class*='_navCell']::after { inset: -2px 0; }

/* ── 上游 composer 区 28–36px 图标钮(附件/发送/模型/工作区/访问模式)────────
   这些控件既有卡内的(composer 工具条),也有卡外 hero 区的(聊天卡上方的工作区
   行与模式菜单,实测该按钮的最近 data-composer-card 祖先其实是座位容器,故不能
   用卡做锚)。共同祖先是 [data-composer-seat](rc.5 稳定属性,覆盖卡内与 hero 区)。
   伪元素外扩纵 -8px / 横 -6px 是保守值,相邻控件间距 8px 时不会互相吞点击。
   注意:input/select/textarea 不在此列 —— 伪元素会挡住输入区,它们改用加高。 */
[data-composer-seat] button,
[data-composer-seat] [role="button"] { position: relative; }
[data-composer-seat] button::after,
[data-composer-seat] [role="button"]::after { content: ''; position: absolute; inset: -8px -6px; }

/* ── App 下载页(56 号 §11.2;main keyed 槽占位页)────────────────────
   根元素必须自带滚动容器:宿主 .centerCol 是 overflow:hidden 且不代滚
   (2026-11-29 技能市场「无法滚动」报障的同一条教训)。五条与 access 的
   .ea-page 同构,外加子项 flex:none 防止定高容器里先压缩再溢出。 */
.et-m-page{display:flex;flex-direction:column;gap:var(--et-space-6);
  height:100%;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;
  padding:48px 48px 96px}
.et-m-page > *{flex:none}
.et-m-page-head{display:flex;flex-direction:column;gap:var(--et-space-2)}
.et-m-page-title{margin:0;font-size:var(--et-text-h2);line-height:var(--et-leading-tight);
  font-weight:var(--et-weight-display);letter-spacing:var(--et-tracking-display);font-family:var(--et-font-display)}
.et-m-page-desc{margin:0;max-width:62ch;color:var(--et-muted);
  font-size:var(--et-text-caption);line-height:var(--et-leading-body)}

.et-m-hint{margin:0;color:var(--et-muted);font-size:var(--et-text-caption)}
.et-m-hint-error{color:var(--et-danger)}

.et-m-verbar{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--et-space-3);
  padding:var(--et-space-3) var(--et-space-4);border:1px solid var(--et-border-soft);
  border-radius:var(--et-radius-md);background:var(--et-surface)}
.et-m-ver{font-family:var(--et-font-display);font-size:var(--et-text-h3);font-weight:var(--et-weight-display)}
.et-m-meta{color:var(--et-muted);font-size:var(--et-text-meta)}

.et-m-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:var(--et-space-4)}
.et-m-card{display:flex;flex-direction:column;gap:var(--et-space-3);
  padding:var(--et-space-5);border:1px solid var(--et-border-soft);
  border-radius:var(--et-radius-lg);background:var(--et-surface);
  /* 并排时两卡等高（网格 stretch + 自身撑满），否则 Android 卡会短一截 */
  height:100%;box-sizing:border-box}
.et-m-card-head{display:flex;align-items:center;gap:var(--et-space-2)}
.et-m-card-title{margin:0;font-size:var(--et-text-h3);font-weight:var(--et-weight-emphasis)}

.et-m-badge{padding:2px var(--et-space-2);border-radius:var(--et-radius-pill);
  font-size:var(--et-text-meta);font-weight:var(--et-weight-emphasis)}
.et-m-badge-ok{background:color-mix(in oklab, var(--et-success), transparent 88%);color:var(--et-success)}
.et-m-badge-warn{background:var(--et-warn-soft);color:var(--et-warn)}

.et-m-facts{display:flex;flex-wrap:wrap;gap:var(--et-space-3);margin:0}
.et-m-facts > div{display:flex;flex-direction:column;gap:2px}
.et-m-facts dt{color:var(--et-muted);font-size:var(--et-text-meta)}
.et-m-facts dd{margin:0;font-size:var(--et-text-caption)}
.et-m-facts code{font-family:var(--et-font-mono);font-size:var(--et-text-meta)}

.et-m-download{display:inline-flex;align-items:center;justify-content:center;
  min-height:44px;padding:0 var(--et-space-6);border-radius:var(--et-radius-pill);
  background:var(--et-accent);color:var(--et-accent-on);text-decoration:none;
  font-size:var(--et-text-body);font-weight:var(--et-weight-emphasis)}
.et-m-install-note{margin:0;color:var(--et-muted);font-size:var(--et-text-meta);line-height:var(--et-leading-body)}

.et-m-ios-note{display:flex;flex-direction:column;gap:var(--et-space-2);
  padding:var(--et-space-3);border-radius:var(--et-radius-md);background:var(--et-warn-soft)}
.et-m-disclosure{align-self:flex-start;min-height:44px;padding:0;border:0;background:none;
  color:var(--et-warn);font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);cursor:pointer}
.et-m-steps{margin:0;padding-left:var(--et-space-5);display:flex;flex-direction:column;gap:var(--et-space-1);
  color:var(--et-fg);font-size:var(--et-text-meta);line-height:var(--et-leading-body)}
.et-m-steps code{font-family:var(--et-font-mono)}

.et-m-notes{display:flex;flex-direction:column;gap:var(--et-space-2)}
.et-m-notes-title{margin:0;font-size:var(--et-text-h3);font-weight:var(--et-weight-emphasis)}
.et-m-notes-list{margin:0;padding-left:var(--et-space-5);display:flex;flex-direction:column;gap:var(--et-space-1);
  color:var(--et-fg);font-size:var(--et-text-caption);line-height:var(--et-leading-body)}

/* 断点只允许 1100 / 760 / 640（v4 铁律） */
@media (max-width:1100px){ .et-m-page{padding:32px 24px 72px} }
@media (max-width:760px){ .et-m-cards{grid-template-columns:1fr} }
@media (max-width:640px){ .et-m-page{padding:24px 16px 64px} }

/* 触屏下 :hover 一律不启用（hover 门控纪律） */
@media (hover: hover) and (pointer: fine){
  .et-m-download:hover{background:var(--et-accent-hover)}
  .et-m-disclosure:hover{text-decoration:underline}
}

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
