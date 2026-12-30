/**
 * 根内判定(T1 G4 修复,2026-11-11):物理路径语义(单一实现,#264 B-2)。
 *
 * 2026-12-30 起合并 #260/#261/#264 三套实现为同一模块:
 * - 物理语义与 #261 `a0db11ab` 一致:**不先做词法折叠**,逐段解析符号链接,`..` 作用于
 *   「已解析符号链接后的真实父目录」——与内核路径解析、上游 `dsh-util-file-operations`
 *   的 `displayPath`/`resolveTarget` 一致。Node 的 `fs.realpathSync` JS 实现会先
 *   `path.resolve` 词法折叠 `..`,故这里自写逐段解析器。
 * - 缺失段之后再次出现 `..` 一律 fail-closed(返回 false / undefined / 抛
 *   `FS_NOT_FOUND`):缺失祖先本身无法 lstat,校验后若被放入指向根外的 symlink,
 *   `缺失段/..` 可落到根外。
 * - 相对输入不先做词法折叠:以 `cwd`(默认 `process.cwd()`)锚定后按物理语义逐段解析。
 * - ENOTDIR(父路径段是普通文件)按上游 `FS_NOT_FOUND` 处理。
 *
 * 导出面是 #261 与 #264 的并集:
 * - `resolvePhysical(input, cwd?)`:兼容 #261 `host-read-guard.ts` 等调用,失败返回 undefined;
 * - `withinRoot(path, root, cwd?)`:根内判定,`root` 为文件系统根(`/`、`C:\`)时显式拒绝
 *   (避免 `root==='/'` 使任意绝对路径返回 true);前缀用 `sep` 拼接,win32 比较忽略大小写;
 * - `displayPathFor(cwd, path, platform?)` / `resolvePhysicalTarget(cwd, path, platform?)` /
 *   `PhysicalTarget` / `PhysicalPathError`:#264 attachment 模块使用的兼容层,复用同一
 *   `physical()` 实现,`display` 与上游 `displayPath` 同口径(含 win32 drive-relative
 *   与相对 cwd 基于 `env.cwd` 的规则),win32 祖先为普通文件时抛 `FS_NOT_FOUND`。
 * - `resolvePhysicalTarget` 的 `platform` 仅用于路径词法(drive-relative / resolve);
 *   真实文件系统解析仍走本机 fs。
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, posix, sep, win32 } from 'node:path'

/** 单次解析允许经过的符号链接数上限(同 Linux ELOOP 阈值;超过按越界处理)。 */
const MAX_SYMLINKS = 40

/** 路径解析失败(上游 FS_NOT_FOUND 对应;调用方按 unresolvable/拒绝处理)。 */
export class PhysicalPathError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PhysicalPathError'
    this.code = code
  }
}

export interface PhysicalTarget {
  /** 上游 displayPath:含 `..` 段的 POSIX 路径保留原拼写;其余为词法 resolve。 */
  readonly display: string
  /** 上游 targetKey/real:逐段物理解析结果(符号链接已展开、`..` 作用于真实父目录)。 */
  readonly real: string
}

interface PhysicalState {
  links: number
}

interface PhysicalResult {
  path: string
  /** 解析尾段曾遇到不存在的段(缺失尾模式)。 */
  missing: boolean
}

function physical(input: string, cwd: string, state: PhysicalState = { links: 0 }): PhysicalResult {
  const absolute = isAbsolute(input) ? input : `${cwd}${sep}${input}`
  let resolved = parse(absolute).root
  let missing = false
  const parts = absolute.split(sep === '\\' ? /[\\/]/u : '/')
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      // 缺失祖先之后出现 `..`:无法确认该缺失段是否已被换成指向根外的 symlink,
      // fail-closed(physical 抛错 → withinRoot 返回 false / resolvePhysical 返回 undefined)。
      if (missing) throw new PhysicalPathError('FS_NOT_FOUND', `parent traversal after missing segment: ${input}`)
      resolved = dirname(resolved)
      continue
    }
    if (missing) {
      // 缺失尾只按字面接续普通名字段(不重做 lstat;创建路径的句柄复核由调用方负责)。
      resolved = join(resolved, part)
      continue
    }
    const candidate = join(resolved, part)
    let stat
    try {
      stat = lstatSync(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTDIR') {
        throw new PhysicalPathError('FS_NOT_FOUND', `a parent path segment is not a directory: ${input}`)
      }
      if (code !== 'ENOENT') throw error
      missing = true
      resolved = candidate
      continue
    }
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(candidate)
      // 计数跨递归共享:符号链接环在总步数超限时抛错,而不会递归到栈溢出。
      if (++state.links > MAX_SYMLINKS) throw new PhysicalPathError('FS_NOT_FOUND', `too many symbolic links: ${input}`)
      // 目标不做词法规范化:`..` 同样要按物理语义逐段解析。
      const nested = physical(isAbsolute(target) ? target : `${dirname(candidate)}${sep}${target}`, cwd, state)
      resolved = nested.path
      missing = nested.missing
    } else {
      resolved = candidate
    }
  }
  return { path: resolved, missing }
}

/**
 * 物理解析结果(逐段解析符号链接、`..` 按已解析真实父目录,同 withinRoot 语义)。
 * 解析失败(符号链接成环、缺失段后 `..`、ENOTDIR 等)返回 undefined。
 */
export function resolvePhysical(input: string, cwd: string = process.cwd()): string | undefined {
  try {
    return physical(input, cwd).path
  } catch {
    return undefined
  }
}

function isFilesystemRoot(path: string, platform: string = process.platform): boolean {
  if (platform === 'win32') return win32.parse(path).root === path
  return posix.parse(path).root === path
}

/**
 * 已物理解析的路径/根的根内前缀判定(纯函数,供 `withinRoot` 与 win32 单测共用)。
 * - 根为文件系统根(`/`、`C:\`)显式拒绝;
 * - 前缀按平台分隔符 `sep` 拼接;win32 比较忽略大小写。
 */
export function withinRootResolved(
  resolved: string,
  boundary: string,
  platform: string = process.platform,
): boolean {
  if (boundary === '' || isFilesystemRoot(boundary, platform)) return false
  if (resolved === boundary) return true
  const separator = platform === 'win32' ? win32.sep : posix.sep
  const prefix = boundary.endsWith(separator) ? boundary : `${boundary}${separator}`
  if (platform === 'win32') return resolved.toLowerCase().startsWith(prefix.toLowerCase())
  return resolved.startsWith(prefix)
}

/** 上游 displayPath 同步复刻(dsh-util-file-operations/lib/index.js:332-340)。 */
export function displayPathFor(cwd: string, path: string, platform: string = process.platform): string {
  const P = platform === 'win32' ? win32 : posix
  const driveRelative = platform === 'win32' && /^[A-Za-z]:(?![\\/])/u.test(cwd)
  const absoluteCwd = P.isAbsolute(cwd) || driveRelative ? cwd : `${process.cwd()}${P.sep}${cwd}`
  const raw = P.isAbsolute(path) ? path : `${absoluteCwd}${P.sep}${path}`
  const physicalPath = /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw) ? raw : P.resolve(absoluteCwd, path)
  /* Windows resolves `..` lexically before filesystem lookup. */
  return platform === 'win32' ? P.resolve(absoluteCwd, path) : physicalPath
}

/**
 * 上游 resolveTarget 同步复刻(dsh-util-file-operations/lib/index.js:342-380),
 * POSIX 侧复用本模块 `physical()` 逐段解析器(与 withinRoot/resolvePhysical 同一语义)。
 * - 空路径 / 缺失父目录跨越 `..` / ENOTDIR / 符号链接环 → 抛 `FS_NOT_FOUND`;
 * - 缺失尾(纯普通名字段)返回「最近存在祖先物理路径 + 缺失尾」;
 * - 其它错误(ELOOP/EACCES 等)原样抛。
 */
export function resolvePhysicalTarget(
  cwd: string,
  path: string,
  platform: string = process.platform,
): PhysicalTarget {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new PhysicalPathError('FS_NOT_FOUND', 'path is empty')
  }
  const display = displayPathFor(cwd, path, platform)
  if (platform === 'win32') {
    try {
      return { display, real: realpathSync.native(display) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOTDIR') throw new PhysicalPathError('FS_NOT_FOUND', `not a directory: ${display}`)
      if (code !== 'ENOENT') throw error
    }
    const missing: string[] = [win32.basename(display)]
    let ancestor = win32.dirname(display)
    for (;;) {
      try {
        const real = realpathSync.native(ancestor)
        if (missing.includes('..')) {
          throw new PhysicalPathError('FS_NOT_FOUND', `parent traversal crosses missing directory: ${display}`)
        }
        if (!statSync(real).isDirectory()) {
          throw new PhysicalPathError('FS_NOT_FOUND', `not a directory: ${display}`)
        }
        return { display, real: win32.join(real, ...missing) }
      } catch (error) {
        if (error instanceof PhysicalPathError) throw error
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT') throw error
        const parent = win32.dirname(ancestor)
        if (parent === ancestor) return { display, real: display }
        missing.unshift(win32.basename(ancestor))
        ancestor = parent
      }
    }
  }
  try {
    return { display, real: physical(display, process.cwd()).path }
  } catch (error) {
    if (error instanceof PhysicalPathError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOTDIR') throw new PhysicalPathError('FS_NOT_FOUND', `not a directory: ${display}`)
    throw error
  }
}

/**
 * 路径是否位于 root 内(物理语义;符号链接越根/`link/..` 逃逸拒绝)。
 * - 任一解析失败(缺失父目录跨越 `..`、ENOTDIR、循环链接等)一律 fail-closed 返回 false;
 * - `root` 为文件系统根(`/`、`C:\`)时显式拒绝(避免任意绝对路径返回 true);
 * - 相对路径以 `cwd`(默认 `process.cwd()`)为基准逐段解析,不先词法折叠 `..`;
 * - 前缀用 `sep` 拼接;win32 下比较忽略大小写。
 */
export function withinRoot(path: string, root: string, cwd: string = process.cwd()): boolean {
  if (typeof path !== 'string' || path.trim() === '' || typeof root !== 'string' || root.trim() === '') return false
  try {
    const resolved = physical(path, cwd).path
    const boundary = physical(root, cwd).path
    return withinRootResolved(resolved, boundary, process.platform)
  } catch {
    // 解析失败(符号链接成环、缺失段后 `..`、ENOTDIR 等):按越界处理——拒绝是安全方向。
    return false
  }
}
