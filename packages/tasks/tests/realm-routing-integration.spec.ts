/**
 * 隔离② A1 真实集成(不调用测试专用 warmAccount):
 * 启动装配(alice 已开通)→ 管理员 HTTP 创建新账号 bob → bob 登录开通工作区 →
 * GET/POST `/access/api/tasks/session-roles` 与 `/access/api/tasks/settings`:
 * - 冷账号经 access 路由 `face.ensure` 异步按需组装,200 不再永久 503;
 * - 数据分别落各自账号 DB(`<tenantRoot>/<account>/.eterna/tasks.sqlite3`),互不可见;
 * - `orchestrator-<realm>` 主会话由 tasks 自动创建;
 * - 保存后逐出 runtime,再次读仍读到持久化的 `paused=true`(证明数据在账号 DB)。
 *
 * 放在 Tier2 tasks 测试内(允许相对 import Tier1 access 真实模块);不放在
 * access/glue/adviser(Tier1 不得 import Tier2,packctl tenant-scan 强制)。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAccountDirectory } from '../../access/src/account-directory.ts'
import { provisionTenantWorkspace } from '../../access/src/plugin.ts'
import { handleAccessRequest, handleTasksSettingsRequest, type AccessDeps } from '../../access/src/routes.ts'
import { SlidingWindow } from '../../access/src/ratelimit.ts'
import { SessionService } from '../../access/src/session.ts'
import { UserStore } from '../../access/src/store.ts'
import type { AccessAuditEvent } from '../../access/src/audit.ts'
import type { AccessReply, AccessRequest } from '../../access/src/http.ts'
import { defineTasksPlugin, TASKS_REALM_ENV } from '../src/plugin.ts'
import type { TasksHubWorld } from '../src/multi-plugin.ts'

const ROOT_DIRS: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of ROOT_DIRS.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FakeAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly cwd: string | undefined
  readonly ctx: { readonly systemPrompt: { readonly section: () => () => void } }
  readonly inbox: { readonly nextTurn: unknown[]; readonly nextStep: unknown[]; remove(): boolean }
  readonly cancel: () => void
  readonly whenIdle: () => Promise<void>
}

describe('隔离② A1:新账号冷启动经 HTTP 路由按需装配(真实 access+tasks)', () => {
  it('启动→HTTP 创建 bob→登录开通→GET/POST 200,数据落各自账号库,主会话创建', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tasks-realm-integration-'))
    ROOT_DIRS.push(root)
    const accessDir = join(root, 'access')
    const tenantRoot = join(root, 'workspaces')
    mkdirSync(accessDir, { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
    Reflect.deleteProperty(process.env, TASKS_REALM_ENV)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    // ── 宿主服务假件(结构面与生产一致:workspaceController + sessionController 等)──
    const agents = new Map<string, FakeAgent>()
    const workspaces = new Map<string, { readonly id: string; readonly path: string; readonly title: string }>()
    const workspaceControllers = new Map<string, { readonly workspaceId: string; readonly path: string }>()
    const permissionSets: Array<{ readonly sessionId: string; readonly preset: string }> = []
    let workspaceSeq = 0
    let controllerSeq = 0
    let firstSessionSeq = 0
    const ctx = new Context()
    ctx.reflect.provide('workspaceRegistry', {
      create: async (path: string, title?: string) => {
        const existing = [...workspaces.values()].find(entry => entry.path === path)
        if (existing !== undefined) return existing
        const entity = { id: `ws-${++workspaceSeq}`, path, title: title ?? basename(path) }
        workspaces.set(entity.id, entity)
        return entity
      },
    })
    ctx.reflect.provide('workspaceController', {
      create: async (request: { readonly path: string }) => {
        const workspaceId = `wc-${++controllerSeq}`
        workspaceControllers.set(workspaceId, { workspaceId, path: request.path })
        return { workspace: { workspaceId, path: request.path } }
      },
    })
    const sessionController = {
      resolveAgent: async (sessionId: string) => {
        const agent = agents.get(sessionId)
        return agent !== undefined
          ? { agent }
          : { error: { code: 'session/not-found', message: `session ${sessionId} not found` } }
      },
      create: async (request: {
        readonly sessionId?: string
        readonly workspaceId?: string
        readonly cwd?: string
        readonly agentPreset?: string
      }) => {
        if (request.sessionId === undefined) {
          // access 首开引导空会话:只需返回 sessionId(ensureFirstSession 记账)
          return { sessionId: `first-session-${++firstSessionSeq}` }
        }
        const id = request.sessionId
        if (!agents.has(id)) {
          const workspace = request.workspaceId === undefined ? undefined : workspaces.get(request.workspaceId)
          const cwd = request.cwd ?? workspace?.path ?? workspaceControllers.get(request.workspaceId ?? '')?.path
          agents.set(id, {
            id, session: { id }, cwd,
            ctx: { systemPrompt: { section: () => () => {} } },
            inbox: { nextTurn: [], nextStep: [], remove: () => false },
            cancel: () => {}, whenIdle: async () => {},
          })
        }
        return { sessionId: id, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
      },
      rename: async (request: { readonly sessionId: string; readonly title: string }) => {
        // 会话标题不参与本用例断言
        return { title: request.title }
      },
    }
    ctx.reflect.provide('sessionController', sessionController)
    ctx.reflect.provide('permissionPresets', {
      set: (session: { readonly id: string }, name: string) => { permissionSets.push({ sessionId: session.id, preset: name }) },
    })
    ctx.reflect.provide('sessionPersistence', {
      flush: async () => {},
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    })
    ctx.reflect.provide('agents', {
      get: (id: string) => agents.get(id),
      list: () => [...agents.values()],
    })

    // ── access 真实用户库 + 会话 + 路由(登录开通走 provisionTenantWorkspace)──
    const store = new UserStore(join(accessDir, 'users.db'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'Test-only-pass-9', role: 'admin' }).user
    const session = new SessionService(Buffer.from('integration-test-secret-32-bytes!!'))
    const auditEvents: AccessAuditEvent[] = []
    let tasksWorld: TasksHubWorld | undefined
    const deps: AccessDeps = {
      store,
      session,
      loginWindow: new SlidingWindow(20, 60_000),
      globalWindow: new SlidingWindow(60, 60_000),
      audit: (event) => { auditEvents.push(event) },
      bridgeHome: origin => `${origin}/?token=test-bridge`,
      dataDir: accessDir,
      tenantRoot,
      reflect: ctx.reflect,
      provisionWorkspace: user => provisionTenantWorkspace({
        store, reflect: ctx.reflect, tenantRoot, audit: (event) => { auditEvents.push(event) },
      }, user),
      tasksSettings: () => tasksWorld?.settingsFace,
    }

    const req = (overrides: Partial<AccessRequest>): AccessRequest => ({
      method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
    })
    const bodyOf = (reply: AccessReply): Record<string, unknown> => {
      expect(typeof reply.body).toBe('string')
      return JSON.parse(reply.body as string) as Record<string, unknown>
    }
    const cookieOf = (reply: AccessReply): string => {
      expect(reply.status).toBe(200)
      return reply.headers.find(([name]) => name === 'set-cookie')?.[1] ?? ''
    }
    const login = (account: string, password: string): string => cookieOf(handleAccessRequest(deps, req({
      method: 'POST', pathname: '/login', origin: 'http://localhost:3210',
      contentType: 'application/json', body: Buffer.from(JSON.stringify({ account, password })),
    })))

    let pluginDispose: (() => void | Promise<void>) | undefined
    let worldDispose: Promise<unknown> | undefined
    try {
      // 1) 启动前:alice 登录并开通(生产登录开通路径),等异步开通落定
      const aliceCookie = login('alice', 'Test-only-pass-9')
      await vi.waitFor(() => {
        expect(store.ownsAnyWorkspace(alice.id)).toBe(true)
        expect(existsSync(join(tenantRoot, 'alice'))).toBe(true)
      })

      // 2) 启动:eternaAccounts 账号目录(alice)+ tasks 多账号插件(初始预热 alice)
      const directory = createAccountDirectory({ store, tenantRoot })
      ctx.reflect.provide('eternaAccounts', directory)
      pluginDispose = defineTasksPlugin({ tenantRoot, passIntervalMs: 3_600_000 }).apply(ctx)
      tasksWorld = ctx.tasks as unknown as TasksHubWorld
      expect(tasksWorld.realm).toBe('*')
      await vi.waitFor(() => {
        expect(tasksWorld?.warm.warmed).toContain('alice')
        expect(agents.has('orchestrator-alice')).toBe(true)
      })
      expect(agents.get('orchestrator-alice')?.cwd).toBe(join(tenantRoot, 'alice'))

      // 3) 管理员 HTTP 创建新账号 bob(admin 角色以便 POST 设置),bob 登录触发工作区开通
      const createReply = handleAccessRequest(deps, req({
        method: 'POST', pathname: '/access/api/users', cookie: aliceCookie,
        origin: 'http://localhost:3210', contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ account: 'bob', password: 'Test-only-pass-10', role: 'admin' })),
      }))
      expect(createReply.status).toBe(201)
      const created = bodyOf(createReply)
      expect(created['finalAccount']).toBe('bob')
      const bobId = (created['user'] as { readonly id: number }).id
      const bobCookie = login('bob', 'Test-only-pass-10')
      await vi.waitFor(() => {
        expect(store.ownsAnyWorkspace(bobId)).toBe(true)
        expect(existsSync(join(tenantRoot, 'bob'))).toBe(true)
      })
      // 冷账号:未业务触达前 runtime 未装配(未调用任何测试专用 warmAccount)
      expect(tasksWorld.hub.get('bob')).toBeUndefined()
      expect(agents.has('orchestrator-bob')).toBe(false)

      // 4) GET session-roles:冷账号按需 ensure → 200 + 主会话创建
      const rolesReply = await handleTasksSettingsRequest(deps, req({
        pathname: '/access/api/tasks/session-roles', cookie: bobCookie,
      }))
      expect(rolesReply.status).toBe(200)
      expect(bodyOf(rolesReply)).toMatchObject({ ok: true, masterId: 'orchestrator-bob' })
      expect(agents.has('orchestrator-bob')).toBe(true)
      expect(agents.get('orchestrator-bob')?.cwd).toBe(join(tenantRoot, 'bob'))

      // 5) GET settings:200,视图属于 bob
      const viewReply = await handleTasksSettingsRequest(deps, req({
        pathname: '/access/api/tasks/settings', cookie: bobCookie,
      }))
      expect(viewReply.status).toBe(200)
      const view = bodyOf(viewReply)
      expect(view['realm']).toBe('bob')
      expect(view['masterId']).toBe('orchestrator-bob')
      expect(view['paused']).toBe(false)

      // 6) POST settings:保存 paused=true(完整 Settings 载荷 + 当前 revision)
      const revisions = view['revisions'] as Record<string, number>
      const settings = view['settings'] as Record<string, unknown>
      const saveReply = await handleTasksSettingsRequest(deps, req({
        method: 'POST', pathname: '/access/api/tasks/settings', cookie: bobCookie,
        origin: 'http://localhost:3210', contentType: 'application/json',
        body: Buffer.from(JSON.stringify({
          block: 'pause', revision: revisions['pause'], value: { ...settings, paused: true },
        })),
      }))
      expect(saveReply.status).toBe(200)
      const saved = bodyOf(saveReply)
      expect(saved['ok']).toBe(true)
      expect(saved['saved']).toBe(true)
      expect((saved['settings'] as { readonly paused: boolean }).paused).toBe(true)

      // 7) 分账号落库:各自账号目录 DB + 数据互不可见
      const aliceDb = join(tenantRoot, 'alice', '.eterna', 'tasks.sqlite3')
      const bobDb = join(tenantRoot, 'bob', '.eterna', 'tasks.sqlite3')
      expect(existsSync(aliceDb)).toBe(true)
      expect(existsSync(bobDb)).toBe(true)
      expect(existsSync(join(tenantRoot, 'default'))).toBe(false)
      expect(tasksWorld.hub.get('bob')?.store.path).toBe(bobDb)
      expect(tasksWorld.hub.get('alice')?.store.path).toBe(aliceDb)
      expect(tasksWorld.hub.get('bob')?.store.settings().paused).toBe(true)
      expect(tasksWorld.hub.get('alice')?.store.settings().paused).toBe(false)
      const aliceView = await handleTasksSettingsRequest(deps, req({
        pathname: '/access/api/tasks/settings', cookie: aliceCookie,
      }))
      expect(aliceView.status).toBe(200)
      expect(bodyOf(aliceView)['realm']).toBe('alice')
      expect(bodyOf(aliceView)['paused']).toBe(false)
      expect(auditEvents.some(event => event.kind === 'access.tasks.settings'
        && event.ok === true && event.account === 'bob')).toBe(true)

      // 8) 逐出 bob runtime 后再次 GET:按需重建并从账号 DB 读回 paused=true
      expect(await tasksWorld.evict('bob')).toBe(true)
      expect(tasksWorld.hub.get('bob')).toBeUndefined()
      const reloaded = await handleTasksSettingsRequest(deps, req({
        pathname: '/access/api/tasks/settings', cookie: bobCookie,
      }))
      expect(reloaded.status).toBe(200)
      expect(bodyOf(reloaded)['realm']).toBe('bob')
      expect(bodyOf(reloaded)['paused']).toBe(true)
    } finally {
      if (tasksWorld !== undefined) worldDispose = tasksWorld.dispose()
      if (worldDispose !== undefined) await worldDispose.catch(() => {})
      await pluginDispose?.()
      store.close()
    }
  })
})
