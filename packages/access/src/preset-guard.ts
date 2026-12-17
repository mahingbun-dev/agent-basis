/**
 * agentPresets 租户守卫(2026-11-30)。
 *
 * 上游 `@deepseek-ai/dsh-agent-preset-registry` 的 roster 是**全局**的:list()/
 * remoteExportList() 返回所有声明,select()/readDocument() 不做归属判定。个人插件包
 * 引入的 `user:<userId>:<slug>` 预设必须由 access 在实例面过滤,否则:
 * - B 能看到 A 的专家名称/描述(跨租户元数据泄露);
 * - B 能读取 A 的预设组合(readDocument),组合里可能含 A 的技能绝对路径;
 * - B 能用 A 的预设建会话,以 B 的账户读 A 的技能目录。
 *
 * 挂法沿用 settingsController 的实例 wrap(覆盖 mux/进程内调用面);失败一律
 * fail-closed('tenant/denied'),并落审计。产品预设(无 `user:` 前缀)原样放行。
 *
 * 产品预设停用语义(2026-11-30,58 号「领域专家开发助手」):宿主插件在恒灵插件页签
 * 被停用/删除后,其产品预设视为**取消**——roster 隐藏、select/mount 回退部署默认
 * 预设(recompose/select → mount 同一条路,上游 select 的 selected 事件记录的是
 * 实际组合 id,投影不失真)、resolve/readDocument 按 not-found 呈现。存量会话恢复
 * 走 mount 回退,不再因预设定义缺席而失败。
 */
import type { AccessAuditEvent } from './audit.ts'
import { personalPresetOwner } from './pack-presets.ts'
import type { UserStore } from './store.ts'

/** 领域专家开发助手的产品预设 id(58 号;与 @eterna/domain-expert 同源常量的人工副本)。 */
export const DOMAIN_EXPERT_PRESET_ID = 'eterna-domain-expert-builder'
/** 领域专家开发助手的宿主插件 id(恒灵插件页签停用清单用)。 */
export const DOMAIN_EXPERT_PLUGIN_ID = 'eterna-domain-expert'

/** 多模态生成插件(文生图 + 视频生成)的宿主插件 id 与两个产品预设 id(与 @eterna/imagegen 同源)。 */
export const IMAGEGEN_PLUGIN_ID = 'eterna-imagegen'
export const IMAGE_GEN_PRESET_ID = 'eterna-image-gen'
export const VIDEO_GEN_PRESET_ID = 'eterna-video-gen'

/** 产品预设 → 归属恒灵插件映射(插件停用/删除后,预设视为取消并回退标准模式)。 */
export const MANAGED_PRESET_OWNERS: Readonly<Record<string, string>> = {
  [DOMAIN_EXPERT_PRESET_ID]: DOMAIN_EXPERT_PLUGIN_ID,
  [IMAGE_GEN_PRESET_ID]: IMAGEGEN_PLUGIN_ID,
  [VIDEO_GEN_PRESET_ID]: IMAGEGEN_PLUGIN_ID,
}

interface Principal {
  readonly kind?: string
  readonly userId?: number
}

interface InvocationLike {
  /** 旧形态:principal 直挂 invocation。 */
  readonly principal?: Principal
  /** rc.5/rc.2 网关 GatewayInvocation:身份在 invocation.peer.principal。 */
  readonly peer?: { readonly principal?: Principal }
}

interface PresetsFace {
  readonly ctx?: { readonly invocation?: InvocationLike }
  readonly [key: string]: unknown
}

export interface PresetGuardDeps {
  readonly sessionOwnerOf: (sessionId: string) => number | undefined
  readonly audit: (event: AccessAuditEvent) => void
  /**
   * 产品预设的宿主插件被停用/删除 → 返回 true(预设视为取消:roster 隐藏 +
   * select/mount 回退部署默认)。缺席/返回 false = 不做该检查。
   */
  readonly presetUnavailable?: ((presetId: string) => boolean | undefined) | undefined
}

/** 领域专家插件是否被停用/删除(恒灵插件页签语义;routes.ts 登记册同源)。 */
export function domainExpertPresetUnavailable(
  store: Pick<UserStore, 'isPluginDisabled' | 'isPluginRemoved'>,
): boolean {
  return store.isPluginDisabled(DOMAIN_EXPERT_PLUGIN_ID) || store.isPluginRemoved(DOMAIN_EXPERT_PLUGIN_ID)
}

/** 任意由可停用恒灵插件承载的产品预设是否不可用(停用/删除)。 */
export function managedPresetUnavailable(
  presetId: string,
  store: Pick<UserStore, 'isPluginDisabled' | 'isPluginRemoved'>,
): boolean {
  const ownerPlugin = MANAGED_PRESET_OWNERS[presetId]
  if (ownerPlugin === undefined) return false
  return store.isPluginDisabled(ownerPlugin) || store.isPluginRemoved(ownerPlugin)
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

/** 调用方身份面:调用点 this.ctx.invocation(网关 receiverContext)优先,服务实例
 *  ctx(单测/旧形态)兜底;principal 取 invocation.peer.principal(rc.2/rc.5)再退回
 *  旧形态 invocation.principal。实例自身 ctx 是定义侧上下文,恒无 invocation。 */
function principalUserId(face: PresetsFace, holder?: unknown): number | undefined {
  const callSite = (holder as { ctx?: { invocation?: InvocationLike } } | undefined)?.ctx?.invocation
  const invocation = callSite ?? face.ctx?.invocation
  const principal = invocation?.peer?.principal ?? invocation?.principal
  if (principal?.kind !== 'eterna-user' || typeof principal.userId !== 'number') return undefined
  return principal.userId
}

/** 结构化远程错误形态:上游 api-gateway 的 rpcFailure 只在错误带
 *  `isDSHRemoteError: true` + 字符串 code 时才透传业务错误码,否则一律折成
 *  `gateway/internal`(WP3.1 实测 Bob 读 Alice 个人预设得到 gateway/internal)。
 *  跨租户拒绝/停用预设必须让客户端拿到语义化 code;这里按 typert-protocol
 *  RemoteError 的跨 realm 结构标记构造,不新增 access 对 typert-protocol 的运行时依赖。 */
type GuardRemoteError = Error & {
  code: string
  details: Record<string, unknown>
  isDSHRemoteError: true
}

function guardRemoteError(code: string, message: string, details: Record<string, unknown> = {}): GuardRemoteError {
  const error = new Error(message) as GuardRemoteError
  error.name = 'RemoteError'
  error.code = code
  error.details = details
  error.isDSHRemoteError = true
  return error
}

function denied(deps: PresetGuardDeps, presetId: string, userId: number | undefined): never {
  deps.audit({ kind: 'access.tenant', detail: { action: 'preset.denied', presetId, userId: userId ?? null } })
  throw guardRemoteError('tenant/denied', '该预设属于其他用户')
}

/** 停用预设按上游 not-found 语义呈现(UI 与直接调用的错误面一致)。 */
function presetUnavailableError(deps: PresetGuardDeps, presetId: string): never {
  deps.audit({ kind: 'access.tenant', detail: { action: 'preset.unavailable', presetId } })
  throw guardRemoteError('agent-preset/not-found', `该预设所属插件已停用:${presetId}`, {
    agentPreset: presetId,
    available: [],
  })
}

function isPresetNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; message?: unknown }
  return record.code === 'agent-preset/not-found'
    || (typeof record.message === 'string' && record.message.includes('Unknown agent preset'))
}

/** 预设 id 的归属校验:非个人预设放行;个人预设必须是本人。 */
function assertOwned(deps: PresetGuardDeps, presetId: unknown, userId: number | undefined): void {
  if (typeof presetId !== 'string') return
  const owner = personalPresetOwner(presetId)
  if (owner === undefined) return
  // 无 principal = 内部服务调用(会话恢复/会话创建前的 resolve)。此时放行,
  // 否则会破坏既有会话;用户可寻址面(mux RPC)恒带 eterna-user principal。
  if (userId === undefined) return
  if (owner !== userId) denied(deps, presetId, userId)
}

function rowOwned(row: unknown, userId: number): boolean {
  if (typeof row !== 'object' || row === null) return true
  const id = (row as { id?: unknown }).id
  if (typeof id !== 'string') return true
  const owner = personalPresetOwner(id)
  return owner === undefined || owner === userId
}

/** 停用预设的行在任何调用面(含无 principal 的内部读)都不可见。 */
function rowAvailable(row: unknown, deps: PresetGuardDeps): boolean {
  if (typeof row !== 'object' || row === null) return true
  const id = (row as { id?: unknown }).id
  if (typeof id !== 'string') return true
  return deps.presetUnavailable?.(id) !== true
}

function filterRows(value: unknown, userId: number | undefined, deps: PresetGuardDeps): unknown {
  const visible = (row: unknown): boolean => rowAvailable(row, deps) && (userId === undefined || rowOwned(row, userId))
  if (Array.isArray(value)) return value.filter(visible)
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.presets)) return { ...record, presets: record.presets.filter(visible) }
  }
  return value
}

function sessionIdOfAgent(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const session = (agent as { session?: unknown }).session
  if (typeof session === 'object' && session !== null) {
    const id = (session as { id?: unknown }).id
    if (typeof id === 'string' && id !== '') return id
  }
  const direct = (agent as { id?: unknown }).id
  return typeof direct === 'string' && direct !== '' ? direct : undefined
}

function sessionIdOfContext(ctx: unknown): string | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const agent = (ctx as { agent?: unknown }).agent
  const fromAgent = sessionIdOfAgent(agent)
  if (fromAgent !== undefined) return fromAgent
  const session = (ctx as { session?: unknown }).session
  if (typeof session === 'object' && session !== null) {
    const id = (session as { id?: unknown }).id
    if (typeof id === 'string' && id !== '') return id
  }
  return undefined
}

function idOfArgs(args: readonly unknown[]): unknown {
  const first = args[0]
  if (typeof first === 'string') return first
  if (typeof first === 'object' && first !== null) {
    const agentPreset = (first as { agentPreset?: unknown }).agentPreset
    if (typeof agentPreset === 'string') return agentPreset
  }
  return undefined
}

/** 预设 id 的字符串视图(非字符串一律空串,避免对象默认 toString 泄进审计)。 */
function idText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * mount 回退:以 `undefined` 预设 id 重试 → 上游 retain 落部署默认
 * (`id ?? this.defaultId`,装品 dsh-agent-preset-registry lib/index.js retain)。
 * 回退只面向内部组合面,不改变调用方拿到的返回形状(`{ id: <实际组合> }`)。
 */
function mountFallback(
  deps: PresetGuardDeps,
  original: AnyFn,
  holder: unknown,
  target: unknown,
  args: readonly unknown[],
  presetId: string,
  reason: 'plugin-disabled' | 'not-found',
): unknown {
  deps.audit({ kind: 'access.tenant', detail: { action: 'preset.fallback', presetId, reason, surface: 'mount' } })
  return Reflect.apply(original, holder ?? target, [args[0], undefined])
}

/** 实例包装:不做 bind(否则网关调用点的 this.ctx.invocation 被钉死在装配侧 ctx);
 *  包装函数非箭头,保留调用点 this(见 principalUserId)。 */
function wrap(target: Record<string, unknown>, name: string, make: (original: AnyFn) => AnyFn): (() => void) | undefined {
  const original = target[name]
  if (typeof original !== 'function') return undefined
  const fn = original as AnyFn
  target[name] = make(fn)
  return () => { target[name] = original }
}

/** 安装守卫;返回注销函数(恢复原方法)。face 不是可用服务时返回 no-op。 */
export function installPresetGuard(face: unknown, deps: PresetGuardDeps): () => void {
  if (typeof face !== 'object' || face === null) return () => { /* 服务缺席 */ }
  const target = face as Record<string, unknown>
  const presets = face as PresetsFace
  const disposers: Array<() => void> = []

  // 上游方法面漂移时不能静默 fail-open:记录缺失方法,便于部署侧发现守卫空转。
  const missing = ['list', 'remoteExportList', 'resolve', 'readDocument', 'select']
    .filter(name => typeof target[name] !== 'function')
  if (missing.length > 0) {
    deps.audit({ kind: 'access.tenant', detail: { action: 'preset.guard.missing-methods', methods: missing } })
  }

  const push = (dispose: (() => void) | undefined): void => {
    if (dispose !== undefined) disposers.push(dispose)
  }

  push(wrap(target, 'list', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve(Reflect.apply(original, this ?? target, args))
      .then(value => filterRows(value, userId, deps))
  }))

  push(wrap(target, 'remoteExportList', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve(Reflect.apply(original, this ?? target, args))
      .then(value => filterRows(value, userId, deps))
  }))

  push(wrap(target, 'resolve', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve().then(() => {
      const presetId = idText(idOfArgs(args))
      if (deps.presetUnavailable?.(presetId) === true) presetUnavailableError(deps, presetId)
      assertOwned(deps, idOfArgs(args), userId)
      return Reflect.apply(original, this ?? target, args)
    })
  }))

  push(wrap(target, 'readDocument', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve().then(() => {
      const presetId = idText(idOfArgs(args))
      if (deps.presetUnavailable?.(presetId) === true) presetUnavailableError(deps, presetId)
      assertOwned(deps, idOfArgs(args), userId)
      return Reflect.apply(original, this ?? target, args)
    })
  }))

  push(wrap(target, 'select', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve().then(() => {
      const agent = args[0]
      const agentSession = sessionIdOfAgent(agent)
      const agentOwner = agentSession === undefined ? undefined : deps.sessionOwnerOf(agentSession)
      if (userId !== undefined && agentOwner !== undefined && userId !== agentOwner) {
        denied(deps, idText(idOfArgs(args.slice(1))), userId)
      }
      assertOwned(deps, idOfArgs(args.slice(1)), userId ?? agentOwner)
      // 停用预设的选择回退部署默认(select → recompose → mount 同一条路;selected
      // 事件记录实际组合 id,会话投影不失真)。
      const presetId = idText(idOfArgs(args.slice(1)))
      if (deps.presetUnavailable?.(presetId) === true) {
        deps.audit({ kind: 'access.tenant', detail: { action: 'preset.fallback', presetId, reason: 'plugin-disabled', surface: 'select' } })
        return Reflect.apply(original, this ?? target, [args[0], undefined])
      }
      return Reflect.apply(original, this ?? target, args)
    })
  }))

  // mount 是内部面(非 remote):优先按调用 principal;无 principal 时尝试从 ctx 解析
  // 会话归属(恢复会话/内部重组)。两者都拿不到时放行——否则会破坏既有会话恢复;
  // 用户可寻址的 select/readDocument/session-create 都已在上面严格拦截。
  push(wrap(target, 'mount', original => function (this: unknown, ...args: unknown[]): unknown {
    const userId = principalUserId(presets, this)
    return Promise.resolve().then(() => {
      const presetId = idText(idOfArgs(args.slice(1)))
      const owner = personalPresetOwner(presetId)
      if (owner !== undefined) {
        const sessionId = sessionIdOfContext(args[0])
        const sessionOwner = sessionId === undefined ? undefined : deps.sessionOwnerOf(sessionId)
        const effective = userId ?? sessionOwner
        if (effective !== undefined && effective !== owner) denied(deps, presetId, effective)
        return Reflect.apply(original, this ?? target, args)
      }
      // 停用/删除 → 存量会话恢复回退部署默认(58 号 §9;恒灵插件禁用语义)。
      if (deps.presetUnavailable?.(presetId) === true) {
        return mountFallback(deps, original, this, target, args, presetId, 'plugin-disabled')
      }
      // 定义已缺席(重启后预设行被裁剪/部署回退)但停用旗标不在:对受管产品预设
      // 兜底,保证「存量会话默认切到标准模式」,不再因 not-found 恢复失败。
      return Promise.resolve(Reflect.apply(original, this ?? target, args)).catch((error: unknown) => {
        if (MANAGED_PRESET_OWNERS[presetId] !== undefined && isPresetNotFound(error)) {
          return mountFallback(deps, original, this, target, args, presetId, 'not-found')
        }
        throw error
      })
    })
  }))

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 恢复失败不阻断其余
      }
    }
  }
}
