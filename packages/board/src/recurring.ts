/**
 * 重复物化与到期提醒:纯函数(无 I/O、无时钟副作用),服务面只负责落库与去重。
 *
 * ## 为什么物化而不是"读时展开"
 * 日历/看板/清单三处都要按窗口读同一批数据。读时展开意味着三处各写一遍展开
 * 逻辑(迟早不一致),且"勾掉本次"没法表达(展开出来的实例没有 id)。物化成
 * 独立行后:实例可单独改期/指派/完成,模板只负责再生。
 *
 * ## 月末规则
 * 每月重复按"起始日的号"对齐;该月没有这一天(31 号遇 2 月)取当月最后一天。
 * 这是日历产品里最不容易让人意外的行为——不往后顺延到下月 1 号。
 */
import type { Repeat, Task } from './types.ts'
import { addDays, diffDays, parseYmd, ymd } from './parse.ts'

/** 一次重复展开的输入。 */
export interface OccurrenceInput {
  readonly repeat: Repeat
  /** 模板的起始日(有排期用排期日,否则截止日;都没有则调用方不物化)。 */
  readonly startOn: string
  readonly until?: string | null
  /** 窗口(含两端)。 */
  readonly from: string
  readonly to: string
}

/** 某月的天数。 */
function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

/**
 * 展开窗口内的重复日期。
 *
 * @param input - 规则与窗口。
 * @returns 升序 `YYYY-MM-DD`(重复规则为 none 时返回单日或空)。
 */
export function occurrenceDates(input: OccurrenceInput): readonly string[] {
  const start = parseYmd(input.startOn)
  const from = parseYmd(input.from)
  const to = parseYmd(input.to)
  if (start === undefined || from === undefined || to === undefined) return []
  const until = input.until === null || input.until === undefined ? undefined : parseYmd(input.until)
  if (input.repeat === 'none') {
    return input.startOn >= input.from && input.startOn <= input.to ? [input.startOn] : []
  }

  const out: string[] = []
  const upper = until !== undefined && ymd(until) < input.to ? ymd(until) : input.to

  if (input.repeat === 'daily' || input.repeat === 'weekly') {
    const step = input.repeat === 'daily' ? 1 : 7
    // 从起点向后跳到窗口:保持对齐,不做"窗口内从头数"的近似。
    const ahead = Math.max(0, Math.ceil(diffDays(input.from, input.startOn) / step))
    let cursor = addDays(start, ahead * step)
    while (ymd(cursor) <= upper) {
      out.push(ymd(cursor))
      cursor = addDays(cursor, step)
    }
    return out
  }

  // 每月:按起始日号对齐,月末不足取当月最后一天。
  const anchorDay = start.getDate()
  let year = start.getFullYear()
  let month = start.getMonth()
  // 先把游标推到窗口起始月之前一个月,循环内再过滤。
  const fromYear = from.getFullYear()
  const fromMonth = from.getMonth()
  while (year < fromYear || (year === fromYear && month < fromMonth)) {
    month += 1
    if (month > 11) { month = 0; year += 1 }
  }
  for (let guard = 0; guard < 240; guard += 1) {
    const day = Math.min(anchorDay, daysInMonth(year, month))
    const value = ymd(new Date(year, month, day))
    if (value > upper) break
    if (value >= input.from) out.push(value)
    month += 1
    if (month > 11) { month = 0; year += 1 }
  }
  return out
}

/** 一条到期提醒。 */
export interface DueReminder {
  readonly taskId: string
  readonly kind: 'due' | 'overdue'
  /** 逾期天数(kind=due 时为 0)。 */
  readonly days: number
}

/**
 * 计算今日到期与逾期(只看得见未完成、且有截止日的任务)。
 *
 * @param tasks - 当前可见任务。
 * @param today - 今日 `YYYY-MM-DD`。
 */
export function dueReminders(tasks: readonly Task[], today: string): readonly DueReminder[] {
  const out: DueReminder[] = []
  for (const task of tasks) {
    if (task.status === 'done') continue
    if (task.dueOn === null || task.dueOn === '') continue
    const days = diffDays(today, task.dueOn)
    if (days > 0) out.push({ taskId: task.id, kind: 'overdue', days })
    else if (days === 0) out.push({ taskId: task.id, kind: 'due', days: 0 })
  }
  return out
}

/** 日历格(月视图固定 42 格,周一为首列)。 */
export interface CalendarCell {
  readonly date: string
  readonly day: number
  readonly outside: boolean
  readonly today: boolean
}

/**
 * 构建月视图 42 格(周一为首列)。
 *
 * @param cursor - 该月任意一天。
 * @param today - 今日 `YYYY-MM-DD`(高亮用)。
 * @returns 42 格,含相邻月的补位。
 */
export function buildMonthGrid(cursor: Date, today: string): readonly CalendarCell[] {
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1)
  // 周一为 0:getDay() 的周日是 0,这里要挪一位。
  const offset = (first.getDay() + 6) % 7
  const start = addDays(first, -offset)
  const cells: CalendarCell[] = []
  for (let index = 0; index < 42; index += 1) {
    const date = addDays(start, index)
    const value = ymd(date)
    cells.push({
      date: value,
      day: date.getDate(),
      outside: date.getMonth() !== cursor.getMonth(),
      today: value === today,
    })
  }
  return cells
}

/** 日程在某天是否可见(含跨天区间)。 */
export function eventCoversDay(startOn: string, endOn: string, day: string): boolean {
  return day >= startOn && day <= endOn
}

/**
 * 重复实例的唯一键(存储层用来幂等)。
 *
 * @param boardId - 看板 id(个人空间为 null)。
 * @param templateId - 模板任务 id。
 * @param date - 实例排期日。
 */
export function occurrenceKey(boardId: string | null, templateId: string, date: string): string {
  return `${boardId ?? 'personal'}:${templateId}:${date}`
}
