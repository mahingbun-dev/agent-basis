/**
 * 领域专家创建器的六个工具。
 *
 * 契约纪律(与 tasks/presence 同口径):
 * - zod `.strict()` 是唯一参数事实源;宿主 parameters 只是模型面投影;
 * - 返回值必须是可无损序列化的 JSON——**不要出现显式 undefined**(宿主会拒);
 * - 所有写路径经 access 产物服务给出的 userRoot/pluginsRoot 钳制。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { artifactsOf, sessionIdOf, type TenantArtifactRow, type TenantArtifactsFace, type TenantArtifactsPaths } from './paths.ts'
import { scaffoldPack } from './scaffold.ts'
import { DOMAIN_PACKS_DIR, MAX_WRITE_BYTES, SLUG_PATTERN } from './types.ts'
import { resolveInside, validatePackDir } from './validate.ts'

export const TOOL_NAMES = {
  init: 'domain_pack_init',
  write: 'domain_pack_write',
  read: 'domain_pack_read',
  validate: 'domain_pack_validate',
  install: 'domain_pack_install',
  list: 'domain_pack_list',
} as const

export interface ToolDeps {
  /** 宿主 ctx(用于 reflect.get('eternaTenantArtifacts'))。 */
  readonly ctx: unknown
}

interface CallerContext {
  readonly sessionId: string
  readonly paths: TenantArtifactsPaths
  readonly artifacts: TenantArtifactsFace
}

type Resolved = { readonly ok: true; readonly value: CallerContext } | { readonly ok: false; readonly error: string }

function resolveCaller(deps: ToolDeps, exec: { readonly agent?: unknown }): Resolved {
  const sessionId = sessionIdOf(exec.agent)
  if (sessionId === undefined) {
    return { ok: false, error: '未能定位当前会话(领域包工具仅对登录用户的会话开放)' }
  }
  const artifacts = artifactsOf(deps.ctx)
  if (artifacts === undefined) {
    return { ok: false, error: 'access 产物服务未就绪(eternaTenantArtifacts 缺席),请稍后重试或联系管理员' }
  }
  const paths = artifacts.pathsForSession(sessionId)
  if (paths === undefined) {
    return { ok: false, error: '未能解析当前会话的账号归属(会话可能尚未记账),请新建会话后重试' }
  }
  return { ok: true, value: { sessionId, paths, artifacts } }
}

function packDirOf(userRoot: string, slug: string): string | undefined {
  return SLUG_PATTERN.test(slug) ? join(userRoot, DOMAIN_PACKS_DIR, slug) : undefined
}

// ── zod → 宿主 ParameterSchemaSpec 投影(与 packages/tasks/src/tools/tool.ts 同形)──

interface JsonSchemaNode {
  type?: string
  description?: string
  default?: unknown
  enum?: readonly (string | number | boolean | null)[]
  const?: string | number | boolean | null
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: readonly string[]
  additionalProperties?: boolean
  anyOf?: readonly JsonSchemaNode[]
}

function valueSpec(node: JsonSchemaNode): Record<string, unknown> {
  if (node.anyOf) {
    const branches = node.anyOf.filter(branch => branch.type !== 'null')
    if (branches.length === 1 && node.anyOf.length === 2) {
      const merged: JsonSchemaNode = { ...branches[0] }
      if (node.description !== undefined) merged.description = node.description
      if (node.default !== undefined) merged.default = node.default
      return valueSpec(merged)
    }
    return { oneOf: node.anyOf.map(branch => valueSpec(branch)), ...(node.description ? { description: node.description } : {}) }
  }
  const shared = {
    ...(node.description ? { description: node.description } : {}),
    ...(node.default !== undefined ? { default: node.default } : {}),
  }
  switch (node.type) {
    case 'string': return { type: 'string', ...(node.enum ? { enum: node.enum } : {}), ...(node.const !== undefined ? { const: node.const } : {}), ...shared }
    case 'number': return { type: 'number', ...(node.enum ? { enum: node.enum } : {}), ...shared }
    case 'integer': return { type: 'integer', ...(node.enum ? { enum: node.enum } : {}), ...shared }
    case 'boolean': return { type: 'boolean', ...shared }
    case 'null': return { type: 'null', ...shared }
    case 'array': return { type: 'array', ...(node.items ? { items: valueSpec(node.items) } : {}), ...shared }
    case 'object': {
      const required = new Set(node.required ?? [])
      const additional = typeof node.additionalProperties === 'boolean' ? node.additionalProperties : true
      return {
        type: 'object',
        additionalProperties: additional,
        properties: Object.fromEntries(Object.entries(node.properties ?? {}).map(([name, child]) =>
          [name, { ...valueSpec(child), ...(required.has(name) ? { required: true } : {}) }])),
        ...shared,
      }
    }
    default: return { type: 'json', ...shared }
  }
}

function parameterSpec(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as JsonSchemaNode & { properties?: Record<string, JsonSchemaNode>; required?: readonly string[] }
  if (!json.properties) return { value: { ...valueSpec(json), required: true } }
  return Object.fromEntries(Object.entries(json.properties).map(([name, child]) =>
    [name, { ...valueSpec(child), ...(json.required?.includes(name) && child.default === undefined ? { required: true } : {}) }]))
}

interface ToolSpec<S extends z.ZodType> {
  readonly name: string
  readonly description: string
  readonly schema: S
  readonly execute: (
    args: z.infer<S>,
    exec: { readonly agent?: unknown; readonly signal: AbortSignal },
  ) => unknown
}

function toDshTool<S extends z.ZodType>(definition: ToolSpec<S>): ToolDefinition {
  return defineTool({
    name: definition.name,
    description: definition.description,
    parameters: parameterSpec(definition.schema) as never,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args: unknown, exec) => {
      const parsed = definition.schema.parse(args)
      return await definition.execute(parsed, { agent: exec.agent, signal: exec.signal }) as never
    },
  })
}

const slugSchema = z.string().regex(SLUG_PATTERN, 'slug 必须是小写字母数字与 -，≤32 字符')

/** 构造六个工具定义(由 plugin.ts 通过作用域工具源 include;可见性过滤在注册面)。 */
export function createDomainExpertTools(deps: ToolDeps): readonly ToolDefinition[] {
  const init = toDshTool({
    name: TOOL_NAMES.init,
    description:
      '创建领域专家插件包的骨架目录(创作区,不安装)。传入 slug/name/description 与可选的 purpose、interaction。'
      + '生成 package.json、index.js、persona.md、skills/<slug>-playbook/SKILL.md、README.md。'
      + '目录已存在即拒绝,不覆盖。生成后请通过访谈补齐 persona、技能与工具,再调用 domain_pack_validate。',
    schema: z.object({
      slug: slugSchema.describe('包目录名,也是个人插件目录名;小写 kebab-case'),
      name: z.string().min(1).max(40).describe('专家显示名,例如「法律顾问」'),
      description: z.string().min(1).max(240).describe('一句话说明这个专家解决什么问题'),
      purpose: z.string().max(2000).optional().describe('更完整的目标/受众说明,写入 persona 首段'),
      interaction: z.enum(['none', 'chat', 'ui']).default('none').describe('前端交互需求:不需要/仅对话/需要界面(个人包不支持界面,会记入 README 待管理员 bundle)'),
    }).strict(),
    execute: (args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const result = scaffoldPack(caller.value.paths.userRoot, args)
      if (!result.ok) return { ok: false, code: 'init-failed', message: result.error ?? '骨架生成失败' }
      return {
        ok: true,
        dir: result.dir ?? '',
        files: result.files ?? [],
        next: [
          '用 domain_pack_write 补 persona.md、skills/*/SKILL.md、index.js 与 package.json 的插件行',
          '调用 domain_pack_validate 直到零错误',
          '向用户复述能力与边界并取得明确同意后,再 domain_pack_install',
        ],
      }
    },
  })

  const write = toDshTool({
    name: TOOL_NAMES.write,
    description:
      '在领域包目录内写一个文本文件(覆盖写)。path 必须是包内相对路径;单次内容上限 200KB。'
      + '用于补齐 persona.md、skills/*/SKILL.md、index.js、README.md 与 package.json。',
    schema: z.object({
      slug: slugSchema,
      path: z.string().min(1).max(200).describe('包内相对路径,例如 persona.md 或 skills/legal-playbook/SKILL.md'),
      content: z.string().max(MAX_WRITE_BYTES).describe('文件全文(覆盖写)'),
    }).strict(),
    execute: (args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const packDir = packDirOf(caller.value.paths.userRoot, args.slug)
      if (packDir === undefined || !existsSync(packDir)) {
        return { ok: false, code: 'pack-missing', message: `包目录不存在:${args.slug}(先 domain_pack_init)` }
      }
      const target = resolveInside(packDir, args.path)
      if (target === undefined) return { ok: false, code: 'path-escape', message: 'path 必须位于包目录内且为相对路径' }
      const bytes = Buffer.byteLength(args.content, 'utf8')
      if (bytes > MAX_WRITE_BYTES) return { ok: false, code: 'too-large', message: `内容超过 ${MAX_WRITE_BYTES} 字节` }
      try {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeFileSync(target, args.content, { mode: 0o600 })
      } catch (error) {
        return { ok: false, code: 'write-failed', message: error instanceof Error ? error.message : String(error) }
      }
      return { ok: true, path: args.path, bytes }
    },
  })

  const read = toDshTool({
    name: TOOL_NAMES.read,
    description: '读取领域包内的一个文本文件(包内相对路径)。用于校验前复核内容。',
    schema: z.object({
      slug: slugSchema,
      path: z.string().min(1).max(200),
    }).strict(),
    execute: (args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const packDir = packDirOf(caller.value.paths.userRoot, args.slug)
      if (packDir === undefined) return { ok: false, code: 'pack-missing', message: 'slug 非法' }
      const target = resolveInside(packDir, args.path)
      if (target === undefined) return { ok: false, code: 'path-escape', message: 'path 必须位于包目录内' }
      try {
        const content = readFileSync(target, 'utf8')
        if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
          return { ok: false, code: 'too-large', message: `文件超过 ${MAX_WRITE_BYTES} 字节,请分段读取` }
        }
        return { ok: true, path: args.path, content }
      } catch (error) {
        return { ok: false, code: 'read-failed', message: error instanceof Error ? error.message : String(error) }
      }
    },
  })

  const validate = toDshTool({
    name: TOOL_NAMES.validate,
    description:
      '按《领域专家插件包规范 v1》校验包目录:manifest、预设、插件行、persona、技能 frontmatter、MCP 行与路径边界。'
      + '返回 {ok, issues[]} 与稳定错误码(PACK001–PACK009);安装前必须为零错误。',
    schema: z.object({ slug: slugSchema }).strict(),
    execute: (args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const packDir = packDirOf(caller.value.paths.userRoot, args.slug)
      if (packDir === undefined) return { ok: false, code: 'pack-missing', message: 'slug 非法' }
      const result = validatePackDir(packDir)
      return {
        ok: result.ok,
        issues: result.issues,
        presets: result.presets.map(preset => preset.id),
      }
    },
  })

  const install = toDshTool({
    name: TOOL_NAMES.install,
    description:
      '校验并安装领域包到当前用户的个人插件目录,登记并即时装载(免重启)。'
      + '安装前必须已向用户复述能力/边界并取得明确同意;目标目录已存在时需显式 overwrite=true。'
      + '安装后:我的插件出现该包,预设列表出现「个人 · <名称>」;停用/删除会注销预设,已用该预设的会话将无法恢复。',
    schema: z.object({
      slug: slugSchema,
      overwrite: z.boolean().default(false).describe('目标个人插件目录已存在时是否覆盖(仅用户在确认后明确要求时使用)'),
    }).strict(),
    execute: async (args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const packDir = packDirOf(caller.value.paths.userRoot, args.slug)
      if (packDir === undefined || !existsSync(packDir)) {
        return { ok: false, code: 'pack-missing', message: `包目录不存在:${args.slug}` }
      }
      const validation = validatePackDir(packDir)
      if (!validation.ok) {
        return { ok: false, code: 'validation-failed', message: '校验未通过,拒绝安装', issues: validation.issues }
      }
      const dest = join(caller.value.paths.pluginsRoot, args.slug)
      if (existsSync(dest) && !args.overwrite) {
        return {
          ok: false,
          code: 'dest-exists',
          message: `个人插件目录已存在:${dest}。确认覆盖请再次征得用户同意并传 overwrite=true`,
        }
      }
      try {
        if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
        mkdirSync(caller.value.paths.pluginsRoot, { recursive: true, mode: 0o700 })
        cpSync(packDir, dest, { recursive: true })
      } catch (error) {
        return { ok: false, code: 'copy-failed', message: error instanceof Error ? error.message : String(error) }
      }
      const result = await caller.value.artifacts.installForSession(caller.value.sessionId, { dirName: args.slug, name: args.slug })
      if (!result.ok) {
        return {
          ok: false,
          code: 'install-failed',
          message: result.error ?? '个人插件装载失败',
          ...(result.mount?.error === undefined ? {} : { mountError: result.mount.error }),
        }
      }
      return {
        ok: true,
        pluginId: result.pluginId ?? args.slug,
        dir: dest,
        presets: result.mount?.presets ?? [],
        tools: result.mount?.tools ?? [],
        skills: result.mount?.skills ?? [],
        warning: '停用或删除本包会注销个人预设;已用该预设创建的会话将无法恢复。',
      }
    },
  })

  const list = toDshTool({
    name: TOOL_NAMES.list,
    description: '列出当前用户的领域包创作区与已安装的个人插件(含预设/技能装载结果)。',
    schema: z.object({}).strict(),
    execute: (_args, exec) => {
      const caller = resolveCaller(deps, exec)
      if (!caller.ok) return { ok: false, code: 'no-session', message: caller.error }
      const root = join(caller.value.paths.userRoot, DOMAIN_PACKS_DIR)
      const packs: Array<{ slug: string; dir: string; presets: readonly string[] }> = []
      if (existsSync(root)) {
        try {
          for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            const dir = join(root, entry.name)
            if (!existsSync(join(dir, 'package.json'))) continue
            const result = validatePackDir(dir)
            packs.push({ slug: entry.name, dir, presets: result.presets.map(preset => preset.id) })
          }
        } catch {
          // 创作区不可读:返回空表,不抛。
        }
      }
      const rows: readonly TenantArtifactRow[] = caller.value.artifacts.listForSession(caller.value.sessionId) ?? []
      return { ok: true, packs, plugins: rows }
    },
  })

  return [init, write, read, validate, install, list]
}
