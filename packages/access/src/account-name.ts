/**
 * 账号名统一规则（隔离① / 多租户路径安全）。
 *
 * 严格规则：首字符必须为字母或数字（拒绝 `.`、`_`、`-` 开头及 `.`、`..`、`.tmp`
 * 等路径段/隐藏路径），后续仅允许字母/数字/`.`/`_`/`-`，整体长度 2–32；
 * 同时拒绝 `/`、`\`、NUL 与控制字符/空白。与 `password.ts` 账号校验、迁移脚本、
 * 工作区权限归一、OS 身份白名单同源。
 *
 * 旧规则（`[A-Za-z0-9_.-]{2,32}`）合法但新规则非法的存量账号（如 `_ops`、`-svc`、
 * `.bot`、`..`）由迁移/启动门禁按单账号隔离，不改全局状态；升级前可用
 * `deploy/check-accounts.mjs` 扫描并按输出的 SQL/目录步骤改名。
 */
import { isAbsolute, join, resolve, sep } from 'node:path'

export const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/

/** 旧版账号名规则（仅用于识别存量遗留账号并输出改名报告；新写入一律禁止）。 */
export const LEGACY_ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9_.-]{2,32}$/

/** 旧规则合法、新规则非法（需改名）的遗留账号。 */
export function isLegacyInvalidAccountName(account: unknown): account is string {
  return typeof account === 'string'
    && LEGACY_ACCOUNT_NAME_PATTERN.test(account)
    && !ACCOUNT_NAME_PATTERN.test(account)
}

/** 为遗留/非法账号名生成符合新规则的建议改名（仅用于报告与 SQL 提示）。 */
export function suggestedAccountName(account: string, userId: number): string {
  const cleaned = account
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .replace(/^[^A-Za-z0-9]+/, '')
  return ACCOUNT_NAME_PATTERN.test(cleaned) ? cleaned : `u${String(userId)}`
}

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
