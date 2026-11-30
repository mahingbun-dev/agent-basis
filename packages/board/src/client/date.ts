/**
 * 客户端日期工具:直接复用服务端的解析/月历纯函数(一份实现,两处同答案)。
 *
 * 这里只补"分组"与展示格式——它们依赖产品口径(今天/本周/以后/无日期),
 * 与存储无关,放客户端。
 */
import { addDays, describeDay, diffDays, parseYmd, startOfWeek, ymd } from '../parse.ts'
import { buildMonthGrid, describeRepeat, eventCoversDay, occurrenceDates } from '../recurring.ts'
import type { EventView, TaskView } from './api.ts'

export { addDays, buildMonthGrid, describeDay, describeRepeat, diffDays, eventCoversDay, occurrenceDates, parseYmd, startOfWeek, ymd }

/** 今日 `YYYY-MM-DD`(本地)。 */
export function today(): string {
  return ymd(new Date())
}

/** 是否逾期(未完成、有截止日、截止日早于今天)。 */
export function isOverdue(task: TaskView, now: string): boolean {
  return task.dueOn !== null && task.status !== 'done' && task.dueOn < now
}

/** 逾期天数。 */
export function overdueDays(task: TaskView, now: string): number {
  return task.dueOn === null ? 0 : diffDays(now, task.dueOn)
}

/** 清单分组键。 */
export type ListGroup = 'today' | 'week' | 'later' | 'nodate' | 'done'

/**
 * 清单分组:逾期一律归「今天」(逾期项是今天要处理的),与看板提示条一致。
 */
export function listGroupOf(task: TaskView, now: string): ListGroup {
  if (task.status === 'done') return 'done'
  if (isOverdue(task, now) || task.scheduledOn === now || task.dueOn === now) return 'today'
  if (task.scheduledOn !== null && task.scheduledOn > now) {
    const weekEnd = ymd(addDays(startOfWeek(parseYmd(now) ?? new Date()), 6))
    if (task.scheduledOn <= weekEnd) return 'week'
  }
  if (task.scheduledOn === null && task.dueOn === null) return 'nodate'
  return 'later'
}

/** 分组的中文标题与顺序。 */
export const LIST_GROUPS: readonly { readonly key: ListGroup; readonly label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'week', label: '本周' },
  { key: 'later', label: '以后' },
  { key: 'nodate', label: '无日期' },
  { key: 'done', label: '已完成' },
]

/** 日期短标签(卡片/行用;「今天/明天」优先)。 */
export function dayLabel(value: string, now: string): string {
  return describeDay(value, now)
}

/** 日期 + 可选时刻(「今天 20:00」/「12月4日 · 周五 20:00」;无时刻退化为日期)。 */
export function whenLabel(value: string, time: string | null, now: string): string {
  return time === null ? describeDay(value, now) : `${describeDay(value, now)} ${time}`
}

/** 重复规则的中文描述(带锚点:「每周五」/「每月5号」)。 */
export function repeatText(task: Pick<TaskView, 'repeat' | 'repeatAnchorOn'>): string {
  return describeRepeat(task.repeat, task.repeatAnchorOn)
}

/** 重复任务是否已经终止(越过结束日后收口)。 */
export function repeatEnded(task: Pick<TaskView, 'repeat' | 'repeatUntil' | 'repeatDoneCount' | 'status'>): boolean {
  return task.repeat !== 'none' && task.status === 'done' && task.repeatDoneCount > 0
}

/**
 * 某天的重复虚拟实例(读时投影;不含真实任务的当天)。
 *
 * 只投影"未来"的周期:严格晚于今天、且严格晚于任务当前排期日。后者必须成立——
 * 锚点起算的历史周期(刚被勾掉的那一期)已经消费过,再画出来就成了"同一期既完成
 * 又待办"(浏览器实测踩到:滚动后上一期日期仍出现虚线胶囊)。
 */
export function virtualOccurrencesOn(
  tasks: readonly TaskView[],
  day: string,
  today: string,
): readonly TaskView[] {
  if (day <= today) return []
  return tasks.filter(task =>
    task.repeat !== 'none'
    && task.status !== 'done'
    && task.scheduledOn !== null
    && task.scheduledOn !== day
    && task.scheduledOn < day
    && occurrenceDates({
      repeat: task.repeat,
      startOn: task.repeatAnchorOn ?? task.scheduledOn,
      until: task.repeatUntil,
      from: day,
      to: day,
    }).includes(day))
}

/** 某天可见的日程(含跨天)。 */
export function eventsOfDay(events: readonly EventView[], day: string): readonly EventView[] {
  return events.filter(event => eventCoversDay(event.startOn, event.endOn, day))
}

/** 某天可见的任务(按排期日)。 */
export function tasksOfDay(tasks: readonly TaskView[], day: string): readonly TaskView[] {
  return tasks.filter(task => task.scheduledOn === day)
}

/** 月份游标(当月 1 号)。 */
export function monthCursor(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), 1)
}

/** 月份标题。 */
export function monthLabel(cursor: Date): string {
  return `${cursor.getFullYear()} 年 ${cursor.getMonth() + 1} 月`
}

/** 上/下个月。 */
export function shiftMonth(cursor: Date, delta: number): Date {
  return new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1)
}

/** 重复规则的中文标签(不带锚点;下拉菜单用)。 */
export function repeatLabel(repeat: TaskView['repeat']): string {
  return repeat === 'daily' ? '每天' : repeat === 'weekly' ? '每周' : repeat === 'monthly' ? '每月' : '不重复'
}

/** 优先级标签。 */
export function priorityLabel(priority: TaskView['priority']): string {
  return priority === 2 ? '紧急' : priority === 1 ? '重要' : '普通'
}

/** 状态标签。 */
export function statusLabel(status: TaskView['status']): string {
  return status === 'todo' ? '待办' : status === 'doing' ? '进行中' : '已完成'
}
