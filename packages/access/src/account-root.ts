/**
 * 账号工作区根校验（#260 契约唯一来源）。
 *
 * `validatedUserRoot` 只校验、不建目录、不 chmod/chown；任何失败抛
 * `WorkspaceRootError(account, reason)`（fail-closed），调用方不得继续使用该路径。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ACCOUNT_PATTERN } from './password.ts'
import { withinRoot } from './within-root.ts'

export class WorkspaceRootError extends Error {
  readonly account: string

  constructor(account: string, reason: string) {
    super(`账号工作区根不可用(${reason})`)
    this.name = 'WorkspaceRootError'
    this.account = account
  }
}

export function validatedUserRoot(tenantRoot: string, account: string): string {
  const base = resolve(tenantRoot)
  if (!ACCOUNT_PATTERN.test(account)) throw new WorkspaceRootError(account, '账号不符合规范白名单')
  const root = resolve(base, account)
  if (root === base || !withinRoot(root, base)) throw new WorkspaceRootError(account, '解析路径越出账号根')
  let stats
  try {
    stats = lstatSync(root)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined
    // 未开通账号：纯路径合成，不在校验阶段创建目录。
    if (code === 'ENOENT') return root
    throw new WorkspaceRootError(account, `账号根不可访问（${error instanceof Error ? error.message : String(error)}）`)
  }
  // 账号根必须是非符号链接的真实目录，且实解析后仍指向本账号（拒绝 `<tenantRoot>/bob -> alice`
  // 这类兄弟账号符号链接/任何指向他处的链接）。
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new WorkspaceRootError(account, '账号根不是真实目录')
  }
  let realRoot: string
  let realBase: string
  try {
    realRoot = realpathSync(root)
    realBase = realpathSync(base)
  } catch (error) {
    throw new WorkspaceRootError(account, `账号根实解析失败（${error instanceof Error ? error.message : String(error)}）`)
  }
  // 既要求 root 本身未被链接（与 #260 契约一致），也兼容 macOS `/var -> /private/var`
  // 等平台祖先链接：此时 root 的实解析必须精确等于 realpath(base)/account。
  if (realRoot !== root && realRoot !== join(realBase, account)) {
    throw new WorkspaceRootError(account, '账号根实解析非本账号目录')
  }
  return root
}
