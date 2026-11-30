/**
 * 日历虚拟未来实例:读时投影的取舍口径。
 *
 * 这些用例存在的理由(都是浏览器实测踩过的):虚拟胶囊一旦把"已经消费过的期次"
 * 画出来,用户会看到同一期既完成过又待办;一旦把当天也画出来,同一天会出现
 * 实心 + 虚线两条一模一样的胶囊。两种都是"看起来像 bug 的设计错误",用纯函数
 * 死死钉住比肉眼看截图可靠。
 */
import { describe, expect, it } from 'vitest'
import type { Task } from '../src/types.ts'
import { virtualOccurrencesOn } from '../src/client/date.ts'

function task(overrides: Partial<Task>): Task {
  return {
    id: 't1',
    boardId: null,
    title: '复盘周进度',
    notes: '',
    status: 'todo',
    priority: 0,
    scheduledOn: '2026-12-04',
    scheduledTime: '20:00',
    dueOn: null,
    dueTime: null,
    repeat: 'weekly',
    repeatAnchorOn: '2026-12-04',
    repeatUntil: null,
    repeatDoneCount: 1,
    repeatLastDone: '2026-11-27',
    doneAt: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    rev: 2,
    source: 'manual',
    captureText: null,
    sortOrder: 0,
    assignee: null,
    createdBy: null,
    ...overrides,
  }
}

/** 把 Task 压成投影只需要的那几个字段(接口是 readonly 子集)。 */
const asView = (value: Task): Task => value

const TODAY = '2026-11-30'

describe('virtualOccurrencesOn', () => {
  it('未来周期出现在日历上(当前排期日之后的下一期)', () => {
    const tasks = [asView(task({}))]
    expect(virtualOccurrencesOn(tasks, '2026-12-11', TODAY)).toHaveLength(1)
  })

  it('当前排期日当天不画虚拟(实心胶囊已经在那儿)', () => {
    const tasks = [asView(task({}))]
    expect(virtualOccurrencesOn(tasks, '2026-12-04', TODAY)).toHaveLength(0)
  })

  it('已消费的历史周期不再画(滚动后上一期不得复活)', () => {
    // 锚点 12-04,当前排期 12-11:12-04 是刚勾掉的那一期。
    const tasks = [asView(task({ scheduledOn: '2026-12-11' }))]
    expect(virtualOccurrencesOn(tasks, '2026-12-04', TODAY)).toHaveLength(0)
  })

  it('今天与过去一律不画', () => {
    const tasks = [asView(task({ scheduledOn: '2026-11-27' }))]
    expect(virtualOccurrencesOn(tasks, TODAY, TODAY)).toHaveLength(0)
    expect(virtualOccurrencesOn(tasks, '2026-11-20', TODAY)).toHaveLength(0)
  })

  it('已完成、不重复、无排期日的任务不产生虚拟实例', () => {
    expect(virtualOccurrencesOn([asView(task({ status: 'done' }))], '2026-12-11', TODAY)).toHaveLength(0)
    expect(virtualOccurrencesOn([asView(task({ repeat: 'none' }))], '2026-12-11', TODAY)).toHaveLength(0)
    expect(virtualOccurrencesOn([asView(task({ scheduledOn: null }))], '2026-12-11', TODAY)).toHaveLength(0)
  })

  it('越过 repeatUntil 后不再投影', () => {
    const tasks = [asView(task({ repeatUntil: '2026-12-04' }))]
    expect(virtualOccurrencesOn(tasks, '2026-12-11', TODAY)).toHaveLength(0)
  })

  it('不在周期上的日期不画', () => {
    const tasks = [asView(task({}))]
    expect(virtualOccurrencesOn(tasks, '2026-12-05', TODAY)).toHaveLength(0)
  })
})
