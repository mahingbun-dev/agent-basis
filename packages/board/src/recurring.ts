/**
 * 重复规则与到期提醒:纯函数(无 I/O、无时钟副作用)。
 *
 * ## 为什么不再物化实例(2026-11-30 重设计)
 * v1 按 60 天窗口把重复任务展开成几十行独立任务(`repeat_of` 指向模板)。
 * 用户实证:设「每周」+ 一个开始时间后,库里凭空多出一堆"任务",数量随窗口
 * 大小变化、无法解释;按天重复更是无底洞。业界成熟做法(Todoist / Google
 * Tasks / Things)是**一条任务 + 完成即滚到下一次**:
 *
 * - 库里永远只有一条重复任务;完成 → 同一条滚到下个周期(v2 起在服务面实现);
 * - 未来实例是**读时计算**的投影(日历可显示只读虚拟胶囊),不占存储、不改数据;
 * - 逾期后才完成 → 直接滚到"今天之后"的第一个周期,不补历史(补历史只会制造
 *   一串永远做不完的幽灵任务)。
 *
 * ## 月末规则
 * 每月重复按**种子日的号**对齐(`repeat_anchor_on`,不随完成漂移);该月没有
 * 这一天(31 号遇 2 月)取当月最后一天。这是日历产品里最不容易让人意外的
 * 行为——不往后顺延到下月 1 号。下个月仍回到 31 号(不因为 2 月夹过就永久
 * 变成 28 号)。
 */
import type { Repeat, Task } from './types.ts'
import { addDays, diffDays, parseYmd, WEEKDAY_CN, ymd } from './parse.ts'

/** 一次重复展开的输入(读时投影用)。 */
export interface OccurrenceInput {
  readonly repeat: Repeat
  /** 模板的种子日(读时投影的起点)。 */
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
 * 展开窗口内的重复日期(只读投影;日历虚拟实例用,不落库)。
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

  // 每月:按种子日号对齐,月末不足取当月最后一天。
  const anchorDay = start.getDate()
  let year = start.getFullYear()
  let month = start.getMonth()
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

/** 下一期的输入。 */
export interface NextOccurrenceInput {
  readonly repeat: Repeat
  /** 规则种子日(`repeat_anchor_on`;每月按它的号对齐,不随完成漂移)。 */
  readonly anchorOn: string
  /** 当前这一次的日期(排期日优先,否则截止日)。 */
  readonly currentOn: string
  /** 今天;逾期完成时从这里起算,不补历史。 */
  readonly after: string
  readonly until?: string | null
}

/**
 * 完成本次后应滚到的下一个日期。
 *
 * @returns 严格晚于 `max(currentOn, after)` 的第一个规则日;越过 `until` 返回
 *   null(重复已结束,调用方按"真正完成"收口)。规则为 none / 输入非法也返回 null。
 */
export function nextOccurrence(input: NextOccurrenceInput): string | null {
  if (input.repeat === 'none') return null
  const anchor = parseYmd(input.anchorOn)
  const current = parseYmd(input.currentOn)
  const after = parseYmd(input.after)
  if (anchor === undefined || current === undefined || after === undefined) return null

  const notBefore = input.currentOn > input.after ? input.currentOn : input.after
  const until = input.until === null || input.until === undefined ? undefined : parseYmd(input.until)
  const upper = until === undefined ? undefined : ymd(until)

  if (input.repeat === 'daily' || input.repeat === 'weekly') {
    const step = input.repeat === 'daily' ? 1 : 7
    // 对齐到种子的整步长;严格晚于 notBefore。
    const steps = Math.floor(diffDays(notBefore, input.anchorOn) / step) + 1
    const candidate = ymd(addDays(anchor, Math.max(0, steps) * step))
    if (candidate <= notBefore) return null
    return upper !== undefined && candidate > upper ? null : candidate
  }

  // 每月:从种子月的"号"起逐月推进;短月夹到月末。
  const anchorDay = anchor.getDate()
  let year = anchor.getFullYear()
  let month = anchor.getMonth()
  for (let guard = 0; guard < 240; guard += 1) {
    const day = Math.min(anchorDay, daysInMonth(year, month))
    const value = ymd(new Date(year, month, day))
    if (value > notBefore && value >= input.anchorOn) {
      return upper !== undefined && value > upper ? null : value
    }
    month += 1
    if (month > 11) { month = 0; year += 1 }
  }
  return null
}

/** 重复规则的中文描述(卡片/抽屉/chips/工具共用;每周带星期几、每月带号数)。 */
export function describeRepeat(repeat: Repeat, anchorOn: string | null): string {
  if (repeat === 'none') return '不重复'
  if (repeat === 'daily') return '每天'
  const anchor = anchorOn === null ? undefined : parseYmd(anchorOn)
  if (repeat === 'weekly') {
    return anchor === undefined ? '每周' : `每周${WEEKDAY_CN[anchor.getDay()]}`
  }
  return anchor === undefined ? '每月' : `每月${anchor.getDate()}号`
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
