/**
 * 同源 RPC 客户端(tenant 守卫路由专用)。
 *
 * 服务端 `registerTenantGuards` 的每条路由都先 `unpack()`:必须收到上游 typert
 * 同构信封 `{type:'client-request', rpcId, method, payload:{args}}`,裸 body 一律
 * 400。信封只此处构造——2026-11-18 事故:发裸 body 时浏览器里永远 400,而 E2E
 * 手写信封直打 HTTP 掩盖了缺陷。
 *
 * 与 @eterna/access 的 client/rpc.ts 同构但各自持有副本:两个包的客户端半边
 * 各自 bundle,共享模块会把 bundler 变成跨包 import(违反零外部依赖纪律)。
 */

export interface RpcResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { readonly message?: string }
}

/** rpcId 只需同连接内可关联;非安全源下 crypto.randomUUID 不可用,故留退路。 */
function newRpcId(): string {
  const c: { randomUUID?: () => string } | undefined = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * POST 一条 client-request 到 tenant 守卫路由。
 * @param path - 路由路径(如 `/api/eterna/attachmentPath`)。
 * @param args - 业务参数。
 * @returns 解析后的结果;网络/解析失败按失败返回,不抛。
 */
export async function postRpc<T = unknown>(path: string, args: Record<string, unknown> = {}): Promise<RpcResult<T>> {
  const body = JSON.stringify({ type: 'client-request', rpcId: newRpcId(), method: path.replace(/^\/api\//u, ''), payload: { args } })
  const r = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body,
  }).catch(() => null)
  if (r === null) return { ok: false }
  const payload = await r.json().catch(() => null) as { result?: { ok?: boolean; value?: T; error?: { message?: string } } } | null
  if (payload?.result?.ok === true) {
    return payload.result.value === undefined ? { ok: true } : { ok: true, value: payload.result.value }
  }
  const err = payload?.result?.error
  return err === undefined ? { ok: false } : { ok: false, error: err }
}
