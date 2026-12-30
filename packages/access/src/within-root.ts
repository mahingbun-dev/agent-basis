/**
 * 根内判定(T1 G4 修复,2026-11-11):符号链接实解析后比对。
 * tenant 守卫与 sandbox 钳制共用(T3)。
 *
 * 2026-12-30 改物理语义(设计文档 85 / PR #261 评审 A1):**不先做词法折叠**,逐段解析
 * 符号链接,`..` 作用于「已解析符号链接后的真实父目录」——与内核路径解析、上游
 * dsh-util-file-operations(保留原拼写做真实路径遍历)一致。此前的写法先 `resolve(p)`
 * 折叠 `..` 再 realpath:账号根内若有指向根外的 symlink `link`,`<根>/link/../x` 被折成
 * `<根>/x`(根内)放行,而内核实际打开的是根外的 `x`。
 *
 * 为什么不能直接用 `fs.realpathSync`:Node 的 JS 实现会先 `path.resolve` 词法规范化再
 * 解析符号链接(2026-12-30 实测,v24.24.0):`<根>/link/../secret` 返回 `<根>/secret`。
 * 故这里自写逐段解析器。
 */
import { lstatSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

/** 单次解析允许经过的符号链接数上限(同 Linux ELOOP 阈值;超过按越界处理)。 */
const MAX_SYMLINKS = 40

/**
 * 物理解析:返回 `input` 的真实路径。逐段处理——`.` 跳过、`..` 回退到**已解析**的
 * 真实父目录、符号链接读取目标后递归解析(相对目标相对于链接所在目录)、其余段原样接续。
 * 不存在/不可 lstat 的段按字面接续(其后不可能再有符号链接;内核对这类路径同样只能
 * 落在该字面位置或失败),但其后的 `..` 仍按已解析前缀回退——结果只会偏严,不会放宽。
 * 符号链接层数超限抛错(由 withinRoot 按越界处理)。
 */
function physical(input: string, state: { links: number } = { links: 0 }): string {
  const absolute = isAbsolute(input) ? input : resolve(input)
  let resolved = parse(absolute).root
  for (const part of absolute.split(sep)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      resolved = dirname(resolved)
      continue
    }
    const candidate = join(resolved, part)
    let target: string | undefined
    try {
      if (lstatSync(candidate).isSymbolicLink()) target = readlinkSync(candidate)
    } catch {
      // 段不存在或不可读:按字面接续(见函数注)
    }
    if (target === undefined) {
      resolved = candidate
      continue
    }
    // 计数跨递归共享:符号链接环在总步数超限时抛错,而不会递归到栈溢出。
    if (++state.links > MAX_SYMLINKS) throw new Error(`too many symbolic links: ${input}`)
    // 目标不做词法规范化:`..` 同样要按物理语义逐段解析。
    resolved = physical(isAbsolute(target) ? target : `${dirname(candidate)}${sep}${target}`, state)
  }
  return resolved
}

/**
 * 物理解析结果(逐段解析符号链接、`..` 按已解析真实父目录,同 withinRoot 语义)。
 * 解析失败(符号链接成环等)返回 undefined;供宿主读面守卫额外检查物理目标文件名。
 */
export function resolvePhysical(input: string): string | undefined {
  try {
    return physical(input)
  } catch {
    return undefined
  }
}

export function withinRoot(path: string, root: string): boolean {
  try {
    const resolved = physical(path)
    const boundary = physical(root)
    const prefix = boundary.endsWith(sep) ? boundary : boundary + sep
    return resolved === boundary || resolved.startsWith(prefix)
  } catch {
    // 解析失败(符号链接成环等):按越界处理——拒绝是安全方向。
    return false
  }
}
