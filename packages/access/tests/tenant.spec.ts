/**
 * 租户守卫门禁:归属判定/路径钳制/直调转交/记账与迁移。
 * 真实 store+session,服务用记录器替身(reflect 反射面同构)。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import type { AccessAuditEvent } from '../src/audit.ts'
import {
  ensureFirstSession, ensureTenantWorkspace, registerTenantGuards, userRootFor, WorkspaceRootError, type TenantFetchRegistry,
} from '../src/tenant.ts'

interface RecordedCall {
  readonly service: string
  readonly method: string
  readonly params: unknown[]
  result?: unknown
}

describe('tenant 守卫', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let calls: RecordedCall[]
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let bobId: number
  let root: string
  // modelCatalog 专路测试注入口:配置行清单(缺省 undefined=纯透传)与上游返回值
  let configEditorConfiguration: unknown
  let upstreamCatalog: Record<string, unknown>
  // sessionPreset 表:供 selectModel / modelCatalog(sessionId) 读取当前会话预设
  let sessionPresets: Map<string, string | undefined>
  // 个人 MCP 补挂戏份(ensurePersonalMcp):只记 id,不测 runtime 本体
  let personalMounts: string[]
  let audits: AccessAuditEvent[]
  // #260 m-9:模拟控制器回传越界 path 的覆盖钩子(缺省按请求路径回传)
  let createWorkspaceResult: ((request: { path: string }) => unknown) | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-tenant-'))
    store = new UserStore(join(dir, 'users.db'))
    calls = []
    routes = new Map()
    audits = []
    configEditorConfiguration = undefined
    createWorkspaceResult = undefined
    sessionPresets = new Map()
    upstreamCatalog = {
      default: { provider: 'litellm', model: 'glm-flash' },
      routableProviders: ['litellm'],
      groups: [{ id: 'litellm', name: '企业模型网关（LiteLLM）', models: [
        { id: 'glm-flash', name: 'GLM Flash' },
        { id: 'glm-vision', name: 'GLM Vision' },
        { id: 'glm-catalog-vision', name: 'GLM Catalog Vision' },
      ] }],
      failures: [{ id: 'ghost', name: '幽灵路由', message: 'no key' }],
    }
    session = new SessionService(Buffer.from('tenant-secret-tenant-secret-000'))
    root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    aliceId = alice.user.id
    bobId = bob.user.id
    const services: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
      workspaceController: {
        create: (requestRaw: unknown) => {
          calls.push({ service: 'workspaceController', method: 'create', params: [requestRaw] })
          const request = requestRaw as { path: string }
          if (createWorkspaceResult !== undefined) return createWorkspaceResult(request)
          return { workspace: { workspaceId: `w-${calls.length}`, path: request.path, title: 'x' }, created: true }
        },
        delete: (request: unknown) => {
          calls.push({ service: 'workspaceController', method: 'delete', params: [request] })
          return { workspaceId: (request as { workspaceId: string }).workspaceId }
        },
        rename: (request: unknown) => {
          calls.push({ service: 'workspaceController', method: 'rename', params: [request] })
          return { workspaceId: 'w-1' }
        },
      },
      directoryPickerController: {
        list: (pathRaw: unknown) => {
          calls.push({ service: 'directoryPickerController', method: 'list', params: [pathRaw] })
          return { entries: [] }
        },
        createDirectory: (pathRaw: unknown, nameRaw: unknown) => {
          calls.push({ service: 'directoryPickerController', method: 'createDirectory', params: [pathRaw, nameRaw] })
          return join(pathRaw as string, nameRaw as string)
        },
      },
      sessionController: {
        create: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'create', params: [request] })
          return { sessionId: `s-${calls.length}` }
        },
        // 同构真实控制器契约:prompt(request, signal) 首行即 signal.throwIfAborted();
        // 守卫漏传 signal 必须在此炸出(回归:发送会话必挂的根因一)。
        prompt: (request: unknown, signal: unknown) => {
          if (!(signal instanceof AbortSignal)) {
            throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')")
          }
          calls.push({ service: 'sessionController', method: 'prompt', params: [request, signal] })
          return { accepted: true }
        },
        modelCatalog: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'modelCatalog', params: [request] })
          return upstreamCatalog
        },
        selectModel: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'selectModel', params: [request] })
          return { selected: true }
        },
        // 上游真形状(dsh-api-session-controller lib/index.js 的 projections():
        // { kind:'sequenced', asOfSeq, values:{agentPreset} } | null)。夹具曾照抄
        // 我们自己的错读法写成 { projections:{ agentPreset } },于是「文生图/视频生成
        // 预设下选生成模型恒被拒」在单测里恒绿、在生产恒红。
        projections: (request: unknown) => {
          const sid = (request as { sessionId?: string } | undefined)?.sessionId
          const preset = sid === undefined ? undefined : sessionPresets.get(sid)
          return {
            kind: 'sequenced',
            asOfSeq: 1,
            values: preset === undefined ? {} : { agentPreset: preset },
          }
        },
      },
      configEditor: {
        configuration: () => configEditorConfiguration,
      },
      sessionSkillCatalog: {
        list: (request: unknown) => {
          calls.push({ service: 'sessionSkillCatalog', method: 'list', params: [request] })
          return { skills: [{ name: 'smoke-skill' }] }
        },
      },
      // 多模态目录管理面(2026-12-10):守卫只做角色门,数据面全委派本替身。
      eternaImageGen: {
        catalog: () => ({
          image: [{ id: 'nano-banana-3', name: 'Nano Banana 3', kind: 'image', available: true }],
          video: [{ id: 'magi-2', name: 'MAGI-2', kind: 'video', available: true }],
          defaultImageModel: 'nano-banana-3',
          defaultVideoModel: 'magi-2',
        }),
        catalogConfig: () => undefined,
        saveCatalog: (input: unknown) => {
          calls.push({ service: 'eternaImageGen', method: 'saveCatalog', params: [input] })
          return { ok: true, catalog: { image: [{ id: 'x' }], video: [{ id: 'y' }] } }
        },
        discoverFromGateway: async (options: unknown) => {
          calls.push({ service: 'eternaImageGen', method: 'discoverFromGateway', params: [options] })
          return { ok: true, discovered: [{ id: 'new-one', kind: 'image' }], committed: true }
        },
      },
    }
    const reflect = { get: (key: string): unknown => services[key] }
    const registry: TenantFetchRegistry = {
      register: (route) => {
        routes.set(route.path, route)
        return () => Promise.resolve()
      },
    }
    personalMounts = []
    registerTenantGuards({
      store, session, reflect, tenantRoot: root,
      audit: (event) => { audits.push(event) },
      ensurePersonalMcp: async (sessionId) => { personalMounts.push(sessionId) },
    }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function cookieFor(userId: number): string {
    const user = store.getUserById(userId)
    return `eterna_session=${session.issue({ userId, passwordVersion: user?.passwordVersion ?? 1 })}`
  }

  interface CallOutcome {
    readonly status: number
    readonly result: Record<string, unknown> | undefined
  }

  async function call(path: string, account: string | undefined, payloadArgs: Record<string, unknown>): Promise<CallOutcome> {
    const handler = routes.get(path)
    if (handler === undefined) throw new Error(`route not registered: ${path}`)
    const request = new Request(`http://app.local${path}`, {
      method: 'POST',
      headers: account === undefined ? { 'content-type': 'application/json' } : { 'content-type': 'application/json', cookie: cookieFor(account === 'alice' ? aliceId : bobId) },
      body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: path.slice(5), payload: { args: payloadArgs } }),
    })
    const response = await handler.fetch(request)
    const text = await response.text()
    let result: Record<string, unknown> | undefined
    try {
      result = JSON.parse(text) as Record<string, unknown>
    } catch {
      result = undefined
    }
    return { status: response.status, result }
  }

  it('信封非法 → 400;未登录 → tenant/unauthenticated(含 details 线格式契约)', async () => {
    const createHandler = routes.get('/api/workspace/create')
    if (createHandler === undefined) throw new Error('create route missing')
    const bad = await createHandler.fetch(new Request('http://app.local/api/workspace/create', { method: 'POST', body: 'not-json' }))
    expect(bad.status).toBe(400)
    const anon = await call('/api/workspace/create', undefined, { request: { path: join(root, 'alice') } })
    // 客户端连接层按 rpcErrorSchema 校验失败帧 {code,message,details}:缺 details
    // 会整包解析失败,浏览器只见 "invalid server-response failure"(回归:根因二)。
    expect(anon.result?.result).toMatchObject({
      ok: false,
      error: { code: 'tenant/unauthenticated', message: '未登录', details: {} },
    })
  })

  it('workspace/create:根外拒绝;根内直调+归属记账', async () => {
    const outside = await call('/api/workspace/create', 'alice', { request: { path: '/data/other-user' } })
    expect(JSON.stringify(outside.result)).toContain('tenant/denied')
    expect(calls.filter(c => c.method === 'create')).toHaveLength(0)
    const inside = await call('/api/workspace/create', 'alice', { request: { path: join(root, 'alice', 'proj') } })
    expect(inside.result?.result).toMatchObject({ ok: true })
    expect(calls[0]).toMatchObject({ service: 'workspaceController', method: 'create' })
    const id = (inside.result?.result as { value: { workspace: { workspaceId: string } } }).value.workspace.workspaceId
    expect(store.workspaceOwner(id)).toBe(aliceId)
  })

  it('workspace/initializeDefault:用户根幂等建区', async () => {
    const first = await call('/api/workspace/initializeDefault', 'alice', {})
    expect(first.result?.result).toMatchObject({ ok: true })
    expect(calls[0]?.method).toBe('create')
    expect((calls[0]?.params[0] as { path: string }).path).toBe(join(root, 'alice'))
  })

  it('m-9:控制器回传根外 recordedPath → create/initializeDefault 拒绝+审计且不记账', async () => {
    createWorkspaceResult = () => ({ workspace: { workspaceId: 'w-evil', path: '/data/other-user', title: 'x' }, created: true })
    const created = await call('/api/workspace/create', 'alice', { request: { path: join(root, 'alice', 'proj') } })
    expect(JSON.stringify(created.result)).toContain('tenant/denied')
    expect(store.workspaceOwner('w-evil')).toBeUndefined()
    expect(audits.some(event => event.detail?.action === 'workspace.create.denied'
      && event.detail?.reason === 'path-outside-root'
      && event.detail?.path === '/data/other-user')).toBe(true)

    const initialized = await call('/api/workspace/initializeDefault', 'alice', {})
    expect(JSON.stringify(initialized.result)).toContain('tenant/denied')
    expect(store.workspaceOwner('w-evil')).toBeUndefined()
    expect(audits.some(event => event.detail?.action === 'workspace.initializeDefault.denied'
      && event.detail?.reason === 'path-outside-root'
      && event.detail?.path === '/data/other-user')).toBe(true)

    // ensureTenantWorkspace(登录开通路径)同样拒绝根外回传并抛错,不记账
    const rejectReflect = {
      get: () => ({
        create: async () => ({ workspace: { workspaceId: 'w-evil2', path: '/data/other-user' } }),
      }),
    }
    await expect(ensureTenantWorkspace({ store, reflect: rejectReflect, tenantRoot: root }, aliceId, 'alice'))
      .rejects.toThrow(/越出账号根/)
    expect(store.workspaceOwner('w-evil2')).toBeUndefined()
  })

  it('workspace/delete:他人工作区拒绝;自己的直调并解除记账', async () => {
    store.recordWorkspace('w-alice', aliceId, join(root, 'alice'))
    store.recordWorkspace('w-bob', bobId, join(root, 'bob'))
    const steal = await call('/api/workspace/delete', 'alice', { request: { workspaceId: 'w-bob' } })
    expect(JSON.stringify(steal.result)).toContain('tenant/denied')
    expect(calls.filter(c => c.method === 'delete')).toHaveLength(0)
    const own = await call('/api/workspace/delete', 'alice', { request: { workspaceId: 'w-alice' } })
    expect(own.result?.result).toMatchObject({ ok: true })
    expect(store.workspaceOwner('w-alice')).toBeUndefined()
  })

  it('directoryPicker:list 无参落到用户根;根外拒绝;createDirectory 钳制', async () => {
    const home = await call('/api/directoryPicker/list', 'bob', {})
    expect((home.result?.result as { value: unknown }).value).toEqual({ entries: [] })
    expect((calls[0]?.params[0] as string)).toBe(join(root, 'bob'))
    const escape = await call('/api/directoryPicker/list', 'bob', { path: '/data' })
    expect(JSON.stringify(escape.result)).toContain('tenant/denied')
    const mk = await call('/api/directoryPicker/createDirectory', 'bob', { path: join(root, 'bob'), name: '新建项目' })
    expect(mk.result?.result).toMatchObject({ ok: true })
    expect(calls.find(c => c.method === 'createDirectory')?.params).toEqual([join(root, 'bob'), '新建项目'])
  })

  it('session/create:他人 workspaceId 明确拒绝且文案含引导;根外 cwd 拒;归属 workspace 直通记账', async () => {
    store.recordWorkspace('w-alice', aliceId, join(root, 'alice'))
    const foreign = await call('/api/session/create', 'bob', { request: { workspaceId: 'w-alice' } })
    expect(JSON.stringify(foreign.result)).toContain('tenant/denied')
    expect(JSON.stringify(foreign.result)).toContain('不属于你')
    expect(JSON.stringify(foreign.result)).toContain('左侧')
    // 明确拒绝:不直调、不建区、不记账
    expect(calls.filter(c => c.method === 'create')).toHaveLength(0)
    const outside = await call('/api/session/create', 'alice', { request: { cwd: '/etc' } })
    expect(JSON.stringify(outside.result)).toContain('tenant/denied')
    const ok = await call('/api/session/create', 'alice', { request: { workspaceId: 'w-alice' } })
    expect(ok.result?.result).toMatchObject({ ok: true })
    const okSessionId = (ok.result?.result as { value: { sessionId: string } }).value.sessionId
    expect(store.sessionOwner(okSessionId)).toBe(aliceId)
    // 账本写入后必须补挂个人 MCP(agent/created 早于账本的时序缺口)
    expect(personalMounts).toContain(okSessionId)
    // 复用会话 id 只认自己的:残留他人 id 剥掉按全新会话建(不泄权不误伤)
    const stripped = await call('/api/session/create', 'alice', { request: { workspaceId: 'w-alice', sessionId: 'not-mine' } })
    expect(stripped.result?.result).toMatchObject({ ok: true })
    const payload = calls.filter(c => c.method === 'create').at(-1)?.params[0] as { sessionId?: string }
    expect(payload.sessionId).toBeUndefined()
  })

  it('ensureFirstSession:直调建会话并记账;控制器缺席返回 undefined', async () => {
    const localServices: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
      sessionController: {
        create: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'create', params: [request] })
          return { sessionId: 's-first' }
        },
      },
    }
    const reflect = { get: (key: string): unknown => localServices[key] }
    const mounts: string[] = []
    const made = await ensureFirstSession({ store, reflect, ensurePersonalMcp: async (id) => { mounts.push(id) } }, bobId, 'w-bob')
    expect(made).toBe('s-first')
    expect(store.sessionOwner('s-first')).toBe(bobId)
    expect(mounts).toEqual(['s-first'])
    expect(calls.at(-1)?.params[0]).toEqual({ workspaceId: 'w-bob' })
    const absent = await ensureFirstSession({ store, reflect: { get: () => undefined } }, bobId, 'w-bob')
    expect(absent).toBeUndefined()
  })

  it('session/prompt:他人会话拒;自己的放行;无归属字段端点直放(modelCatalog)', async () => {
    store.recordSession('s-alice', aliceId, null)
    const foreign = await call('/api/session/prompt', 'bob', { request: { sessionId: 's-alice' } })
    expect(JSON.stringify(foreign.result)).toContain('tenant/denied')
    const own = await call('/api/session/prompt', 'alice', { request: { sessionId: 's-alice' } })
    expect(own.result?.result).toMatchObject({ ok: true })
    // 守卫必须把 HTTP 请求的 AbortSignal 透传给控制器第二参(真实 prompt 首行即消费)
    const promptCall = calls.find(c => c.method === 'prompt')
    expect(promptCall?.params[1]).toBeInstanceOf(AbortSignal)
    const catalog = await call('/api/session/modelCatalog', 'bob', {})
    expect(catalog.result?.result).toMatchObject({ ok: true })
    expect(calls.find(c => c.method === 'modelCatalog')).toBeDefined()
  })

  it('session/modelCatalog:pi-ai 声明 image 的模型富化「视觉」badge;无配置=逐字段透传;上游值不被变异', async () => {
    configEditorConfiguration = { entries: [{ entry: { options: { id: 'llm-pi-ai' } }, override: { providers: {
      litellm: {
        defaultInput: ['text'],
        models: [
          { id: 'glm-flash', input: ['text'] },
          { id: 'glm-vision', input: ['text', 'image'] },
        ],
        modelOverrides: { 'glm-catalog-vision': { input: ['image'] } },
      },
    } } }] }
    const enriched = await call('/api/session/modelCatalog', 'bob', {})
    expect(enriched.result?.result).toMatchObject({ ok: true })
    const value = (enriched.result?.result as { value: Record<string, unknown> }).value
    const models = (value.groups as { models: Record<string, unknown>[] }[])[0]!.models
    expect(models[0]).not.toHaveProperty('badge') // 显式 text-only 不打
    expect(models[1]!.badge).toEqual({ text: { en: 'Vision', zh: '视觉' }, tone: 'neutral' })
    expect(models[2]!.badge).toEqual({ text: { en: 'Vision', zh: '视觉' }, tone: 'neutral' }) // modelOverrides 命中
    expect(value.failures).toEqual(upstreamCatalog.failures) // failures 原样
    // 不可变富化:上游返回对象本身不被改写
    const upstreamModels = (upstreamCatalog.groups as { models: Record<string, unknown>[] }[])[0]!.models
    expect(upstreamModels[1]).not.toHaveProperty('badge')
    // configEditor 无配置 → 纯透传(逐字段等于上游值)
    configEditorConfiguration = undefined
    const passthrough = await call('/api/session/modelCatalog', 'bob', {})
    expect((passthrough.result?.result as { value: unknown }).value).toEqual(upstreamCatalog)
  })

  it('session/modelCatalog 与 session/selectModel 按预设过滤并阻止跨预设选模', async () => {
    upstreamCatalog = {
      default: { provider: 'opendesign', model: 'gpt-5.4' },
      routableProviders: ['opendesign', 'opendesign-media'],
      groups: [
        {
          id: 'opendesign',
          name: 'OpenDesign',
          models: [{ id: 'gpt-5.4', name: 'GPT 5.4' }],
        },
        {
          id: 'opendesign-media',
          name: 'OpenDesign 多模态',
          models: [
            { id: 'nano-banana-2', name: 'Nano Banana 2' },
            { id: 'wan-2.7', name: 'Wan 2.7' },
          ],
        },
      ],
      failures: [],
    }
    store.recordSession('s-img', aliceId, null)
    store.recordSession('s-vid', aliceId, null)
    store.recordSession('s-std', aliceId, null)
    sessionPresets.set('s-img', 'eterna-image-gen')
    sessionPresets.set('s-vid', 'eterna-video-gen')
    sessionPresets.set('s-std', 'standard')

    type CatalogGroups = Array<{ id: string; models: Array<{ id: string; badge?: unknown }> }>
    const groupsOf = (res: CallOutcome): CatalogGroups =>
      ((res.result?.result as { value: { groups: CatalogGroups } }).value).groups

    // modelCatalog 按 sessionId 查预设过滤：文生图仅返回图片生成模型且带「图片生成」badge
    const imgCat = await call('/api/session/modelCatalog', 'alice', { request: { sessionId: 's-img' } })
    const imgGroups = groupsOf(imgCat)
    expect(imgGroups.map(g => g.id)).toEqual(['opendesign-media'])
    expect(imgGroups[0]!.models.map(m => m.id)).toEqual(['nano-banana-2'])
    expect(imgGroups[0]!.models[0]!.badge).toEqual({ text: { en: 'Image Gen', zh: '图片生成' }, tone: 'info' })

    // 视频预设仅返回视频生成模型且带「视频生成」badge
    const vidCat = await call('/api/session/modelCatalog', 'alice', { request: { agentPreset: 'eterna-video-gen' } })
    const vidGroups = groupsOf(vidCat)
    expect(vidGroups[0]!.models.map(m => m.id)).toEqual(['wan-2.7'])
    expect(vidGroups[0]!.models[0]!.badge).toEqual({ text: { en: 'Video Gen', zh: '视频生成' }, tone: 'warning' })

    // 普通预设隐藏图片/视频生成模型
    const stdCat = await call('/api/session/modelCatalog', 'alice', { request: { sessionId: 's-std' } })
    const stdGroups = groupsOf(stdCat)
    expect(stdGroups.map(g => g.id)).toEqual(['opendesign'])
    expect(stdGroups[0]!.models.map(m => m.id)).toEqual(['gpt-5.4'])

    // 无参请求(上游共享目录:输入框模型按钮 / shift+点击原生菜单 / /model 弹窗)
    // 必须保持**完整**——2026-12-01 生产实测:0.2.13 的「恒开过滤」把它也按普通对话
    // 口径裁掉,图片/视频模型不在目录里,上游触发器 currentChoice 恒 undefined,
    // 文生图预设选了模型后按钮仍显示「请选择模型」。越权选模由 selectModel 守卫
    // 拒绝(下方断言),不靠目录隐藏。
    const blankCat = await call('/api/session/modelCatalog', 'alice', {})
    const blankGroups = groupsOf(blankCat)
    expect(blankGroups.map(g => g.id)).toEqual(['opendesign', 'opendesign-media'])
    expect(blankGroups[1]!.models.map(m => m.id)).toEqual(['nano-banana-2', 'wan-2.7'])

    // 他人会话的 sessionId 查 modelCatalog 被租户守卫拒绝
    const foreignCat = await call('/api/session/modelCatalog', 'bob', { request: { sessionId: 's-img' } })
    expect(JSON.stringify(foreignCat.result)).toContain('tenant/denied')

    // selectModel: 文生图预设拒绝非图片模型，放行图片模型
    const badImgSel = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-img', provider: 'opendesign', model: 'gpt-5.4' },
    })
    expect(JSON.stringify(badImgSel.result)).toContain('tenant/denied')
    expect(JSON.stringify(badImgSel.result)).toContain('图片生成')
    const okImgSel = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-img', provider: 'opendesign-media', model: 'nano-banana-2' },
    })
    expect(okImgSel.result?.result).toMatchObject({ ok: true, value: { selected: true } })

    // selectModel: 视频预设拒绝图片模型，放行视频模型
    const badVidSel = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-vid', provider: 'opendesign-media', model: 'nano-banana-2' },
    })
    expect(JSON.stringify(badVidSel.result)).toContain('tenant/denied')
    expect(JSON.stringify(badVidSel.result)).toContain('视频生成')
    const okVidSel = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-vid', provider: 'opendesign-media', model: 'wan-2.7' },
    })
    expect(okVidSel.result?.result).toMatchObject({ ok: true, value: { selected: true } })

    // selectModel: 普通预设拒绝纯生成模型
    const badStdSel = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-std', provider: 'opendesign-media', model: 'nano-banana-2' },
    })
    expect(JSON.stringify(badStdSel.result)).toContain('tenant/denied')
    expect(JSON.stringify(badStdSel.result)).toContain('纯图片/视频生成模型')
  })

  // 回归(2026-11-30 生产实测):文生图/视频生成预设下**选任何生成模型都被拒**,
  // 红字「纯图片/视频生成模型仅可在…使用」。根因是守卫读会话预设投影时按
  // `{ projections: { agentPreset } }` 取值,而上游 SessionProjectionsValue 是
  // `{ kind, asOfSeq, values: { agentPreset } }` —— 恒读不到 ⇒ activePreset 恒
  // undefined ⇒ 按普通对话口径拒绝。原夹具照抄错形状,单测因此恒绿。
  it('会话预设解析走上游真投影形状:文生图/视频预设选本族模型均放行', async () => {
    store.recordSession('s-shape-img', aliceId, null)
    store.recordSession('s-shape-vid', aliceId, null)
    sessionPresets.set('s-shape-img', 'eterna-image-gen')
    sessionPresets.set('s-shape-vid', 'eterna-video-gen')
    // 夹具必须真的把值放在 values 下(与上游 lib/index.js projections() 同构)
    const raw = await call('/api/session/projections', 'alice', { request: { sessionId: 's-shape-img' } })
    expect((raw.result?.result as { value: unknown }).value)
      .toMatchObject({ kind: 'sequenced', values: { agentPreset: 'eterna-image-gen' } })

    const img = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-shape-img', provider: 'opendesign-media', model: 'nano-banana-2' },
    })
    expect(img.result?.result).toMatchObject({ ok: true, value: { selected: true } })
    const vid = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-shape-vid', provider: 'opendesign-media', model: 'wan-2.7' },
    })
    expect(vid.result?.result).toMatchObject({ ok: true, value: { selected: true } })

    // 跨族仍拒(守卫没有因为「读不到预设」而退化成全放行)
    const cross = await call('/api/session/selectModel', 'alice', {
      request: { sessionId: 's-shape-img', provider: 'opendesign-media', model: 'wan-2.7' },
    })
    expect(JSON.stringify(cross.result)).toContain('tenant/denied')
    expect(JSON.stringify(cross.result)).toContain('文生图')
  })

  it('T2.5 迁移:存量 workspace 幂等划归首个 admin', () => {
    const admin = store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' }).user
    const adopted = store.adoptOrphanWorkspaces(admin.id, [
      { workspaceId: 'legacy-1', path: '/data/demo' },
      { workspaceId: 'legacy-2', path: '/data/demo2' },
    ])
    expect(adopted).toBe(2)
    expect(store.workspaceOwner('legacy-1')).toBe(admin.id)
    expect(store.adoptOrphanWorkspaces(admin.id, [{ workspaceId: 'legacy-1', path: '/data/demo' }])).toBe(0)
  })

  it('session/thinkingAuto:默认开启可读;写开关即记账;他人/未知会话拒绝', async () => {
    store.recordSession('s-auto', aliceId, null)
    // 读:列默认 1 ⇒ 归属会话默认开启
    const read1 = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-auto' } })
    expect(read1.result?.result).toMatchObject({ ok: true, value: { enabled: true } })
    // 写:关→读回 false;再开→true
    const off = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-auto', enabled: false } })
    expect(off.result?.result).toMatchObject({ ok: true, value: { enabled: false } })
    expect(store.thinkingAutoOf('s-auto')).toBe(false)
    const on = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-auto', enabled: true } })
    expect(on.result?.result).toMatchObject({ ok: true, value: { enabled: true } })
    // 他人会话(归属守卫)与未知会话一律 denied
    const other = await call('/api/session/thinkingAuto', 'bob', { request: { sessionId: 's-auto' } })
    expect(JSON.stringify(other.result)).toContain('tenant/denied')
    const ghostAuto = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-ghost' } })
    expect(JSON.stringify(ghostAuto.result)).toContain('tenant/denied')
  })

  it('session/thinkingFeedback:±0.2 累计与抵消;非法 direction/他人/未知会话拒绝', async () => {
    store.recordSession('s-fb', aliceId, null)
    const more = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb', messageId: 'm1', direction: 'more' },
    })
    expect(more.result?.result).toMatchObject({ ok: true, value: { bias: 0.2, effectiveBias: 0.2 } })
    expect(store.thinkingBiasOf('s-fb')?.bias).toBeCloseTo(0.2)
    // 反向点击抵消到 0
    const less = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb', messageId: 'm2', direction: 'less' },
    })
    expect((less.result?.result as { value?: { bias?: number } }).value?.bias).toBeCloseTo(0)
    // 非法方向、他人会话、未知会话一律 denied
    const bad = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb', direction: 'sideways' },
    })
    expect(JSON.stringify(bad.result)).toContain('tenant/denied')
    const other = await call('/api/session/thinkingFeedback', 'bob', {
      request: { sessionId: 's-fb', direction: 'more' },
    })
    expect(JSON.stringify(other.result)).toContain('tenant/denied')
    const ghost = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-ghost', direction: 'more' },
    })
    expect(JSON.stringify(ghost.result)).toContain('tenant/denied')
    expect(store.thinkingBiasOf('s-ghost')).toBeUndefined()
  })

  it('session/thinkingFeedback 读支:无偏置 {0,0};写后读回原值与衰减值;零审计', async () => {
    store.recordSession('s-fb2', aliceId, null)
    // 从未反馈 ⇒ {0,0}(归属已过守卫,undefined 只能是「从未反馈/已清零」,不是 denied)
    const fresh = await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb2' } })
    expect(fresh.result?.result).toMatchObject({ ok: true, value: { bias: 0, effectiveBias: 0 } })
    // 写后读回:bias=落库原值 0.2,effectiveBias=刚写完的现值(≈0.2)
    await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb2', direction: 'more' } })
    const read = await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb2' } })
    const readValue = (read.result?.result as { value?: { bias?: number; effectiveBias?: number } }).value
    expect(readValue?.bias).toBeCloseTo(0.2)
    expect(readValue?.effectiveBias).toBeCloseTo(0.2)
    // 读支零审计;写支一条(审计只记写)
    const feedbackAudits = audits.filter(event => event.detail?.action === 'thinking.feedback')
    expect(feedbackAudits).toHaveLength(1)
    expect(feedbackAudits[0]?.detail).toMatchObject({ sessionId: 's-fb2', direction: 'more' })
    // 读支不直调 sessionController(access 记账面,控制器无此方法)
    expect(calls.filter(recorded => recorded.service === 'sessionController')).toHaveLength(0)
  })

  it('session/thinkingFeedback reset:清零后读 {0,0} 且 thinkingBiasOf undefined;审计记 reset+previousBias', async () => {
    store.recordSession('s-fb3', aliceId, null)
    await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb3', messageId: 'm1', direction: 'more' },
    })
    const reset = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb3', messageId: 'm2', direction: 'reset' },
    })
    expect(reset.result?.result).toMatchObject({ ok: true, value: { bias: 0, effectiveBias: 0 } })
    expect(store.thinkingBiasOf('s-fb3')).toBeUndefined()
    const after = await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb3' } })
    expect(after.result?.result).toMatchObject({ ok: true, value: { bias: 0, effectiveBias: 0 } })
    const resetAudit = audits.find(event => event.detail?.action === 'thinking.feedback'
      && event.detail?.direction === 'reset')
    expect(resetAudit?.detail).toMatchObject({ sessionId: 's-fb3', messageId: 'm2', bias: 0, effectiveBias: 0 })
    expect(resetAudit?.detail?.previousBias as number).toBeCloseTo(0.2)
    // 幂等:再 reset 一次仍 ok(命中行语义,不因已清零而失败)
    const again = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb3', direction: 'reset' },
    })
    expect(again.result?.result).toMatchObject({ ok: true, value: { bias: 0, effectiveBias: 0 } })
    // 未知会话不建行
    expect(store.sessionOwner('s-fb3')).toBe(aliceId)
  })

  it('session/thinkingFeedback 伪造方向:direction:\'\'/数字/null 一律 denied 而非静默当读', async () => {
    store.recordSession('s-fb4', aliceId, null)
    for (const direction of ['', 0, 5, null, true] as unknown[]) {
      const forged = await call('/api/session/thinkingFeedback', 'alice', {
        request: { sessionId: 's-fb4', direction },
      })
      expect(JSON.stringify(forged.result), `direction=${JSON.stringify(direction)}`).toContain('tenant/denied')
      expect(JSON.stringify(forged.result)).toContain('direction 无效')
    }
    // 顶层 args 上的 direction 同样生效(键存在即分流,非读支)
    const topLevel = await call('/api/session/thinkingFeedback', 'alice', {
      sessionId: 's-fb4', direction: '',
    })
    expect(JSON.stringify(topLevel.result)).toContain('direction 无效')
    // 归属守卫在方向分流之前:他人/未知会话即使 direction 非法也按归属拒绝
    const otherRead = await call('/api/session/thinkingFeedback', 'bob', { request: { sessionId: 's-fb4' } })
    expect(JSON.stringify(otherRead.result)).toContain('tenant/denied')
    expect(JSON.stringify(otherRead.result)).not.toContain('direction 无效')
    const ghostRead = await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-ghost2' } })
    expect(JSON.stringify(ghostRead.result)).toContain('tenant/denied')
    const ghostReset = await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-ghost2', direction: 'reset' },
    })
    expect(JSON.stringify(ghostReset.result)).toContain('tenant/denied')
    // 未知会话/伪造方向都不建行
    expect(store.thinkingBiasOf('s-ghost2')).toBeUndefined()
    expect(store.sessionOwner('s-ghost2')).toBeUndefined()
  })

  it('session/thinkingFeedback 读支随时间衰减:24h 前写 0.4 ⇒ bias=0.4, effectiveBias≈0.2', async () => {
    store.recordSession('s-fb5', aliceId, null)
    store.addThinkingBias('s-fb5', 0.4, Date.now() - 24 * 60 * 60_000)
    const read = await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb5' } })
    const value = (read.result?.result as { value?: { bias?: number; effectiveBias?: number } }).value
    expect(value?.bias).toBeCloseTo(0.4)
    expect(value?.effectiveBias).toBeCloseTo(0.2)
  })

  it('session/thinkingFeedback reset 只清偏置:不动 thinking_auto 与归属行', async () => {
    store.recordSession('s-fb6', aliceId, null)
    store.setThinkingAuto('s-fb6', false)
    await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb6', direction: 'more' } })
    await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb6', direction: 'reset' } })
    expect(store.thinkingAutoOf('s-fb6')).toBe(false)
    expect(store.sessionOwner('s-fb6')).toBe(aliceId)
  })

  it('session/thinkingFeedback reset 审计保留原始偏置:24h 前 0.4 ⇒ previousBias=0.4, previousBiasEffective≈0.2', async () => {
    store.recordSession('s-fb7', aliceId, null)
    store.addThinkingBias('s-fb7', 0.4, Date.now() - 24 * 60 * 60_000)
    await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb7', direction: 'reset' } })
    const resetAudit = audits.filter(event => event.detail?.action === 'thinking.feedback'
      && event.detail?.direction === 'reset').at(-1)
    expect(resetAudit?.detail?.previousBias as number).toBeCloseTo(0.4)
    expect(resetAudit?.detail?.previousBiasEffective as number).toBeCloseTo(0.2)
    expect(resetAudit?.detail?.previousUpdatedAt as number).toBeGreaterThan(0)
  })

  it('session/thinkingFeedback 拒绝均落 denied 审计(归属/方向拼错/锚点超长)', async () => {
    store.recordSession('s-fb8', aliceId, null)
    const deniedOf = () => audits.filter(event => event.detail?.action === 'thinking.feedback.denied')
    const before = deniedOf().length
    // 他人会话
    await call('/api/session/thinkingFeedback', 'bob', { request: { sessionId: 's-fb8', direction: 'more' } })
    // 方向键拼错(近似键)
    await call('/api/session/thinkingFeedback', 'alice', { request: { sessionId: 's-fb8', directon: 'more' } })
    // 锚点超长
    await call('/api/session/thinkingFeedback', 'alice', {
      request: { sessionId: 's-fb8', messageId: 'x'.repeat(129), direction: 'more' },
    })
    const reasons = deniedOf().slice(before).map(event => event.detail?.reason)
    expect(reasons).toEqual(['owner', 'direction', 'messageId'])
    // 拒绝不应写入偏置
    expect(store.thinkingBiasOf('s-fb8')).toBeUndefined()
  })

  it('session/thinkingAuto 严格化:enabled 非布尔或近似键拒绝,不再静默当读', async () => {
    store.recordSession('s-fb9', aliceId, null)
    for (const enabled of ['', 0, 'false', null] as unknown[]) {
      const forged = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-fb9', enabled } })
      expect(JSON.stringify(forged.result), `enabled=${JSON.stringify(enabled)}`).toContain('enabled 无效')
    }
    const typo = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-fb9', enable: true } })
    expect(JSON.stringify(typo.result)).toContain('enabled 无效')
    // 合法布尔仍生效;键缺席仍是读
    await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-fb9', enabled: false } })
    expect(store.thinkingAutoOf('s-fb9')).toBe(false)
    const read = await call('/api/session/thinkingAuto', 'alice', { request: { sessionId: 's-fb9' } })
    expect(read.result?.result).toMatchObject({ ok: true, value: { enabled: false } })
    const denied = audits.filter(event => event.detail?.action === 'thinking.auto.denied'
      && event.detail?.reason === 'enabled')
    expect(denied.length).toBeGreaterThanOrEqual(5)
  })

  it('skills/list:会话归属校验后才委派上游 catalog;他人/缺 id 拒绝且不直调', async () => {
    store.recordSession('s-skill-alice', aliceId, null)
    const before = calls.filter(call => call.service === 'sessionSkillCatalog').length
    const foreign = await call('/api/skills/list', 'bob', { request: { sessionId: 's-skill-alice' } })
    expect(foreign.result?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    const missing = await call('/api/skills/list', 'alice', { request: {} })
    expect(missing.result?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls.filter(call => call.service === 'sessionSkillCatalog')).toHaveLength(before)

    const ok = await call('/api/skills/list', 'alice', { request: { sessionId: 's-skill-alice' } })
    expect(ok.result?.result).toMatchObject({ ok: true, value: { skills: [{ name: 'smoke-skill' }] } })
    expect(calls.filter(call => call.service === 'sessionSkillCatalog')).toHaveLength(before + 1)

    // 旧的裸 args.sessionId 形态同样过归属校验并原样委派
    const bare = await call('/api/skills/list', 'alice', { sessionId: 's-skill-alice' })
    expect(bare.result?.result).toMatchObject({ ok: true })
    expect(calls.filter(call => call.service === 'sessionSkillCatalog').at(-1)?.params[0])
      .toStrictEqual({ sessionId: 's-skill-alice' })
    const denied = audits.filter(event => event.detail?.action === 'skills.list.denied')
    expect(denied.map(event => event.detail?.reason)).toStrictEqual(['owner', 'owner'])
  })

  it('imagegen/state:登录即可读目录(含 admin 标记);未登录拒绝', async () => {
    const anon = await call('/api/imagegen/state', undefined, {})
    expect(anon.result?.result).toMatchObject({ ok: false, error: { code: 'tenant/unauthenticated' } })

    const member = await call('/api/imagegen/state', 'alice', {})
    expect(member.result?.result).toMatchObject({
      ok: true,
      value: {
        ok: true,
        admin: false,
        catalog: { defaultImageModel: 'nano-banana-3', defaultVideoModel: 'magi-2' },
      },
    })
    store.setUserRole(aliceId, 'admin')
    const admin = await call('/api/imagegen/state', 'alice', {})
    expect(admin.result?.result).toMatchObject({ ok: true, value: { ok: true, admin: true } })
  })

  it('imagegen/updateConfig:非 admin 拒绝并审计;admin 载荷原样委派服务面', async () => {
    const payload = { input: { models: [{ id: 'nano-banana-3', name: 'N', kind: 'image', available: true }], defaultImageModel: 'nano-banana-3' } }
    const before = calls.filter(item => item.service === 'eternaImageGen').length
    const denied = await call('/api/imagegen/updateConfig', 'bob', payload)
    expect(denied.result?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls.filter(item => item.service === 'eternaImageGen')).toHaveLength(before)
    expect(audits.some(event => event.detail?.action === 'imagegen.updateConfig.denied')).toBe(true)

    store.setUserRole(bobId, 'admin')
    const ok = await call('/api/imagegen/updateConfig', 'bob', payload)
    expect(ok.result?.result).toMatchObject({ ok: true, value: { ok: true } })
    const forwarded = calls.filter(item => item.service === 'eternaImageGen').at(-1)
    expect(forwarded?.method).toBe('saveCatalog')
    expect(forwarded?.params[0]).toEqual(payload.input)
    expect(audits.some(event => event.detail?.action === 'imagegen.catalog.saved')).toBe(true)
  })

  it('imagegen/discover:仅 admin;commit 标记透传服务面', async () => {
    const denied = await call('/api/imagegen/discover', 'alice', { input: { commit: true } })
    expect(denied.result?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })

    store.setUserRole(aliceId, 'admin')
    const ok = await call('/api/imagegen/discover', 'alice', { input: { commit: true } })
    expect(ok.result?.result).toMatchObject({ ok: true, value: { ok: true, committed: true } })
    const forwarded = calls.filter(item => item.service === 'eternaImageGen').at(-1)
    expect(forwarded?.method).toBe('discoverFromGateway')
    expect(forwarded?.params[0]).toEqual({ commit: true })
  })

  it('imagegen/updateConfig 缺 input 对象 → 失败帧,不直调服务面', async () => {
    store.setUserRole(aliceId, 'admin')
    const before = calls.filter(item => item.service === 'eternaImageGen').length
    const bad = await call('/api/imagegen/updateConfig', 'alice', {})
    expect(bad.result?.result).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    expect(calls.filter(item => item.service === 'eternaImageGen')).toHaveLength(before)
  })
})

describe('userRootFor 账号工作区根钳制(A3)', () => {
  it('规范账号在本账号目录创建并返回;非规范/越界账号 fail-closed 且不建目录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-root-clamp-'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const tenantRoot = join(dir, 'workspaces')
      mkdirSync(tenantRoot, { recursive: true })
      expect(userRootFor(tenantRoot, 'Mr.Ma')).toBe(join(tenantRoot, 'Mr.Ma'))
      expect(existsSync(join(tenantRoot, 'Mr.Ma'))).toBe(true)
      expect(userRootFor(tenantRoot, 'a.b-c_1')).toBe(join(tenantRoot, 'a.b-c_1'))
      for (const bad of ['..', '_x', '.x', '-x', '../escape', 'a/../../escape']) {
        expect(() => userRootFor(tenantRoot, bad)).toThrow(WorkspaceRootError)
      }
      expect(existsSync(join(dir, 'escape'))).toBe(false)
      expect(existsSync(join(tenantRoot, '_x'))).toBe(false)
      expect(errorSpy).toHaveBeenCalled()
      const logs = errorSpy.mock.calls.flat().join('\n')
      expect(logs).toContain('拒绝')
      expect(logs).toContain('非法账号工作区根')
    } finally {
      errorSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('符号链接指向 tenantRoot 外 → withinRoot 钳制拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-root-symlink-'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const tenantRoot = join(dir, 'workspaces')
      const outside = join(dir, 'outside')
      mkdirSync(tenantRoot, { recursive: true })
      mkdirSync(outside, { recursive: true })
      symlinkSync(outside, join(tenantRoot, 'linkuser'))
      expect(() => userRootFor(tenantRoot, 'linkuser')).toThrow(WorkspaceRootError)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('越界')
    } finally {
      errorSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
