/**
 * 任务设置分区路由门禁(2026-11-19):/access/api/tasks/{session-roles,settings}。
 *
 * 契约:
 * - roles:登录即可(会话头徽标数据源;不含设置内容);
 * - settings GET/POST:admin;内核缺席 503;save 结果 union → conflict 409 / invalid 400;
 * - 冷账号经 face.ensure 异步按需装配(await 完成后再读写),realm 失败 503 区分
 *   「账号未开通任务内核 / 任务内核未就绪」并落日志+审计;
 * - 跨账号 403 同样落日志+审计,响应不泄漏目标账号信息;
 * - 成功保存审计只记块与结果(不记设置值);GET/POST 响应 no-store(修订即 CAS 基准)。
 * 数据面用假件(face 三键 + 可选 ensure),不涉真实 tasks 内核——语义面由 tasks 侧测试覆盖。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import { handleAccessRequest, handleTasksSettingsRequest, type AccessDeps, type TasksSettingsFace } from '../src/routes.ts'
import { SessionService } from '../src/session.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { UserStore } from '../src/store.ts'

const VIEW = {
  realm: 'Mr.Ma',
  masterId: 'orchestrator-Mr.Ma' as string | undefined,
  masterTitle: 'eterna-tasks orchestrator',
  paused: false,
  policyVersion: 'pv-1',
  settings: { paused: false, eval: { mode: 'auto' } },
  revisions: { pause: 0, policy: 2, eval: 3, executor: 0, budget: 0, gates: 0 },
  workerSessionIds: ['worker-T-1'],
  health: { state: 'ready' },
  stats: { tickets: { open: 1 } },
}
const ROLES = { masterId: 'orchestrator-Mr.Ma' as string | undefined, masterTitle: 'eterna-tasks orchestrator', workerSessionIds: ['worker-T-1'] }

describe('任务设置路由(access)', () => {
  let dir: string
  let store: UserStore
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let adminCookie: string
  let userCookie: string
  let face: TasksSettingsFace | undefined
  let saveResult: ReturnType<TasksSettingsFace['save']>
  let savedBlocks: Array<{ block: string; revision: number; value: unknown }>
  let roleRealms: Array<string | undefined>
  let readRealms: Array<string | undefined>
  let saveRealms: Array<string | undefined>
  const spyConsoleError = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  let errorSpy: ReturnType<typeof spyConsoleError>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-tasks-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    savedBlocks = []
    roleRealms = []
    readRealms = []
    saveRealms = []
    errorSpy = spyConsoleError()
    const session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' })
    store.createUserWithSuffix({ account: 'worker1', password: 'Test-only-pass-10', role: 'user' })
    saveResult = { ok: true, saved: true, changed: false, revision: 3, policyVersion: 'pv-2', settings: { paused: false } }
    face = {
      read: (realm) => {
        readRealms.push(realm)
        return VIEW
      },
      roles: (realm) => {
        roleRealms.push(realm)
        return ROLES
      },
      save: (block, value, revision, realm) => {
        saveRealms.push(realm)
        savedBlocks.push({ block, revision, value })
        return saveResult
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
      provisionWorkspace: async () => {},
      tasksSettings: () => face,
    }
    adminCookie = login('Mr.Ma', 'Test-only-pass-9')
    userCookie = login('worker1', 'Test-only-pass-10')
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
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
  function get(pathname: string, cookie = adminCookie, query?: string): Promise<AccessReply> {
    return handleTasksSettingsRequest(deps, req({ pathname, cookie, ...(query === undefined ? {} : { query }) }))
  }
  function post(body: unknown, cookie = adminCookie): Promise<AccessReply> {
    return handleTasksSettingsRequest(deps, req({
      method: 'POST', pathname: '/access/api/tasks/settings', cookie, origin: 'http://localhost:3210',
      contentType: 'application/json', body: Buffer.from(JSON.stringify(body)),
    }))
  }

  it('匿名:roles 与 settings 都 401', async () => {
    expect((await get('/access/api/tasks/session-roles', '')).status).toBe(401)
    expect((await get('/access/api/tasks/settings', '')).status).toBe(401)
  })

  it('普通用户:roles 200(徽标可用),settings 读写 403', async () => {
    const roles = await get('/access/api/tasks/session-roles', userCookie)
    expect(roles.status).toBe(200)
    expect(bodyOf(roles)).toEqual({ ok: true, ...ROLES })
    expect((await get('/access/api/tasks/settings', userCookie)).status).toBe(403)
    expect((await post({ block: 'pause', revision: 0, value: {} }, userCookie)).status).toBe(403)
  })

  it('内核缺席(tasks 未装载):503 fail-closed,不返回假设置', async () => {
    face = undefined
    expect((await get('/access/api/tasks/session-roles', adminCookie)).status).toBe(503)
    expect((await get('/access/api/tasks/settings', adminCookie)).status).toBe(503)
    expect((await post({ block: 'pause', revision: 0, value: {} })).status).toBe(503)
  })

  it('admin GET:返回设置视图 + no-store;roles 同样 no-store', async () => {
    const reply = await get('/access/api/tasks/settings', adminCookie)
    expect(reply.status).toBe(200)
    expect(reply.headers.find(([name]) => name === 'cache-control')?.[1]).toBe('no-store')
    const body = bodyOf(reply)
    expect(body['ok']).toBe(true)
    expect(body['policyVersion']).toBe('pv-1')
    expect(body['revisions']).toEqual(VIEW.revisions)
    const roles = await get('/access/api/tasks/session-roles', adminCookie)
    expect(roles.headers.find(([name]) => name === 'cache-control')?.[1]).toBe('no-store')
  })

  it('冷账号 ensure:先 await ensure 再调用 roles/read/save(顺序固定,均为同一登录账号)', async () => {
    const calls: string[] = []
    face = {
      ensure: async (realm) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        calls.push(`ensure:${realm}`)
      },
      roles: (realm) => { calls.push(`roles:${realm}`); return ROLES },
      read: (realm) => { calls.push(`read:${realm}`); return VIEW },
      save: (_block, _value, _revision, realm) => { calls.push(`save:${realm}`); return saveResult },
    }
    expect((await get('/access/api/tasks/session-roles', userCookie)).status).toBe(200)
    expect((await get('/access/api/tasks/settings', adminCookie)).status).toBe(200)
    expect((await post({ block: 'pause', revision: 0, value: {} })).status).toBe(200)
    expect(calls).toEqual([
      'ensure:worker1', 'roles:worker1',
      'ensure:Mr.Ma', 'read:Mr.Ma',
      'ensure:Mr.Ma', 'save:Mr.Ma',
    ])
  })

  it('ensure 失败:unknown-account → 503「账号未开通任务内核」,结构化日志+审计,不泄漏内部原因', async () => {
    const failure = Object.assign(new Error('任务设置面 realm「Mr.Ma」未登记或不存在'), {
      code: 'unknown-account', realm: 'Mr.Ma', name: 'TasksRealmFailure',
    })
    face = {
      ensure: async () => { throw failure },
      roles: () => ROLES,
      read: () => VIEW,
      save: () => saveResult,
    }
    auditEvents.length = 0
    const reply = await get('/access/api/tasks/settings', adminCookie)
    expect(reply.status).toBe(503)
    expect(bodyOf(reply)['error']).toBe('账号未开通任务内核')
    expect(reply.body).not.toContain('未登记')
    const realmAudit = auditEvents.find(event => event.kind === 'access.tasks.realm')
    expect(realmAudit).toMatchObject({
      account: 'Mr.Ma', ok: false,
      detail: { action: 'read', code: 'unknown-account', realm: 'Mr.Ma' },
    })
    const logs = errorSpy.mock.calls.flat().join('\n')
    expect(logs).toContain('tasks route realm failure')
    expect(logs).toContain('Mr.Ma')
    expect(logs).toContain('unknown-account')
    expect(logs).toContain('未登记')
  })

  it('ensure 失败:not-loaded → 503「任务内核未就绪」;断言确保不被当作 200 读旧数据', async () => {
    const failure = Object.assign(new Error('任务设置面 realm「worker1」未装载'), {
      code: 'not-loaded', realm: 'worker1', name: 'TasksRealmFailure',
    })
    face = {
      ensure: async () => { throw failure },
      roles: () => ROLES,
      read: () => VIEW,
      save: () => saveResult,
    }
    const reply = await get('/access/api/tasks/session-roles', userCookie)
    expect(reply.status).toBe(503)
    expect(bodyOf(reply)['error']).toBe('任务内核未就绪')
    expect(roleRealms).toEqual([])
    expect(auditEvents.some(event => event.kind === 'access.tasks.realm' && event.detail?.['code'] === 'not-loaded')).toBe(true)
  })

  it('ensure 失败:directory-unavailable → 503「任务内核未就绪」(不误报账号未开通)并审计', async () => {
    const failure = Object.assign(new Error('账号目录读取失败,无法解析 realm「worker1」(fail-closed):IO 错误'), {
      code: 'directory-unavailable', realm: 'worker1', name: 'TasksRealmFailure',
    })
    face = {
      ensure: async () => { throw failure },
      roles: () => ROLES,
      read: () => VIEW,
      save: () => saveResult,
    }
    const reply = await get('/access/api/tasks/session-roles', userCookie)
    expect(reply.status).toBe(503)
    expect(bodyOf(reply)['error']).toBe('任务内核未就绪')
    expect(reply.body).not.toContain('IO 错误')
    expect(roleRealms).toEqual([])
    expect(auditEvents.some(event => event.kind === 'access.tasks.realm'
      && event.detail?.['code'] === 'directory-unavailable')).toBe(true)
  })

  it('ensure 失败:AccountRuntimeError → 503「任务内核未就绪」并审计;泛化异常仍上抛(500 可观测)', async () => {
    face = {
      ensure: async () => {
        throw Object.assign(new Error('账号 runtime 装配失败（Mr.Ma）：db locked'), {
          name: 'AccountRuntimeError', realm: 'Mr.Ma',
        })
      },
      roles: () => ROLES,
      read: () => VIEW,
      save: () => saveResult,
    }
    const runtimeFailure = await get('/access/api/tasks/settings', adminCookie)
    expect(runtimeFailure.status).toBe(503)
    expect(bodyOf(runtimeFailure)['error']).toBe('任务内核未就绪')
    expect(auditEvents.some(event => event.kind === 'access.tasks.realm' && event.detail?.['code'] === 'runtime-error')).toBe(true)

    face = {
      ensure: async () => { throw new Error('unexpected db corruption') },
      roles: () => ROLES,
      read: () => VIEW,
      save: () => saveResult,
    }
    await expect(get('/access/api/tasks/settings', adminCookie)).rejects.toThrow('unexpected db corruption')
  })

  it('POST 参数校验:缺 value / 非法 block / 非整数 revision → 400,不调数据面也不 ensure', async () => {
    const ensure = vi.fn(async () => {})
    face = { ...face as TasksSettingsFace, ensure }
    const before = savedBlocks.length
    expect((await post({ block: 'pause', revision: 0 })).status).toBe(400)
    expect((await post({ block: 'shell', revision: 0, value: {} })).status).toBe(400)
    expect((await post({ block: 'source:Bad_Name', revision: 0, value: {} })).status).toBe(400)
    expect((await post({ block: 'pause', revision: 1.5, value: {} })).status).toBe(400)
    expect((await post({ block: 'pause', revision: -1, value: {} })).status).toBe(400)
    expect(savedBlocks.length).toBe(before)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('POST 成功:透传块/修订/value,响应含修订与版本,审计只记块与结果', async () => {
    auditEvents.length = 0
    const value = { paused: true }
    const reply = await post({ block: 'source:webchat', revision: 4, value })
    expect(reply.status).toBe(200)
    expect(savedBlocks).toEqual([{ block: 'source:webchat', revision: 4, value }])
    expect(bodyOf(reply)).toMatchObject({ ok: true, saved: true, changed: false, revision: 3, policyVersion: 'pv-2' })
    expect(auditEvents).toHaveLength(1)
    const event = auditEvents[0]
    expect(event?.kind).toBe('access.tasks.settings')
    expect(event?.account).toBe('Mr.Ma')
    expect(event?.ip).toBeTypeOf('string')
    expect(event?.ok).toBe(true)
    expect(event?.detail).toEqual({ block: 'source:webchat', saved: true, changed: false })
  })

  it('POST 冲突 → 409;非法设置 → 400(数据面 message 原样,审计 ok:false 带 code)', async () => {
    saveResult = { ok: false, code: 'conflict', message: '设置已被其他保存更新，请重新加载' }
    const conflict = await post({ block: 'pause', revision: 1, value: {} })
    expect(conflict.status).toBe(409)
    expect(bodyOf(conflict)['error']).toBe('设置已被其他保存更新，请重新加载')
    saveResult = { ok: false, code: 'invalid', message: '设置不合法（eval.timeoutSeconds）：...' }
    const invalid = await post({ block: 'eval', revision: 1, value: {} })
    expect(invalid.status).toBe(400)
    const taskAudits = auditEvents.filter(event => event.kind === 'access.tasks.settings')
    expect(taskAudits.map(event => event.ok)).toEqual([false, false])
    expect(taskAudits.map(event => event.detail?.['code'])).toEqual(['conflict', 'invalid'])
  })

  it('登录账号作为 realm 传入数据面;跨账号 query/body 403 + 日志+审计(响应不泄漏目标账号)', async () => {
    const roles = await get('/access/api/tasks/session-roles', userCookie, 'realm=worker1')
    expect(roles.status).toBe(200)
    expect(roleRealms).toEqual(['worker1'])

    auditEvents.length = 0
    const crossRoles = await get('/access/api/tasks/session-roles', userCookie, 'realm=Mr.Ma')
    expect(crossRoles.status).toBe(403)
    expect(crossRoles.body).not.toContain('Mr.Ma')
    expect(roleRealms).toEqual(['worker1'])
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.tasks.denied', account: 'worker1', ok: false,
      detail: { action: 'roles', reason: 'cross-account', source: 'query', requestedRealm: 'Mr.Ma' },
    })
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('"reason":"cross-account"')

    const view = await get('/access/api/tasks/settings', adminCookie, 'realm=Mr.Ma')
    expect(view.status).toBe(200)
    expect(readRealms).toEqual(['Mr.Ma'])
    const crossView = await get('/access/api/tasks/settings', adminCookie, 'realm=worker1')
    expect(crossView.status).toBe(403)
    expect(crossView.body).not.toContain('worker1')
    expect(readRealms).toEqual(['Mr.Ma'])
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.tasks.denied', detail: { action: 'read', source: 'query', requestedRealm: 'worker1' },
    })

    const saved = await post({ block: 'pause', revision: 0, value: {}, realm: 'Mr.Ma' })
    expect(saved.status).toBe(200)
    expect(saveRealms).toEqual(['Mr.Ma'])
    savedBlocks.length = 0
    const crossSave = await post({ block: 'pause', revision: 0, value: {}, realm: 'worker1' })
    expect(crossSave.status).toBe(403)
    expect(crossSave.body).not.toContain('worker1')
    expect(savedBlocks).toEqual([])
    expect(saveRealms).toEqual(['Mr.Ma'])
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.tasks.denied', detail: { action: 'save', source: 'body', requestedRealm: 'worker1' },
    })
  })

  it('设置面固定 realm 与登录账号不符 → 403+审计;多账号面 realm="*" 透传账号;内核 realm 拒绝 → 503+审计', async () => {
    face = {
      realm: 'Mr.Ma',
      read: () => VIEW,
      roles: () => ROLES,
      save: () => saveResult,
    }
    const roles = await get('/access/api/tasks/session-roles', userCookie)
    expect(roles.status).toBe(403)
    expect(roles.body).not.toContain('Mr.Ma')
    expect(auditEvents.at(-1)).toMatchObject({
      kind: 'access.tasks.denied', account: 'worker1',
      detail: { action: 'roles', source: 'face', requestedRealm: 'Mr.Ma' },
    })
    const adminRoles = await get('/access/api/tasks/session-roles', adminCookie)
    expect(adminRoles.status).toBe(200) // 登录账号就是该固定面的 realm

    const roleArgs: Array<string | undefined> = []
    face = {
      realm: '*',
      read: (realm) => { roleArgs.push(realm); return { ...VIEW, realm: realm ?? '' } },
      roles: (realm) => { roleArgs.push(realm); return ROLES },
      save: (_block, _value, _revision, realm) => { roleArgs.push(realm); return saveResult },
    }
    const multiRoles = await get('/access/api/tasks/session-roles', userCookie)
    expect(multiRoles.status).toBe(200)
    expect(roleArgs).toEqual(['worker1'])
    const multiView = await get('/access/api/tasks/settings', adminCookie)
    expect(multiView.status).toBe(200)
    expect(bodyOf(multiView)['realm']).toBe('Mr.Ma')
    expect(roleArgs).toEqual(['worker1', 'Mr.Ma'])

    face = {
      realm: '*',
      read: () => { throw Object.assign(new Error('任务设置面 realm「Mr.Ma」未装载或不存在(fail-closed,拒绝跨账号回落)'), { code: 'not-loaded', realm: 'Mr.Ma' }) },
      roles: () => { throw Object.assign(new Error('多账号任务设置面必须显式提供账号 realm(fail-closed,拒绝跨账号回落)'), { code: 'invalid-realm' }) },
      save: () => saveResult,
    }
    const roleFailure = await get('/access/api/tasks/session-roles', userCookie)
    expect(roleFailure.status).toBe(503)
    expect(bodyOf(roleFailure)['error']).toBe('账号未开通任务内核')
    const viewFailure = await get('/access/api/tasks/settings', adminCookie)
    expect(viewFailure.status).toBe(503)
    expect(bodyOf(viewFailure)['error']).toBe('任务内核未就绪')
    expect(auditEvents.filter(event => event.kind === 'access.tasks.realm')).toHaveLength(2)
  })

  it('POST 跨源拒绝(全局闸先于数据面)', async () => {
    const before = savedBlocks.length
    const reply = await handleTasksSettingsRequest(deps, req({
      method: 'POST', pathname: '/access/api/tasks/settings', cookie: adminCookie,
      origin: 'http://evil.example', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ block: 'pause', revision: 0, value: {} })),
    }))
    expect(reply.status).toBe(403)
    expect(savedBlocks.length).toBe(before)
  })

  it('未知子路径/方法 → 404', async () => {
    expect((await get('/access/api/tasks/unknown', adminCookie)).status).toBe(404)
    expect((await handleTasksSettingsRequest(deps, req({
      method: 'PUT', pathname: '/access/api/tasks/settings', cookie: adminCookie,
    }))).status).toBe(404)
  })
})
