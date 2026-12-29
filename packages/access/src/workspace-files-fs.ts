/**
 * workspace-files 句柄安全文件系统层(PR #250 评审 B1 TOCTOU 修复)。
 *
 * 统一抽象:
 * - Linux(存在 /proc/self/fd):目录 open(O_RDONLY|O_DIRECTORY|O_NOFOLLOW) 后,子项通过
 *   /proc/self/fd/<fd>/<name> 访问(内核按已打开目录解析,事后替换路径不改变目标);
 *   每次打开后用 realpath('/proc/self/fd/<fd>') 确认句柄真实路径在会话工作区根与账号根内、
 *   且等于校验通过的路径;每次系统调用前后再复核句柄真实路径(防打开后目录被整体替换);
 *   复制源文件 O_NOFOLLOW 打开并经 fd 读取;子目录逐层用句柄打开(O_NOFOLLOW)。
 * - 非 Linux(macOS 开发/单测无 /proc/self/fd,且 /dev/fd 不可遍历):在每个系统调用前
 *   重新做路径 realpath + lstat(dev/ino、非符号链接)复核并与已验证路径严格比对,
 *   新建/打开条目用 O_NOFOLLOW。残余风险:复核与实际路径系统调用之间仍有极窄窗口
 *   (纯 Node 无 openat2(RESOLVE_BENEATH) 原子约束);生产为 Linux 容器,走句柄隔离。
 */
import { constants as FS } from 'node:fs'
import type { Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { WorkspaceFileErrorCode } from './workspace-files-ops.ts'

export type HandleHook = (event: string, path: string) => void | Promise<void>

export class SafeFsError extends Error {
  readonly code: WorkspaceFileErrorCode
  constructor(code: WorkspaceFileErrorCode, message?: string) {
    super(message ?? code)
    this.code = code
  }
}

export interface Roots {
  readonly workspaceRoot: string
  readonly accountRoot: string
  /** 实解析后的会话工作区根与账号根(用于真实路径双根判定)。 */
  readonly wsReal: string
  readonly acReal: string
}

export interface DirHandle {
  /** 访问子项的基础路径:Linux 为 /proc/self/fd/<fd>;非 Linux 为校验后的真实路径。 */
  readonly path: string
  /** 打开时校验通过的真实路径。 */
  readonly realPath: string
  readonly dev: number
  readonly ino: number
  readonly fd: number | undefined
  close(): Promise<void>
}

const IS_LINUX = process.platform === 'linux'

export function errnoOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function isMissingErrno(code: string | undefined): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * 打开目录失败时的错误归类。Linux O_NOFOLLOW+O_DIRECTORY 打开符号链接报 ELOOP/ENOTDIR;
 * macOS 报 ENOTDIR。用 lstat 区分「符号链接(逃逸)」与「真实非目录/缺失」。
 */
async function mapDirOpenError(openPath: string, error: unknown): Promise<SafeFsError> {
  const code = errnoOf(error)
  if (code === 'ELOOP') return new SafeFsError('outside-workspace', '路径超出工作区')
  if (code === 'ENOTDIR') {
    const cur = await lstat(openPath).catch(() => undefined)
    if (cur === undefined) return new SafeFsError('not-found', '源文件或目标目录不存在')
    if (cur.isSymbolicLink()) return new SafeFsError('outside-workspace', '路径超出工作区')
    return new SafeFsError('not-directory', '目标不是目录')
  }
  if (code === 'ENOENT') return new SafeFsError('not-found', '源文件或目标目录不存在')
  return new SafeFsError('io-error', '文件操作失败')
}

export function withinReal(abs: string, root: string): boolean {
  const a = resolve(abs)
  const r = resolve(root)
  return a === r || a.startsWith(r + sep)
}

function withinRoots(real: string, roots: Roots): boolean {
  return withinReal(real, roots.wsReal) && withinReal(real, roots.acReal)
}

async function realpathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

/** 解析并校验双根真实路径。workspaceRoot 允许是根内符号链接(按 realpath 判定)。 */
export async function prepareRoots(workspaceRoot: string, accountRoot: string): Promise<Roots> {
  if (!isAbsolute(workspaceRoot) || !isAbsolute(accountRoot)) {
    throw new SafeFsError('internal', '账号工作区路径不合法')
  }
  const acReal = (await realpathOrUndefined(accountRoot)) ?? resolve(accountRoot)
  const wsReal = (await realpathOrUndefined(workspaceRoot)) ?? resolve(workspaceRoot)
  if (!withinReal(wsReal, acReal)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  return { workspaceRoot: resolve(workspaceRoot), accountRoot: resolve(accountRoot), wsReal, acReal }
}

function fdPath(handle: DirHandle, name?: string): string {
  const base = handle.path
  if (name === undefined) return base
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`
}

/**
 * 复核目录句柄当前真实路径仍等于打开时校验通过的路径且仍在双根内。
 * Linux: realpath(/proc/self/fd/<fd>);非 Linux: realpath(realPath)+lstat(dev/ino)。
 */
export async function verifyHandle(handle: DirHandle, roots: Roots): Promise<void> {
  if (IS_LINUX && handle.fd !== undefined) {
    let cur: string
    try {
      cur = await realpath(handle.path)
    } catch {
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    if (cur !== handle.realPath || !withinRoots(cur, roots)) {
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return
  }
  const cur = await realpathOrUndefined(handle.realPath)
  if (cur === undefined || cur !== handle.realPath || !withinRoots(cur, roots)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  let info: Stats
  try {
    info = await lstat(handle.realPath)
  } catch {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  if (info.isSymbolicLink() || !info.isDirectory() || info.dev !== handle.dev || info.ino !== handle.ino) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
}

async function makeHandleFromFd(fh: FileHandle, expectedReal: string, path: string, roots: Roots): Promise<DirHandle> {
  const st = await fh.stat()
  if (!st.isDirectory()) {
    await fh.close().catch(() => {})
    throw new SafeFsError('not-directory', '目标不是目录')
  }
  if (!withinRoots(expectedReal, roots)) {
    await fh.close().catch(() => {})
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  const handle: DirHandle = {
    path,
    realPath: expectedReal,
    dev: st.dev,
    ino: st.ino,
    fd: IS_LINUX ? fh.fd : undefined,
    async close(): Promise<void> {
      await fh.close().catch(() => {})
    },
  }
  return handle
}

/** 打开根目录句柄(workspaceRoot 本身允许根内符号链接,但真实路径必须在双根内)。 */
export async function openRootDir(absPath: string, roots: Roots, hook?: HandleHook, event = 'open-root'): Promise<DirHandle> {
  const native = resolve(absPath)
  await hook?.(event, native)
  const real = await realpathOrUndefined(native)
  if (real === undefined) {
    throw new SafeFsError('not-found', '源文件或目标目录不存在')
  }
  if (!withinRoots(real, roots)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  let fh: FileHandle
  try {
    fh = await open(native, FS.O_RDONLY | FS.O_DIRECTORY)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    if (code === 'ELOOP') throw new SafeFsError('outside-workspace', '路径超出工作区')
    throw error
  }
  const expected = real
  if (IS_LINUX) {
    const fdReal = await realpathOrUndefined(`/proc/self/fd/${fh.fd}`)
    if (fdReal === undefined || fdReal !== real || !withinRoots(fdReal, roots)) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return await makeHandleFromFd(fh, expected, `/proc/self/fd/${fh.fd}`, roots)
  }
  const st = await fh.stat()
  await fh.close().catch(() => {})
  if (!st.isDirectory()) throw new SafeFsError('not-directory', '目标不是目录')
  // 非 Linux:重新 lstat 期望路径,确认仍非符号链接且 dev/ino 与已打开句柄一致
  const after = await lstat(expected).catch(() => undefined)
  if (after === undefined || after.isSymbolicLink() || !after.isDirectory() || after.dev !== st.dev || after.ino !== st.ino) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  const rereal = await realpathOrUndefined(expected)
  if (rereal === undefined || rereal !== expected || !withinRoots(rereal, roots)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  return {
    path: expected,
    realPath: expected,
    dev: st.dev,
    ino: st.ino,
    fd: undefined,
    async close(): Promise<void> {},
  }
}

/**
 * 打开 parent 句柄下的子目录(name 为单段)。
 * - 普通目录:O_DIRECTORY|O_NOFOLLOW 打开并确认真实路径 = parent.realPath/name;
 * - 根内符号链接:realpath 后确认仍在双根内,再对真实路径 O_DIRECTORY|O_NOFOLLOW 打开;
 * - 非目录:not-directory;缺失:not-found;指向根外:outside-workspace。
 */
export async function openChildDir(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook, event = 'open-dir'): Promise<DirHandle> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.(event, childAccess)
  await verifyHandle(parent, roots)
  let info: Stats
  try {
    info = await lstat(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
  if (info.isSymbolicLink()) {
    let real: string | undefined
    try {
      real = await realpath(childAccess)
    } catch (error) {
      const code = errnoOf(error)
      if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
      if (code === 'ELOOP') throw new SafeFsError('outside-workspace', '路径超出工作区')
      throw error
    }
    if (!withinRoots(real, roots)) {
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return await openRealChildDir(real, real, roots)
  }
  if (!info.isDirectory()) {
    throw new SafeFsError('not-directory', '目标不是目录')
  }
  const expectedReal = join(parent.realPath, name)
  if (IS_LINUX && parent.fd !== undefined) {
    let fh: FileHandle
    try {
      fh = await open(childAccess, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW)
    } catch (error) {
      const mapped = await mapDirOpenError(childAccess, error)
      if (mapped.code === 'io-error') throw error
      if (mapped.code === 'not-directory') throw new SafeFsError('outside-workspace', '路径超出工作区')
      throw mapped
    }
    const fdReal = await realpathOrUndefined(`/proc/self/fd/${fh.fd}`)
    if (fdReal === undefined || fdReal !== expectedReal || !withinRoots(fdReal, roots)) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return await makeHandleFromFd(fh, fdReal, `/proc/self/fd/${fh.fd}`, roots)
  }
  // 非 Linux:以真实路径 O_NOFOLLOW 打开并比对 dev/ino
  return await openRealChildDir(expectedReal, expectedReal, roots, info)
}

async function openRealChildDir(openPath: string, expectedReal: string, roots: Roots, expected?: Stats): Promise<DirHandle> {
  let fh: FileHandle
  try {
    fh = await open(openPath, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW)
  } catch (error) {
    const mapped = await mapDirOpenError(openPath, error)
    if (mapped.code === 'io-error') throw error
    throw mapped
  }
  const st = await fh.stat()
  if (!st.isDirectory()) {
    await fh.close().catch(() => {})
    throw new SafeFsError('not-directory', '目标不是目录')
  }
  if (expected !== undefined && (st.dev !== expected.dev || st.ino !== expected.ino)) {
    await fh.close().catch(() => {})
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  if (IS_LINUX) {
    const fdReal = await realpathOrUndefined(`/proc/self/fd/${fh.fd}`)
    if (fdReal === undefined || fdReal !== expectedReal || !withinRoots(fdReal, roots)) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return await makeHandleFromFd(fh, fdReal, `/proc/self/fd/${fh.fd}`, roots)
  }
  await fh.close().catch(() => {})
  const after = await lstat(openPath).catch(() => undefined)
  if (after === undefined || after.isSymbolicLink() || !after.isDirectory() || after.dev !== st.dev || after.ino !== st.ino) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  const rereal = await realpathOrUndefined(openPath)
  if (rereal === undefined || rereal !== expectedReal || !withinRoots(rereal, roots)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  return {
    path: expectedReal,
    realPath: expectedReal,
    dev: st.dev,
    ino: st.ino,
    fd: undefined,
    async close(): Promise<void> {},
  }
}

/** 已打开文件的句柄路径(Linux /proc/self/fd/<fd>;macOS /dev/fd/<fd>)。 */
export function filePathOf(handle: FileHandle): string {
  return IS_LINUX ? `/proc/self/fd/${handle.fd}` : `/dev/fd/${handle.fd}`
}

/**
 * 打开 parent 句柄下的真实子目录(绝不跟随符号链接;用于 delete 递归与 copy 源目录)。
 * 先 lstat 拒绝符号链接/非目录/缺失,再以 O_DIRECTORY|O_NOFOLLOW 打开并比对 dev/ino 与 lstat(及 expected)。
 */
export async function openDirNoFollow(
  parent: DirHandle, name: string, roots: Roots, expected?: Stats, hook?: HandleHook, event = 'open-dir-nofollow',
): Promise<DirHandle> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  let info: Stats
  try {
    info = await lstat(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
  if (info.isSymbolicLink()) throw new SafeFsError('outside-workspace', '路径超出工作区')
  if (!info.isDirectory()) throw new SafeFsError('not-directory', '目标不是目录')
  if (expected !== undefined && (info.dev !== expected.dev || info.ino !== expected.ino)) {
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  await hook?.(event, childAccess)
  await verifyHandle(parent, roots)
  const expectedReal = join(parent.realPath, name)
  if (IS_LINUX && parent.fd !== undefined) {
    let fh: FileHandle
    try {
      fh = await open(childAccess, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW)
    } catch (error) {
      const mapped = await mapDirOpenError(childAccess, error)
      if (mapped.code === 'io-error') throw error
      if (mapped.code === 'not-directory') throw new SafeFsError('outside-workspace', '路径超出工作区')
      throw mapped
    }
    const st = await fh.stat()
    if (!st.isDirectory() || st.dev !== info.dev || st.ino !== info.ino) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    const fdReal = await realpathOrUndefined(`/proc/self/fd/${fh.fd}`)
    if (fdReal === undefined || fdReal !== expectedReal || !withinRoots(fdReal, roots)) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
    return await makeHandleFromFd(fh, fdReal, `/proc/self/fd/${fh.fd}`, roots)
  }
  return await openRealChildDir(expectedReal, expectedReal, roots, info)
}

export interface ResolvedDir {
  readonly handle: DirHandle
  /** 返回句柄链上除根之外新打开的句柄(调用方统一 dispose)。 */
  readonly opened: readonly DirHandle[]
}

/** 从根句柄逐段解析目录(每层 O_NOFOLLOW;根内符号链接经 realpath 校验后放行)。 */
export async function resolveDirWalk(
  rootHandle: DirHandle, segments: readonly string[], roots: Roots, hook?: HandleHook,
): Promise<ResolvedDir> {
  const opened: DirHandle[] = []
  let current = rootHandle
  try {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i] ?? ''
      const isLast = i === segments.length - 1
      let child: DirHandle
      try {
        child = await openChildDir(current, seg, roots, hook)
      } catch (error) {
        if (error instanceof SafeFsError && error.code === 'not-directory' && !isLast) {
          throw new SafeFsError('not-found', '源文件或目标目录不存在')
        }
        throw error
      }
      opened.push(child)
      current = child
    }
    return { handle: current, opened }
  } catch (error) {
    for (const h of opened) await h.close()
    throw error
  }
}

/** lstat 目录句柄下的子项(不跟随符号链接;缺失返回 undefined)。 */
export async function lstatChild(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook, event = 'lstat'): Promise<Stats | undefined> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.(event, childAccess)
  await verifyHandle(parent, roots)
  try {
    return await lstat(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) return undefined
    throw error
  }
}

/** 列出目录句柄下条目名(不跟随符号链接)。 */
export async function readdirHandle(parent: DirHandle, roots: Roots, hook?: HandleHook): Promise<string[]> {
  await verifyHandle(parent, roots)
  await hook?.('readdir', parent.realPath)
  await verifyHandle(parent, roots)
  try {
    return await readdir(fdPath(parent))
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
}

/** 已打开的源常规文件(经句柄读取;不跟随符号链接)。 */
export interface OpenedSourceFile {
  readonly handle: FileHandle
  readonly stat: Stats
  readonly realPath: string
}

export async function openSourceFile(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook): Promise<OpenedSourceFile> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  let info: Stats
  try {
    info = await lstat(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
  if (info.isSymbolicLink()) throw new SafeFsError('outside-workspace', '路径超出工作区')
  if (!info.isFile()) throw new SafeFsError('io-error', '不支持的文件类型')
  await hook?.('open-file', childAccess)
  await verifyHandle(parent, roots)
  let fh: FileHandle
  try {
    fh = await open(childAccess, FS.O_RDONLY | FS.O_NOFOLLOW)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new SafeFsError('outside-workspace', '路径超出工作区')
    throw error
  }
  let st: Stats
  try {
    st = await fh.stat()
  } catch (error) {
    await fh.close().catch(() => {})
    throw error
  }
  if (!st.isFile()) {
    await fh.close().catch(() => {})
    throw new SafeFsError('io-error', '不支持的文件类型')
  }
  if (st.dev !== info.dev || st.ino !== info.ino) {
    await fh.close().catch(() => {})
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  const expectedReal = join(parent.realPath, name)
  let real: string | undefined
  if (IS_LINUX) {
    real = await realpathOrUndefined(`/proc/self/fd/${fh.fd}`)
  } else {
    real = await realpathOrUndefined(expectedReal)
    if (real === expectedReal) {
      const after = await lstat(expectedReal).catch(() => undefined)
      if (after === undefined || after.isSymbolicLink() || after.dev !== st.dev || after.ino !== st.ino) {
        real = undefined
      }
    }
  }
  if (real === undefined || real !== expectedReal || !withinRoots(real, roots)) {
    await fh.close().catch(() => {})
    throw new SafeFsError('outside-workspace', '路径超出工作区')
  }
  return { handle: fh, stat: st, realPath: real }
}

/** 在目录句柄下独占创建临时文件(0o600;O_CREAT|O_EXCL|O_NOFOLLOW)。 */
export async function createTempChild(parent: DirHandle, tmpName: string, roots: Roots, hook?: HandleHook): Promise<FileHandle> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, tmpName)
  await hook?.('create-temp', childAccess)
  await verifyHandle(parent, roots)
  let fh: FileHandle
  try {
    fh = await open(childAccess, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600)
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST') throw new SafeFsError('already-exists', '目标目录已有同名项目')
    throw error
  }
  const st = await fh.stat()
  if (!st.isFile()) {
    await fh.close().catch(() => {})
    throw new SafeFsError('io-error', '不支持的文件类型')
  }
  // 非 Linux 无目录 fd 隔离:重新 lstat 确认刚创建的临时名仍是同一常规文件(未被替换/符号链接)
  if (!IS_LINUX) {
    const after = await lstat(childAccess).catch(() => undefined)
    if (after === undefined || after.isSymbolicLink() || !after.isFile() || after.dev !== st.dev || after.ino !== st.ino) {
      await fh.close().catch(() => {})
      throw new SafeFsError('outside-workspace', '路径超出工作区')
    }
  }
  return fh
}

/** 在目录句柄下 mkdir(独占;EEXIST → already-exists)。 */
export async function mkdirChild(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook): Promise<void> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.('mkdir', childAccess)
  await verifyHandle(parent, roots)
  try {
    await mkdir(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST') throw new SafeFsError('already-exists', '目标目录已有同名项目')
    throw error
  }
}

/** 在目录句柄下 link(tmpName → destName);EEXIST → already-exists,不支持返回 false。 */
export async function linkChild(parent: DirHandle, tmpName: string, destName: string, roots: Roots, hook?: HandleHook): Promise<boolean> {
  await verifyHandle(parent, roots)
  const from = fdPath(parent, tmpName)
  const to = fdPath(parent, destName)
  await hook?.('link', to)
  await verifyHandle(parent, roots)
  try {
    await link(from, to)
    return true
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST') throw new SafeFsError('already-exists', '目标目录已有同名项目')
    if (code === 'EPERM' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV' || code === 'EMLINK') {
      return false
    }
    throw error
  }
}

/** 同目录句柄下 rename(from → to)。 */
export async function renameChild(parent: DirHandle, fromName: string, toName: string, roots: Roots, hook?: HandleHook): Promise<void> {
  await verifyHandle(parent, roots)
  const from = fdPath(parent, fromName)
  const to = fdPath(parent, toName)
  await hook?.('rename', to)
  await verifyHandle(parent, roots)
  try {
    await rename(from, to)
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new SafeFsError('already-exists', '目标目录已有同名项目')
    throw error
  }
}

/** 跨目录句柄 rename(move);可注入 seam(模拟 EXDEV 等)。 */
export async function renameBetween(
  srcParent: DirHandle, srcName: string, destParent: DirHandle, destName: string,
  roots: Roots, hook?: HandleHook,
  seam?: (src: string, dest: string) => Promise<void>,
): Promise<void> {
  await verifyHandle(srcParent, roots)
  await verifyHandle(destParent, roots)
  const from = fdPath(srcParent, srcName)
  const to = fdPath(destParent, destName)
  await hook?.('rename', to)
  await verifyHandle(srcParent, roots)
  await verifyHandle(destParent, roots)
  if (seam !== undefined) {
    await seam(from, to)
    return
  }
  try {
    await rename(from, to)
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new SafeFsError('already-exists', '目标目录已有同名项目')
    throw error
  }
}

/** 在目录句柄下 unlink 条目(不跟随符号链接)。 */
export async function unlinkChild(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook): Promise<void> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.('unlink', childAccess)
  await verifyHandle(parent, roots)
  try {
    await unlink(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
}

/** 在目录句柄下 rmdir 空目录。 */
export async function rmdirChild(parent: DirHandle, name: string, roots: Roots, hook?: HandleHook): Promise<void> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.('rmdir', childAccess)
  await verifyHandle(parent, roots)
  try {
    await rmdir(childAccess)
  } catch (error) {
    const code = errnoOf(error)
    if (isMissingErrno(code)) throw new SafeFsError('not-found', '源文件或目标目录不存在')
    throw error
  }
}

/** 在目录句柄下 chmod 条目(目录复制保留源 mode / 上传落盘前设置最终权限用)。 */
export async function chmodChild(parent: DirHandle, name: string, mode: number, roots: Roots, hook?: HandleHook): Promise<void> {
  await verifyHandle(parent, roots)
  const childAccess = fdPath(parent, name)
  await hook?.('chmod-final', childAccess)
  await verifyHandle(parent, roots)
  await chmod(childAccess, mode)
}

/**
 * 尽力清理 parent 下的条目(内部临时文件/回滚目标树用;绝不跟随符号链接)。
 * Linux:经已打开的目录 fd(/proc/self/fd/<fd>/<name>)递归,即使目录事后被重命名/替换仍清理原目录对象;
 * 非 Linux:仅在 verifyHandle 复核通过时按路径递归清理,否则放弃(路径已被替换,避免误删他处)。
 */
export async function removeEntryLenient(parent: DirHandle, name: string, roots: Roots): Promise<void> {
  if (parent.fd === undefined) {
    try {
      await verifyHandle(parent, roots)
    } catch {
      return
    }
  }
  await removeRecursive(fdPath(parent, name))
}

async function removeRecursive(target: string): Promise<void> {
  let info: Stats
  try {
    info = await lstat(target)
  } catch {
    return
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    let names: string[]
    try {
      names = await readdir(target)
    } catch {
      return
    }
    for (const child of names) await removeRecursive(fdPathOf(target, child))
    try {
      await rmdir(target)
    } catch {
      // 尽力清理
    }
    return
  }
  try {
    await unlink(target)
  } catch {
    // 尽力清理
  }
}

function fdPathOf(base: string, name: string): string {
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`
}

/** 经句柄流式复制源文件到目标临时 FileHandle,返回字节数。 */
export async function copyHandleToHandle(src: FileHandle, dst: FileHandle): Promise<number> {
  const buf = Buffer.allocUnsafe(64 * 1024)
  let pos = 0
  let total = 0
  for (;;) {
    const { bytesRead } = await src.read(buf, 0, buf.length, pos)
    if (bytesRead === 0) break
    let written = 0
    while (written < bytesRead) {
      const { bytesWritten } = await dst.write(buf, written, bytesRead - written)
      written += bytesWritten
    }
    pos += bytesRead
    total += bytesRead
  }
  return total
}

/** 把上传临时文件写入目标临时 FileHandle(0o600),返回字节数。 */
export async function copyTempFileIntoHandle(tempFile: string, dst: FileHandle): Promise<number> {
  const src = await open(tempFile, FS.O_RDONLY | FS.O_NOFOLLOW)
  try {
    return await copyHandleToHandle(src, dst)
  } finally {
    await src.close().catch(() => {})
  }
}

/** 上传临时文件大小(字节)。 */
export async function sizeOfTempFile(tempFile: string): Promise<number> {
  const info = await stat(tempFile)
  return info.size
}
