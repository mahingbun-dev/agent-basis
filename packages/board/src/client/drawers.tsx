/**
 * 两个页内抽屉:任务详情 / 成员与邀请。
 *
 * ## 交互纪律(v4 铁律 8)
 * - 详情是**合并保存**:任一字段改动只点亮一个「保存」,无改动时禁用;
 * - 删除/移除成员是**两击确认**(第一次点击文案变化,禁用原生 confirm);
 * - 抽屉是页内层叠(z-index 100),不是 modal 遮罩——不阻断页面其它区域阅读。
 *
 * ## 保存为什么提交全部字段
 * 服务面是"只改传入字段"的语义,提交全量等价于"按表单覆盖",语义明确;
 * 只提交 diff 会在并发场景下把别人的改动覆盖得莫名其妙。并发由 rev 拦:
 * 版本不一致 → 409 → 提示刷新,不静默覆盖。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  BoardApiError,
  deleteTask,
  fetchActivity,
  inviteByAccount,
  createInviteLink,
  removeMember,
  saveTask,
  updateMember,
  type BoardRoleView,
  type BoardView,
  type MemberView,
  type PriorityView,
  type RepeatView,
  type TaskStatusView,
  type TaskView,
} from './api.ts'
import { priorityLabel, repeatLabel } from './date.ts'
import { memberName } from './ui-types.ts'

/** 错误文案(按 status 分支)。 */
export function errorTextOf(error: unknown): string {
  if (error instanceof BoardApiError) {
    if (error.status === 401) return '登录状态已失效,请重新登录后刷新。'
    if (error.status === 404) return error.message
    if (error.status === 403) return error.message
    if (error.status === 409) return '这一条已被他人修改,刷新后再改。'
    if (error.status === 503) return '任务看板未就绪(插件未装载或仍在启动)。'
    return `请求失败(HTTP ${error.status}):${error.message}`
  }
  if (error instanceof Error && error.name === 'AbortError') return ''
  return '无法连接服务端,检查网络后重试。'
}

/** 表单值。 */
interface TaskForm {
  title: string
  notes: string
  status: TaskStatusView
  priority: PriorityView
  scheduledOn: string
  scheduledTime: string
  dueOn: string
  dueTime: string
  repeat: RepeatView
  repeatUntil: string
  assignee: string
}

/** 任务 → 表单值。 */
function formOf(task: TaskView): TaskForm {
  return {
    title: task.title,
    notes: task.notes,
    status: task.status,
    priority: task.priority,
    scheduledOn: task.scheduledOn ?? '',
    scheduledTime: task.scheduledTime ?? '',
    dueOn: task.dueOn ?? '',
    dueTime: task.dueTime ?? '',
    repeat: task.repeat,
    repeatUntil: task.repeatUntil ?? '',
    assignee: task.assignee ?? '',
  }
}

/** 任务详情抽屉。 */
export function TaskDrawer(props: {
  readonly task: TaskView
  readonly boardId: string | null
  readonly me: string
  readonly members: readonly MemberView[]
  readonly onClose: () => void
  readonly onSaved: (task: TaskView) => void
  readonly onDeleted: (id: string) => void
  readonly onError: (message: string) => void
}): ReactElement {
  const { task, boardId, me, members, onClose, onSaved, onDeleted, onError } = props
  const initial = useMemo(() => formOf(task), [task])
  const [form, setForm] = useState<TaskForm>(initial)
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [activity, setActivity] = useState<readonly { readonly id: string; readonly actor: string; readonly verb: string; readonly at: string }[]>([])

  useEffect(() => {
    setForm(initial)
    setArmed(false)
  }, [initial])

  useEffect(() => {
    if (boardId === null) {
      setActivity([])
      return
    }
    const controller = new AbortController()
    void fetchActivity(boardId, controller.signal)
      .then(items => { setActivity(items) })
      .catch(() => { setActivity([]) })
    return () => { controller.abort() }
  }, [boardId, task.id])

  const dirty = JSON.stringify(form) !== JSON.stringify(initial)

  const set = <K extends keyof TaskForm>(key: K, value: TaskForm[K]): void => {
    setForm(current => ({ ...current, [key]: value }))
  }

  const save = async (): Promise<void> => {
    if (form.title.trim() === '') { onError('标题不能为空'); return }
    if (form.repeat !== 'none' && form.scheduledOn === '' && form.dueOn === '') {
      onError('重复任务需要排期日或截止日;要停止重复请把重复设为「不重复」')
      return
    }
    if (form.scheduledTime !== '' && form.scheduledOn === '') { onError('填了排期时刻就要选排期日'); return }
    if (form.dueTime !== '' && form.dueOn === '') { onError('填了截止时刻就要选截止日'); return }
    setBusy(true)
    try {
      const saved = await saveTask({
        id: task.id,
        board: boardId,
        expectedRev: task.rev,
        fields: {
          title: form.title.trim(),
          notes: form.notes,
          status: form.status,
          priority: form.priority,
          scheduledOn: form.scheduledOn === '' ? null : form.scheduledOn,
          scheduledTime: form.scheduledTime === '' ? null : form.scheduledTime,
          dueOn: form.dueOn === '' ? null : form.dueOn,
          dueTime: form.dueTime === '' ? null : form.dueTime,
          repeat: form.repeat,
          repeatUntil: form.repeatUntil === '' ? null : form.repeatUntil,
          assignee: form.assignee === '' ? null : form.assignee,
        },
      })
      onSaved(saved)
    } catch (error) {
      onError(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!armed) { setArmed(true); return }
    setBusy(true)
    try {
      await deleteTask({ id: task.id, board: boardId })
      onDeleted(task.id)
    } catch (error) {
      onError(errorTextOf(error))
      setBusy(false)
    }
  }

  const assignable = members.filter(member => member.state === 'active')

  return (
    <aside data-eterna-board="drawer" aria-label="任务详情">
      <header data-drawer-head="">
        <div data-titles="">
          <h2>{form.title.trim() === '' ? '未命名任务' : form.title}</h2>
          <div data-sub="">
            {`${boardId === null ? '我的任务' : '共享看板'} · ${task.source === 'quick_add' ? '一句话创建' : task.source === 'ai' ? '对话创建' : '手工创建'}`}
          </div>
        </div>
        <button className="eb-icon-btn" type="button" aria-label="关闭详情" onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </header>

      <div data-field="">
        <label htmlFor="eb-d-title">标题</label>
        <input id="eb-d-title" type="text" value={form.title} onChange={(event) => { set('title', event.target.value) }} />
      </div>

      <div data-pair="">
        <div data-field="">
          <label htmlFor="eb-d-status">状态</label>
          <select id="eb-d-status" value={form.status} onChange={(event) => { set('status', event.target.value as TaskStatusView) }}>
            <option value="todo">待办</option>
            <option value="doing">进行中</option>
            <option value="done">已完成</option>
          </select>
        </div>
        <div data-field="">
          <label htmlFor="eb-d-priority">优先级</label>
          <select id="eb-d-priority" value={String(form.priority)} onChange={(event) => { set('priority', Number(event.target.value) as PriorityView) }}>
            <option value="0">{priorityLabel(0)}</option>
            <option value="1">{priorityLabel(1)}</option>
            <option value="2">{priorityLabel(2)}</option>
          </select>
        </div>
      </div>

      <div data-pair="">
        <div data-field="">
          <label htmlFor="eb-d-scheduled">排期日</label>
          <input id="eb-d-scheduled" type="date" value={form.scheduledOn} onChange={(event) => { set('scheduledOn', event.target.value) }} />
        </div>
        <div data-field="">
          <label htmlFor="eb-d-scheduled-time">排期时刻</label>
          <input
            id="eb-d-scheduled-time"
            type="time"
            value={form.scheduledTime}
            disabled={form.scheduledOn === ''}
            onChange={(event) => { set('scheduledTime', event.target.value) }}
          />
        </div>
      </div>

      <div data-pair="">
        <div data-field="">
          <label htmlFor="eb-d-due">截止日</label>
          <input id="eb-d-due" type="date" value={form.dueOn} onChange={(event) => { set('dueOn', event.target.value) }} />
        </div>
        <div data-field="">
          <label htmlFor="eb-d-due-time">截止时刻</label>
          <input
            id="eb-d-due-time"
            type="time"
            value={form.dueTime}
            disabled={form.dueOn === ''}
            onChange={(event) => { set('dueTime', event.target.value) }}
          />
        </div>
      </div>

      <div data-pair="">
        <div data-field="">
          <label htmlFor="eb-d-assignee">负责人</label>
          <select id="eb-d-assignee" value={form.assignee} onChange={(event) => { set('assignee', event.target.value) }}>
            <option value="">未指派</option>
            <option value={me}>{memberName(me, me)}</option>
            {assignable.filter(member => member.account !== me).map(member => (
              <option key={member.account} value={member.account}>{member.account}</option>
            ))}
          </select>
        </div>
        <div data-field="">
          <label htmlFor="eb-d-repeat">重复</label>
          <select id="eb-d-repeat" value={form.repeat} onChange={(event) => { set('repeat', event.target.value as RepeatView) }}>
            <option value="none">{repeatLabel('none')}</option>
            <option value="daily">{repeatLabel('daily')}</option>
            <option value="weekly">{repeatLabel('weekly')}</option>
            <option value="monthly">{repeatLabel('monthly')}</option>
          </select>
        </div>
      </div>

      {form.repeat === 'none' ? null : (
        <>
          <div data-field="">
            <label htmlFor="eb-d-until">重复到哪天为止(可不填)</label>
            <input id="eb-d-until" type="date" value={form.repeatUntil} onChange={(event) => { set('repeatUntil', event.target.value) }} />
          </div>
          <p data-repeat-note="">
            {`重复任务只保留一条:勾「已完成」会自动滚到下个周期。${
              task.repeatDoneCount > 0
                ? `已完成 ${task.repeatDoneCount} 次${task.repeatLastDone === null ? '' : `,最近 ${task.repeatLastDone}`}。`
                : ''
            }改期即改重复锚点。`}
          </p>
        </>
      )}

      <div data-field="">
        <label htmlFor="eb-d-notes">说明</label>
        <textarea id="eb-d-notes" value={form.notes} placeholder="补充上下文、验收标准、链接…" onChange={(event) => { set('notes', event.target.value) }} />
      </div>

      <div data-field="">
        <label>活动记录</label>
        {activity.length === 0
          ? <div data-dirty="">{boardId === null ? '个人任务不记活动。' : '还没有记录。'}</div>
          : activity.slice(0, 8).map(item => (
            <div key={item.id} data-activity-item="">
              <span data-when="">{item.at.slice(5, 16).replace('T', ' ')}</span>
              <span>{`${item.actor} ${verbLabel(item.verb)}`}</span>
            </div>
          ))}
      </div>

      <div data-foot="">
        <span data-dirty="">{dirty ? '有未保存的修改' : '没有未保存的修改'}</span>
        <span data-grow="" />
        <button
          className="eb-btn"
          data-kind="danger"
          type="button"
          data-armed={armed ? 'true' : undefined}
          disabled={busy}
          onClick={() => { void remove() }}
        >
          {armed ? '再点一次确认删除' : '删除'}
        </button>
        <button
          className="eb-btn"
          data-kind="primary"
          type="button"
          disabled={!dirty || busy}
          onClick={() => { void save() }}
        >
          保存
        </button>
      </div>
    </aside>
  )
}

/** 活动动词 → 中文。 */
function verbLabel(verb: string): string {
  if (verb === 'task.create') return '创建了任务'
  if (verb === 'task.update') return '改了任务'
  if (verb === 'task.delete') return '删除了任务'
  if (verb === 'event.create') return '创建了日程'
  if (verb === 'event.update') return '改了日程'
  if (verb === 'event.delete') return '删除了日程'
  if (verb === 'member.invite') return '邀请了成员'
  if (verb === 'member.accept') return '接受了邀请'
  if (verb === 'member.join') return '通过链接加入'
  if (verb === 'member.role') return '改了成员角色'
  if (verb === 'member.remove') return '移除了成员'
  if (verb === 'board.create') return '创建了看板'
  if (verb === 'board.rename') return '改了看板名'
  return '更新了看板'
}

/** 成员与邀请抽屉。 */
export function MembersDrawer(props: {
  readonly board: BoardView
  readonly me: string
  readonly members: readonly MemberView[]
  readonly onClose: () => void
  readonly onChanged: () => void
  readonly onError: (message: string) => void
}): ReactElement {
  const { board, me, members, onClose, onChanged, onError } = props
  const myRole = members.find(member => member.account === me)?.role ?? 'viewer'
  const isOwner = myRole === 'owner'
  const [account, setAccount] = useState('')
  const [role, setRole] = useState<BoardRoleView>('editor')
  const [hint, setHint] = useState('对方会在自己的任务页看到待接受邀请。')
  const [link, setLink] = useState('')
  const [armed, setArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const invite = async (): Promise<void> => {
    const target = account.trim()
    if (target === '') { setHint('先填对方账号。'); return }
    setBusy(true)
    try {
      await inviteByAccount({ board: board.id, account: target, role })
      setHint(`已邀请 ${target}。`)
      setAccount('')
      onChanged()
    } catch (error) {
      setHint(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  const makeLink = async (): Promise<void> => {
    setBusy(true)
    try {
      const created = await createInviteLink({ board: board.id, role })
      const origin = typeof window === 'undefined' ? '' : window.location.origin
      setLink(`${origin}/access/board/join/${created.token}`)
    } catch (error) {
      setHint(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  const copy = async (): Promise<void> => {
    if (link === '') return
    try {
      await navigator.clipboard.writeText(link)
      setHint('链接已复制,发给对方即可。')
    } catch {
      setHint('复制失败,请手动选中链接复制。')
    }
  }

  const changeRole = async (target: string, next: BoardRoleView): Promise<void> => {
    try {
      await updateMember({ board: board.id, account: target, role: next })
      onChanged()
    } catch (error) {
      onError(errorTextOf(error))
    }
  }

  const kick = async (target: string): Promise<void> => {
    if (armed !== target) { setArmed(target); return }
    setBusy(true)
    try {
      await removeMember({ board: board.id, account: target })
      setArmed(null)
      onChanged()
    } catch (error) {
      onError(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside data-eterna-board="drawer" aria-label="成员与邀请">
      <header data-drawer-head="">
        <div data-titles="">
          <h2>成员与邀请</h2>
          <div data-sub="">{`${board.name} · ${members.filter(member => member.state === 'active').length} 人 · 所有者 ${board.ownerAccount}`}</div>
        </div>
        <button className="eb-icon-btn" type="button" aria-label="关闭成员" onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </header>

      {isOwner ? (
        <>
          <div data-field="">
            <label htmlFor="eb-invite-account">按账号邀请</label>
            <div style={{ display: 'flex', gap: 'var(--et-space-2)' }}>
              <input id="eb-invite-account" type="text" placeholder="对方登录账号" value={account} onChange={(event) => { setAccount(event.target.value) }} />
              <select aria-label="角色" value={role} onChange={(event) => { setRole(event.target.value as BoardRoleView) }} style={{ width: '120px' }}>
                <option value="editor">可编辑</option>
                <option value="viewer">只读</option>
              </select>
            </div>
          </div>
          <p data-dirty="">{hint}</p>
          <button className="eb-btn" type="button" disabled={busy} onClick={() => { void invite() }}>发出邀请</button>

          <div data-invite-box="">
            <span>或者生成邀请链接(7 天有效,单次使用)</span>
            {link === '' ? null : <code>{link}</code>}
            <div style={{ display: 'flex', gap: 'var(--et-space-2)' }}>
              <button className="eb-btn" data-size="sm" type="button" disabled={busy} onClick={() => { void makeLink() }}>
                {link === '' ? '生成链接' : '重新生成'}
              </button>
              {link === '' ? null : (
                <button className="eb-btn" data-size="sm" type="button" onClick={() => { void copy() }}>复制链接</button>
              )}
            </div>
          </div>
        </>
      ) : <p data-dirty="">只有看板所有者能邀请或移除成员;你可以改自己的任务。</p>}

      <div data-field="">
        <label>成员</label>
        {members.filter(member => member.state !== 'revoked').map((member) => (
          <div key={member.account} data-member-row="">
            <span className="eb-avatar">{memberName(member.account, me).slice(0, 1)}</span>
            <span data-who="">
              <span data-name="">{`${memberName(member.account, me)}${member.account === me ? '(我)' : ''}`}</span>
              <span data-tenants="">
                <span className="eb-chip" data-tone="mono">{member.account}</span>
                {member.state === 'invited' ? <span className="eb-chip">待接受</span> : null}
              </span>
            </span>
            {isOwner && member.account !== me ? (
              <select
                aria-label={`${member.account} 的角色`}
                value={member.role}
                onChange={(event) => { void changeRole(member.account, event.target.value as BoardRoleView) }}
                style={{ width: '104px', minHeight: '32px' }}
              >
                <option value="owner">所有者</option>
                <option value="editor">可编辑</option>
                <option value="viewer">只读</option>
              </select>
            ) : (
              <span className="eb-chip">{member.role === 'owner' ? '所有者' : member.role === 'editor' ? '可编辑' : '只读'}</span>
            )}
            {isOwner && member.account !== me ? (
              <button
                className="eb-btn"
                data-kind="danger"
                data-size="sm"
                type="button"
                data-armed={armed === member.account ? 'true' : undefined}
                disabled={busy}
                onClick={() => { void kick(member.account) }}
              >
                {armed === member.account ? '再点确认' : '移除'}
              </button>
            ) : null}
          </div>
        ))}
      </div>

      <div data-foot="">
        <span data-dirty="">移除成员需点两次确认</span>
      </div>
    </aside>
  )
}
