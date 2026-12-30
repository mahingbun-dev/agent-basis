/**
 * 工作区权限/属主归一（P0-1；设计 83 / 开发 84 §2.4）。
 *
 * 规则：
 * - 仅作用于 `<tenantRoot>/<合法账号名>/...`（账号可尚未存在）；其它路径一律不动；
 * - 账号根目录 0700；账号 `.tmp` 目录保持 0700（白名单例外）；其余目录 0755；
 * - 文件有可执行位（mode & 0111）→ 0755，否则 0644；
 * - 符号链接不动（lstat 判定），不 chown；
 * - 降级模式（`ETERNA_DEGRADED_MODE=1`）或基线未满足时整体 no-op；
 * - 错误记日志不抛出（文件不存在容错），返回 `{changed}` 供统计。
 */
import { chmodSync, chownSync, lstatSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'

interface StatsLike {
  mode: number
  uid?: number
  gid?: number
  isSymbolicLink?: () => boolean
  isDirectory?: () => boolean
  isFile?: () => boolean
}

export interface NormalizeWorkspaceOptions {
  tenantRoot?: string
  uid?: number
  gid?: number
  env?: Record<string, string | undefined>
  lstat?: (path: string) => StatsLike
  chmod?: (path: string, mode: number) => void
  chown?: (path: string, uid: number, gid: number) => void
  readdir?: (path: string) => string[]
  log?: (message: string) => void
}

export interface NormalizeWorkspaceResult {
  changed: boolean
}

export interface NormalizeWorkspaceTreeResult {
  scanned: number
  changed: number
  skipped: number
}

const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9_.-]{2,32}$/

function tenantRootOf(opts: NormalizeWorkspaceOptions): string {
  if (opts.tenantRoot) return resolve(opts.tenantRoot)
  const env = opts.env ?? process.env
  if (env['ETERNA_TENANT_ROOT']) return resolve(env['ETERNA_TENANT_ROOT'])
  return resolve(env['DSH_HOME'] ?? process.cwd(), 'workspaces')
}

function isDegraded(env: Record<string, string | undefined>): boolean {
  return env['ETERNA_DEGRADED_MODE'] === '1'
}

function isSymbolicLinkOf(stats: StatsLike): boolean {
  if (typeof stats.isSymbolicLink === 'function') return stats.isSymbolicLink()
  return (stats.mode & 0o170000) === 0o120000
}

function isDirectoryOf(stats: StatsLike): boolean {
  if (typeof stats.isDirectory === 'function') return stats.isDirectory()
  return (stats.mode & 0o170000) === 0o040000
}

function isFileOf(stats: StatsLike): boolean {
  if (typeof stats.isFile === 'function') return stats.isFile()
  return (stats.mode & 0o170000) === 0o100000
}

/**
 * 判断绝对路径是否位于 `<tenantRoot>/<合法账号名>` 之下。
 * 拒绝含 `..` 段的原始路径，避免 `<tenantRoot>/A/../B/x` 逃逸到其它账号。
 */
export function isInsideTenantWorkdir(absPath: string, tenantRoot: string): boolean {
  if (typeof absPath !== 'string' || typeof tenantRoot !== 'string') return false
  if (absPath.includes('\0') || tenantRoot.includes('\0')) return false
  if (!isAbsolute(absPath) || !isAbsolute(tenantRoot)) return false
  const rawSegments = absPath.split(/[\\/]/u)
  if (rawSegments.includes('..')) return false
  const root = resolve(tenantRoot)
  const resolved = resolve(absPath)
  if (resolved === root) return false
  const prefix = root.endsWith(sep) ? root : root + sep
  if (!resolved.startsWith(prefix)) return false
  const rest = resolved.slice(prefix.length)
  if (rest.length === 0) return false
  const account = rest.split(sep)[0] ?? ''
  if (account.length === 0 || account === '.' || account === '..') return false
  return ACCOUNT_NAME_PATTERN.test(account)
}

function accountRootOf(absPath: string, tenantRoot: string): string | undefined {
  const root = resolve(tenantRoot)
  const resolved = resolve(absPath)
  const prefix = root.endsWith(sep) ? root : root + sep
  if (!resolved.startsWith(prefix)) return undefined
  const account = resolved.slice(prefix.length).split(sep)[0]
  if (!account) return undefined
  return join(root, account)
}

/**
 * 归一单个路径。降级模式、非工作区路径、符号链接、不存在路径均返回 `{changed:false}`。
 */
export function normalizeWorkspaceEntry(
  absPath: string,
  opts: NormalizeWorkspaceOptions = {},
): NormalizeWorkspaceResult {
  const env = opts.env ?? process.env
  if (isDegraded(env)) return { changed: false }
  const tenantRoot = tenantRootOf(opts)
  if (!isInsideTenantWorkdir(absPath, tenantRoot)) return { changed: false }

  const resolved = resolve(absPath)
  const lstat = opts.lstat ?? ((path: string): StatsLike => lstatSync(path))
  const chmod = opts.chmod ?? ((path: string, mode: number) => {
    chmodSync(path, mode)
  })
  const chown = opts.chown ?? ((path: string, uid: number, gid: number) => {
    chownSync(path, uid, gid)
  })
  const log = opts.log ?? (() => {})

  let stats: StatsLike
  try {
    stats = lstat(resolved)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      log(`workspace-permissions: lstat 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { changed: false }
  }
  if (isSymbolicLinkOf(stats)) return { changed: false }
  if (!isDirectoryOf(stats) && !isFileOf(stats)) return { changed: false }

  const accountRoot = accountRootOf(resolved, tenantRoot)
  const isAccountRoot = accountRoot !== undefined && resolve(accountRoot) === resolved
  const isAccountTmp = accountRoot !== undefined && resolve(accountRoot, '.tmp') === resolved
  let desiredMode: number
  if (isDirectoryOf(stats)) {
    if (isAccountRoot || isAccountTmp) desiredMode = 0o700
    else desiredMode = 0o755
  } else {
    desiredMode = (stats.mode & 0o111) !== 0 ? 0o755 : 0o644
  }

  let changed = false
  const currentMode = stats.mode & 0o7777
  if (currentMode !== desiredMode) {
    try {
      chmod(resolved, desiredMode)
      changed = true
    } catch (error) {
      log(`workspace-permissions: chmod 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (opts.uid !== undefined && Number.isSafeInteger(opts.uid) && opts.uid > 0) {
    const gid = opts.gid !== undefined ? opts.gid : opts.uid
    if (stats.uid !== opts.uid || stats.gid !== gid) {
      try {
        chown(resolved, opts.uid, gid)
        changed = true
      } catch (error) {
        log(`workspace-permissions: chown 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return { changed }
}

/**
 * 递归归一账号工作区（迁移/管理脚本用）。
 * 跳过符号链接；账号 `.tmp` 目录归一为 0700 后不向下递归；非账号路径 no-op。
 */
export function normalizeWorkspaceTree(
  root: string,
  opts: NormalizeWorkspaceOptions = {},
): NormalizeWorkspaceTreeResult {
  const env = opts.env ?? process.env
  const stats: NormalizeWorkspaceTreeResult = { scanned: 0, changed: 0, skipped: 0 }
  if (isDegraded(env)) return stats
  const tenantRoot = tenantRootOf(opts)
  if (!isInsideTenantWorkdir(root, tenantRoot)) return stats

  const lstat = opts.lstat ?? ((path: string): StatsLike => lstatSync(path))
  const readdir = opts.readdir ?? ((path: string) => readdirSync(path))
  const log = opts.log ?? (() => {})
  const accountRoot = accountRootOf(resolve(root), tenantRoot)
  const accountTmp = accountRoot ? resolve(accountRoot, '.tmp') : undefined

  const visit = (target: string, isRoot: boolean): void => {
    let entryStats: StatsLike
    try {
      entryStats = lstat(resolve(target))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        log(`workspace-permissions: lstat 失败 ${target}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    stats.scanned += 1
    if (isSymbolicLinkOf(entryStats)) {
      stats.skipped += 1
      return
    }
    const result = normalizeWorkspaceEntry(target, opts)
    if (result.changed) stats.changed += 1
    if (!isDirectoryOf(entryStats)) return
    const resolvedTarget = resolve(target)
    if (!isRoot && accountTmp !== undefined && resolvedTarget === accountTmp) return
    if (isRoot && accountTmp !== undefined && resolvedTarget === accountTmp) return
    let children: string[]
    try {
      children = readdir(resolvedTarget)
    } catch (error) {
      log(`workspace-permissions: readdir 失败 ${target}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const child of [...children].sort()) {
      visit(join(resolvedTarget, child), false)
    }
  }

  visit(resolve(root), true)
  return stats
}
