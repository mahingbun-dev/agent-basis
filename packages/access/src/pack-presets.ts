/**
 * 个人插件包的「个人预设」声明解析(2026-11-30)。
 *
 * 契约扩展(T6):个人插件 package.json 的 `dsh.presets[]` 允许携带领域专家预设。
 * 安全权威在本文件 + tenant-plugins.ts:
 * - 预设 id 统一改写 `user:<userId>:<slug>`,禁止冒用产品预设;
 * - 展示名统一加「个人 · 」前缀(防冒充),order 下限 500;
 * - 禁止引用宿主控制面插件(自授 bundle 安装/审批/密钥);
 * - persona 与技能目录必须落在包目录内(realpath 判定);
 * - 共享(转内置)层不承载预设——转内置后预设会失效,文档已写明。
 *
 * 个人预设的插件行允许用户自定义(产品拍板,2026-11-30):这与个人插件 JS 在宿主
 * 进程执行属同一信任级别,不是 OS 沙箱。控制面拒绝清单只挡自授权限,不挡普通工具。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { withinRoot } from './within-root.ts'

/** 单包最多预设数。 */
export const PACK_MAX_PRESETS = 3
/** 单预设最多插件行数。 */
export const PACK_MAX_PLUGIN_ROWS = 40
/** 单行 config 序列化上限。 */
export const PACK_MAX_ROW_BYTES = 64 * 1024
/** persona 上限。 */
export const PACK_MAX_PERSONA_BYTES = 16 * 1024
/** 预设 slug。 */
export const PACK_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u
/** 个人预设 id 前缀(按 userId,避免账号名含分隔符的歧义)。 */
export const PERSONAL_PRESET_PREFIX = 'user:'

/**
 * 宿主控制面拒绝清单(前缀)。普通用户不得在个人预设里给自己加回这些能力:
 * bundle 安装、系统 MCP、部署凭据、路由、审批/权限档位、门禁本体。
 */
export const PACK_CONTROL_PLANE_PREFIXES: readonly string[] = [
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

/** 一条预设插件行(只保留 Cordis entry 的四个公开字段)。 */
export interface PackPluginRow {
  id?: string
  name: string
  config?: Record<string, unknown>
  disabled?: boolean
}

/** 个人预设允许引用的官方 MCP 客户端(仅免凭据场景;模板/OAuth 见
 *  {@link personalMcpConfigIssue})。 */
export const PACK_MCP_CLIENT_PLUGIN = '@deepseek-ai/dsh-mcp-client'

/**
 * 个人预设 MCP 行的租户安全约束(rc.2,2026-12-16):
 * - rc.2 `dsh-mcp-client` 的 `expandTemplates: true` 会从**宿主全局** credentials
 *   provider 解析 `${credential:REF}`;profile 凭据库跨账号共享(含部署 LLM key 与
 *   继承环境变量),普通用户的个人预设若启用即获得跨账号凭据外带面;
 * - `oauth` 同样依赖全局 credentials records,且个人预设没有授权流程;
 * - 个人层已有按账号加密存储的「个人 MCP」(mcp-personal),凭据型服务器应走那里。
 * 返回 undefined=通过;字符串=拒绝原因(装载前 fail-closed)。
 */
export function personalMcpConfigIssue(config: Record<string, unknown>): string | undefined {
  if (config.expandTemplates !== undefined && config.expandTemplates !== false) {
    return '个人预设的 MCP 行不支持 expandTemplates(会解析宿主全局凭据，跨账号越权);需要凭据请改用「个人 MCP」服务器'
  }
  if (config.oauth !== undefined) {
    return '个人预设的 MCP 行不支持 oauth(凭据记录由宿主全局共享);需要凭据请改用「个人 MCP」服务器'
  }
  if (containsTemplateSyntax(config)) {
    return '个人预设的 MCP 行不允许 ${...} 模板(rc.2 会从宿主全局凭据库解析，跨账号越权);需要凭据请改用「个人 MCP」服务器'
  }
  return undefined
}

function containsTemplateSyntax(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('${')
  if (Array.isArray(value)) return value.some(containsTemplateSyntax)
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some(containsTemplateSyntax)
  }
  return false
}

/** 校验并归一化后的预设。 */
export interface NormalizedPackPreset {
  readonly slug: string
  readonly name: string
  readonly description?: string
  readonly order: number
  readonly personaText?: string
  readonly skillDirs: readonly string[]
  readonly plugins: readonly PackPluginRow[]
}

export function isControlPlanePlugin(name: string): boolean {
  return PACK_CONTROL_PLANE_PREFIXES.some(prefix => name === prefix || name.startsWith(`${prefix}/`))
}

function failure(message: string): string {
  return message
}

function readRow(raw: unknown, path: string): PackPluginRow | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return `${path} 必须是对象`
  const record = raw as Record<string, unknown>
  const name = record.name
  if (typeof name !== 'string' || name.trim() === '') return `${path} 缺少 name`
  if (isControlPlanePlugin(name)) return `${path} 不允许引用宿主控制面插件:${name}`
  const config = record.config
  if (config !== undefined) {
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return `${path}.config 必须是对象`
    if (Buffer.byteLength(JSON.stringify(config), 'utf8') > PACK_MAX_ROW_BYTES) {
      return `${path}.config 超过 ${PACK_MAX_ROW_BYTES} 字节`
    }
    if (name === PACK_MCP_CLIENT_PLUGIN) {
      const issue = personalMcpConfigIssue(config as Record<string, unknown>)
      if (issue !== undefined) return `${path}.config ${issue}`
    }
  }
  const row: PackPluginRow = { name }
  if (typeof record.id === 'string' && record.id !== '') row.id = record.id
  if (config !== undefined) row.config = JSON.parse(JSON.stringify(config)) as Record<string, unknown>
  if (record.disabled === true) row.disabled = true
  return row
}

function resolveInside(dir: string, relativePath: string): string | undefined {
  if (relativePath === '' || relativePath.startsWith('/') || relativePath.includes('\0')) return undefined
  const target = resolve(dir, relativePath)
  return withinRoot(target, dir) ? target : undefined
}

type PersonaRead = { readonly ok: true; readonly text?: string } | { readonly ok: false; readonly error: string }

function readPersona(dir: string, relativePath: unknown, path: string): PersonaRead {
  if (relativePath === undefined) return { ok: true }
  if (typeof relativePath !== 'string' || relativePath === '') return { ok: false, error: `${path}.persona 必须是非空字符串` }
  const target = resolveInside(dir, relativePath)
  if (target === undefined || !existsSync(target)) return { ok: false, error: `${path}.persona 越出包目录或不存在:${relativePath}` }
  try {
    const text = readFileSync(target, 'utf8')
    if (text.trim() === '') return { ok: false, error: `${path}.persona 内容为空` }
    if (Buffer.byteLength(text, 'utf8') > PACK_MAX_PERSONA_BYTES) return { ok: false, error: `${path}.persona 超过 ${PACK_MAX_PERSONA_BYTES} 字节` }
    return { ok: true, text }
  } catch (error) {
    return { ok: false, error: `${path}.persona 读取失败:${error instanceof Error ? error.message : String(error)}` }
  }
}

function readSkillDirs(dir: string, value: unknown, path: string): readonly string[] | string {
  if (value === undefined) return []
  if (!Array.isArray(value)) return `${path}.skills 必须是数组`
  const dirs: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item === '') return `${path}.skills[${index}] 必须是非空字符串`
    const target = resolveInside(dir, item)
    if (target === undefined) return `${path}.skills[${index}] 越出包目录:${item}`
    if (!existsSync(target) || !statSync(target).isDirectory()) return `${path}.skills[${index}] 目录不存在:${item}`
    dirs.push(target)
  }
  return dirs
}

/** 列出技能目录下的技能名(供状态展示;读失败返回空表)。 */
export function skillNamesOf(dirs: readonly string[]): readonly string[] {
  const names: string[] = []
  for (const dir of dirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && existsSync(join(dir, entry.name, 'SKILL.md'))) {
          names.push(entry.name)
        }
      }
    } catch {
      // 目录不可读:忽略
    }
  }
  return names
}

/**
 * 读取 package.json 的 dsh.presets。无声明 → `{ presets: [] }`；
 * 非法 → 返回错误字符串(装载器据此 fail-closed)。
 */
export function readPackPresets(
  dir: string,
  manifest: Record<string, unknown>,
): { readonly presets: readonly NormalizedPackPreset[] } | string {
  const dsh = manifest.dsh
  if (typeof dsh !== 'object' || dsh === null) return { presets: [] }
  const raw = (dsh as Record<string, unknown>).presets
  if (raw === undefined) return { presets: [] }
  if (!Array.isArray(raw)) return failure('dsh.presets 必须是数组')
  if (raw.length > PACK_MAX_PRESETS) return failure(`预设数量超过上限 ${PACK_MAX_PRESETS}`)
  const presets: NormalizedPackPreset[] = []
  const seen = new Set<string>()
  for (const [index, item] of raw.entries()) {
    const path = `dsh.presets[${index}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return failure(`${path} 必须是对象`)
    const record = item as Record<string, unknown>
    const slug = record.id
    if (typeof slug !== 'string' || !PACK_SLUG_PATTERN.test(slug)) return failure(`${path}.id 非法(小写字母数字与 -,≤32 字符)`)
    if (seen.has(slug)) return failure(`${path}.id 重复:${slug}`)
    seen.add(slug)
    const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name.trim().slice(0, 40) : slug
    const description = typeof record.description === 'string' && record.description.trim() !== ''
      ? record.description.trim().slice(0, 240)
      : undefined
    const rawPlugins = record.plugins
    if (!Array.isArray(rawPlugins) || rawPlugins.length === 0) return failure(`${path}.plugins 至少需要一行插件`)
    if (rawPlugins.length > PACK_MAX_PLUGIN_ROWS) return failure(`${path}.plugins 超过上限 ${PACK_MAX_PLUGIN_ROWS}`)
    const plugins: PackPluginRow[] = []
    for (const [rowIndex, rawRow] of rawPlugins.entries()) {
      const row = readRow(rawRow, `${path}.plugins[${rowIndex}]`)
      if (typeof row === 'string') return failure(row)
      plugins.push(row)
    }
    const persona = readPersona(dir, record.persona, path)
    if (!persona.ok) return failure(persona.error)
    const skillDirs = readSkillDirs(dir, record.skills, path)
    if (typeof skillDirs === 'string') return failure(skillDirs)
    const order = typeof record.order === 'number' && Number.isFinite(record.order) ? Math.floor(record.order) : 500
    presets.push({
      slug,
      name,
      ...(description === undefined ? {} : { description }),
      order,
      ...(persona.text === undefined ? {} : { personaText: persona.text }),
      skillDirs,
      plugins,
    })
  }
  return { presets }
}

function cloneRow(row: PackPluginRow): PackPluginRow {
  const next: PackPluginRow = { name: row.name }
  if (row.id !== undefined) next.id = row.id
  if (row.config !== undefined) next.config = JSON.parse(JSON.stringify(row.config)) as Record<string, unknown>
  if (row.disabled === true) next.disabled = true
  return next
}

/**
 * 归一化预设 → `agentPresets.register` 的 definition。
 * 自动补齐 persona / skill-filesystem / tool-skill 行;id、展示名、order 改写。
 */
export function presetDefinitionOf(preset: NormalizedPackPreset, userId: number): Record<string, unknown> {
  const plugins = preset.plugins.map(cloneRow)
  if (preset.personaText !== undefined && !plugins.some(row => row.name === '@deepseek-ai/dsh-persona')) {
    plugins.push({
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: preset.personaText, suffix: '', complete: false, includeRuntimeContext: true },
    })
  }
  if (preset.skillDirs.length > 0) {
    const filesystem = plugins.find(row => row.name === '@deepseek-ai/dsh-skill-filesystem')
    if (filesystem !== undefined) {
      const config = filesystem.config ?? {}
      const existing = Array.isArray(config.customSkillDirs)
        ? config.customSkillDirs.filter((item): item is string => typeof item === 'string')
        : []
      const merged = [...existing]
      for (const dir of preset.skillDirs) if (!merged.includes(dir)) merged.push(dir)
      filesystem.config = { ...config, customSkillDirs: merged }
    } else {
      plugins.push({
        id: 'pack-skills',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { providerName: `pack-${userId}-${preset.slug}`, customSkillDirs: [...preset.skillDirs] },
      })
    }
    if (!plugins.some(row => row.name === '@deepseek-ai/dsh-tool-skill')) {
      plugins.push({ id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' })
    }
  }
  return {
    id: `${PERSONAL_PRESET_PREFIX}${userId}:${preset.slug}`,
    name: `个人 · ${preset.name}`,
    ...(preset.description === undefined ? {} : { description: preset.description }),
    order: Math.max(500, preset.order),
    plugins,
  }
}

/** 个人预设 id → 归属 userId(非个人预设返回 undefined)。 */
export function personalPresetOwner(presetId: string): number | undefined {
  if (!presetId.startsWith(PERSONAL_PRESET_PREFIX)) return undefined
  const rest = presetId.slice(PERSONAL_PRESET_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return undefined
  const raw = rest.slice(0, separator)
  if (!/^\d+$/u.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * 递归扫描配置值里是否出现**他人**的个人预设 id(默认预设设置面用)。
 * 只认完整 `user:<digits>:<slug>` 形态;深度上限 6,避免畸形载荷栈溢出。
 */
export function containsForeignPersonalPreset(value: unknown, userId: number, depth = 0): boolean {
  if (depth > 6) return false
  if (typeof value === 'string') {
    const owner = personalPresetOwner(value)
    return owner !== undefined && owner !== userId
  }
  if (Array.isArray(value)) return value.some(item => containsForeignPersonalPreset(item, userId, depth + 1))
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some(item => containsForeignPersonalPreset(item, userId, depth + 1))
  }
  return false
}

/** 技能目录名(状态展示用)。 */
export function skillDirName(dir: string): string {
  return basename(dir)
}
