/**
 * 路由核心门禁:计划书 §4.0 端点表全量——鉴权/角色/同源/限速/pwv 吊销/头像白名单/
 * D11 后缀/删除护栏/审计事件。真实 store+session+可注入时钟,无网络无内核依赖。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { clientIp, parseAvatarDataUrl, type AccessReply, type AccessRequest } from '../src/http.ts'
import { handleAccessRequest, handleTenantPluginHttpRequest, RED_LINE_PLUGINS, TOGGLEABLE_PLUGINS, type AccessDeps } from '../src/routes.ts'
import { PLUGIN_DETAILS } from '../src/client/plugin-details.ts'
import { PLUGIN_META } from '../src/client/plugin-meta.tsx'
import { hashPassword } from '../src/password.ts'
import { SessionService } from '../src/session.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { UserStore } from '../src/store.ts'
import { WORKBENCH_STREAM_SERVICE_KEY } from '../src/workbench-realm.ts'

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngDataUrl(bytes = 16): string {
  const data = Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.alloc(bytes)])
  return `data:image/png;base64,${data.toString('base64')}`
}

describe('access 路由核心', () => {
  let dir: string
  let store: UserStore
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let now: number
  let adminCookie: string
  let adminId: number
  let provisioned: Array<{ readonly id: number; readonly account: string }>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-routes-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    provisioned = []
    now = 1_000_000
    const session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    deps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000, () => now),
      globalWindow: new SlidingWindow(30, 60_000, () => now),
      audit: event => auditEvents.push(event),
      bridgeHome: () => 'http://app.local/?token=bridge-token',
      dataDir: dir,
      provisionWorkspace: async (user) => { provisioned.push(user) },
    }
    const admin = store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' })
    adminId = admin.user.id
    adminCookie = login('Mr.Ma', 'Test-only-pass-9')
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function login(account: string, password: string): string {
    const reply = handleAccessRequest(deps, req({
      method: 'POST',
      pathname: '/login',
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account, password })),
    }))
    expect(reply.status).toBe(200)
    expect((reply.body as string)).toContain('redirect')
    return cookieOf(reply) ?? ''
  }

  function req(overrides: Partial<AccessRequest>): AccessRequest {
    return {
      method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
    }
  }

  function cookieOf(reply: AccessReply): string | undefined {
    return reply.headers.find(([name]) => name === 'set-cookie')?.[1]
  }

  function bodyOf(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }

  it('M-2 存量不合规账号名(_ops/-svc/.bot/..)登录明确拒绝;规范账号正常登录', () => {
    const raw = new DatabaseSync(join(dir, 'users.db'))
    try {
      const insert = raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
      for (const account of ['_ops', '-svc', '.bot', '..']) {
        insert.run(account, 'legacy', hashPassword('password8'), 'user')
      }
    } finally {
      raw.close()
    }
    for (const account of ['_ops', '-svc', '.bot', '..']) {
      auditEvents.length = 0
      const reply = handleAccessRequest(deps, req({
        method: 'POST', pathname: '/login', contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ account, password: 'password8' })),
      }))
      expect(reply.status, account).toBe(403)
      expect(cookieOf(reply), account).toContain('Max-Age=0')
      expect(bodyOf(reply)['error'], account).toBe('账号名不符合当前规范，请联系管理员改名后再登录')
      expect(auditEvents.find(e => e.kind === 'access.login')?.detail).toMatchObject({ reason: 'invalid-account-name' })
    }
    expect(login('Mr.Ma', 'Test-only-pass-9')).not.toBe('')
  })

  it('M-2 旧 cookie 遗留非法账号:管理面/个人面统一 403 + 清 cookie + 审计,不触达数据面', async () => {
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId = 0
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('_ops', 'legacy-admin', hashPassword('password8'), 'admin')
      legacyId = (raw.prepare("SELECT id FROM users WHERE account = '_ops'").get() as { id: number }).id
    } finally {
      raw.close()
    }
    const legacy = store.getUserById(legacyId)!
    const legacyCookie = `eterna_session=${deps.session.issue({ userId: legacy.id, passwordVersion: legacy.passwordVersion })}`
    const surfaces: Array<{ pathname: string; method?: string; body?: string }> = [
      { pathname: '/access/api/me' },
      { pathname: '/access/api/nickname', method: 'POST', body: '{"nickname":"x"}' },
      { pathname: '/access/api/password', method: 'POST', body: JSON.stringify({ oldPassword: 'password8', newPassword: 'password9' }) },
      { pathname: '/access/api/users' },
      { pathname: '/access/api/users', method: 'POST', body: JSON.stringify({ account: 'newuser', password: 'password8', role: 'admin' }) },
      { pathname: '/access/api/plugins' },
      { pathname: '/access/api/plugins/eterna-memory/enable', method: 'POST' },
      { pathname: '/access/api/my-plugins/ui' },
    ]
    const usersBefore = store.listUsers().length
    for (const surface of surfaces) {
      auditEvents.length = 0
      const reply = handleAccessRequest(deps, req({
        pathname: surface.pathname, method: surface.method ?? 'GET', cookie: legacyCookie,
        body: surface.body === undefined ? undefined : Buffer.from(surface.body),
      }))
      expect(reply.status, surface.pathname).toBe(403)
      expect(cookieOf(reply), surface.pathname).toContain('Max-Age=0')
      expect(auditEvents.find(e => e.kind === 'access.session.rejected')).toMatchObject({
        account: '_ops', ok: false, detail: { reason: 'invalid-account-name' },
      })
    }
    const tenantReply = await handleTenantPluginHttpRequest(deps, req({
      pathname: '/access/api/my-plugins/http', method: 'POST', cookie: legacyCookie,
      origin: 'http://localhost:3210', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({})),
    }))
    expect(tenantReply.status).toBe(403)
    expect(cookieOf(tenantReply)).toContain('Max-Age=0')
    expect(store.listUsers()).toHaveLength(usersBefore)
    expect(store.getUserById(legacyId)?.nickname).toBe('legacy-admin')
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: adminCookie })).status).toBe(200)
  })

  it('M-2 隔离账号:旧有效 cookie 在管理面/个人面 403 + 清 cookie + 审计(quarantined)', () => {
    const target = store.createUserWithSuffix({ account: 'quarantined1', password: 'Test-only-pass-12', role: 'admin' }).user
    const cookie = login('quarantined1', 'Test-only-pass-12')
    deps = { ...deps, isAccountQuarantined: (account: string) => account === 'quarantined1' }
    for (const surface of [
      { pathname: '/access/api/me' },
      { pathname: '/access/api/users' },
      { pathname: '/access/api/plugins' },
    ]) {
      auditEvents.length = 0
      const reply = handleAccessRequest(deps, req({ pathname: surface.pathname, cookie }))
      expect(reply.status, surface.pathname).toBe(403)
      expect(cookieOf(reply)).toContain('Max-Age=0')
      expect(bodyOf(reply)['error']).toBe('账号已被隔离，请联系管理员处理')
      expect(auditEvents.find(e => e.kind === 'access.session.rejected')).toMatchObject({
        account: 'quarantined1', ok: false, detail: { reason: 'quarantined' },
      })
    }
    expect(target.id).toBeGreaterThan(0)
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: adminCookie })).status).toBe(200)
  })

  it('M-2 升级吊销:revokeLegacyInvalidAccountSessions 递增遗留非法账号 pwv,旧 cookie 生效失效、合规账号不变', () => {
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId = 0
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('-svc', 'legacy', hashPassword('password8'), 'user')
      legacyId = (raw.prepare("SELECT id FROM users WHERE account = '-svc'").get() as { id: number }).id
    } finally {
      raw.close()
    }
    const before = store.getUserById(legacyId)!
    const oldCookie = `eterna_session=${deps.session.issue({ userId: before.id, passwordVersion: before.passwordVersion })}`
    const adminBefore = store.getUserById(adminId)!.passwordVersion
    const revoked = store.revokeLegacyInvalidAccountSessions()
    expect(revoked).toEqual(['-svc'])
    expect(store.getUserById(legacyId)!.passwordVersion).toBe(before.passwordVersion + 1)
    expect(store.getUserById(adminId)!.passwordVersion).toBe(adminBefore)
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: oldCookie })).status).toBe(401)
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: adminCookie })).status).toBe(200)
  })

  it('GET /login:匿名渲染登录页;已登录跳桥接', () => {
    const anonymous = handleAccessRequest(deps, req({ pathname: '/login' }))
    expect(anonymous.status).toBe(200)
    expect(anonymous.body).toContain('登录')
    const authed = handleAccessRequest(deps, req({ pathname: '/login', cookie: adminCookie }))
    expect(authed.status).toBe(302)
    expect(authed.headers.find(([n]) => n === 'location')?.[1]).toBe('http://app.local/?token=bridge-token')
  })

  it('登录成功:302 桥接+set-cookie+审计 ok;密码错:401 统一话术+审计 fail(不泄漏存在性)', () => {
    auditEvents.length = 0
    const bad = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'ghost', password: 'whatever1' })),
    }))
    expect(bad.status).toBe(401)
    expect(bodyOf(bad).error).toBe('账号或密码不正确')
    const failEvent = auditEvents.find(e => e.kind === 'access.login' && e.ok === false)
    expect(failEvent?.account).toBe('ghost')
    const good = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'Mr.Ma', password: 'Test-only-pass-9' })),
    }))
    expect(good.status).toBe(200)
    expect(JSON.parse(good.body as string)).toHaveProperty('redirect')
    expect(cookieOf(good)).toContain('HttpOnly')
    expect(auditEvents.some(e => e.kind === 'access.login' && e.ok === true && e.account === 'Mr.Ma')).toBe(true)
  })

  it('遗留/非规范账号名登录返回明确 403 与改名提示并审计，绝不放行', () => {
    for (const account of ['_ops', '-svc', '.bot', '..']) {
      auditEvents.length = 0
      const reply = handleAccessRequest(deps, req({
        method: 'POST', pathname: '/login', contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ account, password: 'password8' })),
      }))
      expect(reply.status, account).toBe(403)
      expect(bodyOf(reply).error, account).toContain('不符合当前规范')
      expect(bodyOf(reply).error, account).toContain('联系管理员改名')
      const event = auditEvents.find(e => e.kind === 'access.login' && e.ok === false)
      expect(event?.account, account).toBe(account)
      expect(event?.detail, account).toMatchObject({ reason: 'invalid-account-name' })
    }
  })

  it('登录即开通:成功登录触发 provisionWorkspace(带用户 id+账号);失败登录不触发', async () => {
    provisioned = [] // beforeEach 里 admin 桥接登录已触发过一次开通
    const user = store.createUserWithSuffix({ account: 'newbie', password: 'password8' }).user
    const reply = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'newbie', password: 'password8' })),
    }))
    expect(reply.status).toBe(200)
    // 异步开通:让微队列排空后断言(开通失败不阻断登录应答)
    await Promise.resolve()
    expect(provisioned).toEqual([expect.objectContaining({ id: user.id, account: user.account })])
    provisioned = []
    handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'ghost', password: 'whatever1' })),
    }))
    await Promise.resolve()
    expect(provisioned).toEqual([])
  })

  it('登录限速:同 ip+账号第 6 次 429;时钟滑动后恢复;换账号不受影响', () => {
    const attempt = (): AccessReply => handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'bruteforce', password: 'wrong-pass' })),
    }))
    for (let i = 0; i < 5; i++) expect(attempt().status).toBe(401)
    expect(attempt().status).toBe(429)
    expect(handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'other', password: 'wrong-pass' })),
    })).status).toBe(401)
    now += 60_001
    expect(attempt().status).toBe(401)
  })

  it('变更类同源闸:外来 Origin 与 Origin: null 一律 403;缺省放行', () => {
    const base = { method: 'POST', pathname: '/login', body: Buffer.from('{"account":"Mr.Ma","password":"Test-only-pass-9"}'), contentType: 'application/json' }
    expect(handleAccessRequest(deps, req({ ...base, origin: 'http://evil.example' })).status).toBe(403)
    expect(handleAccessRequest(deps, req({ ...base, origin: 'null' })).status).toBe(403)
    expect(handleAccessRequest(deps, req({ ...base, origin: 'http://localhost:3210', contentType: 'application/json' })).status).toBe(200)
    expect(handleAccessRequest(deps, req({ ...base, origin: 'https://localhost:3210' })).status).toBe(403)
  })

  it('同源闸反代形态:PUBLIC_URL 声明的 https 公网根放行(声明域+默认端口);http 交叉拒', () => {
    deps = {
      ...deps,
      session: new SessionService(Buffer.from('test-secret-test-secret-test-s'), { secure: true }),
      publicOrigin: 'https://eternity-electricity.cn',
    }
    const base = { method: 'POST', pathname: '/login', contentType: 'application/json', body: Buffer.from(JSON.stringify({ account: 'Mr.Ma', password: 'Test-only-pass-9' })), host: 'eternity-electricity.cn' }
    const attempt = (origin: string): AccessReply => handleAccessRequest(deps, req({ ...base, origin }))
    expect(attempt('https://eternity-electricity.cn').status).toBe(200)
    expect(attempt('http://eternity-electricity.cn').status).toBe(403)
    expect(attempt('https://other.example').status).toBe(403)
    expect(attempt('https://eternity-electricity.cn:8443').status).toBe(403)
  })

  it('全局变更限速:第 31 次变更类请求 429(GET 不计)', () => {
    for (let i = 0; i < 30; i++) {
      handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/nickname', cookie: adminCookie, body: Buffer.from('{"nickname":"x"}') }))
    }
    expect(handleAccessRequest(deps, req({ method: 'GET', pathname: '/access/api/me', cookie: adminCookie })).status).toBe(200)
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/nickname', cookie: adminCookie, body: Buffer.from('{"nickname":"x"}') })).status).toBe(429)
  })

  it('me:未登录 401;登录返回账号/昵称/角色/头像位', () => {
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me' })).status).toBe(401)
    const me = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: adminCookie })))
    expect(me.account).toBe('Mr.Ma')
    expect(me.nickname).toBe('Mr.Ma')
    expect(me.role).toBe('admin')
    expect(me.avatarUrl).toBeNull()
  })

  const reflectTasks = (raw: unknown) => ({
    get: (name: string) => name === 'tasks' ? raw : undefined,
  })

  const reflectAccess = (tasksRaw: unknown, hubRaw: unknown) => ({
    get: (name: string) => name === 'tasks'
      ? tasksRaw
      : name === WORKBENCH_STREAM_SERVICE_KEY
        ? hubRaw
        : undefined,
  })

  function sessionCookieFor(user: { id: number; passwordVersion: number }): string {
    return `eterna_session=${deps.session.issue({ userId: user.id, passwordVersion: user.passwordVersion })}`
  }

  function headerOf(reply: AccessReply, name: string): string | undefined {
    return reply.headers.find(([key]) => key.toLowerCase() === name)?.[1]
  }

  function getMe(cookie: string): AccessReply {
    return handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie }))
  }

  function expectMeAccess(
    cookie: string, expected: { can: boolean; ready: boolean }, label: string,
  ): void {
    const reply = getMe(cookie)
    expect(reply.status, label).toBe(200)
    expect(headerOf(reply, 'cache-control'), label).toBe('no-store')
    const me = bodyOf(reply)
    expect(typeof me.canSubscribeWorkbench, label).toBe('boolean')
    expect(typeof me.workbenchStreamReady, label).toBe('boolean')
    expect(me.canSubscribeWorkbench, label).toBe(expected.can)
    expect(me.workbenchStreamReady, label).toBe(expected.ready)
  }

  it('me: canSubscribeWorkbench admin 恒 true(含 reflect 缺席/无 tasks/realm 任意)', () => {
    const sessions: Array<AccessDeps['reflect']> = [
      undefined,
      { get: () => undefined },
      reflectTasks(undefined),
      reflectTasks(null),
      reflectTasks('not-object'),
      reflectTasks({}),
      reflectTasks({ realm: '' }),
      reflectTasks({ realm: 42 }),
      reflectTasks({ realm: 'some-other-realm' }),
      reflectTasks({ realm: '*' }),
    ]
    for (const reflect of sessions) {
      deps = { ...deps, reflect }
      const reply = getMe(adminCookie)
      expect(reply.status, JSON.stringify(reflect)).toBe(200)
      expect(bodyOf(reply).canSubscribeWorkbench, JSON.stringify(reflect)).toBe(true)
    }
  })

  it('me: canSubscribeWorkbench 非 admin 域主(account===realm)true,其余 false(approver/user 同规则)', () => {
    const realm = 'e13-domain-owner'
    deps = { ...deps, reflect: reflectTasks({ realm }) }
    const owner = store.createUserWithSuffix({ account: realm, password: 'Test-only-pass-9', role: 'user' }).user
    const approverOwner = store.createUserWithSuffix({ account: 'e13-approver-owner', password: 'Test-only-pass-9', role: 'approver' }).user
    const other = store.createUserWithSuffix({ account: 'e13-other', password: 'Test-only-pass-9', role: 'user' }).user
    const approverOther = store.createUserWithSuffix({ account: 'e13-approver-other', password: 'Test-only-pass-9', role: 'approver' }).user

    const ownerMe = getMe(sessionCookieFor(owner))
    expect(ownerMe.status).toBe(200)
    expect(bodyOf(ownerMe).canSubscribeWorkbench).toBe(true)

    const approverMe = getMe(sessionCookieFor(approverOwner))
    expect(approverMe.status).toBe(200)
    expect(bodyOf(approverMe).canSubscribeWorkbench).toBe(false)

    const otherMe = getMe(sessionCookieFor(other))
    expect(otherMe.status).toBe(200)
    expect(bodyOf(otherMe).canSubscribeWorkbench).toBe(false)

    const approverOtherMe = getMe(sessionCookieFor(approverOther))
    expect(approverOtherMe.status).toBe(200)
    expect(bodyOf(approverOtherMe).canSubscribeWorkbench).toBe(false)

    // approver 与 user 同规则:approver 账号本身是 realm 域主时放行
    deps = { ...deps, reflect: reflectTasks({ realm: 'e13-approver-owner' }) }
    expect(bodyOf(getMe(sessionCookieFor(approverOwner))).canSubscribeWorkbench).toBe(true)
    expect(bodyOf(getMe(sessionCookieFor(approverOther))).canSubscribeWorkbench).toBe(false)
    expect(bodyOf(getMe(sessionCookieFor(owner))).canSubscribeWorkbench).toBe(false)
  })

  it('me: canSubscribeWorkbench 非 admin 在 reflect/realm 缺失或畸形下 false 且不抛', () => {
    const user = store.createUserWithSuffix({ account: 'e13-defensive', password: 'Test-only-pass-9', role: 'user' }).user
    const cookie = sessionCookieFor(user)
    const malformed: Array<{ reflect: AccessDeps['reflect']; label: string }> = [
      { reflect: undefined, label: 'reflect missing' },
      { reflect: { get: () => undefined }, label: 'tasks missing' },
      { reflect: reflectTasks(null), label: 'null' },
      { reflect: reflectTasks(undefined), label: 'undefined raw' },
      { reflect: reflectTasks('e13-defensive'), label: 'string raw' },
      { reflect: reflectTasks(123), label: 'number raw' },
      { reflect: reflectTasks({}), label: 'realm missing' },
      { reflect: reflectTasks({ realm: '' }), label: 'empty realm' },
      { reflect: reflectTasks({ realm: 123 }), label: 'number realm' },
      { reflect: reflectTasks({ realm: null }), label: 'null realm' },
      { reflect: reflectTasks({ realm: true }), label: 'boolean realm' },
      { reflect: reflectTasks({ realm: ['e13-defensive'] }), label: 'array realm' },
      { reflect: reflectTasks({ realm: { toString: () => 'e13-defensive' } }), label: 'object realm' },
    ]
    for (const { reflect, label } of malformed) {
      deps = { ...deps, reflect }
      const reply = getMe(cookie)
      expect(reply.status, label).toBe(200)
      expect(bodyOf(reply).canSubscribeWorkbench, label).toBe(false)
    }
  })

  it('me: 响应 no-store;不暴露 realm 字段/值;保留既有字段;每次请求现算无缓存', () => {
    const realmCanary = 'e13-realm-canary-7c1f'
    const other = store.createUserWithSuffix({ account: 'e13-plain', password: 'Test-only-pass-9', role: 'user' }).user
    const otherCookie = sessionCookieFor(other)
    deps = { ...deps, reflect: reflectTasks({ realm: realmCanary }) }

    for (const cookie of [adminCookie, otherCookie]) {
      const reply = getMe(cookie)
      expect(reply.status).toBe(200)
      expect(headerOf(reply, 'content-type')).toContain('application/json')
      expect(headerOf(reply, 'cache-control')).toBe('no-store')
      expect(typeof reply.body).toBe('string')
      const raw = reply.body as string
      expect(raw).not.toContain(realmCanary)
      expect(raw).not.toContain('"realm"')
      const me = bodyOf(reply)
      expect('realm' in me).toBe(false)
      expect(Object.keys(me).sort()).toEqual([
        'account', 'avatarUrl', 'canSubscribeWorkbench', 'id', 'nickname', 'role', 'workbenchStreamReady',
      ])
      expect(typeof me.canSubscribeWorkbench).toBe('boolean')
      expect(typeof me.workbenchStreamReady).toBe('boolean')
    }

    // admin 既有字段完整
    const me = bodyOf(getMe(adminCookie))
    expect(me.id).toBe(adminId)
    expect(me.account).toBe('Mr.Ma')
    expect(me.nickname).toBe('Mr.Ma')
    expect(me.role).toBe('admin')
    expect(me.avatarUrl).toBeNull()
    expect(me.canSubscribeWorkbench).toBe(true)
    expect(me.workbenchStreamReady).toBe(false)

    // 未登录 401 行为不变
    const anonymous = handleAccessRequest(deps, req({ pathname: '/access/api/me' }))
    expect(anonymous.status).toBe(401)
    expect(bodyOf(anonymous).error).toBe('未登录')

    // 每次请求现算(无缓存):reflect 变化后同一会话下一请求即反映
    deps = { ...deps, reflect: reflectTasks({ realm: 'e13-plain' }) }
    expect(bodyOf(getMe(otherCookie)).canSubscribeWorkbench).toBe(true)
    deps = { ...deps, reflect: reflectTasks({ realm: 'e13-changed' }) }
    expect(bodyOf(getMe(otherCookie)).canSubscribeWorkbench).toBe(false)
    deps = { ...deps, reflect: reflectTasks({ realm: 'e13-plain' }) }
    expect(bodyOf(getMe(otherCookie)).canSubscribeWorkbench).toBe(true)
  })

  it('me: workbenchStreamReady 真值矩阵(admin/域主/approver/普通租户 × 固定 realm/多账号/hub ready/缺席/畸形)', () => {
    const owner = store.createUserWithSuffix({ account: 'e13-owner', password: 'Test-only-pass-9', role: 'user' }).user
    const approverOwner = store.createUserWithSuffix({ account: 'e13-approver-owner', password: 'Test-only-pass-9', role: 'approver' }).user
    const other = store.createUserWithSuffix({ account: 'e13-other', password: 'Test-only-pass-9', role: 'user' }).user
    const approverOther = store.createUserWithSuffix({ account: 'e13-approver-other', password: 'Test-only-pass-9', role: 'approver' }).user
    const ownerCookie = sessionCookieFor(owner)
    const approverOwnerCookie = sessionCookieFor(approverOwner)
    const otherCookie = sessionCookieFor(other)
    const approverOtherCookie = sessionCookieFor(approverOther)
    const readyHub = { ready: () => true }
    const notReadyHub = { ready: () => false }

    // 固定 realm 且 hub ready:admin/域主 true/true;非域主 false/false(权限与就绪分离)
    deps = { ...deps, reflect: reflectAccess({ realm: 'e13-owner' }, readyHub) }
    expectMeAccess(adminCookie, { can: true, ready: true }, 'admin 固定 realm hub ready')
    expectMeAccess(ownerCookie, { can: true, ready: true }, 'user 域主 hub ready')
    expectMeAccess(otherCookie, { can: false, ready: false }, 'user 非域主 hub ready')
    expectMeAccess(approverOtherCookie, { can: false, ready: false }, 'approver 非域主 hub ready')

    // approver 与 user 同规则:approver 账号本身是 realm 域主时 true/true
    deps = { ...deps, reflect: reflectAccess({ realm: 'e13-approver-owner' }, readyHub) }
    expectMeAccess(approverOwnerCookie, { can: true, ready: true }, 'approver 域主 hub ready')

    // admin/域主 hub 未就绪 → 归属 true / ready false
    deps = { ...deps, reflect: reflectAccess({ realm: 'e13-owner' }, notReadyHub) }
    expectMeAccess(adminCookie, { can: true, ready: false }, 'admin hub 未就绪')
    expectMeAccess(ownerCookie, { can: true, ready: false }, '域主 hub 未就绪')

    // hub 缺席/形状不符/ready 返回非 true → 归属 true / ready false;非域主仍 false/false
    for (const [i, hub] of [undefined, null, 'hub', 42, {}, { ready: true }, { ready: 'fn' }, { ready: () => 1 }].entries()) {
      deps = { ...deps, reflect: reflectAccess({ realm: 'e13-owner' }, hub) }
      expectMeAccess(adminCookie, { can: true, ready: false }, `admin hub 畸形 #${i}`)
      expectMeAccess(ownerCookie, { can: true, ready: false }, `域主 hub 畸形 #${i}`)
      expectMeAccess(otherCookie, { can: false, ready: false }, `非域主 hub 畸形 #${i}`)
    }

    // 多账号聚合 realm='*':admin 归属 true 但 ready false;其余 false/false
    deps = { ...deps, reflect: reflectAccess({ realm: '*' }, readyHub) }
    expectMeAccess(adminCookie, { can: true, ready: false }, 'admin realm=*')
    expectMeAccess(ownerCookie, { can: false, ready: false }, 'user realm=*')
    expectMeAccess(otherCookie, { can: false, ready: false }, 'user 非域主 realm=*')
    expectMeAccess(approverOwnerCookie, { can: false, ready: false }, 'approver realm=*')
  })

  it('me: reflect 缺席/畸形、拒绝与多账号不读 hub、动态现算、无 realm/hub/reason 泄漏、401/旧会话 403 不变', () => {
    const owner = store.createUserWithSuffix({ account: 'e13-dyn-owner', password: 'Test-only-pass-9', role: 'user' }).user
    const other = store.createUserWithSuffix({ account: 'e13-dyn-other', password: 'Test-only-pass-9', role: 'user' }).user
    const ownerCookie = sessionCookieFor(owner)
    const otherCookie = sessionCookieFor(other)
    const readyHub = { ready: () => true }

    // reflect 缺席:admin 归属 true 但无 hub → ready false;非 admin false/false
    deps = { ...deps, reflect: undefined }
    expectMeAccess(adminCookie, { can: true, ready: false }, 'reflect 缺席 admin')
    expectMeAccess(ownerCookie, { can: false, ready: false }, 'reflect 缺席 非 admin')

    // tasks 畸形(realm 不可得):admin allowed true,ready 依公式随 hub;非 admin 一律 false/false
    const malformedTasks: unknown[] = [null, 'str', 42, {}, { realm: '' }, { realm: 7 }, { realm: null }]
    for (const tasks of malformedTasks) {
      const label = JSON.stringify(tasks) ?? String(tasks)
      deps = { ...deps, reflect: reflectAccess(tasks, readyHub) }
      expectMeAccess(adminCookie, { can: true, ready: true }, `tasks 畸形 admin hub ready ${label}`)
      deps = { ...deps, reflect: reflectAccess(tasks, undefined) }
      expectMeAccess(adminCookie, { can: true, ready: false }, `tasks 畸形 admin 无 hub ${label}`)
      deps = { ...deps, reflect: reflectAccess(tasks, readyHub) }
      expectMeAccess(ownerCookie, { can: false, ready: false }, `tasks 畸形 非 admin ${label}`)
    }

    // 权限拒绝与 realm='*' 时不读 hub:坏 hub 不被触达、不抛
    const poisonHub = {
      ready: () => { throw new Error('me must not read hub here') },
      secret: 'e13-hub-canary',
    }
    deps = { ...deps, reflect: reflectAccess({ realm: 'e13-dyn-owner' }, poisonHub) }
    expectMeAccess(otherCookie, { can: false, ready: false }, '非域主不读坏 hub')
    deps = { ...deps, reflect: reflectAccess({ realm: '*' }, poisonHub) }
    expectMeAccess(adminCookie, { can: true, ready: false }, 'admin realm=* 不读坏 hub')
    expectMeAccess(ownerCookie, { can: false, ready: false }, 'user realm=* 不读坏 hub')

    // 同一 deps 下 hub ready / realm 动态切换每次请求现算(无缓存)
    let hubReady = false
    let hubReadyCalls = 0
    let realmRaw: unknown = { realm: 'e13-dyn-owner' }
    const dynamicHub = {
      ready: () => {
        hubReadyCalls += 1
        return hubReady
      },
    }
    const dynamicReflect = {
      get: (name: string) => name === 'tasks'
        ? realmRaw
        : name === WORKBENCH_STREAM_SERVICE_KEY
          ? dynamicHub
          : undefined,
    }
    deps = { ...deps, reflect: dynamicReflect }

    expectMeAccess(ownerCookie, { can: true, ready: false }, '动态初始 hub false')
    expect(hubReadyCalls).toBe(1)
    hubReady = true
    expectMeAccess(ownerCookie, { can: true, ready: true }, '动态翻转 hub true')
    expect(hubReadyCalls).toBe(2)
    hubReady = false
    expectMeAccess(ownerCookie, { can: true, ready: false }, '动态翻转 hub false')
    expect(hubReadyCalls).toBe(3)

    hubReady = true
    realmRaw = { realm: '*' }
    expectMeAccess(adminCookie, { can: true, ready: false }, '动态 realm=* admin')
    expectMeAccess(ownerCookie, { can: false, ready: false }, '动态 realm=* owner')
    expect(hubReadyCalls).toBe(3) // realm='*' 不读 hub.ready()
    realmRaw = { realm: 'e13-dyn-owner' }
    expectMeAccess(ownerCookie, { can: true, ready: true }, '动态 realm 恢复')
    expect(hubReadyCalls).toBe(4)

    // 不泄漏 realm 值/hub 细节/reason;仅 7 键、no-store
    const leakRealm = 'e13-realm-leak-canary-3d9a'
    deps = { ...deps, reflect: reflectAccess({ realm: leakRealm }, { ready: () => true, secret: 'e13-hub-leak-canary' }) }
    const leakReply = getMe(adminCookie)
    expect(leakReply.status).toBe(200)
    expect(headerOf(leakReply, 'cache-control')).toBe('no-store')
    const raw = leakReply.body as string
    for (const forbidden of [leakRealm, 'e13-hub-leak-canary', '"realm"', '"reason"', 'not-ready', 'multi-account', 'forbidden']) {
      expect(raw).not.toContain(forbidden)
    }
    const leakMe = bodyOf(leakReply)
    expect(leakMe.canSubscribeWorkbench).toBe(true)
    expect(leakMe.workbenchStreamReady).toBe(true)
    expect(Object.keys(leakMe).sort()).toEqual([
      'account', 'avatarUrl', 'canSubscribeWorkbench', 'id', 'nickname', 'role', 'workbenchStreamReady',
    ])

    // 401 / 旧会话策略 403 行为不变;handleAccessRequest 同步返回(非 Promise)
    const anonymous = handleAccessRequest(deps, req({ pathname: '/access/api/me' }))
    expect(anonymous.status).toBe(401)
    expect(bodyOf(anonymous).error).toBe('未登录')
    const quarantined = store.createUserWithSuffix({ account: 'e13-quarantined', password: 'Test-only-pass-9', role: 'user' }).user
    const quarantinedCookie = sessionCookieFor(quarantined)
    deps = { ...deps, isAccountQuarantined: (account: string) => account === 'e13-quarantined' }
    const denied = getMe(quarantinedCookie)
    expect(denied.status).toBe(403)
    expect(bodyOf(denied).error).toBe('账号已被隔离，请联系管理员处理')
    expect(headerOf(denied, 'set-cookie')).toContain('Max-Age=0')
    const sync = getMe(adminCookie)
    expect(sync.status).toBe(200)
    expect('then' in sync).toBe(false)
  })

  it('改昵称:成功+审计;空值 400;超长 400', () => {
    const ok = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/nickname', cookie: adminCookie, body: Buffer.from(JSON.stringify({ nickname: '马先生' })),
    }))
    expect(ok.status).toBe(200)
    expect(bodyOf(ok).nickname).toBe('马先生')
    expect(store.getUserById(adminId)?.nickname).toBe('马先生')
    expect(auditEvents.some(e => e.kind === 'access.profile.change')).toBe(true)
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/nickname', cookie: adminCookie, body: Buffer.from('{"nickname":"  "}') })).status).toBe(400)
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/nickname', cookie: adminCookie, body: Buffer.from(JSON.stringify({ nickname: 'x'.repeat(33) })) })).status).toBe(400)
  })

  it('改密:错旧密 400;成功后旧会话 cookie 失效(pwv 吊销)、新 cookie 可用', () => {
    const oldCookie = adminCookie
    const bad = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/password', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ oldPassword: 'wrong-old1', newPassword: 'NewPassword9' })),
    }))
    expect(bad.status).toBe(400)
    const ok = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/password', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ oldPassword: 'Test-only-pass-9', newPassword: 'NewPassword9' })),
    }))
    expect(ok.status).toBe(200)
    const newCookie = cookieOf(ok)
    expect(newCookie).toBeDefined()
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: oldCookie })).status).toBe(401)
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: newCookie })).status).toBe(200)
    expect(store.verifyLogin('Mr.Ma', 'NewPassword9')).not.toBeNull()
    expect(auditEvents.some(e => e.kind === 'access.password.change')).toBe(true)
  })

  it('头像:SVG 与魔数不符 400;PNG 合法入库可取回;超 256KB 400;DELETE 重置后 404', () => {
    const svg = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/avatar', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' })),
    }))
    expect(svg.status).toBe(400)
    const fakePng = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/avatar', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ dataUrl: `data:image/png;base64,${Buffer.from('<svg/>').toString('base64')}` })),
    }))
    expect(fakePng.status).toBe(400)
    const oversize = Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.alloc(256 * 1024)]).toString('base64')
    expect(handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/avatar', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ dataUrl: `data:image/png;base64,${oversize}` })),
    })).status).toBe(400)
    const ok = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/avatar', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ dataUrl: pngDataUrl() })),
    }))
    expect(ok.status).toBe(200)
    const get = handleAccessRequest(deps, req({ pathname: `/access/api/avatar/${adminId}`, cookie: adminCookie }))
    expect(get.status).toBe(200)
    expect(get.headers.find(([n]) => n === 'content-type')?.[1]).toBe('image/png')
    expect(get.headers.find(([n]) => n === 'cache-control')?.[1]).toContain('private')
    expect(new Uint8Array(get.body as Uint8Array)[0]).toBe(0x89)
    expect(auditEvents.some(e => e.kind === 'access.avatar.change')).toBe(true)
    expect(handleAccessRequest(deps, req({ method: 'DELETE', pathname: '/access/api/avatar', cookie: adminCookie })).status).toBe(200)
    expect(handleAccessRequest(deps, req({ pathname: `/access/api/avatar/${adminId}`, cookie: adminCookie })).status).toBe(404)
  })

  it('parseAvatarDataUrl 直测:白名单 mime+魔数;非法输入 undefined', () => {
    expect(parseAvatarDataUrl(pngDataUrl())?.mime).toBe('image/png')
    expect(parseAvatarDataUrl('data:image/jpeg;base64,AAAA')).toBeUndefined()
    expect(parseAvatarDataUrl('not-a-data-url')).toBeUndefined()
  })

  it('用户列表与创建:非 admin 403;admin 建号默认昵称=账号;重名自动后缀;非法角色/弱密码 400', () => {
    store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const userCookie = login('alice', 'password8')
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/users', cookie: userCookie })).status).toBe(403)
    const create = (account: string): AccessReply => handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ account, password: 'password8' })),
    }))
    expect(create('zhangsan').status).toBe(201)
    const second = create('zhangsan')
    expect(second.status).toBe(201)
    expect(bodyOf(second).finalAccount).toBe('zhangsan01')
    const listed = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/users', cookie: adminCookie }))) as { users: Array<{ account: string; nickname: string }> }
    expect(listed.users.find(u => u.account === 'zhangsan01')?.nickname).toBe('zhangsan01')
    expect(handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ account: 'badrole', password: 'password8', role: 'root' })),
    })).status).toBe(400)
    expect(handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ account: 'weakpw', password: 'short' })),
    })).status).toBe(400)
    expect(JSON.stringify(listed)).not.toContain('password_hash')
  })

  it('A3 账号白名单:建号拒绝 .. / _x / .x / -x(400);Mr.Ma、a.b-c_1 形态通过', () => {
    const create = (account: string): AccessReply => handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ account, password: 'password8' })),
    }))
    for (const bad of ['..', '_x', '_ops', '-svc', '.bot', '.x', '-x', '../../etc', 'a/../b']) {
      const reply = create(bad)
      expect(reply.status).toBe(400)
      expect(bodyOf(reply)['error']).toContain('账号名不符合当前命名规则')
    }
    expect(store.listUsers().some(user => ['..', '_x', '_ops', '-svc', '.bot', '.x', '-x', '../../etc', 'a/../b'].includes(user.account))).toBe(false)
    const mrMa = create('Mr.Ma')
    expect(mrMa.status).toBe(201)
    expect(bodyOf(mrMa)['finalAccount']).toBe('Mr.Ma01')
    expect(create('a.b-c_1').status).toBe(201)
    expect(store.listUsers().some(user => user.account === 'a.b-c_1')).toBe(true)
  })

  it('删除用户护栏:删自己 400、末位 admin 400、普通用户可删、未知 404+审计', () => {
    const carol = store.createUserWithSuffix({ account: 'carol', password: 'password8' }).user
    const selfDelete = handleAccessRequest(deps, req({ method: 'DELETE', pathname: `/access/api/users/${adminId}`, cookie: adminCookie }))
    expect(selfDelete.status).toBe(400)
    expect(bodyOf(selfDelete).error).toBe('不能删除自己的账号')
    expect(handleAccessRequest(deps, req({ method: 'DELETE', pathname: '/access/api/users/99999', cookie: adminCookie })).status).toBe(404)
    const del = handleAccessRequest(deps, req({ method: 'DELETE', pathname: `/access/api/users/${carol.id}`, cookie: adminCookie }))
    expect(del.status).toBe(200)
    expect(auditEvents.some(e => e.kind === 'access.user.delete' && e.account === 'carol')).toBe(true)
    expect(handleAccessRequest(deps, req({ method: 'DELETE', pathname: `/access/api/users/${carol.id}`, cookie: adminCookie })).status).toBe(404)
  })

  it('C1/m-4:删除成功精确调用 onUserDeleted({id,account});清理失败响应显式 cleanupFailed 且只落失败审计', () => {
    const carol = store.createUserWithSuffix({ account: 'carol2', password: 'password8' }).user
    const calls: Array<{ id: number; account: string }> = []
    const withCb: AccessDeps = {
      ...deps,
      onUserDeleted: (user: { id: number; account: string }) => { calls.push(user) },
    }
    const ok = handleAccessRequest(withCb, req({ method: 'DELETE', pathname: `/access/api/users/${carol.id}`, cookie: adminCookie }))
    expect(ok.status).toBe(200)
    expect(bodyOf(ok)).toEqual({ ok: true })
    expect(calls).toEqual([{ id: carol.id, account: 'carol2' }])

    const dave = store.createUserWithSuffix({ account: 'dave', password: 'password8' }).user
    auditEvents.length = 0
    const failing: AccessDeps = {
      ...deps,
      onUserDeleted: () => { throw new Error('令牌簿损坏') },
    }
    const reply = handleAccessRequest(failing, req({ method: 'DELETE', pathname: `/access/api/users/${dave.id}`, cookie: adminCookie }))
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toMatchObject({ ok: true, cleanupFailed: true })
    expect(String(bodyOf(reply).warning)).toContain('清理失败')
    // 响应不再只是干净 {ok:true};审计只有一条 ok:false(cleanup-failed),不写成功审计
    const deleteEvents = auditEvents.filter(e => e.kind === 'access.user.delete')
    expect(deleteEvents).toHaveLength(1)
    expect(deleteEvents[0]).toMatchObject({
      ok: false,
      account: 'dave',
      detail: { reason: 'cleanup-failed', cleanup: '令牌簿损坏' },
    })
    expect(bodyOf(reply).cleanupError).toBe('令牌簿损坏')
    expect(store.getUserById(dave.id)).toBeUndefined()

    // throw undefined 不能被 cleanupError !== undefined 误判成清理成功
    const erin = store.createUserWithSuffix({ account: 'erin', password: 'password8' }).user
    auditEvents.length = 0
    const throwUndef: AccessDeps = {
      ...deps,
      onUserDeleted: () => { throw undefined },
    }
    const undefReply = handleAccessRequest(throwUndef, req({ method: 'DELETE', pathname: `/access/api/users/${erin.id}`, cookie: adminCookie }))
    expect(undefReply.status).toBe(200)
    expect(bodyOf(undefReply)).toMatchObject({ ok: true, cleanupFailed: true, cleanupError: '非 Error 异常' })
    expect(auditEvents.filter(e => e.kind === 'access.user.delete')).toMatchObject([
      { ok: false, detail: { reason: 'cleanup-failed', cleanup: '非 Error 异常' } },
    ])
  })

  it('清理重试端点:admin-only、幂等重跑 onUserDeleted、失败仍显式告警并审计', () => {
    const frank = store.createUserWithSuffix({ account: 'frank', password: 'password8' }).user
    // 隔离③：cleanup-retry 仅允许对已删除账号执行，先正常删除 frank（无清理回调）。
    expect(handleAccessRequest(deps, req({
      method: 'DELETE', pathname: `/access/api/users/${frank.id}`, cookie: adminCookie,
    })).status).toBe(200)
    expect(store.getUserById(frank.id)).toBeUndefined()
    store.createUserWithSuffix({ account: 'bobretry', password: 'password8' })
    const bobCookie = login('bobretry', 'password8')
    let fail = true
    const calls: Array<{ id: number; account: string }> = []
    const retryDeps: AccessDeps = {
      ...deps,
      onUserDeleted: (user: { id: number; account: string }) => {
        calls.push(user)
        if (fail) throw new Error('技能目录只读')
      },
    }
    const body = (payload: unknown): Buffer => Buffer.from(JSON.stringify(payload))
    // 非 admin 拒绝
    expect(handleAccessRequest(retryDeps, req({
      method: 'POST', pathname: '/access/api/users/cleanup-retry', cookie: bobCookie, body: body({ id: frank.id, account: 'frank' }),
    })).status).toBe(403)
    // 参数非法 400
    expect(handleAccessRequest(retryDeps, req({
      method: 'POST', pathname: '/access/api/users/cleanup-retry', cookie: adminCookie, body: body({ id: 0, account: '' }),
    })).status).toBe(400)
    auditEvents.length = 0
    const failedReply = handleAccessRequest(retryDeps, req({
      method: 'POST', pathname: '/access/api/users/cleanup-retry', cookie: adminCookie, body: body({ id: frank.id, account: 'frank' }),
    }))
    expect(failedReply.status).toBe(200)
    expect(bodyOf(failedReply)).toMatchObject({ ok: true, cleanupFailed: true, cleanupError: '技能目录只读' })
    expect(auditEvents.filter(e => e.kind === 'access.user.delete').at(-1)).toMatchObject({
      kind: 'access.user.delete', account: 'frank', ok: false,
      detail: { reason: 'cleanup-failed', cleanup: '技能目录只读', retry: true },
    })
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'frank', ok: false,
      detail: {
        reason: 'cleanup-failed', retry: true, targetId: frank.id, error: '技能目录只读',
        cleanup: {
          removed: [], failed: [{ path: 'cleanup', reason: 'cleanup-failed', error: '技能目录只读' }],
          keptSharedPool: true, keptGlobalAttachments: true,
        },
      },
    })
    fail = false
    const okReply = handleAccessRequest(retryDeps, req({
      method: 'POST', pathname: '/access/api/users/cleanup-retry', cookie: adminCookie, body: body({ id: frank.id, account: 'frank' }),
    }))
    expect(okReply.status).toBe(200)
    expect(bodyOf(okReply)).toEqual({ ok: true })
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete', account: 'frank', ok: true,
      detail: {
        retry: true, targetId: frank.id,
        cleanup: { removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true },
      },
    })
    expect(calls).toEqual([
      { id: frank.id, account: 'frank' },
      { id: frank.id, account: 'frank' },
    ])
  })

  // ── WS-C(37 号 M-3):角色变更端点 + 建号 approver 档 + 审计 ─────────────────

  function setRole(id: number, role: string, cookie = adminCookie): AccessReply {
    return handleAccessRequest(deps, req({
      method: 'POST', pathname: `/access/api/users/${id}/role`, cookie,
      body: Buffer.from(JSON.stringify({ role })),
    }))
  }

  it('WS-C ①:admin 建号 role=approver → 201 + 响应 user.role=approver(JSON 字段)', () => {
    const reply = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      body: Buffer.from(JSON.stringify({ account: 'auditor', password: 'password8', role: 'approver' })),
    }))
    expect(reply.status).toBe(201)
    const body = bodyOf(reply) as { user: { account: string; role: string }; finalAccount: string }
    expect(body.user.role).toBe('approver')
    expect(body.user.account).toBe('auditor')
    expect(store.listUsers().find(u => u.account === 'auditor')?.role).toBe('approver')
  })

  it('WS-C ②:admin 经角色端点 user→approver→user 两向 200 + 响应体 JSON 断言', () => {
    const target = store.createUserWithSuffix({ account: 'flip', password: 'password8' }).user
    const grant = setRole(target.id, 'approver')
    expect(grant.status).toBe(200)
    expect((bodyOf(grant) as { user: { role: string } }).user.role).toBe('approver')
    expect(store.getUserById(target.id)?.role).toBe('approver')
    const revoke = setRole(target.id, 'user')
    expect(revoke.status).toBe(200)
    expect((bodyOf(revoke) as { user: { role: string } }).user.role).toBe('user')
    expect(store.getUserById(target.id)?.role).toBe('user')
  })

  it('WS-C ③:审计断言——access.user.role 事件 detail 含 target/from/to,account=操作者', () => {
    auditEvents.length = 0
    const target = store.createUserWithSuffix({ account: 'tracked', password: 'password8' }).user
    setRole(target.id, 'approver')
    const event = auditEvents.find(e => e.kind === 'access.user.role')
    expect(event).toBeDefined()
    expect(event?.account).toBe('Mr.Ma')
    expect(event?.detail).toEqual({ target: 'tracked', from: 'user', to: 'approver' })
  })

  it('WS-C ④:非法值 admin/root → 400(端点值域仅 approver/user);目标不存在 404', () => {
    const target = store.createUserWithSuffix({ account: 'victim', password: 'password8' }).user
    expect(setRole(target.id, 'admin').status).toBe(400)
    expect(setRole(target.id, 'root').status).toBe(400)
    expect(bodyOf(setRole(target.id, 'admin')).error).toBe('角色仅支持 approver/user')
    expect(setRole(99999, 'approver').status).toBe(404)
    expect(store.getUserById(target.id)?.role).toBe('user') // 非法请求零落库
  })

  it('WS-C ⑤:普通用户/审批人调端点 403(审批人无权分配角色)', () => {
    const target = store.createUserWithSuffix({ account: 'pawn', password: 'password8' }).user
    store.createUserWithSuffix({ account: 'plain', password: 'password8' })
    const plainCookie = login('plain', 'password8')
    expect(setRole(target.id, 'approver', plainCookie).status).toBe(403)
    store.setUserRole(store.listUsers().find(u => u.account === 'plain')!.id, 'approver')
    const approverCookie = login('plain', 'password8')
    expect(setRole(target.id, 'approver', approverCookie).status).toBe(403)
    expect(store.getUserById(target.id)?.role).toBe('user')
  })

  it('WS-C ⑥:admin 改自己角色 400(§7 缺口 10 自设护栏,fail-closed 待评审)', () => {
    const reply = setRole(adminId, 'approver')
    expect(reply.status).toBe(400)
    expect(bodyOf(reply).error).toBe('不能修改自己的角色')
    expect(store.getUserById(adminId)?.role).toBe('admin')
  })

  it('WS-C ⑥b:目标现为 admin → 400(§7 缺口 7:admin 变更仍走建号/删号,不在线换档)', () => {
    const other = store.createUserWithSuffix({ account: 'admin2', password: 'password8', role: 'admin' }).user
    const reply = setRole(other.id, 'user')
    expect(reply.status).toBe(400)
    expect(bodyOf(reply).error).toBe('管理员角色不可在线变更')
    expect(store.getUserById(other.id)?.role).toBe('admin')
  })

  it('删除用户后其会话即刻失效(uid 消失)', () => {
    const carol = store.createUserWithSuffix({ account: 'carol', password: 'password8' }).user
    const carolCookie = login('carol', 'password8')
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: carolCookie })).status).toBe(200)
    handleAccessRequest(deps, req({ method: 'DELETE', pathname: `/access/api/users/${carol.id}`, cookie: adminCookie }))
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: carolCookie })).status).toBe(401)
  })

  it('登出:清 cookie 跳 /login+审计', () => {
    const out = handleAccessRequest(deps, req({ method: 'POST', pathname: '/logout', cookie: adminCookie }))
    expect(out.status).toBe(302)
    expect(out.headers.find(([n]) => n === 'location')?.[1]).toBe('/login')
    expect(cookieOf(out)).toContain('Max-Age=0')
    expect(auditEvents.some(e => e.kind === 'access.logout')).toBe(true)
  })

  it('WP3.1 登出同时清除官方 dsh-auth-* cookie(仅名字匹配 43 字符,不误删其它 cookie)', () => {
    const official = `dsh-auth-${'A'.repeat(43)}`
    const lookalike = 'dsh-auth-short'
    const out = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/logout',
      cookie: `${adminCookie}; ${official}=signed-value; ${lookalike}=v; other=x`,
    }))
    const setCookies = out.headers.filter(([n]) => n === 'set-cookie').map(([, v]) => v)
    expect(setCookies).toHaveLength(2)
    expect(setCookies[0]).toContain('eterna_session=')
    expect(setCookies[1]).toContain(`${official}=;`)
    expect(setCookies[1]).toContain('Max-Age=0')
    expect(setCookies.some(v => v.includes(lookalike))).toBe(false)
  })

  it('页面门禁:匿名 /login 出登录页(no-store 响应头);/account 302 回应用;其余独立页 404', () => {
    const login = handleAccessRequest(deps, req({ pathname: '/login' }))
    expect(login.status).toBe(200)
    expect(login.headers.find(([n]) => n === 'cache-control')?.[1]).toBe('no-store')
    const account = handleAccessRequest(deps, req({ pathname: '/account' }))
    expect(account.status).toBe(302)
    expect(account.headers.find(([n]) => n === 'location')?.[1]).toBe('/')
    expect(handleAccessRequest(deps, req({ pathname: '/admin/users' })).status).toBe(404)
    expect(handleAccessRequest(deps, req({ pathname: '/manage' })).status).toBe(404)
  })

  it('未知路径 405/404', () => {
    expect(handleAccessRequest(deps, req({ method: 'PUT', pathname: '/login' })).status).toBe(405)
    expect(handleAccessRequest(deps, req({ pathname: '/nope' })).status).toBe(404)
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/unknown' })).status).toBe(404)
  })

  it('T2.3 删除:红线拒删;删除=移除标记+停用;enable 撤销删除恢复挂载', () => {
    const remove = (id: string): AccessReply => handleAccessRequest(deps, req({
      method: 'POST', pathname: `/access/api/plugins/${id}/remove`, cookie: adminCookie,
    }))
    expect(remove('eterna-governance').status).toBe(400)
    expect(remove('eterna-memory').status).toBe(200)
    expect(store.isPluginRemoved('eterna-memory')).toBe(true)
    expect(store.isPluginDisabled('eterna-memory')).toBe(true)
    const list = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/plugins', cookie: adminCookie }))) as { plugins: Array<{ id: string; removed: boolean; disabled: boolean }> }
    expect(list.plugins.find(p => p.id === 'eterna-memory')).toMatchObject({ removed: true, disabled: true })
    // enable 撤销删除
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/plugins/eterna-memory/enable', cookie: adminCookie })).status).toBe(200)
    expect(store.isPluginRemoved('eterna-memory')).toBe(false)
    expect(store.isPluginDisabled('eterna-memory')).toBe(false)
  })

  it('T2.3/T6.2 插件启停:非 admin 写 403、读 200;红线拒停;停用持久化到 disabled-plugins.json', () => {
    const toggle = (id: string, action: string): AccessReply => handleAccessRequest(deps, req({
      method: 'POST', pathname: `/access/api/plugins/${id}/${action}`, cookie: adminCookie,
    }))
    store.createUserWithSuffix({ account: 'frank', password: 'password8' })
    const frankCookie = login('frank', 'password8')
    // T6.2:清单登录即可读(非 admin 也要看到只读列表);写端点仍 admin 强制
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/plugins', cookie: frankCookie })).status).toBe(200)
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/plugins/eterna-memory/disable', cookie: frankCookie })).status).toBe(403)
    expect(handleAccessRequest(deps, req({ method: 'POST', pathname: '/access/api/plugins/eterna-memory/remove', cookie: frankCookie })).status).toBe(403)
    expect(toggle('eterna-governance', 'disable').status).toBe(400)
    expect(toggle('eterna-memory', 'disable').status).toBe(200)
    expect(store.isPluginDisabled('eterna-memory')).toBe(true)
    expect(toggle('eterna-memory', 'enable').status).toBe(200)
    expect(store.isPluginDisabled('eterna-memory')).toBe(false)
    const list = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/plugins', cookie: adminCookie }))) as { plugins: Array<{ id: string; redLine: boolean }> }
    expect(list.plugins.find(p => p.id === 'eterna-audit')?.redLine).toBe(true)
    expect(list.plugins.find(p => p.id === 'eterna-memory')?.redLine).toBe(false)
  })

  it('clientIp:XFF 首值优先;数组形态;缺省 local', () => {
    expect(clientIp('203.0.113.9, 10.0.0.1')).toBe('203.0.113.9')
    expect(clientIp(['198.51.100.7'])).toBe('198.51.100.7')
    expect(clientIp(undefined)).toBe('local')
  })
})

/**
 * 恒灵插件目录完整性(2026-12-01):卡片元数据 / 详细介绍的键集必须与启停登记册
 * 逐项相等。
 *
 * 缺陷回顾:PLUGIN_META 曾只登记 13 项而登记册有 19 项,缺的 6 项在「恒灵插件」
 * 页签画成空图标块、说明退回 `eterna-*` 技术 id(用户截图实证)。当时没有任何护栏
 * ——新增插件只改 routes.ts 就静默上线。本测试把「新增插件必须同时补卡片与详情」
 * 变成 CI 硬约束,并逐项断言展示字段非空(空串同样是退化)。
 */
describe('恒灵插件目录完整性(PLUGIN_META / PLUGIN_DETAILS ≡ 启停登记册)', () => {
  /** 登记册全集 = 红线 ∪ 可停用。 */
  const registry = [...RED_LINE_PLUGINS, ...TOGGLEABLE_PLUGINS.map(p => p.id)]

  it('PLUGIN_META 键集与登记册逐项相等(不多不少)', () => {
    expect(Object.keys(PLUGIN_META).sort()).toStrictEqual([...registry].sort())
  })

  it('PLUGIN_DETAILS 键集与 PLUGIN_META 相等(卡片有元数据 ⇒ 详情有正文)', () => {
    expect(Object.keys(PLUGIN_DETAILS).sort()).toStrictEqual(Object.keys(PLUGIN_META).sort())
  })

  it('每一项的 title / desc / detail 三段都非空且是中文', () => {
    for (const { id, label } of TOGGLEABLE_PLUGINS) {
      const meta = PLUGIN_META[id]
      expect(meta, `${id} 缺 PLUGIN_META(卡片会画空图标块)`).toBeDefined()
      expect(meta?.title.trim(), `${id} title 为空`).not.toBe('')
      expect(meta?.desc.trim(), `${id} desc 为空`).not.toBe('')
      // 卡片标题必须与登记册 label 同源同义(相等或包含)——真正的退化是退回
      // `eterna-*` 技术 id,那两种情况都不满足。允许包含是因为个别插件登记册用
      // 短名(侧栏入口「任务」)、卡片用产品全名(「任务看板」),两者都对。
      expect(
        meta?.title === label || (meta?.title.includes(label) ?? false) || label.includes(meta?.title ?? '\u0000'),
        `${id} 的卡片标题「${meta?.title ?? ''}」与登记册 label「${label}」无关`,
      ).toBe(true)
      const detail = PLUGIN_DETAILS[id]
      expect(detail?.summary.trim(), `${id} 缺详情 summary`).not.toBe('')
      expect(detail?.where.trim(), `${id} 缺详情 where`).not.toBe('')
      // 中文护栏:一段里至少有一个汉字,防止把英文上游描述直接搬进来。
      expect(/[\u4E00-\u9FFF]/u.test(`${meta?.title}${meta?.desc}${detail?.summary}`), `${id} 展示文案不含中文`).toBe(true)
    }
    // 红线插件同样要有明确交代(为何不可停用),不是留空。
    for (const id of RED_LINE_PLUGINS) {
      const meta = PLUGIN_META[id]
      expect(meta, `${id} 缺 PLUGIN_META`).toBeDefined()
      expect(PLUGIN_DETAILS[id]?.disabled?.trim(), `${id} 是红线插件,必须写明不可停用的原因`).not.toBe('')
    }
  })
})

describe('T1.2 生产挂载 id 三处交叉钉住(ps-v2)', () => {
  it('eterna-prompt-studio:启停登记 ≡ 生产档 patch insert 行 ≡ 客户端 factory 注册 id——任一改动即红', () => {
    const rowId = 'eterna-prompt-studio'
    const pkgName = '@eterna/prompt-studio'
    // ① 启停登记(TOGGLEABLE_PLUGINS,本包源;admin 停用→entrypoint 渲染裁剪本行)
    expect(TOGGLEABLE_PLUGINS.some(p => p.id === rowId)).toBe(true)
    // ② 生产档 patch insert 行(profiles/eterna-web;真 boot 判据=scripts/verify-eterna-web.mjs)
    const prodPatch = readFileSync(join(import.meta.dirname, '..', '..', '..', 'profiles', 'eterna-web', 'cordis.patch.yml'), 'utf8')
    expect(prodPatch).toMatch(new RegExp(`- id: ${rowId}\\s*\\n\\s+name: '${pkgName}'`))
    // ③ 客户端 factory 注册 id(build-client.mjs 的 wrapper id——t7-ui-check.mjs combo
    //    断言 `id: "@eterna/prompt-studio"` 的源;读构建脚本而非产物,免 build 依赖)
    const buildScript = readFileSync(join(import.meta.dirname, '..', '..', 'prompt-studio', 'scripts', 'build-client.mjs'), 'utf8')
    expect(buildScript).toContain(`id: "${pkgName}"`)
  })

  it('eterna-attachments:启停登记 ≡ 生产档/部署模板 patch insert 行 ≡ factory 注册 id——任一改动即红', () => {
    const rowId = 'eterna-attachments'
    const pkgName = '@eterna/attachments'
    // ① 启停登记(TOGGLEABLE_PLUGINS)
    expect(TOGGLEABLE_PLUGINS.some(p => p.id === rowId)).toBe(true)
    // ② 生产档 patch insert 行(profiles/eterna-web)与 docker 部署模板行
    //   (docker/profile/cordis.patch.yml.template——entrypoint 第 2 步渲染的生产 patch 源)
    const prodPatch = readFileSync(join(import.meta.dirname, '..', '..', '..', 'profiles', 'eterna-web', 'cordis.patch.yml'), 'utf8')
    expect(prodPatch).toMatch(new RegExp(`- id: ${rowId}\\s*\\n\\s+name: '${pkgName}'`))
    const deployTemplate = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docker', 'profile', 'cordis.patch.yml.template'), 'utf8')
    expect(deployTemplate).toMatch(new RegExp(`- id: ${rowId}\\s*\\n\\s+name: '${pkgName}'`))
    // ③ 客户端 factory 注册 id(build-client.mjs 的 wrapper id;verify-eterna-web.mjs
    //    花名册断言 `id: "@eterna/attachments"` 的源)
    const buildScript = readFileSync(join(import.meta.dirname, '..', '..', 'attachments', 'scripts', 'build-client.mjs'), 'utf8')
    expect(buildScript).toContain(`id: "${pkgName}"`)
  })

  it('eterna-knowledge:启停登记 ≡ 四档 patch 行(id 不变) ≡ @eterna/knowledge-admin 单宿主(融合后)', () => {
    const rowId = 'eterna-knowledge'
    const pkgName = '@eterna/knowledge-admin'
    // ① 启停登记(TOGGLEABLE_PLUGINS;label 仍是「知识底座」)
    expect(TOGGLEABLE_PLUGINS.some(p => p.id === rowId && p.label === '知识底座')).toBe(true)
    // ② 生产档 profile + 部署模板(base/super/embed)
    for (const file of [
      ['profiles', 'eterna-web', 'cordis.patch.yml'],
      ['profiles', 'eterna-super', 'cordis.patch.yml'],
      ['docker', 'profile', 'cordis.patch.yml.template'],
      ['docker', 'profile', 'cordis.super.patch.yml.template'],
    ]) {
      const text = readFileSync(join(import.meta.dirname, '..', '..', '..', ...file), 'utf8')
      expect(text, file.join('/')).toMatch(new RegExp(`- id: ${rowId}\\s*\\n\\s+name: '${pkgName}'`))
    }
    // ③ 包面:name/客户端半边声明/parse 型导出(host 侧 Node type-stripping 直读 src)
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'knowledge-admin', 'package.json'), 'utf8')) as {
      name?: string
      exports?: Record<string, string>
      dsh?: { client?: { platform?: string }; bundle?: unknown }
    }
    expect(pkg.name).toBe(pkgName)
    expect(pkg.exports?.['./client']).toBe('./lib/client.js')
    expect(pkg.dsh?.client?.platform).toBe('web')
    // 融合后不再以 bundle 安装(避免与 baked row 双 Loader source)
    expect(pkg.dsh?.bundle).toBeUndefined()
  })
})

// ── 个人/共享 UI 插件接入端点(2026-11-30)────────────────────────────────────

describe('access 路由:个人 UI 插件清单/工件/数据面', () => {
  let dir: string
  let store: UserStore
  let deps: AccessDeps
  let cookie: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-tenant-ui-'))
    store = new UserStore(join(dir, 'users.db'))
    store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' })
    const session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    const base: AccessDeps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(300, 60_000),
      audit: () => {},
      bridgeHome: () => 'http://app.local/?token=bridge-token',
      dataDir: dir,
      provisionWorkspace: async () => {},
    }
    deps = base
    const loginReply = handleAccessRequest(deps, {
      method: 'POST', pathname: '/login', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'Mr.Ma', password: 'Test-only-pass-9' })),
    })
    cookie = loginReply.headers.find(([name]) => name === 'set-cookie')?.[1] ?? ''
    expect(cookie).not.toBe('')
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const get = (pathname: string, query?: string, withCookie = true): AccessReply => handleAccessRequest(deps, {
    method: 'GET', pathname, query, cookie: withCookie ? cookie : undefined, origin: undefined,
    host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined,
  })

  it('GET 清单:未登录 401;装配面缺席=空表;装配后下行条目', () => {
    expect(get('/access/api/my-plugins/ui', undefined, false).status).toBe(401)
    const empty = get('/access/api/my-plugins/ui')
    expect(empty.status).toBe(200)
    expect(JSON.parse(empty.body as string)).toEqual({ items: [] })

    deps = {
      ...deps,
      tenantPlugins: {
        list: () => [{
          pluginId: 'user:Mr.Ma:ui', moduleId: 'eterna-tenant/user:Mr.Ma:ui', label: 'ui',
          rev: 'abcdefabcdef', url: '/access/api/my-plugins/client.js?plugin=x&rev=y', shared: false,
        }],
        bundle: () => ({ ok: false, status: 404 }),
        http: async () => ({ ok: true, value: null }),
      },
    }
    const listed = get('/access/api/my-plugins/ui')
    expect(listed.status).toBe(200)
    expect((JSON.parse(listed.body as string) as { items: unknown[] }).items).toHaveLength(1)
    expect(listed.headers).toContainEqual(['cache-control', 'no-store'])
  })

  it('GET 客户端工件:未登录 401 / 缺参 400 / 归属失败 404 / 成功带 nosniff+no-store', () => {
    expect(get('/access/api/my-plugins/client.js', 'plugin=x', false).status).toBe(401)
    expect(get('/access/api/my-plugins/client.js', undefined).status).toBe(400)
    const noFace = get('/access/api/my-plugins/client.js', 'plugin=x')
    expect(noFace.status).toBe(404)

    deps = {
      ...deps,
      tenantPlugins: {
        list: () => [],
        bundle: (pluginId: string) => (pluginId === 'user:Mr.Ma:ok'
          ? { ok: true, body: 'window.__ModuleLoader__.load({ id: "x", factory: () => ({}) })' }
          : { ok: false, status: 404 }),
        http: async () => ({ ok: true, value: null }),
      },
    }
    expect(get('/access/api/my-plugins/client.js', 'plugin=nope').status).toBe(404)
    const ok = get('/access/api/my-plugins/client.js', 'plugin=user%3AMr.Ma%3Aok')
    expect(ok.status).toBe(200)
    expect(ok.headers).toContainEqual(['content-type', 'text/javascript; charset=utf-8'])
    expect(ok.headers).toContainEqual(['cache-control', 'no-store'])
    expect(ok.headers).toContainEqual(['x-content-type-options', 'nosniff'])
    expect(ok.headers).toContainEqual(['cross-origin-resource-policy', 'same-origin'])
    expect(ok.body).toContain('__ModuleLoader__')
  })

  it('POST 数据面:同源/登录/参数校验与结果映射', async () => {
    const post = (body: unknown, origin: string | undefined = 'http://localhost:3210'): Promise<AccessReply> =>
      handleTenantPluginHttpRequest(deps, {
        method: 'POST', pathname: '/access/api/my-plugins/http', cookie, origin,
        host: 'localhost:3210', xff: undefined, contentType: 'application/json',
        body: Buffer.from(JSON.stringify(body)),
      })

    // 跨源拒绝(CSRF 闸)
    expect((await post({ plugin: 'p', path: 'items' }, 'http://evil.example')).status).toBe(403)
    // 功能缺席
    expect((await post({ plugin: 'p', path: 'items' })).status).toBe(404)

    deps = {
      ...deps,
      tenantPlugins: {
        list: () => [],
        bundle: () => ({ ok: false, status: 404 }),
        http: async (_pluginId, path) => (path === 'boom'
          ? { ok: false, code: 'tenant/internal', message: 'kaboom' }
          : path === 'denied'
            ? { ok: false, code: 'tenant/denied', message: 'no' }
            : path === 'missing'
              ? { ok: false, code: 'tenant/not-found', message: '插件未装载' }
              : { ok: true, value: { echo: path } }),
      },
    }
    expect((await post({ plugin: 'p' })).status).toBe(400)
    const ok = await post({ plugin: 'p', path: 'items' })
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body as string)).toEqual({ ok: true, value: { echo: 'items' } })
    expect((await post({ plugin: 'p', path: 'missing' })).status).toBe(404)
    expect((await post({ plugin: 'p', path: 'denied' })).status).toBe(403)
    const boom = await post({ plugin: 'p', path: 'boom' })
    expect(boom.status).toBe(500)
    expect(JSON.parse(boom.body as string)).toMatchObject({ ok: false, error: 'kaboom' })
  })
})
