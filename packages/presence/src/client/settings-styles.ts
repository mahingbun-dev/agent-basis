/**
 * 会话协作设置分区与入口的样式。
 *
 * 与侧栏页同一套令牌纪律(见 styles.ts 头注);设置分区更简单:
 * 一张只读列表 + 一句口径说明,没有输入框也没有保存按钮。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
[data-eterna-presence='settings'] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-3);
  color: var(--et-fg);
  font-size: var(--et-text-caption);
  line-height: var(--et-leading-body);
}
[data-eterna-presence='settings'] [data-settings-list] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-1);
  margin: 0;
  padding: var(--et-space-3) var(--et-space-4);
  background: var(--et-surface-2);
  border-radius: var(--et-radius-md);
}
[data-eterna-presence='settings'] [data-settings-list] > div {
  display: flex;
  gap: var(--et-space-3);
  align-items: baseline;
  padding: var(--et-space-1) 0;
}
[data-eterna-presence='settings'] [data-settings-list] dt {
  flex: none;
  min-width: 168px;
  color: var(--et-muted);
  font-size: var(--et-text-meta);
}
[data-eterna-presence='settings'] [data-settings-list] dd {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--et-fg);
  font-size: var(--et-text-meta);
}
[data-eterna-presence='settings'] [data-settings-note] {
  margin: 0;
  color: var(--et-meta);
  font-size: var(--et-text-micro);
  line-height: var(--et-leading-body);
}
[data-eterna-presence='settings'] [data-settings-note] strong {
  color: var(--et-fg-2);
  font-weight: var(--et-weight-emphasis);
}
[data-eterna-presence='settings'] [data-settings-error] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  padding: var(--et-space-3);
  border-radius: var(--et-radius-sm);
  background: var(--et-danger-soft);
  color: var(--et-danger);
  font-size: var(--et-text-meta);
}
/* ── 可改区(三项偏好)──────────────────────────────────────────────── */
[data-eterna-presence='settings'] [data-settings-grid] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-4);
}
[data-eterna-presence='settings'] [data-settings-field] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-1);
}
[data-eterna-presence='settings'] [data-settings-field] > span {
  color: var(--et-fg);
  font-size: var(--et-text-meta);
  font-weight: var(--et-weight-emphasis);
}
[data-eterna-presence='settings'] [data-settings-field] > small {
  color: var(--et-meta);
  font-size: var(--et-text-micro);
  line-height: var(--et-leading-body);
}
[data-eterna-presence='settings'] [data-settings-input] {
  width: 100%;
  max-width: 420px;
  padding: var(--et-space-2) var(--et-space-3);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface);
  color: var(--et-fg);
  font: inherit;
  font-size: var(--et-text-meta);
}
[data-eterna-presence='settings'] [data-settings-input]:focus-visible {
  outline: 2px solid var(--et-accent);
  outline-offset: 2px;
}
[data-eterna-presence='settings'] [data-settings-input]:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
[data-eterna-presence='settings'] [data-settings-actions] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
}
[data-eterna-presence='settings'] [data-settings-save] {
  padding: var(--et-space-2) var(--et-space-4);
  border: 1px solid transparent;
  border-radius: var(--et-radius-pill);
  background: var(--et-accent-soft);
  color: var(--et-accent);
  font: inherit;
  font-size: var(--et-text-meta);
  cursor: pointer;
}
[data-eterna-presence='settings'] [data-settings-save]:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
[data-eterna-presence='settings'] [data-settings-reset] {
  padding: var(--et-space-2) var(--et-space-3);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-pill);
  background: transparent;
  color: var(--et-meta);
  font: inherit;
  font-size: var(--et-text-meta);
  cursor: pointer;
}
@media (prefers-reduced-motion: no-preference) {
  [data-eterna-presence='settings'] [data-settings-save],
  [data-eterna-presence='settings'] [data-settings-reset] {
    transition: background-color var(--et-motion-fast) ease, border-color var(--et-motion-fast) ease;
  }
}
@media (max-width: 760px) {
  [data-eterna-presence='settings'] [data-settings-list] > div {
    flex-direction: column;
    gap: var(--et-space-1);
  }
  [data-eterna-presence='settings'] [data-settings-list] dt { min-width: 0; }
}
`

/** 幂等标志(多实例共享同一 style 节点)。 */
let injected = false

/**
 * 注入设置分区样式。
 * @returns disposer(样式节点保留,理由同侧栏页)。
 */
export function injectPresenceSettingsStyles(): () => void {
  if (!injected) {
    injectDesignTokens()
    const style = document.createElement('style')
    style.dataset.eternaPresenceSettings = 'styles'
    style.textContent = CSS
    document.head.append(style)
    injected = true
  }
  return () => {}
}
