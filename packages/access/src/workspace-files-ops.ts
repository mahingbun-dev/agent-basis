/**
 * 工作区文件写操作 ops 模块(77 号 §4.5/§7,78 号 S1;PR #250 评审 B1/A7 修复)。
 *
 * 纯 fs + 路径逻辑:不依赖 AccessRequest/http,入参为工作区根与相对路径,便于单测。
 * 约定:
 * - 所有相对路径先做语法校验(parseRelPath),再经 workspace-files-fs 句柄层逐层打开目录
 *   (Linux /proc/self/fd/<fd>/<name>;非 Linux 每次系统调用前复验 realpath+lstat dev/ino),
 *   写入/删除全部基于已打开的目录句柄,事后替换路径不改变操作目标;
 * - 不覆盖既有条目(copy/upload 用 link 原子不覆盖,move 用锁内 lstat + rename);
 * - 禁止 cpSync(user-plugins.ts:96-100 virtiofs EACCES 事故),目录复制走句柄逐项复制;
 * - per-account 异步锁串行同一账号的写操作(单进程;多实例部署不在支持范围 §17 R6);
 * - 目标目录内临时文件先以 0o600 创建,落最终文件前才 chmod 到最终权限(copy=源 mode,upload=0o644);
 * - 任何退出路径清理 `.eterna-upload-*` 临时文件;
 * - 源路径本身是符号链接时 copy/move/delete 一律 403 outside-workspace(§7.2;删除目录时目录内
 *   符号链接只 unlink 链接本身,不跟随);
 * - 目录树内部深度上限 128 层(被操作条目自身为第 0 层,其下每嵌套一层目录 +1;覆盖复制/移动/删除/
 *   条目计数与清理递归),超限 413 too-large:move/delete 在改动前经计数预检(深度/条目数)直接拒绝,
 *   不留目标残留、不改动源;copy 不做树预检,递归复制到超限层时返回 413 并清理已创建的目标树,
 *   最终同样无目标残留、不改动源。
 */
import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { userRootFor } from './tenant.ts'
import { withinRoot } from './within-root.ts'
import {
  MAX_TREE_DEPTH, SafeFsError, chmodChild, copyHandleToHandle, copyTempFileIntoHandle, createTempChild,
  errnoOf, expectationOfHandle, filePathOf, inspectTempFile, linkChild, lstatChild, mkdirChild,
  openDirNoFollow, openRootDir, openSourceFile, prepareRoots, readdirHandle, removeEntryLenient, renameBetween,
  renameChild, resolveDirWalk, rmdirChild, unlinkChild, verifyHandle, withinReal,
  type ChildExpectation, type DirHandle, type HandleHook, type Roots, type TempFileInfo,
} from './workspace-files-fs.ts'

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
  /** 条目计数(目录 copy/move/delete 的审计 detail.entries);单文件为 1 或省略。 */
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

/** 单文件上传默认上限 50 MiB(77 号 §16 O2 决定的默认值)。 */
export const DEFAULT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024

/** 目录递归单请求条目上限默认值(78 号 O10 决定:10,000 项,超限 413 too-large)。 */
export const DEFAULT_MAX_ENTRIES = 10_000

/** 上传最终文件权限(77 号 §16 决定的默认值)。 */
export const FINAL_UPLOAD_MODE = 0o644

/** 目录内临时文件创建权限(77 号 §7.6/§4.6)。 */
export const TEMP_FILE_MODE = 0o600

export interface OpsOptions {
  /** 账号根:与工作区根双保险校验(§4.4 第 5 点),同时作为并发锁键。 */
  readonly accountRoot: string
  /** 目录递归条目上限(超限 → 413 too-large);缺省用 DEFAULT_MAX_ENTRIES(10000)。 */
  readonly maxEntries?: number | undefined
  /** 测试注入缝:替换 rename(模拟 EXDEV 跨设备);参数为句柄访问路径。 */
  readonly rename?: ((src: string, dest: string) => Promise<void>) | undefined
  /** 测试注入缝:替换文件内容复制(模拟复制失败);参数为句柄访问路径。 */
  readonly copyFile?: ((src: string, dest: string) => Promise<void>) | undefined
  /**
   * 测试注入缝:句柄层钩子(open/lstat/rename/create-temp 等系统调用前后触发),
   * 用于在竞争窗口注入目录置换,断言根外零写入/零读出/零删除。
   */
  readonly hook?: HandleHook | undefined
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
/** 路径段数上限(逐层打开目录句柄,防超深路径耗尽 fd/触发 500)。 */
const MAX_SEGMENTS = 128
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
  if (segments.length > MAX_SEGMENTS) return { ok: false, code: 'invalid-path' }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return { ok: false, code: 'invalid-path' }
    if (Buffer.byteLength(segment, 'utf8') > MAX_SEGMENT_BYTES) return { ok: false, code: 'invalid-path' }
  }
  return { ok: true, rel: input, segments }
}

export function isProtectedSegments(segments: readonly string[]): boolean {
  return segments[0] === PROTECTED_PREFIX
}

/**
 * 真实路径保护:解析后的真实路径等于或位于 `.eterna` 之下(账号根下与工作区根下都检查;
 * 仅看字面首段会被根内 `alias -> .eterna` 符号链接绕过)。
 */
export function isProtectedReal(real: string, roots: Roots): boolean {
  return withinReal(real, join(roots.acReal, PROTECTED_PREFIX)) || withinReal(real, join(roots.wsReal, PROTECTED_PREFIX))
}

// ── 上传文件名清洗(§7.3;S4 保留名拦截) ─────────────────────────────────────

export type SanitizeFileNameResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly code: 'invalid-name'; readonly message?: string }

const INVALID_FILENAME_CHARS_RE = /[<>:"|?*\u0000-\u001f\u007f]/
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u

/** 上传文件名清洗:basename 化(同时按 `/` 与 `\`),拒控制字符/非法字符/Windows 保留名/保留前缀/尾随点空格/超长。 */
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
  if (name === PROTECTED_PREFIX || name.startsWith(TARGET_TEMP_PREFIX)) {
    return { ok: false, code: 'invalid-name', message: '文件名为系统保留名' }
  }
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
    console.error('[eterna-access] workspace-files: workspace root not configured (tenantRoot missing)')
    return { ok: false, code: 'internal', httpStatus: 500, message: '工作区根未配置' }
  }
  let accountRoot: string
  try {
    accountRoot = userRootFor(deps.tenantRoot, user.account, { guard: true })
  } catch (error) {
    console.error(`[eterna-access] workspace-files: account root unavailable (${errnoOf(error) ?? 'unknown'})`)
    return { ok: false, code: 'io-error', httpStatus: 500, message: '无法准备账号工作区' }
  }
  if (accountRoot.includes('\u0000') || !isAbsolute(accountRoot)) {
    console.error('[eterna-access] workspace-files: account root invalid')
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

// ── per-account 异步锁(§4.5;S9 改为按账号根串行) ───────────────────────────

const accountLocks = new Map<string, Promise<void>>()

/** 同一账号根的写操作串行(同账号不同会话目录也串行);不同账号互不阻塞。 */
export function withWorkspaceLock<T>(accountRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(accountRoot)
  const prev = accountLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((releaseGate) => { release = releaseGate })
  const chained = prev.then(() => gate)
  accountLocks.set(key, chained)
  return prev.then(fn).finally(() => {
    release()
    if (accountLocks.get(key) === chained) accountLocks.delete(key)
  })
}

// ── 内部工具 ────────────────────────────────────────────────────────────────

/** 需要回收的目录句柄栈(LIFO 关闭)。 */
class HandleScope {
  private readonly handles: DirHandle[] = []
  track(handle: DirHandle): DirHandle {
    this.handles.push(handle)
    return handle
  }
  trackAll(handles: readonly DirHandle[]): void {
    for (const h of handles) this.handles.push(h)
  }
  async closeAll(): Promise<void> {
    while (this.handles.length > 0) {
      const h = this.handles.pop()
      if (h !== undefined) await h.close()
    }
  }
}

function relOf(targetDirRel: string, name: string): string {
  return targetDirRel === '' ? name : `${targetDirRel}/${name}`
}

function tempName(): string {
  return `${TARGET_TEMP_PREFIX}${randomBytes(8).toString('hex')}.tmp`
}

/** 清理 upload 临时文件(路由层提前失败路径用;不抛)。 */
export async function deleteTempFileQuiet(path: string | undefined): Promise<void> {
  if (path === undefined || path === '') return
  try {
    await unlink(path)
  } catch {
    // 尽力清理
  }
}

function maxEntriesOf(opts: OpsOptions): number {
  return opts.maxEntries ?? DEFAULT_MAX_ENTRIES
}

class EntryLimitExceeded extends Error {}

class TreeDepthExceeded extends Error {}

class StopOp extends Error {
  readonly result: WorkspaceFileFailure
  constructor(result: WorkspaceFileFailure) {
    super(result.code)
    this.result = result
  }
}

const FS_DEFAULT_MESSAGES: Readonly<Record<WorkspaceFileErrorCode, string>> = {
  'already-exists': '目标目录已有同名项目',
  'not-found': '源文件或目标目录不存在',
  'outside-workspace': '路径超出工作区',
  'invalid-delete': '不允许删除此项目',
  'not-directory': '目标不是目录',
  'too-large': '目录条目数超过上限',
  forbidden: '不允许操作此目录',
  unauthorized: '未登录',
  'invalid-path': '路径格式非法',
  'invalid-target': '目标不合法',
  'invalid-name': '文件名不合法',
  'bad-request': '请求不合法',
  'method-not-allowed': '仅支持 POST',
  'rate-limited': '请求过于频繁，请稍后再试',
  'io-error': '文件操作失败',
  internal: '文件操作失败',
}

function mapFsError(error: unknown): WorkspaceFileFailure {
  if (error instanceof EntryLimitExceeded) return workspaceFileFail('too-large', '目录条目数超过上限')
  if (error instanceof TreeDepthExceeded) return workspaceFileFail('too-large', '目录层级超过上限')
  if (error instanceof StopOp) return error.result
  if (error instanceof SafeFsError) {
    const message = error.message !== '' && error.message !== error.code ? error.message : FS_DEFAULT_MESSAGES[error.code]
    return workspaceFileFail(error.code, message)
  }
  return mapIoError(error)
}

function mapIoError(error: unknown): WorkspaceFileFailure {
  const code = errnoOf(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return workspaceFileFail('not-found', '源文件或目标目录不存在')
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return workspaceFileFail('already-exists', '目标目录已有同名项目')
  if (code === 'ELOOP') return workspaceFileFail('outside-workspace', '路径超出工作区')
  return workspaceFileFail('io-error', '文件操作失败')
}

// ── 句柄上下文 ──────────────────────────────────────────────────────────────

async function walkFromWorkspace(
  workspaceHandle: DirHandle,
  segments: readonly string[],
  roots: Roots,
  hook: HandleHook | undefined,
  scope: HandleScope,
): Promise<DirHandle> {
  const resolved = await resolveDirWalk(workspaceHandle, segments, roots, hook)
  scope.trackAll(resolved.opened)
  return resolved.handle
}

// ── 目标目录内临时文件发布(0o600 创建 → 写入 → chmod 最终权限 → link/rename 不覆盖) ──

type PublishSource =
  | {
    readonly kind: 'handle'
    readonly file: import('node:fs/promises').FileHandle
  }
  | { readonly kind: 'temp'; readonly tempFile: string; readonly tempInfo: TempFileInfo }

interface PublishResult {
  readonly ok: boolean
  readonly failure?: WorkspaceFileFailure
  readonly bytes?: number
}

/**
 * 在 destParent 句柄下独占创建 0o600 临时文件,写入内容(默认经 fd 读写;测试注入缝走句柄访问路径),
 * chmod 到 finalMode(句柄 fchmod + 核对 dev/ino),再 link(tmp → destName,link 前后核对临时文件身份);
 * 不支持 link 时锁内 lstat + rename(仍不覆盖)。任何退出路径删除临时名。
 */
async function publishFileViaTemp(
  src: PublishSource,
  destParent: DirHandle,
  destName: string,
  finalMode: number,
  roots: Roots,
  opts: OpsOptions,
): Promise<PublishResult> {
  const tmp = tempName()
  let tmpCreated = false
  let tmpRenamed = false
  try {
    const created = await createTempChild(destParent, tmp, roots, opts.hook)
    tmpCreated = true
    let bytes: number | undefined
    try {
      if (opts.copyFile !== undefined) {
        // 注入缝也走文件描述符路径(Linux /proc/self/fd/<fd>,非 Linux /dev/fd/<fd>):
        // 源/目标均为已打开的文件句柄,不经父目录路径名,事后替换目录也无从逃逸
        const srcPath = src.kind === 'handle' ? filePathOf(src.file) : src.tempFile
        await opts.copyFile(srcPath, filePathOf(created.handle))
      } else if (src.kind === 'handle') {
        bytes = await copyHandleToHandle(src.file, created.handle)
      } else {
        bytes = await copyTempFileIntoHandle(src.tempFile, created.handle, src.tempInfo)
      }
    } finally {
      await created.handle.close().catch(() => {})
    }
    await chmodChild(destParent, tmp, finalMode, roots, opts.hook, created.expectation)
    const linked = await linkChild(destParent, tmp, destName, roots, opts.hook, created.expectation)
    if (linked) {
      return { ok: true, ...(bytes !== undefined ? { bytes } : {}) }
    }
    // 部分文件系统不支持 hardlink:锁内核对临时文件身份 + lstat 目标不存在 + rename(仍不覆盖)
    const tmpInfo = await lstatChild(destParent, tmp, roots, opts.hook, 'lstat-tmp')
    if (tmpInfo === undefined || tmpInfo.isSymbolicLink() || !tmpInfo.isFile()
      || tmpInfo.dev !== created.expectation.dev || tmpInfo.ino !== created.expectation.ino) {
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    const existing = await lstatChild(destParent, destName, roots, opts.hook, 'lstat-dest')
    if (existing !== undefined) {
      return { ok: false, failure: workspaceFileFail('already-exists', '目标目录已有同名项目') }
    }
    await renameChild(destParent, tmp, destName, roots, opts.hook)
    tmpRenamed = true
    return { ok: true, ...(bytes !== undefined ? { bytes } : {}) }
  } catch (error) {
    return { ok: false, failure: mapFsError(error) }
  } finally {
    if (tmpCreated && !tmpRenamed) {
      await removeEntryLenient(destParent, tmp, roots, opts.hook)
    }
  }
}

// ── 锁内校验 + 句柄生命周期 ─────────────────────────────────────────────────

interface CopyMoveTarget {
  readonly srcParent: DirHandle
  readonly srcName: string
  readonly srcInfo: Stats
  readonly destParent: DirHandle
  readonly destRel: string
  readonly srcRel: string
}

interface LockedInspection {
  readonly ok: true
  readonly roots: Roots
  readonly target: CopyMoveTarget
  close(): Promise<void>
}

type InspectResult = LockedInspection | WorkspaceFileFailure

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
    return workspaceFileFail('forbidden', '不允许操作此目录')
  }
  if (!isAbsolute(opts.accountRoot)) return workspaceFileFail('internal', '账号工作区路径不合法')
  return { src, target }
}

/**
 * 锁内打开双根并逐层解析源父目录/目标目录句柄 → 校验源(符号链接一律 403)→ 校验目标目录
 * (根内符号链接放行、根外拒绝)→ 自身/子树/原父目录 → 目标不存在。句柄在操作期间保持打开。
 */
async function inspectLocked(
  workspaceRoot: string,
  parsedSrc: ParsedRelPath,
  parsedTarget: ParsedRelPath,
  opts: OpsOptions,
  mode: 'copy' | 'move',
): Promise<InspectResult> {
  const scope = new HandleScope()
  let handedOff = false
  try {
    const roots = await prepareRoots(workspaceRoot, opts.accountRoot)
    const workspaceHandle = scope.track(await openRootDir(roots.workspaceRoot, roots, opts.hook, 'open-workspace-root'))
    const destParent = await walkFromWorkspace(workspaceHandle, parsedTarget.segments, roots, opts.hook, scope)
    if (parsedTarget.segments.length > 0 && isProtectedReal(destParent.realPath, roots)) {
      return workspaceFileFail('forbidden', '不允许操作此目录')
    }
    const srcParentSegs = parsedSrc.segments.slice(0, -1)
    const srcName = parsedSrc.segments[parsedSrc.segments.length - 1] ?? ''
    const srcParent = await walkFromWorkspace(workspaceHandle, srcParentSegs, roots, opts.hook, scope)
    const srcParentReal = srcParent.realPath
    const destParentReal = destParent.realPath
    const srcReal = join(srcParentReal, srcName)
    // 真实路径保护:根内符号链接别名指向 `.eterna` 时同样拒绝(不只看字面首段)
    if (isProtectedReal(srcReal, roots)) {
      return workspaceFileFail('forbidden', '不允许操作此目录')
    }
    const srcInfo = await lstatChild(srcParent, srcName, roots, opts.hook)
    if (srcInfo === undefined) return workspaceFileFail('not-found', '源文件或目标目录不存在')
    if (srcInfo.isSymbolicLink()) return workspaceFileFail('outside-workspace', '路径超出工作区')
    if (!srcInfo.isFile() && !srcInfo.isDirectory()) return workspaceFileFail('io-error', '不支持的文件类型')
    if (!withinReal(srcReal, roots.wsReal) || !withinReal(srcReal, roots.acReal)) {
      return workspaceFileFail('outside-workspace', '路径超出工作区')
    }
    if (destParentReal === srcParentReal) {
      // 目标目录 = 源父目录:move → 源已在目标目录中;copy 目录 → 目标即源本身;copy 文件 → 同名已存在
      if (mode === 'move') return workspaceFileFail('invalid-target', '源已在目标目录中')
      if (srcInfo.isDirectory()) return workspaceFileFail('invalid-target', '目标不能是源本身')
      return workspaceFileFail('already-exists', '目标目录已有同名项目')
    }
    if (destParentReal === srcReal) return workspaceFileFail('invalid-target', '目标不能是源本身')
    if (srcInfo.isDirectory() && destParentReal.startsWith(srcReal + '/')) {
      return workspaceFileFail('invalid-target', '目标目录不能位于源目录内')
    }
    const destRel = relOf(parsedTarget.rel, srcName)
    const destReal = join(destParentReal, srcName)
    if (isProtectedReal(destReal, roots)) {
      return workspaceFileFail('forbidden', '不允许操作此目录')
    }
    if (!withinReal(destReal, roots.wsReal) || !withinReal(destReal, roots.acReal)) {
      return workspaceFileFail('outside-workspace', '路径超出工作区')
    }
    if (await lstatChild(destParent, srcName, roots, opts.hook) !== undefined) {
      return workspaceFileFail('already-exists', '目标目录已有同名项目')
    }
    const target: CopyMoveTarget = { srcParent, srcName, srcInfo, destParent, destRel, srcRel: parsedSrc.rel }
    handedOff = true
    return { ok: true, roots, target, close: () => scope.closeAll() }
  } catch (error) {
    return mapFsError(error)
  } finally {
    if (!handedOff) await scope.closeAll()
  }
}

// ── 复制(§4.5/§5.2) ────────────────────────────────────────────────────────

interface CopyCounters {
  entries: number
  skippedLinks: number
}

/**
 * 锁内把句柄下条目 srcParent/srcName 复制到 destParent/destName(不覆盖)。
 * - 文件:openSourceFile(O_NOFOLLOW, 经 fd 读取,校验 fstat 与 lstat dev/ino) → 目标 0o600 临时文件
 *   → chmod 源 mode → link 原子不覆盖(不支持 link 时 lstat+rename);
 * - 目录:mkdirChild 独占 → 用 openDirNoFollow 打开源/目标句柄逐项递归;内部符号链接跳过并计 skippedLinks;
 *   特殊文件明确报 io-error;结束后 chmod 目录为源 mode;
 * - 目录内部深度超过 MAX_TREE_DEPTH(被操作条目自身为第 0 层,每嵌套一层目录 +1;文件/符号链接继承
 *   所在目录层级) → 413 too-large:上层预检能提前判断的(如 move 先经 countDirTree 计数)在创建前
 *   拒绝;递归下探阶段发现超限时(如 copyEntry 直接复制超深目录,下探到超限层时抛错),清理已建
 *   目标树后返回 413,最终无目标残留、不改动源;
 * - 失败:清理已创建的目标树(经目录句柄,不跟随符号链接),源保持不变。
 */
async function copyItemLocked(
  srcParent: DirHandle,
  srcName: string,
  srcStat: Stats,
  destParent: DirHandle,
  destName: string,
  roots: Roots,
  opts: OpsOptions,
  counters: CopyCounters,
  maxEntries: number,
  depth: number,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH) throw new TreeDepthExceeded()
  if (counters.entries + 1 > maxEntries) throw new EntryLimitExceeded()
  if (srcStat.isFile()) {
    const src = await openSourceFile(srcParent, srcName, roots, opts.hook)
    try {
      const published = await publishFileViaTemp(
        { kind: 'handle', file: src.handle },
        destParent, destName, src.stat.mode & 0o777, roots, opts,
      )
      if (!published.ok) throw new StopOp(published.failure ?? workspaceFileFail('io-error', '文件操作失败'))
    } finally {
      await src.handle.close().catch(() => {})
    }
    counters.entries += 1
    return
  }
  if (srcStat.isDirectory()) {
    await mkdirChild(destParent, destName, roots, opts.hook)
    counters.entries += 1
    if (counters.entries > maxEntries) {
      await removeEntryLenient(destParent, destName, roots, opts.hook)
      throw new EntryLimitExceeded()
    }
    let srcDir: DirHandle | undefined
    let destDir: DirHandle | undefined
    let expected: ChildExpectation | undefined
    try {
      srcDir = await openDirNoFollow(srcParent, srcName, roots, srcStat, opts.hook, 'open-src-dir')
      destDir = await openDirNoFollow(destParent, destName, roots, undefined, opts.hook, 'open-dest-dir')
      expected = expectationOfHandle(destDir)
      const names = await readdirHandle(srcDir, roots, opts.hook)
      for (const childName of names) {
        const childStat = await lstatChild(srcDir, childName, roots, opts.hook)
        if (childStat === undefined) throw new SafeFsError('not-found', '源文件或目标目录不存在')
        if (childStat.isSymbolicLink()) {
          counters.skippedLinks += 1
          continue
        }
        if (childStat.isDirectory()) {
          await copyItemLocked(srcDir, childName, childStat, destDir, childName, roots, opts, counters, maxEntries, depth + 1)
          continue
        }
        if (childStat.isFile()) {
          await copyItemLocked(srcDir, childName, childStat, destDir, childName, roots, opts, counters, maxEntries, depth)
          continue
        }
        throw new SafeFsError('io-error', '不支持的文件类型')
      }
    } catch (error) {
      if (srcDir !== undefined) await srcDir.close().catch(() => {})
      if (destDir !== undefined) await destDir.close().catch(() => {})
      await removeEntryLenient(destParent, destName, roots, opts.hook)
      throw error
    }
    await srcDir.close().catch(() => {})
    await destDir.close().catch(() => {})
    try {
      await chmodChild(destParent, destName, srcStat.mode & 0o777, roots, opts.hook, expected)
    } catch (error) {
      // chmod 失败(目标目录被替换/句柄失效):清理已复制目录并返回错误
      await removeEntryLenient(destParent, destName, roots, opts.hook)
      throw error
    }
    return
  }
  throw new SafeFsError('io-error', '不支持的文件类型')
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
  return withWorkspaceLock(opts.accountRoot, async () => {
    const inspected = await inspectLocked(workspaceRoot, pre.src, pre.target, opts, 'copy')
    if (!inspected.ok) return inspected
    try {
      const { target, roots } = inspected
      const counters: CopyCounters = { entries: 0, skippedLinks: 0 }
      await copyItemLocked(
        target.srcParent, target.srcName, target.srcInfo, target.destParent, target.srcName,
        roots, opts, counters, maxEntriesOf(opts), 0,
      )
      return {
        ok: true,
        path: target.destRel,
        entries: counters.entries,
        ...(counters.skippedLinks > 0 ? { skippedLinks: counters.skippedLinks } : {}),
      }
    } catch (error) {
      return mapFsError(error)
    } finally {
      await inspected.close()
    }
  })
}

// ── 移动(§4.5/§5.3) ────────────────────────────────────────────────────────

interface TreeCount {
  entries: number
  skippedLinks: number
}

/**
 * 统计句柄下目录树条目数(与 copyItemLocked 同口径:目录自身 + 其后代文件/目录;符号链接计 skippedLinks 不计数)。
 * - countLinksAsEntries=true(删除预检用):目录内符号链接也要被 unlink,计入 entries 以保证超限时不删任何内容;
 * - 目录深度超过 MAX_TREE_DEPTH(被操作条目自身为第 0 层,每嵌套一层目录 +1;文件/符号链接继承
 *   所在目录层级) → 413 too-large(读取前拒绝)。
 */
async function countDirTree(
  parent: DirHandle,
  name: string,
  info: Stats,
  roots: Roots,
  hook: HandleHook | undefined,
  counters: TreeCount,
  maxEntries: number,
  depth: number,
  countLinksAsEntries: boolean,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH) throw new TreeDepthExceeded()
  if (counters.entries + 1 > maxEntries) throw new EntryLimitExceeded()
  counters.entries += 1
  if (!info.isDirectory()) return
  const dir = await openDirNoFollow(parent, name, roots, info, hook, 'open-count-dir')
  try {
    const names = await readdirHandle(dir, roots, hook)
    for (const childName of names) {
      const childStat = await lstatChild(dir, childName, roots, hook)
      if (childStat === undefined) throw new SafeFsError('not-found', '源文件或目标目录不存在')
      if (childStat.isSymbolicLink()) {
        if (countLinksAsEntries) {
          if (counters.entries + 1 > maxEntries) throw new EntryLimitExceeded()
          counters.entries += 1
        } else {
          counters.skippedLinks += 1
        }
        continue
      }
      if (childStat.isDirectory()) {
        await countDirTree(dir, childName, childStat, roots, hook, counters, maxEntries, depth + 1, countLinksAsEntries)
        continue
      }
      if (!childStat.isFile()) throw new SafeFsError('io-error', '不支持的文件类型')
      await countDirTree(dir, childName, childStat, roots, hook, counters, maxEntries, depth, countLinksAsEntries)
    }
  } finally {
    await dir.close().catch(() => {})
  }
}

/**
 * 移动源条目到 targetDir 下同名条目(同工作区句柄间 rename;EXDEV 回退 copy+删源)。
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
  return withWorkspaceLock(opts.accountRoot, async () => {
    const inspected = await inspectLocked(workspaceRoot, pre.src, pre.target, opts, 'move')
    if (!inspected.ok) return inspected
    const { target, roots } = inspected
    const maxEntries = maxEntriesOf(opts)
    try {
      // 先计数(目录 move 审计 detail.entries 要求;超过 maxEntries 拒绝,防超大目录被原子移走)
      const counters: TreeCount = { entries: 0, skippedLinks: 0 }
      await countDirTree(target.srcParent, target.srcName, target.srcInfo, roots, opts.hook, counters, maxEntries, 0, false)
      try {
        await renameBetween(target.srcParent, target.srcName, target.destParent, target.srcName, roots, opts.hook, opts.rename)
        return {
          ok: true,
          path: target.destRel,
          entries: counters.entries,
          ...(counters.skippedLinks > 0 ? { skippedLinks: counters.skippedLinks } : {}),
        }
      } catch (error) {
        if (error instanceof SafeFsError || errnoOf(error) !== 'EXDEV') throw error
      }
      // EXDEV 回退:句柄 copy(不覆盖)+ 句柄删源;失败则保留源并清理目标
      const copyCounters: CopyCounters = { entries: 0, skippedLinks: 0 }
      await copyItemLocked(
        target.srcParent, target.srcName, target.srcInfo, target.destParent, target.srcName,
        roots, opts, copyCounters, maxEntries, 0,
      )
      try {
        const deleteCounters = { entries: 0 }
        await removeTreeUnderHandle(
          target.srcParent, target.srcName, target.srcInfo, roots, opts.hook, deleteCounters, maxEntries, true, 0,
        )
      } catch (removeError) {
        await removeEntryLenient(target.destParent, target.srcName, roots, opts.hook)
        return mapFsError(removeError)
      }
      return {
        ok: true,
        path: target.destRel,
        entries: copyCounters.entries,
        ...(copyCounters.skippedLinks > 0 ? { skippedLinks: copyCounters.skippedLinks } : {}),
      }
    } catch (error) {
      return mapFsError(error)
    } finally {
      await inspected.close()
    }
  })
}

// ── 删除(§4.5/§5.4) ────────────────────────────────────────────────────────

interface DeleteCounters {
  entries: number
}

/**
 * 句柄安全递归删除 parent/name:
 * - 入口先复核 parent 句柄并在 parent 句柄上 lstat;符号链接(source 自身)一律拒绝 403 outside-workspace(A7);
 * - 目录经 openDirNoFollow(O_NOFOLLOW + dev/ino 比对)打开句柄后遍历子项,子项删除同样在目录句柄上逐层进行;
 *   目录内符号链接只 unlink 链接本身,不跟随;
 * - 特殊文件(non-file/non-dir)拒绝 io-error;
 * - 调用前 deleteEntry 已按同口径预计数(条目数与 MAX_TREE_DEPTH 深度上限,超限 413 too-large 且不删除任何
 *   内容);本函数内仍保留深度防御检查与 maxEntries 计数检查。执行中途因 I/O 错误/EAGAIN/EMFILE 等失败时
 *   已删部分不回滚(目录删除非原子)。
 */
async function removeTreeUnderHandle(
  parent: DirHandle,
  name: string,
  info: Stats,
  roots: Roots,
  hook: HandleHook | undefined,
  counters: DeleteCounters,
  maxEntries: number,
  isEntry = true,
  depth = 0,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH) throw new TreeDepthExceeded()
  await verifyHandle(parent, roots)
  if (info.isSymbolicLink()) {
    if (isEntry) throw new SafeFsError('outside-workspace', '路径超出工作区')
    await unlinkChild(parent, name, roots, hook)
    counters.entries += 1
    if (counters.entries > maxEntries) throw new EntryLimitExceeded()
    return
  }
  if (info.isDirectory()) {
    const dir = await openDirNoFollow(parent, name, roots, info, hook, 'delete-open-dir')
    try {
      const names = await readdirHandle(dir, roots, hook)
      for (const childName of names) {
        const childStat = await lstatChild(dir, childName, roots, hook)
        if (childStat === undefined) continue
        const childDepth = childStat.isDirectory() && !childStat.isSymbolicLink() ? depth + 1 : depth
        await removeTreeUnderHandle(dir, childName, childStat, roots, hook, counters, maxEntries, false, childDepth)
      }
    } finally {
      await dir.close().catch(() => {})
    }
    await rmdirChild(parent, name, roots, hook)
    counters.entries += 1
    if (counters.entries > maxEntries) throw new EntryLimitExceeded()
    return
  }
  if (!info.isFile()) throw new SafeFsError('io-error', '不支持的文件类型')
  await unlinkChild(parent, name, roots, hook)
  counters.entries += 1
  if (counters.entries > maxEntries) throw new EntryLimitExceeded()
}

/**
 * 删除文件或目录(递归,不跟随目录内符号链接)。
 * 根、`.eterna` 及其下、解析后等于工作区根/账号根 → 400 invalid-delete;
 * 源 `path` 本身是符号链接 → 403 outside-workspace(指向工作区内/外一律拒绝,§7.2/A7)。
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
  return withWorkspaceLock(opts.accountRoot, async () => {
    const scope = new HandleScope()
    try {
      const roots = await prepareRoots(workspaceRoot, opts.accountRoot)
      const workspaceHandle = scope.track(await openRootDir(roots.workspaceRoot, roots, opts.hook, 'open-workspace-root'))
      const parentSegs = parsed.segments.slice(0, -1)
      const name = parsed.segments[parsed.segments.length - 1] ?? ''
      const parent = await walkFromWorkspace(workspaceHandle, parentSegs, roots, opts.hook, scope)
      const real = join(parent.realPath, name)
      // 真实路径保护:经根内符号链接别名指向 `.eterna` 下 → 400 invalid-delete(不只看字面首段)
      if (isProtectedReal(real, roots)) return workspaceFileFail('invalid-delete', '不允许删除此项目')
      const info = await lstatChild(parent, name, roots, opts.hook)
      if (info === undefined) return workspaceFileFail('not-found', '源文件或目标目录不存在')
      // A7:源 path 本身是符号链接(无论指向工作区内/外)一律拒绝,不删除链接也不跟随
      if (info.isSymbolicLink()) return workspaceFileFail('outside-workspace', '路径超出工作区')
      if (!withinReal(real, roots.wsReal) || !withinReal(real, roots.acReal)) {
        return workspaceFileFail('outside-workspace', '路径超出工作区')
      }
      if (info.isDirectory()) {
        if (real === roots.wsReal || real === roots.acReal || real === roots.accountRoot) {
          return workspaceFileFail('invalid-delete', '不允许删除此项目')
        }
      } else if (!info.isFile()) {
        return workspaceFileFail('io-error', '不支持的文件类型')
      }
      const maxEntries = maxEntriesOf(opts)
      // 先计数(与 move 一致):超 maxEntries 或目录深度超 MAX_TREE_DEPTH → 413 too-large,不删除任何内容;
      // 目录内符号链接也计入(skippedLinks=false),与删除时 unlink 的实际条目数同口径。
      // 预检通过后开始删除:中途 I/O/EMFILE 失败时已删部分不回滚。
      const preCount: TreeCount = { entries: 0, skippedLinks: 0 }
      await countDirTree(parent, name, info, roots, opts.hook, preCount, maxEntries, 0, true)
      const counters: DeleteCounters = { entries: 0 }
      await removeTreeUnderHandle(parent, name, info, roots, opts.hook, counters, maxEntries, true, 0)
      return { ok: true, path: parsed.rel, entries: counters.entries }
    } catch (error) {
      return mapFsError(error)
    } finally {
      await scope.closeAll()
    }
  })
}

// ── 上传落盘(§4.6/§5.5) ─────────────────────────────────────────────────────

/**
 * 把已写入临时文件的上传内容落盘到 targetDir/name(不覆盖,最终 0o644;目标目录内临时文件 0o600)。
 * tempFile 由本函数在任意退出路径删除(含失败/冲突);返回 bytes 供审计。
 * targetDir 在 `.eterna` 下 → 403 forbidden(架构师决定 #2)。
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
      return workspaceFileFail('forbidden', '不允许操作此目录')
    }
    const sanitized = sanitizeFileName(rawNameInput)
    if (!sanitized.ok) return workspaceFileFail('invalid-name', sanitized.message)
    if (!isAbsolute(opts.accountRoot)) return workspaceFileFail('internal', '账号工作区路径不合法')
    const name = sanitized.name
    const destRel = relOf(target.rel, name)
    return await withWorkspaceLock(opts.accountRoot, async () => {
      const scope = new HandleScope()
      try {
        let tempInfo: TempFileInfo
        try {
          tempInfo = await inspectTempFile(tempFile)
        } catch (error) {
          if (error instanceof SafeFsError && error.code === 'not-found') {
            return workspaceFileFail('not-found', '上传临时文件不存在')
          }
          return mapFsError(error)
        }
        const roots = await prepareRoots(workspaceRoot, opts.accountRoot)
        const workspaceHandle = scope.track(await openRootDir(roots.workspaceRoot, roots, opts.hook, 'open-workspace-root'))
        const targetDir = await walkFromWorkspace(workspaceHandle, target.segments, roots, opts.hook, scope)
        if (target.segments.length > 0 && isProtectedReal(targetDir.realPath, roots)) {
          return workspaceFileFail('forbidden', '不允许操作此目录')
        }
        const destReal = join(targetDir.realPath, name)
        if (isProtectedReal(destReal, roots)) {
          return workspaceFileFail('forbidden', '不允许操作此目录')
        }
        if (!withinReal(destReal, roots.wsReal) || !withinReal(destReal, roots.acReal)) {
          return workspaceFileFail('outside-workspace', '路径超出工作区')
        }
        if (await lstatChild(targetDir, name, roots, opts.hook) !== undefined) {
          return workspaceFileFail('already-exists', '目标目录已有同名项目')
        }
        const published = await publishFileViaTemp(
          { kind: 'temp', tempFile, tempInfo }, targetDir, name, FINAL_UPLOAD_MODE, roots, opts,
        )
        if (!published.ok) return published.failure ?? workspaceFileFail('io-error', '文件操作失败')
        return { ok: true, path: destRel, entries: 1, bytes: published.bytes ?? tempInfo.size }
      } catch (error) {
        return mapFsError(error)
      } finally {
        await scope.closeAll()
      }
    })
  } finally {
    await deleteTempFileQuiet(tempFile)
  }
}
