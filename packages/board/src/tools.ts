/**
 * 工具面:8 个 `board_*` 工具(对话里"记一下/排一下/共享一下"的落点)。
 *
 * ## 为什么统一 board_ 前缀
 * 上游内核同名工具重复注册会 **fail-loud**(直接抛),且预设里已有 `todo_write` /
 * `schedule_*` / `team_task_*` 等多套"任务"语义。本包全部自带前缀,与上游零重叠;
 * 模型侧靠纪律段区分"我的步骤清单用 todo,用户的任务用 board"。
 *
 * ## 返回口径
 * 成功 `{ ok: true, ... }`,失败 `{ ok: false, code, message }`——**不抛异常**
 * (授权拒绝是高频预期路径,抛异常会变成工具错误卡片 + 重试循环)。
 * 严格 lossless JSON:条件字段用展开挂,**不写显式 undefined**
 * (宿主会对返回值做无损校验,显式 undefined 会让整个调用报错)。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { failureOf, type BoardService } from './service.ts'
import type { HostPorts } from './host.ts'
import { BoardFailure, type Actor, type BoardSnapshot, type Task } from './types.ts'

/** 工具名常量(纪律段与测试共用一处)。 */
export const TOOL_NAMES = {
  capture: 'board_capture',
  list: 'board_list',
  update: 'board_update',
  move: 'board_move',
  schedule: 'board_schedule',
  event: 'board_event_create',
  boards: 'board_boards',
  share: 'board_share',
} as const

// ── zod → defineTool 投影(照 packages/presence/src/tools.ts 的成熟配方)─────

interface JsonSchemaNode {
  type?: string
  description?: string
  default?: unknown
  enum?: readonly (string | number | boolean | null)[]
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: readonly string[]
  additionalProperties?: boolean | JsonSchemaNode
  anyOf?: readonly JsonSchemaNode[]
}

function valueSpec(node: JsonSchemaNode): Record<string, unknown> {
  if (node.anyOf !== undefined) {
    const branches = node.anyOf.filter(branch => branch.type !== 'null')
    if (branches.length === 1) {
      const merged: JsonSchemaNode = { ...branches[0] }
      if (node.description !== undefined) merged.description = node.description
      if (node.default !== undefined) merged.default = node.default
      return valueSpec(merged)
    }
    return {
      oneOf: node.anyOf.map(branch => valueSpec(branch)),
      ...node.description === undefined ? {} : { description: node.description },
    }
  }
  const shared = {
    ...node.description === undefined ? {} : { description: node.description },
    ...node.default === undefined ? {} : { default: node.default },
  }
  switch (node.type) {
    case 'string': return { type: 'string', ...node.enum === undefined ? {} : { enum: node.enum }, ...shared }
    case 'number': return { type: 'number', ...shared }
    case 'integer': return { type: 'integer', ...shared }
    case 'boolean': return { type: 'boolean', ...shared }
    case 'array': return { type: 'array', ...(node.items === undefined ? {} : { items: valueSpec(node.items) }), ...shared }
    case 'object': {
      const required = new Set(node.required ?? [])
      return {
        type: 'object',
        additionalProperties: typeof node.additionalProperties === 'boolean' ? node.additionalProperties : true,
        properties: Object.fromEntries(Object.entries(node.properties ?? {}).map(([name, child]) =>
          [name, { ...valueSpec(child), ...required.has(name) ? { required: true } : {} }])),
        ...shared,
      }
    }
    default: return { type: 'json', ...shared }
  }
}

function parameterSpec(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as JsonSchemaNode
  if (json.properties === undefined) return { value: { ...valueSpec(json), required: true } }
  return Object.fromEntries(Object.entries(json.properties).map(([name, child]) =>
    [name, {
      ...valueSpec(child),
      ...json.required?.includes(name) === true && child.default === undefined ? { required: true } : {},
    }]))
}

interface ToolSpec<S extends z.ZodType> {
  readonly name: string
  readonly description: string
  readonly schema: S
  readonly execute: (args: z.infer<S>, exec: { readonly agent?: unknown }) => unknown
}

function toDshTool<S extends z.ZodType>(spec: ToolSpec<S>): ToolDefinition {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: parameterSpec(spec.schema) as never,
    output: {
      schema: { type: 'json' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args: unknown, exec: { readonly agent?: unknown }) =>
      await spec.execute(spec.schema.parse(args), { agent: exec.agent }) as never,
  })
}

/** 工具注册入口(宿主 tools.register 的收窄面)。 */
export interface ToolRegistrar {
  register(definition: ToolDefinition): () => void
}

/** 任务摘要(工具返回值里只给模型需要的字段,不塞整行)。 */
function taskDigest(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    scheduledOn: task.scheduledOn,
    scheduledTime: task.scheduledTime,
    dueOn: task.dueOn,
    dueTime: task.dueTime,
    repeat: task.repeat,
    repeatUntil: task.repeatUntil,
    repeatDoneCount: task.repeatDoneCount,
    assignee: task.assignee,
    boardId: task.boardId,
    rev: task.rev,
  }
}

/** 快照摘要。 */
function snapshotDigest(snapshot: BoardSnapshot): Record<string, unknown> {
  return {
    board: snapshot.activeBoard === null ? null : { id: snapshot.activeBoard.id, name: snapshot.activeBoard.name },
    boards: snapshot.boards.map(board => ({ id: board.id, name: board.name, role: 'member' })),
    pendingInvites: snapshot.pendingInvites.map(member => ({ boardId: member.boardId, role: member.role })),
    counts: {
      todo: snapshot.tasks.filter(task => task.status === 'todo').length,
      doing: snapshot.tasks.filter(task => task.status === 'doing').length,
      done: snapshot.tasks.filter(task => task.status === 'done').length,
    },
    overdue: snapshot.overdue,
    tasks: snapshot.tasks
      .filter(task => task.status !== 'done')
      .slice(0, 50)
      .map(taskDigest),
    events: snapshot.events.slice(0, 30).map(event => ({
      id: event.id,
      title: event.title,
      startOn: event.startOn,
      endOn: event.endOn,
    })),
  }
}

/**
 * 规则排期:把任务塞进窗口内的空闲日。
 *
 * 不用模型:按截止日升序,跳过周末与已有日程的日子;槽位用完就停(剩下的留在
 * 调用方手里,如实报告 assigned/left)。这就是产品里的「自动排期」,不叫 AI。
 */
function planSchedule(input: {
  readonly tasks: readonly Task[]
  readonly eventDays: ReadonlySet<string>
  readonly from: string
  readonly to: string
  readonly strategy: 'fill' | 'spread'
}): { readonly plan: { readonly id: string; readonly on: string }[]; readonly left: string[] } {
  const plan: { id: string; on: string }[] = []
  const ordered = [...input.tasks].sort((left, right) => {
    const a = left.dueOn ?? '9999-12-31'
    const b = right.dueOn ?? '9999-12-31'
    return a < b ? -1 : a > b ? 1 : 0
  })
  const slots: string[] = []
  const start = new Date(`${input.from}T00:00:00Z`)
  const end = new Date(`${input.to}T00:00:00Z`)
  const step = input.strategy === 'spread' ? 2 : 1
  for (let cursor = start; cursor <= end; cursor = new Date(cursor.getTime() + step * 86_400_000)) {
    const day = cursor.toISOString().slice(0, 10)
    const weekday = cursor.getUTCDay()
    if (weekday === 0 || weekday === 6) continue
    if (input.eventDays.has(day)) continue
    slots.push(day)
  }
  const left: string[] = []
  ordered.forEach((task, index) => {
    const slot = slots[index]
    if (slot === undefined) {
      left.push(task.id)
      return
    }
    plan.push({ id: task.id, on: slot })
  })
  return { plan, left }
}

/**
 * 注册全部工具。
 *
 * @param register - 宿主 tools.register(由 plugin 传入,便于测试替换)。
 * @param service - 看板服务。
 * @param host - 宿主端口(身份/账号/通知)。
 * @returns 总 disposer。
 */
export function registerBoardTools(register: ToolRegistrar['register'], service: BoardService, host: HostPorts): () => void {
  const disposers: (() => void)[] = []

  /** 从 exec 解析操作者;失败返回 undefined。 */
  const actorOf = (exec: { readonly agent?: unknown }): Actor | undefined =>
    host.actorOfSession(host.sessionIdOf(exec.agent))

  /** 统一失败包装。 */
  const run = (exec: { readonly agent?: unknown }, body: (actor: Actor) => unknown): unknown => {
    const actor = actorOf(exec)
    if (actor === undefined) {
      return { ok: false, code: 'denied', message: '无法确定当前账号;请在登录后的会话里使用任务看板' }
    }
    try {
      return { ok: true, ...(body(actor) as Record<string, unknown>) }
    } catch (error) {
      if (!(error instanceof BoardFailure)) {
        // 非预期异常也只回报结构,不把堆栈吐给模型。
        return failureOf(error)
      }
      return failureOf(error)
    }
  }

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.capture,
    description: '把一句话（用户原话）落成任务或日程。自动识别日期、时刻、优先级、重复（「每周五晚上复盘」→ 每周五 20:00 起）。日程需带「日程:」前缀。返回解析结果，便于向用户复述。',
    schema: z.object({
      text: z.string().min(1).describe('用户原话，例如「明天下午三点 交周报 重要」「每周五晚上 复盘周进度」'),
      board: z.string().optional().describe('看板 id；不填 = 我的个人任务'),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const result = service.quickAdd(actor, {
        text: args.text,
        ...args.board === undefined ? {} : { boardId: args.board },
      })
      return {
        parsed: result.parsed,
        ...result.task === undefined ? {} : { task: taskDigest(result.task) },
        ...result.event === undefined ? {} : { event: result.event },
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.list,
    description: '读任务与日程（按窗口）。回答"我今天有什么""这周排了什么"之前先调它，不要凭记忆。',
    schema: z.object({
      board: z.string().optional().describe('看板 id；不填 = 个人任务'),
      from: z.string().optional().describe('窗口起点 YYYY-MM-DD'),
      to: z.string().optional().describe('窗口终点 YYYY-MM-DD'),
      status: z.enum(['todo', 'doing', 'done']).optional(),
      assignee: z.string().optional().describe('按负责人账号过滤'),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const snapshot = service.snapshot(actor, {
        ...args.board === undefined ? {} : { boardId: args.board },
        ...args.from === undefined ? {} : { from: args.from },
        ...args.to === undefined ? {} : { to: args.to },
      })
      const filtered = args.status === undefined && args.assignee === undefined
        ? snapshot
        : {
          ...snapshot,
          tasks: snapshot.tasks.filter(task =>
            (args.status === undefined || task.status === args.status)
            && (args.assignee === undefined || task.assignee === args.assignee)),
        }
      return snapshotDigest(filtered)
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.update,
    description: '改一条任务（只改传入字段）。改多条前先 board_list 确认 id。重复任务改日期即改锚点；把重复设为 none 即停止重复。',
    schema: z.object({
      id: z.string().min(1),
      board: z.string().optional(),
      title: z.string().optional(),
      notes: z.string().optional(),
      status: z.enum(['todo', 'doing', 'done']).optional().describe('设为 done：重复任务会滚动到下一次（不新增任务行）'),
      priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
      scheduledOn: z.string().nullable().optional().describe('排期日 YYYY-MM-DD；null = 取消排期'),
      scheduledTime: z.string().nullable().optional().describe('排期时刻 HH:MM；null = 只有日期'),
      dueOn: z.string().nullable().optional(),
      dueTime: z.string().nullable().optional().describe('截止时刻 HH:MM'),
      repeat: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
      repeatUntil: z.string().nullable().optional(),
      assignee: z.string().nullable().optional().describe('必须是看板成员账号'),
      expectedRev: z.number().int().optional().describe('客户端持有的版本；不一致会返回 conflict'),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const task = service.saveTask(actor, {
        id: args.id,
        ...args.board === undefined ? {} : { boardId: args.board },
        ...args.expectedRev === undefined ? {} : { expectedRev: args.expectedRev },
        patch: {
          ...args.title === undefined ? {} : { title: args.title },
          ...args.notes === undefined ? {} : { notes: args.notes },
          ...args.status === undefined ? {} : { status: args.status },
          ...args.priority === undefined ? {} : { priority: args.priority },
          ...args.scheduledOn === undefined ? {} : { scheduledOn: args.scheduledOn },
          ...args.scheduledTime === undefined ? {} : { scheduledTime: args.scheduledTime },
          ...args.dueOn === undefined ? {} : { dueOn: args.dueOn },
          ...args.dueTime === undefined ? {} : { dueTime: args.dueTime },
          ...args.repeat === undefined ? {} : { repeat: args.repeat },
          ...args.repeatUntil === undefined ? {} : { repeatUntil: args.repeatUntil },
          ...args.assignee === undefined ? {} : { assignee: args.assignee },
        },
      })
      return { task: taskDigest(task) }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.move,
    description: '移动任务：改状态（看板列）或改排期日（日历）。',
    schema: z.object({
      id: z.string().min(1),
      board: z.string().optional(),
      status: z.enum(['todo', 'doing', 'done']).optional(),
      scheduledOn: z.string().nullable().optional(),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      if (args.status === undefined && args.scheduledOn === undefined) {
        return { ok: false, code: 'invalid', message: '至少给 status 或 scheduledOn 之一' }
      }
      const task = service.moveTask(actor, {
        id: args.id,
        ...args.board === undefined ? {} : { boardId: args.board },
        ...args.status === undefined ? {} : { status: args.status },
        ...args.scheduledOn === undefined ? {} : { scheduledOn: args.scheduledOn },
      })
      return { task: taskDigest(task) }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.schedule,
    description: '自动排期：把指定任务塞进窗口内的空闲工作日（跳过周末与已有日程）。规则排期，不是模型判断；排不下的会如实返回 left。',
    schema: z.object({
      ids: z.array(z.string()).min(1).describe('要排期的任务 id'),
      from: z.string().describe('窗口起点 YYYY-MM-DD'),
      to: z.string().describe('窗口终点 YYYY-MM-DD'),
      board: z.string().optional(),
      strategy: z.enum(['fill', 'spread']).optional().describe('fill = 每个工作日一天一件；spread = 隔天'),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const snapshot = service.snapshot(actor, {
        ...args.board === undefined ? {} : { boardId: args.board },
        from: args.from,
        to: args.to,
      })
      const wanted = new Set(args.ids)
      const tasks = snapshot.tasks.filter(task => wanted.has(task.id))
      const eventDays = new Set<string>()
      for (const event of snapshot.events) {
        const start = new Date(`${event.startOn}T00:00:00Z`)
        const end = new Date(`${event.endOn}T00:00:00Z`)
        for (let cursor = start; cursor <= end; cursor = new Date(cursor.getTime() + 86_400_000)) {
          eventDays.add(cursor.toISOString().slice(0, 10))
        }
      }
      const { plan, left } = planSchedule({
        tasks,
        eventDays,
        from: args.from,
        to: args.to,
        strategy: args.strategy ?? 'fill',
      })
      const applied: { readonly id: string; readonly on: string }[] = []
      for (const item of plan) {
        try {
          service.moveTask(actor, {
            id: item.id,
            ...args.board === undefined ? {} : { boardId: args.board },
            scheduledOn: item.on,
          })
          applied.push(item)
        } catch {
          left.push(item.id)
        }
      }
      return { assigned: applied, left, note: '自动排期按截止日升序填空闲工作日,未考虑工作量估算。' }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.event,
    description: '建一条日程（日期级，可跨天）。会议、封板窗口、出差用日程；要勾完成的用任务。',
    schema: z.object({
      title: z.string().min(1),
      startOn: z.string().describe('YYYY-MM-DD'),
      endOn: z.string().optional().describe('含结束日；不填 = 当天'),
      board: z.string().optional(),
      notes: z.string().optional(),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const event = service.saveEvent(actor, {
        ...args.board === undefined ? {} : { boardId: args.board },
        patch: {
          title: args.title,
          startOn: args.startOn,
          ...args.endOn === undefined ? {} : { endOn: args.endOn },
          ...args.notes === undefined ? {} : { notes: args.notes },
        },
      })
      return { event }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.boards,
    description: '列出我参与的看板与待接受邀请（含看板 id，供其它工具使用）。',
    schema: z.object({}).strict(),
    execute: (_args, exec) => run(exec, (actor) => {
      const { boards, pendingInvites } = service.boards(actor)
      return {
        boards: boards.map(board => ({ id: board.id, name: board.name, owner: board.ownerAccount })),
        pendingInvites: pendingInvites.map(member => ({ boardId: member.boardId, role: member.role })),
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.share,
    description: '邀请一个账号加入看板（仅所有者）。跨租户协作走这里；对方会在自己的任务页看到邀请。',
    schema: z.object({
      board: z.string().min(1),
      account: z.string().min(1).describe('对方登录账号'),
      role: z.enum(['editor', 'viewer']).optional().describe('默认 editor'),
    }).strict(),
    execute: (args, exec) => run(exec, (actor) => {
      const member = service.inviteByAccount(actor, {
        boardId: args.board,
        account: args.account,
        role: args.role ?? 'editor',
      })
      return { member }
    }),
  })))

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 单个配逆失败不掩盖其它(卸载零残留优先)
      }
    }
  }
}
