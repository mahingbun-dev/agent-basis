/**
 * WP3.2/D13 会话检索租户隔离(2026-12-17):把上游 `sessionQuery` 的搜索/读面
 * 绑定到 EternaAccess 账号归属账本。
 *
 * ## 背景(实测事实,见 docs/design/66 §4.2)
 *
 * `@deepseek-ai/dsh-session-query-sqlite` 的 FTS 表(`persisted_docs` 等)没有
 * 账号/owner 列,`searchSessions` 不带任何身份参数;`@deepseek-ai/dsh-tool-session-query`
 * 的跨会话授权只有 cwd 相等——不是多租户边界。D13 因此要求产品默认
 * `openAt: never`;若开启 FTS,必须在**查询入口**按归属账本强制过滤。
 *
 * ## 修法
 *
 * 本模块在宿主 `ctx.sessionQuery` 服务实例上做入口级包装(沿 history-window.ts /
 * terminal.ts 的运行时包装先例,不碰上游源码):
 *
 * - 身份来源两条:
 *   1. AsyncLocalStorage 账号作用域——`/api/session/search` 守卫路由与
 *      `tools/execute` 监听在调用期间注入(UI 搜索、`session_search` 五工具,
 *      含参谋预设与子代理会话,归属经 `store.sessionOwner` 沿父链解析);
 *   2. 服务调用点 `this.ctx.invocation.peer.principal`(rc.2 形态;兼容旧
 *      `invocation.principal`)的 `eterna-user` 身份。
 * - `searchSessions`:作用域缺席=**fail-closed 返回空页**(不触达 provider);
 *   存在时把 `{kind:'id', values: store.sessionIdsAccessibleBy(userId)}` 追加进
 *   `sessionFilters`(AND 语义,SQLite WHERE 先过滤再做 FTS 排名,游标指纹含
 *   注入后的过滤集故分页一致),返回后再次按归属集合裁剪(defense in depth)。
 * - `searchEvents` / `traceSession` / `traceEvent` / `readEvent` / 精确读 /
 *   `filterSessions` / `listSessions` / `readTitle*` / `observeSession`:
 *   在作用域内一律先校验目标会话在归属集合内;`listSessions`/`filterSessions`
 *   且带 `{kind:'id'}` 约束并按集合裁剪。
 * - 作用域缺席时,精确读/列表原样透传(panel/usage-stats/prompt-studio/memory/
 *   compaction 等受信服务端消费者的既有口径不变);但搜索类入口 fail-closed,
 *   避免任何未带账号约束的 FTS 查询漏出跨账号片段。
 *
 * 注意:上游 `WorkspaceAccess` 仍会叠加 cwd 过滤;本层是它的租户前置约束(AND),
 * 只收窄不放宽。账号作用域覆盖的 id 集合包含子代理后代(`sessionIdsAccessibleBy`),
 * 与 mux 会话绑定同源。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** 包装所需的最小归属账本面(UserStore 满足)。 */
export interface SessionSearchScopeStore {
  sessionIdsAccessibleBy(ownerId: number): readonly string[]
}

/** 一次账号作用域。 */
interface AccountScope {
  readonly userId: number
}

const accountScopes = new AsyncLocalStorage<AccountScope>()

/**
 * 在账号作用域内执行;作用域随异步链传播(覆盖守卫路由直调与工具执行体)。
 * @param userId - EternaAccess 用户 id。
 * @param run - 要执行的回调。
 * @returns 回调结果。
 */
export function runWithSessionSearchUser<T>(userId: number, run: () => T): T {
  return accountScopes.run({ userId }, run)
}

/** 当前异步链上的账号作用域(无作用域返回 undefined)。 */
export function activeSessionSearchUser(): number | undefined {
  return accountScopes.getStore()?.userId
}

/** 作用域校验失败错误(结构化 code 便于日志/测试;上游 service-boundary 会归一为通用错误)。 */
export class SessionSearchScopeError extends Error {
  readonly code = 'SESSION_QUERY_SCOPE_DENIED'

  constructor(message = '会话不存在或不属于你') {
    super(message)
    this.name = 'SessionSearchScopeError'
  }
}

/** 可被包装的会话查询服务结构子集(方法按名动态取/写,避免引入上游类型面)。 */
export interface ScopedSessionQueryService {
  readonly ctx?: { readonly invocation?: InvocationLike }
  [method: string]: unknown
}

interface InvocationLike {
  readonly principal?: PrincipalLike
  readonly peer?: { readonly principal?: PrincipalLike }
}

interface PrincipalLike {
  readonly kind?: unknown
  readonly userId?: unknown
}

interface WrapResult {
  readonly dispose: () => void
  /** 实际完成包装的方法名(供审计/防漂移观测)。 */
  readonly wrapped: readonly string[]
}

type MethodFn = (this: unknown, ...args: unknown[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function principalOf(invocation: InvocationLike | undefined): PrincipalLike | undefined {
  if (invocation === undefined) return undefined
  return invocation.peer?.principal ?? invocation.principal
}

function invocationOf(holder: unknown, service: unknown): InvocationLike | undefined {
  const holderInvocation = (holder as { ctx?: { invocation?: InvocationLike } } | undefined)?.ctx?.invocation
  if (holderInvocation !== undefined) return holderInvocation
  return (service as { ctx?: { invocation?: InvocationLike } } | undefined)?.ctx?.invocation
}

/**
 * 解析本次调用生效的账号 id:ALS 作用域优先,其次调用点 invocation 的
 * `eterna-user` principal。owner/无身份调用返回 undefined。
 */
function resolveUserId(holder: unknown, service: unknown): number | undefined {
  const scoped = activeSessionSearchUser()
  if (scoped !== undefined) return scoped
  const principal = principalOf(invocationOf(holder, service))
  if (principal?.kind === 'eterna-user' && typeof principal.userId === 'number') return principal.userId
  return undefined
}

function allowedSetOf(store: SessionSearchScopeStore, userId: number): Set<string> {
  return new Set(store.sessionIdsAccessibleBy(userId))
}

function headerIdOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id === 'string') return value.id
  const header = value.header
  if (isRecord(header) && typeof header.id === 'string') return header.id
  const session = value.session
  if (isRecord(session) && typeof session.id === 'string') return session.id
  if (typeof value.sessionId === 'string') return value.sessionId
  return undefined
}

/** 一次读取的目标 id 校验(作用域外原样放行,作用域内必须命中归属集合)。 */
function deniedWhenForeign(holder: unknown, service: unknown, store: SessionSearchScopeStore, sessionId: unknown): Set<string> | undefined {
  const userId = resolveUserId(holder, service)
  if (userId === undefined) return undefined
  const allowed = allowedSetOf(store, userId)
  if (typeof sessionId !== 'string' || !allowed.has(sessionId)) throw new SessionSearchScopeError()
  return allowed
}

/** 包装目标会话的单 id 读取方法(读前校验入参,读后校验返回头 id)。 */
function wrapSingleSessionRead(
  method: string,
  slots: Record<string, MethodFn | undefined>,
  service: unknown,
  store: SessionSearchScopeStore,
  restores: Array<() => void>,
  wrapped: string[],
): void {
  const original = slots[method]
  if (typeof original !== 'function') return
  const guarded = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const allowed = deniedWhenForeign(this, service, store, args[0])
    const result = await original.call(this ?? service, ...args)
    if (allowed !== undefined && result !== null && typeof result === 'object') {
      const resultId = headerIdOf(result)
      if (resultId !== undefined && !allowed.has(resultId)) throw new SessionSearchScopeError()
    }
    return result
  }
  slots[method] = guarded
  wrapped.push(method)
  restores.push(() => { slots[method] = original })
}

/**
 * 在会话查询服务实例上安装账号作用域包装;返回还原闭包。
 * 服务缺席/形态不匹配返回 undefined。
 */
export function installSessionQueryScope(
  service: ScopedSessionQueryService | null | undefined,
  store: SessionSearchScopeStore,
): WrapResult | undefined {
  if (service === undefined || service === null) return undefined
  const slots = service as Record<string, MethodFn | undefined>
  const restores: Array<() => void> = []
  const wrapped: string[] = []
  const restoreSlot = (method: string, original: MethodFn, replacement: MethodFn): void => {
    slots[method] = replacement
    wrapped.push(method)
    restores.push(() => {
      if (slots[method] === replacement) slots[method] = original
    })
  }

  // 1. 跨会话 FTS 搜索:强制注入归属 id 过滤;无作用域 fail-closed 空页。
  {
    const original = slots.searchSessions
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, request: unknown, exec: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined) return { items: [] }
        const allowed = allowedSetOf(store, userId)
        if (allowed.size === 0) return { items: [] }
        const base = isRecord(request) ? request : {}
        const sessionFilters: unknown[] = []
        if (Array.isArray(base.sessionFilters)) {
          for (const filter of base.sessionFilters as readonly unknown[]) sessionFilters.push(filter)
        }
        sessionFilters.push({ kind: 'id', values: [...allowed] })
        const scopedRequest = { ...base, sessionFilters }
        const page = await original.call(this ?? service, scopedRequest, exec)
        if (!isRecord(page)) return page
        const items = Array.isArray(page.items)
          ? page.items.filter((hit) => {
            const id = headerIdOf(hit)
            return id !== undefined && allowed.has(id)
          })
          : []
        return { ...page, items }
      }
      restoreSlot('searchSessions', original, guarded)
    }
  }

  // 2. 会话内事件搜索:目标必须在归属集合内;无作用域拒绝。
  {
    const original = slots.searchEvents
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, request: unknown, exec: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined) throw new SessionSearchScopeError()
        const allowed = allowedSetOf(store, userId)
        const sessionId = isRecord(request) ? request.sessionId : undefined
        if (typeof sessionId !== 'string' || !allowed.has(sessionId)) throw new SessionSearchScopeError()
        const page = await original.call(this ?? service, request, exec)
        if (isRecord(page)) {
          const returnedId = headerIdOf(page.session)
          if (returnedId !== undefined && !allowed.has(returnedId)) throw new SessionSearchScopeError()
        }
        return page
      }
      restoreSlot('searchEvents', original, guarded)
    }
  }

  // 3. filterSessions:作用域内追加 id 过滤并按结果裁剪。
  {
    const original = slots.filterSessions
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, filters: unknown, signal: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined || !Array.isArray(filters)) return original.call(this ?? service, filters, signal)
        const allowed = allowedSetOf(store, userId)
        if (allowed.size === 0) return []
        const scopedFilters: unknown[] = []
        for (const filter of filters as readonly unknown[]) scopedFilters.push(filter)
        scopedFilters.push({ kind: 'id', values: [...allowed] })
        const records = await original.call(this ?? service, scopedFilters, signal)
        return Array.isArray(records)
          ? records.filter((record) => {
            const id = headerIdOf(record)
            return id !== undefined && allowed.has(id)
          })
          : records
      }
      restoreSlot('filterSessions', original, guarded)
    }
  }

  // 4. listSessions:作用域内按归属集合裁剪(UI search 的 visibleIds 因此也受约束)。
  {
    const original = slots.listSessions
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, signal: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined) return original.call(this ?? service, signal)
        const allowed = allowedSetOf(store, userId)
        if (allowed.size === 0) return []
        const records = await original.call(this ?? service, signal)
        return Array.isArray(records)
          ? records.filter((record) => {
            const id = headerIdOf(record)
            return id !== undefined && allowed.has(id)
          })
          : records
      }
      restoreSlot('listSessions', original, guarded)
    }
  }

  // 5. readTitleSnapshots:按归属集合裁剪请求 ids;越权请求逐项返回 rejected(保持形状)。
  {
    const original = slots.readTitleSnapshots
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, sessionIds: unknown, signal: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined || !Array.isArray(sessionIds)) return original.call(this ?? service, sessionIds, signal)
        const allowed = allowedSetOf(store, userId)
        const uniqueRequested: string[] = []
        const seen = new Set<string>()
        for (const id of sessionIds) {
          if (typeof id !== 'string' || seen.has(id)) continue
          seen.add(id)
          uniqueRequested.push(id)
        }
        const permitted = uniqueRequested.filter(id => allowed.has(id))
        const results = permitted.length === 0
          ? []
          : await original.call(this ?? service, permitted, signal)
        const byId = new Map<string, Record<string, unknown>>()
        if (Array.isArray(results)) {
          for (const entry of results) {
            if (!isRecord(entry) || typeof entry.sessionId !== 'string') continue
            if (entry.status === 'fulfilled') {
              const value = entry.value
              const headerId = isRecord(value) ? headerIdOf(value.session) : undefined
              if (headerId === undefined || !allowed.has(headerId)) continue
            }
            byId.set(entry.sessionId, entry)
          }
        }
        return uniqueRequested.map((id) => {
          const existing = byId.get(id)
          if (existing !== undefined) return existing
          return { sessionId: id, status: 'rejected', reason: new SessionSearchScopeError() }
        })
      }
      restoreSlot('readTitleSnapshots', original, guarded)
    }
  }

  // 6. traceSession:目标须归属;祖先链遇越权截断为 incomplete,后代树按归属裁剪。
  {
    const original = slots.traceSession
    if (typeof original === 'function') {
      const guarded = async function (this: unknown, sessionId: unknown, signal: unknown): Promise<unknown> {
        const userId = resolveUserId(this, service)
        if (userId === undefined) return original.call(this ?? service, sessionId, signal)
        const allowed = allowedSetOf(store, userId)
        if (typeof sessionId !== 'string' || !allowed.has(sessionId)) throw new SessionSearchScopeError()
        const trace = await original.call(this ?? service, sessionId, signal)
        if (!isRecord(trace)) return trace
        const rawAncestors = Array.isArray(trace.ancestors) ? trace.ancestors : []
        const visibleAncestors: unknown[] = []
        let blockedId: string | undefined
        for (const ancestor of rawAncestors) {
          const id = headerIdOf(ancestor)
          if (id !== undefined && allowed.has(id)) visibleAncestors.push(ancestor)
          else {
            blockedId = id ?? 'unknown'
            break
          }
        }
        const filterNode = (node: unknown): unknown => {
          if (!isRecord(node)) return undefined
          const id = headerIdOf(node.session)
          if (id === undefined || !allowed.has(id)) return undefined
          const children = Array.isArray(node.descendants) ? node.descendants : []
          return {
            ...node,
            descendants: children.map(filterNode).filter(child => child !== undefined),
          }
        }
        const rawDescendants = Array.isArray(trace.descendants) ? trace.descendants : []
        const visibleDescendants = rawDescendants.map(filterNode).filter(node => node !== undefined)
        const next: Record<string, unknown> = {
          ...trace,
          ancestors: visibleAncestors,
          descendants: visibleDescendants,
        }
        if (blockedId !== undefined) {
          delete next.root
          next.complete = false
          next.unresolvedParentId = blockedId
        }
        return next
      }
      restoreSlot('traceSession', original, guarded)
    }
  }

  // 7. 单 id 精确读 / 事件读 / 事件追踪(请求对象带 sessionId)。
  for (const method of ['readSession', 'readTitle', 'readTitleSnapshot', 'observeSession', 'readSurface', 'listEvents', 'filterEvents']) {
    wrapSingleSessionRead(method, slots, service, store, restores, wrapped)
  }

  for (const method of ['traceEvent', 'readEvent']) {
    const original = slots[method]
    if (typeof original !== 'function') continue
    const guarded = async function (this: unknown, request: unknown, signal: unknown): Promise<unknown> {
      const userId = resolveUserId(this, service)
      if (userId === undefined) return original.call(this ?? service, request, signal)
      const allowed = allowedSetOf(store, userId)
      const sessionId = isRecord(request) ? request.sessionId : undefined
      if (typeof sessionId !== 'string' || !allowed.has(sessionId)) throw new SessionSearchScopeError()
      const result = await original.call(this ?? service, request, signal)
      if (isRecord(result)) {
        const returnedId = headerIdOf(result.session)
        if (returnedId !== undefined && !allowed.has(returnedId)) throw new SessionSearchScopeError()
      }
      return result
    }
    restoreSlot(method, original, guarded)
  }

  if (wrapped.length === 0) return undefined
  return {
    wrapped,
    dispose: () => {
      for (const restore of restores) restore()
    },
  }
}
