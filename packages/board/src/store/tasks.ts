/**
 * 任务/日程读写(个人库与共享池共用;按 boardId 划定作用域)。
 *
 * ## boardId 是第二道防线
 * ACL 判定在 `BoardService`(唯一判定点)。这里是第二层:`boardId === null` 时
 * 每条 SQL 都带 `board_id IS NULL`,`boardId !== null` 时都带 `board_id = ?`。
 * 服务面判错一次不会立刻变成跨看板读写——多一层结构约束,成本为零。
 *
 * ## rev 乐观锁
 * 每次写 `rev = rev + 1`;调用方给了 `expectedRev` 且不匹配 → 抛 `conflict`。
 * 跨账号协作里两个人同时改同一条是常态,静默覆盖比报错难查得多。
 */
import type { DatabaseSync } from 'node:sqlite'
import { BoardFailure } from '../types.ts'
import type {
  BoardEvent,
  EventPatch,
  Priority,
  Repeat,
  Task,
  TaskPatch,
  TaskSource,
  TaskStatus,
} from '../types.ts'

/** 新建任务的输入(服务面组装;id/时间戳/rev 由存储生成)。 */
export interface NewTask {
  readonly id: string
  readonly title: string
  readonly notes?: string
  readonly status?: TaskStatus
  readonly priority?: Priority
  readonly scheduledOn?: string | null
  readonly scheduledTime?: string | null
  readonly dueOn?: string | null
  readonly dueTime?: string | null
  readonly repeat?: Repeat
  readonly repeatAnchorOn?: string | null
  readonly repeatUntil?: string | null
  readonly source?: TaskSource
  readonly captureText?: string | null
  readonly sortOrder?: number
  readonly assignee?: string | null
  readonly createdBy?: string | null
}

/** 新建日程的输入。 */
export interface NewEvent {
  readonly id: string
  readonly title: string
  readonly notes?: string
  readonly startOn: string
  readonly endOn: string
  readonly taskId?: string | null
  readonly createdBy?: string | null
}

/** 数据库行(收窄点;避免 as 乱飞)。 */
interface TaskRow {
  readonly id: string
  readonly board_id: string | null
  readonly title: string
  readonly notes: string
  readonly status: string
  readonly priority: number
  readonly scheduled_on: string | null
  readonly scheduled_time: string | null
  readonly due_on: string | null
  readonly due_time: string | null
  readonly repeat: string
  readonly repeat_anchor_on: string | null
  readonly repeat_until: string | null
  readonly repeat_done_count: number
  readonly repeat_last_done: string | null
  readonly done_at: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly rev: number
  readonly source: string
  readonly capture_text: string | null
  readonly sort_order: number
  readonly assignee: string | null
  readonly created_by: string | null
}

interface EventRow {
  readonly id: string
  readonly board_id: string | null
  readonly title: string
  readonly notes: string
  readonly start_on: string
  readonly end_on: string
  readonly task_id: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly rev: number
  readonly created_by: string | null
}

/** 行 → Task。 */
function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    boardId: row.board_id,
    title: row.title,
    notes: row.notes,
    status: row.status as TaskStatus,
    priority: row.priority === 1 ? 1 : row.priority === 2 ? 2 : 0,
    scheduledOn: row.scheduled_on,
    scheduledTime: row.scheduled_time,
    dueOn: row.due_on,
    dueTime: row.due_time,
    repeat: row.repeat as Repeat,
    repeatAnchorOn: row.repeat_anchor_on,
    repeatUntil: row.repeat_until,
    repeatDoneCount: row.repeat_done_count,
    repeatLastDone: row.repeat_last_done,
    doneAt: row.done_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rev: row.rev,
    source: row.source as TaskSource,
    captureText: row.capture_text,
    sortOrder: row.sort_order,
    assignee: row.assignee,
    createdBy: row.created_by,
  }
}

/** 行 → BoardEvent。 */
function toEvent(row: EventRow): BoardEvent {
  return {
    id: row.id,
    boardId: row.board_id,
    title: row.title,
    notes: row.notes,
    startOn: row.start_on,
    endOn: row.end_on,
    taskId: row.task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rev: row.rev,
    createdBy: row.created_by,
  }
}

/** 任务/日程存储(一个实例绑定一个 board 作用域)。 */
export class TaskStore {
  readonly db: DatabaseSync
  readonly boardId: string | null
  readonly #now: () => number

  /**
   * @param db - 已打开(建表完成)的连接。
   * @param boardId - null = 个人空间。
   * @param now - 时钟(测试注入)。
   */
  constructor(db: DatabaseSync, boardId: string | null, now: () => number = () => Date.now()) {
    this.db = db
    this.boardId = boardId
    this.#now = now
  }

  /** 作用域谓词与参数(唯一一处拼 board 条件)。 */
  #scope(): { sql: string; params: (string | null)[] } {
    return this.boardId === null
      ? { sql: 'board_id IS NULL', params: [] }
      : { sql: 'board_id = ?', params: [this.boardId] }
  }

  /** 读全部任务(窗口与状态过滤在服务面做,这里只按作用域)。 */
  listTasks(): readonly Task[] {
    const scope = this.#scope()
    const rows = this.db
      .prepare(`SELECT * FROM task WHERE ${scope.sql} ORDER BY sort_order ASC, created_at ASC`)
      .all(...scope.params) as unknown as TaskRow[]
    return rows.map(toTask)
  }

  /** 读一条任务(作用域内;越界返回 undefined)。 */
  getTask(id: string): Task | undefined {
    const scope = this.#scope()
    const row = this.db
      .prepare(`SELECT * FROM task WHERE id = ? AND ${scope.sql}`)
      .get(id, ...scope.params) as unknown as TaskRow | undefined
    return row === undefined ? undefined : toTask(row)
  }

  /** 新建任务。 */
  insertTask(input: NewTask): Task {
    const now = this.#now()
    const stamp = new Date(now).toISOString()
    this.db.prepare(
      `INSERT INTO task (id, board_id, title, notes, status, priority, scheduled_on, scheduled_time,
        due_on, due_time, repeat, repeat_anchor_on, repeat_until, repeat_done_count, repeat_last_done,
        done_at, created_at, updated_at, rev, source, capture_text, sort_order, assignee, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      this.boardId,
      input.title,
      input.notes ?? '',
      input.status ?? 'todo',
      input.priority ?? 0,
      input.scheduledOn ?? null,
      input.scheduledTime ?? null,
      input.dueOn ?? null,
      input.dueTime ?? null,
      input.repeat ?? 'none',
      input.repeatAnchorOn ?? null,
      input.repeatUntil ?? null,
      stamp,
      stamp,
      input.source ?? 'manual',
      input.captureText ?? null,
      input.sortOrder ?? 0,
      input.assignee ?? null,
      input.createdBy ?? null,
    )
    const created = this.getTask(input.id)
    if (created === undefined) throw new BoardFailure('unavailable', '任务写入后读不回来')
    return created
  }

  /**
   * 更新任务(只改传入字段)。
   *
   * @param id - 任务 id。
   * @param patch - 字段集。
   * @param expectedRev - 客户端持有版本;不匹配抛 conflict。
   */
  updateTask(id: string, patch: TaskPatch, expectedRev?: number): Task {
    const current = this.getTask(id)
    if (current === undefined) throw new BoardFailure('not-found', '任务不存在或不属于这个看板')
    if (expectedRev !== undefined && expectedRev !== current.rev) {
      throw new BoardFailure('conflict', '这一条已被他人修改,请刷新后重试')
    }
    const next = {
      title: patch.title ?? current.title,
      notes: patch.notes ?? current.notes,
      status: patch.status ?? current.status,
      priority: patch.priority ?? current.priority,
      scheduledOn: patch.scheduledOn === undefined ? current.scheduledOn : patch.scheduledOn,
      scheduledTime: patch.scheduledTime === undefined ? current.scheduledTime : patch.scheduledTime,
      dueOn: patch.dueOn === undefined ? current.dueOn : patch.dueOn,
      dueTime: patch.dueTime === undefined ? current.dueTime : patch.dueTime,
      repeat: patch.repeat ?? current.repeat,
      repeatAnchorOn: patch.repeatAnchorOn === undefined ? current.repeatAnchorOn : patch.repeatAnchorOn,
      repeatUntil: patch.repeatUntil === undefined ? current.repeatUntil : patch.repeatUntil,
      assignee: patch.assignee === undefined ? current.assignee : patch.assignee,
      sortOrder: patch.sortOrder ?? current.sortOrder,
    }
    const stamp = new Date(this.#now()).toISOString()
    const doneAt = next.status === 'done' ? current.doneAt ?? stamp : null
    const scope = this.#scope()
    this.db.prepare(
      `UPDATE task SET title = ?, notes = ?, status = ?, priority = ?, scheduled_on = ?, scheduled_time = ?,
         due_on = ?, due_time = ?, repeat = ?, repeat_anchor_on = ?, repeat_until = ?,
         assignee = ?, sort_order = ?, done_at = ?, updated_at = ?, rev = rev + 1
       WHERE id = ? AND ${scope.sql}`,
    ).run(
      next.title,
      next.notes,
      next.status,
      next.priority,
      next.scheduledOn,
      next.scheduledTime,
      next.dueOn,
      next.dueTime,
      next.repeat,
      next.repeatAnchorOn,
      next.repeatUntil,
      next.assignee,
      next.sortOrder,
      doneAt,
      stamp,
      id,
      ...scope.params,
    )
    const updated = this.getTask(id)
    if (updated === undefined) throw new BoardFailure('unavailable', '任务更新后读不回来')
    return updated
  }

  /**
   * 重复任务完成一次:同一条滚到下一期(不新建行)。
   *
   * 组合写必须原子(R12:滚动一半失败会留下"已完成但没下一次"的悬空行),
   * 故不复用 `updateTask` 的分字段语义,一次 UPDATE 写全。
   *
   * @param id - 任务 id。
   * @param input.scheduledOn / input.dueOn - 下一次的日期(null = 该字段原本就没有)。
   * @param input.doneOn - 完成日(`YYYY-MM-DD`)。
   * @param input.expectedRev - 乐观锁。
   */
  rollRepeat(id: string, input: {
    readonly scheduledOn: string | null
    readonly dueOn: string | null
    readonly doneOn: string
    readonly expectedRev?: number
  }): Task {
    const current = this.getTask(id)
    if (current === undefined) throw new BoardFailure('not-found', '任务不存在或不属于这个看板')
    if (input.expectedRev !== undefined && input.expectedRev !== current.rev) {
      throw new BoardFailure('conflict', '这一条已被他人修改,请刷新后重试')
    }
    const stamp = new Date(this.#now()).toISOString()
    const scope = this.#scope()
    this.db.prepare(
      `UPDATE task SET status = 'todo', scheduled_on = ?, due_on = ?,
         repeat_done_count = repeat_done_count + 1, repeat_last_done = ?,
         done_at = NULL, updated_at = ?, rev = rev + 1
       WHERE id = ? AND ${scope.sql}`,
    ).run(input.scheduledOn, input.dueOn, input.doneOn, stamp, id, ...scope.params)
    const updated = this.getTask(id)
    if (updated === undefined) throw new BoardFailure('unavailable', '任务滚动后读不回来')
    return updated
  }

  /** 删除任务(幂等:不存在返回 false)。 */
  deleteTask(id: string): boolean {
    const scope = this.#scope()
    const result = this.db.prepare(`DELETE FROM task WHERE id = ? AND ${scope.sql}`).run(id, ...scope.params)
    return Number(result.changes) > 0
  }

  /** 读窗口内的日程(与窗口有交集即算)。 */
  listEvents(from: string, to: string): readonly BoardEvent[] {
    const scope = this.#scope()
    const rows = this.db.prepare(
      `SELECT * FROM event WHERE ${scope.sql} AND start_on <= ? AND end_on >= ? ORDER BY start_on ASC`,
    ).all(...scope.params, to, from) as unknown as EventRow[]
    return rows.map(toEvent)
  }

  /** 读一条日程。 */
  getEvent(id: string): BoardEvent | undefined {
    const scope = this.#scope()
    const row = this.db.prepare(`SELECT * FROM event WHERE id = ? AND ${scope.sql}`)
      .get(id, ...scope.params) as unknown as EventRow | undefined
    return row === undefined ? undefined : toEvent(row)
  }

  /** 新建日程。 */
  insertEvent(input: NewEvent): BoardEvent {
    const stamp = new Date(this.#now()).toISOString()
    this.db.prepare(
      `INSERT INTO event (id, board_id, title, notes, start_on, end_on, task_id, created_at, updated_at, rev, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      input.id,
      this.boardId,
      input.title,
      input.notes ?? '',
      input.startOn,
      input.endOn,
      input.taskId ?? null,
      stamp,
      stamp,
      input.createdBy ?? null,
    )
    const created = this.getEvent(input.id)
    if (created === undefined) throw new BoardFailure('unavailable', '日程写入后读不回来')
    return created
  }

  /** 更新日程。 */
  updateEvent(id: string, patch: EventPatch, expectedRev?: number): BoardEvent {
    const current = this.getEvent(id)
    if (current === undefined) throw new BoardFailure('not-found', '日程不存在或不属于这个看板')
    if (expectedRev !== undefined && expectedRev !== current.rev) {
      throw new BoardFailure('conflict', '这一条已被他人修改,请刷新后重试')
    }
    const stamp = new Date(this.#now()).toISOString()
    const scope = this.#scope()
    this.db.prepare(
      `UPDATE event SET title = ?, notes = ?, start_on = ?, end_on = ?, task_id = ?,
         updated_at = ?, rev = rev + 1
       WHERE id = ? AND ${scope.sql}`,
    ).run(
      patch.title ?? current.title,
      patch.notes ?? current.notes,
      patch.startOn ?? current.startOn,
      patch.endOn ?? current.endOn,
      patch.taskId === undefined ? current.taskId : patch.taskId,
      stamp,
      id,
      ...scope.params,
    )
    const updated = this.getEvent(id)
    if (updated === undefined) throw new BoardFailure('unavailable', '日程更新后读不回来')
    return updated
  }

  /** 删除日程。 */
  deleteEvent(id: string): boolean {
    const scope = this.#scope()
    const result = this.db.prepare(`DELETE FROM event WHERE id = ? AND ${scope.sql}`).run(id, ...scope.params)
    return Number(result.changes) > 0
  }

  /**
   * 标记"今天已经提醒过"。
   *
   * @returns true = 第一次提醒(调用方应真的发通知);false = 已提醒过。
   */
  claimReminder(taskId: string, kind: string, onDate: string): boolean {
    const result = this.db.prepare(
      'INSERT INTO reminder_sent (task_id, kind, on_date) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
    ).run(taskId, kind, onDate)
    return Number(result.changes) > 0
  }

  /** 关库。 */
  close(): void {
    this.db.close()
  }
}
