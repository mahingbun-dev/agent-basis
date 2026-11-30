/**
 * 视图共享的 props 类型(三视图与抽屉共用的动作面)。
 *
 * 把动作收成一组回调而不是让每个视图自己去调 API:乐观更新、错误回滚、
 * 冲突提示只在 BoardPage 一处实现,三视图只负责渲染与命中。
 */
import type { DropTarget } from './dnd.ts'
import type { DragSource } from './dnd.ts'
import type { EventView, MemberView, TaskStatusView, TaskView } from './api.ts'

/** 三视图与抽屉共用的动作面。 */
export interface BoardActions {
  /** 当前账号(标「我」)。 */
  readonly me: string
  /** 今天 `YYYY-MM-DD`。 */
  readonly now: string
  /** 当前看板 id(null = 个人空间)。 */
  readonly boardId: string | null
  /** 成员表(卡片头像与负责人下拉用)。 */
  readonly members: readonly MemberView[]
  /** 拖拽落点。 */
  readonly onDrop: (source: DragSource, target: DropTarget) => void
  /** 键盘拾起(id;null = 放下)。 */
  readonly pickedId: string | null
  readonly onPick: (id: string | null) => void
  /** 键盘移动(看板换列 / 日历改日)。 */
  readonly onNudge: (taskId: string, direction: 'left' | 'right' | 'up' | 'down') => void
  /** 打开任务详情。 */
  readonly onOpenTask: (task: TaskView) => void
  /** 行内勾完成。 */
  readonly onToggleDone: (task: TaskView) => void
  /** 移动端月份游标。 */
  readonly month: Date
  readonly onShiftMonth: (delta: number) => void
  readonly onToday: () => void
  /** 日历上的日程点击(打开所属任务或只读提示)。 */
  readonly onOpenEvent: (event: EventView) => void
}

/** 任务卡片的键位回调(空格/回车/Esc/方向键)。 */
export interface CardKeys {
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>, task: TaskView) => void
}

/** 状态中文。 */
export const STATUS_LABEL: Readonly<Record<TaskStatusView, string>> = {
  todo: '待办',
  doing: '进行中',
  done: '已完成',
}

/** 状态顺序(键盘左右移动用)。 */
export const STATUS_ORDER: readonly TaskStatusView[] = ['todo', 'doing', 'done']

/** 成员显示名:本人显示「我」,其余取账号 @ 前段。 */
export function memberName(account: string | null, me: string): string {
  if (account === null || account === '') return ''
  if (account === me) return '我'
  const at = account.indexOf('@')
  return at > 0 ? account.slice(0, at) : account
}
