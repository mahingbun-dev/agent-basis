/**
 * 看板服务:ACL 的唯一判定点 + 全部业务读写。
 *
 * ## 为什么 ACL 必须只在这里
 * 同一份判定有四个入口(HTTP 端点、模型工具、快照读、写操作)。放在路由里,
 * 工具面就绕过去了;放在存储里,就分不清"谁在看"。收成一处后:任何越权都只有
 * 一条路径可以发生,测试也只需要打这一个面。
 *
 * ## 作用域
 * - `boardId` 缺省 → 个人空间(本人工作区库,`board_id IS NULL`)。
 * - `boardId` 给定 → 共享池,必须在 `board_member` 里是 `active`,写操作还要
 *   `owner|editor`。非成员一律 `not-found`(不泄漏看板是否存在)。
 *
 * ## 失败口径
 * 全部抛 `BoardFailure`(typed code),路由层只按 code 映射状态码,不解析文案。
 * 这是"授权拒绝是高频预期路径"的落地:拒绝不是异常,是可解释的结果。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { BoardFailure } from './types.ts'
import type {
  Actor,
  Board,
  PendingInvite,
  BoardEvent,
  BoardMember,
  BoardRole,
  BoardSnapshot,
  EventPatch,
  ParsedCapture,
  Priority,
  Repeat,
  Task,
  TaskPatch,
  TaskSource,
  TaskStatus,
} from './types.ts'
import { addDays, isValidYmd, parseQuickAdd, ymd } from './parse.ts'
import { dueReminders, occurrenceDates } from './recurring.ts'
import { openBoardDb } from './store/schema.ts'
import { assertAccountName, defaultTenantRoot, personalDbPath, sharedDbPath } from './store/paths.ts'
import { SharedStore, INVITE_TTL_MS } from './store/shared.ts'
import { TaskStore } from './store/tasks.ts'

/** 重复物化窗口(天)。 */
export const OCCURRENCE_WINDOW_DAYS = 60

/** 个人库连接缓存上限(超出关最久未用)。 */
const PERSONAL_STORE_CAP = 8

/** 看板名称长度上限。 */
export const BOARD_NAME_MAX = 40

/** 服务依赖(全部可注入,便于测试)。 */
export interface BoardServiceDeps {
  /** 账号 → 工作区目录;缺省 `<tenantRoot>/<账号>`。 */
  readonly personalDirOf?: (account: string) => string | undefined
  /** 共享池路径;缺省 {@link sharedDbPath}。 */
  readonly sharedPath?: string
  readonly now?: () => number
  readonly random?: () => number
  readonly newId?: () => string
  /**
   * 账号是否存在(access 用户目录)。
   *
   * undefined = 检查面缺席(单机/测试):按存在处理。false = 明确不存在 → 拒绝邀请。
   */
  readonly accountExists?: (account: string) => boolean | undefined
  /** 站内通知(access 的窄写面);缺席 = 只算不推。 */
  readonly notify?: (account: string, kind: string, message: string) => void
}

/** 读取作用域(一次判定的产物)。 */
interface Scope {
  readonly store: TaskStore
  readonly board: Board | null
  readonly role: BoardRole
}

/** 一次写操作的共同前置。 */
const WRITE_ROLES: readonly BoardRole[] = ['owner', 'editor']

/** 校验日期字段(空串归一为 null)。 */
function normalizeDay(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (!isValidYmd(value)) throw new BoardFailure('invalid', `${field}不是合法日期(需要 YYYY-MM-DD)`)
  return value
}

/** 校验标题。 */
function normalizeTitle(value: string): string {
  const title = value.trim()
  if (title === '') throw new BoardFailure('invalid', '标题不能为空')
  if (title.length > 200) throw new BoardFailure('invalid', '标题过长(上限 200 字)')
  return title
}

/** 校验状态。 */
function normalizeStatus(value: string): TaskStatus {
  if (value === 'todo' || value === 'doing' || value === 'done') return value
  throw new BoardFailure('invalid', `未知状态「${value}」`)
}

/** 校验优先级。 */
function normalizePriority(value: number): Priority {
  if (value === 0 || value === 1 || value === 2) return value
  throw new BoardFailure('invalid', '优先级只能是 0/1/2')
}

/** 校验重复。 */
function normalizeRepeat(value: string): Repeat {
  if (value === 'none' || value === 'daily' || value === 'weekly' || value === 'monthly') return value
  throw new BoardFailure('invalid', `未知重复规则「${value}」`)
}

/** 校验角色。 */
function normalizeRole(value: string): BoardRole {
  if (value === 'owner' || value === 'editor' || value === 'viewer') return value
  throw new BoardFailure('invalid', `未知角色「${value}」`)
}

/** 看板服务。 */
export class BoardService {
  readonly #deps: BoardServiceDeps
  readonly #now: () => number
  readonly #random: () => number
  readonly #newId: () => string
  #shared: SharedStore | undefined
  readonly #personal = new Map<string, TaskStore>()

  constructor(deps: BoardServiceDeps = {}) {
    this.#deps = deps
    this.#now = deps.now ?? (() => Date.now())
    this.#random = deps.random ?? Math.random
    this.#newId = deps.newId ?? randomUUID
  }

  /** 今日 `YYYY-MM-DD`。 */
  today(): string {
    return ymd(new Date(this.#now()))
  }

  /** 共享池(懒开)。 */
  #sharedStore(): SharedStore {
    if (this.#shared !== undefined) return this.#shared
    const path = this.#deps.sharedPath ?? sharedDbPath()
    try {
      this.#shared = new SharedStore(openBoardDb(path, 'shared'), this.#now, this.#random)
    } catch (error) {
      throw new BoardFailure('unavailable', `共享看板库不可用:${error instanceof Error ? error.message : String(error)}`)
    }
    return this.#shared
  }

  /** 某账号的个人库(缓存;容量上限后关最久未用)。 */
  #personalStore(account: string): TaskStore {
    assertAccountName(account)
    const cached = this.#personal.get(account)
    if (cached !== undefined) {
      // 命中即刷新顺序(Map 保序:删了再塞即移到末尾)。
      this.#personal.delete(account)
      this.#personal.set(account, cached)
      return cached
    }
    // 守卫只会在登录账号上调用本服务,故"账号目录不存在"只可能是首次使用:
    // 按 memory 的懒建做法把 `<workspace>/.eterna/` 建出来(openBoardDb 内 mkdir)。
    const dir = this.#deps.personalDirOf?.(account) ?? join(defaultTenantRoot(), account)
    let store: TaskStore
    try {
      store = new TaskStore(openBoardDb(personalDbPath(dir), 'personal'), null, this.#now)
    } catch (error) {
      throw new BoardFailure('unavailable', `个人任务库不可用:${error instanceof Error ? error.message : String(error)}`)
    }
    this.#personal.set(account, store)
    while (this.#personal.size > PERSONAL_STORE_CAP) {
      const first = this.#personal.keys().next()
      if (first.done === true) break
      const victim = this.#personal.get(first.value)
      this.#personal.delete(first.value)
      try {
        victim?.close()
      } catch {
        // 关闭失败不影响新连接
      }
    }
    return store
  }

  /**
   * 解析作用域并完成 ACL。
   *
   * @param actor - 守卫铸出的操作者。
   * @param boardId - null/缺省 = 个人空间。
   * @param write - 是否要求写权限。
   */
  #scope(actor: Actor, boardId: string | null | undefined, write: boolean): Scope {
    this.#assertActor(actor)
    if (boardId === null || boardId === undefined || boardId === '') {
      return { store: this.#personalStore(actor.account), board: null, role: 'owner' }
    }
    const shared = this.#sharedStore()
    const board = shared.getBoard(boardId)
    if (board === undefined || board.archivedAt !== null) {
      throw new BoardFailure('not-found', '看板不存在或已归档')
    }
    const member = shared.memberOf(boardId, actor.account)
    if (member === undefined || member.state !== 'active') {
      // 非成员与不存在同一应答:不泄漏存在性。
      throw new BoardFailure('not-found', '看板不存在或已归档')
    }
    if (write && !WRITE_ROLES.includes(member.role)) {
      throw new BoardFailure('denied', '你在这个看板里是只读成员')
    }
    return { store: shared.tasksFor(boardId), board, role: member.role }
  }

  /** 操作者必须带合法账号(路径派生前的唯一断言)。 */
  #assertActor(actor: Actor): void {
    if (typeof actor.account !== 'string' || actor.account === '') {
      throw new BoardFailure('denied', '缺少操作者身份')
    }
    try {
      assertAccountName(actor.account)
    } catch {
      throw new BoardFailure('denied', '操作者账号不合法')
    }
  }

  /** 记活动(只在共享看板;个人空间没有看板行,也就没有跨人审计面)。 */
  #activity(board: Board | null, actor: Actor, verb: string, kind: 'task' | 'event' | 'board' | 'member', targetId: string, payload?: unknown): void {
    if (board === null) return
    this.#sharedStore().recordActivity({
      boardId: board.id,
      actor: actor.account,
      verb,
      targetKind: kind,
      targetId,
      payload: payload === undefined ? null : JSON.stringify(payload),
    })
  }

  /** 我参与的看板 + 待接受邀请。 */
  boards(actor: Actor): { boards: readonly Board[]; pendingInvites: readonly PendingInvite[] } {
    this.#assertActor(actor)
    const shared = this.#sharedStore()
    return {
      boards: shared.boardsOf(actor.account),
      // 带上看板名:UI 不该为一行邀请再发一次请求。
      pendingInvites: shared.pendingInvitesOf(actor.account).map(member => ({
        ...member,
        boardName: shared.getBoard(member.boardId)?.name ?? member.boardId,
      })),
    }
  }

  /**
   * 读快照(三视图的唯一数据来源)。
   *
   * @param actor - 操作者。
   * @param input.boardId - null = 个人空间。
   * @param input.from / input.to - 窗口(日程与重复物化);缺省今天起 60 天。
   */
  snapshot(actor: Actor, input: {
    readonly boardId?: string | null
    readonly from?: string | null
    readonly to?: string | null
  } = {}): BoardSnapshot {
    const today = this.today()
    const from = normalizeDay(input.from, '窗口起点') ?? today
    const to = normalizeDay(input.to, '窗口终点') ?? ymd(addDays(new Date(this.#now()), OCCURRENCE_WINDOW_DAYS))
    if (from > to) throw new BoardFailure('invalid', '窗口起点晚于终点')

    const scope = this.#scope(actor, input.boardId, false)
    this.#ensureOccurrences(scope, from, to)
    const tasks = scope.store.listTasks()
    const events = scope.store.listEvents(from, to)
    const overdue = dueReminders(tasks, today)
    this.#pushReminders(actor, tasks, overdue)

    const { boards, pendingInvites } = this.boards(actor)
    const members = scope.board === null ? [] : this.#sharedStore().listMembers(scope.board.id)
      .filter(member => member.state === 'active')

    return {
      me: actor.account,
      boards,
      activeBoard: scope.board,
      members,
      pendingInvites,
      tasks,
      events,
      overdue: overdue.map(item => ({ taskId: item.taskId, days: item.days })),
    }
  }

  /**
   * 重复物化:把窗口内缺失的实例补上(幂等)。
   *
   * 模板自身(first occurrence)不再生成实例;唯一索引兜重复。
   */
  #ensureOccurrences(scope: Scope, from: string, to: string): void {
    const templates = scope.store.listTasks().filter(task =>
      task.repeat !== 'none' && task.repeatOf === null && (task.scheduledOn !== null || task.dueOn !== null))
    for (const template of templates) {
      const anchor = template.scheduledOn ?? template.dueOn
      if (anchor === null) continue
      const dates = occurrenceDates({ repeat: template.repeat, startOn: anchor, until: template.repeatUntil, from, to })
      for (const date of dates) {
        if (date === template.scheduledOn) continue
        try {
          scope.store.insertTask({
            id: this.#newId(),
            title: template.title,
            notes: template.notes,
            priority: template.priority,
            scheduledOn: date,
            dueOn: template.dueOn === null ? null : date,
            repeat: 'none',
            repeatOf: template.id,
            source: template.source,
            assignee: template.assignee,
            createdBy: template.createdBy,
            sortOrder: template.sortOrder,
          })
        } catch {
          // 唯一索引命中 = 已物化过;其它存储故障留给下一次读。
        }
      }
    }
  }

  /**
   * 到期提醒:按天去重后写站内通知。
   *
   * 去重表在**本账号的个人库**(提醒是"我的",不是看板的),因此看共享看板时
   * 也会为本人记一次。
   */
  #pushReminders(actor: Actor, tasks: readonly Task[], reminders: readonly { taskId: string; kind: 'due' | 'overdue'; days: number }[]): void {
    if (reminders.length === 0) return
    const personal = this.#personalStore(actor.account)
    const today = this.today()
    for (const item of reminders) {
      let first = false
      try {
        first = personal.claimReminder(item.taskId, item.kind, today)
      } catch {
        continue
      }
      if (!first) continue
      const task = tasks.find(candidate => candidate.id === item.taskId)
      if (task === undefined) continue
      const message = item.kind === 'overdue'
        ? `逾期 ${item.days} 天:${task.title}`
        : `今天到期:${task.title}`
      try {
        this.#deps.notify?.(actor.account, `board.${item.kind}`, message)
      } catch {
        // 通知面缺席/失败不影响快照
      }
    }
  }

  /**
   * 一句话建任务/日程(页面与工具共用)。
   *
   * @param actor - 操作者。
   * @param input.text - 原话。
   * @param input.boardId - null = 个人空间。
   */
  quickAdd(actor: Actor, input: { readonly text: string; readonly boardId?: string | null }): {
    readonly parsed: ParsedCapture
    readonly task?: Task
    readonly event?: BoardEvent
  } {
    const text = input.text.trim()
    if (text === '') throw new BoardFailure('invalid', '说一句话再添加')
    const scope = this.#scope(actor, input.boardId, true)
    const parsed = parseQuickAdd(text, { now: new Date(this.#now()) })

    if (parsed.kind === 'event') {
      const startOn = parsed.scheduledOn ?? this.today()
      const event = scope.store.insertEvent({
        id: this.#newId(),
        title: parsed.title,
        startOn,
        endOn: startOn,
        createdBy: actor.account,
      })
      this.#activity(scope.board, actor, 'event.create', 'event', event.id, { title: event.title, startOn })
      return { parsed, event }
    }

    const task = scope.store.insertTask({
      id: this.#newId(),
      title: parsed.title,
      status: 'todo',
      priority: parsed.priority,
      scheduledOn: parsed.scheduledOn,
      dueOn: parsed.dueOn,
      repeat: parsed.repeat,
      source: 'quick_add',
      captureText: text,
      assignee: actor.account,
      createdBy: actor.account,
    })
    this.#activity(scope.board, actor, 'task.create', 'task', task.id, { title: task.title, from: 'quick_add' })
    return { parsed, task }
  }

  /**
   * 新建/更新任务(合并保存语义:只改传入字段)。
   *
   * @param actor - 操作者。
   * @param input.id - 缺省 = 新建。
   * @param input.boardId - null = 个人空间。
   * @param input.expectedRev - 乐观锁。
   */
  saveTask(actor: Actor, input: {
    readonly id?: string
    readonly boardId?: string | null
    readonly expectedRev?: number
    readonly patch: TaskPatch
  }): Task {
    const scope = this.#scope(actor, input.boardId, true)
    const patch = input.patch

    if (input.id === undefined) {
      const title = normalizeTitle(patch.title ?? '')
      // 新建也校验负责人:否则可以先把人写进去,再从详情里"绕过"成员表。
      if (patch.assignee !== undefined && patch.assignee !== null && scope.board !== null) {
        const member = this.#sharedStore().memberOf(scope.board.id, patch.assignee)
        if (member === undefined || member.state !== 'active') {
          throw new BoardFailure('invalid', '负责人必须是这个看板的成员')
        }
      }
      const scheduledOn = normalizeDay(patch.scheduledOn, '排期日')
      const dueOn = normalizeDay(patch.dueOn, '截止日')
      const task = scope.store.insertTask({
        id: this.#newId(),
        title,
        notes: patch.notes ?? '',
        status: patch.status === undefined ? 'todo' : normalizeStatus(patch.status),
        priority: patch.priority === undefined ? 0 : normalizePriority(patch.priority),
        scheduledOn,
        dueOn,
        repeat: patch.repeat === undefined ? 'none' : normalizeRepeat(patch.repeat),
        repeatUntil: normalizeDay(patch.repeatUntil, '重复结束日'),
        source: 'manual',
        assignee: patch.assignee ?? actor.account,
        sortOrder: patch.sortOrder ?? 0,
        createdBy: actor.account,
      })
      this.#activity(scope.board, actor, 'task.create', 'task', task.id, { title: task.title })
      return task
    }

    const next: TaskPatch = {
      ...patch.title === undefined ? {} : { title: normalizeTitle(patch.title) },
      ...patch.notes === undefined ? {} : { notes: patch.notes },
      ...patch.status === undefined ? {} : { status: normalizeStatus(patch.status) },
      ...patch.priority === undefined ? {} : { priority: normalizePriority(patch.priority) },
      ...patch.scheduledOn === undefined ? {} : { scheduledOn: normalizeDay(patch.scheduledOn, '排期日') },
      ...patch.dueOn === undefined ? {} : { dueOn: normalizeDay(patch.dueOn, '截止日') },
      ...patch.repeat === undefined ? {} : { repeat: normalizeRepeat(patch.repeat) },
      ...patch.repeatUntil === undefined ? {} : { repeatUntil: normalizeDay(patch.repeatUntil, '重复结束日') },
      ...patch.assignee === undefined ? {} : { assignee: patch.assignee },
      ...patch.sortOrder === undefined ? {} : { sortOrder: patch.sortOrder },
    }
    // 指派对象必须是看板成员(个人空间恒为本人)。
    if (next.assignee !== undefined && next.assignee !== null && scope.board !== null) {
      const member = this.#sharedStore().memberOf(scope.board.id, next.assignee)
      if (member === undefined || member.state !== 'active') {
        throw new BoardFailure('invalid', '负责人必须是这个看板的成员')
      }
    }
    const before = scope.store.getTask(input.id)
    const task = scope.store.updateTask(input.id, next, input.expectedRev)
    this.#activity(scope.board, actor, 'task.update', 'task', task.id, { fields: Object.keys(next), before: before?.title })
    return task
  }

  /** 移动任务(拖拽端点;语义 = 改状态与/或改排期日)。 */
  moveTask(actor: Actor, input: {
    readonly id: string
    readonly boardId?: string | null
    readonly status?: TaskStatus
    readonly scheduledOn?: string | null
    readonly expectedRev?: number
  }): Task {
    return this.saveTask(actor, {
      id: input.id,
      ...input.boardId === undefined ? {} : { boardId: input.boardId },
      ...input.expectedRev === undefined ? {} : { expectedRev: input.expectedRev },
      patch: {
        ...input.status === undefined ? {} : { status: input.status },
        ...input.scheduledOn === undefined ? {} : { scheduledOn: input.scheduledOn },
      },
    })
  }

  /** 删除任务。 */
  deleteTask(actor: Actor, input: { readonly id: string; readonly boardId?: string | null }): { readonly deleted: boolean } {
    const scope = this.#scope(actor, input.boardId, true)
    const task = scope.store.getTask(input.id)
    const deleted = scope.store.deleteTask(input.id)
    if (deleted) this.#activity(scope.board, actor, 'task.delete', 'task', input.id, { title: task?.title })
    return { deleted }
  }

  /** 新建/更新日程。 */
  saveEvent(actor: Actor, input: {
    readonly id?: string
    readonly boardId?: string | null
    readonly expectedRev?: number
    readonly patch: EventPatch
  }): BoardEvent {
    const scope = this.#scope(actor, input.boardId, true)
    if (input.id === undefined) {
      const startOn = normalizeDay(input.patch.startOn, '开始日')
      if (startOn === null) throw new BoardFailure('invalid', '日程必须有开始日')
      const endOn = normalizeDay(input.patch.endOn, '结束日') ?? startOn
      if (endOn < startOn) throw new BoardFailure('invalid', '日程结束日不能早于开始日')
      const event = scope.store.insertEvent({
        id: this.#newId(),
        title: normalizeTitle(input.patch.title ?? ''),
        notes: input.patch.notes ?? '',
        startOn,
        endOn,
        taskId: input.patch.taskId ?? null,
        createdBy: actor.account,
      })
      this.#activity(scope.board, actor, 'event.create', 'event', event.id, { title: event.title, startOn })
      return event
    }
    const current = scope.store.getEvent(input.id)
    if (current === undefined) throw new BoardFailure('not-found', '日程不存在或不属于这个看板')
    const startOn = input.patch.startOn === undefined ? current.startOn : normalizeDay(input.patch.startOn, '开始日')
    const endOn = input.patch.endOn === undefined ? current.endOn : normalizeDay(input.patch.endOn, '结束日')
    if (startOn === null || endOn === null) throw new BoardFailure('invalid', '日程必须有开始日与结束日')
    if (endOn < startOn) throw new BoardFailure('invalid', '日程结束日不能早于开始日')
    const event = scope.store.updateEvent(input.id, {
      ...input.patch.title === undefined ? {} : { title: normalizeTitle(input.patch.title) },
      ...input.patch.notes === undefined ? {} : { notes: input.patch.notes },
      startOn,
      endOn,
      ...input.patch.taskId === undefined ? {} : { taskId: input.patch.taskId },
    }, input.expectedRev)
    this.#activity(scope.board, actor, 'event.update', 'event', event.id, {})
    return event
  }

  /** 移动日程(拖拽改期:保持天数跨度)。 */
  moveEvent(actor: Actor, input: { readonly id: string; readonly boardId?: string | null; readonly startOn: string }): BoardEvent {
    const scope = this.#scope(actor, input.boardId, true)
    const current = scope.store.getEvent(input.id)
    if (current === undefined) throw new BoardFailure('not-found', '日程不存在或不属于这个看板')
    const startOn = normalizeDay(input.startOn, '开始日')
    if (startOn === null) throw new BoardFailure('invalid', '开始日不能为空')
    const span = current.endOn >= current.startOn
      ? Math.max(0, Math.round((Date.parse(`${current.endOn}T00:00:00Z`) - Date.parse(`${current.startOn}T00:00:00Z`)) / 86_400_000))
      : 0
    const endDate = new Date(`${startOn}T00:00:00Z`)
    endDate.setUTCDate(endDate.getUTCDate() + span)
    return this.saveEvent(actor, {
      id: input.id,
      ...input.boardId === undefined ? {} : { boardId: input.boardId },
      patch: {
        startOn,
        endOn: endDate.toISOString().slice(0, 10),
      },
    })
  }

  /** 删除日程。 */
  deleteEvent(actor: Actor, input: { readonly id: string; readonly boardId?: string | null }): { readonly deleted: boolean } {
    const scope = this.#scope(actor, input.boardId, true)
    const deleted = scope.store.deleteEvent(input.id)
    if (deleted) this.#activity(scope.board, actor, 'event.delete', 'event', input.id, {})
    return { deleted }
  }

  /** 新建共享看板。 */
  createBoard(actor: Actor, input: { readonly name: string }): Board {
    this.#assertActor(actor)
    const name = input.name.trim()
    if (name === '') throw new BoardFailure('invalid', '看板名称不能为空')
    if (name.length > BOARD_NAME_MAX) throw new BoardFailure('invalid', `看板名称最多 ${BOARD_NAME_MAX} 字`)
    const board = this.#sharedStore().createBoard({ name, owner: actor.account, id: this.#newId() })
    this.#activity(board, actor, 'board.create', 'board', board.id, { name })
    return board
  }

  /** 看板改名(仅所有者)。 */
  renameBoard(actor: Actor, input: { readonly boardId: string; readonly name: string }): Board {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能改看板名称')
    const name = input.name.trim()
    if (name === '' || name.length > BOARD_NAME_MAX) throw new BoardFailure('invalid', `看板名称需在 1–${BOARD_NAME_MAX} 字之间`)
    this.#sharedStore().renameBoard(input.boardId, name)
    this.#activity(scope.board, actor, 'board.rename', 'board', input.boardId, { name })
    const board = this.#sharedStore().getBoard(input.boardId)
    if (board === undefined) throw new BoardFailure('not-found', '看板不存在')
    return board
  }

  /** 归档看板(仅所有者)。 */
  archiveBoard(actor: Actor, input: { readonly boardId: string }): void {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能归档看板')
    this.#sharedStore().archiveBoard(input.boardId)
    this.#activity(scope.board, actor, 'board.archive', 'board', input.boardId, {})
  }

  /** 按账号邀请(所有者)。 */
  inviteByAccount(actor: Actor, input: {
    readonly boardId: string
    readonly account: string
    readonly role: BoardRole
  }): BoardMember {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能邀请成员')
    const account = input.account.trim()
    if (account === actor.account) throw new BoardFailure('invalid', '不需要邀请自己')
    try {
      assertAccountName(account)
    } catch {
      throw new BoardFailure('invalid', '账号格式不合法')
    }
    const role = normalizeRole(input.role)
    if (role === 'owner') throw new BoardFailure('invalid', '不能直接邀请为所有者')
    const exists = this.#deps.accountExists?.(account)
    if (exists === false) throw new BoardFailure('invalid', '没有这个账号')
    const member = this.#sharedStore().upsertMember({
      boardId: input.boardId,
      account,
      role,
      state: 'invited',
      invitedBy: actor.account,
    })
    this.#activity(scope.board, actor, 'member.invite', 'member', account, { role })
    return member
  }

  /** 生成邀请链接(所有者)。 */
  createInviteLink(actor: Actor, input: {
    readonly boardId: string
    readonly role: BoardRole
  }): { readonly token: string; readonly expiresAt: string } {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能生成邀请链接')
    const role = normalizeRole(input.role)
    if (role === 'owner') throw new BoardFailure('invalid', '链接不能授予所有者')
    const invite = this.#sharedStore().createInvite({ boardId: input.boardId, role, createdBy: actor.account })
    this.#activity(scope.board, actor, 'member.invite_link', 'board', input.boardId, { role, expiresAt: invite.expiresAt })
    return { token: invite.token, expiresAt: invite.expiresAt }
  }

  /** 用链接加入。 */
  joinByToken(actor: Actor, input: { readonly token: string }): Board {
    this.#assertActor(actor)
    const shared = this.#sharedStore()
    const invite = shared.getInvite(input.token.trim())
    if (invite === undefined) throw new BoardFailure('not-found', '链接无效')
    if (invite.usedBy !== null) throw new BoardFailure('invalid', '链接已被使用,请让所有者重新生成')
    if (Date.parse(invite.expiresAt) < this.#now()) throw new BoardFailure('invalid', '链接已过期,请让所有者重新生成')
    const board = shared.getBoard(invite.boardId)
    if (board === undefined || board.archivedAt !== null) throw new BoardFailure('not-found', '看板不存在或已归档')
    shared.upsertMember({ boardId: invite.boardId, account: actor.account, role: invite.role, state: 'active', invitedBy: invite.createdBy })
    shared.consumeInvite(invite.token, actor.account)
    shared.recordActivity({
      boardId: invite.boardId,
      actor: actor.account,
      verb: 'member.join',
      targetKind: 'member',
      targetId: actor.account,
      payload: JSON.stringify({ via: 'link' }),
    })
    return board
  }

  /** 接受按账号的邀请。 */
  acceptInvite(actor: Actor, input: { readonly boardId: string }): Board {
    this.#assertActor(actor)
    const shared = this.#sharedStore()
    const member = shared.memberOf(input.boardId, actor.account)
    if (member === undefined || member.state !== 'invited') throw new BoardFailure('not-found', '没有这条待接受邀请')
    const board = shared.getBoard(input.boardId)
    if (board === undefined || board.archivedAt !== null) throw new BoardFailure('not-found', '看板不存在或已归档')
    shared.upsertMember({ boardId: input.boardId, account: actor.account, role: member.role, state: 'active', invitedBy: member.invitedBy })
    shared.recordActivity({
      boardId: input.boardId,
      actor: actor.account,
      verb: 'member.accept',
      targetKind: 'member',
      targetId: actor.account,
      payload: null,
    })
    return board
  }

  /** 改成员角色(所有者;不能动自己)。 */
  updateMember(actor: Actor, input: { readonly boardId: string; readonly account: string; readonly role: BoardRole }): BoardMember {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能改成员角色')
    if (input.account === actor.account) throw new BoardFailure('invalid', '不能改自己的角色')
    const role = normalizeRole(input.role)
    const member = this.#sharedStore().memberOf(input.boardId, input.account)
    if (member === undefined || member.state === 'revoked') throw new BoardFailure('not-found', '这个账号不在看板里')
    this.#sharedStore().updateMemberRole(input.boardId, input.account, role)
    this.#activity(scope.board, actor, 'member.role', 'member', input.account, { role })
    const updated = this.#sharedStore().memberOf(input.boardId, input.account)
    if (updated === undefined) throw new BoardFailure('not-found', '成员不存在')
    return updated
  }

  /** 移除成员(所有者;不能移除自己)。 */
  removeMember(actor: Actor, input: { readonly boardId: string; readonly account: string }): void {
    const scope = this.#scope(actor, input.boardId, true)
    if (scope.role !== 'owner') throw new BoardFailure('denied', '只有所有者能移除成员')
    if (input.account === actor.account) throw new BoardFailure('invalid', '不能移除自己(所有者)')
    this.#sharedStore().revokeMember(input.boardId, input.account)
    this.#activity(scope.board, actor, 'member.remove', 'member', input.account, {})
  }

  /** 读某看板的活动记录(成员可读)。 */
  activity(actor: Actor, input: { readonly boardId: string; readonly limit?: number }): readonly unknown[] {
    const scope = this.#scope(actor, input.boardId, false)
    if (scope.board === null) return []
    return this.#sharedStore().listActivity(scope.board.id, input.limit)
  }

  /** 邀请有效期(给 UI 显示)。 */
  inviteTtlMs(): number {
    return INVITE_TTL_MS
  }

  /** 关全部连接(插件卸载)。 */
  dispose(): void {
    for (const store of this.#personal.values()) {
      try {
        store.close()
      } catch {
        // 卸载零残留优先:单个关闭失败不影响其它
      }
    }
    this.#personal.clear()
    try {
      this.#shared?.close()
    } catch {
      // 同上
    }
    this.#shared = undefined
  }
}

/** 把服务端异常收敛成可读文案(工具面用)。 */
export function failureOf(error: unknown): { readonly ok: false; readonly code: string; readonly message: string } {
  if (error instanceof BoardFailure) return { ok: false, code: error.code, message: error.message }
  return { ok: false, code: 'unavailable', message: error instanceof Error ? error.message : '任务看板暂时不可用' }
}

/** 任务来源的中文标签(客户端也有一份;这里给工具返回值用)。 */
export const SOURCE_LABEL: Readonly<Record<TaskSource, string>> = {
  manual: '手工',
  ai: '对话',
  quick_add: '一句话',
}
