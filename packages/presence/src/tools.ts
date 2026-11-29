/**
 * 工具面:7 个 `presence_*` 工具。
 *
 * ## 为什么统一 `presence_` 前缀
 * 上游在预设里已注册 `send_message` / `list_agents` / `wait_agent`(作用域=一棵
 * subagent 树)。同名的第二个工具会让内核 `register` **fail-loud**(同名重复注册
 * 直接抛,见 PLUGIN-AUTHORING §1.3)。故本包全部自带前缀,与上游零重叠;
 * 模型侧靠 section 的纪律文本区分"树内用上游、跨树用 presence"。
 *
 * ## 为什么工具在根 ctx 注册(而不是挂某个 preset)
 * 预设 scope 是 **isolate** 的——预设内读不到根 ctx 提供的服务(adviser 54 号实机
 * 定谳,见 ticket-tools.ts 头注)。而 presence 要服务**所有**会话(主↔主、主↔子),
 * 故必须全局注册。代价是参谋等只读会话也会看到这些工具,靠两处兜住:
 * ① adviser preset 的 tool-guard 动态 deny 全部非白名单全局工具;
 * ② 本包在 execute 内对"调用方是参谋"一律拒(authorize 的 reserved 分支)。
 *
 * ## 每个工具的失败口径
 * 一律返回**结构化中文结果**(`{ok:false, code, message}`)而不是抛异常:
 * 授权拒绝是被预期的高频路径(模型会试探),抛异常会把一次可解释的拒绝变成
 * 一次工具错误卡片 + 可能的重试循环。真正的内部故障(库不可用)才抛。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { PresenceService } from './service.ts'
import type { DeliveryMode } from './types.ts'

/** 调用方会话 id 的解析回调(由装配方注入:从 exec.agent 推出会话 id)。 */
export type CallerOf = (exec: { readonly agent?: unknown }) => string | undefined

/** 工具名常量(与 section 文本、测试断言共用一处)。 */
export const TOOL_NAMES = {
  list: 'presence_list',
  declare: 'presence_declare',
  check: 'presence_check',
  send: 'presence_send',
  inbox: 'presence_inbox',
  ack: 'presence_ack',
  reply: 'presence_reply',
} as const

/** 投递档的字面量(给 zod 用)。 */
const DELIVERY_MODES = ['queue', 'steer', 'inject'] as const satisfies readonly DeliveryMode[]

// ── zod → defineTool 投影(照 packages/tasks/src/tools/tool.ts 的成熟配方)──────

/** JSON Schema 节点(投影中间形态)。 */
interface JsonSchemaNode {
  type?: string
  description?: string
  default?: unknown
  enum?: readonly (string | number | boolean | null)[]
  const?: string | number | boolean | null
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: readonly string[]
  additionalProperties?: boolean | JsonSchemaNode
  anyOf?: readonly JsonSchemaNode[]
}

/** 值 schema 投影(类型/枚举/描述/默认值照搬;界限由 zod 在 execute 内强制)。 */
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
    case 'array': return { type: 'array', ...node.items === undefined ? {} : { items: valueSpec(node.items) }, ...shared }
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

/** 根对象参数投影(required 逐属性标注;带默认值的键对模型呈现为可选)。 */
function parameterSpec(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as JsonSchemaNode
  if (json.properties === undefined) return { value: { ...valueSpec(json), required: true } }
  return Object.fromEntries(Object.entries(json.properties).map(([name, child]) =>
    [name, {
      ...valueSpec(child),
      ...json.required?.includes(name) === true && child.default === undefined ? { required: true } : {},
    }]))
}

/** 一个 zod 工具 → 宿主 ToolDefinition。 */
function toDshTool<S extends z.ZodType>(definition: {
  readonly name: string
  readonly description: string
  readonly schema: S
  readonly execute: (args: z.infer<S>, exec: { readonly agent?: unknown; readonly signal: AbortSignal }) => Promise<unknown>
}): ToolDefinition {
  return defineTool({
    name: definition.name,
    description: definition.description,
    // 动态投影产物交给 defineTool 的 const 泛型做收口;值校验以 zod 为准。
    parameters: parameterSpec(definition.schema) as never,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args: unknown, exec) => await definition.execute(
      definition.schema.parse(args),
      { agent: exec.agent, signal: exec.signal },
    ) as never,
  })
}

/** 统一的失败结果(section 里承诺了"结构化拒绝",这里兑现)。 */
function failure(code: string, message: string): Record<string, unknown> {
  return { ok: false, code, message }
}

/** 异常文本。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

/** 服务异常 → 结构化失败(把 PresenceFailure 的 code 透出去)。 */
function asFailure(error: unknown): Record<string, unknown> {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as Record<string, unknown>).code)
    : 'internal'
  return failure(code, errorText(error))
}

/**
 * 注册全部 7 个工具。
 *
 * @param register - `ctx.tools.register`(返回 disposer)。
 * @param service - 服务实例。
 * @param callerOf - 从 execute 上下文推调用方会话 id。
 * @returns 汇总 disposer(注销全部)。
 */
export function registerPresenceTools(
  register: (definition: ToolDefinition) => () => void,
  service: PresenceService,
  callerOf: CallerOf,
): () => void {
  const disposers: Array<() => void> = []

  /** 统一的调用方解析(解析不出即结构化失败,不让工具变"无主体操作")。 */
  const withCaller = async (
    exec: { readonly agent?: unknown },
    run: (callerSessionId: string) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const caller = callerOf(exec)
    if (caller === undefined) return failure('no-caller', '无法确定当前会话身份,该工具只能在会话回合内使用')
    try {
      return await run(caller)
    } catch (error) {
      return asFailure(error)
    }
  }

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.list,
    description:
      '列出同一账号下其它会话正在做什么(花名册),以及发给你的未处理消息与重叠告警。'
      + '开工前、或想知道"是不是已经有人在干这件事"时先看这里。不含参谋等私人辅助会话。',
    schema: z.object({}).strict(),
    execute: async (_args, exec) => withCaller(exec, (caller) => {
      const snapshot = service.roster(caller)
      return {
        ok: true,
        me: snapshot.me,
        entries: snapshot.entries.map(entry => ({
          sessionId: entry.sessionId,
          role: entry.role === 'main' ? '主会话' : '子会话',
          activity: entry.activity === 'running' ? '运行中' : entry.activity === 'idle' ? '空闲' : '离线',
          ...entry.title === undefined ? {} : { title: entry.title },
          ...entry.claim === undefined ? {} : { workingOn: entry.claim.topic, paths: entry.claim.paths, declaredAt: entry.claim.updatedAt },
        })),
        unreadInbox: snapshot.inbox.filter(message => message.state === 'pending' || message.state === 'delivered').map(message => ({
          id: message.id, from: message.fromSessionId, text: message.text, state: message.state, at: message.createdAt,
        })),
        overlapsWithMyWork: snapshot.overlaps,
        // 不能用 `note: x ? '…' : undefined`:宿主对工具返回值做**无损 JSON** 校验,
        // 显式 undefined 会让整个调用报 `value is not lossless JSON`(2026-11-29
        // 真容器实证:presence_list 因此永远不可用)。条件字段一律靠展开挂。
        ...snapshot.entries.length === 0
          ? { note: '当前没有其它会话在花名册里(可能只有你一个会话在工作,或其它会话尚未声明)。' }
          : {},
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.declare,
    description:
      '声明你当前正在做的工作(一句话主题 + 涉及的路径前缀)。每会话只保留最近一条声明,换任务时重声明即可。'
      + '声明会与其它会话的声明做查重,发现重叠就在结果里告警,并静默通知对方。',
    schema: z.object({
      topic: z.string().min(1).max(200).describe('一句话说清你在做什么(如「重构会话投递的持久化层」)。'),
      paths: z.array(z.string().min(1)).max(50).optional().describe('涉及的路径前缀(文件或目录,如 packages/presence/src/store)。'),
      check: z.boolean().default(true).describe('是否同时返回与其它会话的重叠告警(默认 true)。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, (caller) => {
      const result = service.declare(caller, {
        topic: args.topic,
        ...args.paths === undefined ? {} : { paths: args.paths },
        check: args.check,
      })
      return {
        ok: true,
        claimId: result.claim.id,
        topic: result.claim.topic,
        paths: result.claim.paths,
        warnings: result.report.warnings,
        comparedAgainst: result.report.comparedAgainst,
        note: result.report.comparedAgainst === 0
          ? '目前没有其它会话声明过工作,所以这份声明暂时不会触发重叠告警。'
          : result.report.warnings.length === 0
            ? `已与 ${result.report.comparedAgainst} 条其它声明比对,未发现重叠。`
            : `发现 ${result.report.warnings.length} 处可能重叠,请先确认是不是同一件事。`,
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.check,
    description: '在动手前查重:给一句话主题与涉及路径,返回与其它会话声明的重叠情况。不写库、不通知任何人。',
    schema: z.object({
      topic: z.string().min(1).max(200).describe('你打算做的事(一句话)。'),
      paths: z.array(z.string().min(1)).max(50).optional().describe('打算涉及的路径前缀。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, (caller) => {
      const report = service.checkOverlap(caller, { topic: args.topic, ...args.paths === undefined ? {} : { paths: args.paths } })
      return {
        ok: true,
        warnings: report.warnings,
        comparedAgainst: report.comparedAgainst,
        verdict: report.warnings.length === 0 ? '未发现重叠,可以继续' : '可能存在重叠,先确认再动手',
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.send,
    description:
      '给另一个会话发消息。默认 queue:对方空闲就起新一轮处理,正在跑就排到轮末(不打断)。'
      + 'steer 在对方下一步插入(急事);inject 只挂上下文不唤醒(不打扰)。'
      + '协作消息不是派活通道——需要别人干活请走工单/委派。',
    schema: z.object({
      to: z.string().min(1).describe('目标会话 id(从 presence_list 得到)。'),
      text: z.string().min(1).max(4000).describe('消息正文。写清结论与需要对方做什么,不要写试探性内容。'),
      mode: z.enum(DELIVERY_MODES).default('queue').describe('queue=排队唤醒(默认)/ steer=下一步插入 / inject=只挂上下文不唤醒。'),
      clientRef: z.string().min(1).max(200).optional().describe('幂等键:同一会话用同一 clientRef 重发不会重复送达。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, async (caller) => {
      const outcome = await service.sendMessage(caller, {
        to: args.to,
        text: args.text,
        mode: args.mode,
        ...args.clientRef === undefined ? {} : { clientRef: args.clientRef },
      })
      return {
        ok: true,
        messageId: outcome.message.id,
        delivered: outcome.delivered,
        state: outcome.message.state,
        channel: outcome.channel,
        ...outcome.note === undefined ? {} : { note: outcome.note },
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.inbox,
    description: '看发给你的消息。默认只列还需要处理的(pending/delivered);处理后用 presence_reply 回复或用 presence_ack 确认。',
    schema: z.object({
      includeSettled: z.boolean().default(false).describe('是否连同已回复/已确认/已过期的历史一起列出。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, (caller) => {
      const messages = service.inbox(caller, { includeSettled: args.includeSettled })
      return {
        ok: true,
        messages: messages.map(message => ({
          id: message.id,
          from: message.fromSessionId,
          text: message.text,
          state: message.state,
          at: message.createdAt,
          ...message.replyTo === undefined ? {} : { replyTo: message.replyTo },
          ...message.note === undefined ? {} : { note: message.note },
        })),
        ...messages.length === 0 ? { note: '没有待处理的消息。' } : {},
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.ack,
    description: '确认收到某条消息(不需要回复时用)。会让发送方看到"已确认"。',
    schema: z.object({
      messageId: z.string().min(1).describe('消息 id(presence_inbox 得到)。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, (caller) => {
      const advanced = service.ack(caller, args.messageId)
      return {
        ok: true,
        acked: advanced,
        note: advanced ? '已确认收到。' : '该消息状态已变化(可能已回复或已过期),无需再确认。',
      }
    }),
  })))

  disposers.push(register(toDshTool({
    name: TOOL_NAMES.reply,
    description: '回复一条发给你的消息(会把原消息标为已回复)。',
    schema: z.object({
      messageId: z.string().min(1).describe('要回复的消息 id(presence_inbox 得到)。'),
      text: z.string().min(1).max(4000).describe('回复正文。'),
    }).strict(),
    execute: async (args, exec) => withCaller(exec, async (caller) => {
      const messages = service.inbox(caller, { includeSettled: false })
      const target = messages.find(message => message.id === args.messageId)
      if (target === undefined) return failure('not-found', '收件箱里找不到这条待处理消息(可能已处理或已过期)。')
      const outcome = await service.reply(caller, { to: target.fromSessionId, text: args.text, replyTo: args.messageId })
      return {
        ok: true,
        messageId: outcome.message.id,
        delivered: outcome.delivered,
        state: outcome.message.state,
        note: outcome.note ?? '已回复并通知对方。',
      }
    }),
  })))

  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
