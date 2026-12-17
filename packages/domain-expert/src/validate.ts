/**
 * 领域包静态校验(创作期反馈)。
 *
 * 安全权威在 packages/access/src/tenant-plugins.ts(装载前 fail-closed);
 * 本文件只帮创建器在安装前把问题说清楚,错误码与规范 §12 对齐。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  isControlPlanePlugin,
  MAX_PERSONA_BYTES,
  MAX_PLUGIN_ROWS,
  MAX_PRESETS,
  MAX_ROW_BYTES,
  SKILL_NAME_MAX,
  SKILL_NAME_PATTERN,
  SKILL_TEXT_MAX,
  SLUG_PATTERN,
  type PackManifest,
  type PackPluginRow,
  type PackPresetSpec,
  type ValidationIssue,
  type ValidationResult,
} from './types.ts'

/** 目标是否在目录内(相对路径为空或非 `..` 起头)。 */
export function withinDir(target: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 包内相对路径 → 绝对路径;越界返回 undefined。 */
export function resolveInside(packDir: string, relativePath: string): string | undefined {
  if (relativePath === '' || isAbsolute(relativePath)) return undefined
  const target = resolve(packDir, relativePath)
  return withinDir(target, packDir) ? target : undefined
}

interface SkillFrontmatter {
  readonly fields: ReadonlyMap<string, string>
  readonly error?: string
}

/** 解析 SKILL.md frontmatter(单行字段;不支持 `>`/`|` 与嵌套 metadata)。 */
export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const normalized = markdown.replace(/\r\n/gu, '\n')
  if (!normalized.startsWith('---\n')) return { fields: new Map(), error: '缺少 frontmatter(文件必须以 --- 开头)' }
  const end = normalized.indexOf('\n---', 4)
  if (end < 0) return { fields: new Map(), error: 'frontmatter 未闭合(缺少结束 ---)' }
  const body = normalized.slice(4, end)
  const fields = new Map<string, string>()
  for (const line of body.split('\n')) {
    if (line.trim() === '') continue
    if (/^\s/u.test(line)) return { fields, error: `frontmatter 不支持缩进/多行字段:${line.trim()}` }
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line)
    if (match === null) return { fields, error: `frontmatter 行格式非法:${line}` }
    const key = match[1] ?? ''
    let value = (match[2] ?? '').trim()
    if (value.startsWith('>') || value.startsWith('|')) return { fields, error: `frontmatter 字段 ${key} 不能使用多行标量` }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields.set(key, value)
  }
  return { fields }
}

function issue(code: string, path: string, message: string): ValidationIssue {
  return { code, path, message }
}

function readManifest(packDir: string, issues: ValidationIssue[]): PackManifest | undefined {
  const manifestPath = join(packDir, 'package.json')
  if (!existsSync(manifestPath)) {
    issues.push(issue('PACK001', 'package.json', '缺少 package.json'))
    return undefined
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    issues.push(issue('PACK001', 'package.json', `解析失败:${error instanceof Error ? error.message : String(error)}`))
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    issues.push(issue('PACK001', 'package.json', 'package.json 必须是对象'))
    return undefined
  }
  const record = raw as Record<string, unknown>
  const dsh = record.dsh
  if (typeof dsh === 'object' && dsh !== null) {
    const dshRecord = dsh as Record<string, unknown>
    if (dshRecord.client !== undefined) issues.push(issue('PACK003', 'dsh.client', '个人包不承载 UI 半边(dsh.client);需要界面请走管理员 bundle'))
    if (dshRecord.bundle !== undefined) issues.push(issue('PACK003', 'dsh.bundle', '个人包不承载 bundle(dsh.bundle);请走管理员 bundle 安装'))
  }
  if (typeof record.name !== 'string' || record.name.trim() === '') {
    issues.push(issue('PACK001', 'name', '缺少 package.json name'))
  }
  return record
}

function validateMain(packDir: string, manifest: PackManifest, issues: ValidationIssue[]): void {
  const main = typeof manifest.main === 'string' && manifest.main !== '' ? manifest.main : 'index.js'
  if (!/\.(js|mjs)$/u.test(main)) {
    issues.push(issue('PACK002', 'main', `main 必须指向 .js/.mjs 纯 JS 入口(当前:${main})`))
    return
  }
  const entry = resolveInside(packDir, main)
  if (entry === undefined || !existsSync(entry)) {
    issues.push(issue('PACK002', 'main', `入口文件不存在或越界:${main}`))
  }
}

function validatePersona(packDir: string, preset: PackPresetSpec, index: number, issues: ValidationIssue[]): void {
  if (preset.persona === undefined) return
  const personaPath = resolveInside(packDir, preset.persona)
  if (personaPath === undefined) {
    issues.push(issue('PACK008', `presets[${index}].persona`, 'persona 路径越出包目录'))
    return
  }
  if (!existsSync(personaPath)) {
    issues.push(issue('PACK006', `presets[${index}].persona`, `persona 文件不存在:${preset.persona}`))
    return
  }
  try {
    const text = readFileSync(personaPath, 'utf8')
    if (text.trim() === '') issues.push(issue('PACK006', `presets[${index}].persona`, 'persona 内容为空'))
    if (Buffer.byteLength(text, 'utf8') > MAX_PERSONA_BYTES) {
      issues.push(issue('PACK006', `presets[${index}].persona`, `persona 超过 ${MAX_PERSONA_BYTES} 字节`))
    }
  } catch (error) {
    issues.push(issue('PACK006', `presets[${index}].persona`, `persona 读取失败:${error instanceof Error ? error.message : String(error)}`))
  }
}

function validateSkillFile(skillDir: string, expectedName: string, path: string, issues: ValidationIssue[]): void {
  const skillPath = join(skillDir, 'SKILL.md')
  if (!existsSync(skillPath)) {
    issues.push(issue('PACK005', path, '技能目录缺少 SKILL.md'))
    return
  }
  let text: string
  try {
    text = readFileSync(skillPath, 'utf8')
  } catch (error) {
    issues.push(issue('PACK005', path, `SKILL.md 读取失败:${error instanceof Error ? error.message : String(error)}`))
    return
  }
  if (Buffer.byteLength(text, 'utf8') > 512 * 1024) issues.push(issue('PACK005', path, 'SKILL.md 超过 512KB'))
  const parsed = parseSkillFrontmatter(text)
  if (parsed.error !== undefined) {
    issues.push(issue('PACK005', path, parsed.error))
    return
  }
  const name = parsed.fields.get('name') ?? ''
  const description = parsed.fields.get('description') ?? ''
  if (!SKILL_NAME_PATTERN.test(name) || name.length > SKILL_NAME_MAX) {
    issues.push(issue('PACK005', path, `技能 name 非法:${JSON.stringify(name)}(须为 kebab-case,≤${SKILL_NAME_MAX} 字符)`))
  } else if (name !== expectedName) {
    issues.push(issue('PACK005', path, `技能 name(${name})必须等于目录名(${expectedName})`))
  }
  if (description.trim() === '') issues.push(issue('PACK005', path, '技能缺少 description'))
  if (description.length > SKILL_TEXT_MAX) issues.push(issue('PACK005', path, `技能 description 超过 ${SKILL_TEXT_MAX} 字符`))
}

function validateSkills(packDir: string, preset: PackPresetSpec, index: number, issues: ValidationIssue[]): void {
  const dirs = preset.skills ?? []
  for (const [skillIndex, dir] of dirs.entries()) {
    const skillRoot = resolveInside(packDir, dir)
    if (skillRoot === undefined) {
      issues.push(issue('PACK008', `presets[${index}].skills[${skillIndex}]`, '技能目录越出包目录'))
      continue
    }
    if (!existsSync(skillRoot) || !statSync(skillRoot).isDirectory()) {
      issues.push(issue('PACK005', `presets[${index}].skills[${skillIndex}]`, `技能目录不存在:${dir}`))
      continue
    }
    let children: string[]
    try {
      children = readdirSync(skillRoot, { withFileTypes: true })
        .filter(child => child.isDirectory() && !child.name.startsWith('.'))
        .map(child => child.name)
    } catch (error) {
      issues.push(issue('PACK005', `presets[${index}].skills[${skillIndex}]`, `技能目录读取失败:${error instanceof Error ? error.message : String(error)}`))
      continue
    }
    if (children.length === 0) {
      issues.push(issue('PACK005', `presets[${index}].skills[${skillIndex}]`, '技能目录为空'))
    }
    for (const child of children) {
      validateSkillFile(join(skillRoot, child), child, `${dir}/${child}/SKILL.md`, issues)
    }
  }
}

const SECRET_HEADER = /authorization|token|secret|api[-_]?key/iu

function containsTemplate(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('${')
  if (Array.isArray(value)) return value.some(containsTemplate)
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some(containsTemplate)
  }
  return false
}

function validateMcpRow(row: PackPluginRow, index: number, presetIndex: number, issues: ValidationIssue[]): void {
  if (row.name !== '@deepseek-ai/dsh-mcp-client') return
  const path = `presets[${presetIndex}].plugins[${index}]`
  const config = row.config
  if (config === undefined) {
    issues.push(issue('PACK007', path, 'MCP 行缺少 config'))
    return
  }
  // rc.2 mcp-client 的 expandTemplates/oauth 会解析宿主全局 credentials(跨账号共享):
  // 个人预设不承载凭据型 MCP(与 access/src/pack-presets.ts 装载守卫同口径)。
  if (config.expandTemplates !== undefined && config.expandTemplates !== false) {
    issues.push(issue('PACK007', `${path}.config.expandTemplates`, '个人预设 MCP 行不支持 expandTemplates(会解析宿主全局凭据，跨账号越权)；需要凭据请改用「个人 MCP」服务器'))
  }
  if (config.oauth !== undefined) {
    issues.push(issue('PACK007', `${path}.config.oauth`, '个人预设 MCP 行不支持 oauth(凭据记录由宿主全局共享)；需要凭据请改用「个人 MCP」服务器'))
  }
  if (containsTemplate(config)) {
    issues.push(issue('PACK007', `${path}.config`, '个人预设 MCP 行不允许 ${...} 模板(不解析宿主全局凭据)；需要凭据请改用「个人 MCP」服务器'))
  }
  const serverName = config.serverName
  if (typeof serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(serverName)) {
    issues.push(issue('PACK007', path, 'MCP serverName 缺失或非法(1–32 位字母数字/-/_)'))
  }
  const transport = config.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    issues.push(issue('PACK007', path, 'MCP transport 必须是 stdio 或 streamable-http'))
  } else if (transport === 'streamable-http') {
    const url = config.url
    if (typeof url !== 'string' || !/^https?:\/\//u.test(url)) {
      issues.push(issue('PACK007', path, 'HTTP MCP 缺少合法的 http(s) url'))
    }
  } else if (typeof config.command !== 'string' || config.command === '') {
    issues.push(issue('PACK007', path, 'stdio MCP 缺少 command'))
  }
  const headers = config.headers
  if (typeof headers === 'object' && headers !== null) {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        issues.push(issue('PACK007', path, `MCP header ${key} 必须是字符串`))
        continue
      }
      if (SECRET_HEADER.test(key) && !value.includes('${')) {
        issues.push(issue('PACK007', path, `MCP header ${key} 疑似明文凭据(个人预设 MCP 行不承载凭据;请改用「个人 MCP」服务器)`))
      }
    }
  }
}

function validatePresets(
  packDir: string,
  manifest: PackManifest,
  issues: ValidationIssue[],
): readonly PackPresetSpec[] {
  const presets = manifest.dsh?.presets
  if (!Array.isArray(presets) || presets.length === 0) {
    issues.push(issue('PACK003', 'dsh.presets', '至少需要一个预设声明(dsh.presets[])'))
    return []
  }
  if (presets.length > MAX_PRESETS) {
    issues.push(issue('PACK003', 'dsh.presets', `预设数量超过上限 ${MAX_PRESETS}`))
  }
  const seen = new Set<string>()
  const valid: PackPresetSpec[] = []
  for (const [index, raw] of presets.entries()) {
    const path = `dsh.presets[${index}]`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      issues.push(issue('PACK003', path, '预设必须是对象'))
      continue
    }
    const preset = raw as unknown as PackPresetSpec
    if (typeof preset.id !== 'string' || !SLUG_PATTERN.test(preset.id)) {
      issues.push(issue('PACK003', `${path}.id`, '预设 id 非法(小写字母数字与 -,≤32 字符)'))
    } else if (seen.has(preset.id)) {
      issues.push(issue('PACK003', `${path}.id`, `预设 id 重复:${preset.id}`))
    } else {
      seen.add(preset.id)
    }
    if (preset.name !== undefined && (typeof preset.name !== 'string' || preset.name.length > 40)) {
      issues.push(issue('PACK009', `${path}.name`, '预设名称超过 40 字符或类型非法'))
    }
    if (preset.description !== undefined && (typeof preset.description !== 'string' || preset.description.length > 240)) {
      issues.push(issue('PACK009', `${path}.description`, '预设描述超过 240 字符或类型非法'))
    }
    if (!Array.isArray(preset.plugins) || preset.plugins.length === 0) {
      issues.push(issue('PACK004', `${path}.plugins`, '预设必须至少有一行插件'))
      continue
    }
    if (preset.plugins.length > MAX_PLUGIN_ROWS) {
      issues.push(issue('PACK004', `${path}.plugins`, `插件行超过上限 ${MAX_PLUGIN_ROWS}`))
    }
    for (const [rowIndex, row] of preset.plugins.entries()) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) {
        issues.push(issue('PACK004', `${path}.plugins[${rowIndex}]`, '插件行必须是对象'))
        continue
      }
      const name = (row as PackPluginRow).name
      if (typeof name !== 'string' || name.trim() === '') {
        issues.push(issue('PACK004', `${path}.plugins[${rowIndex}]`, '插件行缺少 name'))
        continue
      }
      if (isControlPlanePlugin(name)) {
        issues.push(issue('PACK004', `${path}.plugins[${rowIndex}]`, `不允许引用宿主控制面插件:${name}`))
      }
      const config = (row as PackPluginRow).config
      if (config !== undefined && Buffer.byteLength(JSON.stringify(config), 'utf8') > MAX_ROW_BYTES) {
        issues.push(issue('PACK004', `${path}.plugins[${rowIndex}]`, `config 超过 ${MAX_ROW_BYTES} 字节`))
      }
      validateMcpRow(row as PackPluginRow, rowIndex, index, issues)
    }
    validatePersona(packDir, preset, index, issues)
    validateSkills(packDir, preset, index, issues)
    valid.push(preset)
  }
  return valid
}

/** 校验一个领域包目录;不抛异常(文件系统错误折成 issue)。 */
export function validatePackDir(packDir: string): ValidationResult {
  const issues: ValidationIssue[] = []
  if (!SLUG_PATTERN.test(packDir.split(/[\\/]/u).pop() ?? '')) {
    // 目录名不是 slug 时只提示,不阻断(安装时按插件目录名处理)。
    issues.push(issue('PACK009', '.', '包目录名建议使用 kebab-case slug(安装时作插件目录名)'))
  }
  if (!existsSync(packDir)) {
    issues.push(issue('PACK001', '.', `包目录不存在:${packDir}`))
    return { ok: false, issues, presets: [] }
  }
  const manifest = readManifest(packDir, issues)
  if (manifest === undefined) return { ok: false, issues, presets: [] }
  validateMain(packDir, manifest, issues)
  const presets = validatePresets(packDir, manifest, issues)
  return { ok: issues.length === 0, issues, manifest, presets }
}
