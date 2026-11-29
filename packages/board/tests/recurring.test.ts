/**
 * 重复展开 / 到期提醒 / 月历网格:纯函数边界用例。
 */
import { describe, expect, it } from 'vitest'
import type { Task } from '../src/types.ts'
import {
  buildMonthGrid,
  dueReminders,
  eventCoversDay,
  occurrenceDates,
  occurrenceKey,
} from '../src/recurring.ts'

/** 造一条最小任务。 */
function task(overrides: Partial<Task>): Task {
  return {
    id: 't1',
    boardId: null,
    title: '任务',
    notes: '',
    status: 'todo',
    priority: 0,
    scheduledOn: null,
    dueOn: null,
    repeat: 'none',
    repeatUntil: null,
    repeatOf: null,
    doneAt: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    rev: 1,
    source: 'manual',
    captureText: null,
    sortOrder: 0,
    assignee: null,
    createdBy: null,
    ...overrides,
  }
}

describe('occurrenceDates', () => {
  it('每天:窗口起点之前的天数被跳过,但对齐不漂移', () => {
    const dates = occurrenceDates({ repeat: 'daily', startOn: '2026-11-20', from: '2026-11-30', to: '2026-12-03' })
    expect(dates).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'])
  })

  it('每周:按 7 天对齐', () => {
    // 11-02 + 28 天 = 11-30,所以窗口起点当天就有一个实例。
    const dates = occurrenceDates({ repeat: 'weekly', startOn: '2026-11-02', from: '2026-11-30', to: '2026-12-20' })
    expect(dates).toEqual(['2026-11-30', '2026-12-07', '2026-12-14'])
  })

  it('每月:31 号遇短月取当月最后一天', () => {
    const dates = occurrenceDates({ repeat: 'monthly', startOn: '2027-01-31', from: '2027-01-01', to: '2027-04-30' })
    expect(dates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30'])
  })

  it('每月:闰年 2 月 29 日', () => {
    const dates = occurrenceDates({ repeat: 'monthly', startOn: '2028-01-31', from: '2028-01-01', to: '2028-03-31' })
    expect(dates).toEqual(['2028-01-31', '2028-02-29', '2028-03-31'])
  })

  it('repeatUntil 截断', () => {
    const dates = occurrenceDates({
      repeat: 'daily',
      startOn: '2026-11-30',
      until: '2026-12-02',
      from: '2026-11-30',
      to: '2026-12-10',
    })
    expect(dates).toEqual(['2026-11-30', '2026-12-01', '2026-12-02'])
  })

  it('none 只返回窗口内的那一天', () => {
    expect(occurrenceDates({ repeat: 'none', startOn: '2026-12-01', from: '2026-11-30', to: '2026-12-02' }))
      .toEqual(['2026-12-01'])
    expect(occurrenceDates({ repeat: 'none', startOn: '2026-10-01', from: '2026-11-30', to: '2026-12-02' }))
      .toEqual([])
  })

  it('起点晚于窗口终点 → 空', () => {
    expect(occurrenceDates({ repeat: 'daily', startOn: '2027-01-01', from: '2026-11-30', to: '2026-12-31' }))
      .toEqual([])
  })

  it('非法日期 → 空(不抛)', () => {
    expect(occurrenceDates({ repeat: 'weekly', startOn: '2026-02-31', from: '2026-11-30', to: '2026-12-31' }))
      .toEqual([])
  })
})

describe('dueReminders', () => {
  it('今天到期与逾期分开,完成的不算', () => {
    const reminders = dueReminders([
      task({ id: 'a', dueOn: '2026-11-30' }),
      task({ id: 'b', dueOn: '2026-11-27' }),
      task({ id: 'c', dueOn: '2026-11-29', status: 'done' }),
      task({ id: 'd', dueOn: null }),
      task({ id: 'e', dueOn: '2026-12-05' }),
    ], '2026-11-30')
    expect(reminders).toEqual([
      { taskId: 'a', kind: 'due', days: 0 },
      { taskId: 'b', kind: 'overdue', days: 3 },
    ])
  })
})

describe('buildMonthGrid', () => {
  it('周一为首列,42 格,补位带 outside', () => {
    const cells = buildMonthGrid(new Date(2026, 10, 15), '2026-11-30')
    expect(cells).toHaveLength(42)
    expect(cells[0]?.date).toBe('2026-10-26') // 2026-11-01 是周日 → 首格回退到周一 10-26
    expect(cells[0]?.outside).toBe(true)
    expect(cells[5]?.date).toBe('2026-10-31')
    expect(cells[6]?.date).toBe('2026-11-01')
    expect(cells[6]?.outside).toBe(false)
    expect(cells.filter(cell => cell.today).map(cell => cell.date)).toEqual(['2026-11-30'])
  })

  it('闰年 2 月网格含 29 日', () => {
    const cells = buildMonthGrid(new Date(2028, 1, 1), '2028-02-01')
    expect(cells.some(cell => cell.date === '2028-02-29' && !cell.outside)).toBe(true)
  })
})

describe('eventCoversDay / occurrenceKey', () => {
  it('跨天日程覆盖区间内每一天', () => {
    expect(eventCoversDay('2026-12-03', '2026-12-05', '2026-12-04')).toBe(true)
    expect(eventCoversDay('2026-12-03', '2026-12-05', '2026-12-06')).toBe(false)
  })

  it('唯一键区分个人空间与看板', () => {
    expect(occurrenceKey(null, 't1', '2026-12-01')).toBe('personal:t1:2026-12-01')
    expect(occurrenceKey('b1', 't1', '2026-12-01')).toBe('b1:t1:2026-12-01')
  })
})
