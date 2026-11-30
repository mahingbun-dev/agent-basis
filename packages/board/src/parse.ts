/**
 * 一句话解析:中文自然语言 → 任务/日程草稿(日期级 + 可选时刻)。
 *
 * ## 为什么自己写而不引 chrono-node
 * 1. 本仓库没有任何日期解析依赖(chrono-node / date-fns / dayjs 均不在 lockfile);
 *    上游 `dsh-util-time` 只认严格格式 / Cron / RRULE,不认自然语言。
 * 2. 我们的语法面很窄(日期 + 分钟级时刻),自写可完全测试,且**页面与工具共用
 *    同一份实现**——两处解析出不同答案才是真正的产品事故。
 *
 * ## 铁律:拿不准就不落日期
 * 解析失败返回 `scheduledOn: null`,由调用方落「无日期」分组,并在 UI 明说。
 * 绝不默认"今天"——猜错日期的代价比留空大得多。**唯一例外**:说了重复
 * (每天/每周/每月)却没给起点时落今天——重复任务必须有一条"下一次",
 * 与 Todoist「重复任务总有日期,默认今天」同口径。
 *
 * ## 重复词与日期是同一个词(2026-11-30 修复)
 * 「每周五」必须整体识别成「每周 + 周五锚点」;早期实现先吃「每周」再找日期,
 * `周五` 被拆成裸「五」进了标题(用户实证:「五晚上复盘周进度」)。现在
 * {@link findRepeat} 一次吃掉整词并带出星期/号数锚点,`findDate` 不再参与。
 *
 * ## 时刻(2026-11-30 起)
 * 用户的抱怨清单里「每周五晚上」的「晚上」被静默丢弃。现在时刻是**一等字段**:
 * `HH:MM` / `下午三点` / `晚上八点半` / 裸时段词(晚上→20:00)都解析成
 * `scheduledTime|dueTime`。只有两种诚实兜底:日程(日期级)或没日期——时刻
 * 记进 `ignoredTime`,UI 显示「已忽略时刻」,不假装支持也不让时刻混进标题。
 */
import type { ParsedCapture, Priority, Repeat } from './types.ts'

/** 中文数字 → 阿拉伯数字(时刻 0–24 与每月号数 1–31)。 */
const CN_NUM: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19,
  二十: 20, 二十一: 21, 二十二: 22, 二十三: 23, 二十四: 24, 二十五: 25, 二十六: 26,
  二十七: 27, 二十八: 28, 二十九: 29, 三十: 30, 三十一: 31,
}

/** 周一为首日的中文星期序(下标 = getDay())。 */
export const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'] as const

/** 裸时段词的默认小时(业界惯例:日历应用里「晚上」= 20:00)。 */
const PERIOD_HOUR: Readonly<Record<string, number>> = {
  凌晨: 5,
  早上: 8,
  早晨: 8,
  清晨: 8,
  上午: 9,
  中午: 12,
  下午: 14,
  傍晚: 18,
  晚上: 20,
  夜里: 22,
  夜晚: 20,
}

/** 补零。 */
function pad(value: number): string {
  return (value < 10 ? '0' : '') + String(value)
}

/** Date → `YYYY-MM-DD`(本地日期)。 */
export function ymd(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** `YYYY-MM-DD` → 本地 Date(非法输入返回 undefined,不抛)。 */
export function parseYmd(value: string): Date | undefined {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (matched === null) return undefined
  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const date = new Date(year, month - 1, day)
  // 回读校验:2026-02-31 会被 Date 归一成 3 月,必须认出这不是合法日期。
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined
  return date
}

/** 是否合法 `YYYY-MM-DD`。 */
export function isValidYmd(value: string): boolean {
  return parseYmd(value) !== undefined
}

/** 是否合法 `HH:MM`(00:00–23:59)。 */
export function isValidTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

/** 加减天数(只动日期部分)。 */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

/** 所在周的周一(零点)。 */
export function startOfWeek(date: Date): Date {
  const offset = (date.getDay() + 6) % 7
  return addDays(date, -offset)
}

/** 当月最后一天。 */
export function endOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0)
}

/** 日期差(a − b,按日)。 */
export function diffDays(a: string, b: string): number {
  const left = parseYmd(a)
  const right = parseYmd(b)
  if (left === undefined || right === undefined) return 0
  return Math.round((left.getTime() - right.getTime()) / 86_400_000)
}

/** 中文星期字 → 周一为 0 的序号。 */
function weekdayIndex(char: string): number {
  const normalized = char === '天' ? '日' : char
  const at = WEEKDAY_CN.indexOf(normalized as typeof WEEKDAY_CN[number])
  return at < 0 ? 0 : (at + 6) % 7
}

/** 阿拉伯数字或中文数字 → 数字(无法识别返回 undefined)。 */
function cnNumber(token: string): number | undefined {
  if (/^\d{1,2}$/.test(token)) return Number(token)
  return CN_NUM[token]
}

/** 某月天数。 */
function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

/**
 * 口语时间词归一(今晚 → 今天晚上),让「日期词」与「时段词」各归各位。
 *
 * 不归一时 `今晚` 会被日期规则整词吃掉,时段信息丢失;归一时段后日期规则读
 * `今天`、时刻规则读 `晚上`——两条规则都不用认识组合词。
 */
function normalizeColloquial(text: string): string {
  return text
    .replace(/今晚/g, '今天晚上')
    .replace(/明晚/g, '明天晚上')
    .replace(/今早/g, '今天早上')
    .replace(/明早/g, '明天早上')
    .replace(/今晨/g, '今天早上')
    .replace(/明晨/g, '明天早上')
}

/** 一次日期匹配。 */
interface DateMatch {
  readonly index: number
  readonly length: number
  readonly date: Date
  readonly text: string
}

/**
 * 在文本里找第一个日期表达(按优先级:绝对格式 → 相对日 → 周 → 月日 → 号 → 月底)。
 *
 * 只取第一个:一句话里两个日期多半是笔误,取第一个并在 UI 显示 chips 让人确认。
 */
function findDate(text: string, now: Date): DateMatch | undefined {
  const candidates: DateMatch[] = []
  const push = (re: RegExp, build: (m: RegExpExecArray) => Date): void => {
    const matched = re.exec(text)
    if (matched === null) return
    const date = build(matched)
    if (Number.isNaN(date.getTime())) return
    candidates.push({ index: matched.index, length: matched[0].length, date, text: matched[0] })
  }

  push(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/, m => new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  push(/(\d{1,3})\s*天后/, m => addDays(now, Number(m[1])))
  push(/大后天/, () => addDays(now, 3))
  push(/(?<!大)后天/, () => addDays(now, 2))
  push(/明天|明日|明早|明晚/, () => addDays(now, 1))
  push(/今天|今日|今晚|今早/, () => now)
  push(/(下下|下|本|这)?\s*(?:周|星期|礼拜)([一二三四五六日天])/, (m) => {
    const prefix = m[1] ?? ''
    const base = startOfWeek(now)
    const shift = prefix === '下' ? 7 : prefix === '下下' ? 14 : 0
    return addDays(base, shift + weekdayIndex(m[2] as string))
  })
  push(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/, m => new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2])))
  push(/(?:^|[\s,，、])(\d{1,2})\s*[日号](?=$|[\s,，、])/, (m) => {
    const day = Number(m[1])
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), day)
    // 本月的这一天已过 → 取下一月同号:落成过去日期是静默错误,比"多猜一步"更糟。
    if (ymd(thisMonth) < ymd(now)) return new Date(now.getFullYear(), now.getMonth() + 1, day)
    return thisMonth
  })
  push(/月底/, () => endOfMonth(now))

  if (candidates.length === 0) return undefined
  // 绝对格式优先于相对词:同时出现时以显式日期为准。
  const absolute = candidates.find(c => /^\d{4}-/.test(c.text))
  return absolute ?? candidates[0]
}

/** 一次时段匹配。 */
interface TimeMatch {
  readonly index: number
  readonly length: number
  readonly hour: number
  readonly minute: number
  readonly text: string
}

/** 时段词 → 24 小时制度(未给时段时按原值;12 点按上午/下午语义归位)。 */
function to24Hour(hour: number, period: string | undefined): number {
  if (period === undefined) return hour
  if (period === '下午') return hour === 12 ? 12 : hour < 12 ? hour + 12 : hour
  if (period === '中午') return hour < 11 ? hour + 12 : hour
  if (period === '傍晚' || period === '晚上' || period === '夜里' || period === '夜晚') {
    return hour === 12 ? 0 : hour < 12 ? hour + 12 : hour
  }
  // 凌晨/早上/早晨/清晨/上午:12 点视作 0 点(「早上十二点」= 中午,按 12 更稳)
  return hour === 12 ? 12 : hour
}

/**
 * 解析并剥离时刻。
 *
 * 优先级:`HH:MM` → 时段+点 → 裸时段词。返回的 index 是**原文位置**,调用方
 * 据此从文本里切掉(只切一次,避免"先剥日期再剥时刻"的错位)。
 */
function findTime(text: string): TimeMatch | undefined {
  const colon = /(?<!\d)(\d{1,2})[:：]([0-5]\d)(?!\d)/.exec(text)
  if (colon !== null) {
    const hour = Number(colon[1])
    if (hour <= 23) {
      return { index: colon.index, length: colon[0].length, hour, minute: Number(colon[2]), text: colon[0] }
    }
  }

  const point = /(?<![今明后昨])(凌晨|早上|早晨|清晨|上午|中午|下午|傍晚|晚上|夜里|夜晚)?\s*(\d{1,2}|[一两二三四五六七八九十]{1,3})\s*[点时](?:\s*(半|\d{1,2})\s*分?)?/.exec(text)
  if (point !== null) {
    const rawHour = cnNumber(point[2] as string)
    if (rawHour !== undefined && rawHour <= 24) {
      const minuteToken = point[3]
      const minute = minuteToken === undefined ? 0 : minuteToken === '半' ? 30 : Number(minuteToken)
      if (minute <= 59) {
        return {
          index: point.index,
          length: point[0].length,
          hour: to24Hour(rawHour === 24 ? 0 : rawHour, point[1]),
          minute,
          text: point[0].trim(),
        }
      }
    }
  }

  const bare = /(?<![今明后昨])(凌晨|早上|早晨|清晨|上午|中午|下午|傍晚|晚上|夜里|夜晚)/.exec(text)
  if (bare !== null) {
    const period = bare[1] as string
    return { index: bare.index, length: bare[0].length, hour: PERIOD_HOUR[period] ?? 20, minute: 0, text: bare[0] }
  }
  return undefined
}

/** 一次重复词匹配(重复规则 + 可能的锚点)。 */
interface RepeatMatch {
  readonly repeat: Repeat
  /** 周一为 0 的星期序(每周X)。 */
  readonly weekday?: number
  /** 每月几号(每月D号)。 */
  readonly dayOfMonth?: number
  readonly index: number
  readonly length: number
  readonly text: string
}

/**
 * 整体识别重复词(含锚点)。
 *
 * 顺序必须是「每月D号 → 每周X → 裸词」:先吃最具体的,否则 `每周五` 会被
 * `每周` 先吃掉,留下裸 `五`(2026-11-30 用户实证的标题残缺根因)。
 */
function findRepeat(text: string): RepeatMatch | undefined {
  const week = /每\s*(?:个)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天])/.exec(text)
  if (week !== null) {
    return { repeat: 'weekly', weekday: weekdayIndex(week[1] as string), index: week.index, length: week[0].length, text: week[0] }
  }
  const month = /每\s*(?:个)?\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]/.exec(text)
  if (month !== null) {
    const day = cnNumber(month[1] as string)
    if (day !== undefined && day >= 1 && day <= 31) {
      return { repeat: 'monthly', dayOfMonth: day, index: month.index, length: month[0].length, text: month[0] }
    }
  }
  const bare = /(每天|每日|天天|每\s*(?:个)?\s*(?:周|星期|礼拜)|每\s*(?:个)?\s*月)/.exec(text)
  if (bare !== null) {
    const word = bare[0]
    const repeat: Repeat = /月/.test(word) ? 'monthly' : /周|星期|礼拜/.test(word) ? 'weekly' : 'daily'
    return { repeat, index: bare.index, length: word.length, text: word }
  }
  return undefined
}

/** 今天起第一个该星期几(含今天)。 */
function nextWeekdayDate(now: Date, weekday: number): Date {
  const today = (now.getDay() + 6) % 7
  return addDays(now, (weekday - today + 7) % 7)
}

/** 本月该号(本月已过则下一月;短月夹到月末)。 */
function nextMonthDayDate(now: Date, day: number): Date {
  const year = now.getFullYear()
  const month = now.getMonth()
  const thisMonth = new Date(year, month, Math.min(day, daysInMonth(year, month)))
  if (ymd(thisMonth) >= ymd(now)) return thisMonth
  return new Date(year, month + 1, Math.min(day, daysInMonth(year, month + 1)))
}

/** 去掉首尾的标点与连接词。 */
function cleanTitle(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，。、·:：;；\-—]+/, '')
    .replace(/[\s,，。、·:：;；\-—]+$/, '')
    .trim()
}

/** 去掉说话式的壳("帮我记一下""提醒我"),留下事项本身。 */
function stripLead(text: string): string {
  return text
    .replace(/^\s*(?:帮我|请|麻烦)?\s*(?:记一下|记录一下|记下|添加|新建|建个任务|建一个任务|安排|提醒我)\s*[，,：:]?\s*/, '')
    // 「截止/最晚/到期」是截止语义的标记词本身,剥完日期后它不该留在标题里。
    .replace(/^\s*(?:截止|最晚|到期)\s*(?:是|在|到)?\s*/, '')
}

/** 是否"截止"语义(出现在日期前 4 字内,或日期后紧跟「之前/前」)。 */
function isDueContext(text: string, match: DateMatch): boolean {
  const before = text.slice(Math.max(0, match.index - 4), match.index)
  if (/(截止|最晚|到期)/.test(before)) return true
  const after = text.slice(match.index + match.length, match.index + match.length + 2)
  return /^(之前|前)/.test(after)
}

/** 从文本切掉一次匹配(补空格,避免两侧词粘连)。 */
function cut(text: string, hit: { readonly index: number; readonly length: number }): string {
  return `${text.slice(0, hit.index)} ${text.slice(hit.index + hit.length)}`
}

/** `HH:MM`。 */
function formatTime(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`
}

/** 解析结果(内部用;对外统一 {@link ParsedCapture})。 */
export interface ParseResult extends ParsedCapture {
  /** 命中但被忽略的时刻(与 {@link ParsedCapture.ignoredTime} 同值,保留语义别名)。 */
  readonly hadTime: boolean
}

/**
 * 解析一句话。
 *
 * @param raw - 用户原话。
 * @param options.now - 基准日(测试注入;缺省当前时刻)。
 */
export function parseQuickAdd(raw: string, options: { readonly now?: Date } = {}): ParseResult {
  const now = options.now ?? new Date()
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const matched: string[] = []
  let text = ` ${normalizeColloquial(raw).replace(/\s+/g, ' ').trim()} `

  // ① 类型前缀(日程/安排 → 日程块)
  let kind: 'task' | 'event' = 'task'
  const kindPrefix = /^\s*(日程|安排)\s*[:：]\s*/
  if (kindPrefix.test(text)) {
    kind = 'event'
    matched.push('日程')
    text = text.replace(kindPrefix, ' ')
  }

  // ② 重复词(整体识别,带出星期/号数锚点)
  let repeat: Repeat = 'none'
  let repeatAnchor: Date | undefined
  const repeatHit = findRepeat(text)
  if (repeatHit !== undefined) {
    repeat = repeatHit.repeat
    matched.push(repeatHit.text)
    text = cut(text, repeatHit)
    if (repeatHit.weekday !== undefined) repeatAnchor = nextWeekdayDate(base, repeatHit.weekday)
    else if (repeatHit.dayOfMonth !== undefined) repeatAnchor = nextMonthDayDate(base, repeatHit.dayOfMonth)
  }

  // ③ 时刻(解析出来,由下方按"有没有日期"决定落字段还是兜底)
  const timeHit = findTime(text)
  if (timeHit !== undefined) {
    matched.push(timeHit.text)
    text = cut(text, timeHit)
  }

  // ④ 优先级
  let priority: Priority = 0
  const urgent = /(紧急|很急|加急|急)/.exec(text)
  if (urgent !== null) {
    priority = 2
    matched.push(urgent[0])
    text = text.replace(urgent[0], ' ')
  } else if (/重要/.test(text)) {
    priority = 1
    matched.push('重要')
    text = text.replace(/重要/, ' ')
  }

  // ⑤ 日期(重复锚点优先;否则找第一个日期表达)
  let scheduledOn: string | null = null
  let dueOn: string | null = null
  if (repeatAnchor !== undefined) {
    // 重复锚点就是它的"下一次",按排期日落(重复任务没有截止语义的起点)
    scheduledOn = ymd(repeatAnchor)
    matched.push(ymd(repeatAnchor))
  } else {
    const date = findDate(text, base)
    if (date !== undefined) {
      const value = ymd(date.date)
      // 日程没有"截止"语义:日期一律是它的起始日。
      if (kind === 'task' && isDueContext(text, date)) dueOn = value
      else scheduledOn = value
      matched.push(value)
      // 截止语义的「之前/前」是日期表达的一部分,一并剥掉(否则残进标题)。
      const suffix = /^(之前|前)/.exec(text.slice(date.index + date.length))
      text = cut(text, { index: date.index, length: date.length + (suffix === null ? 0 : suffix[0].length) })
    }
  }

  // 重复但没给起点:落今天(Todoist 同口径——重复任务必须有一条"下一次")
  if (kind === 'task' && repeat !== 'none' && scheduledOn === null && dueOn === null) {
    scheduledOn = ymd(base)
  }

  // ⑥ 时刻归位:任务落到日期字段旁;日程(日期级)或没日期的记"已忽略"
  let scheduledTime: string | null = null
  let dueTime: string | null = null
  let ignoredTime: string | null = null
  if (timeHit !== undefined) {
    const value = formatTime(timeHit.hour, timeHit.minute)
    if (kind === 'event') ignoredTime = timeHit.text
    else if (dueOn !== null) dueTime = value
    else if (scheduledOn !== null) scheduledTime = value
    else ignoredTime = timeHit.text
  }

  // ⑦ 标题
  const title = cleanTitle(stripLead(text))
  const fallback = cleanTitle(stripLead(normalizeColloquial(raw)))
  return {
    kind,
    title: title === '' ? fallback : title,
    scheduledOn,
    scheduledTime,
    dueOn,
    dueTime,
    priority,
    repeat,
    ignoredTime,
    matched,
    hadTime: ignoredTime !== null,
  }
}

/** 人类可读的日期(原型/客户端 chips 共用;不用于存储)。 */
export function describeDay(value: string, today: string): string {
  const diff = diffDays(value, today)
  if (diff === 0) return '今天'
  if (diff === 1) return '明天'
  if (diff === 2) return '后天'
  if (diff === -1) return '昨天'
  const date = parseYmd(value)
  if (date === undefined) return value
  return `${date.getMonth() + 1}月${date.getDate()}日 · 周${WEEKDAY_CN[date.getDay()]}`
}

/**
 * 中文时刻 → 24 小时数(暴露给测试;分钟级解析见 {@link parseQuickAdd})。
 *
 * @returns 无法识别时 undefined。
 */
export function parseHourToken(token: string): number | undefined {
  const normalized = token.replace(/[点时分半\s]/g, '')
  if (/^\d{1,2}$/.test(normalized)) return Number(normalized)
  return CN_NUM[normalized]
}
