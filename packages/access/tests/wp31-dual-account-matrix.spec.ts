/**
 * WP3.1(2026-12-17):access 双账号跨租户路由矩阵(真实 UserStore + SessionService +
 * registerTenantGuards 注册出的真实守卫路由)。
 *
 * 矩阵口径:账号 A(alice, user) 与账号 B(bob, user) 各自拥有会话/工作区:
 * - 读/写他人会话、工作区、会话域、技能列表 → 拒绝帧(中文文案)+ 审计 + 零直调;
 * - 本人对照放行;
 * - 管理员不绕过归属校验(非 owner 的 workspace/session 仍拒);
 * - 产品网关守卫把真实登录者作为 invocation principal 交接给服务(serviceAs),
 *   admin-only 面普通账号拒绝、管理员放行。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

interface Route { fetch: (request: Request) => Promise<Response> }
interface Call { key: string; method: string; args: unknown[]; invocation: unknown }
interface RpcErrorShape { code?: string; message?: string }
interface RpcValueShape { ok?: boolean; code?: string; sessionId?: string; [key: string]: unknown }
interface RpcResultShape { ok?: boolean; error?: RpcErrorShape; value?: RpcValueShape | null }
interface RpcOut { result?: RpcResultShape }

describe('WP3.1 双账号跨租户路由矩阵(账号 A/B 互相不可见不可写)', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, Route>
  let audits: AccessAuditEvent[]
  let calls: Call[]
  let lastInvocation: unknown
  let aliceId: number
  let bobId: number
  let adminId: number
  let aliceCookie: string
  let bobCookie: string
  let adminCookie: string
  let root: string

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-wp31-matrix-'))
    root = join(dir, 'workspaces')
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('wp31-matrix-secret-wp31-matrix-00'))
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    adminId = store.createUserWithSuffix({ account: 'root', password: 'password8', role: 'admin' }).user.id
    aliceCookie = cookieOf(aliceId)
    bobCookie = cookieOf(bobId)
    adminCookie = cookieOf(adminId)
    store.recordSession('s-alice', aliceId, 'w-alice')
    store.recordSession('s-bob', bobId, 'w-bob')
    store.recordWorkspace('w-alice', aliceId, join(root, 'alice'))
    store.recordWorkspace('w-bob', bobId, join(root, 'bob'))
    audits = []
    calls = []
    lastInvocation = undefined

    const record = (key: string, method: string) => (...args: unknown[]) => {
      calls.push({ key, method, args, invocation: lastInvocation })
      if (key === 'sessionController' && method === 'create') return { sessionId: 's-new' }
      return { ok: true, echo: `${key}/${method}` }
    }
    const services: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
      workspaceController: Object.fromEntries(
        ['archiveAllSessions', 'archiveSession', 'unarchiveSession', 'pinSession', 'unpinSession', 'delete', 'rename', 'create'].map(m => [m, record('workspaceController', m)]),
      ),
      sessionController: Object.fromEntries(
        ['create', 'prompt', 'state', 'projections', 'list'].map(m => [m, record('sessionController', m)]),
      ),
      sessionSkillCatalog: { list: record('sessionSkillCatalog', 'list') },
      directoryPickerController: Object.fromEntries(
        ['list', 'createDirectory'].map(m => [m, record('directoryPickerController', m)]),
      ),
      eternaMemory: Object.fromEntries(
        ['sessionDomain', 'selectDomain', 'domains', 'distillView', 'setDistillParticipate', 'updateConfig', 'state']
          .map(m => [m, record('eternaMemory', m)]),
      ),
      eternaCompaction: Object.fromEntries(['state', 'updateConfig'].map(m => [m, record('eternaCompaction', m)])),
      eternaUsageStats: { stats: record('eternaUsageStats', 'stats') },
      credentialsController: Object.fromEntries(['describe', 'set', 'unset'].map(m => [m, record('credentialsController', m)])),
      settingsController: Object.fromEntries(['describe', 'mutate', 'update', 'replace'].map(m => [m, record('settingsController', m)])),
    }
    const reflect = {
      get: (key: string): unknown => services[key],
      ctx: {
        extend: (meta: Record<string, unknown>) => {
          lastInvocation = meta.invocation
          return { get: (key: string): unknown => services[key] }
        },
      },
    }
    routes = new Map()
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: root, audit: event => audits.push(event) }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function call(path: string, cookie: string | undefined, args: Record<string, unknown> = {}): Promise<RpcOut> {
    const route = routes.get(path)
    expect(route, `route ${path} not registered`).toBeDefined()
    const response = await route!.fetch(new Request(`http://app.local${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify({ type: 'client-request', rpcId: 'm1', method: path.slice('/api/'.length), payload: { args } }),
    }))
    expect(response.status).toBe(200)
    return await response.json() as RpcOut
  }

  const errOf = (out: RpcOut): RpcErrorShape | undefined => out.result?.error
  const isDenied = (out: RpcOut): boolean => out.result?.ok === false && (errOf(out)?.code === 'tenant/denied')
  const isForbiddenValue = (out: RpcOut): boolean => out.result?.ok === true && out.result?.value?.ok === false && out.result?.value?.code === 'forbidden'

  it('会话族:本人放行;他人 sessionId 一律拒绝 + 审计 + 零直调', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['/api/session/prompt', { request: { sessionId: 's-alice', text: 'hi' } }],
      ['/api/session/state', { request: { sessionId: 's-alice' } }],
      ['/api/skills/list', { request: { sessionId: 's-alice' } }],
      ['/api/workspace/archiveSession', { request: { sessionId: 's-alice' } }],
      ['/api/workspace/pinSession', { request: { sessionId: 's-alice' } }],
    ]
    const ownCalls: string[] = []
    for (const [path, args] of cases) {
      calls = []
      for (const actor of [bobCookie, adminCookie]) {
        const foreign = await call(path, actor, args)
        expect(isDenied(foreign), `${path} foreign`).toBe(true)
      }
      expect(calls, `${path} zero calls after foreign`).toHaveLength(0)
      const own = await call(path, aliceCookie, args)
      expect(own.result?.ok, `${path} own`).toBe(true)
      expect(calls, `${path} own call`).toHaveLength(1)
      ownCalls.push(...calls.map(c => `${c.key}/${c.method}`))
    }
    expect(ownCalls).toEqual([
      'sessionController/prompt',
      'sessionController/state',
      'sessionSkillCatalog/list',
      'workspaceController/archiveSession',
      'workspaceController/pinSession',
    ])
    expect(audits.some(e => e.detail?.action === 'skills.list.denied' && e.account === 'bob')).toBe(true)
    expect(audits.some(e => e.detail?.action === 'skills.list.denied' && e.account === 'root')).toBe(true)
    expect(audits.filter(e => e.kind === 'access.tenant').length).toBeGreaterThanOrEqual(2)
  })

  it('工作区族:本人工作区可建会话/归档;他人工作区(含 admin)拒绝 + 零直调', async () => {
    for (const actor of [bobCookie, adminCookie]) {
      const deniedArchive = await call('/api/workspace/archiveAllSessions', actor, { request: { workspaceId: 'w-alice' } })
      expect(isDenied(deniedArchive)).toBe(true)
      const deniedCreate = await call('/api/session/create', actor, { request: { workspaceId: 'w-alice' } })
      expect(isDenied(deniedCreate)).toBe(true)
      const deniedDelete = await call('/api/workspace/delete', actor, { request: { workspaceId: 'w-alice' } })
      expect(isDenied(deniedDelete)).toBe(true)
    }
    expect(calls).toHaveLength(0)

    const created = await call('/api/session/create', bobCookie, { request: { workspaceId: 'w-bob' } })
    expect(created.result).toMatchObject({ ok: true, value: { sessionId: 's-new' } })
    expect(store.sessionOwner('s-new')).toBe(bobId)
    const archived = await call('/api/workspace/archiveAllSessions', aliceCookie, { request: { workspaceId: 'w-alice' } })
    expect(archived.result?.ok).toBe(true)
    expect(calls.map(c => `${c.key}/${c.method}`)).toEqual(['sessionController/create', 'workspaceController/archiveAllSessions'])
  })

  it('会话域/产品网关:跨账号会话域拒;普通账号自己读取带本人 principal;admin-only 面按角色', async () => {
    for (const path of ['eternaMemory/sessionDomain', 'eternaMemory/domains', 'eternaMemory/selectDomain']) {
      const foreign = await call(`/api/${path}`, bobCookie, { payload: { sessionId: 's-alice', domainKey: 'coding' } })
      expect(isForbiddenValue(foreign), path).toBe(true)
      const adminForeign = await call(`/api/${path}`, adminCookie, { payload: { sessionId: 's-alice', domainKey: 'coding' } })
      expect(isForbiddenValue(adminForeign), `${path} admin`).toBe(true)
    }
    expect(calls).toHaveLength(0)

    const ownDomain = await call('/api/eternaMemory/sessionDomain', aliceCookie, { payload: { sessionId: 's-alice' } })
    expect(ownDomain.result?.ok).toBe(true)
    expect(calls[0]).toMatchObject({
      key: 'eternaMemory',
      method: 'sessionDomain',
      invocation: { peer: { principal: { kind: 'eterna-user', userId: aliceId } } },
    })

    calls = []
    const bobStats = await call('/api/eternaUsageStats/stats', bobCookie)
    expect(bobStats.result?.ok).toBe(true)
    expect(calls[0]).toMatchObject({
      key: 'eternaUsageStats',
      method: 'stats',
      invocation: { peer: { principal: { kind: 'eterna-user', userId: bobId } } },
    })

    calls = []
    const bobMemoryState = await call('/api/eternaMemory/state', bobCookie)
    expect(isForbiddenValue(bobMemoryState)).toBe(true)
    const adminMemoryState = await call('/api/eternaMemory/state', adminCookie)
    expect(adminMemoryState.result?.ok).toBe(true)
    expect(calls.map(c => c.method)).toEqual(['state'])
    expect(calls[0]?.invocation).toEqual({ peer: { principal: { kind: 'eterna-user', userId: adminId } } })

    calls = []
    const bobCredSet = await call('/api/credentials/set', bobCookie, { ref: 'API_KEY', value: 'top-secret' })
    expect(isDenied(bobCredSet)).toBe(true)
    const adminCredSet = await call('/api/credentials/set', adminCookie, { ref: 'API_KEY', value: 'top-secret' })
    expect(adminCredSet.result?.ok).toBe(true)
    expect(calls.map(c => c.method)).toEqual(['set'])
    expect(JSON.stringify(audits)).not.toContain('top-secret')
  })

  it('目录选择器/设置面:越出本人根拒绝;pick 恒拒;HTTP 默认预设跨用户拒绝', async () => {
    // directoryPicker/list:本人根放行、他人根/越界路径拒
    const ownList = await call('/api/directoryPicker/list', aliceCookie, { path: join(root, 'alice') })
    expect(ownList.result?.ok).toBe(true)
    const foreignList = await call('/api/directoryPicker/list', aliceCookie, { path: join(root, 'bob') })
    expect(isDenied(foreignList)).toBe(true)
    const createOutside = await call('/api/directoryPicker/createDirectory', bobCookie, { path: join(root, 'alice'), name: 'x' })
    expect(isDenied(createOutside)).toBe(true)
    const pick = await call('/api/directoryPicker/pick', bobCookie)
    expect(isDenied(pick)).toBe(true)
    expect(calls.map(c => c.method)).toEqual(['list'])

    calls = []
    const foreignPreset = await call('/api/settings/mutate', bobCookie, {
      request: { ns: 'agent-preset-registry', ops: [{ op: 'set', path: ['defaultPreset'], value: `user:${aliceId}:steal` }], expectedRevision: 1 },
    })
    expect(isDenied(foreignPreset)).toBe(true)
    expect(errOf(foreignPreset)?.message).toBe('默认预设不能指向其他用户的个人预设')
    expect(calls).toHaveLength(0)
    expect(audits.some(e => e.detail?.action === 'gateway.preset-default.denied' && e.account === 'bob')).toBe(true)
  })
})
