/**
 * 任务看板页(侧栏入口 + 宿主 main keyed 页)。
 *
 * ## 形态纪律(frontend-style v4)
 * - 三视图是**同一份数据的三种看法**,不是三个入口:顶部胶囊分段切换,状态保持;
 * - 一句话添加是普通表单(不是决策层、不是浮层);解析结果用 chips 展示并可撤销;
 * - 逾期是页内提示条,不是 toast;
 * - 详情/成员是页内抽屉(z-index 100),不是 modal 遮罩。
 *
 * ## 数据与刷新
 * 快照一次拉全(看板 + 成员 + 任务 + 日程 + 逾期)。15 秒轮询 + 窗口聚焦刷新
 * + 同浏览器多标签 BroadcastChannel——跨账号协作方各自靠自己的轮询看到改动,
 * 不引入 SSE(那需要 access 再登记一条流端点,v1 不做)。
 *
 * ## 乐观更新
 * 拖拽/勾选先改本地再发请求;失败回滚成服务端真值并显示页内错误条。冲突(409)
 * 不走自动重试:提示"这一条已被他人修改"。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  acceptInvite,
  createBoard,
  deleteTask,
  fetchSnapshot,
  joinByToken,
  moveEvent,
  moveTask,
  quickAdd,
  type EventView,
  type ParsedCaptureView,
  type SnapshotView,
  type TaskStatusView,
  type TaskView,
} from './api.ts'
import {
  addDays,
  dayLabel,
  monthCursor,
  parseYmd,
  shiftMonth,
  today,
  ymd,
} from './date.ts'
import { useBoardDrag } from './dnd.ts'
import type { DropTarget } from './dnd.ts'
import { MembersDrawer, TaskDrawer, errorTextOf } from './drawers.tsx'
import { STATUS_ORDER, type BoardActions } from './ui-types.ts'
import { CalendarView, KanbanView, ListView } from './views.tsx'

/** 轮询间隔(跨账号协作方各自刷新)。 */
const REFRESH_MS = 15_000

/** 快照窗口(重复物化与日程读取)。 */
const WINDOW_DAYS = 60

/** 视图。 */
type ViewKind = 'kanban' | 'calendar' | 'list'

/** 一句话结果(可撤销)。 */
interface QuickResult {
  readonly parsed: ParsedCaptureView
  readonly id: string
  readonly kind: 'task' | 'event'
}

/** 页面 props(宿主标准面;侧栏页拿不到会话绑定,故全部可选)。 */
export interface BoardPageProps {
  readonly sessionId?: string
}

/** 本地改一条任务(乐观更新)。 */
function patchTask(tasks: readonly TaskView[], id: string, patch: Partial<TaskView>): readonly TaskView[] {
  return tasks.map(task => task.id === id ? { ...task, ...patch } : task)
}

/** 页面。 */
export function BoardPage(_props: BoardPageProps): ReactElement {
  const now = today()
  const [snapshot, setSnapshot] = useState<SnapshotView | null>(null)
  const [boardId, setBoardId] = useState<string | null>(null)
  const [view, setView] = useState<ViewKind>('kanban')
  const [month, setMonth] = useState(() => monthCursor(new Date()))
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<TaskView | null>(null)
  const [membersOpen, setMembersOpen] = useState(false)
  const [quick, setQuick] = useState<QuickResult | null>(null)
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [newBoard, setNewBoard] = useState('')
  const [busy, setBusy] = useState(false)
  const textRef = useRef<HTMLInputElement>(null)

  /**
   * 快照请求序号:切换看板时旧请求可能后到,直接 setState 会把页面刷回上一个
   * 看板(harness 实测:快速切换后界面混着两个看板的任务)。只认最新一次。
   */
  const seqRef = useRef(0)

  /** 拉快照。 */
  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const seq = seqRef.current + 1
    seqRef.current = seq
    try {
      const next = await fetchSnapshot({
        board: boardId,
        from: now,
        to: ymd(addDays(parseYmd(now) ?? new Date(), WINDOW_DAYS)),
      }, signal)
      if (seq !== seqRef.current) return
      setSnapshot(next)
      setError('')
    } catch (caught) {
      const message = errorTextOf(caught)
      if (message !== '') setError(message)
    }
  }, [boardId, now])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => { controller.abort() }
  }, [refresh])

  // 轮询 + 聚焦刷新 + 跨标签广播(同浏览器另一个标签改完立刻同步)。
  useEffect(() => {
    const timer = setInterval(() => { void refresh() }, REFRESH_MS)
    const onVisible = (): void => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    let channel: BroadcastChannel | null = null
    try {
      channel = new BroadcastChannel('eterna-board')
      channel.onmessage = (): void => { void refresh() }
    } catch {
      channel = null
    }
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      channel?.close()
    }
  }, [refresh])

  // 邀请链接落地:/?board-join=<token> → 加入后刷新并抹掉参数。
  useEffect(() => {
    const url = new URL(window.location.href)
    const token = url.searchParams.get('board-join')
    if (token === null || token === '') return
    void joinByToken(token)
      .then((board) => {
        url.searchParams.delete('board-join')
        window.history.replaceState(null, '', url.toString())
        setBoardId(board.id)
        setMembersOpen(false)
      })
      .catch((caught) => { setError(errorTextOf(caught)) })
  }, [])

  const announceChange = useCallback((): void => {
    try {
      new BroadcastChannel('eterna-board').postMessage('changed')
    } catch {
      // 广播不可用(隐私模式):靠轮询
    }
  }, [])

  /** 写操作统一出口:失败回滚 + 页内错误。 */
  const mutate = useCallback(async (body: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await body()
      await refresh()
      announceChange()
      return true
    } catch (caught) {
      setError(errorTextOf(caught))
      await refresh()
      return false
    } finally {
      setBusy(false)
    }
  }, [announceChange, refresh])

  /** 拖拽落点。 */
  const onDrop = useCallback((source: { taskId?: string; eventId?: string }, target: DropTarget): void => {
    if (!snapshot) return
    if (source.taskId !== undefined) {
      const task = snapshot.tasks.find(item => item.id === source.taskId)
      if (task === undefined) return
      if (target.kind === 'status') {
        if (task.status === target.value) return
        setSnapshot(current => current === null ? current : { ...current, tasks: patchTask(current.tasks, task.id, { status: target.value as TaskStatusView }) })
        void mutate(() => moveTask({ id: task.id, board: boardId, status: target.value as TaskStatusView }))
        return
      }
      if (task.scheduledOn === target.value) return
      setSnapshot(current => current === null ? current : { ...current, tasks: patchTask(current.tasks, task.id, { scheduledOn: target.value }) })
      void mutate(() => moveTask({ id: task.id, board: boardId, scheduledOn: target.value }))
      return
    }
    if (source.eventId !== undefined) {
      const event = snapshot.events.find(item => item.id === source.eventId)
      if (event === undefined || event.startOn === target.value) return
      void mutate(() => moveEvent({ id: event.id, board: boardId, startOn: target.value }))
    }
  }, [boardId, mutate, snapshot])

  const drag = useBoardDrag({ onDrop, enabled: !busy })

  /** 键盘:空格拾起 → 方向键移动 → 回车放下 → Esc 取消。 */
  const onCardKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>, task: TaskView): void => {
    if (event.key === ' ') {
      event.preventDefault()
      setPickedId(current => current === task.id ? null : task.id)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (pickedId === task.id) setPickedId(null)
      else setEditing(task)
      return
    }
    if (event.key === 'Escape') { setPickedId(null); return }
    if (pickedId !== task.id) return
    if (view === 'kanban' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      const at = STATUS_ORDER.indexOf(task.status)
      const next = STATUS_ORDER[at + (event.key === 'ArrowRight' ? 1 : -1)]
      if (next !== undefined) void mutate(() => moveTask({ id: task.id, board: boardId, status: next }))
      return
    }
    if (view === 'calendar' && event.key.startsWith('Arrow')) {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' ? -7 : 7
      const base = task.scheduledOn ?? now
      const next = ymd(addDays(parseYmd(base) ?? new Date(), delta))
      void mutate(() => moveTask({ id: task.id, board: boardId, scheduledOn: next }))
    }
  }, [boardId, mutate, now, pickedId, view])

  /** 一句话添加。 */
  const submitQuick = useCallback(async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    const input = textRef.current
    const text = input?.value.trim() ?? ''
    if (text === '') return
    setBusy(true)
    try {
      const result = await quickAdd({ text, board: boardId })
      if (input !== null) input.value = ''
      setQuick({
        parsed: result.parsed,
        id: result.task?.id ?? result.event?.id ?? '',
        kind: result.task === undefined ? 'event' : 'task',
      })
      await refresh()
      announceChange()
    } catch (caught) {
      setError(errorTextOf(caught))
    } finally {
      setBusy(false)
    }
  }, [announceChange, boardId, refresh])

  /** 撤销刚建的一条。 */
  const undoQuick = useCallback(async (): Promise<void> => {
    if (quick === null || quick.id === '') return
    const created = quick
    setQuick(null)
    if (created.kind !== 'task') return
    await mutate(() => deleteTask({ id: created.id, board: boardId }))
  }, [boardId, mutate, quick])

  const actions: BoardActions = useMemo(() => ({
    me: snapshot?.me ?? '',
    now,
    boardId,
    members: snapshot?.members ?? [],
    onDrop,
    pickedId,
    onPick: setPickedId,
    onNudge: () => {},
    onOpenTask: task => { setEditing(task) },
    onToggleDone: (task) => {
      const next: TaskStatusView = task.status === 'done' ? 'todo' : 'done'
      setSnapshot(current => current === null ? current : { ...current, tasks: patchTask(current.tasks, task.id, { status: next }) })
      void mutate(() => moveTask({ id: task.id, board: boardId, status: next }))
    },
    month,
    onShiftMonth: (delta) => { setMonth(current => shiftMonth(current, delta)) },
    onToday: () => { setMonth(monthCursor(new Date())) },
    onOpenEvent: (event: EventView) => {
      const linked = snapshot?.tasks.find(task => task.id === event.taskId)
      if (linked !== undefined) setEditing(linked)
      else setError(`「${event.title}」是日程(${dayLabel(event.startOn, now)});v1 在日历上只读,改日期请拖动它。`)
    },
  }), [boardId, month, mutate, now, onDrop, pickedId, snapshot])

  const boards = snapshot?.boards ?? []
  const tasks = snapshot?.tasks ?? []
  const events = snapshot?.events ?? []
  const overdue = snapshot?.overdue ?? []
  const activeBoard = snapshot?.activeBoard ?? null
  const overdueNames = overdue
    .map(item => tasks.find(task => task.id === item.taskId))
    .filter((task): task is TaskView => task !== undefined)
    .slice(0, 2)
    .map(task => `${task.title}(逾期 ${overdue.find(item => item.taskId === task.id)?.days ?? 0} 天)`)
    .join('、')

  const createBoardNow = async (): Promise<void> => {
    const name = newBoard.trim()
    if (name === '') return
    setBusy(true)
    try {
      const board = await createBoard(name)
      setNewBoard('')
      setCreating(false)
      setBoardId(board.id)
      await refresh()
    } catch (caught) {
      setError(errorTextOf(caught))
    } finally {
      setBusy(false)
    }
  }

  const accept = async (inviteBoard: string): Promise<void> => {
    await mutate(async () => { await acceptInvite(inviteBoard) })
    setBoardId(inviteBoard)
  }

  /** 抽屉已提交成功:关掉并拉一次真值。 */
  const afterDrawerSave = (): void => {
    setEditing(null)
    announceChange()
    void refresh()
  }

  return (
    <div data-eterna-board="page" onPointerDown={drag.onPointerDown}>
      <header data-head="">
        <div data-titles="">
          <h1>任务</h1>
          <p data-sub="">看板管推进,日历管排期,清单管收口。同一份数据,三种看法。</p>
        </div>
        <div data-actions="">
          {activeBoard === null ? null : (
            <button className="eb-btn" type="button" onClick={() => { setMembersOpen(true) }}>
              <Icon name="users" size={16} />
              {`成员 · ${snapshot?.members.length ?? 0}`}
            </button>
          )}
          <button className="eb-btn" type="button" onClick={() => { setCreating(true) }}>
            <Icon name="plus" size={16} />
            新建看板
          </button>
        </div>
      </header>

      {error === '' ? null : (
        <div data-error="" role="alert">
          <span className="eb-chip" data-tone="danger">!</span>
          {error}
          <button className="eb-btn" data-kind="ghost" data-size="sm" type="button" onClick={() => { setError('') }}>知道了</button>
        </div>
      )}

      {creating ? (
        <div data-toolbar="">
          <input
            aria-label="看板名称"
            placeholder="看板名称,例如「产品发布」"
            value={newBoard}
            onChange={(event) => { setNewBoard(event.target.value) }}
            style={{ minHeight: '40px', minWidth: '240px', padding: '0 var(--et-space-3)', border: '1px solid var(--et-border)', borderRadius: 'var(--et-radius-sm)', background: 'var(--et-surface-3)', color: 'var(--et-fg)' }}
          />
          <button className="eb-btn" data-kind="primary" type="button" disabled={busy} onClick={() => { void createBoardNow() }}>创建</button>
          <button className="eb-btn" data-kind="ghost" type="button" onClick={() => { setCreating(false); setNewBoard('') }}>取消</button>
        </div>
      ) : null}

      <div data-toolbar="">
        <label data-board-pick="">
          <Icon name="kanban" size={16} />
          <select
            aria-label="选择看板"
            value={boardId ?? ''}
            onChange={(event) => {
              const value = event.target.value
              setBoardId(value === '' ? null : value)
              setEditing(null)
            }}
          >
            <option value="">我的任务(仅自己)</option>
            {boards.map(board => <option key={board.id} value={board.id}>{board.name}</option>)}
          </select>
          <span data-board-mark="">{boardId === null ? '私有' : `共享 · 所有者 ${activeBoard?.ownerAccount ?? ''}`}</span>
        </label>

        <div data-views="" role="tablist" aria-label="视图">
          {(['kanban', 'calendar', 'list'] as const).map(kind => (
            <button
              key={kind}
              role="tab"
              type="button"
              aria-selected={view === kind}
              onClick={() => { setView(kind) }}
            >
              {kind === 'kanban' ? '看板' : kind === 'calendar' ? '日历' : '清单'}
            </button>
          ))}
        </div>
      </div>

      {(snapshot?.pendingInvites ?? []).map(invite => (
        <div key={invite.boardId} data-notice="" role="status">
          <span aria-hidden="true"><Icon name="bell" size={16} /></span>
          <span data-grow="">
            {`${invite.invitedBy ?? '有人'} 邀请你加入「${invite.boardName}」(${invite.role === 'editor' ? '可编辑' : '只读'})`}
          </span>
          <button className="eb-btn" data-kind="primary" data-size="sm" type="button" onClick={() => { void accept(invite.boardId) }}>接受</button>
        </div>
      ))}

      <div data-quickadd="">
        <form data-quick-field="" onSubmit={(event) => { void submitQuick(event) }} autoComplete="off">
          <input
            ref={textRef}
            type="text"
            placeholder="一句话添加:明天下午三点 交周报 重要 · 或「日程:周五 发布评审」"
            aria-label="一句话添加任务或日程"
          />
          <button className="eb-btn" data-kind="primary" type="submit" disabled={busy}>
            <Icon name="plus" size={16} />
            <span>添加</span>
          </button>
        </form>
        <p data-hint="">支持:今天 / 明天 / 后天 / 周五 / 下周三 / 11月5日 / 5号 / 3天后 / 每天 · 每周 · 每月 · 急 / 重要</p>
        {quick === null ? null : (
          <div data-parse="">
            <span>已解析:</span>
            <span className="eb-chip">{`${quick.kind === 'event' ? '日程' : '任务'} · ${quick.parsed.title}`}</span>
            <span className="eb-chip">
              {quick.parsed.scheduledOn === null ? '无日期 → 清单「无日期」' : `已排 ${dayLabel(quick.parsed.scheduledOn, now)}`}
            </span>
            {quick.parsed.dueOn === null ? null : <span className="eb-chip">{`截止 ${dayLabel(quick.parsed.dueOn, now)}`}</span>}
            {quick.parsed.priority === 0 ? null : (
              <span className="eb-chip" data-tone={quick.parsed.priority === 2 ? 'danger' : 'warn'}>
                {quick.parsed.priority === 2 ? '紧急' : '重要'}
              </span>
            )}
            {quick.parsed.repeat === 'none' ? null : (
              <span className="eb-chip">{quick.parsed.repeat === 'daily' ? '每天' : quick.parsed.repeat === 'weekly' ? '每周' : '每月'}</span>
            )}
            {quick.parsed.ignoredTime === null ? null : (
              <span className="eb-chip" data-tone="mono">{`已忽略时刻 ${quick.parsed.ignoredTime}`}</span>
            )}
            <span data-grow="" />
            <button className="eb-btn" data-kind="ghost" data-size="sm" type="button" onClick={() => { void undoQuick() }}>撤销</button>
          </div>
        )}
      </div>

      {overdue.length === 0 ? null : (
        <div data-notice="" role="status">
          <span aria-hidden="true"><Icon name="bell" size={16} /></span>
          <span data-grow="">
            <strong>{`${overdue.length} 项已逾期`}</strong>
            {`:${overdueNames}。今天先处理这些。`}
          </span>
        </div>
      )}

      {view === 'kanban' ? (
        <KanbanView tasks={tasks} actions={actions} pickedId={pickedId} onCardKeyDown={onCardKeyDown} />
      ) : view === 'calendar' ? (
        <CalendarView tasks={tasks} events={events} actions={actions} pickedId={pickedId} onCardKeyDown={onCardKeyDown} />
      ) : (
        <ListView tasks={tasks} actions={actions} pickedId={pickedId} onCardKeyDown={onCardKeyDown} />
      )}

      {drag.ghost === null ? null : (
        <div data-eterna-board-ghost="" style={{ left: drag.ghost.x, top: drag.ghost.y }}>{drag.ghost.label}</div>
      )}

      {editing === null ? null : (
        <TaskDrawer
          task={editing}
          boardId={boardId}
          me={snapshot?.me ?? ''}
          members={snapshot?.members ?? []}
          onClose={() => { setEditing(null) }}
          onSaved={() => { afterDrawerSave() }}
          onDeleted={() => { setEditing(null); void mutate(async () => {}) }}
          onError={(message) => { setError(message) }}
        />
      )}

      {membersOpen && activeBoard !== null ? (
        <MembersDrawer
          board={activeBoard}
          me={snapshot?.me ?? ''}
          members={snapshot?.members ?? []}
          onClose={() => { setMembersOpen(false) }}
          onChanged={() => { void refresh() }}
          onError={(message) => { setError(message) }}
        />
      ) : null}
    </div>
  )
}
