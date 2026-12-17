// browserUse provider 注册评估适配层（WP2.6；D10 路线评估项，默认关闭）。
//
// rc.2 `@deepseek-ai/dsh-browser-use` 只提供独占命名注册表：`ctx.browserUse.register(name)`
// （上游 packages/browser-use/browser-use/src/index.ts；同名二次注册也抛错，返回 effect
// disposer）。实验 provider（playwright-mcp / chrome-devtools-mcp / stagehand-native）由
// `@deepseek-ai/dsh-experimental-browser-use-runtime/mcp` 的 `mountSessionMcp` 拥有工具与
// Session 生命周期：工具前缀 `mcp__<providerName>__*`、每活动 Agent 一个 MCP 连接、
// attach 连接独占（BROWSER_LOCKED）与跨 Session 工具拒绝（BROWSER_FOREIGN_SESSION）。
//
// 产品现状（本 WP 保留不动、唯一生产路径）：`packages/browser-relay` 经全局
// `dsh-mcp-client` 行（serverName=browser）暴露 `mcp__browser__{browser_snapshot,
// browser_click, browser_fill}`；access 的 companion-inject 在 `tools.setHosts` 执行宿主
// 边界按会话归属注入 `_eternaToken`（当前选中设备令牌），relay 侧以每设备令牌命名空间
// 隔离多账号/多设备（`companion-tokens.json` 每次校验重读）。
//
// 本模块只做「注册评估」：显式启用时以 provider 名 `eterna-relay` 注册到 `ctx.browserUse`，
// 验证官方注册/生命周期接口兼容性；不接管工具、不创建每 Session MCP 连接、不改现有直接
// RPC/MCP 路径、不替换任何产品能力。默认关闭（config.enabled 缺省 false；环境变量仅
// `1`/`true` 视为开启），不挂载进 web/super/embed profile，不默认开放给所有账号。
// 完整 provider 接入（统一工具名、每 Session MCP 生命周期、租户/设备令牌路由、跨账号拒绝
// 与模型可见提示）由路线管理指定负责人在后续事项中评估落地（D10）。

/** 官方 provider 名约定（provider-owned string；上游 BrowserUseProviderName 仅类型层品牌）。 */
export const ETERNA_BROWSER_USE_PROVIDER_NAME = 'eterna-relay'

/** 环境变量特性开关（默认关闭；仅 `1`/`true` 开启，其余值一律关闭）。 */
export const ETERNA_BROWSER_USE_PROVIDER_ENV = 'ETERNA_BROWSER_USE_PROVIDER'

/** Cordis 插件身份。 */
export const name = 'eterna-browser-relay-browser-use'

/** 仅依赖官方 `browserUse` 注册表服务（挂载前组合需含 @deepseek-ai/dsh-browser-use）。 */
export const inject = ['browserUse']

/** rc.2 `ctx.browserUse` 结构面（对齐 packages/browser-use/browser-use/src/index.ts）。 */
export interface BrowserUseRegistryLike {
  readonly providerName?: string | undefined
  register(provider: string): () => Promise<void>
}

/** cordis effect 面（把注册清理挂到插件 fiber；对齐上游 `ctx.effect(callback, label)`）。 */
export interface BrowserUseProviderContextLike {
  readonly browserUse?: BrowserUseRegistryLike | undefined
  effect(setup: () => (() => void | Promise<void>) | void, label?: string): () => Promise<void>
}

/** 可选配置：`enabled` 显式覆写环境变量；缺省按环境变量（默认关闭）。 */
export interface BrowserUseProviderConfig {
  readonly enabled?: boolean
}

/**
 * 解析是否启用（默认关闭）：
 * - `config.enabled` 为 boolean 时优先（显式关闭可覆盖 env）；
 * - 否则读 `ETERNA_BROWSER_USE_PROVIDER`：仅 `1` / `true` 开启；
 * - 非法 config 形状 fail-loud（避免拼错配置静默开启或关闭）。
 * @param config - Cordis 插件配置（可缺省）。
 * @param env - 环境变量表（测试注入；缺省 process.env）。
 * @returns 是否注册 provider。
 */
export function resolveBrowserUseProviderEnabled(
  config?: unknown,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (config !== undefined && config !== null) {
    if (typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('eterna-browser-relay browserUse provider config 必须是对象')
    }
    const enabled = (config as { enabled?: unknown }).enabled
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        throw new Error('eterna-browser-relay browserUse provider config.enabled 必须是 boolean')
      }
      return enabled
    }
  }
  const raw = env[ETERNA_BROWSER_USE_PROVIDER_ENV]
  return raw === '1' || raw === 'true'
}

/**
 * Cordis 插件 apply：显式启用时注册 relay provider 名，随插件卸载释放独占槽。
 * 关闭时零副作用（连 ctx.browserUse 都不读取，可安全留在组合中）。
 * @param ctx - 供 `browserUse` 注册表与 effect 生命周期的插件上下文。
 * @param config - 可选开关配置（默认关闭）。
 */
export function apply(ctx: BrowserUseProviderContextLike, config?: unknown): void {
  if (!resolveBrowserUseProviderEnabled(config)) return
  const registry = ctx.browserUse
  if (registry === undefined) {
    throw new Error(
      'eterna-browser-relay browserUse provider 需要 @deepseek-ai/dsh-browser-use 提供的 browserUse 服务',
    )
  }
  ctx.effect(() => registry.register(ETERNA_BROWSER_USE_PROVIDER_NAME), `${name}.register`)
}
