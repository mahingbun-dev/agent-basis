/**
 * WP3.5 上游 owner-trust 精确 fetch 路由归属守卫回归 + 防漂移。
 *
 * 背景(rc.2 `connection.fetch.register`):精确路由命中时上游 `createSharedFetchHandler`
 * 只检查 `peer.principal.kind === 'owner'` 并绕过网关 decide(rpc-host.ts:143-158);
 * 产品登录桥让真实浏览器正常持有 eterna_session + dsh-auth 双 cookie。若只在
 * admit/authorize 做产品会话门后返回官方 owner Peer,普通登录用户 A 凭 B 的
 * sessionId 即可读取 B 的 session.markdown / session.export、向 B 的
 * session.uploadFileBinary 写入暂存附件、读取 B 的 changes/present 数据。
 *
 * 修复:mux.ts 双入口(admit 包装 wrapped + webserver/authorize)对全部上游精确
 * fetch 路由统一按会话账本归属判定——本人(含子代理后代)放行,他人/不存在 404,
 * 缺 sessionId 400;`/api/present.host` 仅 admin;未挂载上游路由(liveshare/
 * experimental-inspector)显式拒绝;market detail-file 与 chat-import 由各自
 * 产品门承接并纳入防漂移白名单。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import {
  ADMIN_ONLY_FETCH_ROUTES,
  DELEGATED_FETCH_ROUTES,
  DISABLED_UPSTREAM_FETCH_ROUTES,
  FILE_ROUTE_PATH,
  KNOWN_UPSTREAM_FETCH_ROUTES,
  REJECTED_FETCH_ROUTES,
  SESSION_OWNED_FETCH_ROUTES,
  installMuxIsolation,
  sessionIdOf,
  sessionRouteRejection,
} from '../src/mux.ts'

type Admission = { peer?: unknown; rejection?: number }

describe('WP3.5 上游精确 fetch 路由归属守卫', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let bobId: number
  let adminId: number
  let aliceCookie: string
  let bobCookie: string
  let adminCookie: string
  const aliceSession = 'sess-alice-1'
  const bobSession = 'sess-bob-1'
  const aliceChild = 'sess-alice-child'

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-exact-route-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('exact-route-secret-exact-route-00'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    const root = store.createUserWithSuffix({ account: 'root', password: 'password8' })
    store.setUserRole(root.user.id, 'admin')
    aliceId = alice.user.id
    bobId = bob.user.id
    adminId = root.user.id
    aliceCookie = cookieOf(aliceId)
    bobCookie = cookieOf(bobId)
    adminCookie = cookieOf(adminId)
    store.recordSession(aliceSession, aliceId, null)
    store.recordSession(bobSession, bobId, null)
    store.recordChildSession(aliceChild, aliceSession)
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeConnection() {
    const original = vi.fn((_request: unknown): Admission => ({ peer: 'owner-peer' }))
    const connection = {
      original,
      admit: original as (request: unknown) => unknown,
      createPeer: vi.fn((options: { principal: unknown }) => ({
        id: 'peer', principal: options.principal, dispose: vi.fn(),
      })),
    }
    return connection
  }

  const admitOf = (connection: ReturnType<typeof fakeConnection>) =>
    connection.admit as unknown as (request: unknown) => Admission

  const admitReq = (path: string, cookie?: string) => ({
    url: `http://app.local${path}`,
    headers: typeof cookie === 'string' ? { cookie } : {},
  })

  const authorizeReq = (path: string, cookie?: string, method = 'GET') => ({
    headers: typeof cookie === 'string' ? { cookie } : {},
    method,
    url: new URL(`http://app.local${path}`),
    transport: 'http' as const,
  })

  function install() {
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session, tenantRoot: dir }, connection, { registerPolicy: vi.fn() })
    expect(isolation).toBeDefined()
    return { connection, isolation }
  }

  const ownPath = (route: string, sessionId: string): string => `${route}?sessionId=${encodeURIComponent(sessionId)}`

  it('全部会话归属路由:匿名/仅官方 401;A→B 与不存在 404(原 admit 零触达);本人/子代理后代放行', () => {
    const { connection, isolation } = install()
    const dshOnly = 'dsh-auth-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=opaque'
    for (const route of SESSION_OWNED_FETCH_ROUTES) {
      const method = route === '/api/session/uploadFileBinary' ? 'POST' : 'GET'
      // 匿名 / 仅官方 cookie → 401
      for (const path of [`${route}?sessionId=${bobSession}`, route]) {
        expect(admitOf(connection)(admitReq(path)).rejection, `anon admit ${path}`).toBe(401)
        expect(isolation?.authorize(authorizeReq(path, undefined, method), 'required'), `anon authorize ${path}`)
          .toEqual({ kind: 'deny', status: 401 })
        expect(admitOf(connection)(admitReq(path, dshOnly)).rejection, `dsh-only admit ${path}`).toBe(401)
        expect(isolation?.authorize(authorizeReq(path, dshOnly, method), 'required'), `dsh-only authorize ${path}`)
          .toEqual({ kind: 'deny', status: 401 })
      }
      // 缺 sessionId → 400(与上游参数校验同语义,但在 handler 之前拒)
      expect(admitOf(connection)(admitReq(route, aliceCookie)).rejection, `missing admit ${route}`).toBe(400)
      expect(isolation?.authorize(authorizeReq(route, aliceCookie, method), 'required'), `missing authorize ${route}`)
        .toEqual({ kind: 'deny', status: 400 })
      // A 访问 B / 不存在会话 → 404;admit 侧不得触达 originalAdmit(handler 零读取/零写入)
      for (const target of [bobSession, 'sess-does-not-exist']) {
        const before = connection.original.mock.calls.length
        expect(admitOf(connection)(admitReq(ownPath(route, target), aliceCookie)).rejection, `cross admit ${route}`).toBe(404)
        expect(connection.original.mock.calls.length, `cross admit zero-touch ${route}`).toBe(before)
        expect(isolation?.authorize(authorizeReq(ownPath(route, target), aliceCookie, method), 'required'), `cross authorize ${route}`)
          .toEqual({ kind: 'deny', status: 404 })
      }
      // 本人会话与本人子代理子会话放行(owner Peer 交上游精确路由)
      expect(admitOf(connection)(admitReq(ownPath(route, aliceSession), aliceCookie)).peer, `own admit ${route}`).toBe('owner-peer')
      expect(isolation?.authorize(authorizeReq(ownPath(route, aliceSession), aliceCookie, method), 'required'), `own authorize ${route}`)
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
      expect(admitOf(connection)(admitReq(ownPath(route, aliceChild), aliceCookie)).peer, `child admit ${route}`).toBe('owner-peer')
      expect(isolation?.authorize(authorizeReq(ownPath(route, aliceChild), aliceCookie, method), 'required'), `child authorize ${route}`)
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
      // B 访问 A 的子会话 → 404
      expect(admitOf(connection)(admitReq(ownPath(route, aliceChild), bobCookie)).rejection, `bob->alice child ${route}`).toBe(404)
      // admin 不豁免会话归属(与 mux 绑定零放宽、tenant 守卫同口径)
      expect(admitOf(connection)(admitReq(ownPath(route, aliceSession), adminCookie)).rejection, `admin->alice ${route}`).toBe(404)
    }
    isolation?.dispose()
  })

  it('uploadFileBinary 跨租户写面:POST 在 admit/authorize 均先拒(A→B 404),本人放行', () => {
    const { connection, isolation } = install()
    const route = '/api/session/uploadFileBinary'
    const crossReq = { ...admitReq(ownPath(route, bobSession), aliceCookie), method: 'POST' }
    const before = connection.original.mock.calls.length
    expect(admitOf(connection)(crossReq).rejection).toBe(404)
    expect(connection.original.mock.calls.length).toBe(before)
    expect(isolation?.authorize(authorizeReq(ownPath(route, bobSession), aliceCookie, 'POST'), 'required'))
      .toEqual({ kind: 'deny', status: 404 })
    expect(admitOf(connection)({ ...admitReq(ownPath(route, aliceSession), aliceCookie), method: 'POST' }).peer).toBe('owner-peer')
    expect(isolation?.authorize(authorizeReq(ownPath(route, aliceSession), aliceCookie, 'POST'), 'required'))
      .toEqual({ kind: 'allow', peer: 'owner-peer' })
    isolation?.dispose()
  })

  it('sessionId 必须唯一:缺失/空/重复(任一顺序或同值)均 400 fail-closed,防守卫与上游 parser 口径分裂', () => {
    const { connection, isolation } = install()
    // 上游 session.export 用 Object.fromEntries(searchParams) 取末值,其余用
    // searchParams.get 取首值;对全部会话归属路由统一拒绝重复参数,双入口零触达。
    for (const route of SESSION_OWNED_FETCH_ROUTES) {
      const method = route === '/api/session/uploadFileBinary' ? 'POST' : 'GET'
      const duplicates = [
        `${route}?sessionId=${aliceSession}&sessionId=${bobSession}`,
        `${route}?sessionId=${bobSession}&sessionId=${aliceSession}`,
        `${route}?sessionId=${aliceSession}&sessionId=${aliceSession}`,
      ]
      for (const path of duplicates) {
        const before = connection.original.mock.calls.length
        expect(admitOf(connection)({ ...admitReq(path, aliceCookie), method }).rejection, `dup admit ${path}`).toBe(400)
        expect(connection.original.mock.calls.length, `dup zero-touch ${path}`).toBe(before)
        expect(isolation?.authorize(authorizeReq(path, aliceCookie, method), 'required'), `dup authorize ${path}`)
          .toEqual({ kind: 'deny', status: 400 })
      }
    }
    const single = `/api/session.export?sessionId=${aliceSession}`
    const dupOwnFirst = `/api/session.export?sessionId=${aliceSession}&sessionId=${bobSession}`
    const dupBobFirst = `/api/session.export?sessionId=${bobSession}&sessionId=${aliceSession}`
    expect(sessionIdOf(single)).toBe(aliceSession)
    expect(sessionIdOf(new URL(`http://x${dupOwnFirst}`))).toBeUndefined()
    expect(sessionIdOf(dupOwnFirst)).toBeUndefined()
    expect(sessionIdOf(dupBobFirst)).toBeUndefined()
    expect(sessionIdOf('/api/session.markdown?sessionId=')).toBeUndefined()
    expect(sessionIdOf('/api/session.markdown')).toBeUndefined()
    expect(sessionRouteRejection({ store, session }, aliceId, single)).toBeUndefined()
    expect(sessionRouteRejection({ store, session }, aliceId, dupOwnFirst)).toBe(400)
    expect(sessionRouteRejection({ store, session }, aliceId, dupBobFirst)).toBe(400)
    isolation?.dispose()
  })

  it('present.host 仅 admin;未挂载上游路由(liveshare/inspector)显式拒绝;delegated 路由保持放行', () => {
    const { connection, isolation } = install()
    const host = '/api/present.host'
    expect(admitOf(connection)(admitReq(host)).rejection).toBe(401)
    expect(admitOf(connection)(admitReq(host, aliceCookie)).rejection).toBe(403)
    expect(isolation?.authorize(authorizeReq(host, aliceCookie, 'POST'), 'required')).toEqual({ kind: 'deny', status: 403 })
    expect(admitOf(connection)(admitReq(host, adminCookie)).peer).toBe('owner-peer')
    expect(isolation?.authorize(authorizeReq(host, adminCookie, 'GET'), 'required')).toEqual({ kind: 'allow', peer: 'owner-peer' })

    for (const route of DISABLED_UPSTREAM_FETCH_ROUTES) {
      const before = connection.original.mock.calls.length
      expect(admitOf(connection)(admitReq(route)).rejection, `anon ${route}`).toBe(401)
      expect(isolation?.authorize(authorizeReq(route), 'required'), `anon authorize ${route}`).toEqual({ kind: 'deny', status: 401 })
      const beforeAlice = connection.original.mock.calls.length
      expect(admitOf(connection)(admitReq(route, aliceCookie)).rejection, `alice ${route}`).toBe(403)
      expect(connection.original.mock.calls.length, `zero-touch ${route}`).toBe(beforeAlice)
      expect(admitOf(connection)(admitReq(route, adminCookie)).rejection, `admin ${route}`).toBe(403)
      expect(isolation?.authorize(authorizeReq(route, adminCookie, 'POST'), 'required'), `admin authorize ${route}`)
        .toEqual({ kind: 'deny', status: 403 })
      expect(connection.original.mock.calls.length).toBeGreaterThanOrEqual(before)
    }

    // market detail-file(读白名单)与 chat-import(chat-import.ts 租户桥承接)仍交原 admit
    expect(admitOf(connection)(admitReq('/api/plugin-manager/detail-file?document=d&path=img/a.png', aliceCookie)).peer).toBe('owner-peer')
    expect(admitOf(connection)(admitReq('/api/plugin-market/detail-file?document=d&path=img/a.png', aliceCookie)).peer).toBe('owner-peer')
    expect(admitOf(connection)(admitReq('/api/deepseek-chat-import/archive?workspaceId=w1', aliceCookie)).peer).toBe('owner-peer')
    expect(admitOf(connection)(admitReq('/api/deepseek-chat-import/account', aliceCookie)).peer).toBe('owner-peer')
    isolation?.dispose()
  })

  it('M-1 present.open/changes.open:已认证产品用户(含 admin)一律 403 拒绝,零触达上游', () => {
    const { connection, isolation } = install()
    for (const route of REJECTED_FETCH_ROUTES) {
      for (const path of [route, `${route}?sessionId=${aliceSession}`, `${route}?sessionId=${bobSession}`, `${route}?path=foo`]) {
        expect(admitOf(connection)(admitReq(path)).rejection, `anon admit ${path}`).toBe(401)
        expect(isolation?.authorize(authorizeReq(path), 'required'), `anon authorize ${path}`).toEqual({ kind: 'deny', status: 401 })
        for (const cookie of [aliceCookie, bobCookie, adminCookie]) {
          const before = connection.original.mock.calls.length
          expect(admitOf(connection)({ ...admitReq(path, cookie), method: 'POST' }).rejection, `admit ${path}`).toBe(403)
          expect(connection.original.mock.calls.length, `admit zero-touch ${path}`).toBe(before)
          expect(isolation?.authorize(authorizeReq(path, cookie, 'POST'), 'required'), `authorize ${path}`)
            .toEqual({ kind: 'deny', status: 403 })
        }
      }
    }
    isolation?.dispose()
  })

  it('非精确路由(普通 unary 与会话业务路由)不受影响(仍须产品会话后交原 admit)', () => {
    const { connection, isolation } = install()
    for (const route of ['/api/session/prompt', '/api/session/list', '/api/workspace/create', '/api/fileX']) {
      expect(admitOf(connection)(admitReq(route, aliceCookie)).peer, route).toBe('owner-peer')
      expect(isolation?.authorize(authorizeReq(route, aliceCookie, 'POST'), 'required'), route)
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
    }
    expect(admitOf(connection)(admitReq('/api/session/prompt')).rejection).toBe(401)
    isolation?.dispose()
  })
})

/** 从 node_modules/.pnpm 枚举上游全部 `connection.fetch.register` 精确路由。 */
function findPnpmRoot(): string {
  let dir = new URL('..', import.meta.url).pathname
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '.pnpm')
    if (existsSync(candidate)) return candidate
    dir = join(dir, '..')
  }
  throw new Error('找不到 node_modules/.pnpm(上游包根)')
}

function upstreamExactFetchRoutes(): { routes: string[]; packages: string[]; unparsed: string[] } {
  const root = findPnpmRoot()
  const routes = new Set<string>()
  const packages = new Set<string>()
  const unparsed = new Set<string>()
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const pkgName = /^@deepseek-ai\+(dsh-[a-z0-9-]+)@/.exec(entry.name)?.[1]
    if (pkgName === undefined) continue
    const libDir = join(root, entry.name, 'node_modules', '@deepseek-ai', pkgName, 'lib')
    if (!existsSync(libDir)) continue
    for (const file of readdirSync(libDir)) {
      if (!file.endsWith('.js')) continue
      const text = readFileSync(join(libDir, file), 'utf8')
      if (!/fetch\.register\s*\(/.test(text)) continue
      packages.add(pkgName)
      const found = [...text.matchAll(/["'`](\/api\/[A-Za-z0-9._/-]+)["'`]/g)]
        .map(match => match[1] ?? '')
        .filter(value => value !== '')
      const unique = [...new Set(found)]
      if (unique.length === 0) unparsed.add(`${pkgName}/${file}`)
      for (const route of unique) routes.add(route)
    }
  }
  return { routes: [...routes].sort(), packages: [...packages].sort(), unparsed: [...unparsed].sort() }
}

/** 当前 rc.2 中实际注册 connection.fetch.register 的上游包(新增/移除即漂移,须复核分类)。 */
const EXPECTED_UPSTREAM_FETCH_PACKAGES = [
  'dsh-api-session-controller',
  'dsh-client-file-upload',
  'dsh-client-ui-deliverables',
  'dsh-deepseek-chat-import',
  'dsh-experimental-inspector',
  'dsh-experimental-liveshare',
  'dsh-plugin-manager',
  'dsh-plugin-market',
  'dsh-session-log-export',
]

describe('WP3.5 防漂移:上游全部 exact fetch 路由覆盖', () => {
  it('上游 scan 可解析且已知核心路由在位(空表=解析失效)', () => {
    const scan = upstreamExactFetchRoutes()
    expect(scan.unparsed).toEqual([])
    expect(scan.packages).toEqual(EXPECTED_UPSTREAM_FETCH_PACKAGES)
    for (const anchor of [
      '/api/file', '/api/session.markdown', '/api/session.export', '/api/session/uploadFileBinary',
      '/api/changes.summary', '/api/changes.diff', '/api/present.open', '/api/changes.open',
      '/api/present.host', '/api/plugin-manager/detail-file', '/api/plugin-market/detail-file',
      '/api/deepseek-chat-import/archive', '/api/deepseek-chat-import/account',
      '/api/liveshare.ownerCredential', '/api/experimental-inspector/bootstrap',
    ]) {
      expect(scan.routes, anchor).toContain(anchor)
    }
  })

  it('上游全部 exact fetch 路由 ∈ 守卫/白名单分类(双向差集=∅;上游新增路由未分类即红)', () => {
    const scan = upstreamExactFetchRoutes()
    const known = new Set(KNOWN_UPSTREAM_FETCH_ROUTES)
    expect(scan.routes.filter(route => !known.has(route))).toEqual([])
    expect(KNOWN_UPSTREAM_FETCH_ROUTES.filter(route => !scan.routes.includes(route))).toEqual([])
  })

  it('分类清单互斥(同一路由不得双归类)且覆盖会话归属/present.host/禁用/delegated', () => {
    const all = [
      FILE_ROUTE_PATH,
      ...SESSION_OWNED_FETCH_ROUTES,
      ...ADMIN_ONLY_FETCH_ROUTES,
      ...DISABLED_UPSTREAM_FETCH_ROUTES,
      ...REJECTED_FETCH_ROUTES,
      ...DELEGATED_FETCH_ROUTES,
    ]
    expect(new Set(all).size).toBe(all.length)
    expect(SESSION_OWNED_FETCH_ROUTES).toContain('/api/session.markdown')
    expect(SESSION_OWNED_FETCH_ROUTES).toContain('/api/session.export')
    expect(SESSION_OWNED_FETCH_ROUTES).toContain('/api/session/uploadFileBinary')
    expect(ADMIN_ONLY_FETCH_ROUTES).toEqual(['/api/present.host'])
    expect(DISABLED_UPSTREAM_FETCH_ROUTES.length).toBe(5)
    expect(REJECTED_FETCH_ROUTES).toEqual(['/api/present.open', '/api/changes.open'])
    for (const route of REJECTED_FETCH_ROUTES) expect(SESSION_OWNED_FETCH_ROUTES).not.toContain(route)
  })
})
