/**
 * 工作区文件写操作 ops 模块(77 号 §4.5/§7,78 号 S1)。
 *
 * 纯 fs + 路径逻辑:不依赖 AccessRequest/http,入参为工作区根与相对路径,便于单测。
 * 约定:
 * - 所有相对路径先做语法校验(parseRelPath),再做双侧 withinRoot(workspaceRoot/accountRoot);
 * - 不覆盖既有条目(copy/upload 用 link 原子不覆盖,move 用锁内 lstat + rename);
 * - 禁止 cpSync(user-plugins.ts:96-100 virtiofs EACCES 事故),目录复制走逐项 mkdir/copyFile/chmod;
 * - per-workspace 异步锁串行同一工作区的写操作(单进程;多实例部署不在支持范围 §17 R6);
 * - 任何退出路径清理 `.eterna-upload-*` 临时文件。
 */
import { randomBytes } from 'node:crypto'
import { chmod, copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { userRootFor } from './tenant.ts'
import { withinRoot } from './within-root.ts'

export type WorkspaceFileErrorCode =
  | 'already-exists'
  | 'not-found'
  | 'outside-workspace'
  | 'invalid-delete'
  | 'not-directory'
  | 'too-large'
  | 'forbidden'
  | 'unauthorized'
  | 'invalid-path'
  | 'invalid-target'
  | 'invalid-name'
  | 'bad-request'
  | 'method-not-allowed'
  | 'rate-limited'
  | 'io-error'
  | 'internal'

/** 错误码 → HTTP 状态(77 号 §5.6 错误码总表)。 */
export const WORKSPACE_FILE_ERROR_STATUS: Readonly<Record<WorkspaceFileErrorCode, number>> = {
  'already-exists': 409,
  'not-found': 404,
  'outside-workspace': 403,
  'invalid-delete': 400,
  'not-directory': 400,
  'too-large': 413,
  forbidden: 403,
  unauthorized: 401,
  'invalid-path': 400,
  'invalid-target': 400,
  'invalid-name': 400,
  'bad-request': 400,
  'method-not-allowed': 405,
  'rate-limited': 429,
  'io-error': 500,
  internal: 500,
}

export interface WorkspaceFileFailure {
  readonly ok: false
  readonly code: WorkspaceFileErrorCode
  readonly httpStatus: number
  readonly message?: string | undefined
}

export interface WorkspaceFileSuccess {
  readonly ok: true
  /** 相对工作区根的最终路径(POSIX `/`)。 */
  readonly path: string
  /** 条目计数(目录 copy/delete 的审计 detail.entries);单文件为 1 或省略。 */
  readonly entries?: number | undefined
  /** 目录 copy 跳过的符号链接数(§7.2)。 */
  readonly skippedLinks?: number | undefined
  /** upload 字节数(审计 detail.bytes)。 */
  readonly bytes?: number | undefined
}

export type WorkspaceFileResult = WorkspaceFileSuccess | WorkspaceFileFailure

export function workspaceFileFail(code: WorkspaceFileErrorCode, message?: string): WorkspaceFileFailure {
  return {
    ok: false,
    code,
    httpStatus: WORKSPACE_FILE_ERROR_STATUS[code],
    ...(message !== undefined && message !== '' ? { message } : {}),
  }
}

/** 保护目录前缀(工作区根下的 `.eterna/`,77 号 §7.4)。 */
export const PROTECTED_PREFIX = '.eterna'

/** 目标目录内临时文件前缀(与 os.tmpdir 的 `eterna-upload-` 区分)。 */
export const TARGET_TEMP_PREFIX = '.eterna-upload-'

/** 单文件上传默认上限 50 MiB(77 号 §16 O2 待确认,先按建议值)。 */
export const DEFAULT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024

/** 目录递归单请求条目上限(§16 O10 待确认;v1 默认不设,调用方可注入)。 */
export interface OpsOptions {
  /** 账号根:与工作区根双保险校验(§4.4 第 5 点)。 */
  readonly accountRoot: string
  /** 目录递归条目上限(超限 → 413 too-large);缺省不设(§7.6 O10)。 */
  readonly maxEntries?: number | undefined
  /** 测试注入缝:替换 rename(U16 模拟 EXDEV 跨设备)。 */
  readonly rename?: ((src: string, dest: string) => Promise<void>) | undefined
  /** 测试注入缝:替换 copyFile(U16 回退失败路径)。 */
  readonly copyFile?: ((src: string, dest: string) => Promise<void>) | undefined
}

// ── 路径语法校验(§7.1,纯字符串) ────────────────────────────────────────────

export interface ParsedRelPath {
  readonly ok: true
  readonly rel: string
  readonly segments: readonly string[]
}

export interface ParsedRelPathFailure {
  readonly ok: false
  readonly code: 'invalid-path'
}

export type ParseRelPathResult = ParsedRelPath | ParsedRelPathFailure

const MAX_REL_PATH_BYTES = 4096
const MAX_SEGMENT_BYTES = 255
// NUL、C0 控制字符与 DEL(防截断/日志注入)
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const DRIVE_PREFIX_RE = /^[A-Za-z]:/

/** 相对工作区根的 POSIX 路径语法校验:"" 合法(根,仅 targetDir 用途);其余见 §7.1。 */
export function parseRelPath(input: unknown): ParseRelPathResult {
  if (typeof input !== 'string') return { ok: false, code: 'invalid-path' }
  if (CONTROL_CHAR_RE.test(input)) return { ok: false, code: 'invalid-path' }
  if (Buffer.byteLength(input, 'utf8') > MAX_REL_PATH_BYTES) return { ok: false, code: 'invalid-path' }
  if (input === '') return { ok: true, rel: '', segments: [] }
  if (input.startsWith('/') || input.endsWith('/')) return { ok: false, code: 'invalid-path' }
  if (input.includes('\\')) return { ok: false, code: 'invalid-path' }
  if (DRIVE_PREFIX_RE.test(input)) return { ok: false, code: 'invalid-path' }
  const segments = input.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return { ok: false, code: 'invalid-path' }
    if (Buffer.byteLength(segment, 'utf8') > MAX_SEGMENT_BYTES) return { ok: false, code: 'invalid-path' }
  }
  return { ok: true, rel: input, segments }
}

export function isProtectedSegments(segments: readonly string[]): boolean {
  return segments[0] === PROTECTED_PREFIX
}

// ── 上传文件名清洗(§7.3) ───────────────────────────────────────────────────

export type SanitizeFileNameResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly code: 'invalid-name'; readonly message?: string }

const INVALID_FILENAME_CHARS_RE = /[<>:"|?*\u0000-\u001f\u007f]/
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u

/** 上传文件名清洗:basename 化(同时按 `/` 与 `\`),拒控制字符/非法字符/Windows 保留名/尾随点空格/超长。 */
export function sanitizeFileName(raw: unknown): SanitizeFileNameResult {
  if (typeof raw !== 'string' || raw === '') return { ok: false, code: 'invalid-name', message: '文件名不能为空' }
  const parts = raw.split(/[/\\]/u)
  const name = parts[parts.length - 1] ?? ''
  if (name === '' || name === '.' || name === '..') {
    return { ok: false, code: 'invalid-name', message: '文件名不合法' }
  }
  if (INVALID_FILENAME_CHARS_RE.test(name)) return { ok: false, code: 'invalid-name', message: '文件名包含非法字符' }
  if (name.endsWith('.') || name.endsWith(' ')) {
    return { ok: false, code: 'invalid-name', message: '文件名不能以点或空格结尾' }
  }
  const stem = (name.split('.')[0] ?? '').trimEnd().toUpperCase()
  if (WINDOWS_RESERVED_RE.test(stem)) return { ok: false, code: 'invalid-name', message: '文件名不合法' }
  if (Buffer.byteLength(name, 'utf8') > MAX_SEGMENT_BYTES) {
    return { ok: false, code: 'invalid-name', message: '文件名过长' }
  }
  return { ok: true, name }
}

// ── 工作区根解析与夹取(§4.4) ──────────────────────────────────────────────

export interface WorkspaceRootDeps {
  readonly tenantRoot?: string | undefined
  readonly reflect?: { get(name: string, strict?: boolean): unknown } | undefined
  /** 回退 b(§4.4):若 store 提供 session→workspace 路径查询则使用;当前 UserStore 无此方法回退 c。 */
  readonly store?: object | undefined
}

export interface ResolvedWorkspaceRoot {
  readonly ok: true
  readonly workspaceRoot: string
  readonly accountRoot: string
  readonly clamped: boolean
  readonly source: 'scopeOf' | 'store' | 'account'
}

export type ResolveWorkspaceRootResult =
  | ResolvedWorkspaceRoot
  | { readonly ok: false; readonly code: 'internal' | 'io-error'; readonly httpStatus: number; readonly message?: string }

function usableRoot(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string' || candidate === '') return undefined
  if (candidate.includes('\u0000')) return undefined
  if (!isAbsolute(candidate)) return undefined
  return resolve(candidate)
}

/** 从上游 workspaceFiles 服务 scopeOf(sessionId) 取会话工作区根(失败/缺失返回 undefined)。 */
async function scopeRootOf(deps: WorkspaceRootDeps, sessionId: string): Promise<string | undefined> {
  const service = deps.reflect?.get('workspaceFiles', false)
  if (typeof service !== 'object' || service === null) return undefined
  const scopeOf = (service as { scopeOf?: unknown }).scopeOf
  if (typeof scopeOf !== 'function') return undefined
  try {
    const scope: unknown = await (scopeOf as (id: string) => Promise<unknown>).call(service, sessionId)
    if (typeof scope !== 'object' || scope === null) return undefined
    return usableRoot((scope as { workspaceRoot?: unknown }).workspaceRoot)
  } catch {
    return undefined
  }
}

/**
 * 解析当前账号/会话的工作区根:scopeOf → store(若有方法) → accountRoot,
 * 再以 `withinRoot(workspaceRoot, accountRoot)` 夹取(不合规则回退 accountRoot 并标 clamped)。
 */
export async function resolveWorkspaceRoot(
  deps: WorkspaceRootDeps,
  user: { readonly account: string },
  sessionId: string,
): Promise<ResolveWorkspaceRootResult> {
  if (deps.tenantRoot === undefined || deps.tenantRoot === '') {
    return { ok: false, code: 'internal', httpStatus: 500, message: '工作区根未配置' }
  }
  let accountRoot: string
  try {
    accountRoot = userRootFor(deps.tenantRoot, user.account)
  } catch {
    return { ok: false, code: 'io-error', httpStatus: 500, message: '无法准备账号工作区' }
  }
  if (accountRoot.includes('\u0000') || !isAbsolute(accountRoot)) {
    return { ok: false, code: 'io-error', httpStatus: 500, message: '账号工作区路径不合法' }
  }
  let candidate: string | undefined
  let source: ResolvedWorkspaceRoot['source'] = 'account'
  const fromScope = await scopeRootOf(deps, sessionId)
  if (fromScope !== undefined) {
    candidate = fromScope
    source = 'scopeOf'
  } else {
    const storeGetter: unknown = deps.store !== undefined ? Reflect.get(deps.store, 'sessionWorkspacePath') : undefined
    if (typeof storeGetter === 'function') {
      try {
        const fromStore = usableRoot(Reflect.apply(storeGetter, deps.store, [sessionId]))
        if (fromStore !== undefined) {
          candidate = fromStore
          source = 'store'
        }
      } catch {
        // 回退 c
      }
    }
  }
  if (candidate === undefined) {
    return { ok: true, workspaceRoot: accountRoot, accountRoot, clamped: false, source: 'account' }
  }
  if (!withinRoot(candidate, accountRoot)) {
    return { ok: true, workspaceRoot: accountRoot, accountRoot, clamped: true, source }
  }
  return { ok: true, workspaceRoot: candidate, accountRoot, clamped: false, source }
}

// ── per-workspace 异步锁(§4.5) ──────────────────────────────────────────────

const workspaceLocks = new Map<string, Promise<void>>()

/** 同一工作区根的写操作串行;不同工作区互不阻塞。 */
export function withWorkspaceLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(root)
  const prev = workspaceLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => { release = resolveGate })
  const chained = prev.then(() => gate)
  workspaceLocks.set(key, chained)
  return prev.then(fn).finally(() => {
    release()
    if (workspaceLocks.get(key) === chained) workspaceLocks.delete(key)
  })
}

// ── 内部工具 ────────────────────────────────────────────────────────────────

function absOf(workspaceRoot: string, rel: string): string {
  return rel === '' ? resolve(workspaceRoot) : resolve(workspaceRoot, ...rel.split('/'))
}

function relOf(targetDirRel: string, name: string): string {
  return targetDirRel === '' ? name : `${targetDirRel}/${name}`
}

function tempName(): string {
  return `${TARGET_TEMP_PREFIX}${randomBytes(8).toString('hex')}.tmp`
}

function errnoOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function isMissing(error: unknown): boolean {
  const code = errnoOf(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isLinkUnsupported(error: unknown): boolean {
  const code = errnoOf(error)
  return code === 'EPERM' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV' || code === 'EMLINK'
}

function withinBoth(abs: string, workspaceRoot: string, accountRoot: string): boolean {
  return withinRoot(abs, workspaceRoot) && withinRoot(abs, accountRoot)
}

class EntryLimitExceeded extends Error {}

class StopCopy extends Error {
  readonly result: WorkspaceFileFailure
  constructor(result: WorkspaceFileFailure) {
    super(result.code)
    this.result = result
  }
}

async function lstatOrUndefined(path: string): Promise<import('node:fs').Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

async function cleanupPath(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true })
  } catch {
    // 尽力清理
  }
}

async function unlinkQuiet(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch {
    // 尽力清理
  }
}

/** 清理 upload 临时文件(路由层提前失败路径用;不抛)。 */
export async function deleteTempFileQuiet(path: string | undefined): Promise<void> {
  if (path === undefined || path === '') return
  await unlinkQuiet(path)
}

// ── 复制(§4.5/§5.2) ────────────────────────────────────────────────────────

interface CopyCounters {
  entries: number
  skippedLinks: number
}

/** 锁内把 src 复制为 dest(不覆盖;文件用 link 原子,目录用独占 mkdir + 逐项复制)。 */
async function copyItemLocked(
  srcAbs: string,
  srcStat: import('node:fs').Stats,
  destAbs: string,
  opts: OpsOptions,
  counters: CopyCounters,
): Promise<WorkspaceFileResult> {
  if (opts.maxEntries !== undefined && counters.entries + 1 > opts.maxEntries) throw new EntryLimitExceeded()
  if (srcStat.isFile()) {
    const dir = dirname(destAbs)
    const tmp = join(dir, tempName())
    try {
      await (opts.copyFile ?? copyFile)(srcAbs, tmp)
      await chmod(tmp, srcStat.mode & 0o777)
      try {
        await link(tmp, destAbs)
      } catch (error) {
        const code = errnoOf(error)
        if (code === 'EEXIST') return workspaceFileFail('already-exists', '目标目录已有同名项目')
        if (!isLinkUnsupported(error)) throw error
        // 部分文件系统不支持 hardlink:锁内 lstat + rename(仍不覆盖)
        if (await lstatOrUndefined(destAbs) !== undefined) {
          return workspaceFileFail('already-exists', '目标目录已有同名项目')
        }
        try {
          await rename(tmp, destAbs)
        } catch (renameError) {
          const rcode = errnoOf(renameError)
          if (rcode === 'EEXIST' || rcode === 'ENOTEMPTY') return workspaceFileFail('already-exists', '目标目录已有同名项目')
          throw renameError
        }
      }
      counters.entries += 1
      return { ok: true, path: '', entries: counters.entries }
    } finally {
      await unlinkQuiet(tmp)
    }
  }
  if (srcStat.isDirectory()) {
    try {
      await mkdir(destAbs)
    } catch (error) {
      if (errnoOf(error) === 'EEXIST') return workspaceFileFail('already-exists', '目标目录已有同名项目')
      throw error
    }
    counters.entries += 1
    if (opts.maxEntries !== undefined && counters.entries > opts.maxEntries) throw new EntryLimitExceeded()
    try {
      const names = await readdir(srcAbs, { withFileTypes: true })
      for (const dirent of names) {
        const childSrc = join(srcAbs, dirent.name)
        const childStat = await lstat(childSrc)
        if (childStat.isSymbolicLink()) {
          counters.skippedLinks += 1
          continue
        }
        if (childStat.isDirectory()) {
          const sub = await copyItemLocked(childSrc, childStat, join(destAbs, dirent.name), opts, counters)
          if (!sub.ok) throw new StopCopy(sub)
          if (opts.maxEntries !== undefined && counters.entries > opts.maxEntries) throw new EntryLimitExceeded()
        } else if (childStat.isFile()) {
          await (opts.copyFile ?? copyFile)(childSrc, join(destAbs, dirent.name))
          await chmod(join(destAbs, dirent.name), childStat.mode & 0o777)
          counters.entries += 1
          if (opts.maxEntries !== undefined && counters.entries > opts.maxEntries) throw new EntryLimitExceeded()
        } else {
          // 设备/FIFO/套接字等特殊文件:跳过(不复制)
          counters.skippedLinks += 0
        }
      }
      await chmod(destAbs, srcStat.mode & 0o777)
      return { ok: true, path: '', entries: counters.entries, skippedLinks: counters.skippedLinks }
    } catch (error) {
      await cleanupPath(destAbs)
      if (error instanceof EntryLimitExceeded) return workspaceFileFail('too-large', '目录条目数超过上限')
      if (error instanceof StopCopy) return error.result
      throw error
    }
  }
  return workspaceFileFail('io-error', '不支持的文件类型')
}

/** 校验源/目标目录并返回锁内可执行的公共前置结果。 */
interface CommonTarget {
  readonly srcAbs: string
  readonly srcStat: import('node:fs').Stats
  readonly targetDirAbs: string
  readonly targetDirReal: string
  readonly srcReal: string
  readonly destAbs: string
  readonly destRel: string
}

async function inspectCopyMove(
  workspaceRoot: string,
  parsedSrc: ParsedRelPath,
  parsedTarget: ParsedRelPath,
  opts: OpsOptions,
  mode: 'copy' | 'move',
): Promise<CommonTarget | WorkspaceFileFailure> {
  const srcAbs = absOf(workspaceRoot, parsedSrc.rel)
  const targetDirAbs = absOf(workspaceRoot, parsedTarget.rel)
  if (!withinBoth(srcAbs, workspaceRoot, opts.accountRoot) || !withinBoth(targetDirAbs, workspaceRoot, opts.accountRoot)) {
    return workspaceFileFail('outside-workspace', '路径超出工作区')
  }
  const srcStat = await lstatOrUndefined(srcAbs)
  if (srcStat === undefined) return workspaceFileFail('not-found', '源文件或目标目录不存在')
  if (srcStat.isSymbolicLink()) return workspaceFileFail('outside-workspace', '路径超出工作区')
  if (!srcStat.isFile() && !srcStat.isDirectory()) return workspaceFileFail('io-error', '不支持的文件类型')
  const targetStat = await (async () => {
    try {
      return await stat(targetDirAbs)
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  })()
  if (targetStat === undefined) return workspaceFileFail('not-found', '源文件或目标目录不存在')
  if (!targetStat.isDirectory()) return workspaceFileFail('not-directory', '目标不是目录')
  const srcReal = await realpathOrSelf(srcAbs)
  const targetDirReal = await realpathOrSelf(targetDirAbs)
  // 目标为自身(文件或目录)一律 invalid-target(§5.6)
  if (targetDirReal === srcReal) return workspaceFileFail('invalid-target', '目标不能是源本身')
  // 目录不能复制/移动到自身子树
  if (srcStat.isDirectory() && targetDirReal.startsWith(srcReal + sep)) {
    return workspaceFileFail('invalid-target', '目标目录不能位于源目录内')
  }
  const base = parsedSrc.segments[parsedSrc.segments.length - 1] ?? ''
  const destRel = relOf(parsedTarget.rel, base)
  const destAbs = absOf(workspaceRoot, destRel)
  // 目标目录自身(含祖先)已校验在根内;最终名若已是符号链接则视为已存在(不跟随,§7.2),
  // 因此 lstat 存在性判断先于 realpath 校验(dest 为指向根外的链接时仍返回 409 而非 403)。
  if (mode === 'move' && targetDirReal === dirname(srcReal)) {
    return workspaceFileFail('invalid-target', '源已在目标目录中')
  }
  if (srcStat.isDirectory() && resolve(destAbs) === resolve(srcAbs)) {
    return workspaceFileFail('invalid-target', '目标不能是源本身')
  }
  if (await lstatOrUndefined(destAbs) !== undefined) {
    return workspaceFileFail('already-exists', '目标目录已有同名项目')
  }
  if (!withinBoth(destAbs, workspaceRoot, opts.accountRoot)) {
    return workspaceFileFail('outside-workspace', '路径超出工作区')
  }
  return { srcAbs, srcStat, targetDirAbs, targetDirReal, srcReal, destAbs, destRel }
}

function precheckSourceTarget(
  srcInput: unknown,
  targetInput: unknown,
  opts: OpsOptions,
): { readonly src: ParsedRelPath; readonly target: ParsedRelPath } | WorkspaceFileFailure {
  const src = parseRelPath(srcInput)
  if (!src.ok) return workspaceFileFail('invalid-path', '路径格式非法')
  const target = parseRelPath(targetInput)
  if (!target.ok) return workspaceFileFail('invalid-path', '路径格式非法')
  if (src.rel === '') return workspaceFileFail('invalid-path', '源路径不能为空')
  if (isProtectedSegments(src.segments)) return workspaceFileFail('forbidden', '不允许操作此目录')
  if (target.rel !== '' && isProtectedSegments(target.segments)) {
    return workspaceFileFail('invalid-target', '不允许在受保护目录内操作')
  }
  // accountRoot 必须存在并由调用方提供;此处做基本形态校验
  if (!isAbsolute(opts.accountRoot)) return workspaceFileFail('internal', '账号工作区路径不合法')
  return { src, target }
}

/**
 * 复制源条目到 targetDir 下同名条目(源保留;不覆盖)。
 * 返回 `{ok:true, path:destRel, entries?, skippedLinks?}` 或标准错误。
 */
export async function copyEntry(
  workspaceRoot: string,
  srcRelInput: unknown,
  targetDirRelInput: unknown,
  opts: OpsOptions,
): Promise<WorkspaceFileResult> {
  const pre = precheckSourceTarget(srcRelInput, targetDirRelInput, opts)
  if ('ok' in pre) return pre
  return withWorkspaceLock(workspaceRoot, async () => {
    try {
      const target = await inspectCopyMove(workspaceRoot, pre.src, pre.target, opts, 'copy')
      if ('ok' in target) return target
      const counters: CopyCounters = { entries: 0, skippedLinks: 0 }
      const copied = await copyItemLocked(target.srcAbs, target.srcStat, target.destAbs, opts, counters)
      if (!copied.ok) return copied
      return {
        ok: true,
        path: target.destRel,
        entries: counters.entries,
        ...(counters.skippedLinks > 0 ? { skippedLinks: counters.skippedLinks } : {}),
      }
    } catch (error) {
      if (error instanceof EntryLimitExceeded) return workspaceFileFail('too-large', '目录条目数超过上限')
      return mapIoError(error)
    }
  })
}

// ── 移动(§4.5/§5.3) ────────────────────────────────────────────────────────

/**
 * 移动源条目到 targetDir 下同名条目(同工作区 rename;EXDEV 回退 copy+rm 源)。
 * 目标为自身/自身子树/原父目录 → 400 invalid-target。
 */
export async function moveEntry(
  workspaceRoot: string,
  srcRelInput: unknown,
  targetDirRelInput: unknown,
  opts: OpsOptions,
): Promise<WorkspaceFileResult> {
  const pre = precheckSourceTarget(srcRelInput, targetDirRelInput, opts)
  if ('ok' in pre) return pre
  return withWorkspaceLock(workspaceRoot, async () => {
    try {
      const target = await inspectCopyMove(workspaceRoot, pre.src, pre.target, opts, 'move')
      if ('ok' in target) return target
      try {
        await (opts.rename ?? rename)(target.srcAbs, target.destAbs)
        return { ok: true, path: target.destRel, entries: target.srcStat.isDirectory() ? undefined : 1 }
      } catch (error) {
        if (errnoOf(error) !== 'EXDEV') throw error
      }
      // EXDEV 回退:copy(不覆盖)+ 删源;失败则保留源并清理目标
      const counters: CopyCounters = { entries: 0, skippedLinks: 0 }
      const copied = await copyItemLocked(target.srcAbs, target.srcStat, target.destAbs, opts, counters)
      if (!copied.ok) return copied
      try {
        await rm(target.srcAbs, { recursive: true, force: false })
      } catch (removeError) {
        // 删源失败:尽力回滚已复制目标,保留源
        await cleanupPath(target.destAbs)
        return mapIoError(removeError)
      }
      return {
        ok: true,
        path: target.destRel,
        entries: counters.entries,
        ...(counters.skippedLinks > 0 ? { skippedLinks: counters.skippedLinks } : {}),
      }
    } catch (error) {
      return mapIoError(error)
    }
  })
}

// ── 删除(§4.5/§5.4) ────────────────────────────────────────────────────────

async function removeTreeCounted(abs: string, counters: { entries: number }, maxEntries?: number): Promise<void> {
  const info = await lstat(abs)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await unlink(abs)
    counters.entries += 1
    if (maxEntries !== undefined && counters.entries > maxEntries) throw new EntryLimitExceeded()
    return
  }
  const names = await readdir(abs, { withFileTypes: true })
  for (const dirent of names) {
    await removeTreeCounted(join(abs, dirent.name), counters, maxEntries)
  }
  await rmdir(abs)
  counters.entries += 1
  if (maxEntries !== undefined && counters.entries > maxEntries) throw new EntryLimitExceeded()
}

/**
 * 删除文件/符号链接(仅链接本身)或目录(递归,不跟随目录内符号链接)。
 * 根、`.eterna` 及其下、解析后等于工作区根/账号根 → 400 invalid-delete。
 */
export async function deleteEntry(
  workspaceRoot: string,
  relInput: unknown,
  opts: OpsOptions,
): Promise<WorkspaceFileResult> {
  const parsed = parseRelPath(relInput)
  if (!parsed.ok) return workspaceFileFail('invalid-path', '路径格式非法')
  if (parsed.rel === '') return workspaceFileFail('invalid-delete', '不允许删除此项目')
  if (isProtectedSegments(parsed.segments)) return workspaceFileFail('invalid-delete', '不允许删除此项目')
  if (!isAbsolute(opts.accountRoot)) return workspaceFileFail('internal', '账号工作区路径不合法')
  const abs = absOf(workspaceRoot, parsed.rel)
  if (resolve(abs) === resolve(workspaceRoot) || resolve(abs) === resolve(opts.accountRoot)) {
    return workspaceFileFail('invalid-delete', '不允许删除此项目')
  }
  return withWorkspaceLock(workspaceRoot, async () => {
    try {
      const info = await lstatOrUndefined(abs)
      if (info === undefined) {
        if (!withinBoth(abs, workspaceRoot, opts.accountRoot)) {
          return workspaceFileFail('outside-workspace', '路径超出工作区')
        }
        return workspaceFileFail('not-found', '源文件或目标目录不存在')
      }
      if (info.isSymbolicLink()) {
        // 符号链接只删链接本身:校验父目录在根内(不跟随链接目标)
        if (!withinBoth(dirname(abs), workspaceRoot, opts.accountRoot)) {
          return workspaceFileFail('outside-workspace', '路径超出工作区')
        }
        await unlink(abs)
        return { ok: true, path: parsed.rel, entries: 1 }
      }
      if (!withinBoth(abs, workspaceRoot, opts.accountRoot)) {
        return workspaceFileFail('outside-workspace', '路径超出工作区')
      }
      if (info.isDirectory()) {
        const real = await realpathOrSelf(abs)
        const rootReal = await realpathOrSelf(workspaceRoot)
        const accountReal = await realpathOrSelf(opts.accountRoot)
        if (real === rootReal || real === accountReal) {
          return workspaceFileFail('invalid-delete', '不允许删除此项目')
        }
        const counters = { entries: 0 }
        await removeTreeCounted(abs, counters, opts.maxEntries)
        return { ok: true, path: parsed.rel, entries: counters.entries }
      }
      // 文件或符号链接:只删链接本身,不跟随
      await unlink(abs)
      return { ok: true, path: parsed.rel, entries: 1 }
    } catch (error) {
      if (error instanceof EntryLimitExceeded) return workspaceFileFail('too-large', '目录条目数超过上限')
      return mapIoError(error)
    }
  })
}

// ── 上传落盘(§4.6/§5.5) ─────────────────────────────────────────────────────

/**
 * 把已写入临时文件的上传内容落盘到 targetDir/name(不覆盖,0o644)。
 * tempFile 由本函数在任意退出路径删除(含失败/冲突);返回 bytes 供审计。
 */
export async function uploadInto(
  workspaceRoot: string,
  targetDirRelInput: unknown,
  rawNameInput: unknown,
  tempFile: string,
  opts: OpsOptions,
): Promise<WorkspaceFileResult> {
  try {
    const target = parseRelPath(targetDirRelInput)
    if (!target.ok) return workspaceFileFail('invalid-path', '路径格式非法')
    if (target.rel !== '' && isProtectedSegments(target.segments)) {
      return workspaceFileFail('invalid-target', '不允许在受保护目录内操作')
    }
    const sanitized = sanitizeFileName(rawNameInput)
    if (!sanitized.ok) return workspaceFileFail('invalid-name', sanitized.message)
    if (!isAbsolute(opts.accountRoot)) return workspaceFileFail('internal', '账号工作区路径不合法')
    const name = sanitized.name
    const targetDirAbs = absOf(workspaceRoot, target.rel)
    const destRel = relOf(target.rel, name)
    const destAbs = join(targetDirAbs, name)
    if (!withinBoth(targetDirAbs, workspaceRoot, opts.accountRoot)) {
      return workspaceFileFail('outside-workspace', '路径超出工作区')
    }
    return await withWorkspaceLock(workspaceRoot, async () => {
      let dirTmp: string | undefined
      try {
        const targetStat = await (async () => {
          try {
            return await stat(targetDirAbs)
          } catch (error) {
            if (isMissing(error)) return undefined
            throw error
          }
        })()
        if (targetStat === undefined) return workspaceFileFail('not-found', '源文件或目标目录不存在')
        if (!targetStat.isDirectory()) return workspaceFileFail('not-directory', '目标不是目录')
        if (await lstatOrUndefined(destAbs) !== undefined) {
          return workspaceFileFail('already-exists', '目标目录已有同名项目')
        }
        if (!withinBoth(destAbs, workspaceRoot, opts.accountRoot)) {
          return workspaceFileFail('outside-workspace', '路径超出工作区')
        }
        const tempStat = await lstat(tempFile)
        const bytes = tempStat.size
        dirTmp = join(targetDirAbs, tempName())
        await (opts.copyFile ?? copyFile)(tempFile, dirTmp)
        await chmod(dirTmp, 0o644)
        try {
          await link(dirTmp, destAbs)
        } catch (error) {
          const code = errnoOf(error)
          if (code === 'EEXIST') return workspaceFileFail('already-exists', '目标目录已有同名项目')
          if (!isLinkUnsupported(error)) throw error
          if (await lstatOrUndefined(destAbs) !== undefined) {
            return workspaceFileFail('already-exists', '目标目录已有同名项目')
          }
          try {
            await rename(dirTmp, destAbs)
            dirTmp = undefined
          } catch (renameError) {
            const rcode = errnoOf(renameError)
            if (rcode === 'EEXIST' || rcode === 'ENOTEMPTY') return workspaceFileFail('already-exists', '目标目录已有同名项目')
            throw renameError
          }
        }
        return { ok: true, path: destRel, entries: 1, bytes }
      } catch (error) {
        return mapIoError(error)
      } finally {
        if (dirTmp !== undefined) await unlinkQuiet(dirTmp)
      }
    })
  } finally {
    await unlinkQuiet(tempFile)
  }
}

function mapIoError(error: unknown): WorkspaceFileFailure {
  const code = errnoOf(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return workspaceFileFail('not-found', '源文件或目标目录不存在')
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return workspaceFileFail('already-exists', '目标目录已有同名项目')
  return workspaceFileFail('io-error', '文件操作失败')
}
