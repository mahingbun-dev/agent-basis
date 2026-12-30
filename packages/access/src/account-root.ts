import { resolve } from 'node:path'
import { ACCOUNT_PATTERN } from './password.ts'
import { withinRoot } from './within-root.ts'

/** 账号工作区根被拒(账号不合规范或解析路径越出 tenantRoot)。调用方按 fail-closed 处理。 */
export class WorkspaceRootError extends Error {
  readonly account: string
  constructor(account: string, reason: string) {
    super(`账号工作区根不可用(${reason})`)
    this.name = 'WorkspaceRootError'
    this.account = account
  }
}

/**
 * 校验并解析账号工作区根(纯校验,不建目录,不写日志):
 * `<tenantRoot>/<account>`,账号必须匹配 ACCOUNT_PATTERN,且 resolve 结果既不能等于
 * tenantRoot 也必须经 withinRoot 钳制在 tenantRoot 内。失败一律抛 WorkspaceRootError,
 * 调用方按 fail-closed 处理(不得裸 join tenantRoot + account)。
 *
 * 跨包稳定签名(access / glue memory-plugin / #262/#263/#264 共用):只依赖
 * node:path + password 常量 + withinRoot,轻量 subpath `@eterna/access/account-root`
 * 避免拉起完整 access 插件入口。
 */
export function validatedUserRoot(tenantRoot: string, account: string): string {
  const base = resolve(tenantRoot)
  if (!ACCOUNT_PATTERN.test(account)) {
    throw new WorkspaceRootError(account, '账号不符合规范白名单')
  }
  const root = resolve(base, account)
  if (root === base || !withinRoot(root, base)) {
    throw new WorkspaceRootError(account, '解析路径越出账号根')
  }
  return root
}
