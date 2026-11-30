/**
 * 领域专家包规范 v1 的共享常量与类型(零运行时依赖)。
 *
 * 真值文档:docs/design/58-领域专家插件包规范.md。
 * 本文件与 packages/access/src/tenant-plugins.ts / pack-presets.ts 的装载校验是
 * **同源双份**:
 * - access 侧是安全权威(装载前 fail-closed);
 * - 本包侧是创作期反馈(domain_pack_validate),不能替代装载器校验。
 * 两份常量人工保持同步(改一处必须改另一处;装载器测试与 validate 测试共同钉住行为)。
 */

/** 宿主插件名(profile 装载行 id 见 cordis.patch.yml)。 */
export const DOMAIN_EXPERT_PLUGIN_NAME = 'eterna-domain-expert'
/** 创建器预设 id(产品级,dsh-agent-preset)。 */
export const DOMAIN_EXPERT_PRESET_ID = 'eterna-domain-expert-builder'
/** 创作区目录名(位于用户根下)。 */
export const DOMAIN_PACKS_DIR = 'domain-packs'
/** 允许的创作包目录名。 */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u
/** 单包最多预设数。 */
export const MAX_PRESETS = 3
/** 单预设最多插件行数。 */
export const MAX_PLUGIN_ROWS = 40
/** 单行 config 序列化上限。 */
export const MAX_ROW_BYTES = 64 * 1024
/** persona.md 上限。 */
export const MAX_PERSONA_BYTES = 16 * 1024
/** 单次写入内容上限。 */
export const MAX_WRITE_BYTES = 200 * 1024
/** 技能名。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
/** 技能名长度上限。 */
export const SKILL_NAME_MAX = 64
/** 技能描述上限(与 access 解析器同口径)。 */
export const SKILL_TEXT_MAX = 2000

/**
 * 宿主控制面拒绝清单(前缀匹配)。个人预设不得引用这些插件——否则普通用户可以
 * 自授 bundle 安装(plugin-manager)、改系统 MCP(mcp-manager)、读部署密钥
 * (credentials)、关审批(approval*)或改路由(webserver/connection)。
 */
export const CONTROL_PLANE_PREFIXES: readonly string[] = [
  '@deepseek-ai/dsh-plugin-manager',
  '@deepseek-ai/dsh-plugin-market',
  '@deepseek-ai/dsh-mcp-manager',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-approval',
  '@deepseek-ai/dsh-permission',
  '@deepseek-ai/dsh-agent-preset',
  '@eterna/access',
  '@eterna/governance',
  '@eterna/audit',
  '@eterna/egress',
]

/** 一条预设插件行(与 Cordis entry 形状一致;只收显式白名单字段)。 */
export interface PackPluginRow {
  readonly id?: string
  readonly name: string
  readonly config?: Record<string, unknown>
  readonly disabled?: boolean
}

/** 一个领域专家预设声明。 */
export interface PackPresetSpec {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  /** 包内相对路径(安装时注入 dsh-persona.prefix)。 */
  readonly persona?: string
  /** 包内相对目录列表(安装时并入 skill-filesystem.customSkillDirs)。 */
  readonly skills?: readonly string[]
  readonly plugins: readonly PackPluginRow[]
}

/** package.json 的 dsh 段(仅本规范关心的字段)。 */
export interface PackDshManifest {
  readonly presets?: readonly PackPresetSpec[]
}

export interface PackManifest {
  readonly name?: string
  readonly version?: string
  readonly main?: string
  readonly dsh?: PackDshManifest
}

/** 校验问题(稳定错误码见规范 §12)。 */
export interface ValidationIssue {
  readonly code: string
  readonly path: string
  readonly message: string
}

export interface ValidationResult {
  readonly ok: boolean
  readonly issues: readonly ValidationIssue[]
  readonly manifest?: PackManifest
  readonly presets: readonly PackPresetSpec[]
}

/** 判断插件名是否命中宿主控制面拒绝清单。 */
export function isControlPlanePlugin(name: string): boolean {
  return CONTROL_PLANE_PREFIXES.some(prefix => name === prefix || name.startsWith(`${prefix}/`))
}
