/**
 * companion 身份注入（E4 多用户浏览器执行面，2026-11-13 重做注入点；2026-12-16 rc.2 适配）。
 *
 * 为什么不在 tools/pre-execute 瀑布里写 arguments：内核在 createExecution 时对
 * arguments 做 snapshot + deepFreeze（dsh-tools pipeline），且合同明确禁止
 * pre-execute 改写输入（contracts "Input rewriting is excluded"）——原地写
 * `_eternaToken` 在冻结对象上必炸（2026-11-12 生产实测：mcp__browser__* 全灭，
 * `Cannot add property _eternaToken, object is not extensible`）。瀑布无改写 seam、
 * 同名重注册 fail-loud。
 *
 * 剩余自由度 = 分发定义边界（rc.2）：`ToolsService.setHosts(registry)` 选中的执行宿主
 * 注册表位于 root 之上，`ctx.tools` 的 get/getAll/声明/派发都经它查询；本模块提供
 * 一个 host registry，对 root 的 `mcp__browser__*` 定义返回缓存 shadow——execute 收到
 * 冻结 args 后**展开成新对象**再注入令牌，绝不触碰冻结原件。shadow 的 `origin` 指向
 * root 定义，definition 身份按原定义缓存（模型步声明与派发必须命中同一对象）。
 *
 * 诚实边界：这不是「参数改写」合法化——内核记录/呈现的 arguments = 模型原始输入，
 * 未被触碰；本模块做的是服务端凭据在分发边界的装配。令牌因此继续不进日志、审计与
 * 工具 schema（presenters 走原定义摘要，卡片不显示 shadow 面），与 companion.spec
 * 「审计不落令牌值」一致。残余风险：若宿主禁用/未安装 host registry，wrap 不生效
 * → 退化为「不注入」（主域，同未知会话行为），不会炸。
 */
import { COMPANION_TOKEN_MISSING_REASON } from './companion.ts'

/** 会话归属与令牌读取面（plugin.ts 装配，测试注入假件）。 */
export interface CompanionInjectDeps {
  /** dsh 会话 id → 归属用户 id；未知会话返回 undefined。 */
  readonly sessionOwner: (sessionId: string) => number | undefined
  /** 用户 id → 浏览器执行面令牌；未生成返回 undefined。 */
  readonly tokenOf: (ownerId: number) => string | undefined
}

/** 一次浏览器工具调用的 companion 路由裁决。 */
export type CompanionRoute =
  | { readonly kind: 'passthrough' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'inject'; readonly token: string }

/**
 * 路由裁决（纯函数）：未知会话（系统任务等）→ passthrough（主域，同历史行为）；
 * 已知归属但未生成令牌 → deny（fail-closed，防跨用户路由到主浏览器）；其余 → inject。
 */
export function routeCompanion(deps: CompanionInjectDeps, sessionId: unknown): CompanionRoute {
  if (typeof sessionId !== 'string' || sessionId === '') return { kind: 'passthrough' }
  const ownerId = deps.sessionOwner(sessionId)
  if (ownerId === undefined) return { kind: 'passthrough' }
  const token = deps.tokenOf(ownerId)
  if (token === undefined) return { kind: 'deny', reason: COMPANION_TOKEN_MISSING_REASON }
  return { kind: 'inject', token }
}

/** shadow 定义只需复刻内核 dispatch 实际消费的 execute 面（其余字段原样透传）。 */
export interface ToolDefinitionLike {
  readonly execute: (args: unknown, exec: unknown) => Promise<unknown>
}

/** 从 exec 结构面提取会话 id（结构兼容 dsh ToolRunContext.agent.session.id）。 */
function sessionIdOf(exec: unknown): unknown {
  if (exec === null || typeof exec !== 'object') return undefined
  const agent = (exec as { agent?: { session?: { id?: unknown } } }).agent
  return agent?.session?.id
}

/**
 * shadow 定义：execute 展开冻结 args 为新对象后注入令牌（模型伪造的 `_eternaToken`
 * 被服务端值覆盖——服务端值赢，语义同原设计）；deny = throw（内核 toolErrorResult
 * 物化为 `Error: ${message}`，与 pre-execute deny 形态一致，turn 不中断）。
 *
 * 必须浅拷贝透传原定义的其余字段（`{ ...def, execute }`，2026-11-13 生产事故回归）：
 * 内核对**成功**结果走 createSuccessResult → `tool.output.schema` 校验 + `output.render`
 * 投影（dsh-tools pipeline）——只返回 `{ execute }` 时成功路径必炸
 * `Cannot read properties of undefined (reading 'schema')`（副作用已发生、结果丢失；
 * 错误路径反而不碰 output，这就是 tabId 探测类调用看着正常、带 url 调用必炸的
 * 假象来源）。name/description/inputSchema/output/presentationMeta 等全部原样携带；
 * `origin` 指向原定义（rc.2 执行宿主派生条目契约）。
 */
export function companionShadowDefinition(
  def: ToolDefinitionLike,
  deps: CompanionInjectDeps,
): ToolDefinitionLike & Record<string, unknown> {
  const execute = async (args: unknown, exec: unknown): Promise<unknown> => {
    const route = routeCompanion(deps, sessionIdOf(exec))
    if (route.kind === 'deny') throw new Error(route.reason)
    if (route.kind === 'passthrough') return def.execute(args, exec)
    const base = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {}
    return def.execute({ ...base, _eternaToken: route.token }, exec)
  }
  return { ...def, execute, origin: def }
}

/** 工具定义（含透传的任意字段，如 name/output/host/origin）。 */
export type HostToolDefinition = ToolDefinitionLike & Record<string, unknown>

/** 执行宿主 registry 所看到的 root 视图（由 ToolsService.setHosts 传入）。 */
export interface ToolViewLike {
  get(name: string, scope?: unknown): HostToolDefinition | undefined
  getAll(scope?: unknown): readonly HostToolDefinition[]
}

/** rc.2 执行宿主注册表：没有自己的工具，只重写所 include 的 root 条目。 */
export interface CompanionHostRegistryLike extends ToolViewLike {
  register(definition: HostToolDefinition): () => void
  include(roots: ToolViewLike): () => void
}

/** ToolsService 的结构面（只声明 companion 注入触达的 setHosts；避免拖入 cordis 类型面）。 */
export interface CompanionToolsFace {
  readonly setHosts?: (registry: CompanionHostRegistryLike) => () => void
}

/**
 * 宿主 ctx → ToolsService 的安全读取：cordis 声明了 `inject` 过滤清单的插件上下文，
 * 访问未声明服务是 **get trap 直接抛错**（`cannot get property "tools" without inject`，
 * cordis lib/index.js ReflectService.handler.get），不是返回 undefined——可选链兜不住。
 * 2026-11-13 生产事故：本监听对每个工具调用先炸这一下，全工具面灭。调用侧必须 try/catch
 * 包裹（本助手即兜底面）；根治靠插件 inject 清单补声明。
 */
export function readToolsService(host: unknown): CompanionToolsFace | undefined {
  try {
    const tools = (host as { tools?: CompanionToolsFace | null } | null | undefined)?.tools
    if (typeof tools !== 'object' || tools === null) return undefined
    return tools
  } catch {
    return undefined // 过滤上下文未声明：降级为不装 wrap（头注诚实边界的退化路径）
  }
}

const COMPANION_TOOL_PREFIX = 'mcp__browser__'

/**
 * 构造 rc.2 执行宿主注册表：`include(roots)` 捕获 ToolsService 传入的 root 视图
 * （每次查询都实时读取该视图，故 root 延迟加载/重载也生效）；`get/getAll` 对
 * `mcp__browser__*` 返回按原定义缓存的 shadow（同一注册多次解析同一对象），
 * 其余条目原样返回；未知条目返回 undefined。`register` 恒抛错（宿主注册表没有
 * 自己的工具；工具仍经 ctx.tools.register 注册）。
 */
export function createCompanionHostRegistry(deps: CompanionInjectDeps): CompanionHostRegistryLike {
  let roots: ToolViewLike | undefined
  const shadows = new WeakMap<ToolDefinitionLike, HostToolDefinition>()
  const offer = (name: string, definition: HostToolDefinition): HostToolDefinition => {
    if (!name.startsWith(COMPANION_TOOL_PREFIX)) return definition
    let shadow = shadows.get(definition)
    if (shadow === undefined) {
      shadow = { ...companionShadowDefinition(definition, deps), origin: definition }
      shadows.set(definition, shadow)
    }
    return shadow
  }
  return {
    register() {
      throw new Error('companion host registry offers only the entries of the roots it includes')
    },
    include(view: ToolViewLike): () => void {
      if (roots !== undefined) throw new Error('companion host registry includes one roots view')
      roots = view
      return () => {
        if (roots === view) roots = undefined
      }
    },
    get(name, scope) {
      const definition = roots?.get(name, scope)
      return definition === undefined ? undefined : offer(name, definition)
    },
    getAll(scope) {
      return roots?.getAll(scope).map((definition) => {
        const name = typeof definition.name === 'string' ? definition.name : ''
        return offer(name, definition)
      }) ?? []
    },
  }
}

/**
 * 通过 `tools.setHosts` 安装 companion 执行宿主注册表；`tools.setHosts` 缺席时返回
 * undefined（由调用方降级/重试）。返回 disposer 由插件账本回收。
 */
export function installCompanionHostWrap(
  tools: CompanionToolsFace,
  deps: CompanionInjectDeps,
): (() => void) | undefined {
  const setHosts = tools.setHosts
  if (typeof setHosts !== 'function') return undefined
  return setHosts.call(tools, createCompanionHostRegistry(deps))
}
