/**
 * 会话身份与 access 产物服务的结构面(不 import @eterna/access,避免 Tier1 反向依赖)。
 *
 * access 通过 `ctx.provide('eternaTenantArtifacts', ...)` 暴露:
 * - pathsForSession:会话 → 用户根/插件根(fail-closed);
 * - installForSession:记账 + 装载个人插件(即 installPersonalPlugin);
 * - listForSession:我的插件列表(含预设/技能装载结果)。
 */
export interface TenantArtifactsPaths {
  readonly userRoot: string
  readonly pluginsRoot: string
}

export interface TenantArtifactMountResult {
  readonly ok: boolean
  readonly pluginId?: string
  readonly dir?: string
  readonly error?: string
  readonly mount?: {
    readonly ok: boolean
    readonly tools?: readonly string[]
    readonly presets?: readonly string[]
    readonly skills?: readonly string[]
    readonly error?: string
  }
}

export interface TenantArtifactRow {
  readonly pluginId: string
  readonly dir: string
  readonly enabled: boolean
  readonly mounted: boolean
  readonly tools: readonly string[]
  readonly presets?: readonly string[]
  readonly skills?: readonly string[]
  readonly mountError?: string
}

export interface TenantArtifactsFace {
  pathsForSession(sessionId: string): TenantArtifactsPaths | undefined
  installForSession(sessionId: string, opts: { readonly dirName: string; readonly name?: string }): Promise<TenantArtifactMountResult>
  listForSession(sessionId: string): readonly TenantArtifactRow[] | undefined
}

interface ReflectLike {
  readonly reflect?: { get(name: string, strict?: boolean): unknown }
}

/** 取 access 产物服务(缺席 → undefined;调用方给 fail-closed 文案)。 */
export function artifactsOf(ctx: unknown): TenantArtifactsFace | undefined {
  try {
    const raw = (ctx as ReflectLike).reflect?.get('eternaTenantArtifacts', false)
    if (typeof raw !== 'object' || raw === null) return undefined
    const face = raw as Partial<TenantArtifactsFace>
    if (typeof face.pathsForSession !== 'function'
      || typeof face.installForSession !== 'function'
      || typeof face.listForSession !== 'function') return undefined
    return face as TenantArtifactsFace
  } catch {
    return undefined
  }
}

/** 从工具执行主体的 agent 取会话 id(活会话 id 或 session.id)。 */
export function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const direct = (agent as { id?: unknown }).id
  if (typeof direct === 'string' && direct !== '') return direct
  const session = (agent as { session?: unknown }).session
  if (typeof session === 'object' && session !== null) {
    const id = (session as { id?: unknown }).id
    if (typeof id === 'string' && id !== '') return id
  }
  return undefined
}
