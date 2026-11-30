/**
 * 一句话解析:表驱动用例。
 *
 * 口径(产品已定):只做日期级;拿不准不落日期;时刻识别并剥离;截止语义走 `前`/`截止`。
 */
import { describe, expect, it } from 'vitest'
import { describeDay, isValidYmd, parseHourToken, parseQuickAdd, parseYmd, ymd } from '../src/parse.ts'

const NOW = new Date(2026, 10, 30) // 2026-11-30 周一

describe('parseQuickAdd', () => {
  it('明天 + 重要 + 时刻剥离', () => {
    const result = parseQuickAdd('明天下午三点 交周报 重要', { now: NOW })
    expect(result.kind).toBe('task')
    expect(result.title).toBe('交周报')
    expect(result.scheduledOn).toBe('2026-12-01')
    expect(result.priority).toBe(1)
    expect(result.scheduledTime).toBe('15:00')
    expect(result.ignoredTime).toBeNull()
  })

  it('今天/后天/大后天', () => {
    expect(parseQuickAdd('今天 写周报', { now: NOW }).scheduledOn).toBe('2026-11-30')
    expect(parseQuickAdd('后天 写周报', { now: NOW }).scheduledOn).toBe('2026-12-02')
    expect(parseQuickAdd('大后天 写周报', { now: NOW }).scheduledOn).toBe('2026-12-03')
  })

  it('N 天后', () => {
    expect(parseQuickAdd('3天后 体检', { now: NOW }).scheduledOn).toBe('2026-12-03')
  })

  it('周X 落在本周,下周X 顺延一周,周日可写周天', () => {
    expect(parseQuickAdd('周五 评审', { now: NOW }).scheduledOn).toBe('2026-12-04')
    expect(parseQuickAdd('下周三 评审', { now: NOW }).scheduledOn).toBe('2026-12-09')
    expect(parseQuickAdd('本周日 复盘', { now: NOW }).scheduledOn).toBe('2026-12-06')
    expect(parseQuickAdd('周天 复盘', { now: NOW }).scheduledOn).toBe('2026-12-06')
  })

  it('绝对日期与月日/号/月底', () => {
    expect(parseQuickAdd('2027-01-05 投标', { now: NOW }).scheduledOn).toBe('2027-01-05')
    expect(parseQuickAdd('12月3日 上线', { now: NOW }).scheduledOn).toBe('2026-12-03')
    expect(parseQuickAdd('5号 交材料', { now: NOW }).scheduledOn).toBe('2026-12-05')
    expect(parseQuickAdd('月底 结账', { now: NOW }).scheduledOn).toBe('2026-11-30')
  })

  it('截止语义("前/截止")落 dueOn 而不是排期', () => {
    const before = parseQuickAdd('下周三前 交周报', { now: NOW })
    expect(before.dueOn).toBe('2026-12-09')
    expect(before.scheduledOn).toBeNull()
    const deadline = parseQuickAdd('截止 12月5日 完成验收', { now: NOW })
    expect(deadline.dueOn).toBe('2026-12-05')
  })

  it('重复词识别且不污染标题', () => {
    const daily = parseQuickAdd('每天 喝水', { now: NOW })
    expect(daily.repeat).toBe('daily')
    expect(daily.title).toBe('喝水')
    expect(parseQuickAdd('每周 同步', { now: NOW }).repeat).toBe('weekly')
    expect(parseQuickAdd('每月 对账', { now: NOW }).repeat).toBe('monthly')
  })

  it('日程前缀 → 日程,日期是起始日', () => {
    const event = parseQuickAdd('日程:周五 发布评审', { now: NOW })
    expect(event.kind).toBe('event')
    expect(event.title).toBe('发布评审')
    expect(event.scheduledOn).toBe('2026-12-04')
  })

  it('无日期不猜(落 null)', () => {
    const result = parseQuickAdd('整理一下文档', { now: NOW })
    expect(result.scheduledOn).toBeNull()
    expect(result.dueOn).toBeNull()
    expect(result.title).toBe('整理一下文档')
  })

  it('说话式前缀被剥掉', () => {
    expect(parseQuickAdd('帮我记一下 明天 交周报', { now: NOW }).title).toBe('交周报')
    expect(parseQuickAdd('提醒我 后天 交水费', { now: NOW }).title).toBe('交水费')
  })

  it('多个日期取第一个', () => {
    const result = parseQuickAdd('明天 和 周五 之间 出方案', { now: NOW })
    expect(result.scheduledOn).toBe('2026-12-01')
  })

  it('紧急优先于重要', () => {
    const result = parseQuickAdd('紧急 修复漏洞', { now: NOW })
    expect(result.priority).toBe(2)
    expect(result.title).toBe('修复漏洞')
  })

  it('15:00 落成时刻(不再丢弃)', () => {
    const result = parseQuickAdd('明天 15:00 开会', { now: NOW })
    expect(result.scheduledTime).toBe('15:00')
    expect(result.ignoredTime).toBeNull()
    expect(result.title).toBe('开会')
    expect(result.scheduledOn).toBe('2026-12-01')
  })

  it('标题为空时回退原话', () => {
    const result = parseQuickAdd('明天', { now: NOW })
    expect(result.title).toBe('明天')
  })
})

describe('重复词整体识别(2026-11-30 修复)', () => {
  it('「每周五晚上复盘周进度」:标题干净、排期周五、时刻 20:00、重复每周五', () => {
    const result = parseQuickAdd('每周五晚上复盘周进度', { now: NOW })
    expect(result.title).toBe('复盘周进度')
    expect(result.scheduledOn).toBe('2026-12-04')
    expect(result.scheduledTime).toBe('20:00')
    expect(result.dueOn).toBeNull()
    expect(result.repeat).toBe('weekly')
    expect(result.ignoredTime).toBeNull()
    expect(result.matched).toContain('每周五')
  })

  it('每周X 带星期锚点:今天就是周五时含今天', () => {
    const friday = new Date(2026, 11, 4) // 2026-12-04 周五
    const result = parseQuickAdd('每周五 复盘', { now: friday })
    expect(result.scheduledOn).toBe('2026-12-04')
  })

  it('每月D号 带号数锚点;本月已过取下一月', () => {
    expect(parseQuickAdd('每月5号 对账', { now: NOW }).scheduledOn).toBe('2026-12-05')
    expect(parseQuickAdd('每月5号 对账', { now: new Date(2026, 11, 3) }).scheduledOn).toBe('2026-12-05')
  })

  it('裸重复词没有锚点:落今天(重复任务总有一条下一次)', () => {
    const result = parseQuickAdd('每周 同步', { now: NOW })
    expect(result.repeat).toBe('weekly')
    expect(result.scheduledOn).toBe('2026-11-30')
    expect(result.title).toBe('同步')
  })
})

describe('时刻解析(2026-11-30 起是一等字段)', () => {
  it('时段+点 + 日期', () => {
    const result = parseQuickAdd('明天下午三点 交周报', { now: NOW })
    expect(result.scheduledOn).toBe('2026-12-01')
    expect(result.scheduledTime).toBe('15:00')
  })

  it('HH:MM', () => {
    expect(parseQuickAdd('明天 15:30 开会', { now: NOW }).scheduledTime).toBe('15:30')
  })

  it('半', () => {
    expect(parseQuickAdd('今天晚上八点半 跑步', { now: NOW }).scheduledTime).toBe('20:30')
  })

  it('裸时段词用默认小时(晚上 → 20:00)', () => {
    const result = parseQuickAdd('每天早上 跑步', { now: NOW })
    expect(result.scheduledTime).toBe('08:00')
    expect(result.title).toBe('跑步')
  })

  it('口语「今晚」拆成日期 + 时段', () => {
    const result = parseQuickAdd('今晚 洗澡', { now: NOW })
    expect(result.scheduledOn).toBe('2026-11-30')
    expect(result.scheduledTime).toBe('20:00')
  })

  it('截止语义带时刻 → dueTime', () => {
    const result = parseQuickAdd('截止 12月5日晚上 交材料', { now: NOW })
    expect(result.dueOn).toBe('2026-12-05')
    expect(result.dueTime).toBe('20:00')
    expect(result.scheduledTime).toBeNull()
  })

  it('有重复无日期时,时刻仍跟着"从今天开始"落', () => {
    const result = parseQuickAdd('每天早上八点 打卡', { now: NOW })
    expect(result.repeat).toBe('daily')
    expect(result.scheduledOn).toBe('2026-11-30')
    expect(result.scheduledTime).toBe('08:00')
  })

  it('没日期又没重复:时刻诚实忽略(不假装支持)', () => {
    const result = parseQuickAdd('晚上八点半 读书', { now: NOW })
    expect(result.scheduledOn).toBeNull()
    expect(result.scheduledTime).toBeNull()
    expect(result.ignoredTime).toBe('晚上八点半')
    expect(result.title).toBe('读书')
  })

  it('日程是日期级:时刻进 ignoredTime', () => {
    const result = parseQuickAdd('日程:周五下午两点 发布评审', { now: NOW })
    expect(result.kind).toBe('event')
    expect(result.scheduledOn).toBe('2026-12-04')
    expect(result.ignoredTime).toBe('下午两点')
    expect(result.title).toBe('发布评审')
  })
})

describe('日期工具', () => {
  it('ymd / parseYmd 往返', () => {
    expect(ymd(new Date(2026, 0, 5))).toBe('2026-01-05')
    expect(ymd(parseYmd('2026-01-05') as Date)).toBe('2026-01-05')
  })

  it('非法日期被拒绝(2 月 31 日不会被归一成 3 月)', () => {
    expect(parseYmd('2026-02-31')).toBeUndefined()
    expect(isValidYmd('2026-02-28')).toBe(true)
    expect(isValidYmd('2026-2-3')).toBe(false)
  })

  it('describeDay 用相对词', () => {
    expect(describeDay('2026-11-30', '2026-11-30')).toBe('今天')
    expect(describeDay('2026-12-01', '2026-11-30')).toBe('明天')
    expect(describeDay('2026-12-04', '2026-11-30')).toBe('12月4日 · 周五')
  })

  it('中文时刻解析(为将来"日期+时刻"预留)', () => {
    expect(parseHourToken('三点')).toBe(3)
    expect(parseHourToken('15')).toBe(15)
    expect(parseHourToken('十二点')).toBe(12)
  })
})
