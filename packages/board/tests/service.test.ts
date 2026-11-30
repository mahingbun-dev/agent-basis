/**
 * 服务面:ACL、跨租户共享、重复物化、提醒去重、乐观锁。
 *
 * 全部在临时目录里起真库(node:sqlite),不打桩——分库/路径/唯一索引这些正是
 * 单测最该覆盖、mock 最容易掩盖的部分。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardService, type BoardServiceDeps } from '../src/service.ts'
import { BoardFailure } from '../src/types.ts'
import type { Actor } from '../src/types.ts'

const A: Actor = { account: 'alice', userId: 1 }
const B: Actor = { account: 'bob', userId: 2 }
const C: Actor = { account: 'carol', userId: 3 }

let dir: string
let service: BoardService
let counter: number
let notifications: Array<{ account: string; kind: string; message: string }>
let nowMs: number

/** 固定时钟:2026-11-30T02:00:00Z(= 北京 10:00)。 */
const START = Date.parse('2026-11-30T02:00:00.000Z')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-test-'))
  counter = 0
  notifications = []
  nowMs = START
  const deps: BoardServiceDeps = {
    personalDirOf: account => join(dir, 'workspaces', account),
    sharedPath: join(dir, '.eterna', 'board-shared.sqlite3'),
    now: () => nowMs,
    newId: () => `id${++counter}`,
    accountExists: account => ['alice', 'bob', 'carol'].includes(account),
    notify: (account, kind, message) => notifications.push({ account, kind, message }),
  }
  service = new BoardService(deps)
})

afterEach(() => {
  service.dispose()
  rmSync(dir, { recursive: true, force: true })
})

describe('个人空间', () => {
  it('一句话建任务并出现在快照里', () => {
    const created = service.quickAdd(A, { text: '明天 交周报 重要' })
    expect(created.parsed.scheduledOn).toBe('2026-12-01')
    expect(created.task?.priority).toBe(1)

    const snapshot = service.snapshot(A, {})
    expect(snapshot.activeBoard).toBeNull()
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]?.title).toBe('交周报')
    expect(snapshot.tasks[0]?.source).toBe('quick_add')
  })

  it('两个账号的个人数据物理隔离', () => {
    service.quickAdd(A, { text: '明天 交周报' })
    expect(service.snapshot(A, {}).tasks).toHaveLength(1)
    expect(service.snapshot(B, {}).tasks).toHaveLength(0)
  })

  it('非法账号名被拒(路径逃逸)', () => {
    expect(() => service.snapshot({ account: '../evil', userId: 9 }, {}))
      .toThrow(BoardFailure)
  })

  it('日程保存日期与跨天移动', () => {
    const created = service.quickAdd(A, { text: '日程:周五 发布评审' })
    expect(created.event?.startOn).toBe('2026-12-04')
    const moved = service.moveEvent(A, { id: created.event?.id ?? '', startOn: '2026-12-09' })
    expect(moved.startOn).toBe('2026-12-09')
  })

  it('跨天日程移动保持天数', () => {
    const event = service.saveEvent(A, { patch: { title: '封板', startOn: '2026-12-03', endOn: '2026-12-05' } })
    const moved = service.moveEvent(A, { id: event.id, startOn: '2026-12-10' })
    expect(moved.startOn).toBe('2026-12-10')
    expect(moved.endOn).toBe('2026-12-12')
  })

  it('乐观锁:旧 rev 写入被拒', () => {
    const task = service.saveTask(A, { patch: { title: '写说明' } })
    service.saveTask(A, { id: task.id, expectedRev: task.rev, patch: { status: 'doing' } })
    expect(() => service.saveTask(A, { id: task.id, expectedRev: task.rev, patch: { status: 'done' } }))
      .toThrow(/已被他人修改/)
  })
})

describe('跨租户共享看板', () => {
  it('邀请 → 接受 → 共读共写同一条任务', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    const invited = service.inviteByAccount(A, { boardId: board.id, account: 'bob', role: 'editor' })
    expect(invited.state).toBe('invited')

    expect(service.boards(B).pendingInvites.map(item => item.boardId)).toEqual([board.id])
    service.acceptInvite(B, { boardId: board.id })

    const task = service.saveTask(A, { boardId: board.id, patch: { title: '写发布说明', scheduledOn: '2026-12-01' } })
    const seenByB = service.snapshot(B, { boardId: board.id })
    expect(seenByB.tasks.map(item => item.id)).toEqual([task.id])
    expect(service.snapshot(A, { boardId: board.id }).tasks[0]?.title).toBe('写发布说明')

    const updated = service.moveTask(B, { id: task.id, boardId: board.id, status: 'doing' })
    expect(updated.status).toBe('doing')
    expect(service.snapshot(A, { boardId: board.id }).tasks[0]?.rev).toBe(updated.rev)
  })

  it('非成员看板一律 404(不泄漏存在性)', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    expect(() => service.snapshot(C, { boardId: board.id })).toThrow(/不存在/)
  })

  it('只读成员不能写', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    service.inviteByAccount(A, { boardId: board.id, account: 'carol', role: 'viewer' })
    service.acceptInvite(C, { boardId: board.id })
    expect(() => service.saveTask(C, { boardId: board.id, patch: { title: '越权' } }))
      .toThrow(/只读/)
  })

  it('移除成员后立即失去访问', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    service.inviteByAccount(A, { boardId: board.id, account: 'bob', role: 'editor' })
    service.acceptInvite(B, { boardId: board.id })
    service.removeMember(A, { boardId: board.id, account: 'bob' })
    expect(() => service.snapshot(B, { boardId: board.id })).toThrow(/不存在/)
  })

  it('邀请链接:单次使用', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    const link = service.createInviteLink(A, { boardId: board.id, role: 'editor' })
    const joined = service.joinByToken(B, { token: link.token })
    expect(joined.id).toBe(board.id)
    expect(service.snapshot(B, { boardId: board.id }).tasks).toEqual([])
    expect(() => service.joinByToken(C, { token: link.token })).toThrow(/已被使用/)
  })

  it('邀请不存在的账号被拒', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    expect(() => service.inviteByAccount(A, { boardId: board.id, account: 'ghost', role: 'editor' }))
      .toThrow(/没有这个账号/)
  })

  it('指派必须是看板成员', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    expect(() => service.saveTask(A, { boardId: board.id, patch: { title: 'x', assignee: 'carol' } }))
      .toThrow(/成员/)
  })

  it('只有所有者能管理成员', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    service.inviteByAccount(A, { boardId: board.id, account: 'bob', role: 'editor' })
    service.acceptInvite(B, { boardId: board.id })
    expect(() => service.inviteByAccount(B, { boardId: board.id, account: 'carol', role: 'viewer' }))
      .toThrow(/所有者/)
  })
})

describe('重复任务:一条 + 完成即滚动', () => {
  it('每周任务库里永远只有一条,读多少次都不物化', () => {
    service.saveTask(A, { patch: { title: '同步进度', scheduledOn: '2026-11-30', repeat: 'weekly' } })
    const first = service.snapshot(A, { from: '2026-11-30', to: '2027-06-30' })
    expect(first.tasks).toHaveLength(1)
    const second = service.snapshot(A, { from: '2026-11-30', to: '2027-06-30' })
    expect(second.tasks).toHaveLength(1)
    expect(second.tasks[0]?.repeatAnchorOn).toBe('2026-11-30')
  })

  it('勾完成:同一条滚到下一次,计数 +1,不新增行', () => {
    const created = service.saveTask(A, { patch: { title: '复盘周进度', scheduledOn: '2026-11-27', repeat: 'weekly' } })
    // 固定时钟是 11-30(周一):11-27 已逾期,完成 → 滚到 12-04 而不是 11-27+7=12-04(巧合同值),再看下一次。
    const rolled = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    expect(rolled.status).toBe('todo')
    expect(rolled.repeatDoneCount).toBe(1)
    expect(rolled.repeatLastDone).toBe('2026-11-30')
    expect(rolled.scheduledOn).toBe('2026-12-04')
    expect(service.snapshot(A, {}).tasks).toHaveLength(1)

    const again = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    expect(again.repeatDoneCount).toBe(2)
    expect(again.scheduledOn).toBe('2026-12-11')
  })

  it('逾期多期完成只滚一期(不补历史)', () => {
    const created = service.saveTask(A, { patch: { title: '每日站会', scheduledOn: '2026-11-01', repeat: 'daily' } })
    const rolled = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    // 今天 11-30;严格晚于 11-30 的第一个规则日 = 12-01。
    expect(rolled.scheduledOn).toBe('2026-12-01')
    expect(rolled.repeatDoneCount).toBe(1)
  })

  it('重复任务保持"排期 → 截止"跨度', () => {
    const created = service.saveTask(A, {
      patch: { title: '周报', scheduledOn: '2026-11-30', dueOn: '2026-12-02', repeat: 'weekly' },
    })
    const rolled = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    // 下一次排期 12-07,截止保持 +2 天 = 12-09。
    expect(rolled.scheduledOn).toBe('2026-12-07')
    expect(rolled.dueOn).toBe('2026-12-09')
  })

  it('越过 repeatUntil:真正完成,不再滚动', () => {
    const created = service.saveTask(A, {
      patch: { title: '临时盘点', scheduledOn: '2026-11-30', repeat: 'daily', repeatUntil: '2026-11-30' },
    })
    const done = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    expect(done.status).toBe('done')
    expect(done.repeatDoneCount).toBe(0)
  })

  it('重复任务没有锚点:新建时自动落今天', () => {
    const created = service.saveTask(A, { patch: { title: '喝水', repeat: 'daily' } })
    expect(created.scheduledOn).toBe('2026-11-30')
    expect(created.repeatAnchorOn).toBe('2026-11-30')
  })

  it('把重复任务的日期清空 → 报错(要停重复须显式设 none)', () => {
    const created = service.saveTask(A, { patch: { title: '复盘', scheduledOn: '2026-11-30', repeat: 'weekly' } })
    expect(() => service.saveTask(A, { id: created.id, patch: { scheduledOn: null } }))
      .toThrow(/重复任务需要排期日或截止日/)
    const stopped = service.saveTask(A, { id: created.id, patch: { repeat: 'none', scheduledOn: null } })
    expect(stopped.repeatAnchorOn).toBeNull()
  })

  it('改期即改锚点(拖到周五,下一次仍是周五)', () => {
    const created = service.saveTask(A, { patch: { title: '复盘', scheduledOn: '2026-11-30', repeat: 'weekly' } })
    const moved = service.saveTask(A, { id: created.id, patch: { scheduledOn: '2026-12-04' } })
    expect(moved.repeatAnchorOn).toBe('2026-12-04')
    const rolled = service.saveTask(A, { id: created.id, patch: { status: 'done' } })
    expect(rolled.scheduledOn).toBe('2026-12-11')
  })
})

describe('时刻', () => {
  it('新建可带时刻,无日期时时刻被归一为空', () => {
    const withDate = service.saveTask(A, { patch: { title: '复盘', scheduledOn: '2026-12-04', scheduledTime: '20:00' } })
    expect(withDate.scheduledTime).toBe('20:00')
    const withoutDate = service.saveTask(A, { patch: { title: '随便', scheduledTime: '20:00' } })
    expect(withoutDate.scheduledTime).toBeNull()
  })

  it('非法时刻被拒绝', () => {
    expect(() => service.saveTask(A, { patch: { title: 'x', scheduledOn: '2026-12-04', scheduledTime: '25:00' } }))
      .toThrow(/合法时刻/)
    expect(() => service.saveTask(A, { patch: { title: 'x', scheduledOn: '2026-12-04', scheduledTime: '8:00' } }))
      .toThrow(/合法时刻/)
  })

  it('一句话落时刻:「每周五晚上复盘周进度」', () => {
    const result = service.quickAdd(A, { text: '每周五晚上复盘周进度' })
    expect(result.parsed.title).toBe('复盘周进度')
    expect(result.parsed.repeat).toBe('weekly')
    expect(result.parsed.scheduledTime).toBe('20:00')
    expect(result.task?.scheduledOn).toBe('2026-12-04')
    expect(result.task?.scheduledTime).toBe('20:00')
    expect(result.task?.repeatAnchorOn).toBe('2026-12-04')
  })
})

describe('到期提醒', () => {
  it('同一天只提醒一次,逾期文案带天数', () => {
    service.saveTask(A, { patch: { title: '交材料', dueOn: '2026-11-28' } })
    service.snapshot(A, {})
    service.snapshot(A, {})
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({ account: 'alice', kind: 'board.overdue' })
    expect(notifications[0]?.message).toContain('逾期 2 天')
  })

  it('看共享看板时提醒记在本人名下', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    service.saveTask(A, { boardId: board.id, patch: { title: '今天交', dueOn: '2026-11-30' } })
    service.snapshot(A, { boardId: board.id })
    expect(notifications.filter(item => item.account === 'alice')).toHaveLength(1)
    expect(notifications[0]?.kind).toBe('board.due')
  })
})

describe('活动记录', () => {
  it('共享看板的写操作留痕,个人空间不留', () => {
    const board = service.createBoard(A, { name: '产品发布' })
    service.saveTask(A, { boardId: board.id, patch: { title: '写说明' } })
    service.saveTask(A, { patch: { title: '个人任务' } })
    const entries = service.activity(A, { boardId: board.id }) as Array<{ verb: string }>
    expect(entries.map(entry => entry.verb).sort()).toEqual(['board.create', 'task.create'])
  })
})
