/**
 * 本地客户端验收 harness:把真实 BoardPage 挂到一个带 mock 服务端的页面上。
 *
 * ## 为什么需要它
 * 单测盖不到"真人点击才炸"的缺陷(panel 的先例:onClick 绑 state 在离线烟测里
 * 一次都没触发)。这里用真 React 树 + 真 DOM 事件 + 内存版服务端,把三视图、
 * 拖拽、抽屉、一句话添加全部点一遍,并按 1440/900/390 × 深浅截图。
 *
 * ## mock 的口径
 * 内存实现**只覆盖本页用到的端点**,状态机简化但语义对齐:非成员 404、只读 403、
 * rev 冲突 409。它不替代容器 E2E(那份脚本另存 scripts/verify-board-e2e.mjs),
 * 只保证"前端这一半在真实交互下是对的"。
 */
import { createRoot } from 'react-dom/client'
import { BoardPage } from './BoardPage.tsx'
import { injectBoardStyles } from './styles.ts'
import { parseQuickAdd } from '../parse.ts'

const TODAY = (() => {
  const now = new Date()
  const pad = (value: number): string => (value < 10 ? '0' : '') + value
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
})()

const shift = (days: number): string => {
  const date = new Date(`${TODAY}T00:00:00`)
  date.setDate(date.getDate() + days)
  const pad = (value: number): string => (value < 10 ? '0' : '') + value
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

interface Task {
  id: string
  boardId: string | null
  title: string
  notes: string
  status: 'todo' | 'doing' | 'done'
  priority: 0 | 1 | 2
  scheduledOn: string | null
  dueOn: string | null
  repeat: 'none' | 'daily' | 'weekly' | 'monthly'
  repeatUntil: string | null
  repeatOf: string | null
  doneAt: string | null
  createdAt: string
  updatedAt: string
  rev: number
  source: 'manual' | 'ai' | 'quick_add'
  captureText: string | null
  sortOrder: number
  assignee: string | null
  createdBy: string | null
}

interface BoardEvent {
  id: string
  boardId: string | null
  title: string
  notes: string
  startOn: string
  endOn: string
  taskId: string | null
  createdAt: string
  updatedAt: string
  rev: number
  createdBy: string | null
}

const stamp = '2026-11-30T02:00:00.000Z'

let tasks: Task[] = [
  { id: 't1', boardId: 'b1', title: '写发布说明', notes: '重点写迁移步骤。', status: 'doing', priority: 1, scheduledOn: TODAY, dueOn: TODAY, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'quick_add', captureText: '今天 写发布说明 重要', sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 't2', boardId: 'b1', title: '复核迁移脚本', notes: '', status: 'todo', priority: 2, scheduledOn: shift(-1), dueOn: shift(-2), repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'bob', createdBy: 'alice' },
  { id: 't3', boardId: 'b1', title: '截图三视口', notes: '', status: 'todo', priority: 0, scheduledOn: shift(1), dueOn: null, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 't4', boardId: 'b1', title: '回归 164 条用例', notes: '', status: 'doing', priority: 1, scheduledOn: shift(1), dueOn: shift(-1), repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'carol', createdBy: 'bob' },
  { id: 't5', boardId: 'b1', title: '部署到预发', notes: '', status: 'todo', priority: 1, scheduledOn: shift(3), dueOn: shift(3), repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 't6', boardId: 'b1', title: '修掉 lint 告警', notes: '', status: 'done', priority: 0, scheduledOn: shift(-1), dueOn: null, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: stamp, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 'p1', boardId: null, title: '整理本周笔记', notes: '', status: 'todo', priority: 0, scheduledOn: TODAY, dueOn: null, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 'p2', boardId: null, title: '预约牙医', notes: '', status: 'todo', priority: 1, scheduledOn: shift(4), dueOn: null, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 'p3', boardId: null, title: '读完那篇论文', notes: '', status: 'done', priority: 0, scheduledOn: shift(-2), dueOn: null, repeat: 'none', repeatUntil: null, repeatOf: null, doneAt: stamp, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
  { id: 't7', boardId: 'b1', title: '每周同步进度', notes: '', status: 'todo', priority: 0, scheduledOn: shift(2), dueOn: null, repeat: 'weekly', repeatUntil: null, repeatOf: null, doneAt: null, createdAt: stamp, updatedAt: stamp, rev: 1, source: 'manual', captureText: null, sortOrder: 0, assignee: 'alice', createdBy: 'alice' },
]

let events: BoardEvent[] = [
  { id: 'e1', boardId: 'b1', title: '发布评审', notes: '', startOn: shift(2), endOn: shift(2), taskId: null, createdAt: stamp, updatedAt: stamp, rev: 1, createdBy: 'alice' },
  { id: 'e2', boardId: 'b1', title: '封板窗口', notes: '', startOn: shift(3), endOn: shift(4), taskId: null, createdAt: stamp, updatedAt: stamp, rev: 1, createdBy: 'alice' },
  { id: 'e3', boardId: 'b1', title: '客户演示', notes: '', startOn: shift(5), endOn: shift(5), taskId: null, createdAt: stamp, updatedAt: stamp, rev: 1, createdBy: 'alice' },
]

const boards = [{ id: 'b1', name: '产品发布', ownerAccount: 'alice', createdAt: stamp, archivedAt: null }]
const members = [
  { boardId: 'b1', account: 'alice', role: 'owner' as const, state: 'active' as const, invitedBy: null, invitedAt: stamp, joinedAt: stamp },
  { boardId: 'b1', account: 'bob', role: 'editor' as const, state: 'active' as const, invitedBy: 'alice', invitedAt: stamp, joinedAt: stamp },
  { boardId: 'b1', account: 'carol', role: 'viewer' as const, state: 'active' as const, invitedBy: 'alice', invitedAt: stamp, joinedAt: stamp },
]

const ME = 'alice'

function snapshotOf(board: string | null): Record<string, unknown> {
  const inBoard = tasks.filter(task => task.boardId === board)
  const boardEvents = events.filter(event => event.boardId === board)
  const overdue = inBoard
    .filter(task => task.dueOn !== null && task.status !== 'done' && task.dueOn < TODAY)
    .map(task => ({ taskId: task.id, days: Math.round((Date.parse(TODAY) - Date.parse(task.dueOn as string)) / 86_400_000) }))
  return {
    me: ME,
    boards,
    activeBoard: board === null ? null : boards.find(item => item.id === board) ?? null,
    members: board === null ? [] : members,
    pendingInvites: [],
    tasks: inBoard,
    events: boardEvents,
    overdue,
  }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

function fail(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'content-type': 'application/json' } })
}

const realFetch = window.fetch.bind(window)

window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (!url.includes('/access/api/board/')) return realFetch(input, init)
  const action = url.split('/access/api/board/')[1] ?? ''
  const body = init?.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown>
  const board = body.board === undefined ? null : body.board as string | null

  if (action === 'snapshot') return json(snapshotOf(board))

  if (action === 'quick-add') {
    const text = String(body.text ?? '')
    // 与生产同一份解析器:harness 里看到的 chips 就是真解析结果。
    const parsed = parseQuickAdd(text, { now: new Date(`${TODAY}T09:00:00`) })
    if (parsed.kind === 'event') {
      const startOn = parsed.scheduledOn ?? TODAY
      const event = { id: `e${Date.now()}`, boardId: board, title: parsed.title, notes: '', startOn, endOn: startOn, taskId: null, createdAt: stamp, updatedAt: stamp, rev: 1, createdBy: ME }
      events = [...events, event]
      return json({ parsed, event })
    }
    const task: Task = {
      id: `t${Date.now()}`, boardId: board, title: parsed.title, notes: '', status: 'todo',
      priority: parsed.priority, scheduledOn: parsed.scheduledOn, dueOn: parsed.dueOn,
      repeat: parsed.repeat, repeatUntil: null, repeatOf: null, doneAt: null,
      createdAt: stamp, updatedAt: stamp, rev: 1, source: 'quick_add', captureText: text,
      sortOrder: 0, assignee: ME, createdBy: ME,
    }
    tasks = [...tasks, task]
    return json({ parsed, task })
  }

  if (action === 'task-move' || action === 'task-save') {
    const id = String(body.id ?? '')
    const index = tasks.findIndex(task => task.id === id)
    const current = tasks[index]
    if (current === undefined) return fail(404, '任务不存在或不属于这个看板')
    const fields = action === 'task-move' ? body : (body.fields ?? {}) as Record<string, unknown>
    const next: Record<string, unknown> = { ...current, rev: current.rev + 1 }
    for (const key of ['status', 'scheduledOn', 'dueOn', 'title', 'notes', 'priority', 'repeat', 'repeatUntil', 'assignee']) {
      if (key in fields) next[key] = fields[key]
    }
    tasks = tasks.map((task, at) => at === index ? next as unknown as Task : task)
    return json(next)
  }

  if (action === 'task-delete') {
    tasks = tasks.filter(task => task.id !== String(body.id ?? ''))
    return json({ deleted: true })
  }

  if (action === 'event-move') {
    const id = String(body.id ?? '')
    const startOn = String(body.startOn ?? TODAY)
    events = events.map(event => event.id === id ? { ...event, startOn, endOn: startOn, rev: event.rev + 1 } : event)
    return json(events.find(event => event.id === id))
  }

  if (action === 'board-create') {
    const created = { id: `b${Date.now()}`, name: String(body.name ?? '新看板'), ownerAccount: ME, createdAt: stamp, archivedAt: null }
    boards.push(created)
    return json(created)
  }

  if (action === 'activity') return json([])
  if (action === 'board-share') return json({ boardId: String(body.board ?? ''), account: String(body.account ?? ''), role: 'editor', state: 'invited', invitedBy: ME, invitedAt: stamp, joinedAt: null })
  if (action === 'board-invite-link') return json({ token: 'harness-token-000000000', expiresAt: stamp })
  if (action === 'board-member-update') return json({})
  if (action === 'board-member-remove') return json({ removed: true })
  if (action === 'board-accept') return json(boards[0])
  if (action === 'board-join') return json(boards[0])
  return fail(404, 'not found')
}

injectBoardStyles({ bridge: false })
const root = document.getElementById('root')
if (root !== null) createRoot(root).render(<BoardPage />)
