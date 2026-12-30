/**
 * B-1 集成测试:真实 mux(installMuxIsolation)+ host-call-gate + 上游 deliverables
 * apply/registerPresentOpen(present.open / changes.open)+ 真实 LocalFileSystem /
 * WorkspaceFiles 与宿主服务包装。
 *
 * 覆盖:
 * - bob(非 admin) present 本人文件:工作区 stat 放行,desktopFiles.applications 仍被
 *   admin-only 拒绝并审计;
 * - bob present 本人文件后 `mv sub sub_old; ln -s /etc sub`:workspaceFiles.stat 在宿主
 *   包装内按物理目标拒绝(outside-tenant)+ 审计,applications 未被调用;
 * - bob changes.open 同一 symlink 场景:同样拒绝 + 审计;
 * - bob 经符号链接指向附件库对象:workspaceFiles.stat 拒绝(attachment-store)+ 审计;
 * - admin 合法文件:stat/applications 逐次 allow+admin 审计并返回 200;
 * - admin 经符号链接 /etc:stat 放行(admin allow 审计),desktopFiles.applications 物理
 *   复核拒绝(outside-tenant)+ 审计,applications 未被调用;
 * - 直接调用上游 handler(未经 gate,无 invocation/ALS):包装 fail-closed guard-error。
 */
import {
  mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { apply as applyDeliverables } from '@deepseek-ai/dsh-client-ui-deliverables'
import { validatedUserRoot } from '../src/account-root.ts'
import {
  DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
  installAttachmentServiceWraps,
  type AttachmentIsolationDeps,
  type DesktopFilesFace,
  type WorkspaceFilesFace,
} from '../src/attachment-guard.ts'
import {
  installHostCallGate,
  type HostCallGateListener,
  type HostCallGateRequest,
  type HostCallGateResponse,
} from '../src/host-call-gate.ts'
import { installMuxIsolation } from '../src/mux.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import type { AccessAuditEvent } from '../src/audit.ts'

const SHA_A = 'a'.repeat(64)
const ID_A = `sha256:${SHA_A}`
type AuditRecord = Record<string, unknown>

class FakeResponse implements HostCallGateResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ''
  writableEnded = false
  private readonly listeners: Array<() => void> = []

  writeHead(status: number, headers?: Record<string, string>): void {
    this.status = status
    this.headers = headers ?? {}
  }
  end(chunk?: unknown): void {
    this.body += chunk === undefined ? '' : typeof chunk === 'string' ? chunk : '[binary]'
    this.writableEnded = true
    for (const listener of this.listeners.splice(0)) listener()
  }
  once(_event: 'finish' | 'close', listener: () => void): void {
    this.listeners.push(listener)
  }
}

interface RouteRegistration {
  path: string
  methods: string[]
  fetch: (request: Request) => Promise<Response>
}

interface Fixture {
  dir: string
  dshHome: string
  storeRoot: string
  cacheRoot: string
  tenantRoot: string
  bobRoot: string
  adminRoot: string
  objectA: string
  store: UserStore
  session: SessionService
  bobId: number
  adminId: number
  bobCookie: string
  adminCookie: string
  bobRootContext: Context
  adminRootContext: Context
  bobFs: LocalFileSystem
  adminFs: LocalFileSystem
  bobWf: WorkspaceFiles
  adminWf: WorkspaceFiles
  routes: Map<string, RouteRegistration>
  gateListener: HostCallGateListener
  gateAudits: AccessAuditEvent[]
  audits: AuditRecord[]
  applications: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
  eventFiles: Array<{ path: string; description?: string }>
  changeSummary: { turn: number; cwd: string; files: Array<{ path: string }>; total: number; added: number; deleted: number }
  mount: (wf: WorkspaceFiles) => { dispose: () => void }
  disposeServices: Array<() => void>
}

const tempBase = realpathSync(tmpdir())

function cookieOf(session: SessionService, store: UserStore, userId: number): string {
  const version = store.getUserById(userId)?.passwordVersion ?? 1
  return `eterna_session=${session.issue({ userId, passwordVersion: version })}`
}

function makeFixture(): Fixture {
  const dir = realpathSync(mkdtempSync(join(tempBase, 'eterna-present-open-')))
  const dshHome = join(dir, 'data')
  const storeRoot = join(dshHome, 'attachments', 'v1')
  const cacheRoot = join(dshHome, 'cache', 'attachments')
  const tenantRoot = join(dshHome, 'workspaces')
  const bobRoot = join(tenantRoot, 'bob')
  const adminRoot = join(tenantRoot, 'admin')
  mkdirSync(join(storeRoot, 'objects', SHA_A.slice(0, 2)), { recursive: true })
  mkdirSync(join(bobRoot, 'sub'), { recursive: true })
  mkdirSync(join(adminRoot, 'sub'), { recursive: true })
  const objectA = join(storeRoot, 'objects', SHA_A.slice(0, 2), SHA_A)
  writeFileSync(objectA, 'STORE-SECRET')
  writeFileSync(join(bobRoot, 'sub', 'passwd'), 'bob-local\n')
  writeFileSync(join(adminRoot, 'sub', 'passwd'), 'admin-local\n')

  const store = new UserStore(join(dir, 'users.db'))
  const session = new SessionService(Buffer.from('present-open-integration-secret-0000'))
  const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
  const admin = store.createUserWithSuffix({ account: 'admin', password: 'password8', role: 'admin' })
  store.recordSession('s-bob', bob.user.id, null)
  store.recordSession('s-admin', admin.user.id, null)
  store.recordAttachmentOwner({
    attachmentId: ID_A,
    kind: 'image',
    account: 'bob',
    sessionId: null,
    name: null,
  })

  const createWf = (cwd: string) => {
    const root = new Context()
    const fs = new LocalFileSystem(root, { cwd, diffBasisMaxBytes: 1024 * 1024 })
    const wf = new WorkspaceFiles(root, WorkspaceFiles.Config({
      maxBytes: 2 * 1024 * 1024,
      maxFileBytes: 32 * 1024 * 1024,
      maxLines: 5000,
      maxEntries: 2000,
      search: { maxResults: 512, maxEntries: 100000, graceMs: 3000, timeoutMs: 30000, stderrMaxBytes: 65536 },
    }))
    return { root, fs, wf }
  }
  const bobReal = createWf(bobRoot)
  const adminReal = createWf(adminRoot)

  const routes = new Map<string, RouteRegistration>()
  const gateAudits: AccessAuditEvent[] = []
  const audits: AuditRecord[] = []
  const applications = vi.fn(async () => [{ name: 'TestApp', id: 'test.app' }])
  const open = vi.fn(async () => {})
  const eventFiles: Array<{ path: string; description?: string }> = [{ path: 'sub/passwd' }]
  const changeSummary = {
    turn: 1,
    cwd: bobRoot,
    files: [{ path: 'sub/passwd' }],
    total: 1,
    added: 1,
    deleted: 0,
  }
  const hostDesktop = (): { available: boolean; hostname: string } => ({ available: true, hostname: 'test-host' })
  const disposers: Array<() => unknown> = []
  const desktopService: DesktopFilesFace = {
    hostDesktop,
    applications,
    open,
    canOpen: vi.fn(() => true),
  }
  const upstreamCtx = {
    connection: {
      fetch: {
        register: (route: RouteRegistration) => {
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    },
    effect: (fn: () => unknown) => { disposers.push(fn) },
    sessionQuery: {
      readEvent: async (coords: { sessionId: string }) => ({
        target: {
          type: 'deliverables/presented',
          data: { turn: 1, callId: 'c1', files: eventFiles },
        },
        sessionId: coords.sessionId,
      }),
    },
    workspaceChanges: {
      summary: (id: string) => (id === 's-bob' || id === 's-admin' ? changeSummary : undefined),
      diff: async () => undefined,
    },
    workspaceFiles: bobReal.wf,
    desktopFiles: desktopService,
    fs: bobReal.fs,
  }

  const mount = (wf: WorkspaceFiles): { dispose: () => void } => {
    const deps: AttachmentIsolationDeps = {
      store,
      sessionOwner: id => store.sessionOwner(id),
      accountOf: id => store.getUserById(id)?.account,
      roots: { store: storeRoot, cache: cacheRoot },
      cwdOf: id => (id === 's-bob' ? bobRoot : id === 's-admin' ? adminRoot : undefined),
      currentSessionId: () => undefined,
      env: { DSH_HOME: dshHome, HOME: join(dir, 'home') },
      config: { ...DEFAULT_ATTACHMENT_ISOLATION_CONFIG },
      logger: { warn: () => {}, error: () => {} },
      accountRootOf: account => validatedUserRoot(tenantRoot, account),
      tenantRoot,
      workspaceFiles: wf as unknown as WorkspaceFilesFace,
      desktopFiles: desktopService,
    }
    return installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
  }

  // 上游 handler 调用注册时的 ctx.workspaceFiles / ctx.desktopFiles;测试中两者共用
  // 同一组服务实例,scopeOf 指向 bob/admin 根目录。stat() 走真实 WorkspaceFiles。
  const scopeOf = async (id: string) => ({
    sessionId: id,
    workspaceRoot: id === 's-admin' ? adminRoot : bobRoot,
  })
  bobReal.wf.scopeOf = scopeOf as unknown as WorkspaceFiles['scopeOf']
  adminReal.wf.scopeOf = scopeOf as unknown as WorkspaceFiles['scopeOf']

  // 先装宿主包装(真实服务方法),再让上游 apply 注册路由;handler 内 ctx 使用被包装实例。
  // 单个 WorkspaceFiles 实例按 scope.workspaceRoot 解析 bob/admin 各自根目录,真实 stat 走
  // scope 指定的根,因此 bob 与 admin 场景共用同一上游 ctx/包装栈。
  mount(bobReal.wf)
  applyDeliverables(upstreamCtx as never)

  const host = {
    on: (_event: 'connection/request', listener: HostCallGateListener, _opts?: { prepend?: boolean }) => {
      gateListener = listener
      return () => {}
    },
  }
  let gateListener!: HostCallGateListener
  installHostCallGate({
    store,
    session,
    audit: (event) => { gateAudits.push(event) },
  }, host)

  const fixture: Fixture = {
    dir, dshHome, storeRoot, cacheRoot, tenantRoot, bobRoot, adminRoot, objectA,
    store, session, bobId: bob.user.id, adminId: admin.user.id,
    bobCookie: cookieOf(session, store, bob.user.id),
    adminCookie: cookieOf(session, store, admin.user.id),
    bobRootContext: bobReal.root,
    adminRootContext: adminReal.root,
    bobFs: bobReal.fs,
    adminFs: adminReal.fs,
    bobWf: bobReal.wf,
    adminWf: adminReal.wf,
    routes,
    gateListener,
    gateAudits,
    audits,
    applications,
    open,
    eventFiles,
    changeSummary,
    mount,
    disposeServices: [],
  }
  return fixture
}

function requestOf(url: string, cookie: string | undefined, method = 'GET'): HostCallGateRequest & { destroyed: number } {
  const request = {
    url,
    method,
    headers: cookie === undefined ? {} : { cookie },
    destroyed: 0,
    destroy(): void { request.destroyed += 1 },
  }
  return request
}

async function callRoute(fx: Fixture, url: string, cookie: string | undefined, method = 'GET'): Promise<FakeResponse> {
  const response = new FakeResponse()
  const request = requestOf(url, cookie, method)
  await fx.gateListener(request, response, async () => {
    const full = new URL(url, 'http://app.local')
    const route = fx.routes.get(full.pathname)
    if (route === undefined) throw new Error(`route not registered: ${full.pathname}`)
    const upstreamRequest = new Request(full.href, {
      method,
      headers: cookie === undefined ? {} : { cookie },
    })
    const upstream = await route.fetch(upstreamRequest)
    response.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()))
    response.end(await upstream.text())
  })
  return response
}

async function callUpstreamWithoutGate(fx: Fixture, url: string): Promise<Response> {
  const full = new URL(url, 'http://app.local')
  const route = fx.routes.get(full.pathname)
  if (route === undefined) throw new Error(`route not registered: ${full.pathname}`)
  return route.fetch(new Request(full.href, { method: 'GET' }))
}

describe('B-1 真实 mux + 上游 present.open/changes.open 集成', () => {
  let fx: Fixture
  let muxDispose: (() => void) | undefined

  beforeEach(() => {
    fx = makeFixture()
    const connection = {
      admit: vi.fn(() => ({ peer: { id: 'owner' } })),
      createPeer: vi.fn((opts: { principal: unknown }) => ({ id: 'peer', principal: opts.principal, dispose: () => {} })),
    }
    const remoteAccess = { registerPolicy: vi.fn(() => () => {}), invalidate: vi.fn() }
    const mux = installMuxIsolation({
      store: fx.store,
      session: fx.session,
      tenantRoot: fx.tenantRoot,
      isAccountQuarantined: () => false,
    }, connection, remoteAccess)
    muxDispose = mux?.dispose
    // 真实 mux:本人会话 present.open 经 admit 放行(不拒绝);他人会话被 404 收口。
    const admit = connection.admit as (req: unknown) => unknown
    const allowed = admit(requestOf('/api/present.open?sessionId=s-bob&seq=1&index=0', fx.bobCookie)) as
      { rejection?: unknown }
    expect(allowed.rejection).toBeUndefined()
    expect(admit(requestOf('/api/present.open?sessionId=s-admin&seq=1&index=0', fx.bobCookie)))
      .toMatchObject({ rejection: 404 })
  })

  afterEach(async () => {
    muxDispose?.()
    await fx.bobRootContext.fiber.dispose()
    await fx.adminRootContext.fiber.dispose()
    fx.store.close()
    rmSync(fx.dir, { recursive: true, force: true })
  })

  it('bob 非 admin present 本人安全文件:被 desktopFiles.applications admin-only 拒绝并审计', async () => {
    const response = await callRoute(fx, '/api/present.open?sessionId=s-bob&seq=1&index=0', fx.bobCookie)
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      account: 'bob',
      ok: false,
      surface: 'host',
      tool: 'desktopFiles.applications',
      reason: 'admin-only',
    })
  })

  it('bob 非 admin present 本人文件后 mv sub sub_old + ln -s /etc sub:physical recheck 拒绝 + 审计', async () => {
    renameSync(join(fx.bobRoot, 'sub'), join(fx.bobRoot, 'sub_old'))
    symlinkSync('/etc', join(fx.bobRoot, 'sub'))
    const response = await callRoute(fx, '/api/present.open?sessionId=s-bob&seq=1&index=0', fx.bobCookie)
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      account: 'bob',
      ok: false,
      surface: 'host',
      tool: 'workspaceFiles.stat',
      reason: 'outside-tenant',
    })
  })

  it('bob changes.open 同一 symlink 场景:workspaceFiles.stat 拒绝 + 审计', async () => {
    renameSync(join(fx.bobRoot, 'sub'), join(fx.bobRoot, 'sub_old'))
    symlinkSync('/etc', join(fx.bobRoot, 'sub'))
    fx.changeSummary.cwd = fx.bobRoot
    const response = await callRoute(fx, '/api/changes.open?sessionId=s-bob&seq=1&index=0', fx.bobCookie)
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      account: 'bob',
      ok: false,
      surface: 'host',
      tool: 'workspaceFiles.stat',
      reason: 'outside-tenant',
    })
  })

  it('bob present 符号链接指向附件库对象:workspaceFiles.stat 拒绝 attachment-store 并记录 owner', async () => {
    rmSync(join(fx.bobRoot, 'sub'), { recursive: true, force: true })
    symlinkSync(join(fx.storeRoot, 'objects', SHA_A.slice(0, 2)), join(fx.bobRoot, 'sub'))
    fx.eventFiles[0] = { path: `sub/${SHA_A}` }
    const response = await callRoute(fx, '/api/present.open?sessionId=s-bob&seq=1&index=0', fx.bobCookie)
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      account: 'bob',
      ok: false,
      surface: 'host',
      tool: 'workspaceFiles.stat',
      reason: 'attachment-store',
      objectId: ID_A,
      ownerAccounts: ['bob'],
    })
  })

  it('admin 合法文件 present.open:stat/applications 逐次 allow+admin 审计并返回 200', async () => {
    const response = await callRoute(fx, '/api/present.open?sessionId=s-admin&seq=1&index=0', fx.adminCookie)
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual([{ name: 'TestApp', id: 'test.app' }])
    expect(fx.applications).toHaveBeenCalledTimes(1)
    const allows = fx.audits.filter(a => a.decision === 'allow' && a.admin === true)
    expect(allows.some(a => a.tool === 'workspaceFiles.stat' && a.account === 'admin')).toBe(true)
    expect(allows.some(a => a.tool === 'desktopFiles.applications' && a.account === 'admin')).toBe(true)
  })

  it('admin 经符号链接 /etc:stat 放行但 desktopFiles.applications 物理复核拒绝 + 审计', async () => {
    renameSync(join(fx.adminRoot, 'sub'), join(fx.adminRoot, 'sub_old'))
    symlinkSync('/etc', join(fx.adminRoot, 'sub'))
    const response = await callRoute(fx, '/api/present.open?sessionId=s-admin&seq=1&index=0', fx.adminCookie)
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const allows = fx.audits.filter(a => a.decision === 'allow' && a.admin === true)
    expect(allows.some(a => a.tool === 'workspaceFiles.stat' && a.account === 'admin')).toBe(true)
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      account: 'admin',
      ok: false,
      surface: 'host',
      tool: 'desktopFiles.applications',
      reason: 'outside-tenant',
    })
  })

  it('未经 gate 直接调用上游 handler(无 invocation/ALS):包装 fail-closed guard-error', async () => {
    const response = await callUpstreamWithoutGate(fx, '/api/present.open?sessionId=s-bob&seq=1&index=0')
    expect(response.status).toBe(500)
    expect(fx.applications).not.toHaveBeenCalled()
    const deny = fx.audits.filter(a => a.decision === 'deny').at(-1)
    expect(deny).toMatchObject({
      ok: false,
      surface: 'host',
      tool: 'workspaceFiles.stat',
      reason: 'guard-error',
    })
  })
})
