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
