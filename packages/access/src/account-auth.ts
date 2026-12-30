/**
 * 会话账号策略校验统一口径（M-2）。
 *
 * 无状态 HMAC cookie 只证明签发时身份；每次请求仍须校验账号名仍符合当前规则且未被
 * 隔离，防止升级前签发的旧 cookie 让 `_ops`/`-svc` 等遗留账号继续访问管理/个人面。
 * 与账户名规则（`account-name.ts`）和隔离名单（`isolation-quarantine.ts`，与 #262
 * 同一实现）同源；各 HTTP/WS/守卫入口共用，不得各自只比对密码版本。
 */
import { isValidAccountName } from './account-name.ts'
import { isAccountQuarantined } from './isolation-quarantine.ts'

export type AccountPolicyRejectionReason = 'invalid-account-name' | 'quarantined'

export interface AccountPolicyRejection {
  readonly reason: AccountPolicyRejectionReason
  readonly account: string
}

export interface AccountQuarantineDeps {
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
  readonly dataDir?: string | undefined
  readonly accessDir?: string | undefined
}

/** 账号名 + 隔离状态策略判定；undefined = 账号可用。 */
export function accountPolicyRejection(
  account: string,
  isQuarantined?: (account: string) => boolean,
): AccountPolicyRejection | undefined {
  if (!isValidAccountName(account)) return { reason: 'invalid-account-name', account }
  if (isQuarantined?.(account) === true) return { reason: 'quarantined', account }
  return undefined
}

/** 由依赖面解析隔离检查器；显式注入优先，其次 `dataDir`/`accessDir` 下名单文件。 */
export function quarantineCheckerOf(deps: AccountQuarantineDeps): ((account: string) => boolean) | undefined {
  if (deps.isAccountQuarantined !== undefined) return deps.isAccountQuarantined
  const accessDir = deps.accessDir ?? deps.dataDir
  if (accessDir === undefined) return undefined
  return (account: string): boolean => isAccountQuarantined(accessDir, account)
}

export interface SessionCookieLike {
  resolveUser(cookie: string | undefined): { readonly userId: number; readonly passwordVersion: number } | undefined
}

export interface AccountUserStoreLike<T extends { readonly account: string }> {
  getPasswordVersion(userId: number): number | undefined
  getUserById(userId: number): T | undefined
}

/**
 * cookie → 会话 → pwv 对账 → 用户 → 账号策略校验。
 * 任一环节失败返回 undefined（调用方按未登录/拒绝处理）。
 */
export function sessionAccountUser<T extends { readonly account: string }>(
  session: SessionCookieLike,
  store: AccountUserStoreLike<T>,
  cookie: string | undefined,
  isQuarantined?: (account: string) => boolean,
): T | undefined {
  const claims = session.resolveUser(cookie)
  if (claims === undefined) return undefined
  const passwordVersion = store.getPasswordVersion(claims.userId)
  if (passwordVersion === undefined || passwordVersion !== claims.passwordVersion) return undefined
  const user = store.getUserById(claims.userId)
  if (user === undefined) return undefined
  if (accountPolicyRejection(user.account, isQuarantined) !== undefined) return undefined
  return user
}

/** 旧会话被拒时的中文提示（403 文案与审计原因一致）。 */
export function accountPolicyMessage(reason: AccountPolicyRejectionReason): string {
  return reason === 'invalid-account-name'
    ? '账号名不符合当前规范，请联系管理员改名后再登录'
    : '账号已被隔离，请联系管理员处理'
}
