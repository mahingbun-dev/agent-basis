/**
 * 任务设置分区与徽标样式(2026-11-19;AGENTS.md v4 纪律):
 * - 颜色/字号/间距/圆角只引用 --et-* 令牌(经 DSH 桥接跟随深浅主题,零字面色值);
 * - 圆角只走 var(--et-radius-*);正文不设 font-weight:500;断点只用 760px;
 * - 图标走 @eterna/ui/icons;原生 confirm/alert 不用(删除为即时行删除 + 保存生效)。
 */

export const CSS = `
[data-eterna-tasks='session-role'] {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  padding: 2px 8px; border-radius: var(--et-radius-pill);
  border: 1px solid transparent; background: var(--et-accent-soft); color: var(--et-accent);
  font-family: var(--et-font-body); font-size: var(--et-text-micro); font-weight: var(--et-weight-display);
  line-height: 1.4; white-space: nowrap;
}
[data-eterna-tasks='session-role'][data-eterna-tasks-role='worker'] {
  background: var(--et-surface-2); color: var(--et-fg-2);
}
[data-eterna-tasks='session-role'][data-eterna-tasks-compact='true'] {
  padding: 0 6px; gap: 2px;
}
[data-eterna-tasks='candidate'] {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  max-width: 100%; padding: 2px 8px; border-radius: var(--et-radius-pill);
  background: var(--et-accent-soft); color: var(--et-accent);
  font-family: var(--et-font-body); font-size: var(--et-text-micro);
  line-height: 1.4; white-space: nowrap; overflow: hidden;
}
[data-eterna-tasks='candidate'] [data-eterna-tasks-candidate-at] {
  color: var(--et-fg-2); font-variant-numeric: tabular-nums;
}
[data-eterna-tasks='candidate'] [data-eterna-tasks-candidate-from] { color: var(--et-fg-2); }
[data-eterna-tasks='candidate'] [data-eterna-tasks-candidate-hint] { color: var(--et-muted); }

:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) {
  display: grid; gap: var(--et-space-4);
  font-family: var(--et-font-body); font-size: var(--et-text-caption); color: var(--et-fg);
  line-height: var(--et-leading-body);
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-head { display: grid; gap: var(--et-space-1); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-title { margin: 0; font-size: var(--et-text-body); font-weight: var(--et-weight-display); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-note { margin: 0; color: var(--et-muted); font-size: var(--et-text-micro); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--et-space-4); align-items: start; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-card {
  display: grid; gap: var(--et-space-3);
  padding: var(--et-space-4); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-lg); background: var(--et-surface);
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-card-h { display: flex; align-items: center; gap: var(--et-space-2); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-card-h h3 { margin: 0; font-size: var(--et-text-caption); font-weight: var(--et-weight-display); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-field { display: grid; gap: var(--et-space-1); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-field > label,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-field > span { color: var(--et-muted); font-size: var(--et-text-micro); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-sub-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: var(--et-space-2); align-items: end; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-row { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-row .ett-input { flex: 1 1 140px; width: auto; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-input,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-select,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-textarea {
  width: 100%; box-sizing: border-box; padding: 8px 10px;
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-bg); color: var(--et-fg);
  font: inherit; font-size: var(--et-text-caption);
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-input:focus-visible,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-select:focus-visible,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-textarea:focus-visible,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn:focus-visible {
  outline: 2px solid var(--et-accent); outline-offset: 1px;
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-textarea { min-height: 72px; resize: vertical; font-family: var(--et-font-mono); font-size: var(--et-text-micro); line-height: var(--et-leading-snug); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-input:disabled,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-select:disabled,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-textarea:disabled,
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn:disabled { opacity: 0.55; cursor: not-allowed; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-check { display: inline-flex; align-items: center; gap: var(--et-space-1); font-size: var(--et-text-caption); color: var(--et-fg-2); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-check input { accent-color: var(--et-accent); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  padding: 6px 12px; border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface-2); color: var(--et-fg-2);
  font: inherit; font-size: var(--et-text-caption); cursor: pointer;
}
@media (hover: hover) and (pointer: fine) { :is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn:hover:not(:disabled) { border-color: var(--et-fg-2); color: var(--et-fg); } }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn-primary { border-color: var(--et-accent-fill); background: var(--et-accent-fill); color: var(--et-accent-on); }
@media (hover: hover) and (pointer: fine) { :is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn-primary:hover:not(:disabled) { background: var(--et-accent-fill-hover); border-color: var(--et-accent-fill-hover); color: var(--et-accent-on); } }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn-quiet { border-color: transparent; background: none; color: var(--et-muted); padding: 4px 6px; }
@media (hover: hover) and (pointer: fine) { :is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-btn-quiet:hover:not(:disabled) { color: var(--et-danger); border-color: transparent; } }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-kv { display: grid; grid-template-columns: max-content 1fr; gap: var(--et-space-1) var(--et-space-3); font-size: var(--et-text-micro); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-kv dt { color: var(--et-muted); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-kv dd { margin: 0; color: var(--et-fg-2); overflow-wrap: anywhere; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-rule {
  display: grid; gap: var(--et-space-2);
  padding: var(--et-space-3); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-sm); background: var(--et-surface-2);
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-sub { color: var(--et-muted); font-size: var(--et-text-micro); margin: 0; }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-chip { display: inline-flex; align-items: center; gap: var(--et-space-1); padding: 2px 8px; border-radius: var(--et-radius-pill); background: var(--et-surface-2); color: var(--et-fg-2); font-size: var(--et-text-micro); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-footer {
  position: sticky; bottom: 0; z-index: 2;
  display: flex; align-items: center; justify-content: space-between; gap: var(--et-space-3); flex-wrap: wrap;
  padding: var(--et-space-3) 0; border-top: 1px solid var(--et-border-soft); background: var(--et-surface);
}
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-feedback { margin: 0; font-size: var(--et-text-micro); color: var(--et-muted); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-feedback[data-eterna-tasks-tone='ok'] { color: var(--et-success); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-feedback[data-eterna-tasks-tone='error'] { color: var(--et-danger); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-feedback[data-eterna-tasks-tone='warn'] { color: var(--et-warn); }
:is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-locked { display: grid; gap: var(--et-space-2); padding: var(--et-space-4); border: 1px dashed var(--et-border); border-radius: var(--et-radius-lg); color: var(--et-muted); }
/* 「主控与执行模型」卡(60 号 WP6/§10):账号级模型策略,与任务设置分区并列 */
/* 同心弧(v4):外层 xl=28 内距 space-4=16 → 内层 .ett-rule 的 sm=12 正好 28−16。 */
[data-eterna-tasks-model-policy] {
  display: grid; gap: var(--et-space-3);
  padding: var(--et-space-4); border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-xl); background: var(--et-surface);
  font-family: var(--et-font-body); font-size: var(--et-text-caption); color: var(--et-fg);
  line-height: var(--et-leading-body);
}
[data-eterna-tasks-model-policy] .ett-role-name { margin: 0; font-size: var(--et-text-caption); font-weight: var(--et-weight-display); }
[data-eterna-tasks-model-policy] .ett-model-policy-footer { justify-content: space-between; }
[data-eterna-tasks-model-policy] .ett-warnings { margin: 0; padding-left: var(--et-space-4); display: grid; gap: 2px; }
/* 分档覆盖是角色卡内的附属块:只做分隔线,不再套一层卡(避免圆角 12−12=0 破坏同心弧)。 */
[data-eterna-tasks-model-policy] .ett-effort { display: grid; gap: var(--et-space-2); padding-top: var(--et-space-2); border-top: 1px solid var(--et-border-soft); }
[data-eterna-tasks-model-policy] .ett-effort > summary { cursor: pointer; }
/* 一个模型选择行:模型 select 弹性占位,推理档按内容宽,移除按钮不参与拉伸。 */
[data-eterna-tasks-model-policy] .ett-choice { display: flex; align-items: flex-end; gap: var(--et-space-2); }
[data-eterna-tasks-model-policy] .ett-choice-main { display: flex; align-items: flex-end; gap: var(--et-space-2); flex: 1 1 auto; min-width: 0; }
[data-eterna-tasks-model-policy] .ett-choice-main > .ett-select { flex: 1 1 180px; min-width: 0; }
[data-eterna-tasks-model-policy] .ett-choice-effort { display: grid; gap: var(--et-space-1); flex: 0 0 auto; }
[data-eterna-tasks-model-policy] .ett-choice-effort > span { color: var(--et-muted); font-size: var(--et-text-micro); }
[data-eterna-tasks-model-policy] .ett-choice-effort > .ett-select { width: auto; }
[data-eterna-tasks-model-policy] .ett-choice > .ett-btn { flex: 0 0 auto; }
@media (max-width: 760px) {
  /* 窄屏只收缩形态:模型 select 独占整行,档位与移除按钮同处第二行(语义不变)。 */
  [data-eterna-tasks-model-policy] .ett-choice { flex-wrap: wrap; }
  [data-eterna-tasks-model-policy] .ett-choice-main { flex-wrap: wrap; flex-basis: 100%; }
  [data-eterna-tasks-model-policy] .ett-choice-main > .ett-select { flex-basis: 100%; }
  [data-eterna-tasks-model-policy] .ett-choice > .ett-btn { margin-left: auto; }
}
@media (max-width: 760px) {
  [data-eterna-tasks-model-policy] .ett-model-policy-footer { flex-direction: column; align-items: stretch; }
}
/* 设置分区宽度跟随设置弹窗(近乎满视口),故这里用视口断点而非容器查询 */
@media (max-width: 760px) {
  :is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-grid { grid-template-columns: 1fr; }
  :is([data-eterna-tasks-settings], [data-eterna-tasks-model-policy]) .ett-footer { flex-direction: column; align-items: stretch; }
}
`
