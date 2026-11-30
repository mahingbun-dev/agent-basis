/**
 * 新建抽屉:任务 / 日程两个页签(「详细填写」入口)。
 *
 * ## 为什么要有它
 * 一句话添加只覆盖"随口说"的场景;用户明确要"新建一条带完整字段的任务"
 * (排期 + 时刻 + 重复 + 负责人 + 说明)时,靠自然语言猜是错的。这里给结构化
 * 表单,与详情抽屉同一种页内层叠(z-index 100)、同一套令牌与交互纪律。
 *
 * ## 交互纪律(v4)
 * - 合并保存:一次「创建」提交全部字段,不做多步向导;
 * - 校验在提交前做(标题非空、日程结束日不早于开始日),错误就地用页内提示;
 * - 破坏性操作不存在(创建是加法),所以没有两击确认;
 * - 重复任务自动补排期日(没填就落今天),与一句话解析同口径。
 */
import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  saveEvent,
  saveTask,
  type PriorityView,
  type RepeatView,
  type TaskView,
} from './api.ts'
import { priorityLabel, repeatLabel, today } from './date.ts'
import { errorTextOf } from './drawers.tsx'
import { memberName } from './ui-types.ts'

/** 页签。 */
type ComposerTab = 'task' | 'event'

/** 任务表单值。 */
interface TaskForm {
  title: string
  notes: string
  priority: PriorityView
  scheduledOn: string
  scheduledTime: string
  dueOn: string
  dueTime: string
  repeat: RepeatView
  repeatUntil: string
  assignee: string
}

/** 日程表单值。 */
interface EventForm {
  title: string
  notes: string
  startOn: string
  endOn: string
}

/** 新建抽屉 props。 */
export interface ComposerProps {
  readonly boardId: string | null
  readonly me: string
  readonly members: readonly { readonly account: string; readonly state: string }[]
  readonly onClose: () => void
  /** 创建成功:回传建成的对象与类型(页面据此刷新 + 给提示)。 */
  readonly onCreated: (result: { readonly kind: 'task'; readonly task: TaskView } | { readonly kind: 'event' }) => void
  readonly onError: (message: string) => void
}

/**
 * 新建抽屉。
 *
 * @param props - 见 {@link ComposerProps}。
 */
export function TaskComposer(props: ComposerProps): ReactElement {
  const { boardId, me, members, onClose, onCreated, onError } = props
  const todayValue = today()
  const [tab, setTab] = useState<ComposerTab>('task')
  const [busy, setBusy] = useState(false)
  const [task, setTask] = useState<TaskForm>({
    title: '',
    notes: '',
    priority: 0,
    scheduledOn: '',
    scheduledTime: '',
    dueOn: '',
    dueTime: '',
    repeat: 'none',
    repeatUntil: '',
    assignee: me,
  })
  const [event, setEvent] = useState<EventForm>({ title: '', notes: '', startOn: todayValue, endOn: '' })

  const assignable = useMemo(
    () => members.filter(member => member.state === 'active'),
    [members],
  )
  const repeatNeedsDate = task.repeat !== 'none' && task.scheduledOn === '' && task.dueOn === ''

  const setTaskField = <K extends keyof TaskForm>(key: K, value: TaskForm[K]): void => {
    setTask(current => ({ ...current, [key]: value }))
  }

  const submitTask = async (): Promise<void> => {
    if (task.title.trim() === '') { onError('标题不能为空'); return }
    if (task.scheduledTime !== '' && task.scheduledOn === '') { onError('填了排期时刻就要选排期日'); return }
    if (task.dueTime !== '' && task.dueOn === '') { onError('填了截止时刻就要选截止日'); return }
    setBusy(true)
    try {
      const created = await saveTask({
        board: boardId,
        fields: {
          title: task.title.trim(),
          notes: task.notes,
          priority: task.priority,
          // 重复任务没给起点:落今天(与一句话解析同口径)。
          scheduledOn: task.scheduledOn === '' ? null : task.scheduledOn,
          scheduledTime: task.scheduledTime === '' ? null : task.scheduledTime,
          dueOn: task.dueOn === '' ? null : task.dueOn,
          dueTime: task.dueTime === '' ? null : task.dueTime,
          repeat: task.repeat,
          repeatUntil: task.repeatUntil === '' ? null : task.repeatUntil,
          assignee: task.assignee === '' ? null : task.assignee,
        },
      })
      onCreated({ kind: 'task', task: created })
    } catch (error) {
      onError(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  const submitEvent = async (): Promise<void> => {
    if (event.title.trim() === '') { onError('标题不能为空'); return }
    if (event.startOn === '') { onError('日程必须有开始日'); return }
    if (event.endOn !== '' && event.endOn < event.startOn) { onError('结束日不能早于开始日'); return }
    setBusy(true)
    try {
      await saveEvent({
        board: boardId,
        fields: {
          title: event.title.trim(),
          notes: event.notes,
          startOn: event.startOn,
          endOn: event.endOn === '' ? event.startOn : event.endOn,
        },
      })
      onCreated({ kind: 'event' })
    } catch (error) {
      onError(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }

  const onSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (tab === 'task') void submitTask()
    else void submitEvent()
  }

  return (
    <aside data-eterna-board="drawer" aria-label="新建">
      <header data-drawer-head="">
        <div data-titles="">
          <h2>新建</h2>
          <div data-sub="">{boardId === null ? '我的任务(仅自己)' : '共享看板'}</div>
        </div>
        <button className="eb-icon-btn" type="button" aria-label="关闭新建" onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </header>

      <div data-tabs="" role="tablist" aria-label="新建类型">
        {(['task', 'event'] as const).map(kind => (
          <button
            key={kind}
            role="tab"
            type="button"
            aria-selected={tab === kind}
            onClick={() => { setTab(kind) }}
          >
            {kind === 'task' ? '任务' : '日程'}
          </button>
        ))}
      </div>

      <form data-composer="" onSubmit={onSubmit}>
        {tab === 'task' ? (
          <>
            <div data-field="">
              <label htmlFor="eb-c-title">标题</label>
              <input
                id="eb-c-title"
                type="text"
                value={task.title}
                placeholder="要做什么,例如「复盘周进度」"
                onChange={(e) => { setTaskField('title', e.target.value) }}
              />
            </div>

            <div data-pair="">
              <div data-field="">
                <label htmlFor="eb-c-priority">优先级</label>
                <select id="eb-c-priority" value={String(task.priority)} onChange={(e) => { setTaskField('priority', Number(e.target.value) as PriorityView) }}>
                  <option value="0">{priorityLabel(0)}</option>
                  <option value="1">{priorityLabel(1)}</option>
                  <option value="2">{priorityLabel(2)}</option>
                </select>
              </div>
              <div data-field="">
                <label htmlFor="eb-c-assignee">负责人</label>
                <select id="eb-c-assignee" value={task.assignee} onChange={(e) => { setTaskField('assignee', e.target.value) }}>
                  <option value="">未指派</option>
                  <option value={me}>{memberName(me, me)}</option>
                  {assignable.filter(member => member.account !== me).map(member => (
                    <option key={member.account} value={member.account}>{member.account}</option>
                  ))}
                </select>
              </div>
            </div>

            <div data-field="">
              <label htmlFor="eb-c-scheduled">排期日与时刻(打算哪天做)</label>
              <div data-when="">
                <input id="eb-c-scheduled" type="date" value={task.scheduledOn} onChange={(e) => { setTaskField('scheduledOn', e.target.value) }} />
                <input
                  aria-label="排期时刻"
                  type="time"
                  value={task.scheduledTime}
                  disabled={task.scheduledOn === ''}
                  onChange={(e) => { setTaskField('scheduledTime', e.target.value) }}
                />
              </div>
            </div>

            <div data-field="">
              <label htmlFor="eb-c-due">截止日与时刻(最晚哪天完)</label>
              <div data-when="">
                <input id="eb-c-due" type="date" value={task.dueOn} onChange={(e) => { setTaskField('dueOn', e.target.value) }} />
                <input
                  aria-label="截止时刻"
                  type="time"
                  value={task.dueTime}
                  disabled={task.dueOn === ''}
                  onChange={(e) => { setTaskField('dueTime', e.target.value) }}
                />
              </div>
            </div>

            <div data-pair="">
              <div data-field="">
                <label htmlFor="eb-c-repeat">重复</label>
                <select id="eb-c-repeat" value={task.repeat} onChange={(e) => { setTaskField('repeat', e.target.value as RepeatView) }}>
                  {(['none', 'daily', 'weekly', 'monthly'] as const).map(kind => (
                    <option key={kind} value={kind}>{repeatLabel(kind)}</option>
                  ))}
                </select>
              </div>
              {task.repeat === 'none' ? <span /> : (
                <div data-field="">
                  <label htmlFor="eb-c-until">重复到哪天为止(可不填)</label>
                  <input id="eb-c-until" type="date" value={task.repeatUntil} onChange={(e) => { setTaskField('repeatUntil', e.target.value) }} />
                </div>
              )}
            </div>
            {repeatNeedsDate ? (
              <p data-hint="">
                {`重复任务需要一条"下一次":不填排期会从今天(${todayValue})开始。一次只建一条,完成后自动滚到下个周期。`}
              </p>
            ) : task.repeat === 'none' ? null : (
              <p data-hint="">一次只建一条;勾完成时自动滚到下一次,不会堆积任务。</p>
            )}

            <div data-field="">
              <label htmlFor="eb-c-notes">说明</label>
              <textarea id="eb-c-notes" value={task.notes} placeholder="补充上下文、验收标准、链接…" onChange={(e) => { setTaskField('notes', e.target.value) }} />
            </div>
          </>
        ) : (
          <>
            <div data-field="">
              <label htmlFor="eb-c-e-title">标题</label>
              <input
                id="eb-c-e-title"
                type="text"
                value={event.title}
                placeholder="日程名称,例如「发布评审」"
                onChange={(e) => { setEvent(current => ({ ...current, title: e.target.value })) }}
              />
            </div>
            <div data-pair="">
              <div data-field="">
                <label htmlFor="eb-c-e-start">开始日</label>
                <input id="eb-c-e-start" type="date" value={event.startOn} onChange={(e) => { setEvent(current => ({ ...current, startOn: e.target.value })) }} />
              </div>
              <div data-field="">
                <label htmlFor="eb-c-e-end">结束日(可不填)</label>
                <input id="eb-c-e-end" type="date" value={event.endOn} onChange={(e) => { setEvent(current => ({ ...current, endOn: e.target.value })) }} />
              </div>
            </div>
            <p data-hint="">日程是日期级占位块(会议、封板窗口、出差),不能勾完成;要追踪进度请建任务。</p>
            <div data-field="">
              <label htmlFor="eb-c-e-notes">说明</label>
              <textarea id="eb-c-e-notes" value={event.notes} placeholder="地点、参与人、链接…" onChange={(e) => { setEvent(current => ({ ...current, notes: e.target.value })) }} />
            </div>
          </>
        )}

        <div data-foot="">
          <span data-dirty="">{tab === 'task' ? '一次创建一条任务' : '一次创建一条日程'}</span>
          <span data-grow="" />
          <button className="eb-btn" type="button" onClick={onClose}>取消</button>
          <button className="eb-btn" data-kind="primary" type="submit" disabled={busy}>
            {tab === 'task' ? '创建任务' : '创建日程'}
          </button>
        </div>
      </form>
    </aside>
  )
}
