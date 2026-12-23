/**
 * @eterna/reader Host 装配:把 {@link ReaderService} 接到真实宿主服务面,并以
 * `ctx.provide('eternaReader', …)` 暴露给 access 守卫路由。
 *
 * 与 packages/adviser/src/host.ts 同款做法(结构面不 import 上游类型、每次现读
 * 服务、startActivation 双写形态),只保留共读用得到的面:
 *   - Agent 查找/冷恢复(getAgent / ensureAgent);
 *   - subagent 激活(startActivation + listDescendants);
 *   - 父会话当前模型(parentModel,创建子会话时继承)。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ReaderService,
  type ReaderActivationSpec,
  type ReaderModelSelection,
  type ReaderPorts,
} from './service.ts'

/** 服务 id:`ctx.eternaReader` 与 access 的 reflect 键(唯一事实源)。 */
export const READER_SERVICE_ID = 'eternaReader'

/** 服务面暴露给 access 的结构子集(access 侧有同名结构声明,two-side 不 import)。 */
export interface ReaderFace extends ReaderService {}

/** 宿主 Agent 的模型面(上游 AgentModel 的结构子集)。 */
interface HostModel {
  current?(): unknown
}

/** 宿主 Agent 的最小子集(结构面,避免 import 上游 agent 包)。 */
interface HostAgent {
  readonly id: string
}

/** `ctx.subagents` 的结构子集。 */
interface SubagentsLike {
  startActivation(spec: unknown): Promise<{ childId?: unknown; messageId?: unknown }>
  listDescendants(rootSessionId: string): Promise<readonly Record<string, unknown>[]>
}

/** `ctx.sessionController` 的结构子集(web-app 装配时才在)。 */
interface SessionControllerLike {
  resolveAgent(sessionId: string): Promise<unknown>
}

/** 宿主侧读服务的统一入口(cordis 过滤上下文对未声明服务直读会抛)。 */
function readService(ctx: Context, name: string): unknown {
  try {
    return (ctx as unknown as { get(id: string): unknown }).get(name)
  } catch {
    return undefined
  }
}

function asAgentRegistry(value: unknown): { get(id: string): unknown } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as Record<string, unknown>).get === 'function'
    ? value as { get(id: string): unknown }
    : undefined
}

function asSubagents(value: unknown): SubagentsLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.startActivation === 'function' && typeof candidate.listDescendants === 'function'
    ? value as SubagentsLike
    : undefined
}

function asSessionController(value: unknown): SessionControllerLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as Record<string, unknown>).resolveAgent === 'function'
    ? value as SessionControllerLike
    : undefined
}

function asHostAgent(value: unknown): HostAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.id === 'string' ? value as HostAgent : undefined
}

/** 规范化模型选择(provider/model 至少非空)。 */
function asSelection(value: unknown): ReaderModelSelection | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  const provider = typeof candidate.provider === 'string' ? candidate.provider : ''
  const model = typeof candidate.model === 'string' ? candidate.model : ''
  if (provider === '' || model === '') return undefined
  const effort = typeof candidate.reasoningEffort === 'string' ? candidate.reasoningEffort : ''
  return { provider, model, ...effort === '' ? {} : { reasoningEffort: effort } }
}

/** 上游 id 是 branded string,运行时就是字符串。 */
function asId(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 上游 `startActivation` 的两种不兼容形态(2026-11-24 adviser 实机定谳):
 * 平铺(rc 线)与 `request` 装箱(alpha 线)双写,两条线都正确且无副作用。
 */
function activationSpec(shared: {
  provider: string
  label: string
  name: string
  childId: string
  parent: HostAgent
  prompt: readonly { readonly type: 'text'; readonly text: string }[]
  agentPreset: string
  agentOptions?: ReaderModelSelection
  signal: AbortSignal
  delivery: 'caller'
}): unknown {
  const request = {
    parent: shared.parent,
    prompt: shared.prompt,
    agentPreset: shared.agentPreset,
    ...shared.agentOptions === undefined ? {} : { agentOptions: shared.agentOptions },
  }
  return {
    provider: shared.provider,
    label: shared.label,
    name: shared.name,
    childId: shared.childId,
    signal: shared.signal,
    delivery: shared.delivery,
    // rc 线:顶层平铺
    parent: shared.parent,
    prompt: shared.prompt,
    agentPreset: shared.agentPreset,
    ...shared.agentOptions === undefined ? {} : { agentOptions: shared.agentOptions },
    // alpha 线:request 装箱
    request,
  }
}

/**
 * 构造连到真实主机的端口(服务每次现读,不做 apply 时快照——与 adviser host.ts 同注)。
 * @param ctx - 插件上下文。
 * @returns 端口实现;依赖缺席时各方法自行降级。
 */
export function createHostPorts(ctx: Context): ReaderPorts {
  const agentsNow = (): { get(id: string): unknown } | undefined => asAgentRegistry(readService(ctx, 'agents'))
  const subagentsNow = (): SubagentsLike | undefined => asSubagents(readService(ctx, 'subagents'))
  const controllerNow = (): SessionControllerLike | undefined => asSessionController(readService(ctx, 'sessionController'))

  const asAgent = (value: unknown): HostAgent | undefined => asHostAgent(value)

  const liveSelection = (sessionId: string): ReaderModelSelection | undefined => {
    const agent = agentsNow()?.get(sessionId)
    if (typeof agent !== 'object' || agent === null) return undefined
    const model = (agent as { model?: HostModel }).model
    if (model === undefined || typeof model.current !== 'function') return undefined
    try {
      return asSelection(model.current.call(model))
    } catch {
      return undefined
    }
  }

  const resolveAgent = async (sessionId: string): Promise<HostAgent | undefined> => {
    const live = asAgent(agentsNow()?.get(sessionId))
    if (live !== undefined) return live
    const controller = controllerNow()
    if (controller === undefined) return undefined
    try {
      // 上游 resolveAgent 返回 {agent}|{error} 包装(见 advisor host.ts 同注)。
      const resolved = await controller.resolveAgent(sessionId) as { agent?: unknown } | undefined
      return asAgent(resolved?.agent)
    } catch {
      return undefined
    }
  }

  return {
    getAgent: sessionId => asAgent(agentsNow()?.get(sessionId)),
    ensureAgent: sessionId => resolveAgent(sessionId),
    async startActivation(spec: ReaderActivationSpec) {
      const subagents = subagentsNow()
      if (subagents === undefined) throw new Error('subagents 服务未就绪')
      const parentId = (spec.request.parent as { id?: string }).id ?? ''
      const parent = await resolveAgent(parentId)
      if (parent === undefined) throw new Error('parent-missing: 主会话不可用')
      const activation = await subagents.startActivation(activationSpec({
        provider: spec.provider,
        label: spec.label,
        name: spec.name,
        childId: spec.childId,
        parent,
        prompt: spec.request.prompt,
        agentPreset: spec.request.agentPreset,
        ...spec.request.agentOptions === undefined ? {} : { agentOptions: spec.request.agentOptions },
        signal: spec.signal,
        delivery: spec.delivery,
      }))
      const childId = asId(activation.childId) === '' ? spec.childId : asId(activation.childId)
      return {
        childId,
        ...asId(activation.messageId) === '' ? {} : { messageId: asId(activation.messageId) },
      }
    },
    async listDescendants(parentSessionId) {
      const subagents = subagentsNow()
      if (subagents === undefined) return []
      try {
        const rows = await subagents.listDescendants(parentSessionId)
        return rows.map((row) => {
          const id = asId(row.id)
          const label = asId(row.label)
          const activity = asId(row.activity)
          return { id, ...label === '' ? {} : { label }, ...activity === '' ? {} : { activity } }
        }).filter(row => row.id !== '')
      } catch {
        return []
      }
    },
    parentModel(parentSessionId) {
      return liveSelection(parentSessionId)
    },
  }
}

/**
 * 装配服务并 provide 成 `ctx.eternaReader`。
 * @param ctx - 插件上下文。
 * @returns disposer(注销 provide)。
 */
export function mountReader(ctx: Context): () => void {
  const service = new ReaderService(createHostPorts(ctx))
  const provide = (ctx as unknown as { provide?: (id: string, value: unknown) => () => void }).provide
  if (typeof provide !== 'function') return () => {}
  return provide.call(ctx, READER_SERVICE_ID, service)
}
