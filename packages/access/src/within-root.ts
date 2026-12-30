/**
 * 根内判定(T1 G4 修复,2026-11-11):双侧 realpath 实解析 + 上游物理路径语义。
 * tenant 守卫、sandbox 钳制与 81 附件库守卫共用(T3)。
 *
 * 与上游 `dsh-util-file-operations` 的 `displayPath`/`resolveTarget` 同口径:
 * POSIX 路径含 `..` 段时保留原拼写(不先做词法 resolve),由 realpath 沿 symlink
 * 物理展开后再 `..`;`targetKey`/判定一律基于 realpath。这样 `link -> /` +
 * `link/../etc/passwd` 解析为 `/etc/passwd`(而非 `<cwd>/etc/passwd`)。
 */
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export interface PhysicalTarget {
  /** 上游 displayPath:含 `..` 段的 POSIX 路径保留原拼写;其余为词法 resolve。 */
  readonly display: string
  /** 上游 targetKey/real:存在祖先 realpath 后拼回尾段(符号链接已物理展开)。 */
  readonly real: string
}

/** 路径解析失败(上游 FS_NOT_FOUND 对应;调用方按 unresolvable/拒绝处理)。 */
export class PhysicalPathError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PhysicalPathError'
    this.code = code
  }
}

/** 上游 displayPath 同步复刻(dsh-util-file-operations/lib/index.js:332-340)。 */
export function displayPathFor(cwd: string, path: string, platform: string = process.platform): string {
  const baseCwd = isAbsolute(cwd) && cwd !== '' ? cwd : resolve(cwd === '' ? '/' : cwd)
  if (platform === 'win32') return resolve(baseCwd, path)
  const raw = isAbsolute(path) ? path : `${baseCwd}${baseCwd.endsWith('/') ? '' : '/'}${path}`
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw)) return raw
  return resolve(baseCwd, path)
}

/**
 * 上游 resolveTarget 同步复刻(dsh-util-file-operations/lib/index.js:342-380)。
 * - `display` 经 realpath 成功 → real 即 realpath;
 * - ENOENT → 自缺失路径向上找最近存在祖先 realpath,拼回尾段;
 *   若缺失段含 `..`(父目录缺失时穿越)或 ENOTDIR → 抛 `FS_NOT_FOUND`;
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
  try {
    // 必须 native:非 native 的 realpathSync 在 macOS 会先词法归一化 `..`,与上游
    // `fs.promises.realpath`(物理沿 symlink 展开后再 `..`)语义不一致。
    return { display, real: realpathSync.native(display) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOTDIR') throw new PhysicalPathError('FS_NOT_FOUND', `not a directory: ${display}`)
    if (code !== 'ENOENT') throw error
  }
  const missing: string[] = [basename(display)]
  let ancestor = dirname(display)
  for (;;) {
    try {
      const real = realpathSync.native(ancestor)
      if (missing.includes('..')) {
        throw new PhysicalPathError('FS_NOT_FOUND', `parent traversal crosses missing directory: ${display}`)
      }
      return { display, real: join(real, ...missing) }
    } catch (error) {
      if (error instanceof PhysicalPathError) throw error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') throw error
      const parent = dirname(ancestor)
      if (parent === ancestor) return { display, real: display }
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

function physicalReal(path: string, root?: string): string | undefined {
  try {
    if (root !== undefined) return resolvePhysicalTarget(root, path).real
    return resolvePhysicalTarget('/', path).real
  } catch {
    return undefined
  }
}

/**
 * 路径是否位于 root 内(双侧 realpath 物理语义;符号链接越根/`link/..` 逃逸拒绝)。
 * 任一解析失败(缺失父目录跨越 `..`、循环链接等)一律 fail-closed 返回 false。
 */
export function withinRoot(path: string, root: string): boolean {
  if (typeof path !== 'string' || path.trim() === '' || typeof root !== 'string' || root.trim() === '') return false
  const resolvedRoot = physicalReal(root)
  const resolvedPath = physicalReal(path)
  if (resolvedRoot === undefined || resolvedPath === undefined) return false
  if (resolvedPath === resolvedRoot) return true
  const prefix = resolvedRoot.endsWith('/') ? resolvedRoot : `${resolvedRoot}/`
  return resolvedPath.startsWith(prefix)
}
