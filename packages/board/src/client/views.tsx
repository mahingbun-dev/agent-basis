/**
 * 三视图:看板 / 日历 / 清单(受控纯组件,数据与动作全部由 BoardPage 注入)。
 *
 * ## 职责边界
 * 这里只做渲染与命中(`data-task-id` / `data-drop-status` / `data-drop-date`);
 * 乐观更新、回滚、冲突提示都在 BoardPage。三视图因此共享同一份状态与同样的
 * 失败行为。
 *
 * ## 状态三重
 * 状态点 = 形(空心环/实心珠)+ 色 + 字(列头文案、卡片 chip),不靠颜色独立表意。
 *
 * ## 日历上的重复任务(2026-11-30)
 * 库里只有一条重复任务;未来周期的胶囊由 `occurrenceDates` **读时投影**出来,
 * 带 `data-virtual` 且**不带 `data-task-id`**——拖拽命中只认后者,所以虚拟实例
 * 天然拖不动,点击只打开那条真实任务。虚线 + 降低对比度表达"计划中,还没到"。
 */
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import type { EventView, TaskView } from './api.ts'
import {
  buildMonthGrid,
  dayLabel,
  eventsOfDay,
  isOverdue,
  LIST_GROUPS,
  listGroupOf,
  monthLabel,
  overdueDays,
  priorityLabel,
  repeatEnded,
  repeatText,
  tasksOfDay,
  virtualOccurrencesOn,
  whenLabel,
} from './date.ts'
import { STATUS_LABEL, STATUS_ORDER, memberName, type BoardActions } from './ui-types.ts'

/** 键盘回调。 */
export type CardKeyHandler = (event: React.KeyboardEvent<HTMLElement>, task: TaskView) => void

/** 卡片上的信息 chips。 */
function cardChips(task: TaskView, now: string): ReactElement[] {
  const chips: ReactElement[] = []
  if (task.dueOn !== null) {
    chips.push(isOverdue(task, now)
      ? <span key="due" className="eb-chip" data-tone="danger">{`逾期 ${overdueDays(task, now)} 天`}</span>
      : <span key="due" className="eb-chip">{task.dueOn === now ? '今天截止' : `截止 ${whenLabel(task.dueOn, task.dueTime, now)}`}</span>)
  }
  if (task.priority > 0) {
    chips.push(<span key="pri" className="eb-chip" data-tone={task.priority === 2 ? 'danger' : 'warn'}>{priorityLabel(task.priority)}</span>)
  }
  if (task.repeat !== 'none') {
    chips.push(
      <span key="rep" className="eb-chip" data-tone="jade">
        {repeatEnded(task) ? `${repeatText(task)} · 已结束` : repeatText(task)}
      </span>,
    )
  }
  if (task.scheduledOn !== null && task.scheduledOn !== task.dueOn) {
    chips.push(<span key="sch" className="eb-chip">{task.scheduledOn === now ? `排期今天 ${task.scheduledTime ?? ''}`.trim() : whenLabel(task.scheduledOn, task.scheduledTime, now)}</span>)
  }
  return chips
}

/** 一张任务卡。 */
function TaskCard(props: {
  readonly task: TaskView
  readonly actions: BoardActions
  readonly picked: boolean
  readonly onKeyDown: CardKeyHandler
  readonly layout: 'card' | 'row'
}): ReactElement {
  const { task, actions, picked, onKeyDown, layout } = props
  const who = memberName(task.assignee, actions.me)
  const overdue = isOverdue(task, actions.now)
  const common = {
    tabIndex: 0,
    role: 'button',
    'aria-pressed': picked,
    'aria-label': `${task.title},${STATUS_LABEL[task.status]}${overdue ? ',已逾期' : ''};空格拾起,回车打开`,
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => { onKeyDown(event, task) },
  }
  const dropAttrs = {
    'data-task-id': task.id,
  }
  if (layout === 'card') {
    return (
      <div
        data-card=""
        data-overdue={overdue ? 'true' : undefined}
        data-done={task.status === 'done' ? 'true' : undefined}
        data-picked={picked ? 'true' : undefined}
        {...dropAttrs}
        {...common}
        onClick={() => { actions.onOpenTask(task) }}
      >
        <span data-card-title data-drag-label="">{task.title}</span>
        <span data-card-meta>
          {who === '' ? null : who === '我'
            ? <span data-assignee aria-label="负责人:我"><span className="eb-avatar">我</span></span>
            : <span data-assignee><span className="eb-avatar">{who.slice(0, 1)}</span>{who}</span>}
          {cardChips(task, actions.now)}
        </span>
      </div>
    )
  }
  return (
    <div
      data-row=""
      data-done={task.status === 'done' ? 'true' : undefined}
      {...dropAttrs}
      {...common}
      onClick={() => { actions.onOpenTask(task) }}
    >
      <button
        data-check=""
        type="button"
        aria-pressed={task.status === 'done'}
        aria-label={task.repeat === 'none' ? '标记完成' : '完成本次并排到下一次'}
        onClick={(event) => { event.stopPropagation(); actions.onToggleDone(task) }}
      >
        {task.status === 'done' ? <Icon name="check" size={14} /> : null}
      </button>
      <span data-row-body>
        <span data-row-title data-drag-label="">{task.title}</span>
        <span data-row-sub>
          {task.scheduledOn === null || task.scheduledOn === task.dueOn
            ? null
            : <span>{`排期 ${whenLabel(task.scheduledOn, task.scheduledTime, actions.now)}`}</span>}
          {task.dueOn === null ? null : (
            <span data-danger={overdue ? 'true' : undefined}>
              {isOverdue(task, actions.now) ? `逾期 ${overdueDays(task, actions.now)} 天` : `截止 ${whenLabel(task.dueOn, task.dueTime, actions.now)}`}
            </span>
          )}
          {task.repeat === 'none'
            ? null
            : <span>{repeatEnded(task) ? `${repeatText(task)} · 已结束` : repeatText(task)}</span>}
          {who === '' ? null : <span>{who}</span>}
        </span>
      </span>
      {task.priority === 0 ? null : (
        <span className="eb-chip" data-tone={task.priority === 2 ? 'danger' : 'warn'}>{priorityLabel(task.priority)}</span>
      )}
    </div>
  )
}

/** 看板视图。 */
export function KanbanView(props: {
  readonly tasks: readonly TaskView[]
  readonly actions: BoardActions
  readonly pickedId: string | null
  readonly onCardKeyDown: CardKeyHandler
}): ReactElement {
  return (
    <div data-kanban="">
      {STATUS_ORDER.map((status) => {
        const items = props.tasks.filter(task => task.status === status)
        return (
          <div key={status} data-col="" data-drop-status={status}>
            <div data-col-head>
              <span data-dot data-status={status} aria-hidden="true" />
              <span data-col-label>{STATUS_LABEL[status]}</span>
              <span data-col-count>{items.length}</span>
            </div>
            {items.length === 0
              ? <div data-empty="">这一列还空着。用上面那句话加一件,或者从别的列拖过来。</div>
              : items.map(task => (
                <TaskCard
                  key={task.id}
                  task={task}
                  actions={props.actions}
                  picked={props.pickedId === task.id}
                  onKeyDown={props.onCardKeyDown}
                  layout="card"
                />
              ))}
          </div>
        )
      })}
    </div>
  )
}

/** 日历视图(月视图 42 格;按天粒度)。 */
export function CalendarView(props: {
  readonly tasks: readonly TaskView[]
  readonly events: readonly EventView[]
  readonly actions: BoardActions
  readonly pickedId: string | null
  readonly onCardKeyDown: CardKeyHandler
}): ReactElement {
  const { actions } = props
  const cells = buildMonthGrid(actions.month, actions.now)
  return (
    <div>
      <div data-cal-head>
        <button className="eb-icon-btn" type="button" aria-label="上个月" onClick={() => { actions.onShiftMonth(-1) }}>
          <Icon name="chevron-left" size={18} />
        </button>
        <button className="eb-icon-btn" type="button" aria-label="下个月" onClick={() => { actions.onShiftMonth(1) }}>
          <Icon name="chevron-right" size={18} />
        </button>
        <span data-cal-month="">{monthLabel(actions.month)}</span>
        <span data-cal-note="">拖任务改排期;虚线是重复任务的未来周期(只读)</span>
        <div data-cal-nav="">
          <button className="eb-btn" data-size="sm" type="button" onClick={actions.onToday}>今天</button>
        </div>
      </div>
      <div data-cal-weekdays="" aria-hidden="true">
        {['一', '二', '三', '四', '五', '六', '日'].map(day => <span key={day}>{day}</span>)}
      </div>
      <div data-cal-grid="" role="grid" aria-label="月历">
        {cells.map((cell) => {
          const dayTasks = tasksOfDay(props.tasks, cell.date)
          const dayEvents = eventsOfDay(props.events, cell.date)
          const virtual = virtualOccurrencesOn(props.tasks, cell.date, actions.now)
          const items = [
            ...dayEvents.map(event => ({ kind: 'event' as const, event })),
            ...dayTasks.map(task => ({ kind: 'task' as const, task })),
            ...virtual.map(task => ({ kind: 'virtual' as const, task })),
          ]
          return (
            <div
              key={cell.date}
              data-day=""
              data-drop-date={cell.date}
              data-outside={cell.outside ? 'true' : undefined}
              data-today={cell.today ? 'true' : undefined}
              role="gridcell"
              aria-label={dayLabel(cell.date, actions.now)}
            >
              <div data-daynum>
                <span data-weekend={[0, 6].includes(new Date(`${cell.date}T00:00:00`).getDay()) ? 'true' : undefined}>{cell.day}</span>
                {cell.today ? <span data-today-tag="">今天</span> : null}
              </div>
              <div data-day-items>
                {items.slice(0, 3).map((item) => item.kind === 'event' ? (
                  <span
                    key={`e-${item.event.id}`}
                    data-pill=""
                    data-kind="event"
                    data-event-id={item.event.id}
                    data-span={item.event.startOn === item.event.endOn
                      ? undefined
                      : cell.date === item.event.startOn ? 'start' : cell.date === item.event.endOn ? 'end' : 'middle'}
                    data-drag-label=""
                    role="button"
                    tabIndex={0}
                    onClick={() => { actions.onOpenEvent(item.event) }}
                    onKeyDown={(event) => { if (event.key === 'Enter') actions.onOpenEvent(item.event) }}
                  >
                    {item.event.title}
                  </span>
                ) : item.kind === 'virtual' ? (
                  // 虚拟未来周期:无 data-task-id ⇒ 拖拽命中不到;点击打开真实任务。
                  <span
                    key={`v-${item.task.id}-${cell.date}`}
                    data-pill=""
                    data-virtual="true"
                    data-drag-label=""
                    role="button"
                    tabIndex={0}
                    aria-label={`${item.task.title}(重复任务的下一次,只读)`}
                    onClick={() => { actions.onOpenTask(item.task) }}
                    onKeyDown={(event) => { if (event.key === 'Enter') actions.onOpenTask(item.task) }}
                  >
                    {item.task.scheduledTime === null ? item.task.title : `${item.task.scheduledTime} ${item.task.title}`}
                  </span>
                ) : (
                  <span
                    key={`t-${item.task.id}`}
                    data-pill=""
                    data-task-id={item.task.id}
                    data-done={item.task.status === 'done' ? 'true' : undefined}
                    data-overdue={isOverdue(item.task, actions.now) ? 'true' : undefined}
                    data-drag-label=""
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => { props.onCardKeyDown(event, item.task) }}
                    onClick={() => { actions.onOpenTask(item.task) }}
                  >
                    {item.task.scheduledTime === null ? item.task.title : `${item.task.scheduledTime} ${item.task.title}`}
                  </span>
                ))}
                {items.length > 3 ? <span data-day-more="">{`还有 ${items.length - 3} 项`}</span> : null}
              </div>
              <div data-day-dots="" aria-hidden="true">
                {items.map((item, index) => item.kind === 'event'
                  ? <i key={`de-${index}`} data-kind="event" />
                  : item.kind === 'virtual'
                    ? <i key={`dv-${index}`} data-kind="virtual" />
                    : <i key={`dt-${index}`} data-overdue={isOverdue(item.task, actions.now) ? 'true' : undefined} />)}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** 清单视图。 */
export function ListView(props: {
  readonly tasks: readonly TaskView[]
  readonly actions: BoardActions
  readonly pickedId: string | null
  readonly onCardKeyDown: CardKeyHandler
}): ReactElement {
  return (
    <div data-list-groups="">
      {LIST_GROUPS.map((group) => {
        const items = props.tasks.filter(task => listGroupOf(task, props.actions.now) === group.key)
        if (items.length === 0 && group.key !== 'nodate') return null
        return (
          <section key={group.key}>
            <div data-group-head>
              <h2>{group.label}</h2>
              <span data-count="">{`${items.length} 项`}</span>
            </div>
            <div data-rows="">
              {items.length === 0
                ? <div data-empty="">识别不出日期的都落在这里,不会被猜成今天。</div>
                : items.map(task => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    actions={props.actions}
                    picked={props.pickedId === task.id}
                    onKeyDown={props.onCardKeyDown}
                    layout="row"
                  />
                ))}
            </div>
          </section>
        )
      })}
    </div>
  )
}
