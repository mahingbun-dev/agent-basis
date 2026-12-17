/**
 * WP3.2/D13 会话检索租户隔离:sessionQuery 包装层 + `/api/session/search` 守卫路由。
 *
 * 覆盖口径(与 session-search-scope.ts 头注一一对应):
 * - 无账号作用域:跨会话搜索 fail-closed 空页且不触达 provider;
 * - 有作用域:注入 `{kind:'id', values: 归属集合}`(含子代理后代)并保留既有过滤,
 *   返回后二次按归属裁剪;
 * - invocation etherna-user principal 可独立提供身份,ALS 优先;
 * - 事件搜索/精确读/标题快照/追踪/列表按归属校验或裁剪,越权抛
 *   `SessionSearchScopeError` 或逐项 rejected;
 * - 还原闭环,服务缺席/形态不符返回 undefined;
 * - `/api/session/search` 路由在 ALS 内调用 controller(经包装过滤),即使包装缺席
 *   响应仍按归属账本裁剪。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import {
  SessionSearchScopeError,
  activeSessionSearchUser,
  installSessionQueryScope,
  runWithSessionSearchUser,
  type ScopedSessionQueryService,
} from '../src/session-search-scope.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

const ALICE_ID = 11
const BOB_ID = 22
const ALLOWED = new Map<number, string[]>([
  [ALICE_ID, ['a-root', 'a1', 'a-child', 'a-grandchild']],
  [BOB_ID, ['b1', 'b-child']],
])
const store = { sessionIdsAccessibleBy: (ownerId: number) => ALLOWED.get(ownerId) ?? [] }

interface FakeCalls {
  searchSessions: unknown[]
  searchEvents: unknown[]
  filterSessions: unknown[]
  listSessions: number
  readTitleSnapshots: unknown[]
  traceSession: unknown[]
  readSession: unknown[]
  traceEvent: unknown[]
}

interface FakeQuery {
  ctx?: unknown
  calls: FakeCalls
  searchSessions: (request: unknown, signal?: unknown) => Promise<unknown>
  searchEvents: (request: unknown, signal?: unknown) => Promise<unknown>
  filterSessions: (filters: unknown, signal?: unknown) => Promise<unknown>
  listSessions: (signal?: unknown) => Promise<unknown>
  readTitleSnapshots: (ids: unknown, signal?: unknown) => Promise<unknown>
  traceSession: (sessionId: unknown, signal?: unknown) => Promise<unknown>
  readSession: (sessionId: unknown, signal?: unknown) => Promise<unknown>
  traceEvent: (request: unknown, signal?: unknown) => Promise<unknown>
  readEvent: (request: unknown, signal?: unknown) => Promise<unknown>
}

function installOn(service: FakeQuery, scopedStore = store) {
  return installSessionQueryScope(service as unknown as ScopedSessionQueryService, scopedStore)
}

function fakeSessionQuery(): FakeQuery {
  const calls: FakeCalls = {
    searchSessions: [],
    searchEvents: [],
    filterSessions: [],
    listSessions: 0,
    readTitleSnapshots: [],
    traceSession: [],
    readSession: [],
    traceEvent: [],
  }
  const service: FakeQuery = {
    calls,
    searchSessions: async (request: unknown) => {
      calls.searchSessions.push(request)
      // 模拟 provider 无视 id 过滤,把 A/B 命中都返回,验证包装层二次裁剪。
      return {
        items: [
          { header: { id: 'a1' }, bestMatch: { snippet: 'alice' } },
          { header: { id: 'b1' }, bestMatch: { snippet: 'bob' } },
        ],
        hasMore: false,
      }
    },
    searchEvents: async (request: unknown) => {
      calls.searchEvents.push(request)
      return { session: { id: (request as { sessionId?: string }).sessionId }, items: [] }
    },
    filterSessions: async (filters: unknown) => {
      calls.filterSessions.push(filters)
      return [{ header: { id: 'a1' } }, { header: { id: 'b1' } }, { header: { id: 'a-child' } }]
    },
    listSessions: async () => {
      calls.listSessions += 1
      return [{ header: { id: 'a1' } }, { header: { id: 'b1' } }]
    },
    readTitleSnapshots: async (ids: unknown) => {
      calls.readTitleSnapshots.push(ids)
      return (ids as string[]).map(id => ({
        sessionId: id,
        status: 'fulfilled',
        value: { session: { id } },
      }))
    },
    traceSession: async (sessionId: unknown) => {
      calls.traceSession.push(sessionId)
      return {
        root: { header: { id: 'a-root' } },
        ancestors: [
          { header: { id: 'a-root' } },
          { header: { id: 'secret-parent' } },
          { header: { id: 'a1' } },
        ],
        descendants: [
          {
            session: { id: 'a-child' },
            descendants: [
              { session: { id: 'b1' }, descendants: [] },
              { session: { id: 'a-grandchild' }, descendants: [] },
            ],
          },
          { session: { id: 'b1' }, descendants: [] },
        ],
        complete: true,
      }
    },
    readSession: async (sessionId: unknown) => {
      calls.readSession.push(sessionId)
      return { header: { id: sessionId } }
    },
    traceEvent: async (request: unknown) => {
      calls.traceEvent.push(request)
      return { session: { id: (request as { sessionId?: string }).sessionId }, events: [] }
    },
    readEvent: async (request: unknown) => {
      calls.traceEvent.push(request)
      return { session: { id: (request as { sessionId?: string }).sessionId }, event: {} }
    },
  }
  return service
}

describe('installSessionQueryScope', () => {
  it('服务缺席/非对象/无已知方法返回 undefined', () => {
    expect(installSessionQueryScope(undefined, store)).toBeUndefined()
    expect(installSessionQueryScope(null, store)).toBeUndefined()
    expect(installSessionQueryScope({}, store)).toBeUndefined()
  })

  it('无账号作用域:searchSessions fail-closed 空页且不触达 provider', async () => {
    const service = fakeSessionQuery()
    const install = installOn(service)
    expect(install?.wrapped).toContain('searchSessions')
    await expect(service.searchSessions({ query: 'secret' })).resolves.toEqual({ items: [] })
    expect(service.calls.searchSessions).toHaveLength(0)
  })

  it('有作用域:追加 id 过滤(保留既有过滤)、二次裁剪、不改动入参', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    const request = { query: 'x', sessionFilters: [{ kind: 'cwd', values: ['/work'] }] }
    const page = await runWithSessionSearchUser(BOB_ID, () => service.searchSessions(request, { signal: 's' }))
    expect(service.calls.searchSessions).toHaveLength(1)
    expect(service.calls.searchSessions[0]).toEqual({
      query: 'x',
      sessionFilters: [
        { kind: 'cwd', values: ['/work'] },
        { kind: 'id', values: ['b1', 'b-child'] },
      ],
    })
    expect(page).toEqual({
      items: [{ header: { id: 'b1' }, bestMatch: { snippet: 'bob' } }],
      hasMore: false,
    })
    expect(request.sessionFilters).toEqual([{ kind: 'cwd', values: ['/work'] }])
  })

  it('作用域内归属集合为空:搜索返回空页且不触达 provider', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    const page = await runWithSessionSearchUser(999, () => service.searchSessions({ query: 'x' }))
    expect(page).toEqual({ items: [] })
    expect(service.calls.searchSessions).toHaveLength(0)
  })

  it('invocation principal 可提供身份;ALS 作用域优先于 invocation', async () => {
    const service = fakeSessionQuery()
    service.ctx = {
      invocation: { peer: { principal: { kind: 'eterna-user', userId: ALICE_ID } } },
    }
    installOn(service)
    const page = await service.searchSessions({ query: 'x' })
    expect(service.calls.searchSessions[0]).toMatchObject({
      sessionFilters: [{ kind: 'id', values: ['a-root', 'a1', 'a-child', 'a-grandchild'] }],
    })
    expect((page as { items: unknown[] }).items).toHaveLength(1)

    await runWithSessionSearchUser(BOB_ID, () => service.searchSessions({ query: 'x' }))
    expect(service.calls.searchSessions[1]).toMatchObject({
      sessionFilters: [{ kind: 'id', values: ['b1', 'b-child'] }],
    })
  })

  it('owner/非 eterna-user principal 不给身份:搜索仍 fail-closed', async () => {
    const service = fakeSessionQuery()
    service.ctx = { invocation: { principal: { kind: 'owner' } } }
    installOn(service)
    await expect(service.searchSessions({ query: 'x' })).resolves.toEqual({ items: [] })
    expect(service.calls.searchSessions).toHaveLength(0)
  })

  it('searchEvents:无作用域、缺 sessionId、越权均拒绝;本人放行并校验返回头', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    await expect(service.searchEvents({ sessionId: 'a1', query: 'x' })).rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.searchEvents({ query: 'x' })))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.searchEvents({ sessionId: 'a1', query: 'x' })))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    expect(service.calls.searchEvents).toHaveLength(0)

    await expect(runWithSessionSearchUser(BOB_ID, () => service.searchEvents({ sessionId: 'b1', query: 'x' })))
      .resolves.toMatchObject({ session: { id: 'b1' } })
    expect(service.calls.searchEvents).toHaveLength(1)
  })

  it('filterSessions:作用域内追加 id 过滤并裁剪;空集合直接 []', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    expect(await runWithSessionSearchUser(BOB_ID, () => service.filterSessions([{ kind: 'cwd', values: ['/w'] }])))
      .toEqual([{ header: { id: 'b1' } }])
    expect(service.calls.filterSessions[0]).toEqual([
      { kind: 'cwd', values: ['/w'] },
      { kind: 'id', values: ['b1', 'b-child'] },
    ])
    expect(await runWithSessionSearchUser(999, () => service.filterSessions([]))).toEqual([])
    expect(service.calls.filterSessions).toHaveLength(1)
  })

  it('listSessions:作用域内裁剪;无作用域原样透传', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    expect(await service.listSessions()).toEqual([{ header: { id: 'a1' } }, { header: { id: 'b1' } }])
    expect(await runWithSessionSearchUser(BOB_ID, () => service.listSessions())).toEqual([{ header: { id: 'b1' } }])
    expect(await runWithSessionSearchUser(999, () => service.listSessions())).toEqual([])
  })

  it('readTitleSnapshots:只把归属内 id 交给 provider,越权/缺失逐项 rejected 且顺序对齐', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    const result = await runWithSessionSearchUser(BOB_ID, () =>
      service.readTitleSnapshots(['b1', 'a1', 'b1', 'unknown', 7])) as Array<Record<string, unknown>>
    expect(service.calls.readTitleSnapshots).toEqual([['b1']])
    expect(result.map(entry => entry.sessionId)).toEqual(['b1', 'a1', 'unknown'])
    expect(result[0]).toMatchObject({ sessionId: 'b1', status: 'fulfilled' })
    expect(result[1]).toMatchObject({ sessionId: 'a1', status: 'rejected' })
    expect(result[1]?.reason).toBeInstanceOf(SessionSearchScopeError)
    expect(result[2]).toMatchObject({ sessionId: 'unknown', status: 'rejected' })
  })

  it('traceSession:祖先链越权即截断并标 incomplete/unresolvedParentId,后代树递归裁剪', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    const trace = await runWithSessionSearchUser(ALICE_ID, () => service.traceSession('a1')) as Record<string, unknown>
    expect(trace.ancestors).toEqual([{ header: { id: 'a-root' } }])
    expect(trace.complete).toBe(false)
    expect(trace.unresolvedParentId).toBe('secret-parent')
    expect(trace.root).toBeUndefined()
    expect(trace.descendants).toEqual([
      {
        session: { id: 'a-child' },
        descendants: [{ session: { id: 'a-grandchild' }, descendants: [] }],
      },
    ])
    await expect(runWithSessionSearchUser(BOB_ID, () => service.traceSession('a1')))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(service.traceSession('a1')).resolves.toMatchObject({ complete: true })
  })

  it('单 id 精确读与事件读:越权拒绝,返回头 id 越权也拒绝', async () => {
    const service = fakeSessionQuery()
    installOn(service)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.readSession('a1')))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.readSession('b1')))
      .resolves.toMatchObject({ header: { id: 'b1' } })
    expect(await service.readSession('a1')).toMatchObject({ header: { id: 'a1' } })

    await expect(runWithSessionSearchUser(BOB_ID, () => service.traceEvent({ sessionId: 'a1' })))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.readEvent({ sessionId: 'a1' })))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
    await expect(runWithSessionSearchUser(BOB_ID, () => service.traceEvent({ sessionId: 'b1' })))
      .resolves.toMatchObject({ session: { id: 'b1' } })

    // 返回头 id 与请求不一致且越权 → 拒绝
    const spoofed = fakeSessionQuery()
    spoofed.readSession = async () => ({ header: { id: 'a1' } })
    installOn(spoofed)
    await expect(runWithSessionSearchUser(BOB_ID, () => spoofed.readSession('b1')))
      .rejects.toBeInstanceOf(SessionSearchScopeError)
  })

  it('dispose 还原全部包装且幂等;部分方法缺席只包装存在的', async () => {
    const service = fakeSessionQuery()
    const originalSearch = service.searchSessions
    const originalRead = service.readSession
    const install = installOn(service)
    expect(install?.wrapped).toEqual(expect.arrayContaining([
      'searchSessions', 'searchEvents', 'filterSessions', 'listSessions',
      'readTitleSnapshots', 'traceSession', 'readSession', 'traceEvent', 'readEvent',
    ]))
    install?.dispose()
    install?.dispose()
    expect(service.searchSessions).toBe(originalSearch)
    expect(service.readSession).toBe(originalRead)
    const restored = await service.searchSessions({ query: 'x' })
    expect(Array.isArray((restored as { items?: unknown }).items)).toBe(true)
    expect(service.calls.searchSessions).toHaveLength(1)

    const partial = { searchSessions: async () => ({ items: [] }) }
    expect(installSessionQueryScope(partial as never, store)?.wrapped).toEqual(['searchSessions'])
  })

  it('activeSessionSearchUser 反映当前异步作用域', async () => {
    expect(activeSessionSearchUser()).toBeUndefined()
    const seen = await runWithSessionSearchUser(ALICE_ID, async () => {
      await Promise.resolve()
      return activeSessionSearchUser()
    })
    expect(seen).toBe(ALICE_ID)
    expect(activeSessionSearchUser()).toBeUndefined()
  })
})

describe('/api/session/search 守卫路由双账号隔离', () => {
  let dir: string
  let storeDb: UserStore
  let session: SessionService
  let aliceId: number
  let bobId: number
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let audits: AccessAuditEvent[]
  let captured: Array<{ filters: unknown[] | undefined; activeUser: number | undefined }>
  let leakDirectly: boolean

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: storeDb.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-search-route-'))
    storeDb = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('search-route-secret-search-route-00'))
    aliceId = storeDb.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = storeDb.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    storeDb.recordSession('a1', aliceId, null)
    storeDb.recordSession('b1', bobId, null)
    storeDb.recordChildSession('a-child', 'a1')
    captured = []
    audits = []
    leakDirectly = false

    interface QueryRequest {
      query?: string
      sessionFilters?: unknown[]
    }
    interface QueryLike {
      searchSessions(request: QueryRequest, signal?: unknown): Promise<{
        items: Array<{ header: { id: string }; snippet: string }>
        hasMore: boolean
      }>
    }
    const query: QueryLike = {
      searchSessions: async (request) => {
        captured.push({
          filters: request.sessionFilters,
          activeUser: activeSessionSearchUser(),
        })
        // 模拟 FTS 无视 id 过滤:总是返回 A/B 双方命中。
        return {
          items: [{ header: { id: 'a1' }, snippet: 'alice secret' }, { header: { id: 'b1' }, snippet: 'bob secret' }],
          hasMore: false,
        }
      },
    }
    // 控制器在调用 provider 时保留 ALS 异步链(真实上游即如此)。
    const sessionController = {
      async search(request: { query: string }, signal: unknown) {
        if (leakDirectly) {
          return { items: [{ sessionId: 'a1', snippet: 'leak' }, { sessionId: 'b1', snippet: 'mock' }], hasMore: false }
        }
        const page = await query.searchSessions(
          {
            query: request.query,
            sessionFilters: [{ kind: 'cwd', values: ['/work'] }],
          },
          signal,
        )
        return {
          items: page.items.map(hit => ({ sessionId: hit.header.id, snippet: 'hit' })),
          hasMore: false,
        }
      },
    }
    const installScoped = installSessionQueryScope(
      query as unknown as ScopedSessionQueryService,
      { sessionIdsAccessibleBy: (ownerId: number) => storeDb.sessionIdsAccessibleBy(ownerId) },
    )!
    expect(installScoped).toBeDefined()

    routes = new Map()
    const registry: TenantFetchRegistry = {
      register: (route) => {
        routes.set(route.path, route)
        return () => Promise.resolve()
      },
    }
    const services = { sessionController }
    const reflect = {
      get: (key: string): unknown => services[key as keyof typeof services],
      ctx: {
        extend: () => ({ get: (key: string): unknown => services[key as keyof typeof services] }),
      },
    }
    registerTenantGuards({
      store: storeDb,
      session,
      reflect,
      tenantRoot: join(dir, 'workspaces'),
      audit: event => audits.push(event),
    }, { fetch: registry })
  })

  afterEach(() => {
    storeDb.close()
    rmSync(dir, { recursive: true, force: true })
  })

  interface SearchOut {
    result?: {
      ok?: boolean
      value?: { items?: Array<{ sessionId?: string; snippet?: string }> }
      error?: unknown
    }
  }

  async function search(cookie: string, query: string): Promise<SearchOut> {
    const route = routes.get('/api/session/search')
    expect(route).toBeDefined()
    const response = await route!.fetch(new Request('http://app.local/api/session/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 's1',
        method: 'session/search',
        payload: { args: { request: { query } } },
      }),
    }))
    expect(response.status).toBe(200)
    return await response.json() as SearchOut
  }

  it('A/B 各自只拿到本人(含子会话)命中;provider 收到追加 id 过滤且处于账号 ALS 内', async () => {
    const alice = await search(cookieOf(aliceId), 'secret')
    expect(alice.result?.ok).toBe(true)
    expect(alice.result?.value?.items?.map(i => i.sessionId)).toEqual(['a1'])
    expect(JSON.stringify(alice)).not.toContain('bob secret')

    const bob = await search(cookieOf(bobId), 'secret')
    expect(bob.result?.ok).toBe(true)
    expect(bob.result?.value?.items?.map(i => i.sessionId)).toEqual(['b1'])
    expect(JSON.stringify(bob)).not.toContain('alice secret')

    expect(captured).toHaveLength(2)
    expect(captured[0]?.activeUser).toBe(aliceId)
    expect(captured[0]?.filters).toEqual([
      { kind: 'cwd', values: ['/work'] },
      { kind: 'id', values: ['a1', 'a-child'] },
    ])
    expect(captured[1]?.activeUser).toBe(bobId)
    expect(captured[1]?.filters).toEqual([
      { kind: 'cwd', values: ['/work'] },
      { kind: 'id', values: ['b1'] },
    ])
  })

  it('包装缺席/上游漂移时响应仍按归属账本裁剪兜底', async () => {
    leakDirectly = true
    const bob = await search(cookieOf(bobId), 'whatever')
    expect(bob.result?.ok).toBe(true)
    expect(bob.result?.value?.items?.map(i => i.sessionId)).toEqual(['b1'])
    expect(JSON.stringify(bob)).not.toContain('leak')
  })
})
