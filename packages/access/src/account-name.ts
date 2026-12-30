/**
 * 账号名统一规则（隔离① / 多租户路径安全）。
 *
 * 禁止首字符为点（拒绝 `.`、`..`、`.tmp` 等路径段），整体长度 2–32；
 * 与 `password.ts` 账号校验、迁移脚本、工作区权限归一、OS 身份白名单同源。
 * 迁移脚本（.mjs）无法直接导入 TS 时保留同一正则字面量，改一处必须全量同步。
 */
import { isAbsolute, join, resolve, sep } from 'node:path'

export const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/

export function isValidAccountName(account: unknown): account is string {
  return typeof account === 'string' && ACCOUNT_NAME_PATTERN.test(account)
}

/**
 * 安全解析 `<tenantRoot>/<account>` 账号根：
 * - 账号名必须符合统一规则；
 * - `resolve(tenantRoot, account) === join(tenantRoot, account)` 且以 `tenantRoot + sep` 开头；
 * - 不满足返回 undefined（调用方必须报错/跳过，不得 chmod/chown）。
 */
export function safeAccountRoot(tenantRoot: string, account: string): string | undefined {
  if (typeof tenantRoot !== 'string' || tenantRoot.length === 0 || tenantRoot.includes('\0')) return undefined
  if (!isValidAccountName(account)) return undefined
  const root = resolve(tenantRoot)
  if (!isAbsolute(root)) return undefined
  const expected = join(root, account)
  const candidate = resolve(root, account)
  if (candidate !== expected) return undefined
  const prefix = root.endsWith(sep) ? root : root + sep
  if (!candidate.startsWith(prefix)) return undefined
  return candidate
}
