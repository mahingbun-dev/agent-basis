/**
 * 任务看板路由守卫(附录 A §A.6-8 新增):/access/api/board/*。
 * rc.2 下 /access/api 承载层 required(官方凭据)之外,产品层仍按 eterna_session
 * 判定身份;本 spec 钉住方法/同源/限速/未登录/服务缺席/actor 取会话不取请求体。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { handleBoardRequest, type BoardActor, type BoardFace } from '../src/board-routes.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import type { AccessDeps } from '../src/routes.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'

describe('任务看板路由守卫(/access/api/board/*)', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let aliceCookie: string
  let face: Pick<BoardFace, 'snapshot' | 'quickAdd'> | undefined
  let snapshot: ReturnType<typeof vi.fn<BoardFace['snapshot']>>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-board-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('board-test-secret-board-test-00'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    auditEvents = []
    snapshot = vi.fn<BoardFace['snapshot']>(() => ({ board: { id: 'personal' }, tasks: [] }))
    face = { snapshot, quickAdd: () => ({ task: { id: 't1' } }) }
    deps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(30, 60_000),
      audit: event => auditEvents.push(event),
      bridgeHome: origin => origin,
      dataDir: dir,
      provisionWorkspace: async () => {},
      board: () => face as BoardFace | undefined,
    }
    aliceCookie = `eterna_session=${session.issue({ userId: alice.user.id, passwordVersion: store.getUserById(alice.user.id)?.passwordVersion ?? 1 })}`
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function req(overrides: Partial<AccessRequest> = {}): AccessRequest {
    return {
      method: 'POST', pathname: '/access/api/board/snapshot', cookie: aliceCookie,
      origin: 'http://localhost:3111', host: 'localhost:3111', xff: '127.0.0.1',
      contentType: 'application/json', body: Buffer.from('{}'), ...overrides,
    }
  }
  function bodyOf(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }

  it('非 POST → 405(先于身份判定)', () => {
    expect(handleBoardRequest(deps, req({ method: 'GET', cookie: undefined })).status).toBe(405)
  })

  it('跨源 Origin / Origin:null → 403', () => {
    expect(handleBoardRequest(deps, req({ origin: 'http://evil.example' })).status).toBe(403)
    expect(handleBoardRequest(deps, req({ origin: 'null' })).status).toBe(403)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('未登录/过期/改密会话 → 401,服务面零调用', () => {
    expect(handleBoardRequest(deps, req({ cookie: undefined })).status).toBe(401)
    expect(handleBoardRequest(deps, req({ cookie: 'eterna_session=bad' })).status).toBe(401)
    const stale = `eterna_session=${session.issue({ userId: 1, passwordVersion: 999 })}`
    expect(handleBoardRequest(deps, req({ cookie: stale })).status).toBe(401)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('已登录但看板服务缺席 → 503 fail-closed', () => {
    face = undefined
    const reply = handleBoardRequest(deps, req())
    expect(reply.status).toBe(503)
    expect(bodyOf(reply)['error']).toBe('任务看板未就绪')
  })

  it('已登录 → actor 取会话身份(忽略请求体账号),响应 no-store', () => {
    const reply = handleBoardRequest(deps, req({
      body: Buffer.from(JSON.stringify({ account: 'mallory', board: null, from: '2026-12-01', to: '2026-12-31' })),
    }))
    expect(reply.status).toBe(200)
    expect(reply.headers).toContainEqual(['cache-control', 'no-store'])
    expect(snapshot).toHaveBeenCalledTimes(1)
    const [actor, input] = snapshot.mock.calls[0] as [BoardActor, unknown]
    expect(actor).toEqual({ account: 'alice', userId: 1 })
    expect(input).toEqual({ boardId: null, from: '2026-12-01', to: '2026-12-31' })
  })

  it('全局变更限速:超过窗口 → 429', () => {
    deps = { ...deps, globalWindow: new SlidingWindow(2, 60_000) }
    expect(handleBoardRequest(deps, req()).status).toBe(200)
    expect(handleBoardRequest(deps, req()).status).toBe(200)
    expect(handleBoardRequest(deps, req()).status).toBe(429)
    expect(snapshot).toHaveBeenCalledTimes(2)
  })
})
