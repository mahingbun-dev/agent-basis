/**
 * 任务看板样式:侧栏页(main keyed)+ 设置分区 + 抽屉。
 *
 * 全部经 `@eterna/ui` 令牌(AGENTS.md 铁律 2):应用内深浅主题由 DSH 桥接层
 * (`--dsw-alias-*`)跟随产品壳,本文件不出现字面色值。圆角只用阶梯值,嵌套满足
 * 同心弧(列 22 内距 8 → 卡 12;日格 16 内距 6 → 条 8)。
 *
 * 状态标记(`data-status` / `data-overdue` / `data-today` / `data-over`)每条都配
 * 一条 CSS 规则——漏一条 = 整块退化成默认样式(theme-state-points 同款教训)。
 */
import { injectDesignTokens } from '@eterna/ui'

const PAGE = "[data-eterna-board='page']"

export const BOARD_CSS = `
${PAGE} {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: var(--et-space-4);
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  padding: var(--et-gutter);
  color: var(--et-fg);
  font-family: var(--et-font-body);
  font-size: var(--et-text-body);
  font-weight: 400;
  line-height: var(--et-leading-body);
}
${PAGE} *, ${PAGE} *::before, ${PAGE} *::after { box-sizing: border-box; min-width: 0; }

/* ── 页头 ── */
${PAGE} [data-head] { display: flex; align-items: flex-start; gap: var(--et-space-4); flex-wrap: wrap; }
${PAGE} [data-titles] { flex: 1; min-width: 0; }
${PAGE} h1 {
  margin: 0;
  font-family: var(--et-font-display);
  font-size: var(--et-text-h2);
  font-weight: 600;
  line-height: var(--et-leading-snug);
}
${PAGE} [data-sub] { margin: var(--et-space-1) 0 0; color: var(--et-muted); font-size: var(--et-text-caption); }
${PAGE} [data-actions] { display: flex; gap: var(--et-space-2); flex-wrap: wrap; }

/* ── 按钮 ── */
${PAGE} .eb-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--et-space-2);
  min-height: 40px; padding: 0 var(--et-space-4);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-md);
  background: transparent; color: var(--et-fg-2);
  font-size: var(--et-text-caption); font-weight: 400; white-space: nowrap;
  cursor: pointer;
  transition: background var(--et-motion-fast) var(--et-ease), border-color var(--et-motion-fast) var(--et-ease);
}
${PAGE} @media (hover: hover) and (pointer: fine) { .eb-btn:hover { background: var(--et-surface-2); } }
${PAGE} .eb-btn:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }
${PAGE} .eb-btn[data-kind='primary'] {
  background: var(--et-accent-fill); border-color: var(--et-accent-fill);
  color: var(--et-accent-on); box-shadow: var(--et-shadow-r1);
}
${PAGE} @media (hover: hover) and (pointer: fine) { .eb-btn[data-kind='primary']:hover { background: var(--et-accent-fill-hover); border-color: var(--et-accent-fill-hover); } }
${PAGE} .eb-btn[data-kind='ghost'] { border-color: transparent; color: var(--et-muted); }
${PAGE} .eb-btn[data-kind='danger'] { border-color: color-mix(in oklab, var(--et-danger), transparent 60%); color: var(--et-danger); }
${PAGE} .eb-btn[data-armed='true'] { background: var(--et-danger-soft); border-color: var(--et-danger); }
${PAGE} .eb-btn[data-size='sm'] { min-height: 32px; padding: 0 var(--et-space-3); font-size: var(--et-text-meta); }
${PAGE} .eb-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
${PAGE} .eb-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 36px; height: 36px;
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface); color: var(--et-fg-2); cursor: pointer;
}
${PAGE} @media (hover: hover) and (pointer: fine) { .eb-icon-btn:hover { background: var(--et-surface-2); } }
${PAGE} .eb-icon-btn:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }

/* ── 工具条 ── */
${PAGE} [data-toolbar] { display: flex; align-items: center; gap: var(--et-space-3); flex-wrap: wrap; }
${PAGE} [data-board-pick] {
  display: inline-flex; align-items: center; gap: var(--et-space-2);
  min-height: 36px; padding: 0 var(--et-space-3);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface); color: var(--et-fg-2); font-size: var(--et-text-caption);
}
${PAGE} [data-board-pick] select { border: 0; background: transparent; color: inherit; font-size: inherit; }
${PAGE} [data-board-pick] select:focus-visible { outline: none; box-shadow: var(--et-focus-ring); border-radius: var(--et-radius-xs); }
${PAGE} [data-board-mark] { color: var(--et-meta); font-size: var(--et-text-micro); }
${PAGE} [data-views] {
  display: inline-flex; gap: var(--et-space-1); padding: var(--et-space-1);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface);
}
${PAGE} [data-views] button {
  min-height: 32px; padding: 0 var(--et-space-4);
  border: 0; border-radius: var(--et-radius-pill);
  background: transparent; color: var(--et-muted); font-size: var(--et-text-caption); cursor: pointer;
}
${PAGE} [data-views] button[aria-selected='true'] { background: var(--et-surface-3); color: var(--et-fg); }
${PAGE} [data-views] button:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }

/* ── 一句话添加 ── */
${PAGE} [data-quickadd] { display: flex; flex-direction: column; gap: var(--et-space-2); }
${PAGE} [data-quick-field] {
  display: flex; align-items: center; gap: var(--et-space-2);
  padding: var(--et-space-1) var(--et-space-1) var(--et-space-1) var(--et-space-4);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-lg);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
}
${PAGE} [data-quick-field]:focus-within { border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }
${PAGE} [data-quick-field] input {
  flex: 1; min-width: 0; height: 40px; border: 0; background: transparent;
  color: var(--et-fg); font-size: var(--et-text-body);
}
${PAGE} [data-quick-field] input:focus-visible { outline: none; box-shadow: none; }
${PAGE} [data-quick-field] input::placeholder { color: var(--et-meta); }
${PAGE} [data-hint] { color: var(--et-meta); font-size: var(--et-text-meta); }
${PAGE} [data-parse] {
  display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap;
  padding: var(--et-space-2) var(--et-space-3);
  border-radius: var(--et-radius-md); background: var(--et-surface-2);
  color: var(--et-muted); font-size: var(--et-text-meta);
}
${PAGE} [data-parse][data-preview='true'] {
  border: 1px dashed var(--et-border);
  background: transparent;
}
/* 页内成功提示(完成滚动/新建成功;与逾期提醒条同形不同色,不是 toast) */
${PAGE} [data-flash] {
  display: flex; align-items: center; gap: var(--et-space-3);
  padding: var(--et-space-3) var(--et-space-4);
  border: 1px solid color-mix(in oklab, var(--et-jade), transparent 70%);
  border-radius: var(--et-radius-md);
  background: color-mix(in oklab, var(--et-jade), transparent 92%);
  color: var(--et-fg-2); font-size: var(--et-text-caption);
}
${PAGE} [data-flash][data-tone='note'] {
  border-color: var(--et-border);
  background: var(--et-surface-2);
  color: var(--et-muted);
}
${PAGE} [data-flash] [data-grow] { flex: 1; min-width: 0; }
${PAGE} .eb-chip {
  display: inline-flex; align-items: center; gap: var(--et-space-1);
  min-height: 28px; padding: 0 var(--et-space-3);
  border-radius: var(--et-radius-pill); background: var(--et-surface-3);
  color: var(--et-fg-2); font-size: var(--et-text-meta); white-space: nowrap;
}
${PAGE} .eb-chip[data-tone='warn'] { background: var(--et-warn-soft); color: var(--et-warn); }
${PAGE} .eb-chip[data-tone='danger'] { background: var(--et-danger-soft); color: var(--et-danger); }
${PAGE} .eb-chip[data-tone='jade'] { background: color-mix(in oklab, var(--et-jade), transparent 86%); color: var(--et-jade); }
${PAGE} .eb-chip[data-tone='mono'] { font-family: var(--et-font-mono); font-size: var(--et-text-micro); color: var(--et-meta); }

/* ── 提醒条(页内提示,不是 toast) ── */
${PAGE} [data-notice] {
  display: flex; align-items: center; gap: var(--et-space-3);
  padding: var(--et-space-3) var(--et-space-4);
  border: 1px solid color-mix(in oklab, var(--et-warn), transparent 70%);
  border-radius: var(--et-radius-md);
  background: var(--et-warn-soft); color: var(--et-warn);
  font-size: var(--et-text-caption);
}
${PAGE} [data-notice] [data-grow] { flex: 1; min-width: 0; }
${PAGE} [data-notice] strong { font-weight: 500; }
${PAGE} [data-error] {
  padding: var(--et-space-3) var(--et-space-4);
  border: 1px solid color-mix(in oklab, var(--et-danger), transparent 70%);
  border-radius: var(--et-radius-md);
  background: var(--et-danger-soft); color: var(--et-danger);
  font-size: var(--et-text-caption); overflow-wrap: anywhere;
}

/* ── 看板 ── */
${PAGE} [data-kanban] { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--et-space-4); align-items: start; }
${PAGE} [data-col] {
  display: flex; flex-direction: column; gap: var(--et-space-2);
  min-height: 200px; padding: var(--et-space-2);
  border-radius: var(--et-radius-lg); background: var(--et-surface-2);
  transition: background var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
${PAGE} [data-col][data-drop-over='true'] {
  background: var(--et-accent-soft);
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--et-accent), transparent 60%);
}
${PAGE} [data-col-head] { display: flex; align-items: center; gap: var(--et-space-2); padding: var(--et-space-1) var(--et-space-2) var(--et-space-2); }
${PAGE} [data-col-label] { font-size: var(--et-text-caption); color: var(--et-fg-2); }
${PAGE} [data-col-count] { margin-left: auto; font-size: var(--et-text-meta); color: var(--et-meta); font-variant-numeric: tabular-nums; }

/* 状态点:色 + 形 + 字(形 = 空心/实心;字在列头与卡片 chip 里) */
${PAGE} [data-dot] { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; }
${PAGE} [data-dot]::before {
  content: ''; width: 9px; height: 9px;
  border-radius: var(--et-radius-pill); border: 1.5px solid var(--et-meta);
}
${PAGE} [data-dot][data-status='doing']::before { border-color: var(--et-accent); background: var(--et-accent); }
${PAGE} [data-dot][data-status='done']::before { border-color: var(--et-jade); background: var(--et-jade); }

${PAGE} [data-card] {
  display: flex; flex-direction: column; gap: var(--et-space-2);
  padding: var(--et-space-3);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-sm);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
  cursor: grab; touch-action: manipulation;
  transition: box-shadow var(--et-motion-fast) var(--et-ease), transform var(--et-motion-fast) var(--et-ease);
}
${PAGE} @media (hover: hover) and (pointer: fine) { [data-card]:hover { box-shadow: var(--et-shadow-r2); transform: translateY(-2px); } }
${PAGE} [data-card]:focus-visible { outline: none; box-shadow: var(--et-focus-ring), var(--et-shadow-r2); }
${PAGE} [data-card][data-dragging='true'] { opacity: 0.4; }
${PAGE} [data-card][data-picked='true'] { box-shadow: var(--et-focus-ring), var(--et-shadow-r2); }
${PAGE} [data-card][data-overdue='true'] { border-color: color-mix(in oklab, var(--et-danger), transparent 72%); }
${PAGE} [data-card][data-done='true'] [data-card-title] { color: var(--et-muted); text-decoration: line-through; }
${PAGE} [data-card-title] { font-size: var(--et-text-caption); color: var(--et-fg); line-height: var(--et-leading-snug); overflow-wrap: anywhere; }
${PAGE} [data-card-meta] { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; font-size: var(--et-text-meta); color: var(--et-meta); }
${PAGE} [data-assignee] { display: inline-flex; align-items: center; gap: var(--et-space-1); }
${PAGE} .eb-avatar {
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; border-radius: var(--et-radius-pill);
  background: var(--et-surface-3); color: var(--et-fg-2);
  font-family: var(--et-font-display); font-size: var(--et-text-micro);
}

/* ── 日历 ── */
${PAGE} [data-cal-head] { display: flex; align-items: center; gap: var(--et-space-2); flex-wrap: wrap; }
${PAGE} [data-cal-month] { font-family: var(--et-font-display); font-size: var(--et-text-h3); font-weight: 600; }
${PAGE} [data-cal-note] { color: var(--et-meta); font-size: var(--et-text-meta); }
${PAGE} [data-cal-nav] { display: inline-flex; gap: var(--et-space-1); margin-left: auto; }
${PAGE} [data-cal-weekdays], ${PAGE} [data-cal-grid] { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--et-space-2); }
${PAGE} [data-cal-weekdays] { margin-top: var(--et-space-2); }
${PAGE} [data-cal-weekdays] span { text-align: center; padding: var(--et-space-1) 0; color: var(--et-meta); font-size: var(--et-text-meta); }
${PAGE} [data-cal-grid] { margin-top: var(--et-space-1); }
${PAGE} [data-day] {
  display: flex; flex-direction: column; gap: var(--et-space-1);
  min-height: 92px; padding: var(--et-space-2);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface);
  transition: background var(--et-motion-fast) var(--et-ease), box-shadow var(--et-motion-fast) var(--et-ease);
}
${PAGE} [data-day][data-outside='true'] { background: transparent; border-color: transparent; }
${PAGE} [data-day][data-outside='true'] [data-daynum] { color: var(--et-meta); }
${PAGE} [data-day][data-today='true'] { border-color: color-mix(in oklab, var(--et-accent), transparent 55%); }
${PAGE} [data-day][data-drop-over='true'] {
  background: var(--et-accent-soft);
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--et-accent), transparent 60%);
}
${PAGE} [data-daynum] { display: flex; align-items: center; gap: var(--et-space-1); color: var(--et-fg-2); font-size: var(--et-text-meta); font-variant-numeric: tabular-nums; }
${PAGE} [data-daynum] [data-weekend] { color: var(--et-meta); }
${PAGE} [data-today-tag] {
  margin-left: auto; padding: 0 var(--et-space-2);
  border-radius: var(--et-radius-pill); background: var(--et-accent-soft);
  color: var(--et-accent); font-size: var(--et-text-micro);
}
${PAGE} [data-day-items] { display: flex; flex-direction: column; gap: var(--et-space-1); }
${PAGE} [data-pill] {
  display: block; padding: 2px var(--et-space-2);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-xs);
  background: var(--et-surface-2); color: var(--et-fg-2);
  font-size: var(--et-text-micro); line-height: 1.5;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  cursor: grab; touch-action: manipulation;
}
${PAGE} [data-pill]:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
${PAGE} [data-pill][data-done='true'] { color: var(--et-meta); text-decoration: line-through; }
${PAGE} [data-pill][data-overdue='true'] { border-color: color-mix(in oklab, var(--et-danger), transparent 70%); color: var(--et-danger); }
/* 重复任务的未来周期:虚线 = 计划中、还没到(只读,不可拖) */
${PAGE} [data-pill][data-virtual='true'] {
  border-style: dashed;
  border-color: var(--et-border);
  background: transparent;
  color: var(--et-meta);
}
/* 日程:青玉浅底;跨天段左侧 3px 竖条(竖条只出现在无圆角的段上) */
${PAGE} [data-pill][data-kind='event'] {
  border-color: color-mix(in oklab, var(--et-jade), transparent 62%);
  background: color-mix(in oklab, var(--et-jade), transparent 90%);
  color: var(--et-fg-2);
}
${PAGE} [data-pill][data-span] { border-left: 3px solid var(--et-jade); border-radius: 0; }
${PAGE} [data-day-more] { color: var(--et-meta); font-size: var(--et-text-micro); }
${PAGE} [data-day-dots] { display: none; }
${PAGE} [data-day-dots] i { width: 6px; height: 6px; border-radius: var(--et-radius-pill); background: var(--et-meta); }
${PAGE} [data-day-dots] i[data-kind='event'] { background: var(--et-jade); }
${PAGE} [data-day-dots] i[data-kind='virtual'] { background: transparent; border: 1px solid var(--et-meta); }
${PAGE} [data-day-dots] i[data-overdue='true'] { background: var(--et-danger); }

/* ── 清单 ── */
${PAGE} [data-list-groups] { display: flex; flex-direction: column; gap: var(--et-space-5); }
${PAGE} [data-group-head] { display: flex; align-items: baseline; gap: var(--et-space-2); margin-bottom: var(--et-space-2); }
${PAGE} [data-group-head] h2 { margin: 0; font-family: var(--et-font-display); font-size: var(--et-text-lead); font-weight: 600; }
${PAGE} [data-group-head] [data-count] { color: var(--et-meta); font-size: var(--et-text-meta); }
${PAGE} [data-rows] { display: flex; flex-direction: column; gap: var(--et-space-2); }
${PAGE} [data-row] {
  display: flex; align-items: center; gap: var(--et-space-3);
  min-height: 56px; padding: var(--et-space-2) var(--et-space-3);
  border: 1px solid var(--et-border-soft); border-radius: var(--et-radius-md);
  background: var(--et-surface); box-shadow: var(--et-shadow-r1);
  text-align: left; cursor: pointer;
  transition: box-shadow var(--et-motion-fast) var(--et-ease), transform var(--et-motion-fast) var(--et-ease);
}
${PAGE} @media (hover: hover) and (pointer: fine) { [data-row]:hover { box-shadow: var(--et-shadow-r2); transform: translateY(-1px); } }
${PAGE} [data-row]:focus-visible { outline: none; box-shadow: var(--et-focus-ring), var(--et-shadow-r2); }
${PAGE} [data-row][data-done='true'] [data-row-title] { color: var(--et-muted); text-decoration: line-through; }
${PAGE} [data-check] {
  flex: none; width: 22px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1.5px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: transparent; color: transparent; cursor: pointer;
}
${PAGE} [data-check][aria-pressed='true'] { background: var(--et-jade); border-color: var(--et-jade); color: var(--et-surface); }
${PAGE} [data-check]:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
${PAGE} [data-row-body] { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
${PAGE} [data-row-title] { font-size: var(--et-text-caption); color: var(--et-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
${PAGE} [data-row-sub] { display: flex; gap: var(--et-space-2); flex-wrap: wrap; color: var(--et-meta); font-size: var(--et-text-meta); }
${PAGE} [data-row-sub] [data-danger] { color: var(--et-danger); }
${PAGE} [data-empty] {
  padding: var(--et-space-4);
  border: 1px dashed var(--et-border); border-radius: var(--et-radius-md);
  color: var(--et-meta); font-size: var(--et-text-caption);
}

/* ── 抽屉(页内层叠,不是全屏遮罩) ── */
[data-eterna-board='drawer'] {
  position: fixed; top: var(--et-gutter); right: var(--et-gutter); bottom: var(--et-gutter);
  z-index: 100;
  display: flex; flex-direction: column; gap: var(--et-space-4);
  width: min(400px, calc(100% - 32px));
  padding: var(--et-space-5);
  overflow-y: auto;
  border: 1px solid var(--et-border); border-radius: var(--et-radius-lg);
  background: var(--et-surface); box-shadow: var(--et-shadow-r3);
  color: var(--et-fg); font-size: var(--et-text-body); font-weight: 400; line-height: var(--et-leading-body);
}
[data-eterna-board='drawer'] *, [data-eterna-board='drawer'] *::before { box-sizing: border-box; min-width: 0; }
[data-eterna-board='drawer'] [data-drawer-head] { display: flex; align-items: flex-start; gap: var(--et-space-2); }
[data-eterna-board='drawer'] [data-drawer-head] [data-titles] { flex: 1; min-width: 0; }
[data-eterna-board='drawer'] h2 { margin: 0; font-family: var(--et-font-display); font-size: var(--et-text-h3); font-weight: 600; line-height: var(--et-leading-snug); }
[data-eterna-board='drawer'] [data-sub] { color: var(--et-meta); font-size: var(--et-text-meta); }
[data-eterna-board='drawer'] [data-tabs] {
  display: inline-flex; gap: var(--et-space-1); padding: var(--et-space-1);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
  background: var(--et-surface);
}
[data-eterna-board='drawer'] [data-tabs] button {
  min-height: 32px; padding: 0 var(--et-space-4);
  border: 0; border-radius: var(--et-radius-pill);
  background: transparent; color: var(--et-muted); font-size: var(--et-text-caption); cursor: pointer;
}
[data-eterna-board='drawer'] [data-tabs] button[aria-selected='true'] { background: var(--et-surface-3); color: var(--et-fg); }
[data-eterna-board='drawer'] [data-tabs] button:focus-visible { outline: none; box-shadow: var(--et-focus-ring); }
[data-eterna-board='drawer'] [data-composer] { display: flex; flex-direction: column; gap: var(--et-space-4); }
[data-eterna-board='drawer'] [data-when] { display: grid; grid-template-columns: 1fr auto; gap: var(--et-space-2); }
[data-eterna-board='drawer'] [data-when] input[type='time'] { width: auto; min-width: 112px; }
[data-eterna-board='drawer'] [data-field] > [data-hint],
[data-eterna-board='drawer'] [data-repeat-note] {
  margin: 0; color: var(--et-meta); font-size: var(--et-text-meta); line-height: var(--et-leading-body);
}
[data-eterna-board='drawer'] [data-field] { display: flex; flex-direction: column; gap: var(--et-space-1); }
[data-eterna-board='drawer'] [data-field] > label { color: var(--et-muted); font-size: var(--et-text-meta); }
[data-eterna-board='drawer'] [data-pair] { display: grid; grid-template-columns: 1fr 1fr; gap: var(--et-space-3); }
[data-eterna-board='drawer'] input, [data-eterna-board='drawer'] select, [data-eterna-board='drawer'] textarea {
  width: 100%; min-height: 40px; padding: 0 var(--et-space-3);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface-3); color: var(--et-fg); font-size: var(--et-text-caption);
}
[data-eterna-board='drawer'] textarea { min-height: 88px; padding: var(--et-space-2) var(--et-space-3); resize: vertical; line-height: var(--et-leading-body); }
[data-eterna-board='drawer'] input:focus-visible, [data-eterna-board='drawer'] select:focus-visible,
[data-eterna-board='drawer'] textarea:focus-visible { outline: none; border-color: var(--et-accent); box-shadow: var(--et-focus-ring); }
[data-eterna-board='drawer'] [data-foot] {
  display: flex; align-items: center; gap: var(--et-space-2);
  margin-top: auto; padding-top: var(--et-space-3); border-top: 1px solid var(--et-border-soft);
}
[data-eterna-board='drawer'] [data-foot] [data-grow] { flex: 1; }
[data-eterna-board='drawer'] [data-dirty] { color: var(--et-muted); font-size: var(--et-text-meta); }
[data-eterna-board='drawer'] [data-member-row] {
  display: flex; align-items: center; gap: var(--et-space-3);
  padding: var(--et-space-2) 0; border-bottom: 1px solid var(--et-border-soft);
}
[data-eterna-board='drawer'] [data-member-row]:last-child { border-bottom: 0; }
[data-eterna-board='drawer'] [data-who] { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
[data-eterna-board='drawer'] [data-who] [data-name] { font-size: var(--et-text-caption); }
[data-eterna-board='drawer'] [data-who] [data-tenants] { display: flex; gap: var(--et-space-1); align-items: center; color: var(--et-meta); font-size: var(--et-text-meta); }
[data-eterna-board='drawer'] [data-invite-box] {
  display: flex; flex-direction: column; gap: var(--et-space-2);
  padding: var(--et-space-3); border-radius: var(--et-radius-md); background: var(--et-surface-2);
  color: var(--et-muted); font-size: var(--et-text-meta);
}
[data-eterna-board='drawer'] [data-invite-box] code {
  padding: var(--et-space-2); border-radius: var(--et-radius-xs); background: var(--et-surface);
  color: var(--et-fg-2); font-family: var(--et-font-mono); font-size: var(--et-text-micro); word-break: break-all;
}
[data-eterna-board='drawer'] [data-activity-item] { display: flex; gap: var(--et-space-2); color: var(--et-muted); font-size: var(--et-text-meta); }
[data-eterna-board='drawer'] [data-activity-item] [data-when] { flex: none; color: var(--et-meta); font-variant-numeric: tabular-nums; }

/* 拖拽幽灵(z-index 取自允许集合) */
[data-eterna-board-ghost] {
  position: fixed; z-index: 200; pointer-events: none;
  max-width: 280px; padding: var(--et-space-2) var(--et-space-3);
  border: 1px solid var(--et-border); border-radius: var(--et-radius-sm);
  background: var(--et-surface); box-shadow: var(--et-shadow-r3);
  color: var(--et-fg); font-size: var(--et-text-meta);
  transform: translate(-50%, -50%) rotate(-1deg);
}

/* ── 设置分区 ── */
[data-eterna-board='settings'] {
  box-sizing: border-box;
  display: flex; flex-direction: column; gap: var(--et-space-3);
  color: var(--et-fg); font-size: var(--et-text-body); font-weight: 400; line-height: var(--et-leading-body);
}
[data-eterna-board='settings'] [data-hint] { margin: 0; color: var(--et-muted); font-size: var(--et-text-caption); }
[data-eterna-board='settings'] [data-kv] { display: flex; gap: var(--et-space-2); font-size: var(--et-text-caption); color: var(--et-fg-2); }
[data-eterna-board='settings'] [data-kv] span:first-child { color: var(--et-meta); min-width: 96px; }

/* ── 响应式:1100 三栏降两栏 / 760 侧栏隐藏 / 640 单列 ── */
@media (max-width: 1100px) {
  ${PAGE} [data-kanban] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  ${PAGE} [data-kanban] [data-col]:last-child { grid-column: span 2; }
}
@media (max-width: 760px) {
  ${PAGE} { --et-gutter: 16px; padding: var(--et-gutter); }
  [data-eterna-board='drawer'] {
    top: auto; left: var(--et-gutter); right: var(--et-gutter); bottom: var(--et-gutter);
    width: auto; max-height: 78%;
  }
  ${PAGE} [data-kanban] { display: flex; overflow-x: auto; gap: var(--et-space-3); padding-bottom: var(--et-space-2); }
  ${PAGE} [data-kanban] [data-col] { flex: 0 0 280px; }
  ${PAGE} [data-day] { min-height: 84px; }
}
@media (max-width: 640px) {
  ${PAGE} [data-kanban] [data-col] { flex: 0 0 84%; }
  ${PAGE} [data-cal-weekdays], ${PAGE} [data-cal-grid] { gap: var(--et-space-1); }
  ${PAGE} [data-day] { min-height: 56px; padding: var(--et-space-1); }
  ${PAGE} [data-day-items] { display: none; }
  ${PAGE} [data-day-dots] { display: flex; flex-wrap: wrap; gap: 3px; }
  [data-eterna-board='drawer'] [data-pair] { grid-template-columns: 1fr; }
  ${PAGE} [data-head] [data-actions] { width: 100%; }
  ${PAGE} [data-head] [data-actions] .eb-btn { flex: 1 1 0; }
  ${PAGE} [data-quick-field] .eb-btn span { display: none; }
}

/* 动效预算:常驻循环 0 处;reduced-motion 去掉位移 */
@media (prefers-reduced-motion: reduce) {
  ${PAGE} *, ${PAGE} *::before { transition-duration: 120ms !important; animation: none !important; }
  /* 悬停位移在降动效下归零。按 56 号 §8 关进 hover 门控:触屏没有悬停态,
     但卡片/行的 :active 可达路径不受影响。 */
  @media (hover: hover) and (pointer: fine) {
    ${PAGE} [data-card]:hover, ${PAGE} [data-row]:hover { transform: none; }
  }
}
`

/**
 * 注入令牌与样式(幂等;返回 disposer)。
 *
 * @param options.bridge - true(默认)= 应用内,经 DSH 桥接跟随产品壳深浅主题;
 *   false = 独立验收页/本地 harness,由页面自己切 `data-eterna-theme`。
 */
export function injectBoardStyles(options: { readonly bridge?: boolean } = {}): () => void {
  const disposeTokens = injectDesignTokens({ bridge: options.bridge ?? true })
  const id = 'eterna-board-styles'
  const existing = document.getElementById(id)
  if (existing !== null) {
    if (existing.textContent !== BOARD_CSS) existing.textContent = BOARD_CSS
    return () => {
      existing.remove()
      disposeTokens()
    }
  }
  const style = document.createElement('style')
  style.id = id
  style.textContent = BOARD_CSS
  document.head.append(style)
  return () => {
    style.remove()
    disposeTokens()
  }
}
