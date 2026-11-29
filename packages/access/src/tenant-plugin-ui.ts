/**
 * 个人/共享 UI 插件的浏览器接入面(2026-11-30)。
 *
 * 三件事:
 * 1. `listTenantUi`——给浏览器宿主下发「当前用户可见的 UI 插件」清单:本人 enabled
 *    个人行 + enabled 共享(转内置)行,按 pluginId 去重(共享版优先,与转内置后
 *    个人行退场口径一致);只列真的装载成功且带客户端半边的插件。
 * 2. `readTenantUiBundle`——按调用者归属现读客户端工件,改写注册键/业务 id 后
 *    作为 JS 返回。个人=仅属主;共享=任意登录用户;其余一律 404(不泄露存在性)。
 * 3. 归属鉴权在 access 的 webServer 路由层统一做(会话 cookie → 用户),本文件只
 *    接收已解析的 userId,不碰请求头。
 *
 * rev = 工件 sha256 前 12 位(tenant-plugin-client.ts)。列表每次现算,所以作者
 * 只改客户端文件时刷新页面即生效(宿主半边改动仍需重新安装,既有语义)。
 */
import { readFileSync } from 'node:fs'
import type { UserStore } from './store.ts'
import { rewriteClientHalf, tenantModuleId } from './tenant-plugin-client.ts'
import type { TenantPluginLayer } from './tenant-plugins.ts'

/** 宿主清单条目(浏览器按 moduleId 建 loader 条目)。 */
export interface TenantUiItem {
  readonly pluginId: string
  readonly moduleId: string
  readonly label: string
  readonly rev: string
  readonly url: string
  readonly shared: boolean
}

export interface TenantUiLoaderFace {
  uiOf(
    pluginId: string,
    layer?: TenantPluginLayer,
  ): { readonly clientPath: string; readonly rev: string; readonly layer: TenantPluginLayer } | undefined
}

export interface TenantUiStoreFace {
  readonly userPluginsOfOwner: UserStore['userPluginsOfOwner']
  readonly userPluginOwner: UserStore['userPluginOwner']
  readonly sharedPlugins: UserStore['sharedPlugins']
}

/** bundle 路由应答(JS 或状态码;状态码由路由层映射 HTTP 应答)。 */
export type TenantUiBundle =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly status: 403 | 404 }

const BUNDLE_PATH = '/access/api/my-plugins/client.js'

function bundleUrl(pluginId: string, rev: string): string {
  return `${BUNDLE_PATH}?plugin=${encodeURIComponent(pluginId)}&rev=${encodeURIComponent(rev)}`
}

/** 插件短名(pluginId 末段;仅展示)。 */
function labelOf(pluginId: string): string {
  const at = pluginId.lastIndexOf(':')
  return at >= 0 ? pluginId.slice(at + 1) : pluginId
}

/**
 * 当前用户可见的 UI 插件清单。
 * @param store - 插件记账面。
 * @param loader - 装载器(取客户端半边路径/rev;未挂载=不列)。
 * @param userId - 已登录用户。
 */
export function listTenantUi(store: TenantUiStoreFace, loader: TenantUiLoaderFace, userId: number): TenantUiItem[] {
  const items = new Map<string, TenantUiItem>()
  for (const row of store.userPluginsOfOwner(userId)) {
    if (!row.enabled) continue
    const ui = loader.uiOf(row.pluginId, 'personal')
    if (ui === undefined) continue
    items.set(row.pluginId, {
      pluginId: row.pluginId,
      moduleId: tenantModuleId(row.pluginId),
      label: labelOf(row.pluginId),
      rev: ui.rev,
      url: bundleUrl(row.pluginId, ui.rev),
      shared: false,
    })
  }
  for (const row of store.sharedPlugins()) {
    if (!row.enabled) continue
    const ui = loader.uiOf(row.pluginId, 'shared')
    if (ui === undefined) continue
    // 共享优先:转内置成功后个人副本即退场;万一声明期两行并存,只下发共享版。
    items.set(row.pluginId, {
      pluginId: row.pluginId,
      moduleId: tenantModuleId(row.pluginId),
      label: labelOf(row.pluginId),
      rev: ui.rev,
      url: bundleUrl(row.pluginId, ui.rev),
      shared: true,
    })
  }
  return [...items.values()]
}

/**
 * 读并改写一个 UI 插件的客户端工件。
 * @param store - 插件记账面(归属/启停判定)。
 * @param loader - 装载器(取挂载点与路径)。
 * @param pluginId - 目标插件。
 * @param userId - 已登录调用者。
 */
export function readTenantUiBundle(
  store: TenantUiStoreFace,
  loader: TenantUiLoaderFace,
  pluginId: string,
  userId: number,
): TenantUiBundle {
  const owner = store.userPluginOwner(pluginId)
  if (owner !== undefined && owner === userId) {
    const row = store.userPluginsOfOwner(userId).find(entry => entry.pluginId === pluginId && entry.enabled)
    const ui = row === undefined ? undefined : loader.uiOf(pluginId, 'personal')
    if (ui !== undefined) return { ok: true, body: readAndRewrite(ui.clientPath, pluginId) }
  }
  // 共享兜底:转内置后个人行停用,属主本人也走共享版(与 list 去重口径一致)。
  const shared = store.sharedPlugins().find(entry => entry.pluginId === pluginId && entry.enabled)
  if (shared === undefined) return { ok: false, status: 404 }
  const ui = loader.uiOf(pluginId, 'shared')
  if (ui === undefined) return { ok: false, status: 404 }
  return { ok: true, body: readAndRewrite(ui.clientPath, pluginId) }
}

function readAndRewrite(clientPath: string, pluginId: string): string {
  const code = readFileSync(clientPath, 'utf8')
  return rewriteClientHalf(code, { moduleId: tenantModuleId(pluginId), pluginId })
}
