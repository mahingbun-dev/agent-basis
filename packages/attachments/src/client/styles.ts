/**
 * 附件入口样式 —— 输入框工具行紧凑控件(权限/计划按钮旁的常驻按钮)。
 * 色值/圆角/动效全部经 @eterna/ui 令牌;应用内深浅主题由 DSH 桥接层
 * (--dsw-alias-*)跟随产品壳。tooltip 自绘(data-tip + ::after),无上游依赖。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
[data-eterna-attach='button'] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: var(--et-radius-pill);
  background: transparent;
  color: var(--et-muted);
  cursor: pointer;
  transition: color var(--et-motion-fast) var(--et-ease), background var(--et-motion-fast) var(--et-ease);
}
@media (hover: hover) and (pointer: fine) { [data-eterna-attach='button']:hover:not(:disabled) { color: var(--et-fg-2); background: var(--et-surface-2); } }
[data-eterna-attach='button']:disabled { color: var(--et-muted); opacity: 0.5; cursor: default; }
[data-eterna-attach='button']:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
  color: var(--et-fg);
}

/* 自绘 tooltip:按钮上方浮出,hover/focus 可见;纯 CSS 无脚本。 */
[data-eterna-attach='tooltip'] {
  position: relative;
}
[data-eterna-attach='tooltip']::after {
  content: attr(data-tip);
  position: absolute;
  bottom: calc(100% + var(--et-space-1));
  left: 50%;
  transform: translateX(-50%);
  white-space: nowrap;
  padding: var(--et-space-1) var(--et-space-2);
  border-radius: var(--et-radius-sm);
  background: var(--et-fg);
  color: var(--et-bg);
  font-size: var(--et-text-caption);
  line-height: 1.4;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--et-motion-fast) var(--et-ease);
  z-index: 1;
}
[data-eterna-attach='tooltip']:focus-within::after { opacity: 1; }
@media (hover: hover) and (pointer: fine) { [data-eterna-attach='tooltip']:hover::after { opacity: 1; } }

/* ── 附件卡可点外观(聊天消息卡 / composer 草稿卡)───────────────────────
   上游把卡片渲染成纯展示 span,这里只补「可点」的视觉与焦点反馈,
   不改布局、不改内核样式。选择器用 [data-eterna-previewable] 属性钩子
   (card-affordance.ts 打标),避免依赖上游 CSS Modules 的哈希类名。 */
[data-eterna-previewable='true'] {
  cursor: pointer;
  transition: background-color var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
[data-eterna-previewable='true']:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
}
@media (hover: hover) and (pointer: fine) {
  [data-eterna-previewable='true']:hover {
    border-color: var(--dsw-alias-border-l2, var(--et-border));
    background-color: var(--et-surface-2);
  }
}

/* 草稿卡:发送前不可预览,只给默认光标与一条悬停说明(title 由上游带),
   刻意不做手型/hover 高亮,避免诱导用户点一个必然失败的操作。 */
[data-eterna-draft-card='true'] { cursor: default; }

@media (prefers-reduced-motion: reduce) {
  [data-eterna-attach='button'] { transition: none; }
  [data-eterna-attach='tooltip']::after { transition: none; }
  [data-eterna-previewable='true'] { transition: none; }
}
`

/** 幂等注入样式表(同文档重复装载时复用既有节点)。 */
export function injectAttachStyles(doc: Document = document): void {
  injectDesignTokens({ bridge: true, doc })
  const marker = 'data-eterna-attach-styles'
  if (doc.querySelector(`style[${marker}]`) !== null) return
  const style = doc.createElement('style')
  style.textContent = CSS
  style.setAttribute(marker, 'true')
  doc.head.append(style)
}
