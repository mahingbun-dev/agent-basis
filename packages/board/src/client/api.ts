/**
 * 任务看板客户端 API 面:同源 fetch 封装(/access/api/board/*)。
 *
 * ## 错误面
 * access 用 `{error: 中文}` 回错(status 非 2xx)。本层统一抛 {@link BoardApiError}
 * 并把 status 带出来,让 UI 能区分「未登录 401」「非成员 404」「只读 403」
 * 「冲突 409」「内核未就绪 503」——五者的用户可见文案完全不同。
 *
 * ## 为什么一律 POST
 * 端点只有 POST(见 access/board-routes.ts):GET 的 pathname 已剥 query,
 * 参数进不去;POST 顺带吃同源闸与限速。
 */

/** 端点前缀(与 access 的 BOARD_ROUTE_PREFIX 对齐)。 */
const API = '/access/api/board/'

/** 任务状态 / 优先级 / 重复 / 来源(与服务面同形)。 */
export type TaskStatusView = 'todo' | 'doing' | 'done'
export type PriorityView = 0 | 1 | 2
export type RepeatView = 'none' | 'daily' | 'weekly' | 'monthly'
export type BoardRoleView = 'owner' | 'editor' | 'viewer'

/** 一条任务(服务面 Task 的同形投影)。 */
export interface TaskView {
  readonly id: string
  readonly boardId: string | null
  readonly title: string
  readonly notes: string
  readonly status: TaskStatusView
  readonly priority: PriorityView
  readonly scheduledOn: string | null
  readonly scheduledTime: string | null
  readonly dueOn: string | null
  readonly dueTime: string | null
  readonly repeat: RepeatView
  readonly repeatAnchorOn: string | null
  readonly repeatUntil: string | null
  readonly repeatDoneCount: number
  readonly repeatLastDone: string | null
  readonly doneAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly rev: number
  readonly source: 'manual' | 'ai' | 'quick_add'
  readonly captureText: string | null
  readonly sortOrder: number
  readonly assignee: string | null
  readonly createdBy: string | null
}

/** 一条日程。 */
export interface EventView {
  readonly id: string
  readonly boardId: string | null
  readonly title: string
  readonly notes: string
  readonly startOn: string
  readonly endOn: string
  readonly taskId: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly rev: number
  readonly createdBy: string | null
}

/** 一个看板。 */
export interface BoardView {
  readonly id: string
  readonly name: string
  readonly ownerAccount: string
  readonly createdAt: string
  readonly archivedAt: string | null
}

/** 一个成员。 */
export interface MemberView {
  readonly boardId: string
  readonly account: string
  readonly role: BoardRoleView
  readonly state: 'invited' | 'active' | 'revoked'
  readonly invitedBy: string | null
  readonly invitedAt: string | null
  readonly joinedAt: string | null
}

/** 快照(页面全部数据来源)。 */
export interface SnapshotView {
  readonly me: string
  readonly boards: readonly BoardView[]
  readonly activeBoard: BoardView | null
  readonly members: readonly MemberView[]
  readonly pendingInvites: readonly (MemberView & { readonly boardName: string })[]
  readonly tasks: readonly TaskView[]
  readonly events: readonly EventView[]
  readonly overdue: readonly { readonly taskId: string; readonly days: number }[]
}

/** 一句话解析结果(与服务面 ParsedCapture 同形)。 */
export interface ParsedCaptureView {
  readonly kind: 'task' | 'event'
  readonly title: string
  readonly scheduledOn: string | null
  readonly scheduledTime: string | null
  readonly dueOn: string | null
  readonly dueTime: string | null
  readonly priority: PriorityView
  readonly repeat: RepeatView
  readonly ignoredTime: string | null
  readonly matched: readonly string[]
}

/** 端点错误(带 status,供 UI 分支文案)。 */
export class BoardApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'BoardApiError'
    this.status = status
  }
}

/** 统一的 POST 调用。 */
async function post<T>(action: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${API}${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    ...signal === undefined ? {} : { signal },
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const message = typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? String((parsed as { readonly error: unknown }).error)
      : `请求失败(HTTP ${response.status})`
    throw new BoardApiError(response.status, message)
  }
  return parsed as T
}

/** 读快照。 */
export function fetchSnapshot(input: {
  readonly board: string | null
  readonly from?: string
  readonly to?: string
}, signal?: AbortSignal): Promise<SnapshotView> {
  return post<SnapshotView>('snapshot', {
    board: input.board,
    ...input.from === undefined ? {} : { from: input.from },
    ...input.to === undefined ? {} : { to: input.to },
  }, signal)
}

/** 一句话添加。 */
export function quickAdd(input: {
  readonly text: string
  readonly board: string | null
}, signal?: AbortSignal): Promise<{ readonly parsed: ParsedCaptureView; readonly task?: TaskView; readonly event?: EventView }> {
  return post('quick-add', { text: input.text, board: input.board }, signal)
}

/** 存任务(新建或更新;只传改动字段)。 */
export function saveTask(input: {
  readonly id?: string
  readonly board: string | null
  readonly expectedRev?: number
  readonly fields: Record<string, unknown>
}, signal?: AbortSignal): Promise<TaskView> {
  return post('task-save', {
    ...input.id === undefined ? {} : { id: input.id },
    board: input.board,
    ...input.expectedRev === undefined ? {} : { expectedRev: input.expectedRev },
    fields: input.fields,
  }, signal)
}

/** 移动任务(改状态或改排期日)。 */
export function moveTask(input: {
  readonly id: string
  readonly board: string | null
  readonly status?: TaskStatusView
  readonly scheduledOn?: string | null
}, signal?: AbortSignal): Promise<TaskView> {
  return post('task-move', {
    id: input.id,
    board: input.board,
    ...input.status === undefined ? {} : { status: input.status },
    ...input.scheduledOn === undefined ? {} : { scheduledOn: input.scheduledOn },
  }, signal)
}

/** 删除任务。 */
export function deleteTask(input: {
  readonly id: string
  readonly board: string | null
}, signal?: AbortSignal): Promise<{ readonly deleted: boolean }> {
  return post('task-delete', { id: input.id, board: input.board }, signal)
}

/** 存日程。 */
export function saveEvent(input: {
  readonly id?: string
  readonly board: string | null
  readonly fields: Record<string, unknown>
}, signal?: AbortSignal): Promise<EventView> {
  return post('event-save', {
    ...input.id === undefined ? {} : { id: input.id },
    board: input.board,
    fields: input.fields,
  }, signal)
}

/** 移动日程(改起始日,保持跨度)。 */
export function moveEvent(input: {
  readonly id: string
  readonly board: string | null
  readonly startOn: string
}, signal?: AbortSignal): Promise<EventView> {
  return post('event-move', { id: input.id, board: input.board, startOn: input.startOn }, signal)
}

/** 删除日程。 */
export function deleteEvent(input: {
  readonly id: string
  readonly board: string | null
}, signal?: AbortSignal): Promise<{ readonly deleted: boolean }> {
  return post('event-delete', { id: input.id, board: input.board }, signal)
}

/** 建共享看板。 */
export function createBoard(name: string, signal?: AbortSignal): Promise<BoardView> {
  return post('board-create', { name }, signal)
}

/** 邀请(按账号)。 */
export function inviteByAccount(input: {
  readonly board: string
  readonly account: string
  readonly role: BoardRoleView
}, signal?: AbortSignal): Promise<MemberView> {
  return post('board-share', input, signal)
}

/** 生成邀请链接。 */
export function createInviteLink(input: {
  readonly board: string
  readonly role: BoardRoleView
}, signal?: AbortSignal): Promise<{ readonly token: string; readonly expiresAt: string }> {
  return post('board-invite-link', input, signal)
}

/** 用链接加入。 */
export function joinByToken(token: string, signal?: AbortSignal): Promise<BoardView> {
  return post('board-join', { token }, signal)
}

/** 接受按账号的邀请。 */
export function acceptInvite(board: string, signal?: AbortSignal): Promise<BoardView> {
  return post('board-accept', { board }, signal)
}

/** 改成员角色。 */
export function updateMember(input: {
  readonly board: string
  readonly account: string
  readonly role: BoardRoleView
}, signal?: AbortSignal): Promise<MemberView> {
  return post('board-member-update', input, signal)
}

/** 移除成员。 */
export function removeMember(input: {
  readonly board: string
  readonly account: string
}, signal?: AbortSignal): Promise<{ readonly removed: boolean }> {
  return post('board-member-remove', input, signal)
}

/** 读活动记录。 */
export function fetchActivity(board: string, signal?: AbortSignal): Promise<readonly {
  readonly id: string
  readonly actor: string
  readonly verb: string
  readonly targetId: string
  readonly at: string
}[]> {
  return post('activity', { board, limit: 30 }, signal)
}
