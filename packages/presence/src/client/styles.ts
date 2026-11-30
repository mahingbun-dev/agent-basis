/**
 * 会话协作页样式:侧栏页(main keyed)。
 *
 * 色值/圆角/间距/字号全部经 @eterna/ui 令牌(AGENTS.md 铁律 2):应用内深浅主题
 * 由 DSH 桥接层(--dsw-alias-*)跟随产品壳,本文件不出现字面色值。
 * 圆角只用阶梯值(8/12/16/22/28/pill),嵌套满足同心弧(子 = 父 − 内距)。
 * 叠层纪律:本页既不是决策层、也不是 toast —— 重叠告警是页内普通提示。
 */
import { injectDesignTokens } from '@eterna/ui'

const CSS = `
[data-eterna-presence='page'] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-5);
  padding: var(--et-gutter);
  color: var(--et-fg);
  font-size: var(--et-text-body);
  font-weight: var(--et-weight-body);
  line-height: var(--et-leading-body);
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  box-sizing: border-box;
}

/* ── 页头 ── */
[data-eterna-presence='page'] [data-head] {
  display: flex;
  align-items: flex-start;
  gap: var(--et-space-4);
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-head] > [data-titles] { flex: 1; min-width: 0; }
[data-eterna-presence='page'] h1 {
  margin: 0;
  font-family: var(--et-font-display);
  font-size: var(--et-text-h2);
  font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug);
  letter-spacing: var(--et-tracking-display);
}
[data-eterna-presence='page'] [data-sub] {
  margin: var(--et-space-2) 0 0;
  color: var(--et-muted);
  font-size: var(--et-text-caption);
}
[data-eterna-presence='page'] [data-actions] {
  display: flex;
  gap: var(--et-space-2);
  flex: none;
}

/* ── 按钮(主/次两档;每一档都必须有规则——缺规则 = 退化成原生按钮) ── */
[data-eterna-presence='page'] [data-action] {
  min-height: 40px;
  padding: 0 var(--et-space-4);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-md);
  background: var(--et-surface);
  color: var(--et-fg-2);
  font-family: var(--et-font-body);
  font-size: var(--et-text-caption);
  font-weight: var(--et-weight-body);
  box-sizing: border-box;
  cursor: pointer;
}
[data-eterna-presence='page'] [data-action][data-primary='true'] {
  background: var(--et-accent-fill);
  border-color: var(--et-accent-fill);
  color: var(--et-accent-on);
  box-shadow: var(--et-shadow-r1);
}
@media (hover: hover) and (pointer: fine) {
  [data-eterna-presence='page'] [data-action][data-primary='true']:hover:not(:disabled) {
    background: var(--et-accent-fill-hover);
    border-color: var(--et-accent-fill-hover);
  }
}
@media (hover: hover) and (pointer: fine) {
  [data-eterna-presence='page'] [data-action]:hover:not(:disabled):not([data-primary='true']) {
    background: var(--et-surface-2);
  }
}
/* 幽灵档(data-ghost):无边框、muted 字(「刷新」「仅确认收到」这类) */
[data-eterna-presence='page'] [data-action][data-ghost='true'] {
  border-color: transparent;
  background: transparent;
  color: var(--et-muted);
  min-height: 36px;
}
[data-eterna-presence='page'] [data-action]:disabled {
  opacity: 0.55;
  cursor: default;
}
[data-eterna-presence='page'] [data-action]:focus-visible {
  outline: none;
  box-shadow: var(--et-focus-ring);
  border-color: var(--et-accent);
}

/* ── 分区标题(宋体;每行 ≤20 字) ── */
[data-eterna-presence='page'] [data-sec-h] {
  display: flex;
  align-items: baseline;
  gap: var(--et-space-3);
  margin-bottom: var(--et-space-3);
}
[data-eterna-presence='page'] [data-sec-h] h2 {
  margin: 0;
  font-family: var(--et-font-display);
  font-size: var(--et-text-lead);
  font-weight: var(--et-weight-display);
  line-height: var(--et-leading-snug);
}
[data-eterna-presence='page'] [data-count] {
  color: var(--et-meta);
  font-size: var(--et-text-meta);
}

/* ── 重叠告警:页内普通提示(砂色系,不用大红大绿) ── */
[data-eterna-presence='page'] [data-alert] {
  display: flex;
  align-items: flex-start;
  gap: var(--et-space-3);
  padding: var(--et-space-4);
  background: var(--et-surface);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-lg);
  box-shadow: var(--et-shadow-r2), var(--et-bevel);
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-alert-mark] {
  flex: none;
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: var(--et-radius-pill);
  background: var(--et-warn-soft);
  color: var(--et-warn);
}
[data-eterna-presence='page'] [data-alert-body] { flex: 1; min-width: 0; }
[data-eterna-presence='page'] [data-alert-title] {
  color: var(--et-fg);
  font-size: var(--et-text-caption);
}
[data-eterna-presence='page'] [data-alert-detail] {
  margin-top: var(--et-space-1);
  color: var(--et-muted);
  font-size: var(--et-text-meta);
}
[data-eterna-presence='page'] [data-alert-detail] em {
  color: var(--et-fg-2);
  font-style: normal;
}
[data-eterna-presence='page'] [data-alert-ops] {
  display: flex;
  gap: var(--et-space-2);
  flex: none;
}

/* ── 花名册 ── */
[data-eterna-presence='page'] [data-roster] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
}
[data-eterna-presence='page'] [data-row] {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) auto;
  gap: var(--et-space-3);
  align-items: start;
  padding: var(--et-space-3) var(--et-space-4);
  background: var(--et-surface);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-md);
  box-shadow: var(--et-shadow-r1);
}
/* data-session 是诊断标记(E2E 按会话 id 定位行),不承担视觉语义:
   显式声明一条无声明规则,避免被误判成"挂了样式却漏规则"的缺陷类。 */
[data-eterna-presence='page'] [data-row][data-session] { cursor: default; }

/* 状态:色 + 形 + 字 三重(不靠颜色单独表意) */
[data-eterna-presence='page'] [data-dot] {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: var(--et-radius-pill);
  flex: none;
}
[data-eterna-presence='page'] [data-dot][data-state='running'] { background: var(--et-accent-soft); }
[data-eterna-presence='page'] [data-dot][data-state='idle'] { background: var(--et-surface-3); }
[data-eterna-presence='page'] [data-dot][data-state='offline'] { background: var(--et-surface-2); }
[data-eterna-presence='page'] [data-dot][data-state='running'] [data-glyph] {
  width: 10px;
  height: 10px;
  border-radius: var(--et-radius-pill);
  background: var(--et-accent);
  box-shadow: 0 0 0 2px var(--et-accent-soft);
  animation: et-presence-breathe 2.4s var(--et-ease) infinite;
}
[data-eterna-presence='page'] [data-dot][data-state='idle'] [data-glyph] {
  width: 10px;
  height: 10px;
  border-radius: var(--et-radius-pill);
  border: 1.5px solid var(--et-muted);
  background: transparent;
}
[data-eterna-presence='page'] [data-dot][data-state='offline'] [data-glyph] {
  width: 10px;
  height: 1.5px;
  background: var(--et-meta);
}
@keyframes et-presence-breathe {
  0%, 100% { transform: scale(1); opacity: 0.9; }
  50% { transform: scale(1.18); opacity: 1; }
}

[data-eterna-presence='page'] [data-row-head] {
  display: flex;
  align-items: baseline;
  gap: var(--et-space-2);
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-row-title] {
  color: var(--et-fg);
  font-size: var(--et-text-caption);
}
[data-eterna-presence='page'] [data-row-claim] {
  margin-top: var(--et-space-1);
  color: var(--et-fg-2);
  font-size: var(--et-text-meta);
}
[data-eterna-presence='page'] [data-row-session] {
  margin-top: var(--et-space-1);
  color: var(--et-meta);
  font-family: var(--et-font-mono);
  font-size: var(--et-text-micro);
}
[data-eterna-presence='page'] [data-paths] {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-space-1);
  margin-top: var(--et-space-2);
}
[data-eterna-presence='page'] [data-path] {
  padding: 2px var(--et-space-2);
  border-radius: var(--et-radius-xs);
  background: var(--et-surface-2);
  color: var(--et-muted);
  font-family: var(--et-font-mono);
  font-size: var(--et-text-micro);
}
[data-eterna-presence='page'] [data-row-end] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  flex: none;
}

/* ── 胶囊 chip ── */
[data-eterna-presence='page'] [data-chip] {
  display: inline-flex;
  align-items: center;
  gap: var(--et-space-1);
  min-height: 24px;
  padding: 0 var(--et-space-2);
  border-radius: var(--et-radius-pill);
  border: 1px solid var(--et-border);
  background: var(--et-surface);
  color: var(--et-muted);
  font-size: var(--et-text-micro);
  white-space: nowrap;
}
[data-eterna-presence='page'] [data-chip][data-kind='role'] {
  border-color: transparent;
  background: var(--et-surface-2);
  color: var(--et-fg-2);
}
[data-eterna-presence='page'] [data-chip][data-kind='sync'] {
  border-color: transparent;
  background: var(--et-accent-soft);
  color: var(--et-accent);
}
[data-eterna-presence='page'] [data-chip][data-kind='warn'] {
  border-color: transparent;
  background: var(--et-warn-soft);
  color: var(--et-warn);
}

/* ── 收件箱 ── */
[data-eterna-presence='page'] [data-inbox] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
}
[data-eterna-presence='page'] [data-msg] {
  padding: var(--et-space-3) var(--et-space-4);
  background: var(--et-surface);
  border: 1px solid var(--et-border-soft);
  border-radius: var(--et-radius-md);
}
[data-eterna-presence='page'] [data-msg][data-settled='true'] {
  background: var(--et-surface-2);
  border-color: transparent;
  box-shadow: none;
}
[data-eterna-presence='page'] [data-msg-head] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-msg-from] {
  color: var(--et-meta);
  font-family: var(--et-font-mono);
  font-size: var(--et-text-micro);
}
[data-eterna-presence='page'] [data-msg-when] {
  margin-left: auto;
  color: var(--et-meta);
  font-size: var(--et-text-micro);
}
[data-eterna-presence='page'] [data-msg-text] {
  margin: var(--et-space-2) 0 0;
  color: var(--et-fg);
  font-size: var(--et-text-caption);
}
[data-eterna-presence='page'] [data-msg][data-settled='true'] [data-msg-text] { color: var(--et-muted); }
[data-eterna-presence='page'] [data-msg-note] {
  margin-top: var(--et-space-2);
  color: var(--et-meta);
  font-size: var(--et-text-micro);
}
[data-eterna-presence='page'] [data-msg-foot] {
  display: flex;
  gap: var(--et-space-2);
  flex-wrap: wrap;
  margin-top: var(--et-space-3);
}

/* ── 回复行(单行输入 + 主按钮) ── */
[data-eterna-presence='page'] [data-reply] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  margin-top: var(--et-space-3);
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-input] {
  flex: 1;
  min-width: 160px;
  min-height: 40px;
  padding: 0 var(--et-space-3);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-sm);
  background: var(--et-surface-3);
  color: var(--et-fg);
  font-family: var(--et-font-body);
  font-size: var(--et-text-caption);
  box-sizing: border-box;
}
[data-eterna-presence='page'] [data-input]::placeholder { color: var(--et-meta); }
[data-eterna-presence='page'] [data-input]:focus-visible {
  outline: none;
  border-color: var(--et-accent);
  box-shadow: var(--et-focus-ring);
}

/* ── 空态 ── */
[data-eterna-presence='page'] [data-empty] {
  padding: var(--et-space-6) var(--et-space-4);
  border: 1px dashed var(--et-border);
  border-radius: var(--et-radius-md);
  color: var(--et-muted);
  font-size: var(--et-text-caption);
  text-align: center;
}
[data-eterna-presence='page'] [data-empty] [data-why] {
  display: block;
  margin-top: var(--et-space-2);
  color: var(--et-meta);
  font-size: var(--et-text-meta);
}

/* ── 错误条(端点失败:不静默,也不弹 toast) ── */
[data-eterna-presence='page'] [data-error] {
  display: flex;
  align-items: center;
  gap: var(--et-space-2);
  padding: var(--et-space-3) var(--et-space-4);
  border-radius: var(--et-radius-md);
  background: var(--et-danger-soft);
  color: var(--et-danger);
  font-size: var(--et-text-caption);
}

/* ── 页脚口径说明 ── */
[data-eterna-presence='page'] [data-foot-note] {
  padding-top: var(--et-space-3);
  border-top: 1px solid var(--et-border-soft);
  color: var(--et-meta);
  font-size: var(--et-text-meta);
  line-height: var(--et-leading-body);
}
[data-eterna-presence='page'] [data-foot-note] strong {
  color: var(--et-fg-2);
  font-weight: var(--et-weight-emphasis);
}

/* ── 声明表单(工具行内展开,不弹窗) ── */
[data-eterna-presence='page'] [data-declare] {
  display: flex;
  flex-direction: column;
  gap: var(--et-space-2);
  padding: var(--et-space-4);
  background: var(--et-surface);
  border: 1px solid var(--et-border);
  border-radius: var(--et-radius-md);
  box-shadow: var(--et-shadow-r1);
}
[data-eterna-presence='page'] [data-declare] [data-row-inline] {
  display: flex;
  gap: var(--et-space-2);
  align-items: center;
  flex-wrap: wrap;
}
[data-eterna-presence='page'] [data-declare] [data-label] {
  color: var(--et-muted);
  font-size: var(--et-text-micro);
  min-width: 52px;
}

/* ── 响应式:位置规则不变,只收缩形态(断点只有 1100/760/640) ── */
@media (max-width: 1100px) {
  [data-eterna-presence='page'] { gap: var(--et-space-4); }
}
@media (max-width: 760px) {
  [data-eterna-presence='page'] { padding: var(--et-space-4); }
  [data-eterna-presence='page'] h1 { font-size: var(--et-text-h3); }
  [data-eterna-presence='page'] [data-row] { grid-template-columns: 24px minmax(0, 1fr); }
  [data-eterna-presence='page'] [data-row-end] {
    grid-column: 2;
    justify-content: flex-start;
    margin-top: var(--et-space-2);
  }
  [data-eterna-presence='page'] [data-dot] { width: 24px; height: 24px; }
  [data-eterna-presence='page'] [data-alert-ops] { width: 100%; }
}
@media (max-width: 640px) {
  [data-eterna-presence='page'] { gap: var(--et-space-3); }
  [data-eterna-presence='page'] [data-reply] [data-action] { width: 100%; justify-content: center; }
}

/* 动效预算:常驻循环 ≤2 处;prefers-reduced-motion 移除位移/循环 */
@media (prefers-reduced-motion: reduce) {
  [data-eterna-presence='page'] [data-dot][data-state='running'] [data-glyph] { animation: none; }
}
`

/** 幂等注入(重复 apply 不重复插 style)。 */
let injected = false

/**
 * 注入本页样式。
 *
 * @returns disposer(不删 style 节点——多实例共享;标志位保证只注入一次)。
 */
export function injectPresenceStyles(): () => void {
  if (!injected) {
    injectDesignTokens()
    const style = document.createElement('style')
    style.dataset.eternaPresence = 'styles'
    style.textContent = CSS
    document.head.append(style)
    injected = true
  }
  return () => {
    // 样式节点随页面卸载保留:同一浏览器的下一个实例仍需要它(重复注入会翻倍)。
  }
}
