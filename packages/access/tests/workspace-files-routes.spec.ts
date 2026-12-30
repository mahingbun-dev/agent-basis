/**
 * workspace-files JSON 路由集成测试(78 号 §4.2 I01–I15/I28/I29):
 * 405/403/429/401/404/400 错误码、copy/move/delete 成功与冲突、审计事件、
 * cache-control no-store、响应不含绝对路径、审计故障不影响响应、handleAccessRequest 同步。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { handleWorkspaceFilesRequest, WORKSPACE_FILES_ROUTE_PREFIX } from '../src/workspace-files-routes.ts'

describe('workspace-files JSON 路由(/access/api/workspace-files/{copy,move,delete})', () => {
  let base: string
  let store: UserStore
  let session: SessionService
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let aliceCookie: string
  let bobCookie: string
  let aliceId: number
  let accountRoot: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'eterna-wsf-routes-'))
    store = new UserStore(join(base, 'users.db'))
    session = new SessionService(Buffer.from('wsf-routes-test-secret-000000'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    aliceId = alice.user.id
    accountRoot = join(base, 'tenant', 'alice')
    mkdirSync(accountRoot, { recursive: true })
    store.recordSession('s-alice', alice.user.id, null)
    store.recordSession('s-bob', bob.user.id, null)
    store.recordChildSession('s-alice-child', 's-alice')
    auditEvents = []
    deps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(30, 60_000),
      audit: event => auditEvents.push(event),
      bridgeHome: origin => origin,
      dataDir: base,
      provisionWorkspace: async () => {},
      tenantRoot: join(base, 'tenant'),
    }
    const pwv = store.getUserById(alice.user.id)?.passwordVersion ?? 1
    aliceCookie = `eterna_session=${session.issue({ userId: alice.user.id, passwordVersion: pwv })}`
    const bobPwv = store.getUserById(bob.user.id)?.passwordVersion ?? 1
    bobCookie = `eterna_session=${session.issue({ userId: bob.user.id, passwordVersion: bobPwv })}`
  })

  afterEach(() => {
    store.close()
    rmSync(base, { recursive: true, force: true })
  })

  function req(action: string, body: unknown, overrides: Partial<AccessRequest> = {}): AccessRequest {
    return {
      method: 'POST',
      pathname: `${WORKSPACE_FILES_ROUTE_PREFIX}${action}`,
      cookie: aliceCookie,
      origin: 'http://localhost:3111',
      host: 'localhost:3111',
      xff: '127.0.0.1',
      contentType: 'application/json',
      body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
      ...overrides,
    }
  }

  async function call(action: string, body: unknown, overrides: Partial<AccessRequest> = {}): Promise<AccessReply> {
    return await handleWorkspaceFilesRequest(deps, req(action, body, overrides))
  }

  function bodyOf(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }

  it('I01 非 POST → 405 workspace-files/method-not-allowed', async () => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const reply = await call('copy', { sessionId: 's-alice', path: 'a', targetDir: '' }, { method })
      expect(reply.status).toBe(405)
      expect(bodyOf(reply)['error']).toBe('workspace-files/method-not-allowed')
      expect(reply.headers).toContainEqual(['cache-control', 'no-store'])
    }
  })

  it('I02/I03 跨源 Origin 与 Origin:null → 403 forbidden', async () => {
    for (const origin of ['http://evil.example', 'null']) {
      const reply = await call('copy', { sessionId: 's-alice', path: 'a', targetDir: '' }, { origin })
      expect(reply.status).toBe(403)
      expect(bodyOf(reply)['error']).toBe('workspace-files/forbidden')
    }
  })

  it('I04/I05 未登录 / 过期 passwordVersion → 401 unauthorized', async () => {
    const noCookie = await call('delete', { sessionId: 's-alice', path: 'a' }, { cookie: undefined })
    expect(noCookie.status).toBe(401)
    expect(bodyOf(noCookie)['error']).toBe('workspace-files/unauthorized')
    const stale = `eterna_session=${session.issue({ userId: aliceId, passwordVersion: 999 })}`
    const staleReply = await call('delete', { sessionId: 's-alice', path: 'a' }, { cookie: stale })
    expect(staleReply.status).toBe(401)
    expect(bodyOf(staleReply)['error']).toBe('workspace-files/unauthorized')
  })

  it('I06 sessionId 不存在 / 属于他人 / 为空 → 404 not-found', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    for (const sid of ['s-missing', 's-bob', '']) {
      const reply = await call('copy', { sessionId: sid, path: 'a.txt', targetDir: '' })
      expect(reply.status).toBe(404)
      expect(bodyOf(reply)['error']).toBe('workspace-files/not-found')
    }
    // bob 用自己的 cookie 操作 alice 会话 → 404
    const cross = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' }, { cookie: bobCookie })
    expect(cross.status).toBe(404)
  })

  it('I07 子会话 sessionId(父会话属本人)允许', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    mkdirSync(join(accountRoot, 'dest'))
    const reply = await call('copy', { sessionId: 's-alice-child', path: 'a.txt', targetDir: 'dest' })
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true, path: 'dest/a.txt' })
  })

  it('I08 JSON 非法 / 缺 path / path 非字符串 / targetDir 缺失 → 400 bad-request', async () => {
    const cases: Array<[string, unknown]> = [
      ['copy', '{not json'],
      ['copy', { sessionId: 's-alice', targetDir: '' }],
      ['copy', { sessionId: 's-alice', path: 123, targetDir: '' }],
      ['copy', { sessionId: 's-alice', path: 'a.txt' }],
      ['move', { sessionId: 's-alice', path: 'a.txt' }],
      ['copy', { path: 'a.txt', targetDir: '' }],
    ]
    for (const [action, body] of cases) {
      const reply = await call(action, body)
      expect(reply.status, JSON.stringify(body)).toBe(400)
      expect(bodyOf(reply)['error']).toBe('workspace-files/bad-request')
    }
  })

  it('I09 copy 成功:200 {ok:true,path}、no-store、审计 access.workspace-files.copy', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'hello')
    mkdirSync(join(accountRoot, 'docs'))
    const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: 'docs' })
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true, path: 'docs/a.txt' })
    expect(reply.headers).toContainEqual(['content-type', 'application/json; charset=utf-8'])
    expect(reply.headers).toContainEqual(['cache-control', 'no-store'])
    expect(readFileSync(join(accountRoot, 'docs/a.txt'), 'utf8')).toBe('hello')
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.copy')
    expect(event).toMatchObject({ account: 'alice', ip: '127.0.0.1', ok: true })
    expect(event?.detail).toMatchObject({ sessionId: 's-alice', op: 'copy', path: 'a.txt', targetDir: 'docs', dest: 'docs/a.txt', entries: 1 })
  })

  it('I10 copy 冲突 → 409 already-exists,审计 ok:false code', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'new')
    writeFileSync(join(accountRoot, 'b.txt'), 'old')
    const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' })
    expect(reply.status).toBe(409)
    expect(bodyOf(reply)['error']).toBe('workspace-files/already-exists')
    expect(readFileSync(join(accountRoot, 'b.txt'), 'utf8')).toBe('old')
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.copy')
    expect(event?.ok).toBe(false)
    expect(event?.detail?.['code']).toBe('already-exists')
  })

  it('I11 move 成功 / 冲突 / 自身子目录', async () => {
    mkdirSync(join(accountRoot, 'd/child'), { recursive: true })
    writeFileSync(join(accountRoot, 'm.txt'), 'm')
    mkdirSync(join(accountRoot, 'dest'))
    const okReply = await call('move', { sessionId: 's-alice', path: 'm.txt', targetDir: 'dest' })
    expect(okReply.status).toBe(200)
    expect(bodyOf(okReply)).toEqual({ ok: true, path: 'dest/m.txt' })
    expect(existsSync(join(accountRoot, 'm.txt'))).toBe(false)
    expect(existsSync(join(accountRoot, 'dest/m.txt'))).toBe(true)

    writeFileSync(join(accountRoot, 'conflict.txt'), '1')
    writeFileSync(join(accountRoot, 'dest/conflict.txt'), '2')
    const conflictReply = await call('move', { sessionId: 's-alice', path: 'conflict.txt', targetDir: 'dest' })
    expect(conflictReply.status).toBe(409)
    expect(bodyOf(conflictReply)['error']).toBe('workspace-files/already-exists')

    const selfReply = await call('move', { sessionId: 's-alice', path: 'd', targetDir: 'd/child' })
    expect(selfReply.status).toBe(400)
    expect(bodyOf(selfReply)['error']).toBe('workspace-files/invalid-target')
    const auditEvent = auditEvents.find(e => e.kind === 'access.workspace-files.move')
    expect(auditEvent?.ok).toBe(true)
  })

  it('I12 delete 根 → 400 invalid-delete', async () => {
    const reply = await call('delete', { sessionId: 's-alice', path: '' })
    expect(reply.status).toBe(400)
    expect(bodyOf(reply)['error']).toBe('workspace-files/invalid-delete')
    const dotEterna = await call('delete', { sessionId: 's-alice', path: '.eterna/x' })
    expect(dotEterna.status).toBe(400)
    expect(bodyOf(dotEterna)['error']).toBe('workspace-files/invalid-delete')
  })

  it('I13 delete 成功并审计', async () => {
    writeFileSync(join(accountRoot, 'del.txt'), 'x')
    const reply = await call('delete', { sessionId: 's-alice', path: 'del.txt' })
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true, path: 'del.txt' })
    expect(existsSync(join(accountRoot, 'del.txt'))).toBe(false)
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.delete')
    expect(event?.account).toBe('alice')
    expect(event?.ok).toBe(true)
    expect(event?.detail).toMatchObject({ op: 'delete', path: 'del.txt', entries: 1 })
  })

  it('I14 限流:超过窗口(注入小窗口) → 429 rate-limited', async () => {
    deps = { ...deps, globalWindow: new SlidingWindow(2, 60_000) }
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' }) // 409 也计数
    await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' })
    const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' })
    expect(reply.status).toBe(429)
    expect(bodyOf(reply)['error']).toBe('workspace-files/rate-limited')
  })

  it('I15 响应体(含错误 message)不含绝对路径', async () => {
    const replies = [
      await call('copy', { sessionId: 's-alice', path: '/etc/passwd', targetDir: '' }),
      await call('copy', { sessionId: 's-alice', path: 'missing.txt', targetDir: '' }),
      await call('copy', { sessionId: 's-bob', path: 'a.txt', targetDir: '' }),
      await call('delete', { sessionId: 's-alice', path: '' }),
      await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '..' }),
    ]
    expect(replies.map(r => r.status)).toEqual([400, 404, 404, 400, 400])
    for (const reply of replies) {
      const text = String(reply.body)
      expect(text).not.toContain(base)
      expect(text).not.toContain(accountRoot)
      const parsed = bodyOf(reply)
      expect(String(parsed['error'])).toMatch(/^workspace-files\/[a-z-]+$/u)
      const message = parsed['message']
      if (typeof message === 'string') expect(message).not.toContain('/')
    }
  })

  it('I29 审计抛错不影响响应', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    deps = { ...deps, audit: () => { throw new Error('audit down') } }
    mkdirSync(join(accountRoot, 'dest'))
    const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: 'dest' })
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true, path: 'dest/a.txt' })
  })

  it('I28 handleAccessRequest 仍为同步函数(不返回 Promise)', () => {
    const reply = handleAccessRequest(deps, {
      method: 'GET', pathname: '/access/api/me', cookie: aliceCookie,
      origin: undefined, host: 'localhost:3111', xff: '127.0.0.1', contentType: undefined, body: undefined,
    })
    expect(reply instanceof Promise).toBe(false)
    expect(typeof reply.status).toBe('number')
    expect(bodyOf(reply)['account']).toBe('alice')
  })

  it('未预期异常 → 500 internal,响应不带堆栈/绝对路径;日志只含操作名与错误码', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    deps = { ...deps, globalWindow: { hit: () => { throw Object.assign(new Error('boom /secret/path'), { code: 'EACCES' }) } } as unknown as SlidingWindow }
    const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' })
    expect(reply.status).toBe(500)
    expect(bodyOf(reply)['error']).toBe('workspace-files/internal')
    expect(String(reply.body)).not.toContain('boom')
    expect(spy).toHaveBeenCalled()
    const logged = spy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
    expect(logged).toContain('EACCES')
    expect(logged).not.toContain('boom')
    expect(logged).not.toContain('/secret/path')
    spy.mockRestore()
  })

  it('M2 登录后失败均写审计;登录前 405/403/429/401 不写审计', async () => {
    auditEvents.length = 0
    expect((await call('copy', { sessionId: 's-alice', path: 'a', targetDir: '' }, { method: 'GET' })).status).toBe(405)
    expect((await call('copy', { sessionId: 's-alice', path: 'a', targetDir: '' }, { origin: 'http://evil.example' })).status).toBe(403)
    expect((await call('copy', { sessionId: 's-alice', path: 'a', targetDir: '' }, { cookie: undefined })).status).toBe(401)
    expect(auditEvents).toEqual([])

    // 未知 action(登录后)→ 404 + 审计
    const unknown = await call('rename', { sessionId: 's-alice', path: 'a' })
    expect(unknown.status).toBe(404)
    expect(auditEvents.at(-1)).toMatchObject({ account: 'alice', ok: false })
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('not-found')
    // Content-Type 非 application/json → 400 + 审计
    for (const contentType of [undefined, 'text/plain', 'application/x-www-form-urlencoded']) {
      const reply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: '' }, { contentType })
      expect(reply.status).toBe(400)
      expect(bodyOf(reply)['error']).toBe('workspace-files/bad-request')
      expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
      expect(auditEvents.at(-1)?.account).toBe('alice')
    }
    // 带 charset 参数允许
    mkdirSync(join(accountRoot, 'dest'))
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    expect((await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: 'dest' }, { contentType: 'Application/JSON; charset=utf-8' })).status).toBe(200)
    // JSON 解析失败 → 400 + 审计
    auditEvents.length = 0
    expect((await call('copy', '{bad')).status).toBe(400)
    expect(auditEvents.at(-1)).toMatchObject({ account: 'alice', ok: false })
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // sessionId 缺失/非字符串 → 400 + 审计
    for (const body of [{ path: 'a.txt', targetDir: '' }, { sessionId: 123, path: 'a.txt', targetDir: '' }]) {
      expect((await call('copy', body)).status).toBe(400)
      expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    }
    // path/targetDir 参数错 → 400 + 审计
    expect((await call('copy', { sessionId: 's-alice', targetDir: '' })).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    expect((await call('copy', { sessionId: 's-alice', path: 'a.txt' })).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
  })

  it('决策 #2 targetDir 在 .eterna 下 copy/move → 403 forbidden;delete .eterna 仍 400 invalid-delete', async () => {
    mkdirSync(join(accountRoot, '.eterna'), { recursive: true })
    writeFileSync(join(accountRoot, 'x.txt'), 'x')
    const c = await call('copy', { sessionId: 's-alice', path: 'x.txt', targetDir: '.eterna' })
    expect(c.status).toBe(403)
    expect(bodyOf(c)['error']).toBe('workspace-files/forbidden')
    const m = await call('move', { sessionId: 's-alice', path: 'x.txt', targetDir: '.eterna/sub' })
    expect(m.status).toBe(403)
    expect(bodyOf(m)['error']).toBe('workspace-files/forbidden')
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('forbidden')
    const d = await call('delete', { sessionId: 's-alice', path: '.eterna/x' })
    expect(d.status).toBe(400)
    expect(bodyOf(d)['error']).toBe('workspace-files/invalid-delete')
  })

  it('回归:.eterna 真实路径保护(根内 alias 符号链接):copy/move 403 forbidden、delete 400 invalid-delete', async () => {
    mkdirSync(join(accountRoot, '.eterna'), { recursive: true })
    writeFileSync(join(accountRoot, '.eterna/state.db'), 'STATE')
    mkdirSync(join(accountRoot, 'docs'))
    writeFileSync(join(accountRoot, 'f.txt'), 'f')
    symlinkSync(join(accountRoot, '.eterna'), join(accountRoot, 'alias'))
    const copyTarget = await call('copy', { sessionId: 's-alice', path: 'f.txt', targetDir: 'alias' })
    expect(copyTarget.status).toBe(403)
    expect(bodyOf(copyTarget)['error']).toBe('workspace-files/forbidden')
    expect(existsSync(join(accountRoot, '.eterna/f.txt'))).toBe(false)
    const copySource = await call('copy', { sessionId: 's-alice', path: 'alias/state.db', targetDir: 'docs' })
    expect(copySource.status).toBe(403)
    expect(bodyOf(copySource)['error']).toBe('workspace-files/forbidden')
    expect(existsSync(join(accountRoot, 'docs/state.db'))).toBe(false)
    const moveSource = await call('move', { sessionId: 's-alice', path: 'alias/state.db', targetDir: 'docs' })
    expect(moveSource.status).toBe(403)
    expect(bodyOf(moveSource)['error']).toBe('workspace-files/forbidden')
    expect(existsSync(join(accountRoot, 'docs/state.db'))).toBe(false)
    const del = await call('delete', { sessionId: 's-alice', path: 'alias/state.db' })
    expect(del.status).toBe(400)
    expect(bodyOf(del)['error']).toBe('workspace-files/invalid-delete')
    expect(readFileSync(join(accountRoot, '.eterna/state.db'), 'utf8')).toBe('STATE')
  })

  it('回归:路径超 128 段 → 400 invalid-path;审计 path/targetDir/sessionId 截断到 512 字符', async () => {
    const longPath = Array.from({ length: 90 }, (_, i) => `seg${String(i).padStart(3, '0')}`).join('/')
    expect(longPath.length).toBeGreaterThan(512)
    // 超深路径(129 段)→ 400 invalid-path(不触达 fd 耗尽 500)
    const deep = Array.from({ length: 129 }, (_, i) => `s${i}`).join('/')
    auditEvents.length = 0
    const deepReply = await call('delete', { sessionId: 's-alice', path: deep })
    expect(deepReply.status).toBe(400)
    expect(bodyOf(deepReply)['error']).toBe('workspace-files/invalid-path')
    const deepEvent = auditEvents.at(-1)
    expect(deepEvent?.detail?.['code']).toBe('invalid-path')
    // 合法深度但超 512 字符的 path → 404;审计 path 截断为 512 字符并带标记
    const longDelete = await call('delete', { sessionId: 's-alice', path: longPath })
    expect(longDelete.status).toBe(404)
    const pathDetail = auditEvents.at(-1)?.detail?.['path']
    expect(typeof pathDetail).toBe('string')
    expect((pathDetail as string).length).toBe(512)
    expect(pathDetail).toMatch(/…\[truncated\]$/u)
    const deepPathDetail = deepEvent?.detail?.['path']
    expect((deepPathDetail as string).length).toBe(512)
    expect(deepPathDetail).toMatch(/…\[truncated\]$/u)
    // 超长 targetDir → 审计 targetDir 截断
    auditEvents.length = 0
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    const longCopy = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: longPath })
    expect(longCopy.status).toBe(404)
    const targetDetail = auditEvents.at(-1)?.detail?.['targetDir']
    expect((targetDetail as string).length).toBe(512)
    expect(targetDetail).toMatch(/…\[truncated\]$/u)
    // 超长 sessionId → 404;审计 sessionId 截断
    auditEvents.length = 0
    const longSid = 's'.repeat(600)
    const sidReply = await call('delete', { sessionId: longSid, path: 'a.txt' })
    expect(sidReply.status).toBe(404)
    const sidDetail = auditEvents.at(-1)?.detail?.['sessionId']
    expect((sidDetail as string).length).toBe(512)
    expect(sidDetail).toMatch(/…\[truncated\]$/u)
    // 正常长度不截断
    auditEvents.length = 0
    const okDir = join(accountRoot, 'dest')
    mkdirSync(okDir)
    const okReply = await call('copy', { sessionId: 's-alice', path: 'a.txt', targetDir: 'dest' })
    expect(okReply.status).toBe(200)
    expect(auditEvents.at(-1)?.detail).toMatchObject({ sessionId: 's-alice', path: 'a.txt', targetDir: 'dest', dest: 'dest/a.txt' })
  })

  it('回归:审计截断代理对安全(截断点落在代理对中间时回退一个编码单元,不产生孤立 surrogate)', async () => {
    // 截断点 cut=500:高代理位于 499 → 回退到 499,结果长度 511 且 well-formed
    const splitSid = 's'.repeat(499) + '😀' + 'x'.repeat(30)
    expect(splitSid.length).toBe(531)
    auditEvents.length = 0
    const r1 = await call('delete', { sessionId: splitSid, path: 'a.txt' })
    expect(r1.status).toBe(404)
    const sid1 = auditEvents.at(-1)?.detail?.['sessionId'] as string
    expect(sid1.length).toBe(511)
    expect(sid1.isWellFormed()).toBe(true)
    expect(sid1).toBe('s'.repeat(499) + '…[truncated]')
    // 高代理位于 498(成对编码单元完整落在 500 内)→ 不回退,长度 512 且保留完整 emoji
    const cleanSid = 's'.repeat(498) + '😀' + 'x'.repeat(30)
    auditEvents.length = 0
    const r2 = await call('delete', { sessionId: cleanSid, path: 'a.txt' })
    expect(r2.status).toBe(404)
    const sid2 = auditEvents.at(-1)?.detail?.['sessionId'] as string
    expect(sid2.length).toBe(512)
    expect(sid2.isWellFormed()).toBe(true)
    expect(sid2).toBe('s'.repeat(498) + '😀' + '…[truncated]')
    // path 字段同样代理对安全:255 段 + '/' + 253 字符段(第 499 单元为高代理)+ '/' + 段
    const segA = 'a'.repeat(255)
    const splitSeg = 'a'.repeat(243) + '😀' + 'b'.repeat(8)
    expect(Buffer.byteLength(splitSeg, 'utf8')).toBe(255)
    auditEvents.length = 0
    const r3 = await call('delete', { sessionId: 's-alice', path: `${segA}/${splitSeg}/tail` })
    expect(r3.status).toBe(404)
    const path3 = auditEvents.at(-1)?.detail?.['path'] as string
    expect(path3.length).toBe(511)
    expect(path3.isWellFormed()).toBe(true)
    expect(path3.endsWith('…[truncated]')).toBe(true)
    // 非切分 path:高代理位于 498,保留 emoji,长度 512
    const cleanSeg = 'a'.repeat(242) + '😀' + 'b'.repeat(9)
    expect(Buffer.byteLength(cleanSeg, 'utf8')).toBe(255)
    auditEvents.length = 0
    const r4 = await call('delete', { sessionId: 's-alice', path: `${segA}/${cleanSeg}/tail` })
    expect(r4.status).toBe(404)
    const path4 = auditEvents.at(-1)?.detail?.['path'] as string
    expect(path4.length).toBe(512)
    expect(path4.isWellFormed()).toBe(true)
    expect(path4).toBe(`${segA}/${cleanSeg}`.slice(0, 500) + '…[truncated]')
  })

  it('回归:JSON 顶层重复 sessionId/path/targetDir → 400 bad-request 且不执行操作;其它字段仍 last-wins', async () => {
    writeFileSync(join(accountRoot, 'a.txt'), 'a')
    mkdirSync(join(accountRoot, 'dest'))
    mkdirSync(join(accountRoot, 'dest2'))
    const rawCases: Array<[string, string]> = [
      ['copy', '{"sessionId":"s-alice","sessionId":"s-alice","path":"a.txt","targetDir":"dest"}'],
      ['copy', '{"sessionId":"s-alice","path":"a.txt","targetDir":"dest","targetDir":"dest2"}'],
      ['copy', '{"sessionId":"s-alice","path":"a.txt","path":"a.txt","targetDir":"dest"}'],
      ['move', '{"sessionId":"s-alice","path":"a.txt","path":"a.txt","targetDir":"dest"}'],
      ['delete', '{"sessionId":"s-alice","sessionId":"s-alice","path":"a.txt"}'],
      // 转义写法按解码后键名比较(JSON 文本 \u0049 → I)
      ['copy', '{"sessionId":"s-alice","session\\u0049d":"s-alice","path":"a.txt","targetDir":"dest"}'],
      ['copy', '{"sessionId":"s-alice","path":"a.txt","targetDir":"dest","pa\\u0074h":"a.txt"}'],
    ]
    for (const [action, raw] of rawCases) {
      auditEvents.length = 0
      const reply = await call(action, raw)
      expect(reply.status, raw).toBe(400)
      expect(bodyOf(reply)['error']).toBe('workspace-files/bad-request')
      expect(reply.headers).toContainEqual(['cache-control', 'no-store'])
      expect(auditEvents.at(-1)).toMatchObject({ kind: `access.workspace-files.${action}`, account: 'alice', ok: false })
      expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    }
    // 重复字段被拒前不执行任何文件操作
    expect(readdirSync(join(accountRoot, 'dest'))).toEqual([])
    expect(existsSync(join(accountRoot, 'a.txt'))).toBe(true)
    // 嵌套对象/数组内的同名键、其它字段重复仍允许(last-wins);字符串值中的伪键不干扰扫描
    auditEvents.length = 0
    const okRaw = '{"sessionId":"s-alice","path":"a.txt","targetDir":"dest","extra":1,"extra":2,'
      + '"nested":{"path":"x","path":"y"},"arr":[{"targetDir":"z","targetDir":"w"}],"note":"\\"path\\":\\"zz\\""}'
    const okReply = await call('copy', okRaw)
    expect(okReply.status).toBe(200)
    expect(bodyOf(okReply)).toEqual({ ok: true, path: 'dest/a.txt' })
    // 鉴权顺序不变:未登录(401)/跨源(403)/非 POST(405)优先于重复字段校验;非 JSON Content-Type 仍 400
    const dup = '{"sessionId":"s-alice","sessionId":"s-alice","path":"a.txt","targetDir":"dest"}'
    expect((await call('copy', dup, { cookie: undefined })).status).toBe(401)
    expect((await call('copy', dup, { origin: 'http://evil.example' })).status).toBe(403)
    expect((await call('copy', dup, { method: 'GET' })).status).toBe(405)
    expect((await call('copy', dup, { contentType: 'text/plain' })).status).toBe(400)
  })

  it('目录 move 审计含 entries;maxEntries 注入超限 → 413 too-large 并写审计', async () => {
    mkdirSync(join(accountRoot, 'd/sub'), { recursive: true })
    writeFileSync(join(accountRoot, 'd/a.txt'), 'a')
    writeFileSync(join(accountRoot, 'd/sub/b.txt'), 'b')
    mkdirSync(join(accountRoot, 'dest'))
    const okReply = await call('move', { sessionId: 's-alice', path: 'd', targetDir: 'dest' })
    expect(okReply.status).toBe(200)
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.move' && e.ok === true)
    expect(event?.detail).toMatchObject({ op: 'move', path: 'd', targetDir: 'dest', dest: 'dest/d', entries: 4 })

    // maxEntries=3 注入:d 含 4 条目(d/sub/a.txt/b.txt)→ 413 too-large,源/目标均不动
    deps = { ...deps, workspaceFilesMaxEntries: 3 }
    const limited = await call('move', { sessionId: 's-alice', path: 'dest/d', targetDir: '' })
    expect(limited.status).toBe(413)
    expect(bodyOf(limited)['error']).toBe('workspace-files/too-large')
    expect(existsSync(join(accountRoot, 'dest/d/a.txt'))).toBe(true)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('too-large')
  })
})

