/**
 * 任务看板领域类型(服务面 / 工具面 / 客户端半边共用的唯一形状源)。
 *
 * ## 日期口径
 * 一切业务日期是 `YYYY-MM-DD` 的**本地日期字符串**(不做时区换算、不存时刻);
 * 时间戳(created_at/updated_at/done_at/at)是 ISO UTC。比较日期直接用字符串
 * 序关系(ISO 日期字典序 = 时间序),不解析成 Date 再比——少一处时区坑。
 *
 * ## 为什么个人空间也有 boardId 字段
 * 个人库与共享池共用同一套表结构与同一套读写代码(`board_id NULL` = 个人空间)。
 * 两套 schema 会让"同一条任务在看板/个人之间移动"变成数据迁移,而 v1 明确不做
 * 跨容器搬家——共表是最小实现,也保证查询路径只有一条。
 */

/** 任务状态(看板三列)。 */
export type TaskStatus = 'todo' | 'doing' | 'done'

/** 优先级:0 普通 / 1 重要 / 2 紧急。 */
export type Priority = 0 | 1 | 2

/** 重复规则(none = 不重复)。 */
export type Repeat = 'none' | 'daily' | 'weekly' | 'monthly'

/** 任务来源(用于审计与"这句话是怎么进来的")。 */
export type TaskSource = 'manual' | 'ai' | 'quick_add'

/** 看板角色。 */
export type BoardRole = 'owner' | 'editor' | 'viewer'

/** 成员状态:pending 邀请 / active 在席 / revoked 已移除。 */
export type MemberState = 'invited' | 'active' | 'revoked'

/** 一条任务。 */
export interface Task {
  readonly id: string
  readonly boardId: string | null
  readonly title: string
  readonly notes: string
  readonly status: TaskStatus
  readonly priority: Priority
  /** 排期日(日历上落在哪一天);null = 未排期。 */
  readonly scheduledOn: string | null
  /** 排期时刻 `HH:MM`(可空 = 只有日期)。 */
  readonly scheduledTime: string | null
  /** 截止日;null = 无截止。 */
  readonly dueOn: string | null
  /** 截止时刻 `HH:MM`(可空)。 */
  readonly dueTime: string | null
  readonly repeat: Repeat
  /** 重复种子日(每月按它的号对齐,不随完成漂移);null = 不重复。 */
  readonly repeatAnchorOn: string | null
  readonly repeatUntil: string | null
  /** 已完成次数(重复任务每完成一次 +1;单次任务恒 0)。 */
  readonly repeatDoneCount: number
  /** 最近一次完成本重复的日期 `YYYY-MM-DD`。 */
  readonly repeatLastDone: string | null
  readonly doneAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  /** 乐观锁版本;每次写 +1。 */
  readonly rev: number
  readonly source: TaskSource
  readonly captureText: string | null
  readonly sortOrder: number
  readonly assignee: string | null
  readonly createdBy: string | null
}

/** 一条日程(日期级,可跨天)。 */
export interface BoardEvent {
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

/** 一个看板(共享容器;个人空间没有看板行)。 */
export interface Board {
  readonly id: string
  readonly name: string
  readonly ownerAccount: string
  readonly createdAt: string
  readonly archivedAt: string | null
}

/** 一个成员。 */
export interface BoardMember {
  readonly boardId: string
  readonly account: string
  readonly role: BoardRole
  readonly state: MemberState
  readonly invitedBy: string | null
  readonly invitedAt: string | null
  readonly joinedAt: string | null
}

/** 待接受邀请(成员行 + 看板名,UI 直接展示,不用再查一次)。 */
export interface PendingInvite extends BoardMember {
  readonly boardName: string
}

/** 一张邀请链接。 */
export interface BoardInvite {
  readonly token: string
  readonly boardId: string
  readonly role: BoardRole
  readonly createdBy: string
  readonly expiresAt: string
  readonly usedBy: string | null
  readonly usedAt: string | null
}

/** 活动记录(只读投影)。 */
export interface ActivityEntry {
  readonly id: string
  readonly boardId: string | null
  readonly actor: string
  readonly verb: string
  readonly targetKind: 'task' | 'event' | 'board' | 'member'
  readonly targetId: string
  readonly payload: string | null
  readonly at: string
}

/** 操作者(access 守卫传入;绝不信任前端)。 */
export interface Actor {
  readonly account: string
  readonly userId: number
}

/** 一句话解析结果。 */
export interface ParsedCapture {
  readonly kind: 'task' | 'event'
  readonly title: string
  readonly scheduledOn: string | null
  /** 解析出的排期时刻 `HH:MM`;null = 只有日期。 */
  readonly scheduledTime: string | null
  readonly dueOn: string | null
  /** 解析出的截止时刻 `HH:MM`;null = 只有日期。 */
  readonly dueTime: string | null
  readonly priority: Priority
  readonly repeat: Repeat
  /** 被剥离并忽略的时刻原文(日程或没日期时,时刻无处可落)。 */
  readonly ignoredTime: string | null
  /** 被识别并剥离的片段(按出现顺序),供 UI 显示 chips。 */
  readonly matched: readonly string[]
}

/** 快照(页面与工具共用一次拉全的读面)。 */
export interface BoardSnapshot {
  /** 当前操作者账号(UI 用来标「我」、隐藏"移除自己")。 */
  readonly me: string
  readonly boards: readonly Board[]
  readonly activeBoard: Board | null
  readonly members: readonly BoardMember[]
  readonly pendingInvites: readonly PendingInvite[]
  readonly tasks: readonly Task[]
  readonly events: readonly BoardEvent[]
  /** 今日到期 / 逾期(未完成)。 */
  readonly overdue: readonly { readonly taskId: string; readonly days: number }[]
}

/** 服务面错误码(HTTP 层据此映射状态码)。 */
export type BoardErrorCode = 'invalid' | 'not-found' | 'denied' | 'conflict' | 'unavailable'

/** 服务面失败(typed;HTTP 层不解析文案,只看 code)。 */
export class BoardFailure extends Error {
  readonly code: BoardErrorCode
  constructor(code: BoardErrorCode, message: string) {
    super(message)
    this.name = 'BoardFailure'
    this.code = code
  }
}

/** 写任务时允许改的字段(全部可选;id/boardId/createdBy 不可经此改)。 */
export interface TaskPatch {
  readonly title?: string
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
  readonly assignee?: string | null
  readonly sortOrder?: number
}

/** 写日程时允许改的字段。 */
export interface EventPatch {
  readonly title?: string
  readonly notes?: string
  readonly startOn?: string
  readonly endOn?: string
  readonly taskId?: string | null
}
