/**
 * 「主控与执行模型」账号模型策略端点(60 号 WP6/§10.1/§10.3)。
 *
 * 契约:
 * - 登录即可读写**自己的**账号策略(不是 admin 专属;与 tasks 设置区分权限域);
 * - 工作区 = `<tenantRoot>/<account>`(登录开通同一布局),A/B 互不可见;
 * - 缺会话 401、内核缺席 503、工作区未开通 503;
 * - 保存:revision 缺失/无更改 400;conflict 409;invalid 400;成功 200 + warnings;
 * - 全部响应 no-store;审计只记 revision 与角色名,不记模型值。
 * 数据面用假件(face 三键),不涉真实 tasks 内核——语义面由 tasks 侧本地化覆盖。
 */
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { AccessAuditEvent } from '../src/audit.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import { hashPassword } from '../src/password.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { handleModelPolicyRequest, MODEL_POLICY_ROUTE_PREFIX, type ModelPolicyFaceShape } from '../src/model-policy-routes.ts'
import { SessionService } from '../src/session.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { UserStore } from '../src/store.ts'

const EMPTY_DOC = {
  schemaVersion: 1, revision: 0,
  orchestrator: { primary: null, fallbacks: [] },
  simple: { primary: null, fallbacks: [] },
  code: { primary: null, fallbacks: [], byEffort: {} },
  research: { primary: null, fallbacks: [], byEffort: {} },
  reviewer: { primary: null, fallbacks: [], requireDifferentProvider: false },
  image: { primary: null, fallbacks: [], preference: 'balanced' },
  video: { primary: null, fallbacks: [], preference: 'balanced' },
}

describe('模型策略端点(access)', () => {
  let dir: string
  let store: UserStore
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let adminCookie: string
  let userCookie: string
  let face: ModelPolicyFaceShape | undefined
  let saved: Array<{ workspaceRoot: string | undefined; revision: number; changes: Record<string, unknown> }>
  let readRoots: Array<string | undefined>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-mp-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    saved = []
    readRoots = []
    const session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' })
    store.createUserWithSuffix({ account: 'worker1', password: 'Test-only-pass-10', role: 'user' })
    face = {
      defaultWorkspaceRoot: '/srv/workspaces/Mr.Ma',
      read: (workspaceRoot) => {
        readRoots.push(workspaceRoot)
        return { ok: true, revision: 0, document: EMPTY_DOC }
      },
      save: (workspaceRoot, revision, changes) => {
        saved.push({ workspaceRoot, revision, changes })
        return { ok: true, saved: true, revision: revision + 1, document: { ...EMPTY_DOC, revision: revision + 1 }, warnings: [] }
      },
    }
    deps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(30, 60_000),
      audit: event => auditEvents.push(event),
      bridgeHome: () => 'http://app.local/?token=bridge-token',
      dataDir: dir,
      tenantRoot: dir,
      provisionWorkspace: async () => {},
      modelPolicy: () => face,
    }
    adminCookie = login('Mr.Ma', 'Test-only-pass-9')
    userCookie = login('worker1', 'Test-only-pass-10')
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function login(account: string, password: string): string {
    const reply = handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account, password })),
    }))
    expect(reply.status).toBe(200)
    return reply.headers.find(([name]) => name === 'set-cookie')?.[1] ?? ''
  }
  function req(overrides: Partial<AccessRequest>): AccessRequest {
    return {
      method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
    }
  }
  function bodyOf(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }
  function post(action: string, body: unknown, cookie: string | undefined): Promise<AccessReply> {
    return handleModelPolicyRequest(deps, req({
      method: 'POST', pathname: `${MODEL_POLICY_ROUTE_PREFIX}${action}`, cookie, origin: 'http://localhost:3210',
      contentType: 'application/json', body: Buffer.from(JSON.stringify(body)),
    }))
  }

  it('匿名 401;非 POST 405;缺同源 403', async () => {
    expect((await post('read', {}, undefined)).status).toBe(401)
    const get = await handleModelPolicyRequest(deps, req({ method: 'GET', pathname: `${MODEL_POLICY_ROUTE_PREFIX}read`, cookie: userCookie }))
    expect(get.status).toBe(405)
    const crossOrigin = await handleModelPolicyRequest(deps, req({
      method: 'POST', pathname: `${MODEL_POLICY_ROUTE_PREFIX}read`, cookie: userCookie, origin: 'http://evil.example',
      body: Buffer.from('{}'),
    }))
    expect(crossOrigin.status).toBe(403)
  })

  it('普通用户即可读写自己的策略(不是 admin 专属)', async () => {
    const read = await post('read', {}, userCookie)
    expect(read.status).toBe(200)
    expect(bodyOf(read)).toMatchObject({ ok: true, revision: 0 })
    // 工作区按登录账号解析(worker1 → <tenantRoot>/worker1),不是部署 realm。
    expect(readRoots.at(-1)).toBe(join(dir, 'worker1'))
    const write = await post('save', { revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, userCookie)
    expect(write.status).toBe(200)
    expect(saved.at(-1)?.workspaceRoot).toBe(join(dir, 'worker1'))
  })

  it('请求带 realm 参数必须等于登录账号(否则 403,不触达数据面);跨账号 403 留结构化日志+审计', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const okRead = await post('read', { realm: 'worker1' }, userCookie)
      expect(okRead.status).toBe(200)
      expect(readRoots.at(-1)).toBe(join(dir, 'worker1'))
      const readsBefore = readRoots.length
      const eventsBefore = auditEvents.length
      const crossRead = await post('read', { realm: 'Mr.Ma' }, userCookie)
      expect(crossRead.status).toBe(403)
      expect(bodyOf(crossRead)['ok']).toBe(false)
      expect(bodyOf(crossRead)['error']).toBe('无权访问其他账号的模型策略')
      expect(crossRead.headers.find(([name]) => name === 'cache-control')?.[1]).toBe('no-store')
      expect(readRoots).toHaveLength(readsBefore)
      const bodyDenied = auditEvents.slice(eventsBefore).at(-1)
      expect(bodyDenied).toMatchObject({
        kind: 'access.model-policy.denied', account: 'worker1', ok: false,
        detail: { action: 'realm', reason: 'cross-account', source: 'body', requestedRealm: 'Mr.Ma' },
      })
      const bodyLogs = errorSpy.mock.calls.map(args => args.map(String).join(' '))
      expect(bodyLogs.some(line => line.includes('[eterna-access] model-policy cross-account denied')
        && line.includes('"account":"worker1"') && line.includes('"realm":"Mr.Ma"')
        && line.includes('"reason":"cross-account"') && line.includes('"source":"body"'))).toBe(true)

      const before = saved.length
      const crossSave = await post('save', { realm: 'Mr.Ma', revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, userCookie)
      expect(crossSave.status).toBe(403)
      expect(saved.length).toBe(before)
      const okSave = await post('save', { realm: 'worker1', revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, userCookie)
      expect(okSave.status).toBe(200)

      // 查询串 realm 同样 403 + 日志/审计(source=query),不触达数据面也不透露目标是否存在。
      const queryEventsBefore = auditEvents.length
      const queryCross = await handleModelPolicyRequest(deps, req({
        method: 'POST', pathname: `${MODEL_POLICY_ROUTE_PREFIX}read`, cookie: userCookie, query: 'realm=other-ghost',
        origin: 'http://localhost:3210', contentType: 'application/json', body: Buffer.from('{}'),
      }))
      expect(queryCross.status).toBe(403)
      expect(readRoots).toHaveLength(readsBefore)
      expect(auditEvents.slice(queryEventsBefore).at(-1)).toMatchObject({
        kind: 'access.model-policy.denied', account: 'worker1', ok: false,
        detail: { action: 'realm', reason: 'cross-account', source: 'query', requestedRealm: 'other-ghost' },
      })
      const queryLogs = errorSpy.mock.calls.map(args => args.map(String).join(' '))
      expect(queryLogs.some(line => line.includes('[eterna-access] model-policy cross-account denied')
        && line.includes('"source":"query"') && line.includes('other-ghost'))).toBe(true)

      // 超长 realm 截断后再落日志/审计(不把超长串写进去)。
      const longRealm = 'x'.repeat(100)
      const longEventsBefore = auditEvents.length
      const longCross = await post('read', { realm: longRealm }, userCookie)
      expect(longCross.status).toBe(403)
      const truncated = `${longRealm.slice(0, 64)}…`
      const longDenied = auditEvents.slice(longEventsBefore).at(-1)
      expect(longDenied).toMatchObject({
        kind: 'access.model-policy.denied', detail: { requestedRealm: truncated },
      })
      expect(JSON.stringify(longDenied)).not.toContain(longRealm)

      const adminCross = await post('read', { realm: 'worker1' }, adminCookie)
      expect(adminCross.status).toBe(403)
      const adminOk = await post('read', { realm: 'Mr.Ma' }, adminCookie)
      expect(adminOk.status).toBe(200)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('A/B 各自工作区(互不可见)', async () => {
    await post('read', {}, adminCookie)
    await post('read', {}, userCookie)
    expect(readRoots).toEqual([join(dir, 'Mr.Ma'), join(dir, 'worker1')])
  })

  it('内核缺席 / 工作区未开通 → 503(fail-closed)', async () => {
    face = undefined
    expect((await post('read', {}, userCookie)).status).toBe(503)
    face = {
      defaultWorkspaceRoot: '/srv/x',
      read: () => ({ ok: true, revision: 0, document: EMPTY_DOC }),
      save: () => ({ ok: true, saved: true, revision: 1, document: EMPTY_DOC, warnings: [] }),
    }
    const noRoot: AccessDeps = { ...deps, tenantRoot: undefined }
    const reply = await handleModelPolicyRequest(noRoot, req({
      method: 'POST', pathname: `${MODEL_POLICY_ROUTE_PREFIX}read`, cookie: userCookie, body: Buffer.from('{}'),
    }))
    expect(reply.status).toBe(503)
  })

  it('账号工作区根异常(符号链接越界) → 503 账号工作区未开通 + 审计 + #260 兼容日志前缀', async () => {
    const target = join(dir, 'outside-target')
    symlinkSync(target, join(dir, 'worker1'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const reply = await post('read', {}, userCookie)
      expect(reply.status).toBe(503)
      expect(bodyOf(reply)).toMatchObject({ ok: false, error: '账号工作区未开通' })
      const denied = auditEvents.filter(event => event.kind === 'access.model-policy.denied')
      expect(denied).toHaveLength(1)
      expect(denied[0]).toMatchObject({
        account: 'worker1',
        ok: false,
        detail: { action: 'workspace' },
      })
      const deniedReason = denied[0]?.detail?.reason
      expect(deniedReason).toBeTypeOf('string')
      expect(String(deniedReason)).toContain('账号根不是真实目录')
      const logged = errorSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
      expect(logged).toContain('[eterna-access] model-policy 拒绝账号工作区')
      expect(logged).toContain('"account":"worker1"')
      // 合法账号根仍正常(不因单账号异常整体受影响)
      const adminReply = await post('read', {}, adminCookie)
      expect(adminReply.status).toBe(200)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('读面坏文件 → 503 + 中文原因(不返回空策略)', async () => {
    face = { ...face as ModelPolicyFaceShape, read: () => ({ ok: false, code: 'corrupt', message: '模型策略文件不合法' }) }
    const reply = await post('read', {}, userCookie)
    expect(reply.status).toBe(503)
    expect(bodyOf(reply)).toMatchObject({ ok: false, error: '模型策略文件不合法' })
  })

  it('保存参数校验:revision 缺失 / 空 changes → 400', async () => {
    expect((await post('save', { changes: { simple: {} } }, userCookie)).status).toBe(400)
    expect((await post('save', { revision: 0, changes: {} }, userCookie)).status).toBe(400)
    expect((await post('save', {}, userCookie)).status).toBe(400)
  })

  it('conflict → 409 带 currentRevision;invalid → 400;corrupt → 503', async () => {
    face = {
      defaultWorkspaceRoot: '/srv/x',
      read: () => ({ ok: true, revision: 2, document: EMPTY_DOC }),
      save: (_root, _revision, _changes, _catalog) => ({ ok: false, code: 'conflict', message: '设置已被其他保存更新', currentRevision: 2 }),
    }
    const conflict = await post('save', { revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, userCookie)
    expect(conflict.status).toBe(409)
    expect(bodyOf(conflict)).toMatchObject({ ok: false, code: 'conflict', currentRevision: 2 })
    face = { ...face, save: () => ({ ok: false, code: 'invalid', message: '模型能力不符：图片：x' }) }
    expect((await post('save', { revision: 2, changes: { image: {} } }, userCookie)).status).toBe(400)
    face = { ...face, save: () => ({ ok: false, code: 'corrupt', message: '文件损坏' }) }
    expect((await post('save', { revision: 2, changes: { image: {} } }, userCookie)).status).toBe(503)
  })

  it('成功保存:200 + revision + warnings;审计只记 revision 与角色名(不记模型值)', async () => {
    face = {
      defaultWorkspaceRoot: '/srv/x',
      read: () => ({ ok: true, revision: 0, document: EMPTY_DOC }),
      save: () => ({ ok: true, saved: true, revision: 1, document: { ...EMPTY_DOC, revision: 1 }, warnings: ['主控：能力未声明'] }),
    }
    const reply = await post('save', { revision: 0, changes: { orchestrator: { primary: { provider: 'pi', model: 'big' }, fallbacks: [] } } }, userCookie)
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toMatchObject({ ok: true, revision: 1, warnings: ['主控：能力未声明'] })
    const event = auditEvents.at(-1)
    expect(event?.kind).toBe('access.model-policy.save')
    expect(JSON.stringify(event)).not.toContain('big')
    expect(reply.headers.find(([name]) => name === 'cache-control')?.[1]).toBe('no-store')
  })

  it('未知 action → 404', async () => {
    expect((await post('delete', {}, userCookie)).status).toBe(404)
  })

  it('目录能力面:注入的 catalog 由端点传给 face(空目录也可保存结构合法值)', async () => {
    let receivedCatalog: unknown
    face = {
      defaultWorkspaceRoot: '/srv/x',
      read: () => ({ ok: true, revision: 0, document: EMPTY_DOC }),
      save: (_root, revision, _changes, catalog) => {
        receivedCatalog = catalog
        return { ok: true, saved: true, revision: revision + 1, document: EMPTY_DOC, warnings: [] }
      },
    }
    await post('save', { revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, userCookie)
    expect(receivedCatalog).toBeDefined()
    expect(typeof (receivedCatalog as { capabilitiesOf?: unknown }).capabilitiesOf).toBe('function')
  })

  it('存量 .. 账号(旧有效会话)策略读写 403 + 清 cookie + 审计,不触达数据面且不影响合规账号', async () => {
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId = 0
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('..', 'legacy', hashPassword('Test-only-pass-11'), 'user')
      legacyId = (raw.prepare("SELECT id FROM users WHERE account = '..'").get() as { id: number }).id
    } finally {
      raw.close()
    }
    // M-2:升级前签发的旧 cookie，路由面即按账号策略 403 拒绝并清 cookie。
    const legacy = store.getUserById(legacyId)!
    const legacyCookie = `eterna_session=${deps.session.issue({ userId: legacy.id, passwordVersion: legacy.passwordVersion })}`
    const readEventsBefore = auditEvents.length
    const read = await post('read', {}, legacyCookie)
    expect(read.status).toBe(403)
    expect(read.headers.find(([name]) => name === 'set-cookie')?.[1]).toContain('Max-Age=0')
    expect(bodyOf(read)).toMatchObject({ error: '账号名不符合当前规范，请联系管理员改名后再登录' })
    expect(readRoots).toHaveLength(0)
    const denied = auditEvents.slice(readEventsBefore).at(-1)
    expect(denied).toMatchObject({
      kind: 'access.session.rejected',
      account: '..',
      ok: false,
      detail: { reason: 'invalid-account-name' },
    })

    const save = await post('save', { revision: 0, changes: { simple: { primary: null, fallbacks: [] } } }, legacyCookie)
    expect(save.status).toBe(403)
    expect(saved).toHaveLength(0)
    // 合规账号不受影响
    const ok = await post('read', {}, userCookie)
    expect(ok.status).toBe(200)
    expect(readRoots.at(-1)).toBe(join(dir, 'worker1'))
  })
})
