/**
 * 租户产物服务(2026-11-30):把「会话 → 用户根/插件根 / 安装个人插件 / 我的插件列表」
 * 收成一个进程内服务面,供 @eterna/domain-expert 等 Tier1 插件结构化消费。
 *
 * 为什么需要:
 * - domain-expert 在根 ctx 注册工具,但 access 的 store/loader 不对外 provide;
 * - 预设 scope 是 isolate 的,预设内插件读不到 access 服务;
 * - Tier1 包之间不 import(tenant-scan/依赖门禁),只经 `ctx.provide` + 结构面。
 *
 * 身份口径与 install-tool.ts 完全一致:会话 id → users.db 归属 → 账号;无主会话
 * 一律 undefined(fail-closed)。写路径仍由 installPersonalPlugin 的目录钳制兜底。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AccessAuditEvent } from './audit.ts'
import type { TenantDeps } from './tenant.ts'
import { userRootFor } from './tenant.ts'
import { installPersonalPlugin, type UserPluginLoader } from './user-plugins.ts'

export interface TenantArtifactsPaths {
  readonly userRoot: string
  readonly pluginsRoot: string
}

export interface TenantArtifactsMountResult {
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

export interface TenantArtifactsRow {
  readonly pluginId: string
  readonly dir: string
  readonly enabled: boolean
  readonly mounted: boolean
  readonly tools: readonly string[]
  readonly presets?: readonly string[]
  readonly skills?: readonly string[]
  readonly mountError?: string
}

export interface TenantArtifactsService {
  pathsForSession(sessionId: string): TenantArtifactsPaths | undefined
  installForSession(sessionId: string, opts: { readonly dirName: string; readonly name?: string }): Promise<TenantArtifactsMountResult>
  listForSession(sessionId: string): readonly TenantArtifactsRow[] | undefined
}

interface ResolvedUser {
  readonly id: number
  readonly account: string
}

export function createTenantArtifacts(deps: {
  readonly tenantDeps: TenantDeps
  readonly loader: UserPluginLoader | undefined
  readonly audit: (event: AccessAuditEvent) => void
}): TenantArtifactsService {
  const userOf = (sessionId: string): ResolvedUser | undefined => {
    const userId = deps.tenantDeps.store.sessionOwner(sessionId)
    if (userId === undefined) return undefined
    const user = deps.tenantDeps.store.getUserById(userId)
    return user === undefined ? undefined : { id: user.id, account: user.account }
  }

  return {
    pathsForSession(sessionId) {
      const user = userOf(sessionId)
      if (user === undefined) return undefined
      const userRoot = userRootFor(deps.tenantDeps.tenantRoot, user.account, { guard: true })
      return { userRoot, pluginsRoot: join(userRoot, 'plugins') }
    },

    async installForSession(sessionId, opts) {
      const user = userOf(sessionId)
      if (user === undefined) {
        return { ok: false, error: '未能解析当前会话的登录账号(个人插件安装仅对登录用户开放)' }
      }
      if (!existsSync(join(userRootFor(deps.tenantDeps.tenantRoot, user.account, { guard: true }), 'plugins', opts.dirName))) {
        return { ok: false, error: `插件目录不存在:${opts.dirName}(先复制到你的 plugins 目录)` }
      }
      const outcome = await installPersonalPlugin(
        deps.tenantDeps,
        deps.loader,
        { userId: user.id, account: user.account },
        opts.name ?? opts.dirName,
        opts.dirName,
      )
      if (!outcome.ok) return { ok: false, error: outcome.error ?? '安装失败' }
      return {
        ok: true,
        ...(outcome.pluginId === undefined ? {} : { pluginId: outcome.pluginId }),
        ...(outcome.dir === undefined ? {} : { dir: outcome.dir }),
        ...(outcome.mount === undefined ? {} : { mount: outcome.mount }),
      }
    },

    listForSession(sessionId) {
      const user = userOf(sessionId)
      if (user === undefined) return undefined
      return deps.tenantDeps.store.userPluginsOfOwner(user.id).map((row) => {
        const state = deps.loader?.stateOf(row.pluginId)
        return {
          pluginId: row.pluginId,
          dir: row.dir,
          enabled: row.enabled,
          mounted: state?.mounted ?? false,
          tools: state?.tools ?? [],
          ...(state?.presets === undefined ? {} : { presets: state.presets }),
          ...(state?.skills === undefined ? {} : { skills: state.skills }),
          ...(state?.error === undefined ? {} : { mountError: state.error }),
        }
      })
    },
  }
}
