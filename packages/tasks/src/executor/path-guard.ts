/**
 * 产物读写的路径守卫(60 号 §9.3「文件链接只是定位符,不是权限凭证」)。
 *
 * ## 为什么写入侧直接拦截不够
 * `submissions.ts` 的 `withinTicket` 只挡了绝对路径与 `..`(不做规范化后判断——那会
 * 自欺)。但 §9.3 点名的三类攻击面里,**软链**绕不过字符串检查:`<ticket>/link.png`
 * 指向 `/data/.eterna/shared/secret.png` 时路径字符串完美合法。唯一可靠的判据是
 * `realpath`——解析掉所有符号跳转**之后**再比前缀。
 *
 * ## 两条断言
 * - `assertWithinRoot(root, target)`:目标(真实路径)必须在根(真实路径)内。
 *   root 本身不存在时用 resolve 后的字符串判(fail-closed:不因根缺失就放行)。
 * - `assertOwnerMatches(expectedRealm, actualRealm)`:调用方身份与资源归属必须一致
 *   (跨账号猜 id 的第二道闸;第一道在解析面)。
 *
 * 本文件是纯函数 + fs 只读,便于在任何入口(预览/下载/资源读取/媒体落盘)复用。
 */
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 越界原因(结构化:调用方映射成 403/工具错误,不泄露被挡路径之外的任何信息)。 */
export type PathGuardFailure =
  /** 目标不是绝对路径(相对路径的解释权归调用方 cwd,不可信)。 */
  | { readonly code: 'notAbsolute'; readonly target: string }
  /** 目标解析后不在根内(含 `..` 逃逸与软链跳转)。 */
  | { readonly code: 'outsideRoot'; readonly target: string; readonly root: string }
  /** 目标本身不存在(读侧);写侧的父目录不存在同code。 */
  | { readonly code: 'missing'; readonly target: string }
  /** 调用方账号与资源归属不一致(§9.3 的 owner 面)。 */
  | { readonly code: 'ownerMismatch'; readonly expected: string; readonly actual: string }

export type PathGuard = { readonly ok: true; readonly real: string } | { readonly ok: false; readonly failure: PathGuardFailure }

/** 越界原因的中文提示(不含绝对路径细节——错误体不该成为探测工具)。 */
export function pathGuardMessage(failure: PathGuardFailure): string {
  switch (failure.code) {
    case 'notAbsolute': return '资源路径必须是绝对路径'
    case 'outsideRoot': return '资源不在当前账号允许的目录内,已拒绝访问'
    case 'missing': return '资源不存在或已被移除'
    case 'ownerMismatch': return '该资源不属于当前账号,已拒绝访问'
  }
}

/** 真实路径(目标不存在时返回 undefined;软链按 realpath 解开)。 */
function realOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * 目标是否在根内(§9.3 的 withinRoot,含软链)。
 *
 * - 目标必须是绝对路径;
 * - 目标必须存在(读侧语义;写侧先建父目录,再对父目录断言);
 * - 根存在时对根也取 realpath(根自身可能是软链,如 `/data` 指向别的卷);
 * - 比较用 `relative()` 而非 startsWith:`/srv/alice2` 不会误判为在 `/srv/alice` 内。
 */
export function assertWithinRoot(root: string, target: string): PathGuard {
  if (!isAbsolute(target)) return { ok: false, failure: { code: 'notAbsolute', target } }
  const realTarget = realOf(target)
  if (realTarget === undefined) return { ok: false, failure: { code: 'missing', target } }
  const realRoot = realOf(root) ?? resolve(root)
  const rel = relative(realRoot, realTarget)
  // rel === '' 表示目标就是根本身(目录读取允许);其余不得以 .. 起头或含 .. 段。
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    return { ok: false, failure: { code: 'outsideRoot', target, root } }
  }
  return { ok: true, real: realTarget }
}

/**
 * 写侧断言:目标是**将要创建的文件**——不存在是正常的,但它的父目录必须存在且在根内。
 *
 * @returns 父目录的真实路径(调用方据此拼最终文件名,避免父目录本身是软链时的歧义)。
 */
export function assertWritableWithinRoot(root: string, target: string): PathGuard {
  if (!isAbsolute(target)) return { ok: false, failure: { code: 'notAbsolute', target } }
  const parent = resolve(target, '..')
  if (!existsSync(parent)) return { ok: false, failure: { code: 'missing', target: parent } }
  const guard = assertWithinRoot(root, parent)
  if (!guard.ok) return guard
  // 目标若已存在(覆盖写),它自己也必须真实落在根内——否则是在改写外部的软链目标。
  if (existsSync(target)) {
    const self = assertWithinRoot(root, target)
    if (!self.ok) return self
    return { ok: true, real: self.real }
  }
  return { ok: true, real: resolve(guard.real, target.slice(target.lastIndexOf(sep) + 1)) }
}

/** 归属断言结果(§9.3「预览、下载、工单资源读取均重新执行 owner 校验」)。 */
export type OwnerGuard = { readonly ok: true } | { readonly ok: false; readonly failure: PathGuardFailure }

/** 归属断言:调用方账号与资源归属必须一致(空值一律拒)。 */
export function assertOwner(expected: string, actual: string): OwnerGuard {
  if (expected === '' || actual === '' || expected !== actual) {
    return { ok: false, failure: { code: 'ownerMismatch', expected, actual } }
  }
  return { ok: true }
}
