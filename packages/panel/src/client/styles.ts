/**
 * 基座面板样式 —— Webflow 设计语言(近黑/单蓝、4px 锐角、hairline 分隔、
 * 16px 标准正文)。色值/字号/间距全部经 @eterna/ui 令牌;深浅主题由 DSH
 * 桥接层跟随产品壳。滚动职责:root 自身 overflow-y:auto。
 *
 * 2026-11 重排版要点:
 * - box-sizing 复位:宿主容器缺 border-box 时 width:100% + 横向 padding
 *   会整体溢出 ~96px、被 overflow-x:hidden 静默裁掉(右缘「纠正此」/
 *   待审元数据截断的根因),必须在面板作用域内自行复位;
 * - container query 断点:面板嵌在宿主宽窗口的窄列里时视口断点不触发,
 *   降级按容器宽度计算(视口 MQ 保留兜底);
 * - 按钮体系统一(实心 accent / ghost 描边 / danger 两击),一律
 *   flex:none + white-space:nowrap,禁止被 flex 挤压变形;
 * - meta/时间戳单行省略,长文只在正文块内 anywhere 断行。
 */
import { injectDesignTokens } from '@eterna/ui'

/**
 * 设置分区「流程启动条」样式(2026-11-20;导出供客户端测试做令牌纪律断言:
 * 无字面色值、只引用 --et-* 令牌)。行卡/开关/输入按 v4 交互纪律:输入触达
 * ≥36px、focus 光圈、断点只用 760/640、prefers-reduced-motion 全覆盖、无新增
 * 叠层(行内展开编辑,无 z-index)。
 */
export const CHIPS_SETTINGS_CSS = `
[data-eterna-panel='chipcfg'] {
  box-sizing: border-box;
  display: flex; flex-direction: column; gap: var(--et-space-4); min-width: 0;
  font-family: var(--et-font-body); font-size: var(--et-text-body); font-weight: 400;
  line-height: var(--et-leading-body); color: var(--et-fg);
}
[data-eterna-panel='chipcfg'] *, [data-eterna-panel='chipcfg'] *::before, [data-eterna-panel='chipcfg'] *::after { box-sizing: border-box; min-width: 0; }
[data-eterna-panel='chipcfg-head'] { display: flex; flex-direction: column; gap: var(--et-space-2); }
[data-eterna-panel='chipcfg-title-row'] { display: flex; align-items: center; gap: var(--et-space-2); color: var(--et-fg); }
[data-eterna-panel='chipcfg-title-row'] h3 { margin: 0; font-size: var(--et-text-lead); font-weight: 600; line-height: 1.3; }
[data-eterna-panel='chipcfg-hint'] { margin: 0; font-size: var(--et-text-caption); color: var(--et-muted); }
[data-eterna-panel='chipcfg-loaderr'] { margin: 0; font-size: var(--et-text-caption); color: var(--et-danger); overflow-wrap: anywhere; }
[data-eterna-panel='chipcfg-bar'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-panel='chipcfg-visible'] { display: inline-flex; align-items: center; gap: var(--et-space-2); min-height: 36px; }
[data-eterna-panel='chipcfg-vislabel'] { font-size: var(--et-text-caption); color: var(--et-fg); }
[data-eterna-panel='chipcfg-gap'] { flex: 1 1 auto; }
[data-eterna-panel='chipcfg-switch'] {
  position: relative; flex: none; width: 36px; height: 20px; padding: 0; cursor: pointer;
  background: var(--et-surface-2); border: 1px solid var(--et-border); border-radius: 9999px;
  transition: background var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
[data-eterna-panel='chipcfg-switch'][data-checked] { background: var(--et-accent); border-color: var(--et-accent); }
[data-eterna-panel='chipcfg-thumb'] {
  position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 9999px;
  background: var(--et-fg); transition: transform var(--et-motion-fast) var(--et-ease);
}
[data-eterna-panel='chipcfg-switch'][data-checked] [data-eterna-panel='chipcfg-thumb'] { background: var(--et-accent-on); transform: translateX(16px); }
[data-eterna-panel='chipcfg-btn'], [data-eterna-panel='chipcfg-op'], [data-eterna-panel='chipcfg-save'], [data-eterna-panel='chipcfg-danger'] {
  flex: none; padding: 6px 12px; min-height: 36px; font: inherit; font-size: var(--et-text-caption);
  cursor: pointer; white-space: nowrap; color: var(--et-fg);
  background: transparent; border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  transition: background var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-panel='chipcfg-btn']:hover:not(:disabled), [data-eterna-panel='chipcfg-op']:hover:not(:disabled) { background: var(--et-surface-2); } }
[data-eterna-panel='chipcfg-save'] { color: var(--et-accent-on); background: var(--et-accent-fill); border-color: var(--et-accent-fill); }
@media (hover: hover) and (pointer: fine) { [data-eterna-panel='chipcfg-save']:hover:not(:disabled) { background: var(--et-accent-fill-hover); } }
[data-eterna-panel='chipcfg-save']:disabled { opacity: 0.45; cursor: default; }
[data-eterna-panel='chipcfg-danger'][data-armed] { color: var(--et-danger); border-color: var(--et-danger); }
[data-eterna-panel='chipcfg-danger']:disabled { opacity: 0.45; cursor: default; }
[data-eterna-panel='chipcfg-btn']:focus-visible, [data-eterna-panel='chipcfg-op']:focus-visible,
[data-eterna-panel='chipcfg-save']:focus-visible, [data-eterna-panel='chipcfg-danger']:focus-visible,
[data-eterna-panel='chipcfg-switch']:focus-visible {
  outline: none; box-shadow: var(--et-focus-ring); border-color: var(--et-accent);
}
[data-eterna-panel='chipcfg-empty'] { margin: 0; font-size: var(--et-text-caption); color: var(--et-muted); }
[data-eterna-panel='chipcfg-list'] { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--et-space-2); }
[data-eterna-panel='chipcfg-row'] {
  display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--et-space-3);
  padding: var(--et-space-3); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface);
}
[data-eterna-panel='chipcfg-row'][data-enabled='false'] [data-eterna-panel='chipcfg-name'],
[data-eterna-panel='chipcfg-row'][data-enabled='false'] [data-eterna-panel='chipcfg-kickoff'] { color: var(--et-muted); }
[data-eterna-panel='chipcfg-main'] { flex: 1 1 240px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
[data-eterna-panel='chipcfg-name'] { font-weight: 500; color: var(--et-fg); }
[data-eterna-panel='chipcfg-kickoff'] {
  overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  font-size: var(--et-text-caption); color: var(--et-fg-2); word-break: break-word;
}
[data-eterna-panel='chipcfg-notetext'] { font-size: var(--et-text-micro); color: var(--et-muted); }
[data-eterna-panel='chipcfg-ops'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-panel='chipcfg-edit'] { flex: 1 1 100%; display: flex; flex-direction: column; gap: var(--et-space-3); }
[data-eterna-panel='chipcfg-field'] { display: flex; flex-direction: column; gap: var(--et-space-1); }
[data-eterna-panel='chipcfg-flabel'] { font-size: var(--et-text-micro); color: var(--et-muted); }
[data-eterna-panel='chipcfg-input'], [data-eterna-panel='chipcfg-textarea'] {
  min-height: 36px; padding: 6px 10px; font: inherit; font-size: var(--et-text-caption); color: var(--et-fg);
  background: var(--et-surface-2); border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  transition: border-color var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
[data-eterna-panel='chipcfg-textarea'] { min-height: 72px; resize: vertical; line-height: 1.5; }
[data-eterna-panel='chipcfg-input']:focus-visible, [data-eterna-panel='chipcfg-textarea']:focus-visible {
  outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring);
}
[data-eterna-panel='chipcfg-input']::placeholder, [data-eterna-panel='chipcfg-textarea']::placeholder { color: var(--et-muted); }
[data-eterna-panel='chipcfg-editdone'] { display: flex; justify-content: flex-end; }
[data-eterna-panel='chipcfg-actions'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-3); }
[data-eterna-panel='chipcfg-issue'] { margin: 0; font-size: var(--et-text-caption); color: var(--et-danger); }
[data-eterna-panel='chipcfg-note'] { font-size: var(--et-text-caption); color: var(--et-success); overflow-wrap: anywhere; }
[data-eterna-panel='chipcfg-note'][data-ok='false'] { color: var(--et-danger); }
/* —— 2026-12-21 三态/批量/技能目录 —— */
[data-eterna-panel='chipcfg-tips'] { margin: 0; padding-left: var(--et-space-4); font-size: var(--et-text-caption); color: var(--et-muted); display: flex; flex-direction: column; gap: 2px; }
[data-eterna-panel='chipcfg-summary'] { font-size: var(--et-text-caption); color: var(--et-muted); }
[data-eterna-panel='chipcfg-catalog'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); font-size: var(--et-text-caption); color: var(--et-muted); }
[data-eterna-panel='chipcfg-catalog-dot'] { flex: none; width: 8px; height: 8px; border-radius: 9999px; background: var(--et-muted); }
[data-eterna-panel='chipcfg-catalog'][data-status='ready'] [data-eterna-panel='chipcfg-catalog-dot'] { background: var(--et-success); }
[data-eterna-panel='chipcfg-catalog'][data-status='loading'] [data-eterna-panel='chipcfg-catalog-dot'] { background: var(--et-accent); }
[data-eterna-panel='chipcfg-catalog'][data-status='error'] [data-eterna-panel='chipcfg-catalog-dot'] { background: var(--et-danger); }
[data-eterna-panel='chipcfg-catalog-text'] { min-width: 0; overflow-wrap: anywhere; }
[data-eterna-panel='chipcfg-empty'] { display: flex; flex-direction: column; align-items: flex-start; gap: var(--et-space-2); padding: var(--et-space-5) var(--et-space-4); border: 1px dashed var(--et-border); border-radius: var(--et-radius-md); color: var(--et-muted); }
[data-eterna-panel='chipcfg-empty'] p { margin: 0; font-size: var(--et-text-caption); }
[data-eterna-panel='chipcfg-empty-title'] { font-weight: 600; color: var(--et-fg); }
[data-eterna-panel='chipcfg-empty'] [data-eterna-panel='chipcfg-btn'] { display: inline-flex; align-items: center; gap: 4px; }
[data-eterna-panel='chipcfg-listhead'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); min-height: 36px; }
[data-eterna-panel='chipcfg-check'] { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--et-accent); cursor: pointer; }
[data-eterna-panel='chipcfg-bulk'] { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-2); }
[data-eterna-panel='chipcfg-bulk-count'] { font-size: var(--et-text-caption); color: var(--et-fg); }
[data-eterna-panel='chipcfg-grip'] { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; min-height: 36px; margin-left: calc(-1 * var(--et-space-2)); color: var(--et-muted); cursor: grab; border-radius: var(--et-radius-sm); }
[data-eterna-panel='chipcfg-grip']:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
[data-eterna-panel='chipcfg-row'] { position: relative; }
[data-eterna-panel='chipcfg-row'][data-dragging] { opacity: 0.6; }
[data-eterna-panel='chipcfg-row'][data-drop='before']::before, [data-eterna-panel='chipcfg-row'][data-drop='after']::after {
  content: ""; position: absolute; left: 0; right: 0; height: 2px; background: var(--et-accent); border-radius: 9999px;
}
[data-eterna-panel='chipcfg-row'][data-drop='before']::before { top: calc(-1 * var(--et-space-1) - 1px); }
[data-eterna-panel='chipcfg-row'][data-drop='after']::after { bottom: calc(-1 * var(--et-space-1) - 1px); }
[data-eterna-panel='chipcfg-row'][data-selected] { border-color: var(--et-accent); }
[data-eterna-panel='chipcfg-nameline'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1) var(--et-space-2); }
[data-eterna-panel='chipcfg-kind'] { font-size: var(--et-text-micro); color: var(--et-accent); padding: 1px 8px; border-radius: var(--et-radius-pill); background: var(--et-accent-soft); }
[data-eterna-panel='chipcfg-kind'][data-kind='skill'] { color: var(--et-fg); background: var(--et-surface-2); }
[data-eterna-panel='chipcfg-kind'][data-kind='combo'] { color: var(--et-fg); background: var(--et-accent-soft); box-shadow: inset 0 0 0 1px var(--et-accent); }
[data-eterna-panel='chipcfg-badge'] { font-size: var(--et-text-micro); padding: 1px 8px; border-radius: var(--et-radius-pill); border: 1px solid var(--et-border); color: var(--et-muted); }
[data-eterna-panel='chipcfg-badge'][data-tone='warn'] { color: var(--et-warn); border-color: var(--et-warn); background: var(--et-warn-soft); }
[data-eterna-panel='chipcfg-badge'][data-tone='pending'] { color: var(--et-accent); border-color: var(--et-accent); }
[data-eterna-panel='chipcfg-skillpills'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); }
[data-eterna-panel='chipcfg-skillpill'] {
  display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; font-family: var(--et-font-mono); font-size: var(--et-text-micro);
  color: var(--et-fg); background: var(--et-surface-2); border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
}
[data-eterna-panel='chipcfg-skillpill'][data-missing] { border-style: dashed; border-color: var(--et-warn); color: var(--et-warn); background: var(--et-warn-soft); }
[data-eterna-panel='chipcfg-skill-missing'] { font-family: var(--et-font-body); color: var(--et-warn); }
/* 移除技能:图标很小,用不可见的伪元素把命中区扩到约 28px(触控目标纪律)。 */
[data-eterna-panel='chipcfg-pill-remove'] { position: relative; display: inline-flex; align-items: center; padding: 0; border: 0; background: transparent; color: var(--et-muted); cursor: pointer; }
[data-eterna-panel='chipcfg-pill-remove']::after { content: ""; position: absolute; inset: -8px; }
[data-eterna-panel='chipcfg-pill-remove']:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-sm); }
[data-eterna-panel='chipcfg-confirm'] { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); font-size: var(--et-text-caption); color: var(--et-danger); }
[data-eterna-panel='chipcfg-edit-head'] { display: flex; align-items: center; gap: var(--et-space-2); color: var(--et-fg); }
[data-eterna-panel='chipcfg-edit-locked'] { font-size: var(--et-text-micro); color: var(--et-muted); }
[data-eterna-panel='chipcfg-flabel'] { display: inline-flex; align-items: center; gap: 4px; }
[data-eterna-panel='chipcfg-fieldhint'] { display: inline-flex; color: var(--et-muted); cursor: help; }
[data-eterna-panel='chipcfg-picker'] { position: relative; }
[data-eterna-panel='chipcfg-picker-row'] { display: flex; align-items: center; gap: var(--et-space-2); padding: 0 10px; background: var(--et-surface-2); border: 1px solid var(--et-border); border-radius: var(--et-radius-sm); color: var(--et-muted); }
[data-eterna-panel='chipcfg-picker-row'] [data-eterna-panel='chipcfg-input'] { flex: 1 1 auto; background: transparent; border: 0; }
[data-eterna-panel='chipcfg-picker-list'] { margin: var(--et-space-1) 0 0; padding: 0; list-style: none; max-height: 220px; overflow-y: auto; border: 1px solid var(--et-border); border-radius: var(--et-radius-md); background: var(--et-surface); }
[data-eterna-panel='chipcfg-picker-option'] { margin: 0; }
[data-eterna-panel='chipcfg-picker-btn'] { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; padding: var(--et-space-2) var(--et-space-3); font: inherit; text-align: left; cursor: pointer; color: var(--et-fg); background: transparent; border: 0; }
[data-eterna-panel='chipcfg-picker-option'][data-active] [data-eterna-panel='chipcfg-picker-btn'] { background: var(--et-accent-soft); }
[data-eterna-panel='chipcfg-skill-name'] { font-family: var(--et-font-mono); font-size: var(--et-text-caption); }
[data-eterna-panel='chipcfg-skill-desc'], [data-eterna-panel='chipcfg-skill-desc-single'] { margin: 0; font-size: var(--et-text-micro); color: var(--et-muted); overflow-wrap: anywhere; }
[data-eterna-panel='chipcfg-picker-empty'] { margin: 0; padding: var(--et-space-2) var(--et-space-3); font-size: var(--et-text-caption); color: var(--et-muted); }
[data-eterna-panel='chipcfg-preview'] { display: flex; flex-direction: column; gap: var(--et-space-1); }
[data-eterna-panel='chipcfg-preview-text'] { margin: 0; padding: var(--et-space-2) var(--et-space-3); font-family: var(--et-font-mono); font-size: var(--et-text-caption); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--et-fg); background: var(--et-surface-2); border-radius: var(--et-radius-sm); max-height: 160px; overflow-y: auto; }
@media (max-width: 640px) {
  [data-eterna-panel='chipcfg-row'] { flex-direction: column; }
  /* 行卡转纵排后 main 不得保留 flex-grow(240px basis 在 column 方向变纵向拉伸,
     kicker 与操作行之间会撑出整段空白——390 视口实测) */
  [data-eterna-panel='chipcfg-main'] { flex: 0 0 auto; }
  [data-eterna-panel='chipcfg-ops'] { width: 100%; justify-content: flex-end; }
  [data-eterna-panel='chipcfg-grip'] { margin-left: 0; }
}
@media (prefers-reduced-motion: reduce) {
  [data-eterna-panel='chipcfg-switch'], [data-eterna-panel='chipcfg-thumb'], [data-eterna-panel='chipcfg-btn'],
  [data-eterna-panel='chipcfg-op'], [data-eterna-panel='chipcfg-save'], [data-eterna-panel='chipcfg-danger'],
  [data-eterna-panel='chipcfg-input'], [data-eterna-panel='chipcfg-textarea'] { transition: none; }
}
`

const CSS = `
/* —— 底盘:v4 温润如玉(令牌唯一;root 自身承担滚动,topbar sticky) —— */
[data-eterna-panel='root'],
[data-eterna-panel='root'] *,
[data-eterna-panel='root'] *::before,
[data-eterna-panel='root'] *::after { box-sizing: border-box; }
[data-eterna-panel='root'] * { min-width: 0; }
[data-eterna-panel='root'] {
  animation: et-fade-in var(--et-motion-base) var(--et-ease) both;
  width: 100%;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  container-type: inline-size;
  container-name: eterna-panel;
  display: block;
  font-family: var(--et-font-body);
  font-size: var(--et-text-body);
  font-weight: var(--et-weight-body);
  line-height: var(--et-leading-body);
  color: var(--et-fg);
  background: var(--et-bg);
  min-width: 0;
}
[data-eterna-panel='shell'] {
  display: flex; flex-direction: column; min-width: 0; min-height: 100%;
  width: 100%; max-width: 1280px; margin: 0 auto; padding: 0 32px 96px;
}

/* —— 顶部栏:标题 + 刷新 + 标签导航(sticky;实底,不用毛玻璃) —— */
[data-eterna-panel='topbar'] {
  position: sticky; top: 0; z-index: 1;
  display: flex; flex-direction: column; gap: var(--et-space-3);
  padding-top: var(--et-space-7); padding-bottom: var(--et-space-3);
  background: var(--et-bg);
  border-bottom: 1px solid var(--et-border-soft);
}
[data-eterna-panel='toolbar'] { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--et-space-4); min-width: 0; }
[data-eterna-panel='heading'] {
  margin: 0; font-family: var(--et-font-display);
  font-size: var(--et-text-h2); line-height: 1.15; font-weight: var(--et-weight-display);
  letter-spacing: var(--et-tracking-display); color: var(--et-fg);
}
[data-eterna-panel='sub'] { margin: var(--et-space-2) 0 0; max-width: 72ch; font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-muted); }
[data-eterna-panel='toolbar'] > [data-eterna-panel='refresh'] { margin-top: var(--et-space-1); }

/* —— 标签导航(横向可换行,不产生横向滚动) —— */
[data-eterna-panel='tabs'] { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); min-width: 0; }
[data-eterna-panel='tab'] {
  display: inline-flex; align-items: center; gap: 6px;
  min-height: 36px; padding: 6px 12px; cursor: pointer;
  font: inherit; font-size: var(--et-text-caption); font-weight: var(--et-weight-body);
  color: var(--et-fg-2); background: transparent; border: 1px solid transparent; border-radius: var(--et-radius-pill);
  transition: background var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
  white-space: nowrap;
}
@media (hover: hover) and (pointer: fine) { [data-eterna-panel='tab']:hover { background: var(--et-surface-2); color: var(--et-fg); } }
[data-eterna-panel='tab'].is-active { color: var(--et-accent); background: var(--et-accent-soft); border-color: color-mix(in oklab, var(--et-accent), transparent 72%); font-weight: var(--et-weight-emphasis); }
[data-eterna-panel='tab']:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-color: var(--et-accent); }
[data-eterna-panel='tab'] .ep-tab-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 20px; padding: 1px 6px;
  border-radius: var(--et-radius-pill); background: var(--et-surface-2); color: var(--et-muted);
  font-size: var(--et-text-micro); font-weight: var(--et-weight-body); font-variant-numeric: tabular-nums;
}
[data-eterna-panel='tab'].is-active .ep-tab-count { background: color-mix(in oklab, var(--et-accent), transparent 84%); color: var(--et-accent); }
[data-eterna-panel='tab'] .ep-tab-count[data-alert='true'] { background: var(--et-surface-3); color: var(--et-fg); }

/* —— 内容与区块骨架 —— */
[data-eterna-panel='content'] { display: flex; flex-direction: column; gap: var(--et-space-5); padding-top: var(--et-space-5); min-width: 0; }
[data-eterna-panel='tabpanel'] { display: flex; flex-direction: column; gap: var(--et-space-5); min-width: 0; }
[data-eterna-panel='section'] { display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0; }
[data-eterna-panel='section-head'] { display: flex; align-items: center; gap: var(--et-space-2); min-width: 0; }
[data-eterna-panel='section-icon'] { display: inline-flex; flex: none; color: var(--et-fg-2); }
[data-eterna-panel='section-title'] {
  margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--et-font-display); font-size: var(--et-text-h3); line-height: var(--et-leading-snug);
  font-weight: var(--et-weight-display); letter-spacing: var(--et-tracking-display); color: var(--et-fg);
}
[data-eterna-panel='section-count'] {
  flex: none; margin-left: auto; padding: 2px 10px; border-radius: var(--et-radius-pill);
  border: 1px solid var(--et-border-soft); background: var(--et-surface);
  font-size: var(--et-text-meta); font-weight: var(--et-weight-body); color: var(--et-fg-2);
  font-variant-numeric: tabular-nums;
}
[data-eterna-panel='section-actions'] { margin-left: auto; display: flex; align-items: center; gap: var(--et-space-2); flex: none; }
[data-eterna-panel='section-count'] + [data-eterna-panel='section-actions'] { margin-left: 0; }
[data-eterna-panel='section-note'], .ep-note { margin: 0; font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-muted); }
.ep-note-soft { font-size: var(--et-text-meta); color: var(--et-meta); }

/* —— 子卡(画像/域/指标/记忆库/决策辅助) —— */
.ep-subcard, [data-eterna-panel='portrait'], [data-eterna-panel='domain-browse'], [data-eterna-panel='mem-metrics'] {
  display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0;
  padding: var(--et-space-5); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
}
[data-eterna-panel='mem-pending-head'], .ep-sub-head {
  display: flex; align-items: center; gap: var(--et-space-2); min-width: 0;
  padding-bottom: var(--et-space-2); border-bottom: 1px solid var(--et-border-soft);
}
[data-eterna-panel='mem-pending-title'], .ep-sub-title { display: inline-flex; align-items: center; gap: var(--et-space-2); min-width: 0; color: var(--et-fg); }
.ep-sub-title h3 { margin: 0; font-family: var(--et-font-display); font-size: var(--et-text-lead); line-height: 1.3; font-weight: var(--et-weight-display); color: var(--et-fg); }
[data-eterna-panel='sub-icon'], .ep-sub-icon { display: inline-flex; flex: none; color: var(--et-fg-2); }
.ep-badge, [data-eterna-panel='mem-pending-count'], [data-eterna-panel='portrait-version'] {
  flex: none; margin-left: auto; padding: 2px 10px; border-radius: var(--et-radius-pill);
  font-size: var(--et-text-meta); font-weight: var(--et-weight-body); color: var(--et-fg-2);
  background: var(--et-surface-2); font-variant-numeric: tabular-nums;
}

/* —— 按钮体系:主操作 accent-fill / 次操作描边 / 幽灵无边框 / 破坏两击 —— */
.ep-btn {
  flex: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 36px; padding: 7px 14px; cursor: pointer; white-space: nowrap;
  font-family: var(--et-font-body); font-size: var(--et-text-caption); font-weight: var(--et-weight-body);
  line-height: 1.2; color: var(--et-fg-2); background: transparent;
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  transition: background var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ep-btn:hover:not(:disabled) { background: var(--et-surface-2); border-color: var(--et-fg-2); color: var(--et-fg); } }
.ep-btn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-color: var(--et-accent); }
.ep-btn:disabled { opacity: 0.55; cursor: default; }
.ep-btn-primary { color: var(--et-accent-on); background: var(--et-accent-fill); border-color: var(--et-accent-fill); font-weight: var(--et-weight-emphasis); }
@media (hover: hover) and (pointer: fine) { .ep-btn-primary:hover:not(:disabled) { color: var(--et-accent-on); background: var(--et-accent-fill-hover); border-color: var(--et-accent-fill-hover); } }
.ep-btn-danger { color: var(--et-fg-2); background: transparent; border-color: var(--et-border); }
@media (hover: hover) and (pointer: fine) { .ep-btn-danger:hover:not(:disabled) { border-color: var(--et-danger); color: var(--et-danger); background: var(--et-danger-soft); } }
/* 臂起态 = danger-soft 底 + danger 字色加粗(不用实心填充压白字) */
.ep-btn-danger.is-armed { color: var(--et-danger); border-color: var(--et-danger); background: var(--et-danger-soft); font-weight: var(--et-weight-display); }
.ep-btn-quiet { border-color: transparent; color: var(--et-muted); }
@media (hover: hover) and (pointer: fine) { .ep-btn-quiet:hover:not(:disabled) { background: var(--et-surface-2); border-color: transparent; color: var(--et-fg); } }
.ep-link {
  position: relative; flex: none; display: inline-flex; align-items: center; gap: 4px;
  padding: 6px 8px; min-height: 32px; cursor: pointer; font: inherit; font-size: var(--et-text-meta);
  color: var(--et-accent); background: none; border: 0; border-radius: var(--et-radius-xs);
}
@media (hover: hover) and (pointer: fine) { .ep-link:hover { text-decoration: underline; text-underline-offset: 3px; } }
.ep-link:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.ep-link:disabled { opacity: 0.5; cursor: default; }

/* —— 输入(DOM 控件统一 40px 高 / 焦点光圈) —— */
.ep-input {
  width: 100%; min-height: 40px; padding: 8px 12px;
  font: inherit; font-size: var(--et-text-caption); color: var(--et-fg);
  background: var(--et-surface-3); border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  transition: border-color var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
.ep-input::placeholder { color: var(--et-muted); }
.ep-input:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }

/* —— 总览:关键数字 —— */
[data-eterna-panel='stat-grid'], .ep-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--et-space-3); }
[data-eterna-panel='stat'], .ep-stat {
  display: flex; flex-direction: column; gap: 4px; min-width: 0;
  padding: var(--et-space-4); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
}
[data-eterna-panel='stat'][data-tone='attention'] { border-color: color-mix(in oklab, var(--et-accent), transparent 62%); background: var(--et-surface); }
.ep-stat-label { font-size: var(--et-text-meta); color: var(--et-muted); }
.ep-stat-value { font-family: var(--et-font-display); font-size: var(--et-text-h2); line-height: 1.1; font-weight: var(--et-weight-display); color: var(--et-fg); font-variant-numeric: tabular-nums; }
[data-eterna-panel='stat'][data-tone='attention'] .ep-stat-value { color: var(--et-accent); }
.ep-stat-sub { font-size: var(--et-text-meta); line-height: var(--et-leading-snug); color: var(--et-meta); overflow-wrap: anywhere; }

/* —— 通用卡片—— —— */
.ep-card, [data-eterna-panel='card'] {
  display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0;
  padding: var(--et-space-5); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
}
.ep-card-wide, [data-eterna-panel='card'][data-eterna-panel-card='event-tools'] { grid-column: 1 / -1; }
.ep-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap; min-width: 0; }
.ep-card-title { margin: 0; font-family: var(--et-font-display); font-size: var(--et-text-lead); line-height: 1.3; font-weight: var(--et-weight-display); color: var(--et-fg); }
.ep-card-kicker { font-size: var(--et-text-body); line-height: var(--et-leading-snug); font-weight: var(--et-weight-display); color: var(--et-fg); }
.ep-card-count { color: var(--et-meta); font-weight: var(--et-weight-body); }
.ep-card-attention { gap: var(--et-space-3); }
.ep-card > .ep-btn, .ep-subcard > .ep-btn { align-self: flex-start; }

/* —— 总览:需要你确认 / 提示条 / 能力摘要 / 最近记忆 —— */
.ep-attention-list, .ep-recent-list, .ep-service-list { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-attention-item {
  display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: var(--et-space-3);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-sm); background: var(--et-surface-2);
}
.ep-attention-content {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); overflow-wrap: anywhere;
}
.ep-nudge {
  display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap;
  padding: var(--et-space-3) var(--et-space-4); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2); color: var(--et-fg-2); font-size: var(--et-text-caption); line-height: var(--et-leading-snug);
}
.ep-nudge-actions { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
.ep-service-row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap; padding: var(--et-space-2) 0; border-bottom: 1px solid var(--et-border-soft); }
.ep-service-row:last-child { border-bottom: 0; padding-bottom: 0; }
.ep-service-label { font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis); color: var(--et-fg); }
.ep-service-value { font-size: var(--et-text-caption); color: var(--et-fg-2); overflow-wrap: anywhere; }
.ep-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--et-space-4); align-items: start; min-width: 0; }

/* —— 待审批队列:筛选、全选、批量条、行卡 —— */
.ep-pending { display: flex; flex-direction: column; gap: var(--et-space-3); min-width: 0; }
.ep-pending-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap;
  padding: var(--et-space-3); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface);
}
.ep-filter-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--et-space-1); min-width: 0; }
.ep-filter {
  display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; cursor: pointer;
  font: inherit; font-size: var(--et-text-caption); color: var(--et-fg-2);
  background: transparent; border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-pill);
  transition: background var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ep-filter:hover { background: var(--et-surface-2); color: var(--et-fg); } }
.ep-filter.is-active { color: var(--et-fg); background: var(--et-surface-3); border-color: var(--et-border); font-weight: var(--et-weight-emphasis); }
.ep-filter:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-color: var(--et-accent); }
.ep-filter-count { font-size: var(--et-text-meta); color: var(--et-muted); font-variant-numeric: tabular-nums; }
.ep-pending-tools { display: flex; align-items: center; gap: var(--et-space-3); flex-wrap: wrap; }
.ep-select-all { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: var(--et-text-caption); color: var(--et-fg-2); }
.ep-select-all input, .ep-check input { width: 16px; height: 16px; margin: 0; flex: none; accent-color: var(--et-accent); cursor: pointer; }
.ep-select-all input:focus-visible, .ep-check input:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-xs); }
.ep-pending-meta-row { display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-2); flex-wrap: wrap; min-width: 0; }
.ep-selected-count { font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis); color: var(--et-accent); font-variant-numeric: tabular-nums; }
.ep-bulkbar {
  display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap;
  padding: var(--et-space-3) var(--et-space-4); border-radius: var(--et-radius-md);
  border: 1px solid color-mix(in oklab, var(--et-accent), transparent 64%);
  background: var(--et-accent-soft);
}
.ep-bulkbar-info { display: flex; flex-direction: column; gap: 4px; font-size: var(--et-text-caption); color: var(--et-fg); }
.ep-bulkbar-actions { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
.ep-pending-list { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-pending-group-wrap { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-group-head { display: flex; align-items: baseline; gap: var(--et-space-2); flex-wrap: wrap; padding: var(--et-space-2) 2px 0; min-width: 0; }
.ep-group-title { font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg); }
.ep-group-desc { font-size: var(--et-text-meta); color: var(--et-muted); overflow-wrap: anywhere; }
.ep-pending-row {
  display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--et-space-3); align-items: start; min-width: 0;
  padding: var(--et-space-4); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
  transition: border-color var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { .ep-pending-row:hover { box-shadow: var(--et-shadow-r2); } }
.ep-pending-row[data-selected='true'] { border-color: color-mix(in oklab, var(--et-accent), transparent 48%); background: var(--et-surface); box-shadow: var(--et-shadow-r2); }
.ep-check { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; cursor: pointer; border-radius: var(--et-radius-sm); }
@media (hover: hover) and (pointer: fine) { .ep-check:hover { background: var(--et-surface-2); } }
.ep-pending-main { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-row-head { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; min-width: 0; }
.ep-key {
  display: inline-block; max-width: 100%; padding: 2px 8px; border-radius: var(--et-radius-xs);
  background: var(--et-surface-2); font-family: var(--et-font-mono); font-size: var(--et-text-meta);
  font-weight: var(--et-weight-emphasis); color: var(--et-fg-2); overflow-wrap: anywhere;
}
.ep-tag {
  flex: none; display: inline-flex; align-items: center; padding: 2px 10px; border-radius: var(--et-radius-pill);
  font-size: var(--et-text-meta); line-height: var(--et-leading-snug); color: var(--et-fg-2); background: var(--et-surface-2);
}
[data-eterna-panel='mem-pending-tag'][data-signal='compaction'] { color: var(--et-accent); background: var(--et-accent-soft); }
[data-eterna-panel='mem-pending-tag'][data-signal='profile'] { color: var(--et-fg); background: var(--et-surface-3); }
[data-eterna-panel='mem-pending-tag'][data-signal='low-confidence'] { color: var(--et-warn); background: var(--et-warn-soft); }
.ep-tag-soft { color: var(--et-muted); background: transparent; border: 1px solid var(--et-border-soft); }
.ep-tag-priority[data-priority='P0'] { color: var(--et-danger); background: var(--et-danger-soft); }
.ep-tag-priority[data-priority='P1'] { color: var(--et-warn); background: var(--et-warn-soft); }
.ep-tag-priority[data-priority='P2'] { color: var(--et-muted); background: var(--et-surface-2); }
.ep-evidence { display: flex; align-items: baseline; gap: 8px; min-width: 0; padding: 6px 10px; border-radius: var(--et-radius-xs); background: var(--et-surface-2); font-size: var(--et-text-meta); line-height: var(--et-leading-snug); color: var(--et-fg-2); }
.ep-evidence-label { flex: none; color: var(--et-muted); }
.ep-evidence-quote { min-width: 0; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ep-meta {
  display: flex; flex-wrap: wrap; row-gap: 2px; min-width: 0;
  font-size: var(--et-text-meta); color: var(--et-meta); font-variant-numeric: tabular-nums;
}
.ep-meta > * + *::before { content: '·'; margin: 0 var(--et-space-2); }
.ep-content {
  font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.ep-content[data-eterna-panel-clamped='true'] {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.ep-row-foot { display: flex; align-items: center; gap: var(--et-space-3); flex-wrap: wrap; min-width: 0; }
.ep-row-actions { margin-left: auto; display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
.ep-row-error { font-size: var(--et-text-meta); color: var(--et-danger); overflow-wrap: anywhere; }
.ep-load-more { display: flex; justify-content: center; padding-top: var(--et-space-1); }

/* —— 记忆条目(分组 + 搜索) —— */
.ep-search-row { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-search-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.ep-mem-group {
  display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0;
  padding: var(--et-space-4); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2);
}
.ep-mem-group-head { display: flex; align-items: center; gap: var(--et-space-2); min-width: 0; }
.ep-mem-group-title { font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg); }
.ep-mem-group-desc { margin: 0; font-size: var(--et-text-meta); line-height: var(--et-leading-snug); color: var(--et-muted); }
.ep-mem-group-body { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-memory-row {
  display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0;
  padding: var(--et-space-3) var(--et-space-4); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-sm); background: var(--et-surface);
}
.ep-memory-row-dense { padding: var(--et-space-2) var(--et-space-3); }
.ep-memory-head { display: flex; align-items: center; gap: var(--et-space-2); min-width: 0; }
.ep-memory-time { margin-left: auto; flex: none; font-size: var(--et-text-meta); color: var(--et-meta); font-variant-numeric: tabular-nums; white-space: nowrap; }

/* —— 画像 —— */
.ep-portrait-grid, [data-eterna-panel='portrait-grid'] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--et-space-4) var(--et-space-6); }
[data-eterna-panel='portrait-section'] { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; padding-top: var(--et-space-2); border-top: 1px dashed var(--et-border-soft); }
.ep-portrait-section-head { display: flex; align-items: center; gap: var(--et-space-2); min-width: 0; }
.ep-portrait-title { font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis); color: var(--et-fg-2); }
.ep-portrait-section-head .ep-btn { margin-left: auto; min-height: 32px; padding: 4px 10px; }
.ep-portrait-line { font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); overflow-wrap: anywhere; }
.ep-portrait-empty { color: var(--et-meta); }
.ep-portrait-corrected { font-size: var(--et-text-meta); color: var(--et-success); }

/* —— 功能域 —— */
.ep-domain-row { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; min-width: 0; padding: var(--et-space-2) 0; border-bottom: 1px solid var(--et-border-soft); }
.ep-domain-row:last-child { border-bottom: 0; }
.ep-domain-label { display: inline-flex; align-items: center; gap: var(--et-space-2); min-width: 0; max-width: 100%; font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis); color: var(--et-fg); }
.ep-domain-name { overflow-wrap: anywhere; }
.ep-domain-flag { flex: none; padding: 1px 8px; border-radius: var(--et-radius-pill); font-size: var(--et-text-meta); color: var(--et-muted); background: var(--et-surface-2); }
.ep-domain-meta { margin-left: auto; display: flex; align-items: center; gap: var(--et-space-1); flex-wrap: wrap; font-size: var(--et-text-meta); color: var(--et-muted); font-variant-numeric: tabular-nums; }
.ep-domain-stat { padding: 2px 8px; border-radius: var(--et-radius-xs); background: var(--et-surface-2); color: var(--et-fg-2); }
.ep-domain-pending { padding: 2px 8px; border-radius: var(--et-radius-xs); color: var(--et-warn); background: var(--et-warn-soft); }

/* —— 指标 —— */
.ep-metrics-grid, [data-eterna-panel='mem-metrics-grid'] { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: var(--et-space-2); font-variant-numeric: tabular-nums; }
.ep-metric { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: var(--et-space-3); background: var(--et-surface-2); border-radius: var(--et-radius-sm); }
.ep-metric-value { display: block; font-size: var(--et-text-lead); line-height: 1.2; font-weight: var(--et-weight-display); color: var(--et-fg); font-variant-numeric: tabular-nums; }
.ep-metric-label { display: block; font-size: var(--et-text-meta); line-height: var(--et-leading-snug); color: var(--et-muted); }
.ep-metric[data-eterna-panel-muted='true'] .ep-metric-value { color: var(--et-meta); font-weight: var(--et-weight-body); }

/* —— 能力状态卡片 —— */
[data-eterna-panel='cards'], .ep-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--et-space-4); }
.ep-tile-row { display: flex; align-items: flex-start; gap: var(--et-space-8); flex-wrap: wrap; }
.ep-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; align-items: center; }
.ep-kv-wrap { grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); align-items: baseline; }
.ep-kv-key { font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-muted); }
.ep-kv-value { font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); overflow-wrap: anywhere; }
.ep-status-pill { display: inline-flex; align-items: center; padding: 2px 10px; border-radius: var(--et-radius-pill); font-size: var(--et-text-meta); font-weight: var(--et-weight-body); white-space: nowrap; }
[data-eterna-panel-status='ok'] { color: var(--et-success); background: color-mix(in oklab, var(--et-success), transparent 88%); }
[data-eterna-panel-status='error'] { color: var(--et-danger); background: var(--et-danger-soft); }
[data-eterna-panel-status='not-mounted'] { color: var(--et-muted); background: var(--et-surface-2); }

/* —— 工具清单 —— */
.ep-tool-list, [data-eterna-panel='tool-list'] { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.ep-tool { display: flex; align-items: flex-start; gap: var(--et-space-4); padding: var(--et-space-3) 0; border-bottom: 1px solid var(--et-border-soft); }
.ep-tool:last-child { border-bottom: 0; }
.ep-tool-head { display: flex; flex-direction: column; gap: 1px; flex: none; width: 220px; }
.ep-tool-label { font-size: var(--et-text-caption); line-height: var(--et-leading-snug); font-weight: var(--et-weight-emphasis); color: var(--et-fg); }
.ep-tool-id { font-size: var(--et-text-caption); color: var(--et-meta); overflow-wrap: anywhere; font-family: var(--et-font-mono); }
.ep-tool-desc { flex: 1; font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); }
.ep-risk { flex: none; align-self: center; margin-left: auto; padding: 2px 8px; border-radius: var(--et-radius-xs); font-size: var(--et-text-caption); font-weight: var(--et-weight-display); line-height: var(--et-leading-snug); }
.ep-risk[data-eterna-panel-risk='R3'] { color: var(--et-danger); background: var(--et-danger-soft); }
.ep-risk[data-eterna-panel-risk='R2'] { color: var(--et-warn); background: var(--et-warn-soft); }
.ep-risk[data-eterna-panel-risk='R1'] { color: var(--et-muted); background: var(--et-surface-2); }

/* —— 使用指南 —— */
[data-eterna-panel='steps'], .ep-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--et-space-3); margin: 0; padding: var(--et-space-3); background: var(--et-surface-2); border-radius: var(--et-radius-md); }
.ep-step { display: flex; align-items: flex-start; gap: var(--et-space-2); min-width: 0; }
.ep-step-no { flex: none; width: 26px; height: 26px; display: grid; place-items: center; border: 1px solid var(--et-border); border-radius: var(--et-radius-xs); background: var(--et-surface); font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg-2); font-variant-numeric: tabular-nums; }
.ep-step-text { font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); padding-top: 3px; }
.ep-prompts { grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); }
.ep-prompt { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: var(--et-space-4); border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md); background: var(--et-surface); box-shadow: var(--et-shadow-r1); }
.ep-prompt-head { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; min-width: 0; }
.ep-prompt-title { font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg); }
.ep-prompt-cap { font-size: var(--et-text-meta); color: var(--et-muted); }
.ep-prompt-head .ep-btn { margin-left: auto; min-height: 32px; padding: 4px 10px; }
.ep-prompt-text { margin: 0; font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-fg-2); overflow-wrap: anywhere; }
.ep-prompt-note { margin: 0; font-size: var(--et-text-caption); line-height: var(--et-leading-snug); color: var(--et-danger); }

/* —— 用量与压缩 —— */
.ep-session-list { display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0; }
.ep-session {
  display: flex; flex-direction: column; gap: var(--et-space-2); min-width: 0;
  padding: var(--et-space-3) var(--et-space-4); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-md); background: var(--et-surface);
}
.ep-session-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--et-space-3); min-width: 0; }
.ep-session-id { min-width: 0; overflow-wrap: anywhere; font-family: var(--et-font-mono); font-size: var(--et-text-meta); color: var(--et-fg-2); }
.ep-session-last { flex: none; font-size: var(--et-text-meta); color: var(--et-meta); font-variant-numeric: tabular-nums; }
.ep-session-metrics { display: flex; gap: var(--et-space-1); flex-wrap: wrap; }
.ep-session-metrics > span { padding: 2px 8px; border-radius: var(--et-radius-xs); background: var(--et-surface-2); font-size: var(--et-text-meta); color: var(--et-muted); font-variant-numeric: tabular-nums; }
.ep-session-metrics > .ep-session-hit { color: var(--et-accent); background: var(--et-accent-soft); }
.ep-checkpoint-summary {
  margin: var(--et-space-2) 0 0; padding: var(--et-space-3); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-sm); background: var(--et-surface-2);
  font-family: var(--et-font-mono, var(--et-font-body)); font-size: var(--et-text-caption);
  line-height: var(--et-leading-snug); white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 320px; overflow-y: auto; overflow-x: hidden;
}

/* —— 占位/错误 —— */
.ep-placeholder, [data-eterna-panel='placeholder'] { font-size: var(--et-text-caption); color: var(--et-muted); }
.ep-placeholder-error, [data-eterna-panel='placeholder'][data-eterna-panel-error='true'] { color: var(--et-danger); overflow-wrap: anywhere; }

/* —— chips(conversation.input.dock:composer 卡上方整宽常驻条;2026-12-21 单行横滚) ——
   布局:[左箭头] [横滚标签区(渐隐遮罩)] [右箭头] [管理]。条目不换行——此前 flex-wrap
   在条目多时把输入卡越推越低;放不下的横向滚动,箭头只在可滚时出现。 */
[data-eterna-panel='chips'] {
  box-sizing: border-box;
  flex: none;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 952px) - 4 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  display: flex; align-items: center; gap: var(--et-space-2);
  padding: 6px var(--et-space-3);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface);
  container-type: inline-size;
}
/* 细条形态(配置为空/全部停用):只含添加入口,不做卡片,靠左轻量呈现。 */
[data-eterna-panel='chips'][data-bare] { border-color: transparent; background: transparent; padding: 2px var(--et-space-3); }
/* 细条里没有可滚内容:滚动区不占位,添加入口才靠左。 */
[data-eterna-panel='chips'][data-bare] [data-eterna-panel='chips-scroll'] { display: none; }
[data-eterna-panel='chips-scroll'] {
  position: relative; flex: 1 1 auto; min-width: 0;
  display: flex; align-items: center; gap: 8px;
  overflow-x: auto; overflow-y: visible; scrollbar-width: none; scroll-behavior: auto;
  /* 触屏:横向拖动留给排序,纵向滚动仍交给页面。 */
  touch-action: pan-y;
}
[data-eterna-panel='chips-scroll']::-webkit-scrollbar { display: none; }
[data-eterna-panel='chip'] {
  position: relative; flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 12px; font: inherit; font-size: var(--et-text-meta);
  line-height: var(--et-leading-snug); cursor: pointer; white-space: nowrap;
  color: var(--et-accent);
  background: var(--et-accent-soft);
  border: 0; border-radius: var(--et-radius-sm);
  transition: background var(--et-motion-fast) var(--et-ease), transform var(--et-motion-fast) var(--et-ease);
  will-change: transform;
}
[data-eterna-panel='chip-label'] { min-width: 0; overflow: hidden; text-overflow: ellipsis; max-width: 16em; }
/* 组合态:与普通提问区分(紫系混色走 accent 派生,不写字面色值)。 */
[data-eterna-panel='chip'][data-kind='combo'] { color: var(--et-fg); background: var(--et-surface-2); box-shadow: inset 0 0 0 1px var(--et-accent); }
[data-eterna-panel='chip'][data-kind='skill'] { background: transparent; box-shadow: inset 0 0 0 1px var(--et-border); }
[data-eterna-panel='chip']::after { content: ""; position: absolute; inset: -5px -4px; }
@media (hover: hover) and (pointer: fine) {
  [data-eterna-panel='chip']:hover:not(:disabled) { background: color-mix(in oklab, var(--et-accent), transparent 82%); }
  [data-eterna-panel='chip'][data-kind='combo']:hover:not(:disabled) { background: color-mix(in oklab, var(--et-accent), transparent 90%); }
  [data-eterna-panel='chip'][data-kind='skill']:hover:not(:disabled) { background: var(--et-surface-2); }
}
[data-eterna-panel='chip']:focus-visible, [data-eterna-panel='chips-arrow']:focus-visible, [data-eterna-panel='chips-manage']:focus-visible {
  outline: none; box-shadow: var(--et-focus-ring); border-color: var(--et-accent);
}
[data-eterna-panel='chip']:disabled { opacity: 0.45; cursor: default; }
[data-eterna-panel='chips'][data-dragging] [data-eterna-panel='chip'] { cursor: grabbing; user-select: none; }
/* 冻结(发送中):整条降低不透明度,标签禁用;管理按钮仍可点。 */
[data-eterna-panel='chips'][data-frozen] [data-eterna-panel='chip'] { opacity: 0.45; }
[data-eterna-panel='chips-arrow'], [data-eterna-panel='chips-manage'] {
  flex: none; display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 2px 8px;
  font: inherit; font-size: var(--et-text-meta); cursor: pointer; white-space: nowrap;
  color: var(--et-muted); background: transparent; border: 0; border-radius: var(--et-radius-sm);
  transition: background var(--et-motion-fast) var(--et-ease), color var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) {
  [data-eterna-panel='chips-arrow']:hover:not(:disabled), [data-eterna-panel='chips-manage']:hover { color: var(--et-fg); background: var(--et-surface-2); }
}
[data-eterna-panel='chips-arrow']:disabled { opacity: 0.45; cursor: default; }
/* 溢出渐隐:遮罩贴在滚动区左右内缘,只在对应方向还能滚时显示。 */
[data-eterna-panel='chips-scroll'][data-edge-left] { mask-image: linear-gradient(to right, transparent, black 24px); }
[data-eterna-panel='chips-scroll'][data-edge-right] { mask-image: linear-gradient(to left, transparent, black 24px); }
[data-eterna-panel='chips-scroll'][data-edge-left][data-edge-right] { mask-image: linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent); }
@container (max-width: 640px) {
  [data-eterna-panel='chip-label'] { max-width: 10em; }
  [data-eterna-panel='chips-manage'] span { display: none; }
}

/* —— 容器断点(面板嵌在宿主窄列时按容器宽度降级;不依赖视口) —— */
@container eterna-panel (max-width: 1100px) {
  [data-eterna-panel='shell'] { padding: 0 24px 72px; }
  .ep-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ep-split { grid-template-columns: 1fr; }
  .ep-portrait-grid { grid-template-columns: 1fr; }
  .ep-domain-meta { margin-left: 0; }
}
@container eterna-panel (max-width: 760px) {
  [data-eterna-panel='shell'] { padding: 0 16px 56px; }
  [data-eterna-panel='topbar'] { padding-top: var(--et-space-5); }
  [data-eterna-panel='heading'] { font-size: var(--et-text-h3); }
  .ep-link { min-height: 44px; padding: 10px 12px; }
  .ep-steps { grid-template-columns: 1fr; }
  .ep-tool { flex-direction: column; gap: 6px; }
  .ep-tool-head { width: auto; }
  .ep-risk { align-self: flex-start; margin-left: 0; }
  .ep-pending-toolbar { flex-direction: column; align-items: stretch; }
  .ep-bulkbar { flex-direction: column; align-items: stretch; }
  .ep-card-head { flex-direction: column; align-items: stretch; }
}
@container eterna-panel (max-width: 640px) {
  .ep-stats { grid-template-columns: 1fr; }
  .ep-cards { grid-template-columns: 1fr; }
  .ep-prompts { grid-template-columns: 1fr; }
  .ep-card, .ep-subcard, [data-eterna-panel='portrait'], [data-eterna-panel='domain-browse'], [data-eterna-panel='mem-metrics'] { padding: var(--et-space-4); }
  .ep-pending-row { padding: var(--et-space-3); }
  .ep-tile-row { gap: var(--et-space-6); }
  .ep-row-actions { margin-left: 0; width: 100%; }
  .ep-row-actions .ep-btn { flex: 1 1 auto; }
  .ep-bulkbar-actions { width: 100%; }
  .ep-bulkbar-actions .ep-btn { flex: 1 1 auto; }
}

/* —— 视口断点(容器查询不可用时的兜底) —— */
@media (max-width: 760px) {
  [data-eterna-panel='shell'] { padding: 0 16px 56px; }
  [data-eterna-panel='heading'] { font-size: var(--et-text-h3); }
  .ep-link { min-height: 44px; padding: 10px 12px; }
  .ep-steps { grid-template-columns: 1fr; }
  .ep-tool { flex-direction: column; gap: 6px; }
  .ep-tool-head { width: auto; }
  .ep-risk { align-self: flex-start; margin-left: 0; }
  .ep-pending-toolbar { flex-direction: column; align-items: stretch; }
  .ep-bulkbar { flex-direction: column; align-items: stretch; }
  .ep-card-head { flex-direction: column; align-items: stretch; }
}
@media (max-width: 640px) {
  .ep-stats { grid-template-columns: 1fr; }
  .ep-cards { grid-template-columns: 1fr; }
  .ep-prompts { grid-template-columns: 1fr; }
  .ep-card, .ep-subcard, [data-eterna-panel='portrait'], [data-eterna-panel='domain-browse'], [data-eterna-panel='mem-metrics'] { padding: var(--et-space-4); }
  .ep-pending-row { padding: var(--et-space-3); }
  .ep-tile-row { gap: var(--et-space-6); }
  .ep-row-actions { margin-left: 0; width: 100%; }
  .ep-row-actions .ep-btn { flex: 1 1 auto; }
  .ep-bulkbar-actions { width: 100%; }
  .ep-bulkbar-actions .ep-btn { flex: 1 1 auto; }
}

/* —— 触控目标(粗指针设备:≥44px 命中高) —— */
@media (pointer: coarse) {
  [data-eterna-panel='root'] .ep-btn,
  [data-eterna-panel='root'] .ep-tab,
  [data-eterna-panel='root'] .ep-filter { min-height: 44px; }
  [data-eterna-panel='root'] .ep-link { min-height: 36px; }
  [data-eterna-panel='root'] .ep-check { width: 44px; height: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  [data-eterna-panel='root'], [data-eterna-panel='tab'], [data-eterna-panel='refresh'], [data-eterna-panel='chip'],
  [data-eterna-panel='chips-arrow'], [data-eterna-panel='chips-manage'], [data-eterna-panel='prompt-copy'], .ep-btn, .ep-pending-row, .ep-filter, .ep-input, .ep-link { animation: none; transition: none; }
}
/* 粗指针:停靠位按钮触达 ≥44px */
@media (pointer: coarse) {
  [data-eterna-panel='chip'] { min-height: 44px; }
  [data-eterna-panel='chips-arrow'], [data-eterna-panel='chips-manage'] { min-height: 44px; padding: 4px 10px; }
}
@keyframes et-fade-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { [data-eterna-panel='root'], [data-eterna-usage-stats], [data-t7-studio-root], [data-t7-trace-root] { animation: none; } }

${CHIPS_SETTINGS_CSS}
`

/** 幂等注入面板样式表(同文档重复装载时复用既有节点)。 */
export function injectPanelStyles(doc: Document = document): void {
  injectDesignTokens({ bridge: true, doc })
  const marker = 'data-eterna-panel-styles'
  if (doc.querySelector(`style[${marker}]`) !== null) return
  const style = doc.createElement('style')
  style.textContent = CSS
  style.setAttribute(marker, 'true')
  doc.head.append(style)
}
