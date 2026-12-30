/**
 * 会话附件落盘工作区(79 号设计 §5-§9、80 号开发文档步骤 1)。
 *
 * 上传成功后把文件/图片副本保存到当前会话工作目录:
 *   <cwd>/attachments/<内容哈希前 12 位>/<清洗后的原文件名>
 * 图片文件名按 mediaType 定扩展名(无 name → image.<ext>)。
 * - 不覆盖:目标已存在同名普通文件即视为该附件的副本,沿用;symlink/非常规文件告警不写。
 * - 逐级 lstat 拒绝 symlink(cwd/attachments/<hash12>/目标),realpath 复核仍在账号根内。
 * - 符号链接替换竞争(TOCTOU,§9.3.1):逐级检查通过后写入基于已打开的目录句柄进行
 *   (Linux '/proc/self/fd/<dirfd>/<name>' 相对已打开目录 fd 解析);写入后 sha256
 *   校验通过同一个已打开的文件句柄回读;落位前再次核对句柄真实路径。
 *   当前环境做不到基于句柄(如 macOS /dev/fd 不支持子路径)才走降级路径:每次系统
 *   调用前重新 realpath/lstat 比对,目标与临时文件一律 O_CREAT|O_EXCL|O_NOFOLLOW;
 *   剩余风险:比对与系统调用之间仍有窗口(PR 说明记录)。
 * - 镜像任何失败只告警(审计+logger),绝不抛回上传调用方;上传结果原样返回。
 * - 系统提示说明段注册:经 systemPrompt.section 注册 createAttachmentWorkspaceSection()。
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, lstatSync, realpathSync, type BigIntStats, type Stats } from 'node:fs'
import {
  link, lstat, mkdir, open, readlink, realpath, rename, unlink,
  type FileHandle,
} from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { symbols } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { AccessAuditEvent } from './audit.ts'
import { userRootFor } from './tenant.ts'
import { withinRoot } from './within-root.ts'

// ───────────────────────── 常量 ─────────────────────────

const FILE_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const MAX_NAME_BYTES = 255
const O_NOFOLLOW = fsConstants.O_NOFOLLOW
const O_DIRECTORY = fsConstants.O_DIRECTORY
const O_RDONLY = fsConstants.O_RDONLY
const O_RDWR = fsConstants.O_RDWR
const O_CREAT = fsConstants.O_CREAT
const O_EXCL = fsConstants.O_EXCL
const OPEN_DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW

export const ATTACHMENT_WORKSPACE_SECTION_NAME = 'runtime.access.attachment-workspace'
export const ATTACHMENT_WORKSPACE_SECTION_ORDER = 9090
/** 定稿文案(79 号 §8.3,O7 已决定):三行,不向模型解释哈希目录规则。 */
export const ATTACHMENT_WORKSPACE_SECTION_TEXT = `[attachment-workspace]
用户上传到会话的附件会同时保存在当前工作目录的 attachments/ 目录下，文件名与上传时相同。
附件句柄或说明中给出的路径如果位于这个目录下，它就是可读写的工作副本，可以直接读写，不需要再复制；修改后的副本就是后续使用的版本。`

// ───────────────────────── 纯函数:命名与路径 ─────────────────────────

function isWindowsDeviceName(name: string): boolean {
  const dot = name.indexOf('.')
  const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]+$/u, '')
  return WINDOWS_DEVICE_NAME.test(stem)
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0
  let prefix = ''
  for (const character of Buffer.from(value).toString('utf8')) {
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > maxBytes) break
    prefix += character
    bytes += characterBytes
  }
  return prefix
}

/** 复刻上游 fileLeafName(file-store.ts:47-58),对 fileLeafName 结果幂等。 */
export function sanitizeAttachmentFileName(value: string | undefined): string {
  if (value === undefined) return 'file'
  const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  let clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '')
  if (isWindowsDeviceName(clean)) clean = `_${clean}`
  clean = utf8Prefix(clean, MAX_NAME_BYTES).replace(/[. ]+$/u, '')
  if (clean === '' || clean === '.' || clean === '..') return 'file'
  return clean
}

/** mediaType → 规范扩展名(79 号 §5.4);未知抛 Error(bad-media-type)。 */
function extOf(mediaType: string): string {
  switch (mediaType) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/webp': return '.webp'
    case 'image/gif': return '.gif'
    default: throw new Error(`unsupported media type: ${mediaType}`)
  }
}

/** 图片副本文件名(79 号 §5.4/§5.5):有 name 保留清洗后主名+按 mediaType 定扩展名;无 name → image.<ext>。 */
export function imageCopyName(ref: { attachmentId: string; mediaType: string; name?: string }): string {
  const wantExt = extOf(ref.mediaType)
  if (ref.name === undefined || ref.name === '') return `image${wantExt}`
  const cleaned = sanitizeAttachmentFileName(ref.name)
  const curExt = extname(cleaned)
  let stem = curExt === '' ? cleaned : cleaned.slice(0, -curExt.length)
  if (stem === '' || stem === '.' || stem === '..') stem = 'file'
  if (isWindowsDeviceName(stem) || isWindowsDeviceName(stem + wantExt)) stem = `_${stem}`
  let finalName = `${stem}${wantExt}`
  if (Buffer.byteLength(finalName) > MAX_NAME_BYTES) {
    stem = utf8Prefix(stem, MAX_NAME_BYTES - Buffer.byteLength(wantExt)).replace(/[. ]+$/u, '')
    if (stem === '') stem = 'file'
    finalName = `${stem}${wantExt}`
  }
  return finalName
}

/** attachmentId = sha256:<64 lowercase hex> → 前 12 位;非法抛 Error。 */
export function contentHash12Of(attachmentId: string): string {
  const match = FILE_ID_PATTERN.exec(attachmentId)
  if (match === null) throw new Error('invalid attachment id')
  return (match[1] as string).slice(0, 12)
}

export function workspaceAttachmentDir(cwd: string): string {
  return join(cwd, 'attachments')
}

export function attachmentCopyDir(cwd: string, hash12: string): string {
  return join(cwd, 'attachments', hash12)
}

/** 单一确定路径:join(cwd, 'attachments', contentHash12Of(id), copyName(ref))。 */
export function attachmentCopyPath(
  cwd: string,
  ref: { attachmentId: string; name?: string; mediaType?: string },
): string {
  const name = ref.mediaType !== undefined
    ? imageCopyName({
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      ...(ref.name === undefined ? {} : { name: ref.name }),
    })
    : sanitizeAttachmentFileName(ref.name)
  return join(cwd, 'attachments', contentHash12Of(ref.attachmentId), name)
}

/**
 * fileHostPath 包装用(79 号 §7.4):文件 ref 的单一确定副本路径
 * `join(cwd, 'attachments', contentHash12Of(id), sanitizeAttachmentFileName(name))`。
 * 不按 mediaType 换名(图片 ref 不走 fileHostPath;误调用时按原名查,不命中即回退)。
 */
export function resolveCopyPath(
  cwd: string,
  ref: { attachmentId: string; name?: string; mediaType?: string },
): string {
  return join(cwd, 'attachments', contentHash12Of(ref.attachmentId), sanitizeAttachmentFileName(ref.name))
}

/** 仅用于 realpath 复核;不能替代逐级 lstat(withinRoot 跟随 symlink)。 */
export function withinAccountRoot(path: string, accountRoot: string): boolean {
  return withinRoot(path, accountRoot)
}

/**
 * 从 root 起逐段 lstat:root 必须是真实目录(非 symlink);每段存在、非 symlink、是目录。
 * 任一段不存在/symlink/非目录 → false。
 */
export async function isSymlinkFreePath(root: string, segments: readonly string[]): Promise<boolean> {
  try {
    const rootStat = await lstat(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
    let current = root
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) return false
      current = join(current, segment)
      let stat: Stats
      try {
        stat = await lstat(current)
      } catch {
        return false
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * fileHostPath 包装校验(79 号 §7.4,同步热路径):返回副本路径之前必须全部满足:
 * - cwd 在账号根内;accountRoot → cwd 各段及 attachments/、attachments/<hash12>/ 逐级
 *   lstat 非 symlink 且是目录;
 * - candidate 形状为 <cwd>/attachments/<hash12>/<name>(三段、无 ..);
 * - 目标 lstat 存在、isFile() 且不是符号链接(目录/FIFO 等非常规文件拒绝);
 * - realpath(candidate) 仍在账号根内;
 * - 任一步异常 → false;不校验内容哈希、不读文件。
 */
export function isRegularFileNonSymlinkWithinAccount(
  candidate: string,
  cwd: string,
  accountRoot: string,
): boolean {
  try {
    if (!isAbsolute(cwd) || !withinRoot(cwd, accountRoot)) return false
    const cwdSegments = relSegments(accountRoot, cwd)
    if (cwdSegments === undefined) return false
    const rel = relative(resolve(cwd), resolve(candidate))
    if (rel === '' || isAbsolute(rel)) return false
    const parts = rel.split(sep)
    if (parts.length !== 3 || parts[0] !== 'attachments') return false
    if (parts.some(part => part === '' || part === '.' || part === '..' || part.includes('\\'))) return false
    const rootStat = lstatSync(accountRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
    let current = accountRoot
    for (const segment of [...cwdSegments, parts[0] as string, parts[1] as string]) {
      if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) return false
      current = join(current, segment)
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false
    }
    const targetStat = lstatSync(candidate)
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) return false
    const real = realpathSync(candidate)
    return withinRoot(real, accountRoot)
  } catch {
    return false
  }
}

/** accountRoot 到 target 的相对段(规范化后;含 '..' 或绝对路径差异 → undefined)。 */
function relSegments(root: string, target: string): string[] | undefined {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return []
  if (isAbsolute(rel)) return undefined
  const segments = rel.split(sep).filter(s => s !== '' && s !== '.')
  if (segments.some(s => s === '..')) return undefined
  return segments
}

// ───────────────────────── 目录句柄链(§9.3.1) ─────────────────────────

/**
 * Linux readlink('/proc/self/fd/<fd>') → 真实路径;不可用(macOS EINVAL/ENOENT)→ undefined。
 * 注意:不对 '/proc/self/fd/<fd>' 本身加 O_NOFOLLOW(magic symlink 会 ENOTDIR)。
 */
export async function dirHandleRealPath(handle: FileHandle): Promise<string | undefined> {
  try {
    return await readlink(`/proc/self/fd/${handle.fd}`)
  } catch {
    return undefined
  }
}

/** 一层目录的检查通过身份:lstat 的 dev/ino + realpath。 */
export interface DirIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly realPath: string
}

export interface DirHandleChain {
  readonly leaf: FileHandle
  /** 本链已打开的所有句柄(从 accountRoot 到 leaf,测试/诊断用)。 */
  readonly handles?: readonly FileHandle[]
  close(): Promise<void>
  matchesCheckedPaths(): Promise<boolean>
}

/**
 * 捕获 ['accountRoot', ...segments] 每层的当前身份(要求每层都是非 symlink 目录)。
 * 捕获失败(不存在/symlink/非目录)→ undefined。
 */
export async function captureDirIdentities(
  accountRoot: string,
  segments: readonly string[],
): Promise<DirIdentity[] | undefined> {
  const paths: string[] = [accountRoot]
  let current = accountRoot
  for (const segment of segments) {
    current = join(current, segment)
    paths.push(current)
  }
  const identities: DirIdentity[] = []
  for (const path of paths) {
    let st: BigIntStats
    try {
      st = await lstat(path, { bigint: true })
    } catch {
      return undefined
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined
    let real: string
    try {
      real = await realpath(path)
    } catch {
      return undefined
    }
    identities.push({ dev: st.dev, ino: st.ino, realPath: real })
  }
  return identities
}

/** 当前路径身份是否仍与捕获时逐层一致(dev/ino + realpath)。 */
export async function identitiesStillMatch(
  accountRoot: string,
  segments: readonly string[],
  expected: readonly DirIdentity[],
): Promise<boolean> {
  if (expected.length !== segments.length + 1) return false
  const now = await captureDirIdentities(accountRoot, segments)
  if (now === undefined) return false
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i] as DirIdentity
    const b = now[i] as DirIdentity
    if (a.dev !== b.dev || a.ino !== b.ino || a.realPath !== b.realPath) return false
  }
  return true
}

async function verifyHandleIdentity(handle: FileHandle, expected: DirIdentity): Promise<boolean> {
  try {
    const st = await handle.stat({ bigint: true })
    if (st.dev !== expected.dev || st.ino !== expected.ino) return false
    const real = await dirHandleRealPath(handle)
    return real !== undefined && real === expected.realPath
  } catch {
    return false
  }
}

/**
 * openDirHandleChain 判别结果。
 * - 'unsupported' 仅在探测 readlink('/proc/self/fd/<fd>') 不可用时返回(平台不支持句柄路径,如 macOS);
 * - 其余打开失败(fd 耗尽 EMFILE/ENFILE 等)或身份校验失败一律 'failed'(带 errorCode),
 *   调用方不得因此降级到字符串路径(79 号 §9.3.1 / 评审阻塞 2)。
 */
export type OpenDirHandleChainResult =
  | { readonly kind: 'ok'; readonly chain: DirHandleChain }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed'; readonly errorCode?: string }

export type DirOpenFn = (path: string, flags: number) => Promise<FileHandle>

function resourceExhaustedCode(code: string | undefined): boolean {
  return code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM'
}

/** 平台句柄能力探测:打开一个已知目录并试读 readlink('/proc/self/fd/<fd>')。 */
async function probeHandleSupport(): Promise<boolean> {
  let probe: FileHandle | undefined
  for (const candidate of ['/', process.cwd()]) {
    try {
      probe = await open(candidate, OPEN_DIR_FLAGS)
      break
    } catch { /* 尝试下一个候选目录 */ }
  }
  if (probe === undefined) return false
  try {
    return await dirHandleRealPath(probe) !== undefined
  } finally {
    await probe.close().catch(() => undefined)
  }
}

/**
 * 从 accountRoot 起逐层 open(O_RDONLY|O_DIRECTORY|O_NOFOLLOW);子层经
 * '/proc/self/fd/<parentfd>/<seg>' 打开。每层确认句柄 dev/ino 与 readlink 真实路径
 * 与 expected 一致。
 * 仅当 readlink('/proc/self/fd/<fd>') 不可用(平台不支持)时返回 { kind: 'unsupported' };
 * 所有打开/身份校验失败返回 { kind: 'failed', errorCode? }(不走降级)。
 */
export async function openDirHandleChain(
  accountRoot: string,
  segments: readonly string[],
  expected?: readonly DirIdentity[],
  openFn: DirOpenFn = open,
): Promise<OpenDirHandleChainResult> {
  const identities = expected ?? await captureDirIdentities(accountRoot, segments)
  if (identities === undefined || identities.length !== segments.length + 1) {
    return { kind: 'failed', errorCode: 'IDENTITY_MISMATCH' }
  }
  const opened: FileHandle[] = []
  const closeAll = async (): Promise<void> => {
    for (const handle of opened.reverse()) {
      try { await handle.close() } catch { /* ignore */ }
    }
    opened.length = 0
  }
  try {
    let first: FileHandle
    try {
      first = await openFn(accountRoot, OPEN_DIR_FLAGS)
    } catch (error) {
      const code = errorCodeOf(error)
      // fd/内存耗尽属于真实打开失败,绝不能当作平台不支持而降级。
      if (resourceExhaustedCode(code)) {
        return { kind: 'failed', ...(code === undefined ? {} : { errorCode: code }) }
      }
      if (!(await probeHandleSupport())) return { kind: 'unsupported' }
      return { kind: 'failed', ...(code === undefined ? {} : { errorCode: code }) }
    }
    opened.push(first)
    // 探测环境:readlink('/proc/self/fd/<fd>') 不可用(macOS)→ 不支持句柄路径。
    if (await dirHandleRealPath(first) === undefined) {
      await closeAll()
      return { kind: 'unsupported' }
    }
    if (!(await verifyHandleIdentity(first, identities[0] as DirIdentity))) {
      await closeAll()
      return { kind: 'failed', errorCode: 'IDENTITY_MISMATCH' }
    }
    let parent = first
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i] as string
      let handle: FileHandle
      try {
        handle = await openFn(`/proc/self/fd/${parent.fd}/${segment}`, OPEN_DIR_FLAGS)
      } catch (error) {
        await closeAll()
        const code = errorCodeOf(error)
        return { kind: 'failed', ...(code === undefined ? {} : { errorCode: code }) }
      }
      opened.push(handle)
      if (!(await verifyHandleIdentity(handle, identities[i + 1] as DirIdentity))) {
        await closeAll()
        return { kind: 'failed', errorCode: 'IDENTITY_MISMATCH' }
      }
      parent = handle
    }
    const leaf = parent
    const leafExpected = identities[identities.length - 1] as DirIdentity
    return {
      kind: 'ok',
      chain: {
        leaf,
        handles: opened.slice(),
        close: closeAll,
        matchesCheckedPaths: async (): Promise<boolean> => verifyHandleIdentity(leaf, leafExpected),
      },
    }
  } catch (error) {
    await closeAll()
    const code = errorCodeOf(error)
    return { kind: 'failed', ...(code === undefined ? {} : { errorCode: code }) }
  }
}

// 句柄原语:经 '/proc/self/fd/<dirfd>/<name>' 调用 Node fs(内核按已打开目录 fd 解析子项)。
function fdChildPath(dirHandle: FileHandle, name: string): string {
  return `/proc/self/fd/${dirHandle.fd}/${name}`
}

async function openAt(dirHandle: FileHandle, name: string, flags: number, mode: number): Promise<FileHandle> {
  return open(fdChildPath(dirHandle, name), flags, mode)
}

async function linkAt(dirHandle: FileHandle, existing: string, newName: string): Promise<void> {
  await link(fdChildPath(dirHandle, existing), fdChildPath(dirHandle, newName))
}

async function renameAt(dirHandle: FileHandle, oldName: string, newName: string): Promise<void> {
  await rename(fdChildPath(dirHandle, oldName), fdChildPath(dirHandle, newName))
}

async function unlinkAt(dirHandle: FileHandle, name: string): Promise<void> {
  await unlink(fdChildPath(dirHandle, name))
}

async function lstatAtOutcome(
  dirHandle: FileHandle,
  name: string,
): Promise<{ kind: 'ok'; stats: Stats } | { kind: 'missing' } | { kind: 'error'; errorCode?: string }> {
  try {
    return { kind: 'ok', stats: await lstat(fdChildPath(dirHandle, name)) }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', ...(code === undefined ? {} : { errorCode: code }) }
  }
}

async function lstatAt(dirHandle: FileHandle, name: string): Promise<Stats | undefined> {
  const outcome = await lstatAtOutcome(dirHandle, name)
  return outcome.kind === 'ok' ? outcome.stats : undefined
}

type EnsureChildDirResult =
  | { readonly ok: true; readonly handle: FileHandle; readonly identity: DirIdentity }
  | { readonly ok: false; readonly kind: 'skipped' | 'failed'; readonly reason: string; readonly errorCode?: string }

/**
 * 经已打开父目录句柄创建/打开子目录(评审阻塞 1:目录创建纳入句柄链)。
 * - 全程只经 fdChildPath(parentHandle, name) 访问子项,不再用字符串路径 mkdir;
 * - 不存在 → beforeMkdir 钩子(测试注入竞争) → mkdir(经父 fd) → 再 lstat;
 * - 存在 → 校验 symlink/目录类型;
 * - 打开子目录句柄后 verifyHandleIdentity 同时校验父句柄与新子句柄的 dev/ino + readlink
 *   真实路径与检查通过的一致;不一致/被替换 → race-detected(不落位)。
 * 即使 beforeMkdir 后父目录被 rename + symlink 替换,mkdir 仍经已打开的父 fd 落在旧 inode
 * (本人账号内),随后身份校验失败 → race-detected,绝不创建到其他账号目录。
 */
async function ensureChildDirAt(
  parentHandle: FileHandle,
  parentExpected: DirIdentity,
  name: string,
  symlinkReason: string,
  notDirReason: string,
  hooks: MirrorHooks,
): Promise<EnsureChildDirResult> {
  const childExpectedPath = join(parentExpected.realPath, name)
  const childPath = fdChildPath(parentHandle, name)
  const openVerified = async (st: BigIntStats): Promise<EnsureChildDirResult> => {
    let handle: FileHandle
    try {
      handle = await open(childPath, OPEN_DIR_FLAGS)
    } catch (error) {
      const code = errorCodeOf(error)
      const parentIntact = await verifyHandleIdentity(parentHandle, parentExpected)
      if (!parentIntact || code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENOENT') {
        return { ok: false, kind: 'failed', reason: 'race-detected' }
      }
      return { ok: false, kind: 'failed', reason: 'write-failed', ...(code === undefined ? {} : { errorCode: code }) }
    }
    const expected: DirIdentity = { dev: st.dev, ino: st.ino, realPath: childExpectedPath }
    if (!(await verifyHandleIdentity(parentHandle, parentExpected)) || !(await verifyHandleIdentity(handle, expected))) {
      await handle.close().catch(() => undefined)
      return { ok: false, kind: 'failed', reason: 'race-detected' }
    }
    return { ok: true, handle, identity: expected }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let st: BigIntStats | undefined
    try {
      st = await lstat(childPath, { bigint: true })
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'ENOENT') {
        if (!(await verifyHandleIdentity(parentHandle, parentExpected))) {
          return { ok: false, kind: 'failed', reason: 'race-detected' }
        }
        return { ok: false, kind: 'failed', reason: 'write-failed', ...(code === undefined ? {} : { errorCode: code }) }
      }
      st = undefined
    }
    if (st === undefined) {
      try {
        await hooks.beforeMkdir?.(name)
      } catch { /* hook 异常不影响安全性判定 */ }
      try {
        await mkdir(childPath)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code === 'EEXIST') continue
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { ok: false, kind: 'failed', reason: 'race-detected' }
        }
        if (!(await verifyHandleIdentity(parentHandle, parentExpected))) {
          return { ok: false, kind: 'failed', reason: 'race-detected' }
        }
        return { ok: false, kind: 'failed', reason: 'write-failed', ...(code === undefined ? {} : { errorCode: code }) }
      }
      try {
        st = await lstat(childPath, { bigint: true })
      } catch (error) {
        const code = errorCodeOf(error)
        return { ok: false, kind: 'failed', reason: 'race-detected', ...(code === undefined ? {} : { errorCode: code }) }
      }
    }
    if (st.isSymbolicLink()) return { ok: false, kind: 'skipped', reason: symlinkReason }
    if (!st.isDirectory()) return { ok: false, kind: 'skipped', reason: notDirReason }
    return await openVerified(st)
  }
  return { ok: false, kind: 'failed', reason: 'race-detected' }
}

type HandleEnsureOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly errorCode?: string }

/**
 * 句柄路径:先打开 accountRoot → cwd 链,再经已打开 cwd 句柄创建/打开 attachments 与
 * <hash12>,全部经 fdChildPath + verifyHandleIdentity;任何身份/创建校验失败 →
 * failed(race-detected/write-failed),不落位。openDirHandleChain 的 unsupported 才传给调用方降级。
 */
async function ensureDirsViaHandles(
  accountRoot: string,
  cwdSegments: readonly string[],
  hash12: string,
  hooks: MirrorHooks,
  dirOpen: DirOpenFn,
): Promise<HandleEnsureOutcome> {
  const cwdExpected = await captureDirIdentities(accountRoot, cwdSegments)
  if (cwdExpected === undefined) return { kind: 'failed', reason: 'race-detected' }
  const opened = await openDirHandleChain(accountRoot, cwdSegments, cwdExpected, dirOpen)
  if (opened.kind === 'unsupported') return { kind: 'unsupported' }
  if (opened.kind === 'failed') {
    const stillSame = await identitiesStillMatch(accountRoot, cwdSegments, cwdExpected)
    if (!stillSame) return { kind: 'failed', reason: 'race-detected' }
    return {
      kind: 'failed',
      reason: 'write-failed',
      ...(opened.errorCode === undefined ? {} : { errorCode: opened.errorCode }),
    }
  }
  const chain = opened.chain
  try {
    const cwdIdentity = cwdExpected[cwdExpected.length - 1] as DirIdentity
    const attachmentsDir = await ensureChildDirAt(
      chain.leaf, cwdIdentity, 'attachments', 'symlink-attachments', 'attachments-not-dir', hooks,
    )
    if (!attachmentsDir.ok) {
      if (attachmentsDir.kind === 'skipped') return { kind: 'skipped', reason: attachmentsDir.reason }
      return {
        kind: 'failed',
        reason: attachmentsDir.reason,
        ...(attachmentsDir.errorCode === undefined ? {} : { errorCode: attachmentsDir.errorCode }),
      }
    }
    try {
      const hashDir = await ensureChildDirAt(
        attachmentsDir.handle, attachmentsDir.identity, hash12, 'symlink-hash-dir', 'hash-dir-not-dir', hooks,
      )
      if (!hashDir.ok) {
        if (hashDir.kind === 'skipped') return { kind: 'skipped', reason: hashDir.reason }
        return {
          kind: 'failed',
          reason: hashDir.reason,
          ...(hashDir.errorCode === undefined ? {} : { errorCode: hashDir.errorCode }),
        }
      }
      await hashDir.handle.close().catch(() => undefined)
    } finally {
      await attachmentsDir.handle.close().catch(() => undefined)
    }
    return { kind: 'ok' }
  } finally {
    await chain.close().catch(() => undefined)
  }
}

type FallbackEnsureOutcome =
  | { readonly kind: 'ok'; readonly expected: DirIdentity[] }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly errorCode?: string }

/**
 * 降级路径(macOS 等不支持目录句柄):attachments 与 <hash12> 按要求用字符串路径检查/创建,
 * 但每次 mkdir 前、mkdir 后、以及父链复验时都重新解析真实路径并与检查通过的身份比对;
 * beforeMkdir 后先复验再 mkdir(测试注入的替换会被复验拦截);preCheck 与 mkdir 之间仍有
 * 无法消除的残余窗口(79 号 §9.3.1 已写明;生产 Linux 走句柄路径)。
 */
async function ensureDirsFallback(
  accountRoot: string,
  cwdSegments: readonly string[],
  hash12: string,
  hooks: MirrorHooks,
): Promise<FallbackEnsureOutcome> {
  let expected = await captureDirIdentities(accountRoot, cwdSegments)
  if (expected === undefined) return { kind: 'failed', reason: 'race-detected' }
  let currentSegments: string[] = [...cwdSegments]
  const plans: ReadonlyArray<{ name: string; symlinkReason: string; notDirReason: string }> = [
    { name: 'attachments', symlinkReason: 'symlink-attachments', notDirReason: 'attachments-not-dir' },
    { name: hash12, symlinkReason: 'symlink-hash-dir', notDirReason: 'hash-dir-not-dir' },
  ]
  for (const plan of plans) {
    const parentSegments = currentSegments.slice()
    const dirPath = join(accountRoot, ...currentSegments, plan.name)
    let done = false
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      let st: Stats | undefined
      try {
        st = await lstat(dirPath)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code !== 'ENOENT') {
          if (!(await identitiesStillMatch(accountRoot, parentSegments, expected))) {
            return { kind: 'failed', reason: 'race-detected' }
          }
          return { kind: 'failed', reason: 'write-failed', ...(code === undefined ? {} : { errorCode: code }) }
        }
        st = undefined
      }
      if (st !== undefined) {
        if (st.isSymbolicLink()) return { kind: 'skipped', reason: plan.symlinkReason }
        if (!st.isDirectory()) return { kind: 'skipped', reason: plan.notDirReason }
        if (!(await identitiesStillMatch(accountRoot, parentSegments, expected))) {
          return { kind: 'failed', reason: 'race-detected' }
        }
        const next = await captureDirIdentities(accountRoot, [...currentSegments, plan.name])
        if (next === undefined) return { kind: 'failed', reason: 'race-detected' }
        expected = next
        currentSegments = [...currentSegments, plan.name]
        done = true
        break
      }
      try {
        await hooks.beforeMkdir?.(plan.name)
      } catch { /* hook 异常不影响安全性判定 */ }
      try {
        await hooks.beforeFallbackSyscall?.(`mkdir-${plan.name}`)
      } catch { /* hook 异常不影响安全性判定 */ }
      // pre-check:父链身份仍与检查通过的一致才允许 mkdir。
      if (!(await identitiesStillMatch(accountRoot, parentSegments, expected))) {
        return { kind: 'failed', reason: 'race-detected' }
      }
      try {
        await mkdir(dirPath)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code === 'EEXIST') continue
        if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'failed', reason: 'race-detected' }
        if (!(await identitiesStillMatch(accountRoot, parentSegments, expected))) {
          return { kind: 'failed', reason: 'race-detected' }
        }
        return { kind: 'failed', reason: 'write-failed', ...(code === undefined ? {} : { errorCode: code }) }
      }
      // post-check:mkdir 之后再次复验父链与新建目录身份;不一致 → race-detected(不落位)。
      if (!(await identitiesStillMatch(accountRoot, parentSegments, expected))) {
        return { kind: 'failed', reason: 'race-detected' }
      }
      const created = await captureDirIdentities(accountRoot, [...currentSegments, plan.name])
      if (created === undefined) return { kind: 'failed', reason: 'race-detected' }
      expected = created
      currentSegments = [...currentSegments, plan.name]
      done = true
    }
    if (!done) return { kind: 'failed', reason: 'race-detected' }
  }
  return { kind: 'ok', expected }
}

export function errorCodeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

// ───────────────────────── 系统提示说明段 ─────────────────────────

export interface AttachmentWorkspaceSection {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly interpolate: false
}

export function createAttachmentWorkspaceSection(): AttachmentWorkspaceSection {
  return {
    name: ATTACHMENT_WORKSPACE_SECTION_NAME,
    order: ATTACHMENT_WORKSPACE_SECTION_ORDER,
    text: ATTACHMENT_WORKSPACE_SECTION_TEXT,
    interpolate: false,
  }
}

// ───────────────────────── 镜像保存 ─────────────────────────

export interface AttachmentWorkspaceDeps {
  readonly tenantRoot: string
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
  readonly audit: (event: AccessAuditEvent) => void
}

export interface AttachmentRefLike {
  readonly attachmentId: string
  readonly name?: string
  readonly mediaType?: string
  /** 上游 `readFileStream` 校验字节数/图片元数据所需;必须透传自上传结果(缺 bytes 时必报 ATTACHMENT_CORRUPT)。 */
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
}

export interface MirrorEnv {
  reflect: { get(name: string, strict?: boolean): unknown }
}

export interface MirrorHooks {
  /** 逐级检查通过之后、目录身份捕获之前(U32 注入替换)。 */
  afterChecks?: () => void | Promise<void>
  /** 目录句柄链打开之后、第一次 matchesCheckedPaths 之前。 */
  afterOpenChain?: () => void | Promise<void>
  /** 临时文件创建之后。 */
  afterTmpCreate?: () => void | Promise<void>
  /** 写入 + sync 之后、回读 sha256 之前。 */
  afterWrite?: () => void | Promise<void>
  /** 回读 sha256 之后、落位前再次核对之前。 */
  beforePlace?: () => void | Promise<void>
  /** 降级路径每次按路径系统调用之前(用于 U33 计数/断言)。 */
  beforeFallbackSyscall?: (operation: string) => void | Promise<void>
  /** 目录创建之前(用于 mkdir 阶段替换竞争回归:句柄路径经父 fd mkdir,降级路径 mkdir 前复验)。 */
  beforeMkdir?: (dirName: string) => void | Promise<void>
}

export interface MirrorOptions {
  readonly hooks?: MirrorHooks
  /** 测试/降级接缝:'fallback' 强制降级路径;'handle' 仅在有句柄环境生效(平台不支持时仍降级)。 */
  readonly mode?: 'handle' | 'fallback'
  /** 测试接缝:目录句柄链的 open 函数(默认 node:fs/promises open);用于注入 EMFILE 等失败回归。 */
  readonly dirOpen?: DirOpenFn
}

export type MirrorOutcome = 'written' | 'reused' | 'skipped' | 'failed'

export interface MirrorResult {
  readonly ok: boolean
  readonly outcome: MirrorOutcome
  readonly reason?: string
  readonly name?: string
  readonly mode?: 'handle' | 'fallback' | undefined
}

type Warn = (outcome: MirrorOutcome, reason: string, extra?: { name?: string; mode?: 'handle' | 'fallback'; errorCode?: string }) => MirrorResult

function classifyExistingTarget(
  st: Stats | undefined,
): { ok: true; outcome: 'reused' } | { ok: false; reason: string } | 'missing' {
  if (st === undefined) return 'missing'
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-target' }
  if (st.isFile()) return { ok: true, outcome: 'reused' }
  return { ok: false, reason: 'not-regular-file' }
}

/** 同一个已打开文件句柄从偏移 0 回读计算 sha256(不按路径重新打开)。 */
export async function digestOpenFileHandle(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) break
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('hex')
}

type PumpOutcome =
  | { ok: true }
  | { ok: false; reason: 'read-failed' | 'write-failed'; errorCode?: string }

async function writeChunk(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, null)
    if (bytesWritten <= 0) throw new Error('short write')
    offset += bytesWritten
  }
}

/** 把上传来源字节写入已打开的临时文件句柄;分别归类读/写失败。 */
async function pumpIntoHandle(
  handle: FileHandle,
  kind: 'file' | 'image',
  attachments: Record<string, unknown> | undefined,
  ref: AttachmentRefLike,
): Promise<PumpOutcome> {
  if (attachments === undefined) return { ok: false, reason: 'read-failed', errorCode: 'ATTACHMENT_UNAVAILABLE' }
  if (kind === 'file') {
    const reader = attachments.readFileStream
    if (typeof reader !== 'function') return { ok: false, reason: 'read-failed', errorCode: 'ATTACHMENT_UNAVAILABLE' }
    let stream: AsyncIterable<Uint8Array>
    try {
      stream = (reader as (r: AttachmentRefLike) => AsyncIterable<Uint8Array>).call(attachments, ref)
    } catch (error) {
      return { ok: false, reason: 'read-failed', ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) }
    }
    const iterator = stream[Symbol.asyncIterator]()
    for (;;) {
      let next: IteratorResult<Uint8Array>
      try {
        next = await iterator.next()
      } catch (error) {
        return { ok: false, reason: 'read-failed', ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) }
      }
      if (next.done === true) break
      const chunk = next.value
      if (chunk.byteLength === 0) continue
      try {
        await writeChunk(handle, chunk)
      } catch (error) {
        return { ok: false, reason: 'write-failed', ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) }
      }
    }
    return { ok: true }
  }
  const readImage = attachments.readImage
  if (typeof readImage !== 'function') return { ok: false, reason: 'read-failed', errorCode: 'ATTACHMENT_UNAVAILABLE' }
  let data: Uint8Array
  try {
    const stored = await (readImage as (r: AttachmentRefLike) => Promise<{ data: Uint8Array }>).call(attachments, ref)
    data = stored.data
  } catch (error) {
    return { ok: false, reason: 'read-failed', ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) }
  }
  try {
    await writeChunk(handle, data)
  } catch (error) {
    return { ok: false, reason: 'write-failed', ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) }
  }
  return { ok: true }
}

/**
 * 镜像复制核心(79 号 §6.4 伪代码;导出供单测注入 env/hooks)。绝不抛异常。
 *
 * 新增原因码(79 号 §10 未列,会话侧跳过):'subagent'(子代理会话)、'no-session'(取不到会话)。
 */
export async function mirrorToWorkspace(
  env: MirrorEnv,
  deps: AttachmentWorkspaceDeps,
  sessionId: string,
  kind: 'file' | 'image',
  ref: AttachmentRefLike,
  options: MirrorOptions = {},
): Promise<MirrorResult> {
  const hooks = options.hooks ?? {}
  let account: string | undefined
  // 早期失败(校验/归属/路径)也记录实际环境预期路径:Linux/强制 handle → 'handle',其余/强制 fallback → 'fallback';
  // 真正走降级(unsupported)时在下方改为 'fallback'。
  let mode: 'handle' | 'fallback' | undefined = options.mode === 'fallback'
    ? 'fallback'
    : options.mode === 'handle'
      ? 'handle'
      : (process.platform === 'linux' ? 'handle' : 'fallback')
  const auditEvent = (
    ok: boolean,
    outcome: MirrorOutcome,
    reason: string | undefined,
    extra?: { name?: string; errorCode?: string },
  ): void => {
    const detail: Record<string, unknown> = { action: 'mirror', outcome }
    if (reason !== undefined) detail.reason = reason
    detail.sessionId = sessionId
    if (extra?.name !== undefined) detail.name = extra.name
    if (extra?.errorCode !== undefined) detail.errorCode = extra.errorCode
    if (mode !== undefined) detail.mode = mode
    try {
      deps.audit({
        kind: 'access.attachment-workspace',
        ok,
        ...(account === undefined ? {} : { account }),
        detail,
      })
    } catch { /* 审计不改变行为 */ }
  }
  const warn: Warn = (outcome, reason, extra) => {
    const result: MirrorResult = {
      ok: false,
      outcome,
      reason,
      ...(extra?.name === undefined ? {} : { name: extra.name }),
      ...(mode === undefined ? {} : { mode }),
    }
    auditEvent(false, outcome, reason, {
      ...(extra?.name === undefined ? {} : { name: extra.name }),
      ...(extra?.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
    })
    return result
  }

  try {
    // 1) attachmentId 格式
    const idMatch = FILE_ID_PATTERN.exec(ref.attachmentId)
    if (idMatch === null) return warn('skipped', 'bad-id')
    const expectedHex = idMatch[1] as string
    const hash12 = expectedHex.slice(0, 12)

    // 2) 服务端会话归属 → 账号 → 账号根
    if (typeof sessionId !== 'string' || sessionId === '') return warn('skipped', 'no-session')
    const ownerId = deps.sessionOwner(sessionId)
    if (ownerId === undefined) return warn('skipped', 'no-owner')
    account = deps.accountOf(ownerId)
    if (account === undefined) return warn('skipped', 'no-account')
    const accountRoot = userRootFor(deps.tenantRoot, account)

    // 3) 会话与当前工作目录
    const agents = env.reflect.get('agents', false) as
      | { get?(id: string): { session?: SessionLike } | undefined } | undefined
    const sessions = env.reflect.get('sessions', false) as
      | { get?(id: string): SessionLike | undefined } | undefined
    const workingDirectory = env.reflect.get('workingDirectory', false) as
      | { get?(session: SessionLike): string | undefined } | undefined
    const liveSession = agents?.get?.(sessionId)?.session
    const session = liveSession ?? sessions?.get?.(sessionId)
    if (session === undefined) return warn('skipped', 'no-session')
    if (session.header?.origin === 'subagent') return warn('skipped', 'subagent')
    let cwd: string | undefined
    try {
      const fromService = workingDirectory?.get?.(session)
      if (typeof fromService === 'string' && fromService !== '') cwd = fromService
    } catch { /* 回退 header.cwd */ }
    if (cwd === undefined) cwd = session.header?.cwd
    if (cwd === undefined || cwd === '' || !isAbsolute(cwd) || !withinRoot(cwd, accountRoot)) {
      return warn('skipped', 'cwd-outside-account')
    }

    // 4) 逐级 symlink 检查:accountRoot → cwd 各段
    const cwdSegments = relSegments(accountRoot, cwd)
    if (cwdSegments === undefined) return warn('skipped', 'cwd-outside-account')
    if (!(await isSymlinkFreePath(accountRoot, cwdSegments))) return warn('skipped', 'symlink-cwd')

    // 5) 命名(先命名后建目录:命名失败不产生任何目录副作用)
    let finalName: string
    try {
      finalName = kind === 'file'
        ? sanitizeAttachmentFileName(ref.name)
        : imageCopyName({ attachmentId: ref.attachmentId, mediaType: ref.mediaType ?? '', ...(ref.name === undefined ? {} : { name: ref.name }) })
    } catch {
      return warn('skipped', 'bad-media-type')
    }
    if (kind === 'image' && ref.mediaType === undefined) return warn('skipped', 'bad-media-type')

    // 6) 目录创建 + 逐级检查(评审阻塞 1/2、§9.3.1):
    //    - 句柄路径:先打开 accountRoot→cwd 目录句柄链,再经已打开父目录句柄 fdChildPath 对
    //      attachments / <hash12> 做 lstat → mkdir(或 open) → verifyHandleIdentity;任何身份/创建
    //      校验失败 → race-detected,不落位;
    //    - openDirHandleChain 返回 failed(fd 耗尽 EMFILE/ENFILE 等)绝不降级到字符串路径;
    //      仅返回 unsupported(readlink('/proc/self/fd/<fd>') 不可用,平台不支持)→ 降级路径;
    //    - 降级路径每次 mkdir 前后复验父链身份(残余窗口见 79 号 §9.3.1)。
    const chainSegments = [...cwdSegments, 'attachments', hash12]
    const dir = attachmentCopyDir(cwd, hash12)
    const requireFallback = options.mode === 'fallback'
    const tmpName = `.tmp-${randomUUID()}`
    const dirOpen = options.dirOpen ?? open

    if (!requireFallback) {
      const ensured = await ensureDirsViaHandles(accountRoot, cwdSegments, hash12, hooks, dirOpen)
      if (ensured.kind === 'unsupported') {
        mode = 'fallback'
      } else if (ensured.kind === 'skipped') {
        return warn('skipped', ensured.reason, { name: finalName })
      } else if (ensured.kind === 'failed') {
        return warn('failed', ensured.reason, {
          name: finalName,
          ...(ensured.errorCode === undefined ? {} : { errorCode: ensured.errorCode }),
        })
      } else {
        mode = 'handle'
      }
    } else {
      mode = 'fallback'
    }

    if (mode === 'fallback') {
      const ensured = await ensureDirsFallback(accountRoot, cwdSegments, hash12, hooks)
      if (ensured.kind === 'skipped') return warn('skipped', ensured.reason, { name: finalName })
      if (ensured.kind === 'failed') {
        return warn('failed', ensured.reason, {
          name: finalName,
          ...(ensured.errorCode === undefined ? {} : { errorCode: ensured.errorCode }),
        })
      }
    }

    // 7) 检查通过 → 注入替换点 → 捕获逐层身份(写入不再用字符串路径访问;经句柄或降级复验)
    await hooks.afterChecks?.()
    const expected = await captureDirIdentities(accountRoot, chainSegments)
    if (expected === undefined) return warn('failed', 'race-detected', { name: finalName })
    if (!withinRoot((expected[expected.length - 1] as DirIdentity).realPath, accountRoot)) {
      return warn('skipped', 'realpath-outside', { name: finalName })
    }

    // 8) 打开完整目录句柄链(仅 handle 模式);failed 不降级,仅 unsupported 转降级。
    let chain: DirHandleChain | undefined
    if (mode === 'handle') {
      const opened = await openDirHandleChain(accountRoot, chainSegments, expected, dirOpen)
      if (opened.kind === 'unsupported') {
        mode = 'fallback'
      } else if (opened.kind === 'failed') {
        if (!(await identitiesStillMatch(accountRoot, chainSegments, expected))) {
          return warn('failed', 'race-detected', { name: finalName })
        }
        return warn('failed', 'write-failed', {
          name: finalName,
          ...(opened.errorCode === undefined ? {} : { errorCode: opened.errorCode }),
        })
      } else {
        mode = 'handle'
        chain = opened.chain
      }
    }

    const attachments = env.reflect.get('attachments', false) as Record<string, unknown> | undefined

    if (chain !== undefined) {
      // ═════════ 句柄路径(Linux /proc/self/fd) ═════════
      mode = 'handle'
      const activeChain: DirHandleChain = chain
      const leaf = activeChain.leaf
      const closeChain = (): Promise<void> => activeChain.close()
      try {
        await hooks.afterOpenChain?.()
        if (!(await activeChain.matchesCheckedPaths())) {
          return warn('failed', 'race-detected', { name: finalName })
        }
        // 应改 1:同名目标检查在目录句柄链打开后经已打开目录句柄 lstatAt 进行(不再在检查前
        // 用字符串路径 lstat(target);不跟随 symlink;普通文件沿用、symlink/非常规不覆盖)。
        const existing = await lstatAtOutcome(leaf, finalName)
        if (existing.kind === 'error') {
          if (!(await activeChain.matchesCheckedPaths())) return warn('failed', 'race-detected', { name: finalName })
          return warn('failed', 'write-failed', {
            name: finalName,
            ...(existing.errorCode === undefined ? {} : { errorCode: existing.errorCode }),
          })
        }
        if (existing.kind === 'ok') {
          if (!(await activeChain.matchesCheckedPaths())) return warn('failed', 'race-detected', { name: finalName })
          const cls = classifyExistingTarget(existing.stats)
          if (cls === 'missing') return warn('failed', 'write-failed', { name: finalName })
          if (cls.ok) {
            auditEvent(true, 'reused', undefined, { name: finalName })
            return { ok: true, outcome: 'reused', name: finalName, mode }
          }
          return warn('skipped', cls.reason, { name: finalName })
        }
        if (!(await activeChain.matchesCheckedPaths())) {
          return warn('failed', 'race-detected', { name: finalName })
        }
        let tmpHandle: FileHandle
        try {
          // O_RDWR(而非 O_WRONLY):写入后需通过同一个已打开文件句柄从偏移 0 回读计算 sha256(不按路径重开)。
          tmpHandle = await openAt(leaf, tmpName, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666)
        } catch (error) {
          const code = errorCodeOf(error)
          if (!(await identitiesStillMatch(accountRoot, chainSegments, expected))) {
            return warn('failed', 'race-detected', { name: finalName })
          }
          return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
        }
        try {
          await hooks.afterTmpCreate?.()
          const pumped = await pumpIntoHandle(tmpHandle, kind, attachments, ref)
          if (!pumped.ok) {
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            return warn('failed', pumped.reason, {
              name: finalName,
              ...(pumped.errorCode === undefined ? {} : { errorCode: pumped.errorCode }),
            })
          }
          try {
            await tmpHandle.sync()
          } catch (error) {
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            const code = errorCodeOf(error)
            return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
          }
          await hooks.afterWrite?.()
          let digest: string
          try {
            digest = await digestOpenFileHandle(tmpHandle)
          } catch (error) {
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            const code = errorCodeOf(error)
            return warn('failed', 'read-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
          }
          if (digest !== expectedHex) {
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            return warn('failed', 'digest-mismatch', { name: finalName })
          }
        } finally {
          await tmpHandle.close().catch(() => undefined)
        }
        await hooks.beforePlace?.()
        if (!(await activeChain.matchesCheckedPaths())) {
          await unlinkAt(leaf, tmpName).catch(() => undefined)
          return warn('failed', 'race-detected', { name: finalName })
        }
        // 经目录句柄原子落位:link(tmp, final) 不覆盖;EEXIST 重查;link 不可用 EPERM/ENOSYS 退回「目标不存在才 rename」
        const placeViaHandle = async (): Promise<MirrorResult> => {
          try {
            await linkAt(leaf, tmpName, finalName)
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            auditEvent(true, 'written', undefined, { name: finalName })
            return { ok: true, outcome: 'written', name: finalName, mode }
          } catch (error) {
            const code = errorCodeOf(error)
            if (code === 'EEXIST') {
              await unlinkAt(leaf, tmpName).catch(() => undefined)
              return classifyRaced(await lstatAt(leaf, finalName))
            }
            if (code === 'EPERM' || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EXDEV') {
              const existing = await lstatAt(leaf, finalName)
              if (existing !== undefined) {
                await unlinkAt(leaf, tmpName).catch(() => undefined)
                return classifyRaced(existing)
              }
              if (!(await activeChain.matchesCheckedPaths())) {
                await unlinkAt(leaf, tmpName).catch(() => undefined)
                return warn('failed', 'race-detected', { name: finalName })
              }
              try {
                await renameAt(leaf, tmpName, finalName)
                auditEvent(true, 'written', undefined, { name: finalName })
                return { ok: true, outcome: 'written', name: finalName, mode }
              } catch (renameError) {
                const renameCode = errorCodeOf(renameError)
                if (renameCode === 'EEXIST') {
                  await unlinkAt(leaf, tmpName).catch(() => undefined)
                  return classifyRaced(await lstatAt(leaf, finalName))
                }
                await unlinkAt(leaf, tmpName).catch(() => undefined)
                return warn('failed', 'write-failed', { name: finalName, ...(renameCode === undefined ? {} : { errorCode: renameCode }) })
              }
            }
            await unlinkAt(leaf, tmpName).catch(() => undefined)
            return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
          }
        }
        const classifyRaced = (st: Stats | undefined): MirrorResult => {
          const cls = classifyExistingTarget(st)
          if (cls === 'missing') return warn('failed', 'write-failed', { name: finalName })
          if (cls.ok) {
            auditEvent(true, 'reused', undefined, { name: finalName })
            return { ok: true, outcome: 'reused', name: finalName, mode }
          }
          return warn('skipped', cls.reason, { name: finalName })
        }
        return await placeViaHandle()
      } finally {
        await closeChain().catch(() => undefined)
      }
    }

    // ═════════ 降级路径(macOS 等无目录句柄环境):每次按路径系统调用前重新解析真实路径比对 ═════════
    mode = 'fallback'
    const safeCheck = async (operation: string): Promise<boolean> => {
      try {
        await hooks.beforeFallbackSyscall?.(operation)
      } catch { /* hook 异常不影响安全性判定 */ }
      return identitiesStillMatch(accountRoot, chainSegments, expected)
    }
    const tmpPath = join(dir, tmpName)
    const targetPath = join(dir, finalName)
    await hooks.afterOpenChain?.()
    const lstatTargetSafe = async (operation: string): Promise<Stats | undefined | 'race'> => {
      if (!(await safeCheck(operation))) return 'race'
      try {
        return await lstat(targetPath)
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') return undefined
        return 'race'
      }
    }
    // 应改 1:同名目标检查移到检查通过后,经 lstatTargetSafe(先复验逐层身份再 lstat)进行;
    // 不跟随最终 symlink(中间目录 symlink 已被身份复验拒绝),普通文件沿用、symlink/非常规不覆盖。
    const initialTarget = await lstatTargetSafe('lstat-target')
    if (initialTarget === 'race') return warn('failed', 'race-detected', { name: finalName })
    if (initialTarget !== undefined) {
      const cls = classifyExistingTarget(initialTarget)
      if (cls === 'missing') return warn('failed', 'write-failed', { name: finalName })
      if (cls.ok) {
        auditEvent(true, 'reused', undefined, { name: finalName })
        return { ok: true, outcome: 'reused', name: finalName, mode }
      }
      return warn('skipped', cls.reason, { name: finalName })
    }
    if (!(await safeCheck('open-tmp'))) return warn('failed', 'race-detected', { name: finalName })
    let tmpHandle: FileHandle
    try {
      // O_RDWR(而非 O_WRONLY):写入后需通过同一个已打开文件句柄从偏移 0 回读计算 sha256(不按路径重开)。
      tmpHandle = await open(tmpPath, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666)
    } catch (error) {
      const code = errorCodeOf(error)
      if (!(await safeCheck('open-tmp-failed'))) return warn('failed', 'race-detected', { name: finalName })
      return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
    }
    let tmpClosed = false
    const closeTmp = async (): Promise<void> => {
      if (tmpClosed) return
      tmpClosed = true
      await tmpHandle.close().catch(() => undefined)
    }
    // 降级路径无目录句柄:被替换窗口内无法按路径 unlink(会删到攻击者目标)。重新比对一致时立即删;
    // 不一致则短间隔重试若干次(覆盖攻击循环恢复原目录的瞬时窗口),始终不一致则放弃(§9.3.1 残余风险)。
    const safeUnlinkTmp = async (): Promise<void> => {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        if (await safeCheck('unlink-tmp')) {
          await unlink(tmpPath).catch(() => undefined)
          return
        }
        if (attempt < 15) await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 5) })
      }
    }
    try {
      await hooks.afterTmpCreate?.()
      const pumped = await pumpIntoHandle(tmpHandle, kind, attachments, ref)
      if (!pumped.ok) {
        await closeTmp()
        await safeUnlinkTmp()
        return warn('failed', pumped.reason, {
          name: finalName,
          ...(pumped.errorCode === undefined ? {} : { errorCode: pumped.errorCode }),
        })
      }
      try {
        await tmpHandle.sync()
      } catch (error) {
        await closeTmp()
        await safeUnlinkTmp()
        const code = errorCodeOf(error)
        return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
      }
      await hooks.afterWrite?.()
      let digest: string
      try {
        digest = await digestOpenFileHandle(tmpHandle)
      } catch (error) {
        await closeTmp()
        await safeUnlinkTmp()
        const code = errorCodeOf(error)
        return warn('failed', 'read-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
      }
      if (digest !== expectedHex) {
        await closeTmp()
        await safeUnlinkTmp()
        return warn('failed', 'digest-mismatch', { name: finalName })
      }
      await closeTmp()
      await hooks.beforePlace?.()
      // re-check 失败时绝不经字符串路径无条件 unlink(tmpPath):此时 tmpPath 的父目录路径可能已被替换为
      // 攻击者符号链接,按路径 unlink 可能删到其他账号目录里的同名文件。safeUnlinkTmp 仅在当前路径链
      // 重新比对一致(攻击者已恢复原目录的窗口期)时才 unlink;若仍不一致则保留临时文件(位于被重命名后
      // 的旧目录,仍在本人账号内)——这是降级路径 §9.3.1 明示的残余风险(生产 Linux 走句柄路径 unlinkAt(leaf) 可清理)。
      if (!(await safeCheck('place'))) {
        await safeUnlinkTmp()
        return warn('failed', 'race-detected', { name: finalName })
      }
      const classifyExisting = (st: Stats | undefined): MirrorResult => {
        const cls = classifyExistingTarget(st)
        if (cls === 'missing') return warn('failed', 'write-failed', { name: finalName })
        if (cls.ok) {
          auditEvent(true, 'reused', undefined, { name: finalName })
          return { ok: true, outcome: 'reused', name: finalName, mode }
        }
        return warn('skipped', cls.reason, { name: finalName })
      }
      try {
        await link(tmpPath, targetPath)
        await safeUnlinkTmp()
        auditEvent(true, 'written', undefined, { name: finalName })
        return { ok: true, outcome: 'written', name: finalName, mode }
      } catch (error) {
        const code = errorCodeOf(error)
        if (code === 'EEXIST') {
          await safeUnlinkTmp()
          const st = await lstatTargetSafe('lstat-target')
          if (st === 'race') return warn('failed', 'race-detected', { name: finalName })
          return classifyExisting(st)
        }
        if (code === 'EPERM' || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EXDEV') {
          const st = await lstatTargetSafe('lstat-target')
          if (st === 'race') return warn('failed', 'race-detected', { name: finalName })
          if (st !== undefined) {
            await safeUnlinkTmp()
            return classifyExisting(st)
          }
          if (!(await safeCheck('rename'))) return warn('failed', 'race-detected', { name: finalName })
          try {
            await rename(tmpPath, targetPath)
            auditEvent(true, 'written', undefined, { name: finalName })
            return { ok: true, outcome: 'written', name: finalName, mode }
          } catch (renameError) {
            const renameCode = errorCodeOf(renameError)
            if (renameCode === 'EEXIST') {
              await safeUnlinkTmp()
              const raced = await lstatTargetSafe('lstat-target')
              if (raced === 'race') return warn('failed', 'race-detected', { name: finalName })
              return classifyExisting(raced)
            }
            await safeUnlinkTmp()
            return warn('failed', 'write-failed', { name: finalName, ...(renameCode === undefined ? {} : { errorCode: renameCode }) })
          }
        }
        await safeUnlinkTmp()
        return warn('failed', 'write-failed', { name: finalName, ...(code === undefined ? {} : { errorCode: code }) })
      }
    } finally {
      await closeTmp()
    }
  } catch (error) {
    return warn('failed', 'exception', { ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as string }) })
  }
}

interface SessionLike {
  readonly id?: string
  readonly header?: {
    readonly cwd?: string
    readonly origin?: string
  }
}

// ───────────────────────── 接线:包装 FileUploads + 注册 section ─────────────────────────

interface SystemPromptFace {
  section(section: unknown): unknown
}

interface FileUploadsFace {
  upload(...args: unknown[]): unknown
  uploadStream(...args: unknown[]): unknown
  uploadImageStream(...args: unknown[]): unknown
}

interface WrappedMethodInfo {
  readonly method: 'upload' | 'uploadStream' | 'uploadImageStream'
  readonly kind: 'file' | 'image'
}

const WRAPPED_METHODS: readonly WrappedMethodInfo[] = [
  { method: 'upload', kind: 'file' },
  { method: 'uploadStream', kind: 'file' },
  { method: 'uploadImageStream', kind: 'image' },
]

function sessionIdFromUploadCall(method: WrappedMethodInfo['method'], args: readonly unknown[]): string | undefined {
  const first = args[0] as Record<string, unknown> | undefined
  if (method === 'upload') {
    const agent = first as { session?: { id?: unknown } } | undefined
    const id = agent?.session?.id
    return typeof id === 'string' ? id : undefined
  }
  const id = first?.sessionId
  return typeof id === 'string' ? id : undefined
}

function refFromUploadResult(kind: 'file' | 'image', result: unknown): AttachmentRefLike | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const holder = result as { file?: unknown; image?: unknown }
  const ref = kind === 'file' ? holder.file : holder.image
  if (ref === null || typeof ref !== 'object') return undefined
  const record = ref as Record<string, unknown>
  if (typeof record.attachmentId !== 'string') return undefined
  return {
    attachmentId: record.attachmentId,
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.mediaType === 'string' ? { mediaType: record.mediaType } : {}),
    ...(typeof record.bytes === 'number' ? { bytes: record.bytes } : {}),
    ...(typeof record.width === 'number' ? { width: record.width } : {}),
    ...(typeof record.height === 'number' ? { height: record.height } : {}),
  }
}

function loggerWarn(ctx: unknown, message: string): void {
  try {
    const logger = (ctx as { readonly logger?: unknown } | undefined)?.logger
    if (logger === undefined || logger === null) return
    if (typeof logger === 'function') {
      const instance = (logger as (name?: string) => { warn?: unknown } | undefined)('eterna-access')
      if (typeof instance?.warn === 'function') {
        (instance.warn as (msg: string) => void).call(instance, message)
        return
      }
    }
    const warnFn = (logger as { warn?: unknown }).warn
    if (typeof warnFn === 'function') (warnFn as (msg: string) => void).call(logger, message)
  } catch { /* 日志故障不影响上传 */ }
}

export interface AttachmentWorkspaceInstall {
  dispose(): void
}

/**
 * 接线(80 号步骤 1.3):包装 FileUploads.upload/uploadStream/uploadImageStream(成功后镜像)、
 * 注册 systemPrompt section、卸载还原(仅当 target[name] === wrapped)。
 * 任何安装步骤失败只告警(审计 reason 'wrap-failed')不抛。
 */
export function installAttachmentWorkspace(
  ctx: Context,
  deps: AttachmentWorkspaceDeps,
): AttachmentWorkspaceInstall {
  const restores: (() => void)[] = []
  const sectionDisposers: (() => void)[] = []
  let disposed = false
  let wrappedAny = false
  let sectionAttempted = false

  const auditWrapFailure = (detail: Record<string, unknown>): void => {
    try {
      deps.audit({ kind: 'access.attachment-workspace', ok: false, detail: { action: 'wrap', outcome: 'failed', reason: 'wrap-failed', ...detail } })
    } catch { /* ignore */ }
  }

  const wrapFileUploads = (source: { reflect: { get(name: string, strict?: boolean): unknown } }): void => {
    if (disposed) return
    let svc: unknown
    try {
      svc = source.reflect.get('fileUploads', false)
    } catch {
      svc = undefined
    }
    if (svc === undefined || svc === null) return
    const originalHolder = Reflect.get(svc, symbols.original) as unknown
    const target = (originalHolder ?? svc) as Record<string, unknown>
    const slots = target
    for (const info of WRAPPED_METHODS) {
      const original = slots[info.method]
      if (typeof original !== 'function') {
        auditWrapFailure({ method: info.method })
        continue
      }
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const receiver = this ?? target
        const sessionIdHint = sessionIdFromUploadCall(info.method, args)
        let outcome: unknown
        try {
          outcome = Reflect.apply(original as (...a: unknown[]) => unknown, receiver, args)
        } catch (error) {
          throw error
        }
        if (outcome === null || typeof outcome !== 'object' || typeof (outcome as { then?: unknown }).then !== 'function') {
          return outcome
        }
        return (outcome as Promise<unknown>).then(async (value: unknown) => {
          try {
            const ref = refFromUploadResult(info.kind, value)
            if (ref !== undefined && sessionIdHint !== undefined) {
              const result = await mirrorToWorkspace(source, deps, sessionIdHint, info.kind, ref)
              if (!result.ok) {
                loggerWarn(ctx, `[attachment-workspace] skip session=${sessionIdHint} reason=${result.reason ?? 'unknown'}`)
              }
            } else if (ref !== undefined) {
              auditWrapFailure({ method: info.method, stage: 'session-id' })
            }
          } catch (error) {
            const errorCode = errorCodeOf(error)
            try {
              deps.audit({
                kind: 'access.attachment-workspace',
                ok: false,
                detail: {
                  action: 'mirror',
                  outcome: 'failed',
                  reason: 'exception',
                  ...(sessionIdHint === undefined ? {} : { sessionId: sessionIdHint }),
                  ...(errorCode === undefined ? {} : { errorCode }),
                },
              })
            } catch { /* ignore */ }
          }
          return value
        }, (error: unknown) => {
          throw error
        })
      }
      try {
        slots[info.method] = wrapped
      } catch {
        auditWrapFailure({ method: info.method })
        continue
      }
      if (slots[info.method] !== wrapped) {
        auditWrapFailure({ method: info.method })
        continue
      }
      wrappedAny = true
      restores.push(() => {
        if (slots[info.method] === wrapped) {
          try { slots[info.method] = original } catch { /* ignore */ }
        }
      })
    }
  }

  /**
   * fileHostPath 包装(79 号 §7.4,步骤 8 已通过 E12 验证:DeepSeek + pi-ai 两适配器真实
   * 请求句柄均为工作区副本路径;候选 A 经 agents.currentInitiator() ALS 取当前会话):
   * - 只按单一确定路径 resolveCopyPath(cwd, ref) 查找;校验见 isRegularFileNonSymlinkWithinAccount;
   * - 命中返回副本路径,否则/任何异常回退保存的 original(Reflect.apply 绑定 this 防递归);
   * - 不包装 imageHostPath;卸载仅当 target.fileHostPath === wrapped 时还原。
   */
  const wrapFileHostPath = (source: { reflect: { get(name: string, strict?: boolean): unknown } }): void => {
    if (disposed) return
    let svc: unknown
    try {
      svc = source.reflect.get('attachments', false)
    } catch {
      svc = undefined
    }
    if (svc === undefined || svc === null) return
    const originalHolder = Reflect.get(svc, symbols.original) as unknown
    const target = (originalHolder ?? svc) as Record<string, unknown>
    const slots = target
    const original = slots.fileHostPath
    if (typeof original !== 'function') {
      auditWrapFailure({ method: 'fileHostPath' })
      return
    }
    const wrappedHostPath = function (this: unknown, ref: AttachmentRefLike): unknown {
      const receiver = this ?? target
      const fallback = (): unknown => Reflect.apply(original as (...a: unknown[]) => unknown, receiver, [ref])
      try {
        const raw: unknown = ref
        if (raw === null || typeof raw !== 'object') return fallback()
        const rawRef = raw as { attachmentId?: unknown; name?: unknown }
        if (typeof rawRef.attachmentId !== 'string') return fallback()
        const agents = source.reflect.get('agents', false) as
          | { currentInitiator?(): { session?: SessionLike | null } | undefined } | undefined
        const agent = typeof agents?.currentInitiator === 'function' ? agents.currentInitiator() : undefined
        const session = agent?.session
        if (session === undefined || session === null) return fallback()
        const sessionId = typeof session.id === 'string' && session.id !== '' ? session.id : undefined
        if (sessionId === undefined) return fallback()
        const ownerId = deps.sessionOwner(sessionId)
        if (ownerId === undefined) return fallback()
        const account = deps.accountOf(ownerId)
        if (account === undefined) return fallback()
        const accountRoot = userRootFor(deps.tenantRoot, account)
        const workingDirectory = source.reflect.get('workingDirectory', false) as
          | { get?(session: SessionLike): string | undefined } | undefined
        let cwd: string | undefined
        try {
          const fromService = workingDirectory?.get?.(session)
          if (typeof fromService === 'string' && fromService !== '') cwd = fromService
        } catch { /* 回退 header.cwd */ }
        if (cwd === undefined) cwd = session.header?.cwd
        if (cwd === undefined || cwd === '' || !isAbsolute(cwd) || !withinRoot(cwd, accountRoot)) return fallback()
        const candidate = resolveCopyPath(cwd, {
          attachmentId: rawRef.attachmentId,
          ...(typeof rawRef.name === 'string' ? { name: rawRef.name } : {}),
        })
        if (!isRegularFileNonSymlinkWithinAccount(candidate, cwd, accountRoot)) return fallback()
        return candidate
      } catch {
        return fallback()
      }
    }
    try {
      slots.fileHostPath = wrappedHostPath
    } catch {
      auditWrapFailure({ method: 'fileHostPath' })
      return
    }
    if (slots.fileHostPath !== wrappedHostPath) {
      auditWrapFailure({ method: 'fileHostPath' })
      return
    }
    wrappedAny = true
    restores.push(() => {
      if (slots.fileHostPath === wrappedHostPath) {
        try { slots.fileHostPath = original } catch { /* ignore */ }
      }
    })
  }

  const registerSection = (source: { reflect: { get(name: string, strict?: boolean): unknown } }): void => {
    if (disposed || sectionAttempted) return
    sectionAttempted = true
    let systemPrompt: SystemPromptFace | undefined
    try {
      systemPrompt = source.reflect.get('systemPrompt', false) as SystemPromptFace | undefined
    } catch {
      systemPrompt = undefined
    }
    if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') return
    try {
      const rawDispose: unknown = systemPrompt.section(createAttachmentWorkspaceSection())
      if (typeof rawDispose === 'function') {
        sectionDisposers.push(() => {
          try { Reflect.apply(rawDispose, undefined, []) } catch { /* ignore */ }
        })
      }
    } catch { /* 注册失败降级,其余功能照常 */ }
  }

  const injectFn = (ctx as unknown as { inject?: (names: string[], cb: (inner: Context) => void) => unknown }).inject
  const initialUploads = (() => {
    try { return ctx.reflect.get('fileUploads', false) as unknown } catch { return undefined }
  })()
  if (initialUploads !== undefined && initialUploads !== null) {
    wrapFileUploads(ctx)
  } else if (typeof injectFn === 'function') {
    ctx.inject(['fileUploads'], (inner: Context) => { wrapFileUploads(inner) })
  }
  const initialPrompt = (() => {
    try { return ctx.reflect.get('systemPrompt', false) as unknown } catch { return undefined }
  })()
  if (initialPrompt !== undefined && initialPrompt !== null) {
    registerSection(ctx)
  } else if (typeof injectFn === 'function') {
    ctx.inject(['systemPrompt'], (inner: Context) => { registerSection(inner) })
  }
  // fileHostPath 包装:E12 验证通过后按 80 号步骤 8 实现(attachments 可能晚于本插件就绪,走 inject)。
  const initialAttachments = (() => {
    try { return ctx.reflect.get('attachments', false) as unknown } catch { return undefined }
  })()
  if (initialAttachments !== undefined && initialAttachments !== null) {
    wrapFileHostPath(ctx)
  } else if (typeof injectFn === 'function') {
    ctx.inject(['attachments'], (inner: Context) => { wrapFileHostPath(inner) })
  }

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const restore of restores.reverse()) restore()
      restores.length = 0
      for (const disposeSection of sectionDisposers.reverse()) {
        try { disposeSection() } catch { /* ignore */ }
      }
      sectionDisposers.length = 0
      void wrappedAny
    },
  }
}

/** 测试/诊断:FileUploads 包装的目标方法名(顺带导出避免魔法字符串漂移)。 */
export const ATTACHMENT_WORKSPACE_WRAPPED_METHODS: readonly string[] = WRAPPED_METHODS.map(m => m.method)
export type { FileUploadsFace }
