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
import type { Dirent } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { ACCOUNT_NAME_PATTERN, safeAccountRoot } from './account-name.ts'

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
  /** 单次遍历同时统计 chown（迁移脚本合并 chownRecursive 与归一，开发 84 §2.1/m-15）。 */
  reportChown?: boolean
  /** `.tmp` 子树只 chown 不改模式（迁移脚本保持历史 chownRecursive 语义）。 */
  chownTmpSubtree?: boolean
}

export interface NormalizeWorkspaceResult {
  changed: boolean
}

export interface TreeChownStats {
  visited: number
  changed: number
  skipped: number
  errors: string[]
}

export interface NormalizeWorkspaceTreeResult {
  scanned: number
  changed: number
  skipped: number
  chown?: TreeChownStats
}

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
  return safeAccountRoot(root, account)
}

interface NormalizeRuntime {
  readonly lstat: (path: string) => StatsLike
  readonly chmod: (path: string, mode: number) => void
  readonly chown: (path: string, uid: number, gid: number) => void
  readonly log: (message: string) => void
}

function runtimeOf(opts: NormalizeWorkspaceOptions): NormalizeRuntime {
  return {
    lstat: opts.lstat ?? ((path: string): StatsLike => lstatSync(path)),
    chmod: opts.chmod ?? ((path: string, mode: number) => {
      chmodSync(path, mode)
    }),
    chown: opts.chown ?? ((path: string, uid: number, gid: number) => {
      chownSync(path, uid, gid)
    }),
    log: opts.log ?? (() => {}),
  }
}

interface EntryOutcome {
  readonly changed: boolean
  readonly chownChanged: boolean
}

/**
 * 对已 lstat 的条目应用权限/属主规则（单次遍历与单路径入口共用，避免重复 lstat）。
 * `applyMode=false` 时（`.tmp` 子树）只做属主归一。
 */
function normalizeWithStats(
  resolved: string,
  stats: StatsLike,
  opts: NormalizeWorkspaceOptions,
  runtime: NormalizeRuntime,
  tenantRoot: string,
  applyMode: boolean,
): EntryOutcome {
  if (isSymbolicLinkOf(stats)) return { changed: false, chownChanged: false }
  if (!isDirectoryOf(stats) && !isFileOf(stats)) return { changed: false, chownChanged: false }

  let changed = false
  if (applyMode) {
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
    const currentMode = stats.mode & 0o7777
    if (currentMode !== desiredMode) {
      try {
        runtime.chmod(resolved, desiredMode)
        changed = true
      } catch (error) {
        runtime.log(`workspace-permissions: chmod 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  let chownChanged = false
  if (opts.uid !== undefined && Number.isSafeInteger(opts.uid) && opts.uid > 0) {
    const gid = opts.gid !== undefined ? opts.gid : opts.uid
    if (stats.uid !== opts.uid || stats.gid !== gid) {
      try {
        runtime.chown(resolved, opts.uid, gid)
        changed = true
        chownChanged = true
      } catch (error) {
        runtime.log(`workspace-permissions: chown 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return { changed, chownChanged }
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
  const runtime = runtimeOf(opts)

  let stats: StatsLike
  try {
    stats = runtime.lstat(resolved)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      runtime.log(`workspace-permissions: lstat 失败 ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { changed: false }
  }
  if (isSymbolicLinkOf(stats)) return { changed: false }
  if (!isDirectoryOf(stats) && !isFileOf(stats)) return { changed: false }
  const outcome = normalizeWithStats(resolved, stats, opts, runtime, tenantRoot, true)
  return { changed: outcome.changed }
}

/**
 * 递归归一账号工作区（迁移/管理脚本用）。
 * 跳过符号链接；账号 `.tmp` 目录归一为 0700 后不向下递归（`chownTmpSubtree=true` 时
 * 仅对 `.tmp` 子树做属主归一，不改模式）；非账号路径 no-op。
 * `reportChown=true` 时同一次遍历同时输出 chown 统计（替代独立 chownRecursive）。
 */
export function normalizeWorkspaceTree(
  root: string,
  opts: NormalizeWorkspaceOptions = {},
): NormalizeWorkspaceTreeResult {
  const env = opts.env ?? process.env
  const stats: NormalizeWorkspaceTreeResult = { scanned: 0, changed: 0, skipped: 0 }
  const chownStats: TreeChownStats | undefined = opts.reportChown === true
    ? { visited: 0, changed: 0, skipped: 0, errors: [] }
    : undefined
  if (chownStats !== undefined) stats.chown = chownStats
  if (isDegraded(env)) return stats
  const tenantRoot = tenantRootOf(opts)
  if (!isInsideTenantWorkdir(root, tenantRoot)) return stats

  const runtime = runtimeOf(opts)
  const customReaddir = opts.readdir
  const log = runtime.log
  const accountRoot = accountRootOf(resolve(root), tenantRoot)
  const accountTmp = accountRoot ? resolve(accountRoot, '.tmp') : undefined
  const chownEnabled = opts.uid !== undefined && Number.isSafeInteger(opts.uid) && opts.uid > 0

  const readChildren = (dir: string, parentInsideTmp: boolean): Array<{ path: string; isSymlink: boolean }> => {
    try {
      if (customReaddir !== undefined) {
        const names = customReaddir(dir).slice().sort()
        return names.map(name => ({ path: join(dir, name), isSymlink: false }))
      }
      const entries: Dirent[] = readdirSync(dir, { withFileTypes: true })
      return entries
        .slice()
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(entry => ({ path: join(dir, entry.name), isSymlink: entry.isSymbolicLink() }))
    } catch (error) {
      const message = `workspace-permissions: readdir 失败 ${dir}: ${error instanceof Error ? error.message : String(error)}`
      log(message)
      if (parentInsideTmp && chownStats !== undefined) chownStats.errors.push(message)
      return []
    }
  }

  const visit = (target: string, insideTmp: boolean, knownSymlink: boolean): void => {
    const resolvedTarget = resolve(target)
    const inTmpSubtree = insideTmp || (accountTmp !== undefined && resolvedTarget === accountTmp)

    if (knownSymlink) {
      stats.scanned += 1
      stats.skipped += 1
      if (chownStats !== undefined) {
        chownStats.visited += 1
        chownStats.skipped += 1
      }
      return
    }

    let entryStats: StatsLike
    try {
      entryStats = runtime.lstat(resolvedTarget)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        const message = `workspace-permissions: lstat 失败 ${resolvedTarget}: ${error instanceof Error ? error.message : String(error)}`
        log(message)
        if (inTmpSubtree && chownStats !== undefined) chownStats.errors.push(message)
      }
      return
    }
    stats.scanned += 1
    if (chownStats !== undefined) chownStats.visited += 1
    if (isSymbolicLinkOf(entryStats)) {
      stats.skipped += 1
      if (chownStats !== undefined) chownStats.skipped += 1
      return
    }

    // `.tmp` 子树内只做属主归一（保持 chownRecursive 语义，不改用户临时文件模式）
    const applyMode = !(insideTmp && inTmpSubtree)
    const outcome = normalizeWithStats(resolvedTarget, entryStats, opts, runtime, tenantRoot, applyMode)
    if (outcome.changed) stats.changed += 1
    if (chownStats !== undefined && chownEnabled && outcome.chownChanged) chownStats.changed += 1

    if (!isDirectoryOf(entryStats)) return
    // 账号 `.tmp` 默认不向下递归；chownTmpSubtree=true 时只为 chown 下钻
    const isAccountTmpDir = accountTmp !== undefined && resolvedTarget === accountTmp
    const insideTmpForChildren = insideTmp || isAccountTmpDir
    if (isAccountTmpDir && opts.chownTmpSubtree !== true) return

    for (const child of readChildren(resolvedTarget, insideTmpForChildren)) {
      visit(child.path, insideTmpForChildren, child.isSymlink)
    }
  }

  visit(resolve(root), false, false)
  return stats
}
