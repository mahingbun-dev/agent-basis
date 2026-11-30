/**
 * 个人/共享插件的客户端半边(2026-11-30):manifest `dsh.client` 解析、工件校验、
 * 运行期 id 改写。
 *
 * 背景:个人插件曾整体拒载 UI 半边(本文件所属改造解除)。UI 半边仍是 DSH 客户端
 * 闭包工厂工件(`window.__ModuleLoader__.load({ id, factory })`),但个人插件不在
 * profile/Loader 行里,浏览器拿不到图里的固定包名——所以工件里的 id 必须由宿主在
 * 服务时写入。契约用两个双引号字符串占位符:
 *
 *   id: "__ETERNA_TENANT_MODULE_ID__"     注册键(浏览器模块表 + loader 条目名)
 *   const PLUGIN_ID = "__ETERNA_TENANT_PLUGIN_ID__"   业务自引用(调自家数据面用)
 *
 * 个人/共享服务时改写为:
 *   moduleId = `eterna-tenant/<pluginId>`(pluginId=`user:<账号>:<名称>`,避免 `:`
 *              直接进 loader 名;浏览器侧 id 是普通字符串键,不需要是合法包名)
 *   pluginId = 原 pluginId
 * 市场发布时两者都改写为 `@eterna/<目录名>`(= 市场包名,静态 graph 的固定 id)。
 *
 * 缺 module 占位符 = 安装拒载(fail-closed):否则浏览器会以未注册 id 建条目,
 * 激活永久等待而看不出原因。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 工件里注册键的占位符(必须以双引号字符串字面量出现)。 */
export const TENANT_CLIENT_MODULE_TOKEN = '__ETERNA_TENANT_MODULE_ID__'
/** 工件里业务自引用(pluginId)的占位符;可选。 */
export const TENANT_CLIENT_PLUGIN_TOKEN = '__ETERNA_TENANT_PLUGIN_ID__'

/** 浏览器侧模块 id(loader 条目名 / 模块表键)。 */
export function tenantModuleId(pluginId: string): string {
  return `eterna-tenant/${pluginId}`
}

/** manifest `dsh.client` 的解析结果(个人层只消费这两个字段;其余原样入市场清单)。 */
export interface TenantClientDeclaration {
  /** 浏览器包清单(市场 validate 要求非空;个人层不强制——动态装载不走静态图)。 */
  readonly inject: readonly string[]
}

function stringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/**
 * 读 `dsh.client` 声明。
 * @param manifest - 解析后的 package.json。
 * @returns 未声明=undefined;非法=错误文案;合法=归一化声明。
 */
export function readClientDeclaration(manifest: Record<string, unknown>): TenantClientDeclaration | string | undefined {
  const dsh = typeof manifest.dsh === 'object' && manifest.dsh !== null
    ? manifest.dsh as Record<string, unknown>
    : undefined
  const client = dsh?.client
  if (client === undefined) return undefined
  if (typeof client !== 'object' || client === null) return 'dsh.client 必须是对象'
  const record = client as Record<string, unknown>
  if (record.platform !== 'web') return 'dsh.client.platform 必须是 "web"(浏览器半边)'
  if (record.inject !== undefined && !stringArray(record.inject)) return 'dsh.client.inject 必须是字符串数组'
  if (record.external !== undefined && !stringArray(record.external)) return 'dsh.client.external 必须是字符串数组'
  if (record.immediately !== undefined && typeof record.immediately !== 'boolean') return 'dsh.client.immediately 必须是布尔值'
  return { inject: record.inject === undefined ? [] : [...record.inject] }
}

/** `exports["./client"]` 的字符串或一层条件形态(与上游 clientExportOf 同口径)。 */
export function clientExportOf(manifest: Record<string, unknown>): string | undefined {
  const exportsField = manifest.exports
  if (typeof exportsField !== 'object' || exportsField === null) return undefined
  const entry = (exportsField as Record<string, unknown>)['./client']
  if (typeof entry === 'string') return entry
  if (typeof entry === 'object' && entry !== null) {
    const fallback = (entry as Record<string, unknown>).default
    if (typeof fallback === 'string') return fallback
  }
  return undefined
}

/** 客户端工件定位结果。 */
export interface TenantClientHalf {
  readonly clientPath: string
  /** sha256(前 12 位):列表 URL 的缓存击穿参数,不承担内容一致性判定。 */
  readonly rev: string
}

/** 路径必须落在插件目录内(绝对路径/`..` 逃逸一律拒)。 */
function withinDir(dir: string, target: string): boolean {
  const abs = resolve(dir, target)
  const rel = relative(dir, abs)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
}

/**
 * 校验并定位客户端工件。
 * @param dir - 插件目录。
 * @param manifest - 解析后的 package.json。
 * @returns 未声明=undefined;非法=错误文案;合法=路径与 rev。
 */
export function resolveClientHalf(dir: string, manifest: Record<string, unknown>): TenantClientHalf | undefined | string {
  const declaration = readClientDeclaration(manifest)
  if (typeof declaration === 'string') return declaration
  if (declaration === undefined) return undefined
  const exported = clientExportOf(manifest)
  if (exported === undefined) {
    return 'manifest 声明了 dsh.client 但缺 exports["./client"](指向构建好的 window.__ModuleLoader__ 工件)'
  }
  if (isAbsolute(exported) || !withinDir(dir, exported)) {
    return `exports["./client"] 必须指向插件目录内的相对路径(当前:${exported})`
  }
  const clientPath = resolve(dir, exported)
  if (!existsSync(clientPath) || !statSync(clientPath).isFile()) {
    return `客户端工件不存在:${exported}(先按 packages/brand/skills/dsh-doc/templates/personal-ui/ 的配方构建/编写)`
  }
  const code = readFileSync(clientPath, 'utf8')
  if (!code.includes(`"${TENANT_CLIENT_MODULE_TOKEN}"`) && !code.includes(`'${TENANT_CLIENT_MODULE_TOKEN}'`)) {
    return `客户端工件缺少注册键占位符 "${TENANT_CLIENT_MODULE_TOKEN}"(须写成 id: "${TENANT_CLIENT_MODULE_TOKEN}")`
  }
  if (code.trim() === '') return `客户端工件为空:${exported}`
  const rev = createHash('sha256').update(code).digest('hex').slice(0, 12)
  return { clientPath, rev }
}

/**
 * 把占位符写成运行期 id。只替换 `"token"` 形态(契约要求双引号字符串字面量),
 * 避免误伤注释/普通文本。
 * @param code - 工件文本。
 * @param ids - 运行期 moduleId(注册键)与 pluginId(业务自引用)。
 * @returns 改写后的文本。
 */
export function rewriteClientHalf(code: string, ids: { readonly moduleId: string; readonly pluginId: string }): string {
  const moduleLiteral = JSON.stringify(ids.moduleId)
  const pluginLiteral = JSON.stringify(ids.pluginId)
  return code
    .replaceAll(`"${TENANT_CLIENT_MODULE_TOKEN}"`, moduleLiteral)
    .replaceAll(`'${TENANT_CLIENT_MODULE_TOKEN}'`, moduleLiteral)
    .replaceAll(`"${TENANT_CLIENT_PLUGIN_TOKEN}"`, pluginLiteral)
    .replaceAll(`'${TENANT_CLIENT_PLUGIN_TOKEN}'`, pluginLiteral)
}
