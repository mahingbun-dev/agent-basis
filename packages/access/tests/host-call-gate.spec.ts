/**
 * B-1:present.open / changes.open 调用方身份注入门(host-call-gate)单测。
 *
 * 覆盖:非目标路径直通;未登录/密码版本失效/用户缺失 401;非法账号名/隔离账号 403;
 * 缺 sessionId 400;他人会话 404;本人会话放行并在 ALS 中携带 caller,next 完成即清空;
 * installHostCallGate 以 prepend 注册 connection/request,host 缺面/抛错返回 undefined。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { activeHostCaller } from '../src/attachment-guard.ts'
import {
  HOST_CALLER_FETCH_ROUTES,
  createHostCallGate,
  installHostCallGate,
  type HostCallEventHost,
  type HostCallGateListener,
  type HostCallGateRequest,
  type HostCallGateResponse,
} from '../src/host-call-gate.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'

class FakeResponse implements HostCallGateResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ''
  writableEnded = false
  private listeners: Array<() => void> = []

  writeHead(status: number, headers?: Record<string, string>): void {
    this.status = status
    this.headers = headers ?? {}
  }
  end(chunk?: unknown): void {
    this.body += chunk === undefined ? '' : typeof chunk === 'string' ? chunk : '[binary]'
    this.writableEnded = true
    for (const listener of this.listeners.splice(0)) listener()
  }
  once(_event: 'finish' | 'close', listener: () => void): void {
    this.listeners.push(listener)
  }
}

function fakeRequest(url: string, cookie?: string): HostCallGateRequest & { destroyed: number } {
  const request = {
    url,
    method: 'GET',
    headers: cookie === undefined ? {} : { cookie },
    destroyed: 0,
    destroy(): void { request.destroyed += 1 },
  }
  return request
}

describe('B-1 host-call-gate', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let audits: AccessAuditEvent[]
  let bobId: number
  let aliceId: number
  let guestId: number
  let bobCookie: string
  let guestCookie: string
  let quarantined: Set<string>

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  const gate = (): HostCallGateListener => createHostCallGate({
    store,
    session,
    isAccountQuarantined: account => quarantined.has(account),
    audit: (event) => { audits.push(event) },
  }).listener

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-host-gate-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('host-gate-secret-host-gate-000'))
    audits = []
    quarantined = new Set()
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    guestId = store.createUserWithSuffix({ account: 'guest', password: 'password8' }).user.id
    store.recordSession('s-bob', bobId, null)
    store.recordSession('s-alice', aliceId, null)
    bobCookie = cookieOf(bobId)
    guestCookie = cookieOf(guestId)
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('非目标路径直接 next(),不审计', async () => {
    const response = new FakeResponse()
    let nexted = 0
    await gate()(fakeRequest('/api/session/list', bobCookie), response, async () => { nexted += 1 })
    expect(nexted).toBe(1)
    expect(response.status).toBe(0)
    expect(audits).toEqual([])
  })

  it('未登录 / 密码版本失效 / 用户缺失 / 仅官方无产品 cookie → 401 no-store + 审计', async () => {
    const listener = gate()
    // 未登录
    let response = new FakeResponse()
    const request = fakeRequest('/api/present.open?sessionId=s-bob&seq=1&index=0')
    await listener(request, response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(401)
    expect(response.body).toBe('unauthorized')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(request.destroyed).toBe(1)
    expect(audits.at(-1)).toMatchObject({ kind: 'access.host-call', ok: false, detail: { route: '/api/present.open', reason: 'unauthenticated' } })

    // 密码版本失效(改密后旧 cookie)
    store.setPassword(bobId, 'password8', 'newpassword9')
    response = new FakeResponse()
    await listener(fakeRequest('/api/present.open?sessionId=s-bob', bobCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(401)
    expect(audits.at(-1)).toMatchObject({ ok: false, detail: { route: '/api/present.open', reason: 'session-invalid' } })
    bobCookie = cookieOf(bobId)

    // 用户已删
    store.createUserWithSuffix({ account: 'ghost', password: 'password8' })
    const ghost = store.listUsers().find(user => user.account === 'ghost')
    if (ghost === undefined) throw new Error('ghost missing')
    store.recordSession('s-ghost', ghost.id, null)
    const ghostCookie = cookieOf(ghost.id)
    store.deleteUser(ghost.id, aliceId)
    response = new FakeResponse()
    await listener(fakeRequest('/api/changes.open?sessionId=s-ghost', ghostCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(401)
    expect(audits.at(-1)).toMatchObject({ ok: false, detail: { route: '/api/changes.open' } })
  })

  it('非法账号名 / 隔离账号 → 403 + 审计(不 next)', async () => {
    const listener = gate()
    // 存量非法账号名(旧规则合法的 ..)
    const legacy = store.createUserWithSuffix({ account: 'legacy', password: 'password8' }).user
    const db = new DatabaseSync(join(dir, 'users.db'))
    try {
      db.prepare('UPDATE users SET account = ? WHERE id = ?').run('..', legacy.id)
    } finally {
      db.close()
    }
    store.recordSession('s-legacy', legacy.id, null)
    const legacyCookie = cookieOf(legacy.id)
    let response = new FakeResponse()
    await listener(fakeRequest('/api/present.open?sessionId=s-legacy', legacyCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(403)
    expect(response.body).toBe('forbidden')
    expect(audits.at(-1)).toMatchObject({
      kind: 'access.host-call', ok: false, detail: { route: '/api/present.open', reason: 'invalid-account-name', account: '..' },
    })

    // 隔离账号
    quarantined.add('guest')
    response = new FakeResponse()
    await listener(fakeRequest('/api/changes.open?sessionId=s-bob', guestCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(403)
    expect(audits.at(-1)).toMatchObject({
      kind: 'access.host-call', ok: false, detail: { route: '/api/changes.open', reason: 'quarantined', account: 'guest' },
    })
  })

  it('缺/重复 sessionId → 400;他人/未登记会话 → 404', async () => {
    const listener = gate()
    let response = new FakeResponse()
    await listener(fakeRequest('/api/present.open?seq=1&index=0', bobCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(400)
    expect(audits.at(-1)).toMatchObject({ ok: false, detail: { route: '/api/present.open', reason: 'session-missing' } })

    response = new FakeResponse()
    await listener(fakeRequest('/api/changes.open?sessionId=s-bob&sessionId=s-alice&seq=1&index=0', bobCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(400)
    expect(audits.at(-1)).toMatchObject({ ok: false, detail: { route: '/api/changes.open', reason: 'session-missing' } })

    response = new FakeResponse()
    await listener(fakeRequest('/api/changes.open?sessionId=s-alice&seq=1&index=0', bobCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(404)
    expect(audits.at(-1)).toMatchObject({
      ok: false, detail: { route: '/api/changes.open', reason: 'session-foreign', account: 'bob', sessionId: 's-alice' },
    })

    response = new FakeResponse()
    await listener(fakeRequest('/api/present.open?sessionId=s-missing&seq=1&index=0', bobCookie), response, async () => { throw new Error('must not next') })
    expect(response.status).toBe(404)
    expect(audits.at(-1)).toMatchObject({ ok: false, detail: { route: '/api/present.open', reason: 'session-foreign' } })
  })

  it('本人会话放行:next 内 activeHostCaller 携带 userId/account/sessionId/route,next 结束清空', async () => {
    const listener = gate()
    let seen: unknown
    const response = new FakeResponse()
    await listener(fakeRequest('/api/present.open?sessionId=s-bob&seq=1&index=0', bobCookie), response, async () => {
      seen = activeHostCaller()
    })
    expect(response.status).toBe(0)
    expect(seen).toEqual({ userId: bobId, account: 'bob', sessionId: 's-bob', route: '/api/present.open' })
    expect(activeHostCaller()).toBeUndefined()
    expect(audits).toEqual([])
  })

  it('installHostCallGate:prepend 注册 connection/request 并返回 disposer;host 缺面/抛错返回 undefined', () => {
    const calls: Array<{ event: string; options: unknown; listener: unknown }> = []
    const dispose = () => {}
    const host: HostCallEventHost = {
      on: (event, listener, options) => {
        calls.push({ event, options, listener })
        return dispose
      },
    }
    const installed = installHostCallGate({
      store, session, isAccountQuarantined: () => false, audit: () => {},
    }, host)
    expect(installed).toBe(dispose)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.event).toBe('connection/request')
    expect(calls[0]?.options).toEqual({ prepend: true })
    expect(typeof calls[0]?.listener).toBe('function')
    expect(HOST_CALLER_FETCH_ROUTES).toEqual(['/api/present.open', '/api/changes.open'])

    expect(installHostCallGate({ store, session, audit: () => {} }, {})).toBeUndefined()
    expect(installHostCallGate({ store, session, audit: () => {} }, {
      on: () => { throw new Error('boom') },
    })).toBeUndefined()
  })
})
