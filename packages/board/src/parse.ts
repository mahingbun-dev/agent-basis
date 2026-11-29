/**
 * 一句话解析:中文自然语言 → 任务/日程草稿(日期级)。
 *
 * ## 为什么自己写而不引 chrono-node
 * 1. 本仓库没有任何日期解析依赖(chrono-node / date-fns / dayjs 均不在 lockfile);
 *    上游 `dsh-util-time` 只认严格格式 / Cron / RRULE,不认自然语言。
 * 2. 我们的语法面很窄(只做日期级,不接时刻),自写 ~200 行可完全测试,且
 *    **页面与工具共用同一份实现**——两处解析出不同答案才是真正的产品事故。
 *
 * ## 铁律:拿不准就不落日期
 * 解析失败返回 `scheduledOn: null`,由调用方落「无日期」分组,并在 UI 明说。
 * 绝不默认"今天"——猜错日期的代价比留空大得多。
 *
 * ## 时刻词
 * 本版只做日期级(产品已拍板)。识别到「下午三点」「15:00」时剥离并记进
 * `ignoredTime`,由 UI 显示「已忽略时刻」——不假装支持,也不让时刻混进标题。
 */
import type { ParsedCapture, Priority, Repeat } from './types.ts'

/** 中文数字 → 阿拉伯数字(只覆盖时刻用得到的 0–24)。 */
const CN_NUM: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19,
  二十: 20, 二十一: 21, 二十二: 22, 二十三: 23, 二十四: 24,
}

/** 周一为首日的中文星期序。 */
const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'] as const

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

/** 时刻词(识别即剥离;本版不落时刻)。 */
function findTime(text: string): { index: number; length: number; text: string } | undefined {
  const colon = /(\d{1,2}):([0-5]\d)/.exec(text)
  if (colon !== null) return { index: colon.index, length: colon[0].length, text: colon[0] }
  const point = /(上午|下午|晚上|中午|早上|凌晨)?\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:点|时)\s*(?:半|\d{1,2}\s*分?)?/.exec(text)
  if (point === null) return undefined
  return { index: point.index, length: point[0].length, text: point[0].trim() }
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
  return text.replace(/^\s*(?:帮我|请|麻烦)?\s*(?:记一下|记录一下|记下|添加|新建|建个任务|建一个任务|安排|提醒我)\s*[，,：:]?\s*/, '')
}

/** 是否"截止"语义(出现在日期前 4 字内,或日期后紧跟「之前/前」)。 */
function isDueContext(text: string, match: DateMatch): boolean {
  const before = text.slice(Math.max(0, match.index - 4), match.index)
  if (/(截止|最晚|到期)/.test(before)) return true
  const after = text.slice(match.index + match.length, match.index + match.length + 2)
  return /^(之前|前)/.test(after)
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
  let text = ` ${raw.replace(/\s+/g, ' ').trim()} `

  // ① 类型前缀(日程/安排 → 日程块)
  let kind: 'task' | 'event' = 'task'
  const kindPrefix = /^\s*(日程|安排)\s*[:：]\s*/
  if (kindPrefix.test(text)) {
    kind = 'event'
    matched.push('日程')
    text = text.replace(kindPrefix, ' ')
  }

  // ② 时刻(剥离并记录)
  let ignoredTime: string | null = null
  const time = findTime(text)
  if (time !== undefined) {
    ignoredTime = time.text
    text = `${text.slice(0, time.index)} ${text.slice(time.index + time.length)}`
  }

  // ③ 优先级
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

  // ④ 重复
  let repeat: Repeat = 'none'
  const repeatMatched = /(每天|每日|天天|每周|每星期|每礼拜|每月)/.exec(text)
  if (repeatMatched !== null) {
    const word = repeatMatched[0]
    repeat = word === '每月' ? 'monthly' : /周|星期|礼拜/.test(word) ? 'weekly' : 'daily'
    matched.push(word)
    text = text.replace(word, ' ')
  }

  // ⑤ 日期(可能落在 scheduledOn 或 dueOn)
  let scheduledOn: string | null = null
  let dueOn: string | null = null
  const date = findDate(text, base)
  if (date !== undefined) {
    const value = ymd(date.date)
    // 日程没有"截止"语义:日期一律是它的起始日。
    if (kind === 'task' && isDueContext(text, date)) dueOn = value
    else scheduledOn = value
    matched.push(value)
    text = `${text.slice(0, date.index)} ${text.slice(date.index + date.length)}`
  }

  // ⑥ 标题
  const title = cleanTitle(stripLead(text))
  const fallback = cleanTitle(stripLead(raw))
  return {
    kind,
    title: title === '' ? fallback : title,
    scheduledOn,
    dueOn,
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
 * 中文时刻 → 24 小时数(暴露给测试与将来"日期+时刻"扩展;本版不落库)。
 *
 * @returns 无法识别时 undefined。
 */
export function parseHourToken(token: string): number | undefined {
  const normalized = token.replace(/[点时分半\s]/g, '')
  if (/^\d{1,2}$/.test(normalized)) return Number(normalized)
  return CN_NUM[normalized]
}
