/**
 * 设置分区样式 —— 对齐 @eterna/ui(v4「温润如玉」令牌 + DSH 主题桥接)。
 * 注入一次(style#eterna-imagegen-styles),选择器全部挂 [data-eig] 命名空间。
 * 圆角只用阶梯值(var(--et-radius-*) 源自 8/12/16/22/28/36/pill)。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
[data-eig-root] {
  display: flex; flex-direction: column; gap: var(--et-space-3);
  font-family: var(--et-font-body); font-size: var(--et-text-body);
  font-weight: var(--et-weight-body); line-height: var(--et-leading-body);
  color: var(--et-fg);
}
[data-eig-intro] { color: var(--et-fg-2); font-size: var(--et-text-caption); line-height: var(--et-leading-body); margin: 0; }
[data-eig-card] {
  padding: var(--et-space-3);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-md);
  background: var(--et-surface);
  box-shadow: var(--et-shadow-r1);
  display: flex; flex-direction: column; gap: var(--et-space-2);
}
[data-eig-label] {
  font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis);
  color: var(--et-fg-2); letter-spacing: 0;
}
[data-eig-select] {
  width: 100%; box-sizing: border-box;
  padding: 8px 12px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  color: var(--et-fg);
  font: inherit;
}
[data-eig-select]:focus-visible { outline: 2px solid var(--et-accent); outline-offset: 2px; }
[data-eig-select]:disabled { opacity: 0.6; cursor: not-allowed; }
[data-eig-input] {
  width: 100%; box-sizing: border-box;
  padding: 6px 10px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  color: var(--et-fg);
  font: inherit;
}
[data-eig-input]:focus-visible { outline: 2px solid var(--et-accent); outline-offset: 1px; border-color: var(--et-accent); }
[data-eig-input]:disabled { opacity: 0.6; cursor: not-allowed; }
[data-eig-idline] { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }
[data-eig-idline] code {
  flex: none; font-size: var(--et-text-meta); color: var(--et-fg-2);
  padding: 2px 6px; border-radius: var(--et-radius-xs); background: var(--et-surface-2);
}
[data-eig-idline] [data-eig-input] { min-width: 0; }
[data-eig-row] { display: flex; align-items: center; gap: 10px; flex: none; }
[data-eig-toggle] {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: var(--et-text-meta); color: var(--et-fg-2); cursor: pointer; white-space: nowrap;
}
[data-eig-toggle] input[type='checkbox'] { width: 15px; height: 15px; margin: 0; accent-color: var(--et-accent); }
[data-eig-toggle] input[type='checkbox']:focus-visible { outline: 2px solid var(--et-accent); outline-offset: 2px; }
[data-eig-btn] {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 6px 12px;
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  color: var(--et-fg);
  font: inherit; font-size: var(--et-text-caption); font-weight: var(--et-weight-emphasis);
  cursor: pointer; white-space: nowrap;
}
[data-eig-btn]:focus-visible { outline: 2px solid var(--et-accent); outline-offset: 2px; }
[data-eig-btn]:disabled { opacity: 0.55; cursor: not-allowed; }
[data-eig-btn='primary'] { border-color: var(--et-accent); color: var(--et-accent); background: var(--et-accent-soft); }
/* 破坏性操作两击确认:首击进入 armed 态用 danger 字色 + 软底,再击才执行
   (DSH 桥接 danger 禁实心填充压白字,见 dsh-bridge-danger 记忆先例)。 */
[data-eig-btn='danger'] { color: var(--et-danger); }
[data-eig-btn='danger'][data-armed='true'] {
  color: var(--et-danger);
  background: color-mix(in oklab, var(--et-danger), transparent 88%);
  border-color: var(--et-danger);
}
[data-eig-toolbar] { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
[data-eig-add] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
/* 调整候选行(新模型 id/展示名):覆盖 [data-eig-input] 的满宽,单行放得下时并排 */
[data-eig-add] [data-eig-input] { flex: 1 1 160px; min-width: 120px; width: auto; }
[data-eig-actions] { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
/* 列表条目在窄屏改为纵向堆叠(编辑态才有输入框,行宽会超) */
@media (max-width: 640px) {
  [data-eig-item] { flex-direction: column; align-items: stretch; gap: 8px; }
  [data-eig-row] { justify-content: space-between; }
}
[data-eig-list] { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
[data-eig-item] {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  font-size: var(--et-text-caption); line-height: var(--et-leading-snug);
}
[data-eig-item][data-available="false"] { color: var(--et-muted); }
[data-eig-badge] {
  padding: 1px 10px; border-radius: var(--et-radius-pill);
  font-size: var(--et-text-meta); line-height: var(--et-leading-snug); white-space: nowrap;
}
[data-eig-badge="ok"] { color: var(--et-accent); background: var(--et-accent-soft); }
[data-eig-badge="video"] { color: var(--et-danger); background: color-mix(in oklab, var(--et-danger), transparent 88%); }
[data-eig-badge="off"] { color: var(--et-muted); background: var(--et-surface-2); }
[data-eig-note] {
  margin: 0; font-size: var(--et-text-meta); line-height: var(--et-leading-snug);
  color: var(--et-muted); overflow-wrap: anywhere;
}
[data-eig-note][data-tone='true'] { color: var(--et-accent); }
[data-eig-note][data-tone='false'] { color: var(--et-danger); }
[data-eig-note][data-tone='danger'] { color: var(--et-danger); }
[data-eig-hint] {
  margin: 0; padding: 8px 10px;
  border-radius: var(--et-radius-sm);
  background: var(--et-surface-2);
  font-size: var(--et-text-meta); line-height: var(--et-leading-snug);
  color: var(--et-fg-2); overflow-wrap: anywhere;
}
/* ── 右侧栏视频预览 body(2026-12-01)─────────────────────────────────────── */
/* 容器吃掉可用高度,播放器按容器宽高比自适应;黑底沿用播放器自身,不另造画框。 */
[data-eig-video] {
  display: flex; align-items: center; justify-content: safe center;
  width: 100%; height: 100%; min-height: 0;
  padding: var(--et-space-2); box-sizing: border-box;
}
[data-eig-video-player] {
  max-width: 100%; max-height: 100%;
  border-radius: var(--et-radius-md);
  background: var(--et-surface-2);
  outline: none;
}
[data-eig-video-player]:focus-visible { outline: 2px solid var(--et-accent); outline-offset: 2px; }
[data-eig-video-status] {
  margin: 0; padding: var(--et-space-3);
  color: var(--et-muted); font-size: var(--et-text-caption); line-height: var(--et-leading-body);
}
@media (prefers-reduced-motion: reduce) {
  [data-eig-select] { transition: none; }
}
`

let installed = false

/** 注入分区样式(幂等;令牌块由 injectDesignTokens 一并注入)。 */
export function installImageGenStyles(): void {
  if (installed) return
  injectDesignTokens()
  const existing = document.getElementById('eterna-imagegen-styles')
  if (existing === null) {
    const style = document.createElement('style')
    style.id = 'eterna-imagegen-styles'
    style.textContent = CSS
    document.head.appendChild(style)
  }
  installed = true
}
