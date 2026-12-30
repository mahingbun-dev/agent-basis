/**
 * 工作区权限/属主归一（P0-1；设计 83 / 开发 84 §2.4；PR #263 第三轮复盘 B-1/M-2/m-5）。
 *
 * 规则：
 * - 仅作用于 `<tenantRoot>/<合法账号名>/...`（账号可尚未存在）；其它路径一律不动；
 * - 账号根目录 0700；账号 `.tmp` 目录保持 0700；其余目录 0755；
 * - 文件有可执行位（mode & 0111）→ 0755，否则 0644；
 * - 符号链接不动、不跟随、不 chown；
 * - 降级模式（`ETERNA_DEGRADED_MODE=1`）整体 no-op；
 * - 错误记日志不抛出（文件不存在容错），返回 `{changed}` 供统计。
 *
 * B-1 安全模型（与 workspace-files-fs.ts 同源）：
 * - 归一不再基于路径做 root chmod/chown。从规范 tenantRoot 句柄逐段
 *   `open(O_DIRECTORY|O_NOFOLLOW)` 打开中间目录，末级 `open(O_NOFOLLOW|O_NONBLOCK)` 打开
 *   目标，一律对打开的 fd 执行 `fstat/fchmod/fchown`。中间目录被替换成符号链接时
 *   open 报 ELOOP/ENOTDIR，立即停止且不触碰链接目标。
 * - Linux（有 `/proc/self/fd`）：子项经 `/proc/self/fd/<fd>/<name>` 访问，由内核按已打开
 *   目录解析；打开后用 `realpath('/proc/self/fd/<fd>')` 复核真实路径等于期望逻辑路径。
 * - 非 Linux（macOS 开发/单测无 `/proc/self/fd`，且 `/dev/fd` 不可遍历）：每次打开前复核
 *   父目录 realpath + lstat（非符号链接、dev/ino 一致），打开后比对 fstat 与 lstat 的
 *   dev/ino 并再次复核并检查 realpath；残余窗口与 workspace-files-fs.ts 同口径。
 * - tenantRoot 本身允许是符号链接（M-2）：统一先规范化为 realpath（已存在前缀逐级回退，
 *   未存在尾段拼接），包含性判断与遍历均基于规范根。
 */
import {
  closeSync,
  constants as FS,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ACCOUNT_NAME_PATTERN } from './account-name.ts'

export interface NormalizeWorkspaceOptions {
  tenantRoot?: string
  uid?: number
  gid?: number
  env?: Record<string, string | undefined>
  log?: (message: string) => void
  /** 单次遍历同时统计 chown（迁移脚本合并 chownRecursive 与归一，开发 84 §2.1/m-15）。 */
  reportChown?: boolean
  /** `.tmp` 子树只 chown 不改模式（迁移脚本保持历史 chownRecursive 语义）。 */
  chownTmpSubtree?: boolean
  /** 仅做属主归一，不应用任何 0644/0755/0700 模式（opt-out 仅 chown 选项）。 */
  chownOnly?: boolean
  /** 仅对账号根与 `.tmp` 应用 0700（其余条目不改模式；迁移脚本 opt-out 保持历史语义）。 */
  rootAndTmpModesOnly?: boolean
  /** 归一目标时同时归一沿途已打开的祖先目录（账号根~父目录）。 */
  includeAncestors?: boolean
  /** 只统计将发生的变更，不实际 fchmod/fchown（迁移脚本 --dry-run）。 */
  dryRun?: boolean
  /** 测试注入：覆盖句柄 fchmod。 */
  fchmod?: (fd: number, mode: number, path: string) => void
  /** 测试注入：覆盖句柄 fchown。 */
  fchown?: (fd: number, uid: number, gid: number, path: string) => void
  /** 测试注入：在每次 open 系统调用前触发（可模拟中间目录被替换为符号链接的竞态）。 */
  beforeOpen?: (event: 'open-root' | 'open-child', path: string) => void
  /** 测试注入：自定义目录项列举（按名称返回，排序由实现负责）。 */
  readdir?: (path: string) => string[]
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

export interface TreeModeOutcome {
  /** 期望模式（账号根/.tmp 为 0700）。 */
  mode: number
  changed: boolean
  error?: string
}

export interface NormalizeWorkspaceTreeResult {
  scanned: number
  changed: number
  skipped: number
  chown?: TreeChownStats
  /** `rootAndTmpModesOnly=true` 时账号根的模式处理结果（迁移脚本 rootMode）。 */
  rootMode?: TreeModeOutcome
  /** `rootAndTmpModesOnly=true` 时 `.tmp` 的模式处理结果（迁移脚本 tmpMode）。 */
  tmpMode?: TreeModeOutcome
}

export interface ResolvedTenantPath {
  /** 规范化后的 tenantRoot（realpath 最长已存在前缀）。 */
  readonly tenantRoot: string
  /** 映射到规范 tenantRoot 下的绝对路径（不跟随目标内部符号链接）。 */
  readonly absPath: string
  readonly account: string
  readonly accountRoot: string
  /** 相对规范 tenantRoot 的路径段（首段为账号名）。 */
  readonly relativeSegments: readonly string[]
}

type WalkFailureKind = 'missing' | 'symlink' | 'not-directory' | 'special' | 'io'

class WalkError extends Error {
  readonly kind: WalkFailureKind
  readonly code: string | undefined

  constructor(kind: WalkFailureKind, message: string, code?: string) {
    super(message)
    this.name = 'WalkError'
    this.kind = kind
    this.code = code
  }
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isDegraded(env: Record<string, string | undefined>): boolean {
  return env['ETERNA_DEGRADED_MODE'] === '1'
}

function tenantRootOf(opts: NormalizeWorkspaceOptions): string {
  if (opts.tenantRoot) return resolve(opts.tenantRoot)
  const env = opts.env ?? process.env
  if (env['ETERNA_TENANT_ROOT']) return resolve(env['ETERNA_TENANT_ROOT'])
  return resolve(env['DSH_HOME'] ?? process.cwd(), 'workspaces')
}

function hasRawParentSegment(path: string): boolean {
  return path.split(/[\\/]/u).some(segment => segment === '..')
}

/**
 * 规范化路径：对最长已存在前缀做 realpath（解析符号链接），尚未存在的尾段原样拼接。
 * 其它错误（无权限等）回退词法 resolve，避免错误扩大或吞掉原始判断。
 */
export function canonicalizeFsPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) return ''
  let lexical: string
  try {
    lexical = resolve(path)
  } catch {
    return ''
  }
  let current = lexical
  const tail: string[] = []
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse())
    } catch (error) {
      const code = errnoCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return lexical
      const parent = dirname(current)
      if (parent === current) return lexical
      tail.push(basename(current))
      current = parent
    }
  }
  return lexical
}

/** M-2：tenantRoot 可能本身是符号链接，统一解析为规范根。 */
export function canonicalizeTenantRoot(tenantRoot: string): string {
  return canonicalizeFsPath(tenantRoot)
}

/**
 * 将绝对路径映射到规范 tenantRoot 下并校验账号名。
 * 拒绝 NUL、相对路径、原始 `..` 段、tenantRoot 自身、非法账号名；不 realpath 目标内部
 * 符号链接（交给 fd 遍历 O_NOFOLLOW 拒绝）。
 */
export function resolveTenantPath(absPath: string, tenantRoot: string): ResolvedTenantPath | undefined {
  if (typeof absPath !== 'string' || typeof tenantRoot !== 'string') return undefined
  if (absPath.length === 0 || tenantRoot.length === 0) return undefined
  if (absPath.includes('\0') || tenantRoot.includes('\0')) return undefined
  if (!isAbsolute(absPath) || !isAbsolute(tenantRoot)) return undefined
  if (hasRawParentSegment(absPath)) return undefined
  const lexicalRoot = resolve(tenantRoot)
  const canonicalRoot = canonicalizeFsPath(lexicalRoot)
  if (canonicalRoot.length === 0) return undefined
  const candidate = resolve(absPath)
  const relativeOf = (base: string): string | undefined => {
    if (candidate === base) return undefined
    const prefix = base.endsWith(sep) ? base : base + sep
    if (!candidate.startsWith(prefix)) return undefined
    return candidate.slice(prefix.length)
  }
  let relative = relativeOf(canonicalRoot)
  if (relative === undefined && lexicalRoot !== canonicalRoot) relative = relativeOf(lexicalRoot)
  if (relative === undefined) return undefined
  const segments = relative.split(sep).filter(segment => segment.length > 0)
  if (segments.length === 0) return undefined
  const account = segments[0] ?? ''
  if (account.length === 0 || !ACCOUNT_NAME_PATTERN.test(account)) return undefined
  const mapped = join(canonicalRoot, ...segments)
  return {
    tenantRoot: canonicalRoot,
    absPath: mapped,
    account,
    accountRoot: join(canonicalRoot, account),
    relativeSegments: segments,
  }
}

/**
 * 判断绝对路径是否位于 `<tenantRoot>/<合法账号名>` 之下。
 * 拒绝含 `..` 段的原始路径，避免 `<tenantRoot>/A/../B/x` 逃逸到其它账号；
 * tenantRoot 为符号链接时用规范根判定（兼容别名与规范路径输入）。
 */
export function isInsideTenantWorkdir(absPath: string, tenantRoot: string): boolean {
  return resolveTenantPath(absPath, tenantRoot) !== undefined
}

const IS_LINUX = process.platform === 'linux'
const O_NOFOLLOW = FS.O_NOFOLLOW
const O_DIRECTORY = FS.O_DIRECTORY
const O_NONBLOCK = FS.O_NONBLOCK
const O_CLOEXEC = (FS as typeof FS & { readonly O_CLOEXEC?: number }).O_CLOEXEC ?? 0
const DIR_FLAGS = FS.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
const ENTRY_FLAGS = FS.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC

interface FsHandle {
  readonly fd: number
  readonly path: string
  readonly accessPath: string
  readonly stats: Stats
  close(): void
}

function makeHandle(fd: number, path: string, accessPath: string, stats: Stats): FsHandle {
  let closed = false
  return {
    fd,
    path,
    accessPath,
    stats,
    close(): void {
      if (closed) return
      closed = true
      try {
        closeSync(fd)
      } catch {
        // 清理失败不覆盖主流程结果。
      }
    },
  }
}

function procFdPath(fd: number): string {
  return `/proc/self/fd/${String(fd)}`
}

function joinAccess(base: string, name: string): string {
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`
}

function validateChildName(name: string): void {
  if (
    name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\0')
  ) {
    throw new WalkError('io', `非法路径段 ${name}`)
  }
}

function mapPathError(kind: 'lstat' | 'open', path: string, error: unknown): WalkError {
  if (error instanceof WalkError) return error
  const code = errnoCode(error)
  const message = errorMessage(error)
  if (code === 'ENOENT') return new WalkError('missing', `不存在 ${path}`, code)
  if (code === 'ELOOP') return new WalkError('symlink', `路径是符号链接 ${path}`, code)
  if (code === 'ENOTDIR') {
    if (kind === 'lstat') return new WalkError('not-directory', `不是目录 ${path}`, code)
    return new WalkError('not-directory', `不是目录 ${path}`, code)
  }
  return new WalkError('io', `${kind} 失败 ${path}: ${message}`, code)
}

function verifyHandle(handle: FsHandle): void {
  if (handle.path === '') throw new WalkError('symlink', '目录句柄路径缺失')
  if (IS_LINUX) {
    let real: string
    try {
      real = realpathSync(handle.accessPath)
    } catch (error) {
      throw new WalkError('symlink', `目录句柄校验失败 ${handle.path}: ${errorMessage(error)}`, errnoCode(error))
    }
    if (real !== handle.path) {
      throw new WalkError('symlink', `目录句柄路径已被替换 ${handle.path} -> ${real}`)
    }
    return
  }
  let info: Stats
  let real: string
  try {
    info = lstatSync(handle.path)
    real = realpathSync(handle.path)
  } catch (error) {
    throw new WalkError('symlink', `目录句柄校验失败 ${handle.path}: ${errorMessage(error)}`, errnoCode(error))
  }
  if (
    info.isSymbolicLink() || !info.isDirectory()
    || info.dev !== handle.stats.dev || info.ino !== handle.stats.ino
    || real !== handle.path
  ) {
    throw new WalkError('symlink', `目录句柄路径已被替换 ${handle.path}`)
  }
}

function openRootDir(canonicalRoot: string, opts: NormalizeWorkspaceOptions): FsHandle {
  try {
    opts.beforeOpen?.('open-root', canonicalRoot)
  } catch (error) {
    throw mapPathError('open', canonicalRoot, error)
  }
  let fd: number
  try {
    fd = openSync(canonicalRoot, DIR_FLAGS)
  } catch (error) {
    throw mapPathError('open', canonicalRoot, error)
  }
  let stats: Stats
  try {
    stats = fstatSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw mapPathError('lstat', canonicalRoot, error)
  }
  if (!stats.isDirectory()) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw new WalkError('not-directory', `不是目录 ${canonicalRoot}`)
  }
  try {
    if (IS_LINUX) {
      const real = realpathSync(procFdPath(fd))
      if (real !== canonicalRoot) throw new WalkError('symlink', `目录路径已被替换 ${canonicalRoot} -> ${real}`)
    } else {
      const info = lstatSync(canonicalRoot)
      const real = realpathSync(canonicalRoot)
      if (
        info.isSymbolicLink() || !info.isDirectory()
        || info.dev !== stats.dev || info.ino !== stats.ino || real !== canonicalRoot
      ) {
        throw new WalkError('symlink', `目录路径已被替换 ${canonicalRoot}`)
      }
    }
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw mapPathError('open', canonicalRoot, error)
  }
  return makeHandle(fd, canonicalRoot, IS_LINUX ? procFdPath(fd) : canonicalRoot, stats)
}

function lstatChild(parent: FsHandle, name: string): Stats {
  validateChildName(name)
  verifyHandle(parent)
  const childPath = join(parent.path, name)
  try {
    if (IS_LINUX) return lstatSync(joinAccess(parent.accessPath, name))
    const info = lstatSync(childPath)
    verifyHandle(parent)
    return info
  } catch (error) {
    throw mapPathError('lstat', childPath, error)
  }
}

function openChildEntry(parent: FsHandle, name: string, wantDir: boolean, opts: NormalizeWorkspaceOptions): FsHandle {
  validateChildName(name)
  verifyHandle(parent)
  const logicalPath = join(parent.path, name)
  let info: Stats
  try {
    info = lstatChild(parent, name)
  } catch (error) {
    throw mapPathError('lstat', logicalPath, error)
  }
  if (info.isSymbolicLink()) throw new WalkError('symlink', `跳过符号链接 ${logicalPath}`)
  if (wantDir && !info.isDirectory()) throw new WalkError('not-directory', `不是目录 ${logicalPath}`)
  if (!wantDir && !info.isDirectory() && !info.isFile()) throw new WalkError('special', `跳过非普通文件 ${logicalPath}`)
  try {
    opts.beforeOpen?.('open-child', logicalPath)
  } catch (error) {
    throw mapPathError('open', logicalPath, error)
  }
  verifyHandle(parent)
  const childAccess = IS_LINUX ? joinAccess(parent.accessPath, name) : logicalPath
  let fd: number
  try {
    fd = openSync(childAccess, wantDir ? DIR_FLAGS : ENTRY_FLAGS)
  } catch (error) {
    const mapped = mapPathError('open', logicalPath, error)
    // Linux/macOS 对 O_DIRECTORY|O_NOFOLLOW 打开符号链接可能返回 ENOTDIR 而非 ELOOP；
    // 复检一次 lstat 将竞态替换准确归类为 symlink（B-1：跳过并记日志，绝不跟随）。
    if (mapped.kind === 'not-directory') {
      let current: Stats | undefined
      try { current = lstatChild(parent, name) } catch { /* 保持原错误 */ }
      if (current?.isSymbolicLink()) {
        throw new WalkError('symlink', `跳过符号链接 ${logicalPath}`, mapped.code)
      }
      if (current !== undefined && wantDir && !current.isDirectory()) {
        throw new WalkError('not-directory', `不是目录 ${logicalPath}`, mapped.code)
      }
    }
    throw mapped
  }
  let stats: Stats
  try {
    stats = fstatSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw mapPathError('lstat', logicalPath, error)
  }
  try {
    if (wantDir && !stats.isDirectory()) throw new WalkError('not-directory', `不是目录 ${logicalPath}`)
    if (!wantDir && !stats.isDirectory() && !stats.isFile()) throw new WalkError('special', `跳过非普通文件 ${logicalPath}`)
    if (IS_LINUX) {
      const real = realpathSync(procFdPath(fd))
      if (real !== logicalPath) throw new WalkError('symlink', `路径已被替换 ${logicalPath} -> ${real}`)
    } else {
      if (
        stats.dev !== info.dev || stats.ino !== info.ino || stats.isDirectory() !== info.isDirectory()
        || stats.isFile() !== info.isFile()
      ) {
        throw new WalkError('symlink', `路径已被替换 ${logicalPath}`)
      }
      verifyHandle(parent)
      const after = lstatSync(logicalPath)
      const real = realpathSync(logicalPath)
      if (
        after.isSymbolicLink() || after.dev !== stats.dev || after.ino !== stats.ino
        || real !== logicalPath
      ) {
        throw new WalkError('symlink', `路径已被替换 ${logicalPath}`)
      }
    }
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw mapPathError('open', logicalPath, error)
  }
  return makeHandle(fd, logicalPath, IS_LINUX ? procFdPath(fd) : logicalPath, stats)
}

function readDirHandle(parent: FsHandle): Array<{ name: string; isSymbolicLink: boolean }> {
  verifyHandle(parent)
  const entries = IS_LINUX
    ? readdirSync(parent.accessPath, { withFileTypes: true })
    : (verifyHandle(parent), readdirSync(parent.path, { withFileTypes: true }))
  if (!IS_LINUX) verifyHandle(parent)
  return entries
    .map(entry => ({ name: entry.name, isSymbolicLink: entry.isSymbolicLink() }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

interface EntryOutcome {
  readonly changed: boolean
  readonly chownChanged: boolean
  readonly modeChanged: boolean
  readonly modeError?: string
  readonly chownError?: string
}

function validId(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
}

/**
 * 对已打开的 fd 应用权限/属主规则（fchmod/fchown，从不按路径 chmod/chown）。
 * `applyMode=false` 时（`.tmp` 子树）只做属主归一。
 */
function normalizeHandle(
  handle: Pick<FsHandle, 'fd' | 'stats'>,
  logicalPath: string,
  relativeSegments: readonly string[],
  opts: NormalizeWorkspaceOptions,
  log: (message: string) => void,
  applyMode: boolean,
  accountTmp: string,
  onError?: (error: unknown) => void,
): EntryOutcome {
  const stats = handle.stats
  if (stats.isSymbolicLink()) return { changed: false, chownChanged: false, modeChanged: false }
  if (!stats.isDirectory() && !stats.isFile()) return { changed: false, chownChanged: false, modeChanged: false }

  let changed = false
  let modeChanged = false
  let modeError: string | undefined
  if (applyMode) {
    const isAccountRoot = relativeSegments.length === 1
    const isAccountTmp = logicalPath === accountTmp
    let desiredMode: number
    if (stats.isDirectory()) {
      desiredMode = isAccountRoot || isAccountTmp ? 0o700 : 0o755
    } else {
      desiredMode = (stats.mode & 0o111) !== 0 ? 0o755 : 0o644
    }
    const currentMode = stats.mode & 0o7777
    if (currentMode !== desiredMode) {
      if (opts.dryRun === true) {
        changed = true
        modeChanged = true
      } else {
        try {
          if (opts.fchmod) opts.fchmod(handle.fd, desiredMode, logicalPath)
          else fchmodSync(handle.fd, desiredMode)
          changed = true
          modeChanged = true
        } catch (error) {
          onError?.(error)
          modeError = `workspace-permissions: chmod 失败 ${logicalPath}: ${errorMessage(error)}`
          log(modeError)
        }
      }
    }
  }

  let chownChanged = false
  let chownError: string | undefined
  if (validId(opts.uid)) {
    const gid = opts.gid !== undefined ? opts.gid : opts.uid
    if (validId(gid) && (stats.uid !== opts.uid || stats.gid !== gid)) {
      if (opts.dryRun === true) {
        changed = true
        chownChanged = true
      } else {
        try {
          if (opts.fchown) opts.fchown(handle.fd, opts.uid, gid, logicalPath)
          else fchownSync(handle.fd, opts.uid, gid)
          changed = true
          chownChanged = true
        } catch (error) {
          onError?.(error)
          chownError = `workspace-permissions: chown 失败 ${logicalPath}: ${errorMessage(error)}`
          log(chownError)
        }
      }
    }
  }
  return {
    changed,
    chownChanged,
    modeChanged,
    ...(modeError !== undefined ? { modeError } : {}),
    ...(chownError !== undefined ? { chownError } : {}),
  }
}

function logWalkFailure(error: unknown, failedPath: string, log: (message: string) => void): void {
  if (error instanceof WalkError) {
    if (error.kind === 'missing') return
    if (error.kind === 'symlink') {
      log(`workspace-permissions: 跳过符号链接 ${failedPath}`)
      return
    }
    if (error.kind === 'special') {
      log(`workspace-permissions: 跳过非普通文件 ${failedPath}`)
      return
    }
    if (error.kind === 'not-directory') {
      log(`workspace-permissions: 不是目录 ${failedPath}: ${error.message}`)
      return
    }
    log(`workspace-permissions: lstat 失败 ${failedPath}: ${error.message}`)
    return
  }
  const code = errnoCode(error)
  if (code === 'ENOENT') return
  log(`workspace-permissions: lstat 失败 ${failedPath}: ${errorMessage(error)}`)
}

/**
 * 归一单个路径。降级模式、非工作区路径、符号链接、不存在路径均返回 `{changed:false}`。
 * `includeAncestors=true` 时同时归一沿途已打开的祖先目录（账号根~父目录）；
 * 目标不存在但父目录存在时，已创建父目录仍会被归一（m-5 写失败回滚场景）。
 */
export function normalizeWorkspaceEntry(
  absPath: string,
  opts: NormalizeWorkspaceOptions = {},
): NormalizeWorkspaceResult {
  const env = opts.env ?? process.env
  if (isDegraded(env)) return { changed: false }
  const log = opts.log ?? (() => {})
  let info: ResolvedTenantPath | undefined
  try {
    info = resolveTenantPath(absPath, tenantRootOf(opts))
  } catch (error) {
    log(`workspace-permissions: 路径解析失败 ${absPath}: ${errorMessage(error)}`)
    return { changed: false }
  }
  if (info === undefined) return { changed: false }

  let rootHandle: FsHandle
  try {
    rootHandle = openRootDir(info.tenantRoot, opts)
  } catch (error) {
    logWalkFailure(error, info.tenantRoot, log)
    return { changed: false }
  }
  const opened: FsHandle[] = [rootHandle]
  const accountTmp = join(info.accountRoot, '.tmp')
  let changed = false
  try {
    let current = rootHandle
    const segments = info.relativeSegments
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? ''
      const isLast = index === segments.length - 1
      let child: FsHandle
      try {
        child = openChildEntry(current, segment, !isLast, opts)
      } catch (error) {
        logWalkFailure(error, join(current.path, segment), log)
        break
      }
      opened.push(child)
      const isDirectory = child.stats.isDirectory()
      const shouldNormalize = isLast || (opts.includeAncestors === true && isDirectory)
      if (shouldNormalize) {
        let applyMode = opts.chownOnly !== true
        if (applyMode && opts.rootAndTmpModesOnly === true) {
          applyMode = isDirectory && (index === 0 || child.path === accountTmp)
        }
        const outcome = normalizeHandle(
          child,
          child.path,
          segments.slice(0, index + 1),
          opts,
          log,
          applyMode,
          accountTmp,
        )
        if (outcome.changed) changed = true
      }
      if (!isDirectory) break
      current = child
    }
    return { changed }
  } catch (error) {
    log(`workspace-permissions: 归一失败 ${absPath}: ${errorMessage(error)}`)
    return { changed }
  } finally {
    for (let index = opened.length - 1; index >= 0; index -= 1) opened[index]?.close()
  }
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
  const result: NormalizeWorkspaceTreeResult = { scanned: 0, changed: 0, skipped: 0 }
  const chownStats: TreeChownStats | undefined = opts.reportChown === true
    ? { visited: 0, changed: 0, skipped: 0, errors: [] }
    : undefined
  if (chownStats !== undefined) result.chown = chownStats
  if (isDegraded(env)) return result
  const log = opts.log ?? (() => {})
  let info: ResolvedTenantPath | undefined
  try {
    info = resolveTenantPath(root, tenantRootOf(opts))
  } catch (error) {
    log(`workspace-permissions: 路径解析失败 ${root}: ${errorMessage(error)}`)
    return result
  }
  if (info === undefined) return result
  const accountTmp = join(info.accountRoot, '.tmp')
  const chownEnabled = validId(opts.uid)

  let rootHandle: FsHandle
  try {
    rootHandle = openRootDir(info.tenantRoot, opts)
  } catch (error) {
    if (error instanceof WalkError && error.kind === 'missing') return result
    logWalkFailure(error, info.tenantRoot, log)
    return result
  }
  const pathHandles: FsHandle[] = [rootHandle]
  try {
    let current = rootHandle
    const segments = info.relativeSegments
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? ''
      let child: FsHandle
      try {
        child = openChildEntry(current, segment, true, opts)
      } catch (error) {
        if (error instanceof WalkError && error.kind === 'symlink') {
          // 起始路径本身是符号链接：与旧语义一致计 1 个跳过条目。
          if (index === segments.length - 1) {
            result.scanned += 1
            result.skipped += 1
            if (chownStats !== undefined) {
              chownStats.visited += 1
              chownStats.skipped += 1
            }
          }
          return result
        }
        if (error instanceof WalkError && error.kind === 'missing') return result
        logWalkFailure(error, join(current.path, segment), log)
        return result
      }
      pathHandles.push(child)
      current = child
    }

    const visitOpened = (
      handle: FsHandle,
      relativeSegments: readonly string[],
      insideTmp: boolean,
      alreadyCounted: boolean,
      knownSymlink: boolean,
    ): void => {
      const resolvedTarget = handle.path
      const inTmpSubtree = insideTmp || resolvedTarget === accountTmp
      if (knownSymlink) {
        result.scanned += 1
        result.skipped += 1
        if (chownStats !== undefined) {
          chownStats.visited += 1
          chownStats.skipped += 1
        }
        return
      }
      if (!alreadyCounted) {
        result.scanned += 1
        if (chownStats !== undefined) chownStats.visited += 1
      }
      if (handle.stats.isSymbolicLink()) {
        result.skipped += 1
        if (chownStats !== undefined) chownStats.skipped += 1
        return
      }
      if (!handle.stats.isDirectory() && !handle.stats.isFile()) return
      const isAccountRootDir = resolvedTarget === info.accountRoot
      const isAccountTmpDir = resolvedTarget === accountTmp
      // `.tmp` 子树内只做属主归一（保持 chownRecursive 语义，不改用户临时文件模式）；
      // `rootAndTmpModesOnly` 仅对账号根/.tmp 应用 0700；`chownOnly` 不改任何模式。
      let applyMode: boolean
      if (opts.chownOnly === true) {
        applyMode = false
      } else if (opts.rootAndTmpModesOnly === true) {
        applyMode = handle.stats.isDirectory() && (isAccountRootDir || isAccountTmpDir)
      } else {
        applyMode = !(insideTmp && inTmpSubtree)
      }
      const outcome = normalizeHandle(handle, resolvedTarget, relativeSegments, opts, log, applyMode, accountTmp)
      if (outcome.changed) result.changed += 1
      if (opts.rootAndTmpModesOnly === true) {
        const modeOutcome: TreeModeOutcome = {
          mode: 0o700,
          changed: outcome.modeChanged,
          ...(outcome.modeError !== undefined ? { error: outcome.modeError } : {}),
        }
        if (resolvedTarget === info.accountRoot) result.rootMode = modeOutcome
        else if (resolvedTarget === accountTmp) result.tmpMode = modeOutcome
      }
      if (chownStats !== undefined) {
        if (chownEnabled && outcome.chownChanged) chownStats.changed += 1
        if (outcome.chownError !== undefined) chownStats.errors.push(outcome.chownError)
      }

      if (!handle.stats.isDirectory()) return
      // 账号 `.tmp` 默认不向下递归；chownTmpSubtree=true 时只为 chown 下钻
      const insideTmpForChildren = insideTmp || isAccountTmpDir
      if (isAccountTmpDir && opts.chownTmpSubtree !== true) return

      const children = readChildren(handle, insideTmpForChildren)
      for (const child of children) {
        const childRel = [...relativeSegments, child.name]
        if (child.isSymbolicLink) {
          // 已知目录符号链接（readdir Dirent）：不 lstat/不打开，仅计数跳过。
          result.scanned += 1
          result.skipped += 1
          if (chownStats !== undefined) {
            chownStats.visited += 1
            chownStats.skipped += 1
          }
          continue
        }
        const childPath = join(handle.path, child.name)
        let infoChild: Stats
        try {
          infoChild = lstatChild(handle, child.name)
        } catch (error) {
          if (error instanceof WalkError && error.kind === 'missing') continue
          const message = `workspace-permissions: lstat 失败 ${childPath}: ${errorMessage(error)}`
          log(message)
          if (insideTmpForChildren && chownStats !== undefined) chownStats.errors.push(message)
          continue
        }
        result.scanned += 1
        if (chownStats !== undefined) chownStats.visited += 1
        if (infoChild.isSymbolicLink()) {
          result.skipped += 1
          if (chownStats !== undefined) chownStats.skipped += 1
          continue
        }
        if (!infoChild.isDirectory() && !infoChild.isFile()) continue
        let childHandle: FsHandle
        try {
          childHandle = openChildEntry(handle, child.name, infoChild.isDirectory(), opts)
        } catch (error) {
          if (error instanceof WalkError && error.kind === 'missing') continue
          if (error instanceof WalkError && error.kind === 'symlink') {
            result.skipped += 1
            if (chownStats !== undefined) chownStats.skipped += 1
            log(`workspace-permissions: 跳过符号链接 ${childPath}`)
            continue
          }
          const message = `workspace-permissions: lstat 失败 ${childPath}: ${error instanceof WalkError ? error.message : errorMessage(error)}`
          log(message)
          if (insideTmpForChildren && chownStats !== undefined) chownStats.errors.push(message)
          continue
        }
        try {
          visitOpened(childHandle, childRel, insideTmpForChildren, true, false)
        } finally {
          childHandle.close()
        }
      }
    }

    const readChildren = (
      handle: FsHandle,
      parentInsideTmp: boolean,
    ): Array<{ name: string; isSymbolicLink: boolean }> => {
      try {
        if (opts.readdir !== undefined) {
          return opts.readdir(handle.path)
            .slice()
            .sort()
            .map(name => ({ name, isSymbolicLink: false }))
        }
        return readDirHandle(handle)
      } catch (error) {
        const message = `workspace-permissions: readdir 失败 ${handle.path}: ${errorMessage(error)}`
        log(message)
        if (parentInsideTmp && chownStats !== undefined) chownStats.errors.push(message)
        return []
      }
    }

    visitOpened(current, info.relativeSegments, false, false, false)
    return result
  } catch (error) {
    log(`workspace-permissions: 归一失败 ${root}: ${errorMessage(error)}`)
    return result
  } finally {
    for (let index = pathHandles.length - 1; index >= 0; index -= 1) pathHandles[index]?.close()
  }
}

export interface WorkspaceFdNormalizeResult {
  changed: boolean
  ok: boolean
  errorCode?: string
  errors: string[]
}

/** 调用者已验证 inode 并持有句柄。路径只用于诊断和账号临时目录判定。 */
export function normalizeWorkspaceFd(
  fd: number, logicalPath: string, relativeSegments: readonly string[], opts: NormalizeWorkspaceOptions = {},
): WorkspaceFdNormalizeResult {
  const result: WorkspaceFdNormalizeResult = { changed: false, ok: true, errors: [] }
  if (isDegraded(opts.env ?? process.env)) return result
  if (!relativeSegments.length || relativeSegments.some(s => !s || s === '.' || s === '..' || /[\\/\0]/u.test(s))) {
    return { changed: false, ok: false, errorCode: 'EINVAL', errors: ['工作区路径段无效'] }
  }
  const remember = (error: unknown): void => {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code) result.errorCode ??= code
  }
  const report = (message: string): void => {
    result.ok = false
    result.errors.push(message)
    try { opts.log?.(message) } catch { /* 日志失败不影响上传 */ }
  }
  try {
    const accountTmp = join(tenantRootOf(opts), relativeSegments[0] as string, '.tmp')
    result.changed = normalizeHandle(
      { fd, stats: fstatSync(fd) }, logicalPath, relativeSegments, { ...opts, dryRun: false },
      report, true, accountTmp, remember,
    ).changed
  } catch (error) {
    remember(error)
    report(`workspace-permissions: fstat 失败 ${logicalPath}: ${errorMessage(error)}`)
  }
  return result
}
