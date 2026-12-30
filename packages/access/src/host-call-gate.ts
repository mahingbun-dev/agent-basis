/**
 * B-1:present.open / changes.open 的调用方身份注入门(connection/request waterfall)。
 *
 * 上游这两条精确 fetch 路由走 owner Peer(上游 handler 用注册时插件 ctx 调
 * workspaceFiles.stat / desktopFiles.*,取不到 invocation),若不在请求进入 handler 前
 * 注入调用方身份,宿主包装只能看到 product:false 而直通。本门在 connection/request
 * (bridge 之前)按产品 cookie 复核账号/密码版本/隔离状态/会话归属,拒绝即不 next();
 * 放行后在 AsyncLocalStorage 中携带调用方 userId/account/sessionId 包裹 next(),使
 * wrapWorkspaceFiles/wrapDesktopFiles 在 handler 内 fail-closed 判定并审计。
 */
import type { AccessAuditEvent } from './audit.ts'
import { isValidAccountName } from './account-name.ts'
import { sessionIdOf } from './mux.ts'
import { runWithHostCaller } from './attachment-guard.ts'

export const HOST_CALLER_FETCH_ROUTES: readonly string[] = ['/api/present.open', '/api/changes.open']

export interface HostCallGateRequest {
  readonly url?: unknown
  readonly method?: unknown
  readonly headers?: unknown
  destroy?: () => void
}

export interface HostCallGateResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown
  end(chunk?: unknown, ...rest: unknown[]): unknown
  once?: (event: 'finish' | 'close', listener: () => void) => unknown
  readonly writableEnded?: boolean
}

export type HostCallGateListener = (
  request: HostCallGateRequest,
  response: HostCallGateResponse,
  next: () => Promise<void>,
) => Promise<void>

export interface HostCallGateDeps {
  readonly store: {
    sessionOwner(sessionId: string): number | undefined
    getPasswordVersion(userId: number): number | undefined
    getUserById(userId: number): { readonly id: number; readonly account: string } | undefined
  }
  readonly session: {
    resolveUser(cookieHeader: string | undefined): { readonly userId: number; readonly passwordVersion: number } | undefined
  }
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
  audit(event: AccessAuditEvent): void
}

export interface HostCallEventHost {
  on?: (event: 'connection/request', listener: HostCallGateListener, options?: { readonly prepend?: boolean }) => () => void
}

function headerOf(request: HostCallGateRequest, name: string): string | undefined {
  const headers = request.headers
  if (headers === null || typeof headers !== 'object') return undefined
  const record = headers as Record<string, unknown>
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== lower) continue
    if (typeof value === 'string') return value
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  }
  return undefined
}

function pathnameOf(rawUrl: string): string {
  if (rawUrl.startsWith('/')) return (rawUrl.split('?')[0] ?? '')
  try { return new URL(rawUrl).pathname } catch { return rawUrl.split('?')[0] ?? '' }
}

function reject(request: HostCallGateRequest, response: HostCallGateResponse, status: number, body: string): void {
  const destroyBody = (): void => {
    try { request.destroy?.() } catch { /* 已断 */ }
  }
  const destroyAfterFlush = typeof request.destroy === 'function'
  if (destroyAfterFlush && typeof response.once === 'function') response.once('finish', destroyBody)
  try {
    response.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
      connection: 'close',
    })
  } catch { /* 头部已发 */ }
  try {
    response.end(body)
    return
  } catch { /* 连接已断 */ }
  if (destroyAfterFlush) destroyBody()
}

export function createHostCallGate(deps: HostCallGateDeps): { listener: HostCallGateListener } {
  const auditDeny = (route: string, reason: string, extra: Record<string, unknown> = {}): void => {
    deps.audit({
      kind: 'access.host-call',
      ok: false,
      detail: { route, reason, ...extra },
    })
  }
  const listener: HostCallGateListener = async (request, response, next) => {
    const rawUrl = typeof request.url === 'string' ? request.url : ''
    const pathname = pathnameOf(rawUrl)
    if (!HOST_CALLER_FETCH_ROUTES.includes(pathname)) return next()
    const claims = deps.session.resolveUser(headerOf(request, 'cookie'))
    if (claims === undefined) {
      auditDeny(pathname, 'unauthenticated')
      reject(request, response, 401, 'unauthorized')
      return
    }
    const pwv = deps.store.getPasswordVersion(claims.userId)
    if (pwv === undefined || pwv !== claims.passwordVersion) {
      auditDeny(pathname, 'session-invalid')
      reject(request, response, 401, 'unauthorized')
      return
    }
    const user = deps.store.getUserById(claims.userId)
    if (user === undefined) {
      auditDeny(pathname, 'user-missing')
      reject(request, response, 401, 'unauthorized')
      return
    }
    if (!isValidAccountName(user.account)) {
      auditDeny(pathname, 'invalid-account-name', { account: user.account })
      reject(request, response, 403, 'forbidden')
      return
    }
    if (deps.isAccountQuarantined?.(user.account) === true) {
      auditDeny(pathname, 'quarantined', { account: user.account })
      reject(request, response, 403, 'forbidden')
      return
    }
    const sessionId = sessionIdOf(rawUrl)
    if (sessionId === undefined) {
      auditDeny(pathname, 'session-missing', { account: user.account })
      reject(request, response, 400, 'sessionId is required')
      return
    }
    const owner = deps.store.sessionOwner(sessionId)
    if (owner === undefined || owner !== user.id) {
      auditDeny(pathname, 'session-foreign', { account: user.account, sessionId })
      reject(request, response, 404, 'not found')
      return
    }
    await runWithHostCaller({ userId: user.id, account: user.account, sessionId, route: pathname }, () => next())
  }
  return { listener }
}

export function installHostCallGate(
  deps: HostCallGateDeps,
  host: HostCallEventHost | undefined,
): (() => void) | undefined {
  const on = host?.on
  if (typeof on !== 'function') return undefined
  try {
    return on('connection/request', createHostCallGate(deps).listener, { prepend: true })
  } catch {
    return undefined
  }
}
