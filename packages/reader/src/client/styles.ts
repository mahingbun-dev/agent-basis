/**
 * 共读界面样式:独立阅读页(main 面板) + 悬浮输入条/聊天窗(含 Office/PDF 全屏
 * 预览上的 shell.overlay 浮层) + 文件预览头部「共读」按钮。
 *
 * 色值/圆角/动效全部经 @eterna/ui 令牌(--et-*);应用内深浅主题由 DSH 桥接层跟随
 * 产品壳。禁止字面色值(AGENTS.md 铁律 2)。断点只用 1100 / 760 / 640。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
/* ── 文件预览头部「共读」按钮 ─────────────────────────────────────────── */
.et-reader-entry {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  height: 28px; padding: 0 var(--et-space-2);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-xs);
  background: var(--et-surface); color: var(--et-fg);
  font-size: var(--et-text-meta); font-weight: var(--et-weight-emphasis);
  white-space: nowrap; cursor: pointer;
}
.et-reader-entry:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }
.et-reader-entry:disabled { opacity: 0.6; cursor: default; }
.et-reader-entry-error { margin-left: var(--et-space-2); color: var(--et-danger); font-size: var(--et-text-meta); }

/* ── 独立阅读页(main keyed 面板) ─────────────────────────────────────── */
.et-reader-page {
  position: relative;
  display: flex; flex-direction: column;
  height: 100%; min-height: 0; overflow: hidden;
  background: var(--et-bg); color: var(--et-fg);
  font-size: var(--et-text-body); line-height: var(--et-leading-body);
}
.et-reader-head {
  flex: none; display: flex; align-items: center; gap: var(--et-space-2);
  min-height: 56px; padding: 0 var(--et-gutter);
  border-bottom: 1px solid var(--et-border-soft);
  background: var(--et-surface);
}
.et-reader-back {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  height: 36px; padding: 0 var(--et-space-2);
  border: 0; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg-2);
  font-size: var(--et-text-caption); cursor: pointer;
}
.et-reader-back:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-title { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.et-reader-title strong { font-size: var(--et-text-caption); font-weight: var(--et-weight-display); color: var(--et-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.et-reader-title span { font-size: var(--et-text-meta); color: var(--et-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.et-reader-tools { display: flex; align-items: center; gap: var(--et-space-1); flex: none; }
.et-reader-tool {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  min-width: 36px; height: 36px; padding: 0 var(--et-space-2);
  border: 1px solid transparent; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg-2);
  font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-tool:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }
.et-reader-tool[aria-pressed='true'] { background: var(--et-surface-2); color: var(--et-fg); border-color: var(--et-border); }
.et-reader-progress { font-size: var(--et-text-meta); color: var(--et-muted); white-space: nowrap; }

.et-reader-body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr); }
.et-reader-body[data-toc='on'] { grid-template-columns: 232px minmax(0, 1fr); }
.et-reader-toc {
  min-height: 0; overflow-y: auto;
  padding: var(--et-space-6) var(--et-space-3) var(--et-space-6) var(--et-gutter);
  border-right: 1px solid var(--et-border-soft);
  font-size: var(--et-text-caption);
}
.et-reader-toc h2 { margin: 0 0 var(--et-space-3); font-size: var(--et-text-meta); font-weight: var(--et-weight-display); color: var(--et-muted); }
.et-reader-toc button {
  display: block; width: 100%; padding: var(--et-space-1) var(--et-space-2);
  border: 0; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg-2); text-align: left;
  font-size: var(--et-text-caption); line-height: 1.5; cursor: pointer;
}
.et-reader-toc button:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-toc button[data-level='3'] { padding-left: var(--et-space-5); color: var(--et-muted); }

.et-reader-scroll { min-height: 0; overflow-y: auto; padding-bottom: 112px; position: relative; }
.et-reader-doc {
  max-width: 720px; margin: 0 auto;
  padding: var(--et-space-8) var(--et-gutter) var(--et-space-12);
  color: var(--et-fg);
}
.et-reader-doc[data-font='lg'] { font-size: var(--et-text-lead); }
.et-reader-doc[data-font='sm'] { font-size: var(--et-text-caption); }
.et-reader-doc pre, .et-reader-doc .et-reader-pre {
  margin: 0; white-space: pre-wrap; word-break: break-word;
  font-family: var(--et-font-mono); font-size: var(--et-text-caption); line-height: 1.7;
  color: var(--et-fg);
}
.et-reader-doc table { border-collapse: collapse; width: 100%; font-size: var(--et-text-caption); }
.et-reader-doc th, .et-reader-doc td { padding: var(--et-space-2) var(--et-space-3); border-bottom: 1px solid var(--et-border-soft); text-align: left; }
.et-reader-doc th { color: var(--et-fg-2); font-weight: var(--et-weight-display); background: var(--et-surface-2); }
.et-reader-empty { max-width: 560px; margin: 0 auto; padding: var(--et-space-12) var(--et-gutter); color: var(--et-fg-2); font-size: var(--et-text-caption); line-height: var(--et-leading-body); }
.et-reader-empty h1 { margin: 0 0 var(--et-space-3); font-size: var(--et-text-lead); font-weight: var(--et-weight-display); color: var(--et-fg); }
.et-reader-error { color: var(--et-danger); }
.et-reader-loading { color: var(--et-muted); font-size: var(--et-text-caption); }

/* 划词浮层 */
.et-reader-pill {
  position: fixed; z-index: 100; display: inline-flex; align-items: center; gap: var(--et-space-1);
  padding: var(--et-space-1);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm); box-shadow: var(--et-shadow-r3);
}
.et-reader-pill button {
  display: inline-flex; align-items: center; gap: 4px;
  min-height: 32px; padding: 0 var(--et-space-2);
  border: 0; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-pill button:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-pill button[data-primary='true'] { background: var(--et-accent-soft); color: var(--et-accent); font-weight: var(--et-weight-emphasis); }

/* ── 悬浮输入条 + 聊天窗 ─────────────────────────────────────────────── */
.et-reader-dock {
  display: flex; flex-direction: column; gap: var(--et-space-2);
  width: min(440px, 100%);
}
.et-reader-chips { display: flex; flex-wrap: wrap; gap: var(--et-space-1); justify-content: flex-end; }
.et-reader-chip {
  display: inline-flex; align-items: center; gap: 4px;
  max-width: 260px; height: 28px; padding: 0 var(--et-space-1) 0 var(--et-space-2);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-pill); color: var(--et-fg-2);
  font-size: var(--et-text-meta);
}
.et-reader-chip > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.et-reader-chip button {
  display: inline-grid; place-items: center;
  width: 24px; height: 24px; padding: 0;
  border: 0; border-radius: var(--et-radius-pill); background: transparent; color: var(--et-muted); cursor: pointer;
}
.et-reader-chip button:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }

.et-reader-chat {
  display: flex; flex-direction: column;
  max-height: min(60vh, 560px);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-lg); box-shadow: var(--et-shadow-r3);
  overflow: hidden;
}
.et-reader-chat-head {
  flex: none; display: flex; align-items: center; gap: var(--et-space-2);
  min-height: 44px; padding: 0 var(--et-space-1) 0 var(--et-space-4);
  border-bottom: 1px solid var(--et-border-soft);
}
.et-reader-chat-head strong { flex: 1; font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis); color: var(--et-fg); }
.et-reader-chat-head .et-reader-tag {
  padding: 2px var(--et-space-2); border: 1px solid var(--et-warn); border-radius: var(--et-radius-pill);
  color: var(--et-warn); background: var(--et-surface); font-size: var(--et-text-meta);
}
.et-reader-chat-body { min-height: 0; flex: 1; display: flex; flex-direction: column; overflow: hidden; }
/* 对话本体由上游 conversation.content Factory 渲染(embedded);输入条由本包 Dock 承担,
   隐藏上游自带的输入区,消息列表保留。 */
.et-reader-chat-body [data-composer-seat] { display: none; }
.et-reader-chat-body > * { min-height: 0; }
.et-reader-chat-empty { padding: var(--et-space-4); color: var(--et-fg-2); font-size: var(--et-text-caption); line-height: var(--et-leading-body); }
.et-reader-chat-empty p { margin: 0 0 var(--et-space-3); }
.et-reader-suggest {
  display: inline-flex; align-items: center; gap: 4px;
  min-height: 32px; padding: 0 var(--et-space-3);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface); color: var(--et-fg); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-suggest:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }

.et-reader-bar {
  display: flex; align-items: center; gap: var(--et-space-1);
  min-height: 52px; padding: var(--et-space-1) var(--et-space-2);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-lg); box-shadow: var(--et-shadow-r2);
}
.et-reader-bar input {
  flex: 1; min-width: 0; height: 36px; padding: 0 var(--et-space-2);
  border: 0; background: transparent; color: var(--et-fg);
  font-size: var(--et-text-caption); outline: none;
}
.et-reader-bar input::placeholder { color: var(--et-muted); }
.et-reader-ibtn {
  display: inline-grid; place-items: center;
  flex: none; width: 36px; height: 36px; padding: 0;
  border: 0; border-radius: var(--et-radius-pill);
  background: transparent; color: var(--et-muted); cursor: pointer;
}
.et-reader-ibtn:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-ibtn:disabled { opacity: 0.5; cursor: default; }
.et-reader-ibtn[aria-pressed='true'] { color: var(--et-accent); background: var(--et-accent-soft); }
.et-reader-lock {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  flex: none; width: auto; min-width: 36px; height: 36px; padding: 0 var(--et-space-2);
  border: 0; border-radius: var(--et-radius-pill);
  background: transparent; color: var(--et-muted);
  font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-lock:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-lock:disabled { opacity: 0.5; cursor: default; }
.et-reader-lock[aria-pressed='true'] { color: var(--et-jade); background: var(--et-surface-2); }
.et-reader-send {
  display: inline-grid; place-items: center;
  flex: none; width: 40px; height: 40px; padding: 0;
  border: 0; border-radius: var(--et-radius-pill);
  background: var(--et-accent-fill); color: var(--et-accent-on); cursor: pointer;
}
.et-reader-send:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
.et-reader-send:disabled { opacity: 0.5; cursor: default; }
.et-reader-menu {
  display: flex; flex-direction: column; gap: 2px;
  padding: var(--et-space-1);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm); box-shadow: var(--et-shadow-r2);
  font-size: var(--et-text-caption);
}
.et-reader-menu button {
  display: flex; align-items: center; gap: var(--et-space-2);
  min-height: 36px; padding: 0 var(--et-space-2);
  border: 0; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg); text-align: left; cursor: pointer;
}
.et-reader-menu button:disabled { color: var(--et-muted); cursor: default; }
.et-reader-menu small { margin-left: auto; color: var(--et-muted); font-size: var(--et-text-meta); }
.et-reader-dock-note { margin: 0; font-size: var(--et-text-meta); color: var(--et-muted); text-align: right; }
.et-reader-dock-note[data-tone='error'] { color: var(--et-danger); }

/* 阅读页内:悬浮输入条固定在右下 */
.et-reader-dock-fixed { position: absolute; right: var(--et-gutter); bottom: var(--et-gutter); z-index: 40; max-width: calc(100% - 2 * var(--et-gutter)); }

/* ── Office/PDF 全屏预览上的浮层(shell.overlay) ─────────────────────── */
.et-reader-overlay-root { position: fixed; inset: 0; z-index: 1000; pointer-events: none; }
.et-reader-overlay-root > * { pointer-events: auto; }
.et-reader-overlay-dock { position: fixed; right: var(--et-gutter); bottom: var(--et-gutter); z-index: 1000; max-width: min(440px, calc(100% - 2 * var(--et-gutter))); pointer-events: auto; }

/* ── 增补 UI(2026-12-23):进度环 / 模型条 / 撤销 / 改动卡 / 建议 / 单元格条 ── */
.et-reader-progress { display: inline-flex; align-items: center; gap: 6px; }
.et-reader-ring {
  position: relative; flex: none; width: 14px; height: 14px; border-radius: var(--et-radius-pill);
  background: conic-gradient(var(--et-accent) var(--reader-progress, 0%), var(--et-border) 0);
}
.et-reader-ring::after { content: ''; position: absolute; inset: 3px; border-radius: var(--et-radius-pill); background: var(--et-surface); }
.et-reader-chat-gap { flex: 1; }
.et-reader-undo {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
  min-height: 30px; padding: 0 var(--et-space-2);
  border: 1px solid transparent; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg-2); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-undo:disabled { opacity: 0.45; cursor: default; }
.et-reader-undo--armed { border-color: var(--et-danger); color: var(--et-danger); background: var(--et-danger-soft); }
.et-reader-modelbar {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: var(--et-space-2);
  padding: var(--et-space-2) var(--et-space-4);
  border-bottom: 1px solid var(--et-border-soft);
}
.et-reader-model-label { color: var(--et-muted); font-size: var(--et-text-meta); }
.et-reader-model-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
  min-height: 28px; padding: 0 var(--et-space-2);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface); color: var(--et-fg); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-model-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
.et-reader-model-panel {
  flex-basis: 100%; max-height: 200px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 2px;
  margin-top: var(--et-space-1); padding: var(--et-space-1);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm); background: var(--et-surface);
}
.et-reader-model-hint { margin: 0; padding: 2px var(--et-space-2); color: var(--et-muted); font-size: var(--et-text-meta); }
.et-reader-model-error { margin: 0; padding: 2px var(--et-space-2); color: var(--et-danger); font-size: var(--et-text-meta); }
.et-reader-model-group { display: flex; flex-direction: column; gap: 2px; }
.et-reader-model-group-title {
  margin: var(--et-space-1) 0 0; padding: 0 var(--et-space-2);
  color: var(--et-muted); font-size: var(--et-text-meta); font-weight: var(--et-weight-emphasis);
}
.et-reader-model-row {
  display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-2);
  min-height: 32px; padding: 0 var(--et-space-2);
  border: 0; border-radius: var(--et-radius-xs);
  background: transparent; color: var(--et-fg); font-size: var(--et-text-caption); text-align: left; cursor: pointer;
}
.et-reader-model-row[aria-checked='true'] { background: var(--et-surface-2); font-weight: var(--et-weight-emphasis); }
.et-reader-model-efforts { display: flex; flex-wrap: wrap; gap: var(--et-space-1); padding: var(--et-space-1) var(--et-space-2) var(--et-space-2); }
.et-reader-model-effort {
  display: inline-flex; align-items: center; gap: 4px; min-height: 26px; padding: 0 var(--et-space-2);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface); color: var(--et-fg-2); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-model-effort[aria-checked='true'] { border-color: var(--et-accent); color: var(--et-accent); }
.et-reader-change-card {
  flex: none; margin: var(--et-space-2) var(--et-space-4) 0;
  padding: var(--et-space-2) var(--et-space-3);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2); font-size: var(--et-text-meta); color: var(--et-fg-2);
}
.et-reader-change-head { display: flex; align-items: center; gap: var(--et-space-2); color: var(--et-fg); }
.et-reader-change-head > span:first-child { flex: 1; }
.et-reader-change-stat[data-tone='add'] { color: var(--et-success); font-weight: var(--et-weight-emphasis); }
.et-reader-change-stat[data-tone='del'] { color: var(--et-danger); font-weight: var(--et-weight-emphasis); }
.et-reader-change-close {
  display: inline-grid; place-items: center; width: 24px; height: 24px; padding: 0;
  border: 0; border-radius: var(--et-radius-pill); background: transparent; color: var(--et-muted); cursor: pointer;
}
.et-reader-change-samples { margin: var(--et-space-1) 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.et-reader-change-samples li { display: flex; gap: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.et-reader-change-samples li[data-kind='add'] { color: var(--et-success); }
.et-reader-change-samples li[data-kind='del'] { color: var(--et-danger); }
.et-reader-suggests {
  flex: none; display: flex; flex-wrap: wrap; gap: var(--et-space-1);
  padding: var(--et-space-2) var(--et-space-4);
  border-bottom: 1px solid var(--et-border-soft);
}
.et-reader-chat-empty .et-reader-suggest { margin: 0 var(--et-space-1) var(--et-space-1) 0; }
.et-reader-cellbar {
  display: flex; align-items: center; gap: var(--et-space-2);
  padding: var(--et-space-1) var(--et-space-2);
  background: var(--et-surface); border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm); box-shadow: var(--et-shadow-r2);
  font-size: var(--et-text-meta); color: var(--et-fg-2);
}
.et-reader-cellbar-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.et-reader-cellbar-text strong { color: var(--et-fg); font-weight: var(--et-weight-emphasis); }
.et-reader-cellbar-btn {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
  min-height: 28px; padding: 0 var(--et-space-2);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface); color: var(--et-fg); font-size: var(--et-text-meta); cursor: pointer;
}
.et-reader-cellbar-btn:disabled { opacity: 0.6; cursor: default; }

/* ── 响应式:断点只用 1100 / 760 / 640 ─────────────────────────────────── */
@media (max-width: 1100px) {
  .et-reader-head { padding: 0 var(--et-space-4); }
  .et-reader-dock-fixed { right: var(--et-space-4); bottom: var(--et-space-4); max-width: calc(100% - 32px); }
  .et-reader-overlay-dock { right: var(--et-space-4); bottom: var(--et-space-4); max-width: calc(100% - 32px); }
}
@media (max-width: 760px) {
  .et-reader-body[data-toc='on'] { grid-template-columns: minmax(0, 1fr); }
  .et-reader-toc { display: none; }
  .et-reader-doc { padding: var(--et-space-6) var(--et-space-4) var(--et-space-12); }
  .et-reader-title span { display: none; }
  .et-reader-progress-txt { display: none; }
  .et-reader-model-chip-text { max-width: 140px; }
  .et-reader-dock { width: calc(100% - 32px); }
  .et-reader-chat { max-height: 56vh; }
}
@media (max-width: 640px) {
  .et-reader-lock .et-reader-lock-lbl { display: none; }
}
@media (pointer: coarse) {
  .et-reader-entry { height: 36px; }
  .et-reader-chip { height: 36px; }
  .et-reader-chip button { width: 32px; height: 32px; }
  .et-reader-pill button, .et-reader-suggest, .et-reader-menu button { min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  .et-reader-page *, .et-reader-dock *, .et-reader-overlay-root * { transition-duration: 120ms !important; animation-duration: 120ms !important; }
}

@media (hover: hover) and (pointer: fine) {
  .et-reader-entry:hover { background: var(--et-surface-2); }
  .et-reader-back:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-tool:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-toc button:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-pill button:hover { background: var(--et-surface-2); }
  .et-reader-chip button:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-suggest:hover { background: var(--et-surface-2); }
  .et-reader-ibtn:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-lock:hover { background: var(--et-surface-2); color: var(--et-fg); }
  .et-reader-send:hover { background: var(--et-accent-fill-hover); }
  .et-reader-menu button:hover { background: var(--et-surface-2); }
  .et-reader-undo:hover:not(:disabled), .et-reader-model-chip:hover, .et-reader-model-row:hover, .et-reader-model-effort:hover,
  .et-reader-change-close:hover, .et-reader-cellbar-btn:hover:not(:disabled) { background: var(--et-surface-3); color: var(--et-fg); }
}
`

/** 注入共读样式;返回撤销函数。 */
export function injectReaderStyles(): () => void {
  const disposeTokens = injectDesignTokens({ bridge: true })
  const style = document.createElement('style')
  style.dataset.eternaReader = ''
  style.textContent = CSS
  document.head.appendChild(style)
  return () => {
    style.remove()
    disposeTokens()
  }
}
