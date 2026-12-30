/**
 * 面板账号隔离守卫(2026-11-17,PR#84 部署复验补丁):unary SRC 通道 principal 恒
 * owner(mux 换血只作用流通道),后端隔离必须落在 access 守卫层(身份=cookie):
 * - /api/eternaPanel/snapshot:按登录身份组装(admin 全局;普通账号本人记忆/知识库/
 *   会话),堵住登录后直调拿全局快照的旁路;
 * - /api/eternaPanel/{review,reviewForAccount,trackCorrection}:裸网关直调 admin-only
 *   (客户端走 /api/eternaMemory/* 守卫端);
 * - /api/eternaPanel/{chips,chipsSave}(2026-11-20 流程启动条,每用户一套):登录即可,
 *   face {account, root} 由守卫按 cookie 解析(只落本人用户根);
 * - /api/loopPrompt/*(13 端点):非 admin 一律 tenant/denied,admin 直调网关方法
 *   (args.input 语义与网关 SRC 派发一致)。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '../src/password.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'
import { EternaMemoryGateway } from '../../memory/src/admin-plugin.ts'

const LOOP_PROMPT_ENDPOINTS = [
  'snapshot', 'trace', 'prompt-get', 'prompt-save', 'prompt-versions', 'prompt-rollback',
  'prompt-export', 'prompt-import', 'session-snapshot', 'ai-status', 'ai-polish', 'ai-review', 'ai-proposal',
] as const

describe('面板/工坊账号隔离守卫(unary 通道身份在 cookie)', () => {
  let dir = ''
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let adminId = 0
  let userId = 0
  const snapshotIdentities: Array<{ account: string; admin: boolean; ownedSessionIds: readonly string[] }> = []
  const loopCalls: Array<{ method: string; arg: unknown }> = []
  const panelCalls: Array<{ method: string; arg: unknown }> = []
  // 服务面挂在 describe 级(守卫 reflect 闭包动态查表——测试内改写即对既有路由生效)
  let services: Record<string, Record<string, (...args: never[]) => unknown>>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-panel-guard-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('panel-guard-secret-panel-guard-0'))
    const admin = store.createUserWithSuffix({ account: 'root', password: 'password8', role: 'admin' })
    const user = store.createUserWithSuffix({ account: 'alice', password: 'password8', role: 'user' })
    adminId = admin.user.id
    userId = user.user.id
    store.recordSession('s-alice-1', userId, null)
    snapshotIdentities.length = 0
    loopCalls.length = 0
    panelCalls.length = 0
    services = {
      'eterna-panel-accounts': {
        snapshotForUser: (identity: never) => {
          snapshotIdentities.push(identity)
          return { generatedAt: 'x', memory: {}, knowledge: {}, observability: {}, governance: {}, tools: [], workspace: '/w' }
        },
      },
      'loopPrompt': {
        snapshot: (...args: never[]) => { loopCalls.push({ method: 'snapshot', arg: args[0] }); return { entries: [] } },
        promptGet: (...args: never[]) => { loopCalls.push({ method: 'promptGet', arg: args[0] }); return { persona: {} } },
        trace: (...args: never[]) => { loopCalls.push({ method: 'trace', arg: args[0] }); return { sessions: [] } },
      },
      'eternaPanel': {
        review: (...args: never[]) => { panelCalls.push({ method: 'review', arg: args[0] }); return { ok: true } },
      },
    }
    const reflect = { get: (key: string): unknown => services[key] }
    routes = new Map()
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: join(dir, 'workspaces'), audit: () => {} }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function cookieFor(userIdFor: number): string {
    const user = store.getUserById(userIdFor)
    return `eterna_session=${session.issue({ userId: userIdFor, passwordVersion: user?.passwordVersion ?? 1 })}`
  }

  async function call(path: string, actor: 'admin' | 'user' | undefined, payloadArgs: Record<string, unknown>) {
    const handler = routes.get(path)
    if (handler === undefined) throw new Error(`route not registered: ${path}`)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (actor !== undefined) headers.cookie = cookieFor(actor === 'admin' ? adminId : userId)
    const response = await handler.fetch(new Request(`http://app.local${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'client-request', rpcId: 'g1', method: path.slice(5), payload: { args: payloadArgs } }),
    }))
    const result = JSON.parse(await response.text()) as { result?: Record<string, unknown> }
    return result.result as { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
  }

  it('/api/eternaPanel/snapshot:普通账号按 cookie 身份组装(本人会话集),admin 全局', async () => {
    const userOutcome = await call('/api/eternaPanel/snapshot', 'user', {})
    expect(userOutcome.ok).toBe(true)
    expect(snapshotIdentities.at(-1)).toEqual({ account: 'alice', admin: false, ownedSessionIds: ['s-alice-1'] })
    const adminOutcome = await call('/api/eternaPanel/snapshot', 'admin', {})
    expect(adminOutcome.ok).toBe(true)
    expect(snapshotIdentities.at(-1)).toEqual({ account: 'root', admin: true, ownedSessionIds: [] })
    // 未登录 → 统一未认证帧
    const anonymous = await call('/api/eternaPanel/snapshot', undefined, {})
    expect(anonymous.error?.code).toBe('tenant/unauthenticated')
  })

  it('提示词工坊 13 端点:普通账号一律 tenant/denied 且零直调;admin 直调网关(args.input)', async () => {
    for (const endpoint of LOOP_PROMPT_ENDPOINTS) {
      const outcome = await call(`/api/loopPrompt/${endpoint}`, 'user', { input: {} })
      expect(outcome.ok, endpoint).toBe(false)
      expect(outcome.error?.code, endpoint).toBe('tenant/denied')
      expect(outcome.error?.message, endpoint).toContain('提示词工坊仅管理员可用')
    }
    expect(loopCalls).toHaveLength(0)
    // admin 直调:参数按方法名从 args.input 取(带参端点);无参端点 input 缺席即 undefined
    const adminSnapshot = await call('/api/loopPrompt/snapshot', 'admin', {})
    expect(adminSnapshot).toEqual({ ok: true, value: { entries: [] } })
    const adminGet = await call('/api/loopPrompt/prompt-get', 'admin', { input: { entryId: 'preset.standard.persona' } })
    expect(adminGet.ok).toBe(true)
    expect(loopCalls).toEqual([
      { method: 'snapshot', arg: undefined },
      { method: 'promptGet', arg: { entryId: 'preset.standard.persona' } },
    ])
  })

  it('面板写端点裸网关直调:普通账号 denied,admin 透传 gateway(payload 语义)', async () => {
    const denied = await call('/api/eternaPanel/review', 'user', { payload: { id: 1, decision: 'approved' } })
    expect(denied.error?.code).toBe('tenant/denied')
    expect(panelCalls).toHaveLength(0)
    const allowed = await call('/api/eternaPanel/review', 'admin', { payload: { id: 1, decision: 'approved' } })
    expect(allowed.ok).toBe(true)
    expect(panelCalls).toEqual([{ method: 'review', arg: { id: 1, decision: 'approved' } }])
  })

  it('记忆批量裁决守卫 /api/eternaMemory/reviewBatch:按 cookie 账号路由逐条 review;单条异常不拖死整批', async () => {
    const calls: Array<{ account: string; id: number; decision: string }> = []
    services['eterna-memory-accounts'] = {
      accountOfUser: () => 'alice',
      reviewForAccount: (account: string, id: number, decision: string) => {
        calls.push({ account, id, decision })
        if (id === 3) throw new Error('模拟单条失败')
        return { id, reviewState: decision }
      },
    }
    const outcome = await call('/api/eternaMemory/reviewBatch', 'user', { ids: [1, 2, 2, 3], decision: 'approved' })
    expect(outcome.ok).toBe(true)
    expect(outcome.value).toMatchObject({
      ok: false,
      reviewed: 3,
      changed: 2,
      failures: [{ id: 3, message: '模拟单条失败' }],
    })
    expect(calls.map(entry => entry.id)).toEqual([1, 2, 3]) // 重复 id 去重
    expect(calls.every(entry => entry.account === 'alice' && entry.decision === 'approved')).toBe(true)

    // 载荷校验:空数组 / 坏 id / 坏 decision / 超上限
    expect((await call('/api/eternaMemory/reviewBatch', 'user', { ids: [], decision: 'approved' })).ok).toBe(false)
    expect((await call('/api/eternaMemory/reviewBatch', 'user', { ids: [-1], decision: 'approved' })).ok).toBe(false)
    expect((await call('/api/eternaMemory/reviewBatch', 'user', { ids: [1], decision: 'delete' })).ok).toBe(false)
    expect((await call('/api/eternaMemory/reviewBatch', 'user', { ids: Array.from({ length: 201 }, (_, i) => i), decision: 'approved' })).ok).toBe(false)
    // 未登录 → 统一未认证帧;路由面缺席 → 中文失败帧
    expect((await call('/api/eternaMemory/reviewBatch', undefined, { ids: [1], decision: 'approved' })).error?.code).toBe('tenant/unauthenticated')
    delete services['eterna-memory-accounts']
    const missing = await call('/api/eternaMemory/reviewBatch', 'user', { ids: [1], decision: 'approved' })
    expect(missing.ok).toBe(false)
    expect(missing.error?.message).toContain('记忆路由面未挂载')
  })

  it('流程启动条配置(2026-11-20,每用户各自一套):读/写 face 按 cookie 身份落到本人用户根', async () => {
    const chipsCalls: Array<{ method: string; face: { account: string; root: string }; input?: unknown }> = []
    // 追加 chips 两守卫通道方法(守卫 reflect 动态查表,改写即生效);root 断言=守卫解析的本人根
    const rootOf = (account: string): string => join(dir, 'workspaces', account)
    services['eternaPanel'] = {
      ...services['eternaPanel'],
      chipsForUser: (face: never) => {
        const f = face as { account: string; root: string }
        chipsCalls.push({ method: 'chipsForUser', face: f })
        return { revision: 0, visible: true, chips: [] }
      },
      saveChipsForUser: (face: never, input: unknown) => {
        const f = face as { account: string; root: string }
        chipsCalls.push({ method: 'saveChipsForUser', face: f, input })
        return { ok: true, config: { revision: 1, visible: true, chips: [] } }
      },
    }

    // 读:登录即可;face={account, root} 由守卫从 cookie 解析,客户端传参不采信
    const read = await call('/api/eternaPanel/chips', 'user', { bogus: 'payload 里的任何东西都不应到达 face' })
    expect(read.ok).toBe(true)
    expect(chipsCalls.at(-1)).toEqual({ method: 'chipsForUser', face: { account: 'alice', root: rootOf('alice') } })
    // 写:普通账号只落本人根;input 原样透传(校验在网关侧 chips-store)
    const save = await call('/api/eternaPanel/chipsSave', 'user', { input: { revision: 0, visible: true, chips: [] } })
    expect(save.ok).toBe(true)
    expect(chipsCalls.at(-1)).toEqual({
      method: 'saveChipsForUser',
      face: { account: 'alice', root: rootOf('alice') },
      input: { revision: 0, visible: true, chips: [] },
    })
    // 另一账号(admin)写:root=root 自己的根,绝不串到 alice
    await call('/api/eternaPanel/chipsSave', 'admin', { input: { revision: 0, visible: false, chips: [] } })
    expect(chipsCalls.at(-1)?.face).toEqual({ account: 'root', root: rootOf('root') })
    // 未登录 → 统一未认证帧
    const anonymous = await call('/api/eternaPanel/chips', undefined, {})
    expect(anonymous.error?.code).toBe('tenant/unauthenticated')
    expect(chipsCalls.filter(entry => entry.method === 'chipsForUser')).toHaveLength(1)
  })

  it('流程启动条配置:网关缺席(插件未启用)→ failureFrame 中文原因', async () => {
    services['eternaPanel'] = {}
    const read = await call('/api/eternaPanel/chips', 'user', {})
    expect(read.ok).toBe(false)
    expect(read.error?.message).toContain('面板网关未挂载')
    const save = await call('/api/eternaPanel/chipsSave', 'user', { input: {} })
    expect(save.ok).toBe(false)
    expect(save.error?.message).toContain('面板网关未挂载')
  })

  it('流程启动条:多账号各解析到独立 root,配置绝不互相可见(2026-12-02 用户要求)', async () => {
    // 建第二个普通账号:两个 user 角色账号 + 一个 admin,三次调用必须拿到三个不同 root。
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8', role: 'user' })
    const bobId = bob.user.id
    // 真实落盘面(不用桩):网关方法直接读写守卫解析出的 root
    const files = new Map<string, unknown>()
    services['eternaPanel'] = {
      chipsForUser: (face: never) => {
        const f = face as { account: string; root: string }
        return files.get(`${f.account}@${f.root}`) ?? { revision: 0, visible: true, chips: [] }
      },
      saveChipsForUser: (face: never, input: unknown) => {
        const f = face as { account: string; root: string }
        files.set(`${f.account}@${f.root}`, { revision: 1, ...(input as object) })
        return { ok: true, config: { revision: 1, ...(input as object) } }
      },
    }

    const callAsBob = async (path: string, payloadArgs: Record<string, unknown>) => {
      const handler = routes.get(path)
      if (handler === undefined) throw new Error(`route not registered: ${path}`)
      const user = store.getUserById(bobId)
      const response = await handler.fetch(new Request(`http://app.local${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `eterna_session=${session.issue({ userId: bobId, passwordVersion: user?.passwordVersion ?? 1 })}` },
        body: JSON.stringify({ type: 'client-request', rpcId: 'g1', method: path.slice(5), payload: { args: payloadArgs } }),
      }))
      const result = JSON.parse(await response.text()) as { result?: unknown }
      return result.result as { ok?: boolean; value?: unknown }
    }

    // alice 写自己的;bob 首读必须为空(不继承)
    await call('/api/eternaPanel/chipsSave', 'user', {
      input: { revision: 0, visible: true, chips: [{ id: 'c-alice', title: 'Alice流程', kickoff: 'alice', enabled: true }] },
    })
    const bobFirst = await callAsBob('/api/eternaPanel/chips', {})
    expect((bobFirst.value as { chips?: unknown[] }).chips).toEqual([])

    // bob 写入后:两边各归各
    await callAsBob('/api/eternaPanel/chipsSave', {
      input: { revision: 0, visible: true, chips: [{ id: 'c-bob', title: 'Bob流程', kickoff: 'bob', enabled: true }] },
    })
    const aliceBack = await call('/api/eternaPanel/chips', 'user', {})
    const bobBack = await callAsBob('/api/eternaPanel/chips', {})
    expect((aliceBack.value as { chips: { id: string }[] }).chips.map(c => c.id)).toEqual(['c-alice'])
    expect((bobBack.value as { chips: { id: string }[] }).chips.map(c => c.id)).toEqual(['c-bob'])

    // 落盘键含 account + root:三个账号 = 三个独立命名空间,不可能撞
    const keys = [...files.keys()]
    expect(keys).toContain('alice@' + join(dir, 'workspaces', 'alice'))
    expect(keys).toContain('bob@' + join(dir, 'workspaces', 'bob'))
    expect(new Set(keys.map(k => k.split('@')[1])).size).toBe(keys.length)
  })
  it('M-3/M-12:/api/eternaMemory/{domains,sessionDomain,selectDomain} 挂真实网关:合法账号按会话账号库投影;未知会话不回落部署根库', async () => {
    // 真实 EternaMemoryGateway(非桩):解析账号路由/会话域面均由网关自身实现。
    const rootDb = join(dir, 'deploy-root', '.eterna', 'memory.sqlite3')
    const aliceDb = join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3')
    const accounts = {
      accountOfUser: (id: number) => (id === userId ? 'alice' : undefined),
      accountOfSession: (sessionId: string) => (sessionId === 's-alice-1' ? 'alice' : undefined),
      dbPathForAccount: (account: string) => (account === 'alice' ? aliceDb : undefined),
    }
    const domainState: { current: string | null } = { current: 'deploy' }
    const domainFaceCalls: string[] = []
    const domainFace = {
      domainOf: () => domainState.current ?? undefined,
      sessionDomainView: () => ({ domainKey: domainState.current, overridden: false }),
      overrideDomain: (_sessionId: string, domainKey: string | null) => {
        domainFaceCalls.push(domainKey === null ? 'clear' : `select:${domainKey}`)
        domainState.current = domainKey
        return { domainKey }
      },
      listRegisteredDomains: () => [{ domainKey: 'deploy', label: '部署' }],
    }
    const gateway = Object.create(EternaMemoryGateway.prototype) as EternaMemoryGateway
    Object.defineProperty(gateway, 'ctx', { value: { get: () => undefined } })
    Object.defineProperty(gateway, 'deps', {
      value: { dbPath: rootDb, accountsFace: () => accounts, sessionDomainFace: () => domainFace },
    })
    services['eternaMemory'] = gateway as unknown as Record<string, (...args: never[]) => unknown>

    // 合法账号 + 本人会话:三个端点都经真实网关正常返回(不读部署根库)
    const domainsOut = await call('/api/eternaMemory/domains', 'user', { payload: { sessionId: 's-alice-1' } })
    expect(domainsOut.ok).toBe(true)
    expect(domainsOut.value).toMatchObject({ ok: true, domains: [] })
    const sessionOut = await call('/api/eternaMemory/sessionDomain', 'user', { payload: { sessionId: 's-alice-1' } })
    expect(sessionOut.ok).toBe(true)
    expect(sessionOut.value).toEqual({ ok: true, domainKey: 'deploy', overridden: false })
    const selectOut = await call('/api/eternaMemory/selectDomain', 'user', { payload: { sessionId: 's-alice-1', domainKey: 'deploy' } })
    expect(selectOut.ok).toBe(true)
    expect(selectOut.value).toEqual({ ok: true, domainKey: 'deploy', overridden: false })
    expect(domainFaceCalls).toEqual(['select:deploy'])

    // 账号面存在但会话未映射账号:网关 fail-closed(不回落 rootDb)
    store.recordSession('s-alice-unmapped', userId, null)
    const unmapped = await call('/api/eternaMemory/domains', 'user', { payload: { sessionId: 's-alice-unmapped' } })
    expect(unmapped.ok).toBe(true)
    expect(unmapped.value).toMatchObject({ ok: false, code: 'unavailable' })

    // m-12:同一真实网关下,存量非法账号 `..` 的 domains/sessionDomain/selectDomain
    // 一律在守卫层 tenant/denied(零触达网关/账号面/会话域面,不读 rootDb)。
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId = 0
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('..', 'legacy', hashPassword('password8'), 'user')
      legacyId = (raw.prepare("SELECT id FROM users WHERE account = '..'").get() as { id: number }).id
    } finally {
      raw.close()
    }
    store.recordSession('s-legacy-real', legacyId, null)
    const legacyCookie = cookieFor(legacyId)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const faceCallsBefore = [...domainFaceCalls]
    try {
      for (const [path, payload] of [
        ['/api/eternaMemory/domains', { sessionId: 's-legacy-real' }],
        ['/api/eternaMemory/domains', {}],
        ['/api/eternaMemory/sessionDomain', { sessionId: 's-legacy-real' }],
        ['/api/eternaMemory/selectDomain', { sessionId: 's-legacy-real', domainKey: 'deploy' }],
      ] as const) {
        const handler = routes.get(path)
        if (handler === undefined) throw new Error(`route not registered: ${path}`)
        const response = await handler.fetch(new Request(`http://app.local${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: legacyCookie },
          body: JSON.stringify({ type: 'client-request', rpcId: 'g-legacy-real', method: path.slice(5), payload: { args: { payload } } }),
        }))
        const result = (JSON.parse(await response.text()) as { result: { ok?: boolean; error?: { code?: string } } }).result
        expect(result.ok, path).toBe(false)
        expect(result.error?.code, path).toBe('tenant/denied')
      }
      expect(domainFaceCalls).toEqual(faceCallsBefore)
      expect(errorSpy.mock.calls.some(args => String(args[0]).includes('/api/eternaMemory 拒绝非法账号'))).toBe(true)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('存量 .. 账号请求 /api/eternaMemory/*:全部 tenant/denied 且零触达账号面、不建越界目录', async () => {
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId = 0
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('..', 'legacy', hashPassword('password8'), 'user')
      legacyId = (raw.prepare("SELECT id FROM users WHERE account = '..'").get() as { id: number }).id
    } finally {
      raw.close()
    }
    store.recordSession('s-legacy', legacyId, null)
    const calls: string[] = []
    services['eterna-memory-accounts'] = {
      viewForAccount: () => { calls.push('view'); return {} },
      reviewForAccount: () => { calls.push('review'); return null },
      recordCorrectionFor: () => { calls.push('correction') },
    }
    const cookie = cookieFor(legacyId)
    const handlerCache = routes
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const invoke = async (path: string, payloadArgs: Record<string, unknown>) => {
        const handler = handlerCache.get(path)
        if (handler === undefined) throw new Error(`route not registered: ${path}`)
        const response = await handler.fetch(new Request(`http://app.local${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ type: 'client-request', rpcId: 'g-legacy', method: path.slice(5), payload: { args: payloadArgs } }),
        }))
        return (JSON.parse(await response.text()) as { result: { ok?: boolean; error?: { code?: string; message?: string } } }).result
      }
      for (const [path, args] of [
        ['/api/eternaMemory/accountSnapshot', {}],
        ['/api/eternaMemory/review', { id: 1, decision: 'approved' }],
        ['/api/eternaMemory/reviewBatch', { ids: [1], decision: 'approved' }],
        ['/api/eternaMemory/trackCorrection', { section: 'user', keyHint: 'k' }],
        ['/api/eternaMemory/domains', { payload: { sessionId: 's-legacy' } }],
        ['/api/eternaMemory/domains', { payload: {} }],
        ['/api/eternaMemory/sessionDomain', { payload: { sessionId: 's-legacy' } }],
        ['/api/eternaMemory/selectDomain', { payload: { sessionId: 's-legacy', domainKey: 'deploy' } }],
      ] as const) {
        const out = await invoke(path, args)
        expect(out.ok, path).toBe(false)
        expect(out.error?.code, path).toBe('tenant/denied')
      }
      expect(calls).toEqual([])
      // tenantRoot=dir/workspaces;.. 账号父目录 dir 下不得出现 .eterna/NOTES
      expect(existsSync(join(dir, '.eterna'))).toBe(false)
      expect(existsSync(join(dir, 'NOTES'))).toBe(false)
      expect(errorSpy.mock.calls.some(args => String(args[0]).includes('/api/eternaMemory 拒绝非法账号'))).toBe(true)
    } finally {
      errorSpy.mockRestore()
    }
  })

})
