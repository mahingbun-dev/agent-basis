/**
 * 登录门禁的索引页跳转(rc.2 适配:原来的 `connection.authorizeIndex` 包装已不存在)。
 *
 * 背景(rc.2 实码核对,2026-12-16):
 * - rc.2 `packages/host/webserver/src/index.ts` 先跑 `webserver/request` 瀑布
 *   (`(req,res,next)=>Promise<void>`),再按路由/fallback 做 authorize;frontend-static
 *   的 fallback 对 `/` 与 `/index.html` 要求 `required`,匿名请求得 401 文本
 *   (`unauthorized`),index HTML 根本不发;
 * - rc.2 `packages/host/authentication-token/src/index.ts` 在 `webserver/request`
 *   监听里只接管 `/` 且带 `token` 查询参数的 launch token 兑换(303 `./` +
 *   set-cookie;无效 token 401/503);其余请求 `next()`;
 * - rc.2 `connection.admit(request)` 做来源信任(`isTrustedApiRequest`:Host/
 *   trustedHosts/bind 地址 + Sec-Fetch-Site/Origin)与官方凭据认证,返回
 *   `{peer}` 或 `{rejection:401|403|503}`。
 *
 * 修法:注册 `webserver/request` 中间件,只处理索引页 GET/HEAD:
 * - `/` 带 `token` 查询参数 → `next()` 交官方监听器原样完成 token 兑换/报错;
 * - 调 `connection.admit(request)`:
 *   - `{peer}` → `next()`(已认证,后续路由/fallback 照常渲染 index);
 *   - `{rejection:401}` → 302 `/login` + `cache-control: no-store`(不再裸 401 文本);
 *   - `{rejection:403|503}` 或异常 → `next()`,保留上游 403/503 语义(来源拒绝
 *     与认证服务不可用不能被伪装成「请登录」);
 * - 非索引路径、非 GET/HEAD、socket 已断/响应已开始 → `next()`。
 *
 * 不改变任何鉴权决策:该拒的仍然拒,只把匿名索引请求的「表现层」换成登录页。
 * `/login` 自身在 plugin.ts 显式 `auth:'anonymous'`,不会被 rc.2 默认 required 拦住。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** 未认证索引请求的跳转目标。 */
export const LOGIN_GATE_LOCATION = '/login'

/** rc.2 `connection.admit` 的返回结构子集(不 import 上游类型面)。 */
export type LoginGateAdmission =
  | { readonly peer: unknown }
  | { readonly rejection: 401 | 403 | 503 }

/** rc.2 `webserver/request` 瀑布监听签名子集。 */
export type LoginGateListener = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => Promise<void>,
) => Promise<void>

/** 本模块消费的宿主结构子集:事件注册 + connection.admit。 */
export interface LoginGateHost {
  /** 注册 `webserver/request` 瀑布监听;返回 disposer(缺失返回 undefined 时降级不装)。 */
  onRequest(listener: LoginGateListener): (() => void) | undefined
  /** rc.2 `connection.admit(request)`:来源信任 + 官方凭据认证(容忍异常宿主返回空值)。 */
  admit(request: IncomingMessage): LoginGateAdmission | null | undefined
  /**
   * WP3.1(2026-12-17):产品会话校验(eterna_session 签名 + pwv + 用户存在)。
   * 官方 dsh-auth cookie 仅证明宿主 owner 凭据;未登录产品账号时索引页也应跳
   * /login(否则会先渲染无 API 权限的空壳)。缺席=旧行为(只做官方门禁,兼容单测)。
   */
  hasProductSession?(request: IncomingMessage): boolean
}

/** 解析请求目标;非法 URL 按非索引处理(交上游 400/404)。 */
function requestTarget(rawUrl: string | undefined): URL | undefined {
  try {
    return new URL(rawUrl ?? '/', 'http://dsh.invalid')
  } catch {
    return undefined
  }
}

/** 索引页路径:与 rc.2 frontend-static fallback 的 required 面一致(`/` 与 `/index.html`)。 */
function isIndexPath(url: URL): boolean {
  return url.pathname === '/' || url.pathname === '/index.html'
}

/**
 * 安装跳转门禁;返回还原闭包。宿主结构缺失(版本漂移/服务缺席)时返回 undefined
 * 且不做任何改动——保持既有行为(裸 401 或上游路由),不上抛、不阻断 apply。
 */
export function installLoginGate(host: LoginGateHost | undefined): (() => void) | undefined {
  if (host === undefined || typeof host.onRequest !== 'function' || typeof host.admit !== 'function') return undefined
  const listener: LoginGateListener = async (request, response, next) => {
    const url = requestTarget(request.url)
    if (url === undefined || !isIndexPath(url)) {
      await next()
      return
    }
    // 官方 launch token 兑换由 authentication-token 的 webserver/request 监听全权处理。
    if (url.pathname === '/' && url.searchParams.has('token')) {
      await next()
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      await next()
      return
    }
    if (response.destroyed || response.headersSent || request.socket.destroyed) return
    let admission: LoginGateAdmission | null | undefined
    try {
      admission = host.admit(request)
    } catch {
      // admit 异常交上游/兜底处理,绝不把认证故障误判为「未登录」造成假跳转。
      await next()
      return
    }
    if (admission !== null && admission !== undefined) {
      if ('peer' in admission) {
        // WP3.1:官方凭据已认证但无有效产品会话(例如登出后旧 dsh-auth cookie 仍在)
        // → 同样 302 /login,不放行产品壳;产品登录后再经官方 launch-token 桥接换新 cookie。
        if (typeof host.hasProductSession === 'function') {
          let productValid = false
          try {
            productValid = host.hasProductSession(request)
          } catch {
            productValid = false
          }
          if (!productValid) {
            response.writeHead(302, { location: LOGIN_GATE_LOCATION, 'cache-control': 'no-store' })
            response.end()
            return
          }
        }
        await next()
        return
      }
      if ('rejection' in admission && admission.rejection === 401) {
        response.writeHead(302, { location: LOGIN_GATE_LOCATION, 'cache-control': 'no-store' })
        response.end()
        return
      }
    }
    // 403(来源拒绝)/503(认证服务不可用)/未知形态:保留上游语义。
    await next()
  }
  let dispose: (() => void) | undefined
  try {
    dispose = host.onRequest(listener)
  } catch {
    return undefined
  }
  if (typeof dispose !== 'function') return undefined
  const stop = dispose
  let active = true
  return () => {
    if (!active) return
    active = false
    stop()
  }
}
