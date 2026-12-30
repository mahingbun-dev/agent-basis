/**
 * B-2 回归:session/create workspaceId 分支与 fallback 账本路径必须在转发前做
 * 物理 withinRoot 校验(防 symlink 替换 / 脏账本行),attach 失败须回滚新会话归属行。
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

describe('B-2:session/create workspace 路径物理校验与 attach 回滚', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let bobId: number
  let root: string
  let audits: AccessAuditEvent[]
  let createCalls: unknown[]
  let registryWorkspaces: Map<string, { path: string; sessionIds: string[]; attachSession: () => Promise<void> }>
  let attachImpl: (sessionId: string) => Promise<void>
  let nextSessionId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-b2-'))
    store = new UserStore(join(dir, 'users.db'))
    routes = new Map()
    session = new SessionService(Buffer.from('tenant-secret-tenant-secret-000'))
    root = join(dir, 'workspaces')
    mkdirSync(join(root, 'alice'), { recursive: true })
    mkdirSync(join(root, 'bob'), { recursive: true })
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    audits = []
    createCalls = []
    nextSessionId = 's-new'
    attachImpl = async () => {}
    registryWorkspaces = new Map()
    const services: Record<string, unknown> = {
      sessionController: {
        create: (request: unknown) => {
          createCalls.push(request)
          return { sessionId: nextSessionId }
        },
        prompt: (request: unknown) => {
          createCalls.push(request)
          return { accepted: true }
        },
      },
      workspaceRegistry: {
        get: (id: unknown) => registryWorkspaces.get(String(id)),
        archivedSessionIds: [],
      },
    }
    const reflect = { get: (key: string): unknown => services[key] }
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({
      store, session, reflect, tenantRoot: root,
      audit: (event) => { audits.push(event) },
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

  async function call(path: string, userId: number, request: Record<string, unknown>) {
    const handler = routes.get(path)
    if (handler === undefined) throw new Error(`route missing: ${path}`)
    const response = await handler.fetch(new Request(`http://app.local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieFor(userId) },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: path.slice(5), payload: { args: { request } } }),
    }))
    return JSON.parse(await response.text()) as { result?: Record<string, unknown> }
  }

  function registerRegistryWorkspace(id: string, path: string): void {
    registryWorkspaces.set(id, {
      path,
      sessionIds: [],
      attachSession: async (sessionId?: unknown) => attachImpl(String(sessionId)),
    })
  }

  it('registry 分支:workspace 目录被换成指向他人根的 symlink → 拒绝且不调用上游', async () => {
    const proj = join(root, 'alice', 'proj')
    mkdirSync(proj, { recursive: true })
    store.recordWorkspace('w-alice', aliceId, proj)
    registerRegistryWorkspace('w-alice', proj)
    renameSync(proj, join(root, 'alice', 'proj.bak'))
    symlinkSync(join(root, 'bob'), proj)

    const r = await call('/api/session/create', aliceId, { workspaceId: 'w-alice' })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(createCalls).toHaveLength(0)
    expect(audits.some(e => e.kind === 'access.tenant'
      && (e as { detail?: Record<string, unknown> }).detail?.reason === 'workspace-path-outside-root'
      && (e as { detail?: Record<string, unknown> }).detail?.source === 'registry')).toBe(true)
  })

  it('fallback 分支:脏账本 workspacePath 越出本人根 → 拒绝且不调用上游', async () => {
    store.recordWorkspace('w-dirty', aliceId, join(root, 'bob'))
    const r = await call('/api/session/create', aliceId, { workspaceId: 'w-dirty' })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(createCalls).toHaveLength(0)
    expect(audits.some(e => e.kind === 'access.tenant'
      && (e as { detail?: Record<string, unknown> }).detail?.reason === 'workspace-path-outside-root'
      && (e as { detail?: Record<string, unknown> }).detail?.source === 'store')).toBe(true)
  })

  it('fallback 分支:账本快照在根内但目录已换 symlink 到他人根 → 物理校验拒绝', async () => {
    const proj = join(root, 'alice', 'proj')
    mkdirSync(proj, { recursive: true })
    store.recordWorkspace('w-alice-link', aliceId, proj)
    renameSync(proj, join(root, 'alice', 'proj.bak'))
    symlinkSync(join(root, 'bob'), proj)

    const r = await call('/api/session/create', aliceId, { workspaceId: 'w-alice-link' })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(createCalls).toHaveLength(0)
  })

  it('attach 失败:回滚新建会话归属行,不再返回可用会话,并留失败审计', async () => {
    const proj = join(root, 'alice', 'proj')
    mkdirSync(proj, { recursive: true })
    store.recordWorkspace('w-alice', aliceId, proj)
    registerRegistryWorkspace('w-alice', proj)
    attachImpl = async () => { throw new Error('attach boom') }
    nextSessionId = 's-orphan'

    const r = await call('/api/session/create', aliceId, { workspaceId: 'w-alice' })
    expect(JSON.stringify(r)).toContain('session/workspace-attach-failed')
    const error = (r.result as { error?: { code?: string; details?: Record<string, unknown> } } | undefined)?.error
    expect(error?.code).toBe('session/workspace-attach-failed')
    expect(error?.details).toMatchObject({ sessionId: 's-orphan', workspaceId: 'w-alice', rolledBack: true })
    expect(store.sessionOwner('s-orphan')).toBeUndefined()
    expect(audits.some(e => e.kind === 'access.tenant'
      && (e as { detail?: Record<string, unknown> }).detail?.action === 'session.create.attach-failed')).toBe(true)

    // 回滚后该 sessionId 不能经 sessionValidated 继续使用
    const prompt = await call('/api/session/prompt', aliceId, { sessionId: 's-orphan' })
    expect(JSON.stringify(prompt)).toContain('tenant/denied')

    // 正常 attach 时仍登记归属并可继续使用(upload/普通成功路径对照)
    attachImpl = async () => {}
    nextSessionId = 's-ok'
    const ok = await call('/api/session/create', aliceId, { workspaceId: 'w-alice' })
    expect(ok.result).toMatchObject({ ok: true })
    expect(store.sessionOwner('s-ok')).toBe(aliceId)
    expect(bobId).not.toBe(aliceId)
  })
})
