/**
 * 会话账号策略的 HTTP 统一拒绝面（M-2）。
 *
 * 旧 cookie（升级前签发 / 账号后被隔离）命中后一律 403 + 清 cookie + 审计，
 * 不让遗留非法账号继续落进各端点各自的 401/403 分支。
 */
import type { AccessAuditEvent } from './audit.ts'
import {
  accountPolicyMessage, accountPolicyRejection, quarantineCheckerOf,
  type AccountPolicyRejection, type AccountQuarantineDeps, type AccountUserStoreLike, type SessionCookieLike,
} from './account-auth.ts'
import { clientIp, errorReply, type AccessReply, type AccessRequest } from './http.ts'

export interface AccountPolicyHttpDeps extends AccountQuarantineDeps {
  readonly session: SessionCookieLike & { clearCookieHeader?(): string }
  readonly store: AccountUserStoreLike<{ readonly account: string }>
  audit(event: AccessAuditEvent): void
}

/** 仅当会话签名/pwv 有效、但账号名不合规或处于隔离名单时返回拒绝原因。 */
export function cookieAccountRejection(
  deps: AccountPolicyHttpDeps,
  cookie: string | undefined,
): AccountPolicyRejection | undefined {
  const claims = deps.session.resolveUser(cookie)
  if (claims === undefined) return undefined
  const passwordVersion = deps.store.getPasswordVersion(claims.userId)
  if (passwordVersion === undefined || passwordVersion !== claims.passwordVersion) return undefined
  const user = deps.store.getUserById(claims.userId)
  if (user === undefined) return undefined
  return accountPolicyRejection(user.account, quarantineCheckerOf(deps))
}

/** 旧会话拒绝应答：403 + 清 cookie + 审计；无策略拒绝返回 undefined。 */
export function accountRejectionReply(
  deps: AccountPolicyHttpDeps,
  req: AccessRequest,
  rejection: AccountPolicyRejection | undefined = cookieAccountRejection(deps, req.cookie),
): AccessReply | undefined {
  if (rejection === undefined) return undefined
  deps.audit({
    kind: 'access.session.rejected',
    account: rejection.account,
    ip: clientIp(req.xff),
    ok: false,
    detail: { reason: rejection.reason },
  })
  const setCookie = deps.session.clearCookieHeader?.()
  return errorReply(403, accountPolicyMessage(rejection.reason), setCookie === undefined ? [] : [['set-cookie', setCookie]])
}

/** 端点未登录应答（routes/mobile 等统一入口）：旧会话策略拒绝优先，否则 401。 */
export function unauthorizedReply(deps: AccountPolicyHttpDeps, req: AccessRequest): AccessReply {
  return accountRejectionReply(deps, req) ?? errorReply(401, '未登录')
}
