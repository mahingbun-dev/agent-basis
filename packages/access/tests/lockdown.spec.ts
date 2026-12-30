/**
 * 临时止血(2026-12-30 负责人临时处置;设计文档 85):
 * 配置解析/解析结果 + 会话服务端拒绝 + 登录/注册/删除最后可信账号路由行为。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { type AccessReply, type AccessRequest } from '../src/http.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { LOCKDOWN_SWITCH_ENV, LOCKDOWN_TRUSTED_ENV, parseLockdownEnv, resolveLockdown, type ActiveLockdown } from '../src/lockdown.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'

const SWITCH = LOCKDOWN_SWITCH_ENV
const LIST = LOCKDOWN_TRUSTED_ENV

describe('临时止血:parseLockdownEnv / resolveLockdown', () => {
  it('关闭:未设/空/0 通过且忽略名单;名单非空给 warning', () => {
    expect(parseLockdownEnv({})).toEqual({ ok: true, enabled: false })
    expect(parseLockdownEnv({ [SWITCH]: '' })).toEqual({ ok: true, enabled: false })
    expect(parseLockdownEnv({ [SWITCH]: '0' })).toEqual({ ok: true, enabled: false })
    expect(parseLockdownEnv({ [SWITCH]: ' 0 ' })).toEqual({ ok: true, enabled: false })
    const warned = parseLockdownEnv({ [SWITCH]: '0', [LIST]: 'alice' })
    expect(warned).toMatchObject({ ok: true, enabled: false })
    expect((warned as { warning?: string }).warning).toMatch(/忽略/)
    expect(parseLockdownEnv({ [SWITCH]: '', [LIST]: '   ' })).toEqual({ ok: true, enabled: false })
  })

  it('开关非法值拒绝(防「没打开却以为打开」)', () => {
    for (const value of ['true', 'false', 'yes', 'on', '2', '01', '1 0', 't']) {
      const parsed = parseLockdownEnv({ [SWITCH]: value, [LIST]: 'alice' })
      expect(parsed.ok, value).toBe(false)
      expect(parsed.enabled, value).toBe(false)
      expect((parsed as { error: string }).error).toContain(SWITCH)
    }
  })

  it('开启:名单为空/空项/非法账号名/重复拒绝;合法名单 trim 后去重保留顺序', () => {
    for (const extra of [
      {},
      { [LIST]: '' },
      { [LIST]: '   ' },
      { [LIST]: 'alice,' },
      { [LIST]: ',alice' },
      { [LIST]: 'alice,,bob' },
      { [LIST]: 'a' },
      { [LIST]: '.hidden' },
      { [LIST]: '-dash' },
      { [LIST]: '_under' },
      { [LIST]: '..' },
      { [LIST]: 'bad account' },
      { [LIST]: 'bad/account' },
      { [LIST]: 'bad@account' },
      { [LIST]: 'a'.repeat(33) },
      { [LIST]: 'alice,alice' },
    ]) {
      const parsed = parseLockdownEnv({ [SWITCH]: '1', ...extra })
      expect(parsed.ok, JSON.stringify(extra)).toBe(false)
      expect(parsed.enabled).toBe(true)
    }
    const ok = parseLockdownEnv({ [SWITCH]: ' 1 ', [LIST]: ' alice , bob ' })
    expect(ok).toEqual({ ok: true, enabled: true, trustedAccounts: ['alice', 'bob'] })
    // n-2 ACCOUNT_RE 边界:2 字符、中间双点、32 字符合法
    const boundary = parseLockdownEnv({ [SWITCH]: '1', [LIST]: 'ab,a..b,' + 'a'.repeat(32) })
    expect(boundary).toEqual({ ok: true, enabled: true, trustedAccounts: ['ab', 'a..b', 'a'.repeat(32)] })
  })

  it('resolveLockdown:关闭返回 undefined;开启校验账号存在;成功构造集合与判定函数', () => {
    const closed = resolveLockdown({ ok: true, enabled: false }, () => undefined)
    expect(closed).toEqual({ ok: true, lockdown: undefined })
    const disabled = resolveLockdown({ ok: false, enabled: false, error: 'bad' }, () => undefined)
    expect(disabled).toEqual({ ok: false, error: 'bad' })
    const missing = resolveLockdown(
      { ok: true, enabled: true, trustedAccounts: ['alice', 'ghost'] },
      account => (account === 'alice' ? 7 : undefined),
    )
    expect(missing.ok).toBe(false)
    expect((missing as { error: string }).error).toContain('ghost')
    expect((missing as { error: string }).error).not.toContain('alice')
    const ok = resolveLockdown(
      { ok: true, enabled: true, trustedAccounts: ['alice', 'bob'] },
      account => (account === 'alice' ? 7 : account === 'bob' ? 9 : undefined),
    )
    if (!ok.ok || ok.lockdown === undefined) throw new Error('expected active lockdown')
    const active: ActiveLockdown = ok.lockdown
    expect(active.enabled).toBe(true)
    expect(active.isTrustedAccount('alice')).toBe(true)
    expect(active.isTrustedAccount('ghost')).toBe(false)
    expect(active.isTrustedUserId(9)).toBe(true)
    expect(active.isTrustedUserId(8)).toBe(false)
  })
})

describe('临时止血:SessionService 服务端拒绝非可信账号已有会话', () => {
  const SECRET = Buffer.from('test-secret-test-secret-test-s')
  it('isUserIdAllowed 拒绝 verify/resolveUser;允许时正常;缺席不限制', () => {
    const issuer = new SessionService(SECRET)
    const aliceToken = issuer.issue({ userId: 1, passwordVersion: 1 })
    const bobToken = issuer.issue({ userId: 2, passwordVersion: 1 })
    const filtered = new SessionService(SECRET, { isUserIdAllowed: id => id === 1 })
    expect(filtered.verify(aliceToken)).toMatchObject({ userId: 1 })
    expect(filtered.verify(bobToken)).toBeUndefined()
    expect(filtered.resolveUser(`eterna_session=${aliceToken}`)).toMatchObject({ userId: 1 })
    expect(filtered.resolveUser(`eterna_session=${bobToken}`)).toBeUndefined()
    const open = new SessionService(SECRET)
    expect(open.verify(bobToken)).toMatchObject({ userId: 2 })
  })
})

describe('临时止血:登录/注册/删除账号路由', () => {
  let dir: string
  let store: UserStore
  let auditEvents: AccessAuditEvent[]
  let now: number
  let provisioned: Array<{ readonly id: number; readonly account: string }>
  let admin: { user: { id: number; account: string; passwordVersion: number } }
  let alice: { user: { id: number; account: string; passwordVersion: number } }
  let bob: { user: { id: number; account: string; passwordVersion: number } }
  let session: SessionService
  let activeLockdown: ActiveLockdown

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-lockdown-routes-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    provisioned = []
    now = 1_000_000
    admin = store.createUserWithSuffix({ account: 'rootadmin', password: 'Test-only-pass-9', role: 'admin' })
    alice = store.createUserWithSuffix({ account: 'alice', password: 'Test-only-pass-9' })
    bob = store.createUserWithSuffix({ account: 'bob', password: 'Test-only-pass-9' })
    const resolved = resolveLockdown(
      { ok: true, enabled: true, trustedAccounts: ['rootadmin', 'alice'] },
      account => store.userIdByAccount(account),
    )
    if (!resolved.ok || resolved.lockdown === undefined) throw new Error('lockdown fixture failed')
    activeLockdown = resolved.lockdown
    const secret = Buffer.from('test-secret-test-secret-test-s')
    session = new SessionService(secret, {
      isUserIdAllowed: userId => activeLockdown.isTrustedUserId(userId),
    })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function makeDeps(overrides: Partial<AccessDeps> = {}): AccessDeps {
    return {
      store,
      session,
      loginWindow: new SlidingWindow(50, 60_000, () => now),
      globalWindow: new SlidingWindow(200, 60_000, () => now),
      audit: event => auditEvents.push(event),
      bridgeHome: () => 'http://app.local/?token=bridge-token',
      dataDir: dir,
      provisionWorkspace: async (user) => { provisioned.push(user) },
      lockdown: activeLockdown,
      ...overrides,
    }
  }

  function req(overrides: Partial<AccessRequest>): AccessRequest {
    return {
      method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
    }
  }

  function cookieFor(user: { id: number; passwordVersion: number }): string {
    return `eterna_session=${session.issue({ userId: user.id, passwordVersion: user.passwordVersion })}`
  }

  function jsonBody(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }

  function postLogin(account: string, password: string): AccessReply {
    return handleAccessRequest(makeDeps(), req({
      method: 'POST',
      pathname: '/login',
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account, password })),
    }))
  }

  it('非可信账号登录被拒绝 403 + 审计,不签发 cookie、不开通工作区', async () => {
    auditEvents.length = 0
    provisioned = []
    const reply = postLogin('bob', 'Test-only-pass-9')
    expect(reply.status).toBe(403)
    expect(jsonBody(reply).error).toBe('当前仅允许可信账号登录，请联系管理员')
    expect(reply.headers.find(([name]) => name === 'set-cookie')).toBeUndefined()
    await Promise.resolve()
    expect(provisioned).toEqual([])
    const event = auditEvents.find(e => e.kind === 'access.login' && e.ok === false)
    expect(event).toMatchObject({ account: 'bob', detail: { reason: 'lockdown-untrusted' } })
    // 不泄漏存在性:密码错误仍 401 统一话术
    expect(postLogin('bob', 'wrong-password').status).toBe(401)
  })

  it('可信账号登录正常 200 + 签发 cookie + 审计 ok', () => {
    auditEvents.length = 0
    const reply = postLogin('alice', 'Test-only-pass-9')
    expect(reply.status).toBe(200)
    expect(reply.headers.find(([name]) => name === 'set-cookie')?.[1]).toContain('HttpOnly')
    expect(auditEvents.some(e => e.kind === 'access.login' && e.ok === true && e.account === 'alice')).toBe(true)
  })

  it('已有登录状态(旧 cookie):非可信账号服务端拒绝 401;可信账号正常', () => {
    const deps = makeDeps()
    // bob 的 cookie 由同一密钥签发(模拟措施上线前的既有登录态)
    const bobCookie = cookieFor(bob.user)
    const bobReply = handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: bobCookie }))
    expect(bobReply.status).toBe(401)
    const aliceReply = handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: cookieFor(alice.user) }))
    expect(aliceReply.status).toBe(200)
  })

  it('关闭新账号注册:admin 创建账号 403 + 审计,不建号;非 admin 仍先 403 权限', () => {
    auditEvents.length = 0
    const deps = makeDeps()
    const create = handleAccessRequest(deps, req({
      method: 'POST',
      pathname: '/access/api/users',
      cookie: cookieFor(admin.user),
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'newbie', password: 'password8' })),
    }))
    expect(create.status).toBe(403)
    expect(jsonBody(create).error).toBe('当前已暂停新账号注册，请联系管理员')
    expect(store.userIdByAccount('newbie')).toBeUndefined()
    expect(auditEvents.find(e => e.kind === 'access.user.add' && e.ok === false)).toMatchObject({
      account: 'rootadmin',
      detail: { reason: 'lockdown-registration-closed' },
    })
    const nonAdmin = handleAccessRequest(deps, req({
      method: 'POST',
      pathname: '/access/api/users',
      cookie: cookieFor(alice.user),
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'newbie2', password: 'password8' })),
    }))
    expect(nonAdmin.status).toBe(403)
    expect(jsonBody(nonAdmin).error).toBe('需要管理员权限')
    expect(store.userIdByAccount('newbie2')).toBeUndefined()
  })

  it('开启期间可信名单内账号一律不可删(不论是否最后一位);自删先于名单拦截;非可信账号可删', () => {
    auditEvents.length = 0
    const onUserDeleted = vi.fn()
    const deps = makeDeps({ onUserDeleted })
    const message = '该账号在可信名单中，请先从 ETERNA_TRUSTED_ACCOUNTS 移除并重启后再删除'
    // 非最后一位可信账号 alice 同样被拒(否则重启预检会因名单账号缺失 FATAL 锁死)
    const delAlice = handleAccessRequest(deps, req({
      method: 'DELETE',
      pathname: `/access/api/users/${alice.user.id}`,
      cookie: cookieFor(admin.user),
    }))
    expect(delAlice.status).toBe(400)
    expect(jsonBody(delAlice).error).toBe(message)
    expect(store.getUserById(alice.user.id)).toBeDefined()
    expect(auditEvents.find(e => e.kind === 'access.user.delete' && e.ok === false)).toMatchObject({
      account: 'alice',
      detail: { reason: 'lockdown-trusted-account' },
    })
    // 可信管理员删自己:n-1 自删守卫先命中,返回「不能删除自己的账号」而不是无效的名单指引
    const delAdmin = handleAccessRequest(deps, req({
      method: 'DELETE',
      pathname: `/access/api/users/${admin.user.id}`,
      cookie: cookieFor(admin.user),
    }))
    expect(delAdmin.status).toBe(400)
    expect(jsonBody(delAdmin).error).toBe('不能删除自己的账号')
    expect(store.getUserById(admin.user.id)).toBeDefined()
    // 被拒的两次删除都不得触发清理回调(否则会误删令牌/技能)
    expect(onUserDeleted).not.toHaveBeenCalled()
    // 非可信账号可删
    const delBob = handleAccessRequest(deps, req({
      method: 'DELETE',
      pathname: `/access/api/users/${bob.user.id}`,
      cookie: cookieFor(admin.user),
    }))
    expect(delBob.status).toBe(200)
    expect(store.getUserById(bob.user.id)).toBeUndefined()
    expect(onUserDeleted).toHaveBeenCalledTimes(1)
    expect(onUserDeleted).toHaveBeenCalledWith({ id: bob.user.id, account: 'bob' })
  })

  it('措施关闭(lockdown 缺席):登录/创建/删除行为与历史一致', () => {
    const openSession = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    const deps = makeDeps({ session: openSession, lockdown: undefined })
    const bobLogin = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'bob', password: 'Test-only-pass-9' })),
    }))
    expect(bobLogin.status).toBe(200)
    const bobCookie = `eterna_session=${openSession.issue({ userId: bob.user.id, passwordVersion: bob.user.passwordVersion })}`
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/me', cookie: bobCookie })).status).toBe(200)
    const adminCookie = `eterna_session=${openSession.issue({ userId: admin.user.id, passwordVersion: admin.user.passwordVersion })}`
    const create = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/access/api/users', cookie: adminCookie,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'newbie', password: 'password8' })),
    }))
    expect(create.status).toBe(201)
    const newbieId = store.userIdByAccount('newbie')
    expect(newbieId).toBeDefined()
    const delAlice = handleAccessRequest(deps, req({
      method: 'DELETE', pathname: `/access/api/users/${alice.user.id}`, cookie: adminCookie,
    }))
    expect(delAlice.status).toBe(200)
  })
})
