/**
 * 设置分区样式 —— Webflow 设计语言(近黑/单蓝、4px 锐角、hairline 分隔)。
 * 令牌经 @eterna/ui 注入并桥接 DSH 语义主题;三个分区共用。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
/* 文件页原生动作槽。确认行留在文件页内，不遮挡对话或其他分栏。 */
[data-files-page]:has([data-et-files]) { position: relative; }
[data-et-files], [data-et-file-confirm] { display: flex; align-items: center; gap: var(--et-space-1); }
[data-et-files] button {
  padding: 0 var(--et-space-2); min-height: 36px; min-width: 36px; border: none;
  border-radius: var(--et-radius-xs); background: transparent; color: var(--et-fg);
  font: inherit; white-space: nowrap; cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { [data-et-files] button:hover { background: var(--et-accent-soft); } }
[data-files-page] [data-et-drop] { background: var(--et-accent-soft); }
[data-et-files] button:disabled { color: var(--et-muted); cursor: wait; }
[data-et-files] button:focus-visible { outline: 2px solid var(--et-accent); outline-offset: -2px; }
[data-et-files] button[data-danger] { color: var(--et-danger); background: var(--et-danger-soft); }
[data-files-page][data-et-drop], [data-files-page] [data-et-drop] { outline: 2px solid var(--et-accent); outline-offset: -2px; }
[data-et-file-confirm] {
  position: absolute; inset: 40px 8px auto; z-index: 40; flex-wrap: wrap; justify-content: flex-end;
  background: var(--et-surface); color: var(--et-fg); padding: 8px; border-radius: var(--et-radius-md);
  border: 1px solid var(--et-border-soft); box-shadow: var(--et-shadow-r1);
}
[data-et-file-confirm] span { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; max-height: 30vh; overflow: auto; }
[data-eterna-access-root] { width: 100%; font-family: var(--et-font-body); font-size: var(--et-text-body); font-weight: var(--et-weight-body); line-height: var(--et-leading-body); color: var(--et-fg); max-width: none; }
[data-eterna-access-root], [data-eterna-access-root] *, [data-eterna-access-root] *::before, [data-eterna-access-root] *::after { box-sizing: border-box; }
[data-eterna-access-root] * { min-width: 0; overflow-wrap: anywhere; }
/* overflow-wrap 必须显式给:该段是纯中文长句(含全角括号与分号),浏览器按标点找
   断行点,库里若整句不含可断标点就会溢出容器(390 宽实测 5px)。 */
/* 设置分区根:普通 div 不参与 flex 收缩,内部宽表(用户管理)会把根撑出
   设置弹窗内容区(390 宽实测 scrollWidth 多 5px)。根上 min-width:0 让它可收缩,
   容器查询在窄档把内边距与表格字号收一档,把 5px 真正消掉——单纯 overflow:hidden
   只是把溢出藏起来,scrollWidth 仍是超的,宽表也失去自身的横向滚动条。 */
[data-eterna-access-root][data-eterna-settings-section] { min-width: 0; container-type: inline-size; container-name: ea-section; }
@container ea-section (max-width: 640px) {
  [data-eterna-access-root] .ea-table-wrap { margin-inline: 0; }
  [data-eterna-access-root] .ea-row { flex-wrap: wrap; }
}
[data-eterna-access-root] .ea-lead { margin: 0 0 16px; color: var(--et-muted); font-size: var(--et-text-caption); overflow-wrap: anywhere; }
[data-eterna-access-root] .ea-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: var(--et-space-4); }
/* v4 §6:设置卡片 = lg(22) + r1 阴影 + space-5 内距(卡片是最外层容器,圆弧最大) */
[data-eterna-access-root] .ea-card { border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-lg); padding: var(--et-space-5);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1); }
[data-eterna-access-root] .ea-card.ea-card-wide { grid-column: 1 / -1; }

/* 设置弹窗:所有分区共用同一固定尺寸,切换页面不再伸缩;导航 200 固定,
   内容区保留单一纵向滚动轴(滚动条常驻槽位,避免切换时宽度抖动)。 */
@media (min-width: 760px) {
  [data-shortcut-modal="settings"] {
    --ea-settings-width: 880px;
    --ea-settings-height: 720px;
    --ea-settings-inset: 48px;
    width: min(var(--ea-settings-width), calc(100vw - var(--ea-settings-inset))) !important;
    max-width: min(var(--ea-settings-width), calc(100vw - var(--ea-settings-inset))) !important;
    height: min(var(--ea-settings-height), calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px)))) !important;
    height: min(var(--ea-settings-height), calc(100dvh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px)))) !important;
    max-height: min(var(--ea-settings-height), calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px)))) !important;
    max-height: min(var(--ea-settings-height), calc(100dvh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px)))) !important;
    grid-template-columns: 200px minmax(0, 1fr) !important;
  }
}

/* 内容区滚动条:细、圆角、随主题取 24% 前景色;轨道透明,稳定占位。 */
[data-shortcut-modal="settings"] > [class$="_options"] {
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in oklab, var(--et-fg) 24%, transparent) transparent;
  overscroll-behavior: contain;
}
[data-shortcut-modal="settings"] > [class$="_options"]::-webkit-scrollbar {
  width: 12px;
  height: 12px;
}
[data-shortcut-modal="settings"] > [class$="_options"]::-webkit-scrollbar-track {
  background: transparent;
}
[data-shortcut-modal="settings"] > [class$="_options"]::-webkit-scrollbar-thumb {
  border: 3px solid transparent;
  border-radius: var(--et-radius-pill);
  background: color-mix(in oklab, var(--et-fg) 24%, transparent);
  background-clip: content-box;
}
@media (hover: hover) and (pointer: fine) {
  [data-shortcut-modal="settings"] > [class$="_options"]::-webkit-scrollbar-thumb:hover {
    background: color-mix(in oklab, var(--et-fg) 40%, transparent);
    background-clip: content-box;
  }
}
[data-eterna-access-root] .ea-card h3 { margin: 0 0 var(--et-space-2); font-size: var(--et-text-body); font-weight: var(--et-weight-display); letter-spacing: 0; }
[data-eterna-access-root] label.ea-label { display: block; font-size: var(--et-text-meta); color: var(--et-fg-2); margin: var(--et-space-3) 0 var(--et-space-1); }
[data-eterna-access-root] input.ea-input, [data-eterna-access-root] select.ea-input {
  /* v4 §6:输入 = surface-3 凹槽底 + sm(12) + 高 40 + 15px 正文(13px 输入框偏小) */
  width: 100%; min-height: 40px; padding: 0 var(--et-space-3); border-radius: var(--et-radius-sm);
  font-family: var(--et-font-body); font-size: var(--et-text-body); font-weight: var(--et-weight-body);
  border: 1px solid var(--et-border);
  background: var(--et-surface-3); color: var(--et-fg);
  transition: border-color var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
/* 粗指针下自研表单控件加高到 44(56 号 §3 最小命中):40px 是桌面鼠标档,
   触屏上差 4px。表单控件不能用 ::after 外扩(会挡住输入区),只能加高。 */
@media (pointer: coarse) {
  [data-eterna-access-root] input.ea-input,
  [data-eterna-access-root] select.ea-input { min-height: 44px; }
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] input.ea-input:hover, [data-eterna-access-root] select.ea-input:hover { border-color: var(--et-fg-2); } }
[data-eterna-access-root] input.ea-input:focus-visible, [data-eterna-access-root] select.ea-input:focus-visible {
  outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring);
}
[data-eterna-access-root] input[type=file].ea-input { color: var(--et-muted); padding: 6px; }
[data-eterna-access-root] input[type=file].ea-input::file-selector-button {
  margin-right: 10px; padding: 6px 10px; border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2); color: var(--et-fg); font: inherit; font-size: var(--et-text-meta); cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] input[type=file].ea-input::file-selector-button:hover { border-color: var(--et-fg-2); } }
/* white-space:nowrap + min-width:0:按钮在 flex 行里被压窄时,长标签(如「添加用户」)
   会溢出自身盒(实测 scrollWidth 68 > clientWidth 62),把外层 .ea-row 撑出 5px。
   文字不换行是按钮既定形态,故改为收缩+裁切,并给 title 保留完整语义。 */
[data-eterna-access-root] .ea-btn { margin: 0; padding: 0 var(--et-space-4); height: 40px; min-height: 40px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  border: 1px solid transparent; border-radius: var(--et-radius-md);
  font-family: var(--et-font-body); font-size: var(--et-text-body); font-weight: var(--et-weight-emphasis);
  display: inline-flex; align-items: center; justify-content: center; gap: var(--et-space-2);
  cursor: pointer;
  background: var(--et-accent-fill); color: var(--et-accent-on);
  box-shadow: var(--et-shadow-r1);
  transition: background-color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease),
              transform var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-btn:hover:not(:disabled) { background: var(--et-accent-fill-hover); } }
[data-eterna-access-root] .ea-btn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
[data-eterna-access-root] .ea-btn:disabled { opacity: .5; cursor: not-allowed; }
[data-eterna-access-root] .ea-btn.ghost { background: transparent; color: var(--et-fg); border: 1px solid var(--et-border); }
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-btn.ghost:hover:not(:disabled) { background: var(--et-surface-2); border-color: var(--et-fg-2); } }
[data-eterna-access-root] .ea-btn-danger { background: transparent; color: var(--et-danger); border-color: color-mix(in oklab, var(--et-danger), transparent 70%); }
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-btn-danger:hover:not(:disabled) { background: var(--et-danger-soft); } }
[data-eterna-access-root] .ea-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
[data-eterna-access-root] .ea-row.between { justify-content: space-between; }
[data-eterna-access-root] .ea-row .ea-input { flex: 1 1 160px; }
[data-eterna-access-root] .ea-row select.ea-input { flex: 0 0 110px; width: 110px; }
/* 表单内联反馈 = 说明行(caption 13);11px 在设置面板里已不可读 */
[data-eterna-access-root] .ea-ok { color: var(--et-success); font-size: var(--et-text-caption); min-height: 20px; margin: var(--et-space-2) 0 0; }
[data-eterna-access-root] .ea-warn { color: var(--et-warn); font-size: var(--et-text-caption); min-height: 20px; margin: var(--et-space-2) 0 0; white-space: pre-wrap; }
/* 用户管理的浅色设置底上，原始警示、成功色对比度不足 4.5。 */
[data-eterna-settings-section="users"] .ea-warn { color: color-mix(in srgb, var(--et-warn) 88%, var(--et-fg)); }
[data-eterna-settings-section="users"] .ea-ok { color: color-mix(in srgb, var(--et-success) 88%, var(--et-fg)); }
[data-eterna-access-root] .ea-err, [data-eterna-access-root] .ea-error { color: var(--et-danger); font-size: var(--et-text-caption); min-height: 20px; margin: var(--et-space-2) 0 0; white-space: pre-wrap; }
[data-eterna-access-root] .ea-hint { color: var(--et-muted); font-size: var(--et-text-meta); line-height: var(--et-leading-body); }
[data-eterna-access-root] .ea-avatar { width: 40px; height: 40px; border-radius: 50%; background: var(--et-accent-fill); color: var(--et-accent-on);
  display: inline-flex; align-items: center; justify-content: center; font-size: var(--et-text-body); font-weight: var(--et-weight-display); overflow: hidden; flex: none; }
[data-eterna-access-root] .ea-avatar img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
[data-eterna-access-root] .ea-table-wrap { width: 100%; overflow-x: auto; }
[data-eterna-access-root] table.ea-table { width: 100%; border-collapse: collapse; font-size: var(--et-text-caption); margin-top: var(--et-space-2); }
[data-eterna-access-root] .ea-table th, [data-eterna-access-root] .ea-table td { padding: 9px 10px; text-align: left; border-bottom: 1px solid var(--et-border-soft); vertical-align: middle; }
[data-eterna-access-root] .ea-table th { color: var(--et-muted); font-weight: var(--et-weight-display); white-space: nowrap; }
/* v4 §6:徽标/标签 = pill 圆角 + 12px + 24 高 */
[data-eterna-access-root] .ea-tag { font-size: var(--et-text-meta); line-height: 20px; padding: 2px 10px; border-radius: var(--et-radius-pill); background: var(--et-surface-2); color: var(--et-muted); }
[data-eterna-access-root] .ea-tag.brand { color: var(--et-accent); background: var(--et-accent-soft); }
[data-eterna-access-root] .ea-tag.red { color: var(--et-danger); background: var(--et-danger-soft); }
[data-eterna-access-root] .ea-dangerclick { color: var(--et-danger); cursor: pointer; background: none; border: 0; padding: 4px 8px; margin-left: -8px; font-size: var(--et-text-caption); min-height: 40px; }
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-dangerclick:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; } }
[data-eterna-access-root] .ea-dangerclick:disabled { color: var(--et-muted); cursor: wait; }
[data-eterna-access-root] .ea-dangerclick:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }

/* —— 设置分区列表(我的插件/消息与审批/审批队列) —— */
[data-eterna-access-root] .ea-section { display: flex; flex-direction: column; gap: 12px; }
[data-eterna-access-root] .ea-section h3 { margin: 0; font-size: var(--et-text-body); font-weight: var(--et-weight-display); }
[data-eterna-access-root] .ea-section h4 { margin: 8px 0 4px; font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg-2); }
[data-eterna-access-root] .ea-list { display: flex; flex-direction: column; border-top: 1px solid var(--et-border-soft); }
/* v4 §6:列表行 min-height 56,纵向 space-4 */
[data-eterna-access-root] .ea-list .ea-row { padding: var(--et-space-4) 0; min-height: 56px; border-bottom: 1px solid var(--et-border-soft); align-items: center; }
[data-eterna-access-root] .ea-row-title { flex: 1 1 180px; font-size: var(--et-text-body); font-weight: var(--et-weight-emphasis); line-height: var(--et-leading-snug); color: var(--et-fg); }
[data-eterna-access-root] .ea-row-meta { font-size: var(--et-text-meta); color: var(--et-muted); }
[data-eterna-access-root] .ea-row-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-left: auto; }

/* —— 插件页签(与原生插件页同构的卡片形态) —— */
[data-eterna-access-root] .ea-group { display: flex; flex-direction: column; gap: 8px; }
[data-eterna-access-root] .ea-group + .ea-group { margin-top: var(--et-space-8); }
[data-eterna-access-root] .ea-group-head { display: flex; align-items: center; gap: 8px; }
[data-eterna-access-root] .ea-group-title { flex: 1; margin: 0; font-size: var(--et-text-body); font-weight: var(--et-weight-display); line-height: var(--et-leading-snug); }
[data-eterna-access-root] .ea-group-hint { flex: none; font-size: var(--et-text-meta); color: var(--et-muted); }
[data-eterna-access-root] .ea-cards { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--et-border-soft); }
[data-eterna-access-root] .ea-pcard { border-radius: var(--et-radius-md); margin: 0; min-width: 0; border-bottom: 1px solid var(--et-border-soft); }
[data-eterna-access-root] .ea-pcard:last-child { border-bottom: 0; }
@media (hover: hover) and (pointer: fine) {
  [data-eterna-access-root] .ea-pcard.ea-act:hover { background: var(--et-surface-2); }
  [data-eterna-access-root] .ea-pcard.ea-act:active { background: color-mix(in oklab, var(--et-surface-2), var(--et-fg) 4%); }
}
[data-eterna-access-root] .ea-phead { display: flex; align-items: center; gap: 14px; padding: 12px 4px; }
[data-eterna-access-root] .ea-picon { display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 48px; height: 48px; border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  color: var(--et-fg-2); background: var(--et-bg); }
[data-eterna-access-root] .ea-picon > span { display: inline-flex; line-height: 0; }
[data-eterna-access-root] .ea-pmain { display: flex; flex-direction: column; flex: 1; gap: 3px; min-width: 0; }
[data-eterna-access-root] .ea-ptitle-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
[data-eterna-access-root] .ea-ptitle { font-size: var(--et-text-body); font-weight: var(--et-weight-emphasis); line-height: var(--et-leading-snug); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 可点标题(2026-12-01 详情页):形态与 ea-ptitle 一致,只是把 span 换成 button
   ——不新增视觉层级,只加可点语义与 focus 光圈。 */
[data-eterna-access-root] .ea-ptitle-btn {
  border: 0; padding: 0; margin: 0; background: none; text-align: start;
  font-family: var(--et-font-body); font-size: var(--et-text-body); font-weight: var(--et-weight-emphasis);
  line-height: var(--et-leading-snug); color: inherit; cursor: pointer;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-ptitle-btn:hover { color: var(--et-accent); } }
[data-eterna-access-root] .ea-ptitle-btn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-xs); }
/* manifest 图标(个人/共享插件):48px 框内 36px 位图,与线稿图标同视觉份量。 */
[data-eterna-access-root] .ea-picon-img { display: block; width: 36px; height: 36px; object-fit: contain; }
[data-eterna-access-root] .ea-pdesc { color: var(--et-muted); font-size: var(--et-text-caption); line-height: var(--et-leading-body);
  display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
[data-eterna-access-root] .ea-pend { display: inline-flex; align-items: center; gap: 12px; flex: none; position: relative; z-index: 1; }
[data-eterna-access-root] .ea-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px;
  border: 0; border-radius: var(--et-radius-pill); background: var(--et-border); cursor: pointer; }
[data-eterna-access-root] .ea-switch[aria-checked="true"] { background: var(--et-accent-fill); }
[data-eterna-access-root] .ea-switch:disabled { cursor: default; opacity: .5; }
[data-eterna-access-root] .ea-switch::after { content: ""; position: absolute; inset: -8px; }
[data-eterna-access-root] .ea-switch .ea-thumb { display: block; width: 16px; height: 16px; border-radius: 50%;
  background: var(--et-accent-on); transition: transform var(--et-motion-fast) var(--et-ease); }
[data-eterna-access-root] .ea-switch[aria-checked="true"] .ea-thumb { transform: translate(16px); }
[data-eterna-access-root] .ea-switch:focus-visible, [data-eterna-access-root] .ea-del:focus-visible {
  outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-sm); }
[data-eterna-access-root] .ea-del { min-height: 36px; padding: 0 10px; border: 0; border-radius: var(--et-radius-sm);
  background: none; color: var(--et-muted); font-size: var(--et-text-caption); cursor: pointer; }
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-del:hover { color: var(--et-danger); background: var(--et-danger-soft); } }
[data-eterna-access-root] .ea-del.ea-armed { background: var(--et-danger-soft); color: var(--et-danger); font-weight: var(--et-weight-display); }
/* 卡片说明行内的三级文字动作(低频、非主路径;与 ea-del 同为裸文字按钮,
   但用中性色并带下划线提示可点,不占行尾动作预算)。 */
[data-eterna-access-root] .ea-textbtn {
  border: 0; padding: 0; min-height: 24px; background: none; cursor: pointer;
  color: var(--et-muted); font-family: var(--et-font-body); font-size: var(--et-text-meta);
  text-decoration: underline; text-underline-offset: 3px;
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-textbtn:hover:not(:disabled) { color: var(--et-fg); } }
[data-eterna-access-root] .ea-textbtn:disabled { opacity: .5; cursor: not-allowed; }
[data-eterna-access-root] .ea-textbtn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-sm); }
[data-eterna-access-root] .ea-pill { display: inline-flex; align-items: center; border-radius: var(--et-radius-pill); padding: 2px 10px;
  font-size: var(--et-text-meta); line-height: var(--et-leading-snug); font-weight: var(--et-weight-emphasis); white-space: nowrap; }
[data-eterna-access-root] .ea-pill.danger { background: var(--et-danger-soft); color: var(--et-danger); }
[data-eterna-access-root] .ea-pill.warn { background: color-mix(in oklab, var(--et-warn), transparent 88%); color: var(--et-warn); }
[data-eterna-access-root] .ea-pill.neutral { background: var(--et-surface-2); color: var(--et-muted); }

/* ===== 插件详情(2026-12-01):原地替换列表 + 返回面包屑 =====
   与上游 bundle 详情页同构的阅读层级,但全部走 --et-* 令牌。
   圆角只用阶梯值:外层卡 22、内层块 16(同心弧:22 − 内距 6 = 16)。 */
[data-eterna-access-root] .ea-detail {
  display: flex; flex-direction: column; gap: var(--et-space-4);
  padding: var(--et-space-6); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg); background: var(--et-bg);
}
[data-eterna-access-root] .ea-detail-crumb {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 6px;
  border: 0; padding: 4px 8px 4px 4px; margin-inline-start: -4px; background: none;
  border-radius: var(--et-radius-xs); color: var(--et-muted); cursor: pointer;
  font-family: var(--et-font-body); font-size: var(--et-text-caption);
}
[data-eterna-access-root] .ea-detail-crumb > span:first-child { font-size: var(--et-text-body); line-height: 1; }
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-detail-crumb:hover { color: var(--et-fg); background: var(--et-surface-2); } }
[data-eterna-access-root] .ea-detail-crumb:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
[data-eterna-access-root] .ea-detail-head { display: flex; align-items: flex-start; gap: 14px; }
[data-eterna-access-root] .ea-detail-main { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
[data-eterna-access-root] .ea-detail-title {
  margin: 0; font-size: var(--et-text-lead); font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug); color: var(--et-fg);
}
[data-eterna-access-root] .ea-detail-desc { margin: 0; color: var(--et-muted); font-size: var(--et-text-caption); line-height: var(--et-leading-body); }
[data-eterna-access-root] .ea-detail-origin { margin: 0; color: var(--et-muted); font-size: var(--et-text-meta); line-height: var(--et-leading-body); }

/* 正文:散文宽度受控(≤68 字符近似),标题层级靠字号/字重而非字面色。
   正文一律 400(--et-weight-body);500 只给小节标题做强调查(≤3 处/屏)。 */
[data-eterna-access-root] .ea-md { display: flex; flex-direction: column; gap: var(--et-space-3); max-width: 68ch; }
[data-eterna-access-root] .ea-md-p { margin: 0; font-size: var(--et-text-caption); font-weight: var(--et-weight-body);
  line-height: var(--et-leading-body); color: var(--et-fg-2); }
[data-eterna-access-root] .ea-md-h { margin: var(--et-space-3) 0 0; font-weight: var(--et-weight-emphasis);
  line-height: var(--et-leading-snug); color: var(--et-fg); }
[data-eterna-access-root] .ea-md-h:first-child { margin-top: 0; }
/* 三档标题都给显式字号:漏一档就吃 UA 默认(1.17em + 700 字重),既跳出令牌阶梯,
   又让正文里的同名标题压过详情页标题(2026-12-01 实测个人插件详情页)。 */
[data-eterna-access-root] h3.ea-md-h { font-size: var(--et-text-lead); }
[data-eterna-access-root] h4.ea-md-h { font-size: var(--et-text-body); }
[data-eterna-access-root] h5.ea-md-h { font-size: var(--et-text-caption); color: var(--et-fg-2); }
[data-eterna-access-root] .ea-md-list { margin: 0; padding-inline-start: 20px; display: flex; flex-direction: column; gap: 4px;
  font-size: var(--et-text-caption); font-weight: var(--et-weight-body); line-height: var(--et-leading-body); color: var(--et-fg-2); }
[data-eterna-access-root] .ea-md-code { margin: 0; padding: var(--et-space-3); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2); overflow-x: auto; font-size: var(--et-text-meta); line-height: var(--et-leading-body); }
[data-eterna-access-root] .ea-md code { font-family: var(--et-font-mono, ui-monospace, monospace); font-size: .92em;
  padding: 1px 5px; border-radius: var(--et-radius-xs); background: var(--et-surface-2); color: var(--et-fg); }
[data-eterna-access-root] .ea-md-code > code { padding: 0; background: none; }
[data-eterna-access-root] .ea-md strong { font-weight: var(--et-weight-emphasis); color: var(--et-fg); }

@media (prefers-reduced-motion: reduce) {
  [data-eterna-access-root] .ea-switch .ea-thumb,
  [data-eterna-access-root] .ea-btn,
  [data-eterna-access-root] .ea-textbtn,
  [data-eterna-access-root] .ea-ptitle-btn,
  [data-eterna-access-root] .ea-detail-crumb,
  [data-eterna-access-root] input.ea-input,
  [data-eterna-access-root] select.ea-input { transition: none; }
}
@media (max-width: 760px) {
  [data-eterna-access-root] .ea-grid { grid-template-columns: 1fr; }
  [data-eterna-access-root] .ea-phead { gap: 10px; padding: 12px 0; }
  [data-eterna-access-root] .ea-ptitle, [data-eterna-access-root] .ea-ptitle-btn { white-space: normal; }
  /* 详情页窄屏:标题行与行尾动作换行排列(位置规则不变,只有形态收缩)。 */
  [data-eterna-access-root] .ea-detail { padding: var(--et-space-4); }
  [data-eterna-access-root] .ea-detail-head { flex-wrap: wrap; }
  [data-eterna-access-root] .ea-detail-head > .ea-pend { flex: 1 1 100%; justify-content: flex-end; }
  [data-eterna-access-root] .ea-md { max-width: none; }
  [data-eterna-access-root] .ea-row-actions { width: 100%; margin-left: 0; }
  /* 装载徽标含「含界面/界面已加载」后变长:窄屏独占一行,避免被视口裁掉。 */
  [data-eterna-access-root] .ea-row-meta { flex: 1 1 100%; min-width: 0; }
  [data-eterna-access-root] .ea-table { min-width: 560px; }
  /* 「我的插件」卡片的说明行较长(pluginId + 装载状态 + 转内置):窄屏整行下移,
     行尾动作仍留在一行,不被挤成多条碎片。 */
  [data-eterna-access-root] .ea-skill-meta { flex: 1 1 100%; }
}

/* —— 插件页只读态(T6.2,2026-11-24:非 admin 全员可见只读;真正边界在服务端 403)——
   选择器与 plugin-page-guard.ts 的 WRITE_CONTROLS 同口径:上游 ui-primitives
   的 Switch/Button 无稳定 class(哈希随构建变),只能按语义面(role=switch +
   固定 aria-label)定位。写控件置灰并摘掉指针事件;「刷新」是读操作,不在此列。
   2026-11-30:「我的插件」页签的本人控件带 data-eterna-personal-control 豁免
   (:not() 与守卫选择器逐字对应),否则个人层启停开关会被一起置灰。 */
html[data-eterna-access-role="member"] [data-plugin-panel] button[role="switch"]:not([data-eterna-personal-control]),
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="添加插件"]:not([data-eterna-personal-control]),
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="选择添加插件方式"]:not([data-eterna-personal-control]),
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="卸载 "]:not([data-eterna-personal-control]),
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="更新 "]:not([data-eterna-personal-control]) {
  opacity: .45;
  cursor: not-allowed;
  pointer-events: none;
}
/* 焦点环一并去掉:置灰控件仍可被 Tab 到达(disabled 属性不归我们管),但不应给出
   「可操作」的视觉反馈。 */
html[data-eterna-access-role="member"] [data-plugin-panel] button[role="switch"]:not([data-eterna-personal-control]):focus-visible,
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="添加插件"]:not([data-eterna-personal-control]):focus-visible,
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="选择添加插件方式"]:not([data-eterna-personal-control]):focus-visible,
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="卸载 "]:not([data-eterna-personal-control]):focus-visible,
html[data-eterna-access-role="member"] [data-plugin-panel] button[aria-label^="更新 "]:not([data-eterna-personal-control]):focus-visible {
  outline: none;
  box-shadow: none;
}

@media (hover: hover) and (pointer: fine) {
  /* 工作区行「+ 新建会话」常驻(2026-11-12 用户反馈:hover-only 发现性差=「不见了」;
     上游 Rows.tsx 的 rowActions 由 CSS hover 显隐,access 全局样式强制可见) */
  [data-row-key^="workspace:"] button[aria-label*="新建会话"] {
    opacity: 1 !important;
    visibility: visible !important;
    pointer-events: auto !important;
  }
}

/* 思考强度滑杆(2026-11-12,ZCode composer-thought-slider 同构):
   原生 range 透明叠加在可视轨道上——track/thumb 全透,确保首尾档位与
   点击/拖动坐标对齐;交互事件由组件层 stopPropagation。 */
.et-thought-slider {
  position: relative;
  height: 32px;
}
.et-thought-slider[data-disabled="true"] {
  opacity: 0.5;
}
.et-thought-slider:has(input:focus-visible) {
  outline: 2px solid var(--et-accent-soft);
  outline-offset: 2px;
}
.et-thought-range {
  position: absolute;
  inset: 0;
  margin: 0;
  width: 100%;
  height: 32px;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  outline: none;
}
.et-thought-range[aria-disabled="true"] {
  cursor: default;
}
.et-thought-range::-webkit-slider-runnable-track {
  height: 32px;
  background: transparent;
}
.et-thought-range::-webkit-slider-thumb {
  appearance: none;
  -webkit-appearance: none;
  width: 28px;
  height: 28px;
  margin-top: 2px;
  border: 0;
  border-radius: 50%;
  background: transparent;
}
.et-thought-range::-moz-range-track {
  height: 32px;
  background: transparent;
}
.et-thought-range::-moz-range-thumb {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 50%;
  background: transparent;
}
.et-thought-range::-moz-range-progress {
  background: transparent;
}

/* max 档气泡流动(ZCode composer-thought-bubbles 同构,白色小圆自右向左漂) */
.et-thought-bubble {
  opacity: 0;
  animation: et-thought-bubble-flow linear infinite;
}
@keyframes et-thought-bubble-flow {
  0% { transform: translateX(104%); opacity: 0; }
  15%, 80% { opacity: 0.4; }
  100% { transform: translateX(-4%); opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .et-thought-slider * {
    transition: none !important;
  }
  .et-thought-bubble {
    animation: none !important;
    opacity: 0 !important;
  }
}

/* 模型菜单搜索框(2026-11-23):菜单根挂 document.body,故全局类名。
   胶囊描边 + 放大镜前缀;聚焦=描边转强调色 + 统一 3px 光环(frontend-style §3)。
   输入本体零边框(视觉由外层容器承担),占位符用 --et-meta。 */
.ea-model-search {
  transition: border-color var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ea-model-search:hover { border-color: var(--et-fg-2); } }
.ea-model-search:focus-within {
  border-color: var(--et-accent);
  box-shadow: var(--et-focus-ring);
}
.ea-model-search .ea-model-search-input {
  appearance: none;
  -webkit-appearance: none;
}
.ea-model-search .ea-model-search-input::placeholder { color: var(--et-meta); }
.ea-model-search .ea-model-search-input:focus { outline: none; }
/* 原生 search 清除按钮隐藏:自绘清除按钮(.ea-model-search-clear)可访问名称、
   可键盘操作,且无需在深色主题下反色原生字形。 */
.ea-model-search .ea-model-search-input::-webkit-search-cancel-button {
  appearance: none;
  -webkit-appearance: none;
  display: none;
}
.ea-model-search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--et-radius-pill);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { .ea-model-search-clear:hover { background: var(--et-surface); color: var(--et-fg); } }
.ea-model-search-clear:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
}
@media (prefers-reduced-motion: reduce) {
  .ea-model-search { transition: none; }
}

/* 模型菜单思考偏置行(2026-11-18 V2):chip 显示本会话有效偏置 + 「重置」两击确认。
   菜单根挂在 document.body(不在 [data-eterna-access-root] 内),故全局类名;
   全 --et-* 令牌,深浅主题经桥接自动跟随。 */
.ea-bias-chip {
  flex-shrink: 0;
  font-size: var(--et-text-meta);
  line-height: 20px;
  font-weight: var(--et-weight-emphasis);
  padding: 1px 10px;
  border-radius: var(--et-radius-pill);
  border: 1px solid var(--et-border);
  background: var(--et-surface-2);
  color: var(--et-muted);
  white-space: nowrap;
}
/* 自动选档关闭时的可见说明(偏置此时不参与判档;不再只藏在 title 里)。 */
.ea-bias-hint { font-size: var(--et-text-meta); color: var(--et-muted); white-space: nowrap; }
/* 调深=偏高档(slider 高档侧 accent);调浅=偏低档(success) */
.ea-bias-chip[data-sign='up'] {
  background: var(--et-accent-soft);
  border-color: var(--et-accent);
  color: var(--et-accent);
}
.ea-bias-chip[data-sign='down'] {
  background: color-mix(in oklab, var(--et-success), transparent 88%);
  border-color: var(--et-success);
  color: var(--et-success);
}
.ea-bias-reset {
  font: inherit;
  font-size: var(--et-text-caption);
  line-height: 20px;
  /* 触控目标 ≥36px(frontend-style.md);内联 padding 让按钮在偏置行里不显臃肿 */
  min-height: 36px;
  padding: 0 12px;
  display: inline-flex;
  align-items: center;
  border-radius: var(--et-radius-pill);
  border: 1px solid var(--et-border-soft);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ea-bias-reset:hover:not(:disabled) { color: var(--et-fg); border-color: var(--et-border); } }
.ea-bias-reset:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.ea-bias-reset:disabled { opacity: 0.6; cursor: default; }
.ea-bias-reset-armed { color: var(--et-danger); border-color: var(--et-danger); }
@media (hover: hover) and (pointer: fine) {
  /* armed 态必须压过 :hover(首击后鼠标仍停在按钮上,否则红色确认态被 hover 色盖掉) */
  .ea-bias-reset-armed:hover:not(:disabled) { color: var(--et-danger); border-color: var(--et-danger); }
}
.ea-bias-error { font-size: var(--et-text-meta); color: var(--et-danger); min-width: 0; }
@media (prefers-reduced-motion: reduce) {
  .ea-bias-reset { transition: none; }
}

/* ── 侧栏底部账户入口与账户菜单(原型:头像+昵称入口,菜单向上展开) ── */
[data-eterna-account-root] {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
}
[data-eterna-account-root], [data-eterna-account-root] * { box-sizing: border-box; }
[data-eterna-account-root] .ea-account-trigger {
  flex: 1;
  min-width: 0;
  height: 36px;
  margin: 0;
  padding: 4px 8px 4px 4px;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid transparent;
  border-radius: var(--et-radius-sm);
  background: transparent;
  color: var(--et-fg);
  font: inherit;
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-emphasis);
  line-height: var(--et-leading-snug);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-account-root] .ea-account-trigger:hover { background: var(--et-surface-2); } }
[data-eterna-account-root][data-wide="false"] { flex: none; justify-content: center; }
[data-eterna-account-root][data-wide="false"] .ea-account-trigger {
  flex: none;
  width: 36px;
  padding: 0;
  justify-content: center;
}
[data-eterna-account-root] .ea-account-trigger:focus-visible,
[data-eterna-account-root] .ea-account-gear:focus-visible {
  outline: none;
  border-color: var(--et-accent);
  box-shadow: var(--et-focus-ring);
}
[data-eterna-account-root] .ea-account-name {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
[data-eterna-account-root] .ea-account-gear {
  flex: none;
  width: 32px;
  height: 32px;
  margin: 0;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  border-radius: var(--et-radius-sm);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
  transition: background-color var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-account-root] .ea-account-gear:hover { background: var(--et-surface-2); color: var(--et-fg); } }
[data-eterna-account-root] .ea-account-avatar {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: var(--et-radius-pill);
  background: var(--et-surface-2);
  color: var(--et-fg-2);
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-display);
  line-height: 1;
}
[data-eterna-account-root] .ea-account-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
[data-eterna-account-root] .ea-account-avatar--large { font-size: var(--et-text-body); }

.ea-account-menu {
  position: fixed;
  /* v4 §7a.5:锚定弹层 = 100。原先用"最大值"压过一切,会让账户菜单盖住
     设置弹窗(1000)与宿主 toast(1100)——那是层级语义错误,不是保险。 */
  z-index: 100;
  max-height: calc(100dvh - 24px);
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface);
  color: var(--et-fg);
  box-shadow: var(--et-shadow-raised);
  font-family: var(--et-font-body);
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-body);
  line-height: var(--et-leading-body);
  text-align: left;
  overscroll-behavior: contain;
}
.ea-account-menu, .ea-account-menu * { box-sizing: border-box; }
.ea-account-menu .ea-account-id {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 8px 10px;
}
.ea-account-menu .ea-account-id-block { min-width: 0; flex: 1; display: grid; gap: 2px; }
.ea-account-menu .ea-account-name-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ea-account-menu .ea-account-full-name {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--et-text-body);
  font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug);
}
.ea-account-menu .ea-account-pill {
  flex: none;
  padding: 0 6px;
  border-radius: var(--et-radius-sm);
  background: var(--et-accent-soft);
  color: var(--et-accent);
  font-size: var(--et-text-meta);
  font-weight: var(--et-weight-emphasis);
  line-height: 18px;
}
.ea-account-menu .ea-account-id-row { display: flex; align-items: center; gap: 4px; min-width: 0; }
.ea-account-menu .ea-account-id-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--et-muted);
  font-size: var(--et-text-meta);
  font-variant-numeric: tabular-nums;
}
.ea-account-menu .ea-account-copy {
  flex: none;
  width: 24px;
  height: 24px;
  margin: 0;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--et-radius-sm);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-copy:hover { background: var(--et-surface-2); color: var(--et-fg); } }
.ea-account-menu .ea-account-copy:focus-visible,
.ea-account-menu .ea-account-item:focus-visible,
.ea-account-menu .ea-account-subitem:focus-visible,
.ea-account-menu .ea-account-btn:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
}
.ea-account-menu .ea-account-copy:disabled { opacity: 0.5; cursor: default; }
.ea-account-menu .ea-account-divider {
  height: 1px;
  margin: 4px 2px;
  background: var(--et-border-soft);
}
.ea-account-menu .ea-account-item {
  width: 100%;
  min-height: 38px;
  margin: 0;
  padding: 8px 10px;
  display: flex;
  align-items: center;
  gap: 10px;
  border: 0;
  border-radius: var(--et-radius-sm);
  background: transparent;
  color: var(--et-fg);
  font: inherit;
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-body);
  line-height: var(--et-leading-snug);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-item:hover { background: var(--et-surface-2); } }
.ea-account-menu .ea-account-item > svg { flex: none; color: var(--et-muted); }
.ea-account-menu .ea-account-item > span { min-width: 0; flex: 1; }
.ea-account-menu .ea-account-chev { margin-left: auto; transition: transform var(--et-motion-fast) var(--et-ease); }
.ea-account-menu .ea-account-item[aria-expanded="true"] .ea-account-chev { transform: rotate(90deg); }
.ea-account-menu .ea-account-item--danger { color: var(--et-danger); }
.ea-account-menu .ea-account-item--danger > svg { color: var(--et-danger); }
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-item--danger:hover { background: var(--et-danger-soft); color: var(--et-danger); } }
.ea-account-menu .ea-account-sub { display: grid; gap: 2px; margin: 2px 0 4px 30px; }
.ea-account-menu .ea-account-subitem {
  min-height: 34px;
  margin: 0;
  padding: 6px 8px;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 0;
  border-radius: var(--et-radius-sm);
  background: transparent;
  color: var(--et-fg-2);
  font: inherit;
  font-size: var(--et-text-caption);
  line-height: var(--et-leading-snug);
  text-align: left;
  cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-subitem:hover { background: var(--et-surface-2); } }
.ea-account-menu .ea-account-subitem > span { min-width: 0; flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ea-account-menu .ea-account-subitem > svg { flex: none; color: var(--et-accent); }
.ea-account-menu .ea-account-subitem[aria-checked="true"] { color: var(--et-fg); font-weight: var(--et-weight-emphasis); }
.ea-account-menu .ea-account-confirm { padding: 12px 12px 10px; }
.ea-account-menu .ea-account-confirm-title { margin: 0 0 6px; font-size: var(--et-text-body); font-weight: var(--et-weight-display); }
.ea-account-menu .ea-account-confirm-text { margin: 0 0 var(--et-space-4); color: var(--et-muted); font-size: var(--et-text-caption); line-height: var(--et-leading-body); }
.ea-account-menu .ea-account-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
.ea-account-menu .ea-account-btn {
  min-height: 34px;
  margin: 0;
  padding: 6px 12px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  color: var(--et-fg);
  font: inherit;
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-emphasis);
  cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-btn:hover { background: var(--et-surface-2); } }
.ea-account-menu .ea-account-btn--danger {
  border-color: var(--et-danger);
  background: transparent;
  color: var(--et-danger);
}
@media (hover: hover) and (pointer: fine) { .ea-account-menu .ea-account-btn--danger:hover { background: var(--et-danger-soft); } }
.ea-account-menu .ea-account-btn:disabled { opacity: 0.6; cursor: default; }
@media (prefers-reduced-motion: reduce) {
  [data-eterna-account-root] .ea-account-trigger,
  [data-eterna-account-root] .ea-account-gear,
  .ea-account-menu .ea-account-item,
  .ea-account-menu .ea-account-chev {
    transition: none;
  }
}

/* ── 工具审批卡(2026-11-13):治理 ask 的 web 可见面,替代上游缺席的审批 UI ──
   v4(2026-11-19):叠层位置改由 conversation.input.overlay 席位 + .et-decision-layer
   决定(贴输入卡顶边,z=200);此处只保留卡片内文字样式,不再有 fixed/overlay。
   卡片外壳与动作按钮用 @eterna/ui 的 .et-decision-card / .et-btn。 */
[data-eterna-access-root] .eap-reason,
[data-eterna-ui] .eap-reason {
  margin: 0;
  font-size: var(--et-text-caption);
  color: var(--et-muted);
}
[data-eterna-ui] .eap-reason code { word-break: break-all; }
[data-eterna-ui] .eap-meta { margin: 0; font-size: var(--et-text-meta); color: var(--et-meta); }

/* ── 提问卡(v2 2026-11-25):ask_user_question 的 web 可见面。上游前端卡片组件在
   mux 换血后收不到 waterfall(网关只发 owner peer),本卡=宿主提问桥的浏览器半边。
   与审批卡同层叠放,但语义色用 accent 而非 warn。
   v2 根因:旧卡没有高度上限,题一多就从输入卡顶边往上顶穿视口——顶部题目被裁掉,
   且卡片自身不可滚动(用户实测「太多题,直接看不见」)。现在:卡片定高(上限=
   决策层量测的 --decision-avail),头部/底部固定,题区 .eq-body 是唯一滚动轴,
   边缘渐隐 + 「共 N 题 · 已答 K/N」明示还有多少题没看。 ── */
[data-eterna-ui] .eq-head {
  flex: none;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--et-space-3);
  flex-wrap: wrap;
  padding: 18px var(--et-space-5) 10px;
}
[data-eterna-ui] .eq-head-main {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 auto;
}
[data-eterna-ui] .eq-title {
  margin: 0;
  font-size: var(--et-text-body);
  font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug);
}
[data-eterna-ui] .eq-count {
  margin: 1px 0 0;
  flex: none;
  font-size: var(--et-text-meta);
  color: var(--et-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
/* 题区定高 + 唯一滚动轴:头部/底部不随题滚走;上下渐隐只在真有被遮内容时出现。 */
[data-eterna-ui] .eq-body-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
}
[data-eterna-ui] .eq-body-wrap::before,
[data-eterna-ui] .eq-body-wrap::after {
  content: '';
  position: absolute;
  inset-inline: 0;
  height: 28px;
  pointer-events: none;
  opacity: 0;
  z-index: 1;
  transition: opacity var(--et-motion-fast) var(--et-ease);
}
[data-eterna-ui] .eq-body-wrap::before {
  inset-block-start: 0;
  background: linear-gradient(to bottom, var(--et-surface), transparent);
}
[data-eterna-ui] .eq-body-wrap::after {
  inset-block-end: 0;
  background: linear-gradient(to top, var(--et-surface), transparent);
}
[data-eterna-ui] .eq-body-wrap[data-edge~='top']::before,
[data-eterna-ui] .eq-body-wrap[data-edge~='bottom']::after { opacity: 1; }
[data-eterna-ui] .eq-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: var(--et-space-5);
  padding: 4px var(--et-space-5) 10px;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in oklab, var(--et-fg) 22%, transparent) transparent;
}
[data-eterna-ui] .eq-body::-webkit-scrollbar { width: 10px; }
[data-eterna-ui] .eq-body::-webkit-scrollbar-track { background: transparent; }
[data-eterna-ui] .eq-body::-webkit-scrollbar-thumb {
  border: 3px solid transparent;
  border-radius: var(--et-radius-pill);
  background: color-mix(in oklab, var(--et-fg) 22%, transparent);
  background-clip: content-box;
}
@media (hover: hover) and (pointer: fine) {
  [data-eterna-ui] .eq-body::-webkit-scrollbar-thumb:hover {
    background: color-mix(in oklab, var(--et-fg) 36%, transparent);
    background-clip: content-box;
  }
}
[data-eterna-ui] .eq-field {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
}
[data-eterna-ui] .eq-qhead {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--et-space-2);
}
[data-eterna-ui] .eq-tag {
  color: var(--et-accent);
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-emphasis);
  white-space: nowrap;
}
[data-eterna-ui] .eq-question {
  color: var(--et-fg);
  font-size: var(--et-text-body);
  line-height: var(--et-leading-snug);
}
[data-eterna-ui] .eq-multi {
  padding: 1px 7px;
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-pill);
  color: var(--et-muted);
  font-size: var(--et-text-micro);
  line-height: 1.5;
  white-space: nowrap;
}
[data-eterna-ui] .eq-options {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
}
/* 选项 = 整行卡片(ZCode 形态):圆环 + 标题 + 说明;选中只染边框与浅底。 */
[data-eterna-ui] .eq-option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 14px;
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  cursor: pointer;
  transition: border-color var(--et-motion-fast) var(--et-ease), background-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-ui] .eq-option:hover { border-color: var(--et-accent); } }
@media (hover: hover) and (pointer: fine) { [data-eterna-ui] .eq-option:hover { border-color: color-mix(in oklab, var(--et-accent), transparent 55%); } }
[data-eterna-ui] .eq-option:focus-within { box-shadow: var(--et-focus-ring); }
[data-eterna-ui] .eq-option-on {
  border-color: var(--et-accent);
  background: var(--et-accent-soft);
}
/* 原生控件只留语义与焦点，视觉由 .eq-mark 自绘——深色 UA 会把未选中的
   radio 渲染成白实心，看起来像全部选中（2026-11-25 深色实测）。 */
[data-eterna-ui] .eq-option input {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}
[data-eterna-ui] .eq-mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-top: 2px;
  border: 1.5px solid color-mix(in oklab, var(--et-meta), transparent 30%);
  border-radius: var(--et-radius-pill);
  background: var(--et-surface);
  color: var(--et-accent-on);
  transition: border-color var(--et-motion-fast) var(--et-ease), background-color var(--et-motion-fast) var(--et-ease);
}
[data-eterna-ui] .eq-option-on .eq-mark {
  border-color: var(--et-accent-fill);
  background: var(--et-accent-fill);
}
[data-eterna-ui] .eq-radio-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--et-radius-pill);
  background: var(--et-accent-on);
}
[data-eterna-ui] .eq-option-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
[data-eterna-ui] .eq-option-label {
  font-size: var(--et-text-body);
  line-height: 1.5;
  color: var(--et-fg);
}
[data-eterna-ui] .eq-option-desc {
  font-size: var(--et-text-caption);
  line-height: 1.55;
  color: var(--et-muted);
}
/* 「其他」输入沿用 .et-input 的 v4 输入契约(surface-3 凹槽 + sm 圆角 + 40 高)。 */
[data-eterna-ui] .eq-custom { width: 100%; }
[data-eterna-ui] .eq-error {
  flex: none;
  margin: 0;
  padding: 0 var(--et-space-5) var(--et-space-2);
  font-size: var(--et-text-caption);
  color: var(--et-danger);
}
[data-eterna-ui] .eq-foot {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px var(--et-space-5) 12px;
  border-top: 1px solid var(--et-border-soft);
}
[data-eterna-ui] .eq-meta { margin: 0; font-size: var(--et-text-caption); color: var(--et-muted); }
/* 底栏三段：跳过（左）— 题号步进器（中）— 提交（右） */
[data-eterna-ui] .eq-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-space-2);
  flex-wrap: wrap;
  width: 100%;
  margin: 0;
}
[data-eterna-ui] .eq-stepper {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  min-width: 0;
}
[data-eterna-ui] .eq-nav { width: 32px; padding: 0; flex: none; color: var(--et-fg-2); }
[data-eterna-ui] .eq-nav-flip { transform: rotate(180deg); }
[data-eterna-ui] .eq-step {
  font-size: var(--et-text-caption);
  color: var(--et-fg-2);
  font-weight: var(--et-weight-emphasis);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
/* 读屏播报用（切题时更新）；视觉不可见 */
[data-eterna-ui] .eq-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 760px) {
  [data-eterna-ui] .eq-head { padding: 16px 14px 8px; }
  [data-eterna-ui] .eq-body { padding: 2px 14px 8px; }
  [data-eterna-ui] .eq-foot { padding: 10px 14px 12px; }
  [data-eterna-ui] .eq-option { padding: 10px 12px; }
}
@media (prefers-reduced-motion: reduce) {
  [data-eterna-ui] .eq-option,
  [data-eterna-ui] .eq-mark,
  [data-eterna-ui] .eq-body-wrap::before,
  [data-eterna-ui] .eq-body-wrap::after { transition: none; }
}
/* 思考强度反馈按钮(2026-11-18 V2):挂 assistant 动作条,不在 access root 内,
   故不加 [data-eterna-access-root] 前缀;令牌桥接后深浅主题自动跟随。 */
.ea-think-feedback { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: 4px; }
.ea-think-feedback .ea-think-btn {
  font: inherit;
  font-size: var(--et-text-meta);
  line-height: var(--et-leading-snug);
  padding: 2px 8px;
  color: var(--et-muted);
  background: transparent;
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-pill);
  cursor: pointer;
  transition: color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ea-think-feedback .ea-think-btn:hover:not(:disabled) { color: var(--et-fg); border-color: var(--et-border); } }
.ea-think-feedback .ea-think-btn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.ea-think-feedback .ea-think-btn:disabled { opacity: 0.6; cursor: default; }
.ea-think-feedback .ea-think-btn[data-done='true'] { color: var(--et-success); border-color: var(--et-success); }
.ea-think-feedback .ea-think-error { font-size: var(--et-text-meta); color: var(--et-danger); }
@media (prefers-reduced-motion: reduce) {
  .ea-think-feedback .ea-think-btn { transition: none; }
}

/* —— MCP 服务器分区(T28):页签 + 内联表单 + 行卡 ——
   v4:所有颜色/字号/圆角/间距只取 --et-*;断点只用 760/640;
   页签选中态用前景色而非 accent(强调色预算 ≤2/屏)。 */
[data-eterna-access-root] :is(.ea-mcp-tabs, .ea-tabs) {
  display: flex;
  gap: var(--et-space-1);
  border-bottom: 1px solid var(--et-border-soft);
  overflow-x: auto;
}
[data-eterna-access-root] :is(.ea-mcp-tab, .ea-tab) {
  flex: none;
  min-height: 40px;
  margin: 0;
  padding: 0 var(--et-space-3);
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--et-muted);
  font-family: var(--et-font-body);
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-body);
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] .ea-mcp-tab:hover { color: var(--et-fg); } }
/* 合并冲突残片(3822970e,2026-11-30):这里曾留下一条只剩选择器的空壳规则
   .ea-mcp-tab[data-active=true] + 左花括号——它自己没闭合,后面的 @media 与
   :is(.ea-mcp-tab, .ea-tab)[data-active=true] 全被当成 CSS 嵌套吞了进去,
   并一路吞掉本文件后面所有规则(实测 CSSOM 到 ea-mcp-tab 就断,.ern-* 公告
   弹窗整族不生效:390 下变成 5544px 高的无样式长条,关不掉)。删掉空壳即可,
   它的意图已被下方 :is() 超集规则完整覆盖。 */
@media (hover: hover) and (pointer: fine) { [data-eterna-access-root] :is(.ea-mcp-tab, .ea-tab):hover { color: var(--et-fg); } }
[data-eterna-access-root] :is(.ea-mcp-tab, .ea-tab)[data-active="true"] {
  color: var(--et-fg);
  border-bottom-color: var(--et-fg);
  font-weight: var(--et-weight-emphasis);
}
[data-eterna-access-root] :is(.ea-mcp-tab, .ea-tab):focus-visible {
  outline: none;
  border-radius: var(--et-radius-sm);
  box-shadow: var(--et-focus-ring);
}
[data-eterna-access-root] .ea-mcp-panel { display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0; }
[data-eterna-access-root] .ea-mcp-card-title { margin: 0; font-size: var(--et-text-body); font-weight: var(--et-weight-display); }
[data-eterna-access-root] .ea-mcp-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--et-space-3);
}
[data-eterna-access-root] .ea-mcp-field { display: flex; flex-direction: column; min-width: 0; }
[data-eterna-access-root] .ea-mcp-field .ea-label { margin-top: 0; }
[data-eterna-access-root] .ea-mcp-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
  min-inline-size: 0;
}
[data-eterna-access-root] .ea-mcp-mono {
  font-family: var(--et-font-mono);
  font-size: var(--et-text-meta);
  color: var(--et-muted);
  overflow-wrap: anywhere;
}
[data-eterna-access-root] .ea-mcp-tags { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); }
/* 内联表单卡 = 一级卡片同材质(lg 圆角 + r1 + space-5 内距) */
[data-eterna-access-root] .ea-mcp-form {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-3);
  padding: var(--et-space-5);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface);
  box-shadow: var(--et-shadow-r1);
}
[data-eterna-access-root] .ea-mcp-header-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-access-root] .ea-mcp-header-row .ea-input { flex: 1 1 160px; }
[data-eterna-access-root] .ea-mcp-form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-access-root] .ea-mcp-probe {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
  padding-top: var(--et-space-3);
  border-top: 1px solid var(--et-border-soft);
}
[data-eterna-access-root] .ea-mcp-args { resize: vertical; min-height: 72px; font-family: var(--et-font-mono); }
/* 工具名/文件 chips:可换行,长名不撑破卡片 */
[data-eterna-access-root] .ea-chips { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); min-width: 0; }
[data-eterna-access-root] .ea-chips .ea-tag { max-width: 100%; overflow-wrap: anywhere; }
/* ===== 左侧入口整页(技能 / MCP 服务器):大标题 + 页签 + 卡片 =====
   与用量统计/工坊页同族:根自带页边距,不依赖宿主 shell 的 padding;
   断点只用 1100/640(gutter 24/16),与 v4 §6 一致。
   滚动职责在根:宿主 main 槽的 .centerCol 是 overflow:hidden(AppFrame
   不代滚),占位页必须自带滚动容器,否则内容超高被裁掉且滚动无效
   (2026-11-29 用户报障「技能市场无法滚动」)。height:100% + border-box
   落在根元素自身,与 prompt-studio 根同款:全局 * 规则不含根,漏
   border-box 会把 100% 宽 + 96px 横向 padding 推出宿主右缘。 */
[data-eterna-access-root].ea-page {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-4);
  padding: 48px 48px 96px;
  height: 100%;
  box-sizing: border-box;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
}
/* 定高滚动容器里 flex 子项默认 flex-shrink:1 会先被压缩再溢出:
   全部 flex:none 保持自然高度,由根滚动。 */
[data-eterna-access-root].ea-page > * { flex: none; }
[data-eterna-access-root].ea-page .ea-page-head { display: flex; flex-direction: column; gap: var(--et-space-2); }
[data-eterna-access-root].ea-page .ea-page-title {
  margin: 0;
  font-size: var(--et-text-h2);
  line-height: var(--et-leading-tight);
  font-weight: var(--et-weight-display);
  letter-spacing: var(--et-tracking-display);
  font-family: var(--et-font-display);
}
[data-eterna-access-root].ea-page .ea-page-desc {
  margin: 0;
  color: var(--et-muted);
  font-size: var(--et-text-caption);
  line-height: var(--et-leading-body);
}
@media (max-width: 1100px) {
  [data-eterna-access-root].ea-page { padding: 32px 24px 72px; }
}
@media (max-width: 640px) {
  [data-eterna-access-root].ea-page { padding: 24px 16px 64px; }
}
/* ===== 技能市场(2026-11-26):来源/搜索工具栏 + 结果卡片(复用 ea-pcard) ===== */
[data-eterna-access-root] .ea-market { display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0; }
[data-eterna-access-root] .ea-market-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-space-2);
  flex: 1 1 auto;
  min-width: 0;
}
[data-eterna-access-root] .ea-row select.ea-market-source { flex: 0 0 auto; width: 168px; min-width: 148px; max-width: 240px; }
[data-eterna-access-root] .ea-market-search { display: flex; align-items: center; gap: var(--et-space-2); flex: 1 1 260px; min-width: 0; }
[data-eterna-access-root] .ea-market-search .ea-input { flex: 1 1 auto; min-width: 0; }
[data-eterna-access-root] .ea-market-search .ea-btn { flex: 0 0 auto; white-space: nowrap; }
[data-eterna-access-root] .ea-market-summary {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
[data-eterna-access-root] .ea-market-sources { flex-direction: column; align-items: stretch; }
[data-eterna-access-root] .ea-market-source-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--et-space-1); }
[data-eterna-access-root] .ea-market-source-list li { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
[data-eterna-access-root] .ea-market-url { color: var(--et-muted); font-size: var(--et-text-meta); overflow-wrap: anywhere; max-width: 100%; }
[data-eterna-access-root] .ea-market-add { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); margin-top: var(--et-space-2); }
[data-eterna-access-root] .ea-market-add .ea-input { flex: 1 1 180px; min-width: 0; width: auto; }
/* 分页揭示行:进度居左、按钮跟排;列表尾随,不另起遮罩。 */
[data-eterna-access-root] .ea-market-more {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--et-space-3);
}
@media (max-width: 640px) {
  [data-eterna-access-root] .ea-market-controls { flex-direction: column; align-items: stretch; }
  [data-eterna-access-root] .ea-row select.ea-market-source { width: 100%; max-width: none; }
  [data-eterna-access-root] .ea-market-search { flex-basis: auto; }
  [data-eterna-access-root] .ea-market-add .ea-input { flex-basis: 100%; }
  /* 窄屏:市场卡片两个动作(安装/装到共享)整体下移一行,不挤压摘要 */
  [data-eterna-access-root] .ea-market .ea-phead { flex-wrap: wrap; }
  [data-eterna-access-root] .ea-market .ea-pend { flex: 1 1 100%; justify-content: flex-end; padding-top: var(--et-space-2); }
}
/* ===== 技能页(我的/共享):卡片复用 ea-pcard,编辑器/安装区只补本页壳 ===== */
[data-eterna-access-root] .ea-skill-panel { display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0; }
[data-eterna-access-root] .ea-skill-toolbar { gap: var(--et-space-3); }
[data-eterna-access-root] .ea-skill-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-access-root] .ea-skill-card-title { margin: 0; font-size: var(--et-text-body); font-weight: var(--et-weight-display); }
[data-eterna-access-root] .ea-skill-install {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-space-4);
  padding: var(--et-space-4) var(--et-space-5);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface-2);
}
[data-eterna-access-root] .ea-skill-install-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
[data-eterna-access-root] .ea-skill-form {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-3);
  padding: var(--et-space-5);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface);
  box-shadow: var(--et-shadow-r1);
}
[data-eterna-access-root] .ea-skill-field { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
[data-eterna-access-root] .ea-skill-field .ea-label { margin-top: 0; }
[data-eterna-access-root] .ea-skill-editor {
  box-sizing: border-box;
  width: 100%;
  min-height: 280px;
  max-height: 60vh;
  padding: var(--et-space-3);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-md);
  background: var(--et-surface-2);
  color: var(--et-fg);
  font-family: var(--et-font-mono);
  font-size: var(--et-text-meta);
  line-height: var(--et-leading-body);
  resize: vertical;
}
[data-eterna-access-root] .ea-skill-editor:focus-visible {
  outline: none;
  border-color: var(--et-accent);
  box-shadow: var(--et-focus-ring);
}
[data-eterna-access-root] .ea-skill-editor[readonly] { color: var(--et-muted); }
[data-eterna-access-root] .ea-skill-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--et-space-2) var(--et-space-4);
  padding: var(--et-space-2) var(--et-space-3);
  border-radius: var(--et-radius-md);
  background: var(--et-surface-2);
  color: var(--et-muted);
  font-size: var(--et-text-meta);
  line-height: var(--et-leading-body);
}
[data-eterna-access-root] .ea-skill-preview strong { color: var(--et-fg-2); font-weight: var(--et-weight-emphasis); }
[data-eterna-access-root] .ea-skill-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-space-1);
  color: var(--et-muted);
  font-size: var(--et-text-meta);
  line-height: var(--et-leading-body);
}
[data-eterna-access-root] .ea-skill-meta code {
  font-family: var(--et-font-mono);
  font-size: var(--et-text-meta);
  overflow-wrap: anywhere;
}
[data-eterna-access-root] .ea-skill-form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
@media (max-width: 760px) {
  [data-eterna-access-root] .ea-skill-install { flex-direction: column; align-items: stretch; }
}
@media (max-width: 640px) {
  [data-eterna-access-root] .ea-skill-form { padding: var(--et-space-4); }
  [data-eterna-access-root] .ea-skill-editor { min-height: 220px; }
  [data-eterna-access-root] .ea-skill-actions { width: 100%; }
  [data-eterna-access-root] .ea-skill-actions .ea-btn { flex: 1 1 auto; }
}
/* 列表行:主信息 + 操作,高 ≥56(v4 §6),窄屏操作整行下移 */
[data-eterna-access-root] .ea-mcp-item {
  display: flex;
  align-items: flex-start;
  gap: var(--et-space-3);
  padding: var(--et-space-4) 0;
  min-height: 56px;
  border-bottom: 1px solid var(--et-border-soft);
}
[data-eterna-access-root] .ea-mcp-item-main { flex: 1 1 200px; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
[data-eterna-access-root] .ea-mcp-item-title {
  font-size: var(--et-text-body);
  font-weight: var(--et-weight-emphasis);
  line-height: var(--et-leading-snug);
  color: var(--et-fg);
}
[data-eterna-access-root] .ea-mcp-item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-space-2);
  font-size: var(--et-text-meta);
  color: var(--et-muted);
}
[data-eterna-access-root] .ea-mcp-item-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-space-2);
  margin-left: auto;
}
@media (max-width: 760px) {
  [data-eterna-access-root] .ea-mcp-item { flex-wrap: wrap; }
  [data-eterna-access-root] .ea-mcp-item-actions { width: 100%; margin-left: 0; }
}
@media (max-width: 640px) {
  [data-eterna-access-root] .ea-mcp-fields { grid-template-columns: 1fr; }
  [data-eterna-access-root] :is(.ea-mcp-tabs, .ea-tabs) { border-bottom: 0; }
}
@media (prefers-reduced-motion: reduce) {
  [data-eterna-access-root] :is(.ea-mcp-tab, .ea-tab) { transition: none; }
}
/* ===== 版本更新介绍弹窗(55 号):shell.overlay 席位 + 设置分区列表 =====
   浮层由 layout 的 list/root 槽承载,该层可穿透——根节点本身不收指针,
   遮罩与轻提示各自 pointer-events:auto。尺寸 880×720 与设置弹窗同族(D1);
   所有颜色/字号/间距走 --et-* 令牌,深浅主题随桥接自动切换。 */
[data-eterna-release-notes] { pointer-events: none; }
/* 本族样式依赖 border-box 口径:滑块按 flex-basis:100% + padding 排版,宿主不保证
   全局 border-box 时(实测 rc.1 shell 未设)100%+padding 会撑出轨道、右侧文字被
   对话框裁掉——2026-11-24 截图验收踩到,就地钉死。 */
[data-eterna-release-notes],
[data-eterna-release-notes] *,
[data-eterna-release-notes] *::before,
[data-eterna-release-notes] *::after { box-sizing: border-box; }
[data-eterna-release-notes] .ern-scrim {
  position: fixed; inset: 0; z-index: 1100; /* 高于设置弹窗(z-index:1000):回看入口在其上开 */
  display: grid; place-items: center;
  padding: 24px;
  background: var(--et-overlay);
  backdrop-filter: blur(2px);
  pointer-events: auto;
}
[data-eterna-release-notes] .ern-dialog {
  position: relative;
  width: min(880px, 100%);
  height: min(720px, calc(100vh - 48px));
  height: min(720px, calc(100dvh - 48px));
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  background: var(--et-surface);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  box-shadow: var(--et-shadow-raised);
  overflow: hidden;
  animation: ern-in var(--et-motion-base) var(--et-ease);
}
@keyframes ern-in {
  from { opacity: 0; transform: translateY(8px) scale(0.995); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
[data-eterna-release-notes] .ern-dialog:focus-visible { outline: none; box-shadow: var(--et-focus-ring), var(--et-shadow-raised); }

[data-eterna-release-notes] .ern-head {
  display: flex; align-items: center; gap: var(--et-space-3);
  padding: var(--et-space-5) var(--et-space-6);
  border-block-end: 1px solid var(--et-border-soft);
  min-width: 0;
}
[data-eterna-release-notes] .ern-ver {
  display: inline-flex; align-items: center;
  height: 26px; padding-inline: 10px;
  border-radius: var(--et-radius-sm);
  background: var(--et-accent-soft);
  color: var(--et-fg-2);
  font-size: var(--et-text-micro); font-weight: var(--et-weight-display);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
[data-eterna-release-notes] .ern-sep { width: 1px; height: 16px; background: var(--et-border); flex: 0 0 auto; }
[data-eterna-release-notes] .ern-date { font-size: var(--et-text-micro); color: var(--et-meta); white-space: nowrap; }
[data-eterna-release-notes] .ern-review {
  font-size: var(--et-text-micro); color: var(--et-muted);
  padding: 2px 8px; border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-pill);
}
[data-eterna-release-notes] .ern-spacer { flex: 1; }
[data-eterna-release-notes] .ern-close {
  width: 40px; height: 40px; flex: 0 0 auto;
  display: grid; place-items: center;
  border-radius: var(--et-radius-sm);
  color: var(--et-muted); background: transparent; border: 0; cursor: pointer;
  transition: background var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-release-notes] .ern-close:hover { background: var(--et-surface-2); color: var(--et-fg); } }
[data-eterna-release-notes] .ern-dialog button:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
  border-radius: var(--et-radius-sm);
}

[data-eterna-release-notes] .ern-track {
  display: flex;
  overflow-x: auto; overflow-y: hidden;
  scroll-snap-type: x mandatory;
  scrollbar-width: none;
  overscroll-behavior-x: contain;
}
[data-eterna-release-notes] .ern-track::-webkit-scrollbar { display: none; }
[data-eterna-release-notes] .ern-slide {
  flex: 0 0 100%; width: 100%;
  scroll-snap-align: center; scroll-snap-stop: always;
  padding: var(--et-space-6);
  display: grid;
  align-content: center;
  gap: var(--et-space-5);
  min-width: 0;
}
[data-eterna-release-notes] .ern-slide--feature {
  grid-template-columns: minmax(0, 1.95fr) minmax(0, 1fr);
  gap: var(--et-space-6);
  align-content: center;
}
[data-eterna-release-notes] .ern-slide--text { grid-template-columns: minmax(0, 1fr); justify-items: start; }
[data-eterna-release-notes] .ern-copy { min-width: 0; }

[data-eterna-release-notes] .ern-media {
  margin: 0;
  display: flex; flex-direction: column;
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface-2);
  overflow: hidden;
}
[data-eterna-release-notes] .ern-media-frame { position: relative; display: block; aspect-ratio: 1440 / 900; background: var(--et-surface-2); }
[data-eterna-release-notes] .ern-media-frame > img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top center; }
[data-eterna-release-notes] .ern-motion {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: cover; object-position: top center;
}
[data-eterna-release-notes] .ern-media-fallback {
  display: flex; align-items: center; justify-content: center; gap: var(--et-space-2);
  aspect-ratio: 1440 / 900;
  color: var(--et-meta); font-size: var(--et-text-micro);
  background: var(--et-surface-2);
}
[data-eterna-release-notes] .ern-cap {
  padding: 8px 12px 10px;
  border-block-start: 1px solid var(--et-border-soft);
  font-size: var(--et-text-micro); color: var(--et-muted); line-height: 1.5;
}

[data-eterna-release-notes] .ern-kicker {
  display: inline-flex; align-items: center; gap: var(--et-space-2);
  font-size: var(--et-text-micro); font-weight: var(--et-weight-display);
  letter-spacing: 0.04em; color: var(--et-accent);
}
[data-eterna-release-notes] .ern-kicker::before {
  content: ''; width: 14px; height: 2px; border-radius: var(--et-radius-pill);
  background: currentColor; flex: 0 0 auto;
}
[data-eterna-release-notes] .ern-title {
  margin-block-start: var(--et-space-2);
  font-size: var(--et-text-h2); font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug);
  letter-spacing: var(--et-tracking-display);
  text-wrap: balance;
}
[data-eterna-release-notes] .ern-body {
  margin-block-start: var(--et-space-3);
  font-size: var(--et-text-body); line-height: 1.7;
  color: var(--et-fg-2); max-width: 42ch;
}
[data-eterna-release-notes] .ern-facts { margin: var(--et-space-4) 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--et-space-2); }
[data-eterna-release-notes] .ern-facts li {
  display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: var(--et-space-2); align-items: start;
  font-size: var(--et-text-caption); line-height: 1.5; color: var(--et-muted);
}
[data-eterna-release-notes] .ern-facts svg { margin-block-start: 2px; color: var(--et-success); flex: 0 0 auto; }

[data-eterna-release-notes] .ern-slide--cover {
  grid-template-columns: minmax(0, 1fr) 240px;
  align-items: center;
  gap: var(--et-space-6);
  background:
    radial-gradient(120% 90% at 100% 0%, var(--et-accent-soft), transparent 62%),
    var(--et-surface);
}
[data-eterna-release-notes] .ern-cover-ver { font-size: var(--et-text-micro); color: var(--et-muted); letter-spacing: 0.06em; font-variant-numeric: tabular-nums; }
[data-eterna-release-notes] .ern-cover-title {
  margin-block-start: var(--et-space-2);
  font-size: var(--et-text-h2); font-weight: var(--et-weight-display);
  line-height: 1.14; letter-spacing: var(--et-tracking-display); text-wrap: balance;
}
[data-eterna-release-notes] .ern-cover-sub { margin-block-start: var(--et-space-3); font-size: var(--et-text-caption); color: var(--et-fg-2); max-width: 34ch; }
[data-eterna-release-notes] .ern-chips { display: flex; flex-wrap: wrap; gap: var(--et-space-2); margin-block-start: var(--et-space-5); }
[data-eterna-release-notes] .ern-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding-inline: 10px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-pill);
  font-size: var(--et-text-micro); color: var(--et-fg-2);
  background: var(--et-surface);
}
[data-eterna-release-notes] .ern-chip-n { font-variant-numeric: tabular-nums; font-weight: var(--et-weight-display); color: var(--et-accent); }
/* 封面图形:同心环(纯 CSS,不引图标/不手写 SVG)。 */
[data-eterna-release-notes] .ern-cover-art { position: relative; aspect-ratio: 1; display: grid; place-items: center; }
[data-eterna-release-notes] .ern-cover-art span {
  position: absolute; border-radius: var(--et-radius-pill);
  border: 1px solid var(--et-border);
}
[data-eterna-release-notes] .ern-cover-art span:nth-child(1) { inset: 6%; border-style: dashed; }
[data-eterna-release-notes] .ern-cover-art span:nth-child(2) { inset: 20%; border-color: var(--et-accent); opacity: 0.35; }
[data-eterna-release-notes] .ern-cover-art span:nth-child(3) { inset: 36%; border-color: var(--et-accent); background: var(--et-accent-soft); }

[data-eterna-release-notes] .ern-slide--end {
  grid-template-columns: minmax(0, 1fr);
  align-content: center; justify-items: center; text-align: center;
  gap: var(--et-space-4);
}
[data-eterna-release-notes] .ern-end-mark {
  width: 64px; height: 64px; display: grid; place-items: center;
  border-radius: var(--et-radius-pill);
  background: var(--et-accent-soft); color: var(--et-accent);
}
[data-eterna-release-notes] .ern-end-title { font-size: var(--et-text-h3); font-weight: var(--et-weight-display); line-height: var(--et-leading-snug); }
[data-eterna-release-notes] .ern-end-body { font-size: var(--et-text-caption); color: var(--et-fg-2); max-width: 44ch; }
[data-eterna-release-notes] .ern-end-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--et-space-3); width: 100%; max-width: 600px; }
[data-eterna-release-notes] .ern-end-card {
  display: grid; gap: var(--et-space-1);
  padding: var(--et-space-4);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg);
  background: var(--et-surface-2);
  text-align: start; cursor: pointer; color: inherit;
  font: inherit;
  transition: border-color var(--et-motion-fast) var(--et-ease), background var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-release-notes] .ern-end-card:hover { border-color: var(--et-border); background: var(--et-surface); } }
[data-eterna-release-notes] .ern-end-card-title { display: flex; align-items: center; gap: var(--et-space-2); font-size: var(--et-text-caption); font-weight: var(--et-weight-display); }
[data-eterna-release-notes] .ern-end-card-title svg { color: var(--et-accent); flex: 0 0 auto; }
[data-eterna-release-notes] .ern-end-card-note { font-size: var(--et-text-micro); color: var(--et-muted); line-height: 1.5; }
[data-eterna-release-notes] .ern-end-foot { margin-block-start: var(--et-space-2); font-size: var(--et-text-micro); color: var(--et-muted); }

[data-eterna-release-notes] .ern-foot {
  display: flex; align-items: center; gap: var(--et-space-4);
  padding: var(--et-space-4) var(--et-space-6);
  border-block-start: 1px solid var(--et-border-soft);
}
[data-eterna-release-notes] .ern-progress { display: flex; align-items: center; gap: var(--et-space-2); min-width: 0; }
[data-eterna-release-notes] .ern-segs { display: flex; gap: 4px; }
[data-eterna-release-notes] .ern-seg {
  width: 28px; height: 4px; padding: 0; border: 0;
  border-radius: var(--et-radius-pill);
  background: var(--et-border);
  cursor: pointer; position: relative;
  transition: background var(--et-motion-fast) var(--et-ease);
}
[data-eterna-release-notes] .ern-seg::after { content: ''; position: absolute; inset: -9px -2px; }
[data-eterna-release-notes] .ern-seg[data-state='done'] { background: var(--et-accent); opacity: 0.45; }
[data-eterna-release-notes] .ern-seg[data-state='current'] { background: var(--et-accent); }
[data-eterna-release-notes] .ern-count { font-size: var(--et-text-micro); color: var(--et-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
[data-eterna-release-notes] .ern-btn {
  min-height: 40px; padding: 0 var(--et-space-4);
  border-radius: var(--et-radius-sm);
  font-size: var(--et-text-caption); font-weight: var(--et-weight-body);
  cursor: pointer; display: inline-flex; align-items: center; gap: var(--et-space-2);
  transition: background var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
[data-eterna-release-notes] .ern-btn--ghost { color: var(--et-muted); background: transparent; border: 0; }
@media (hover: hover) and (pointer: fine) { [data-eterna-release-notes] .ern-btn--ghost:hover { color: var(--et-fg); background: var(--et-surface-2); } }
[data-eterna-release-notes] .ern-btn--outline { border: 1px solid var(--et-border); color: var(--et-fg-2); background: var(--et-surface); }
@media (hover: hover) and (pointer: fine) { [data-eterna-release-notes] .ern-btn--outline:hover:not(:disabled) { border-color: var(--et-muted); background: var(--et-surface-2); } }
[data-eterna-release-notes] .ern-btn--primary { background: var(--et-accent-fill); color: var(--et-accent-on); border: 1px solid transparent; }
@media (hover: hover) and (pointer: fine) { [data-eterna-release-notes] .ern-btn--primary:hover { background: var(--et-accent-fill-hover); } }
[data-eterna-release-notes] .ern-btn:disabled { opacity: 0.4; cursor: default; }

[data-eterna-release-notes] .ern-toast {
  position: fixed; inset-block-end: 24px; inset-inline-start: 50%;
  transform: translateX(-50%);
  z-index: 100;
  display: flex; align-items: center; gap: var(--et-space-2);
  max-width: min(560px, calc(100vw - 32px));
  padding: 10px var(--et-space-4);
  background: var(--et-surface);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-lg);
  box-shadow: var(--et-shadow);
  font-size: var(--et-text-caption); color: var(--et-fg-2);
  pointer-events: auto;
}
[data-eterna-release-notes] .ern-toast svg { color: var(--et-accent); flex: 0 0 auto; }
[data-eterna-release-notes] .ern-sr {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap;
}

/* 860 越阶(现行阶梯只有 1100/760/640)→ 归并到 760。原注释的记录点本就是 760px
   实测裁切,860 只是留的余量;归并后同一档内行为不变。 */
@media (max-width: 760px) {
  /* 单列窄窗改为常规流:网格行在「高度由 aspect-ratio 决定」的图片上会取到不定高,
     行按可用空间压缩、图注溢出到下方文字上(2026-11-24 760px 实测)。block 流里
     图片高度由自身比例自然撑开,超长内容走 slide 纵向滚动。 */
  [data-eterna-release-notes] .ern-slide--feature,
  [data-eterna-release-notes] .ern-slide--cover { display: block; overflow-y: auto; }
  [data-eterna-release-notes] .ern-slide--feature .ern-media { margin-block-end: var(--et-space-5); }
  /* 图片按 1440×900 原比例铺满窄窗时高达屏高一半,正文被挤出可视区;
     截顶展示(cover + top)既保留信息又让文字同屏。 */
  [data-eterna-release-notes] .ern-media-frame { max-height: 240px; }
  [data-eterna-release-notes] .ern-cover-art { display: none; }
  [data-eterna-release-notes] .ern-dialog { height: min(720px, calc(100vh - 32px)); }
}
@media (max-width: 640px) {
  [data-eterna-release-notes] .ern-scrim { padding: 0; place-items: stretch; }
  [data-eterna-release-notes] .ern-dialog { width: 100%; height: 100%; border-radius: 0; border: 0; }
  [data-eterna-release-notes] .ern-head,
  [data-eterna-release-notes] .ern-foot { padding-inline: var(--et-space-4); }
  [data-eterna-release-notes] .ern-slide { padding: var(--et-space-4); gap: var(--et-space-4); }
  [data-eterna-release-notes] .ern-foot { flex-wrap: wrap; row-gap: var(--et-space-2); }
  [data-eterna-release-notes] .ern-progress { flex: 1 0 100%; }
  [data-eterna-release-notes] .ern-head .ern-spacer,
  [data-eterna-release-notes] .ern-foot .ern-spacer { display: none; }
  [data-eterna-release-notes] .ern-btn { flex: 1 1 auto; justify-content: center; }
  [data-eterna-release-notes] .ern-seg::after { inset: -16px -4px; }
  [data-eterna-release-notes] .ern-end-cards { grid-template-columns: minmax(0, 1fr); }
  [data-eterna-release-notes] .ern-title { font-size: var(--et-text-lead); }
  [data-eterna-release-notes] .ern-cover-title { font-size: var(--et-text-h3); }
}
@media (prefers-reduced-motion: reduce) {
  [data-eterna-release-notes] .ern-dialog { animation: none; }
  [data-eterna-release-notes] .ern-btn,
  [data-eterna-release-notes] .ern-close,
  [data-eterna-release-notes] .ern-end-card,
  [data-eterna-release-notes] .ern-seg { transition: none; }
}

/* 设置分区「更新记录」列表(在 settings.section 内容区,不在浮层内)。 */
[data-eterna-access-root] .ern-row-ver { font-variant-numeric: tabular-nums; font-weight: var(--et-weight-display); min-width: 64px; }
[data-eterna-access-root] .ern-row-theme { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-eterna-access-root] .ern-row-date { flex: 0 0 auto; font-size: var(--et-text-micro); color: var(--et-muted); white-space: nowrap; }
[data-eterna-access-root] .ern-dot { width: 8px; height: 8px; border-radius: var(--et-radius-pill); background: var(--et-accent); flex: 0 0 auto; }

/* ===== 服务更新提示(2026-12-01):shell.overlay 常驻轮询器的顶部中央徽标 =====
   服务端部署/重启后,旧标签页的客户端与远程通道停在旧版本(典型症状:Office 预览
   报「主机未启用文档预览服务」)。提示常驻顶部中央、不自动刷新(草稿大于一次
   自动重载的价值),给「刷新页面」与关闭两枚动作。颜色/圆角/阴影全走 --et-* 令牌;
   shell.overlay 层可穿透,根节点自己收指针。 */
[data-eterna-version-banner] {
  position: fixed;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1000;
  display: inline-flex;
  align-items: center;
  gap: var(--et-space-2);
  max-width: min(640px, calc(100vw - 32px));
  padding: 6px 6px 6px var(--et-space-3);
  background: var(--et-surface);
  color: var(--et-fg);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-pill);
  box-shadow: var(--et-shadow-r2);
  font-size: var(--et-text-body);
  line-height: 1.4;
  pointer-events: auto;
  animation: evb-in var(--et-motion-enter) var(--et-ease);
}
[data-eterna-version-banner] .evb-icon { flex: 0 0 auto; color: var(--et-accent); }
[data-eterna-version-banner] .evb-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-eterna-version-banner] .evb-action {
  flex: 0 0 auto;
  padding: 4px var(--et-space-3);
  border: none;
  border-radius: var(--et-radius-pill);
  background: var(--et-accent-soft);
  color: var(--et-accent);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
[data-eterna-version-banner] .evb-action:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
[data-eterna-version-banner] .evb-close {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--et-radius-pill);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
}
[data-eterna-version-banner] .evb-close:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
@media (hover: hover) and (pointer: fine) {
  [data-eterna-version-banner] .evb-action:hover { background: var(--et-accent); color: var(--et-accent-on); }
  [data-eterna-version-banner] .evb-close:hover { color: var(--et-fg); background: var(--et-surface-2); }
}
@keyframes evb-in {
  from { opacity: 0; transform: translate(-50%, -6px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}
@media (max-width: 640px) {
  [data-eterna-version-banner] {
    left: 16px;
    right: 16px;
    transform: none;
    max-width: none;
    border-radius: var(--et-radius-md);
  }
  @keyframes evb-in {
    from { opacity: 0; transform: translateY(-6px); }
    to { opacity: 1; transform: translateY(0); }
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-eterna-version-banner] { animation: none; }
}
`

export function injectAccessStyles(doc: Document = document): void {
  injectDesignTokens({ bridge: true, doc })
  if (doc.getElementById('eterna-access-styles') !== null) return
  const style = doc.createElement('style')
  style.id = 'eterna-access-styles'
  style.textContent = CSS
  doc.head.appendChild(style)
}
