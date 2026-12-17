/**
 * WP3.1(2026-12-17):产品网关守卫路由(eternaMemory/eternaCompaction/
 * eternaUsageStats/llmDoctor/credentials/settings open/workspace archiveAll/directoryPicker pick)。
 *
 * rc.2 unary HTTP 走官方 owner Peer、网关跳过 remote-access decide;这些产品网关
 * 此前无 guard fetch 路由 → 任意登录账号可直调。本测试断言:
 * - 普通用户可访问本人面(distillView/setDistillParticipate/会话域/usage-stats/credentials describe);
 * - admin-only 面(state/updateConfig/compaction/llmDoctor/credentials set/unset/openSettingsDocument)
 *   非 admin 拒 + 审计 + 零直调;
 * - sessionDomain/selectDomain 他人 sessionId → forbidden 形状 + 零直调;
 * - 守卫以合成 invocation.peer.principal 交给网关服务(serviceAs)。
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
interface RpcValueShape { ok?: boolean; code?: string; [key: string]: unknown }
interface RpcResultShape { ok?: boolean; error?: { code?: string }; value?: RpcValueShape | null }
interface RpcOut { result?: RpcResultShape }

describe('WP3.1 产品网关守卫路由', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let adminId: number
  let aliceCookie: string
  let adminCookie: string
  let routes: Map<string, Route>
  let auditEvents: AccessAuditEvent[]
  let calls: Array<{ key: string; method: string; args: unknown[]; invocation: unknown }>
  let services: Record<string, Record<string, (...args: unknown[]) => unknown>>

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-product-gw-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('product-gw-secret-product-gw-00'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const root = store.createUserWithSuffix({ account: 'root', password: 'password8', role: 'admin' })
    aliceId = alice.user.id
    adminId = root.user.id
    aliceCookie = cookieOf(aliceId)
    adminCookie = cookieOf(adminId)
    store.recordSession('s-alice', aliceId, null)
    store.recordWorkspace('w-alice', aliceId, join(dir, 'workspaces', 'alice'))
    calls = []
    auditEvents = []
    let lastInvocation: unknown
    const record = (key: string, method: string) => (...args: unknown[]) => {
      calls.push({ key, method, args, invocation: lastInvocation })
      return { ok: true, echo: key + '/' + method }
    }
    services = {
      eternaMemory: Object.fromEntries([
        'state', 'updateConfig', 'distillReport', 'distillEnable', 'distillRun', 'distillCandidates',
        'distillCandidateRelease', 'distillCandidateReject', 'distillView', 'setDistillParticipate',
        'domains', 'sessionDomain', 'selectDomain',
      ].map(m => [m, record('eternaMemory', m)])),
      eternaCompaction: Object.fromEntries(['state', 'recentCheckpoints', 'updateConfig'].map(m => [m, record('eternaCompaction', m)])),
      eternaUsageStats: { stats: record('eternaUsageStats', 'stats') },
      llmDoctor: Object.fromEntries(['report', 'probeModel', 'probeCapabilityPath'].map(m => [m, record('llmDoctor', m)])),
      credentialsController: Object.fromEntries(['describe', 'set', 'unset'].map(m => [m, record('credentialsController', m)])),
      settingsController: { openSettingsDocument: record('settingsController', 'openSettingsDocument') },
      workspaceController: Object.fromEntries(['archiveAllSessions'].map(m => [m, record('workspaceController', m)])),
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
    registerTenantGuards({
      store, session, reflect, tenantRoot: join(dir, 'workspaces'),
      audit: event => auditEvents.push(event),
    }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function call(path: string, cookie: string | undefined, args: Record<string, unknown> = {}): Promise<RpcOut> {
    const route = routes.get(path)
    expect(route, `route ${path} not registered`).toBeDefined()
    const request = new Request(`http://app.local${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: path.slice('/api/'.length), payload: { args } }),
    })
    const response = await route!.fetch(request)
    expect(response.status).toBe(200)
    return await response.json() as RpcOut
  }

  it('未登录 → tenant/unauthenticated 帧(守卫 identity 仅来自 cookie)', async () => {
    const out = await call('/api/eternaMemory/state', undefined)
    expect(out.result).toMatchObject({ ok: false, error: { code: 'tenant/unauthenticated' } })
    expect(calls).toHaveLength(0)
  })

  it('memory admin 面:非 admin → forbidden 形状 + 审计 + 零直调;admin 放行并带 eterna-user principal', async () => {
    for (const endpoint of ['state', 'updateConfig', 'distillReport', 'distillEnable', 'distillRun', 'distillCandidates', 'distillCandidateRelease', 'distillCandidateReject']) {
      const denied = await call(`/api/eternaMemory/${endpoint}`, aliceCookie, { payload: { enabled: true, id: 'c1' } })
      expect(denied.result, endpoint).toMatchObject({ ok: true, value: { ok: false, code: 'forbidden' } })
    }
    expect(calls).toHaveLength(0)
    expect(auditEvents.filter(e => e.detail?.action === 'memory.state.denied')).toHaveLength(1)

    const ok = await call('/api/eternaMemory/updateConfig', adminCookie, { payload: { portraitEnabled: true } })
    expect(ok.result).toMatchObject({ ok: true, value: { ok: true, echo: 'eternaMemory/updateConfig' } })
    expect(calls[0]).toMatchObject({ key: 'eternaMemory', method: 'updateConfig', args: [{ portraitEnabled: true }] })
    expect(calls[0]?.invocation).toEqual({ peer: { principal: { kind: 'eterna-user', userId: adminId } } })
  })

  it('memory 本人面:distillView/setDistillParticipate 登录即可,带本人 invocation', async () => {
    await call('/api/eternaMemory/distillView', aliceCookie)
    await call('/api/eternaMemory/setDistillParticipate', aliceCookie, { payload: { participate: false } })
    expect(calls.map(c => c.method)).toEqual(['distillView', 'setDistillParticipate'])
    expect(calls[0]?.invocation).toEqual({ peer: { principal: { kind: 'eterna-user', userId: aliceId } } })
    expect(calls[1]?.args).toEqual([{ participate: false }])
  })

  it('memory 会话域:本人 sessionId 放行;他人 sessionId → forbidden 形状 + 零直调;缺失 sessionId → invalid', async () => {
    await call('/api/eternaMemory/sessionDomain', aliceCookie, { payload: { sessionId: 's-alice' } })
    await call('/api/eternaMemory/selectDomain', aliceCookie, { payload: { sessionId: 's-alice', domainKey: 'coding' } })
    await call('/api/eternaMemory/domains', aliceCookie, { payload: { sessionId: 's-alice' } })
    expect(calls.map(c => c.method)).toEqual(['sessionDomain', 'selectDomain', 'domains'])

    calls = []
    const foreign = await call('/api/eternaMemory/selectDomain', aliceCookie, { payload: { sessionId: 's-other', domainKey: 'coding' } })
    expect(foreign.result).toMatchObject({ ok: true, value: { ok: false, code: 'forbidden' } })
    const foreignDomains = await call('/api/eternaMemory/domains', aliceCookie, { payload: { sessionId: 's-other' } })
    expect(foreignDomains.result).toMatchObject({ ok: true, value: { ok: false, code: 'forbidden' } })
    const foreignSession = await call('/api/eternaMemory/sessionDomain', aliceCookie, { payload: { sessionId: 's-other' } })
    expect(foreignSession.result).toMatchObject({ ok: true, value: { ok: false, code: 'forbidden' } })
    expect(calls).toHaveLength(0)
    expect(auditEvents.filter(e => e.detail?.action === 'memory.session.denied')).toHaveLength(3)

    const missing = await call('/api/eternaMemory/sessionDomain', aliceCookie, { payload: {} })
    expect(missing.result).toMatchObject({ ok: true, value: { ok: false, code: 'invalid' } })
    expect(calls).toHaveLength(0)
  })

  it('compaction 三端点:非 admin forbidden + 零直调;admin 放行', async () => {
    for (const endpoint of ['state', 'recentCheckpoints', 'updateConfig']) {
      const denied = await call(`/api/eternaCompaction/${endpoint}`, aliceCookie, { payload: { limit: 8 } })
      expect(denied.result, endpoint).toMatchObject({ ok: true, value: { ok: false, code: 'forbidden' } })
    }
    expect(calls).toHaveLength(0)
    const ok = await call('/api/eternaCompaction/recentCheckpoints', adminCookie, { payload: { limit: 8 } })
    expect(ok.result).toMatchObject({ ok: true, value: { ok: true } })
    expect(calls[0]?.args).toEqual([{ limit: 8 }])
    expect(calls[0]?.invocation).toEqual({ peer: { principal: { kind: 'eterna-user', userId: adminId } } })
  })

  it('usage-stats:登录即可;守卫把真实登录者(非 owner)作为 principal 交给网关', async () => {
    const out = await call('/api/eternaUsageStats/stats', aliceCookie)
    expect(out.result).toMatchObject({ ok: true, value: { echo: 'eternaUsageStats/stats' } })
    expect(calls[0]?.invocation).toEqual({ peer: { principal: { kind: 'eterna-user', userId: aliceId } } })
  })

  it('llmDoctor:非 admin 一律 denied 帧 + 零直调;admin health/probe/probe-capability 放行', async () => {
    for (const endpoint of ['health', 'probe', 'probe-capability']) {
      const denied = await call(`/api/llmDoctor/${endpoint}`, aliceCookie, { input: { provider: 'x', model: 'y' } })
      expect(denied.result, endpoint).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    }
    expect(calls).toHaveLength(0)
    await call('/api/llmDoctor/health', adminCookie)
    await call('/api/llmDoctor/probe', adminCookie, { input: { provider: 'p', model: 'm' } })
    await call('/api/llmDoctor/probe-capability', adminCookie, { input: { path: { capability: 'chat' } } })
    expect(calls.map(c => c.method)).toEqual(['report', 'probeModel', 'probeCapabilityPath'])
    expect(calls[1]?.args).toEqual([{ provider: 'p', model: 'm' }])
    expect(calls[2]?.args).toEqual([{ path: { capability: 'chat' } }])
  })

  it('credentials:describe 登录可读;set/unset 非 admin 拒并审计(不记录值),admin 放行', async () => {
    await call('/api/credentials/describe', aliceCookie, { refs: ['OPENAI_API_KEY'] })
    expect(calls[0]).toMatchObject({ key: 'credentialsController', method: 'describe', args: [['OPENAI_API_KEY']] })

    const deniedSet = await call('/api/credentials/set', aliceCookie, { ref: 'OPENAI_API_KEY', value: 'sk-secret-value' })
    expect(deniedSet.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    const deniedUnset = await call('/api/credentials/unset', aliceCookie, { ref: 'OPENAI_API_KEY' })
    expect(deniedUnset.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls).toHaveLength(1)
    const serializedAudit = JSON.stringify(auditEvents)
    expect(serializedAudit).not.toContain('sk-secret-value')
    expect(serializedAudit).toContain('credentials.set.denied')

    await call('/api/credentials/set', adminCookie, { ref: 'OPENAI_API_KEY', value: 'sk-admin-value' })
    await call('/api/credentials/unset', adminCookie, { ref: 'OPENAI_API_KEY' })
    expect(calls.map(c => c.method)).toEqual(['describe', 'set', 'unset'])
    expect(JSON.stringify(auditEvents)).not.toContain('sk-admin-value')
  })

  it('settings/openSettingsDocument 非 admin 拒;admin 调用带 signal', async () => {
    const denied = await call('/api/settings/openSettingsDocument', aliceCookie)
    expect(denied.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls).toHaveLength(0)
    const ok = await call('/api/settings/openSettingsDocument', adminCookie)
    expect(ok.result).toMatchObject({ ok: true, value: { ok: true } })
    expect(calls[0]).toMatchObject({ key: 'settingsController', method: 'openSettingsDocument' })
    expect(calls[0]?.args.length).toBe(1)
  })

  it('workspace/archiveAllSessions:他人 workspaceId denied + 零直调;本人放行;directoryPicker/pick 恒拒', async () => {
    const foreign = await call('/api/workspace/archiveAllSessions', aliceCookie, { request: { workspaceId: 'w-other' } })
    expect(foreign.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls).toHaveLength(0)
    await call('/api/workspace/archiveAllSessions', aliceCookie, { request: { workspaceId: 'w-alice' } })
    expect(calls[0]).toMatchObject({ key: 'workspaceController', method: 'archiveAllSessions' })
    const pick = await call('/api/directoryPicker/pick', aliceCookie)
    expect(pick.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
  })
})
