/**
 * 工作台实时流桥门禁(38 号 O-5/G2-C4 的 access 侧;铁律 T2 路由面独占——唯一
 * 登记点在本包 plugin.ts):登录会话守卫(401/405)、hub 缺席与未就绪 503
 * fail-closed、SSE 响应头(no-store,AGENTS.md 交互纪律)、装载时序(先订阅后
 * 首帧——快照/续传两分支)、增量转发与断连退订。
 * 真实 store+session(临时目录),hub 为受控假件(载荷语义归 workbench,桥零领域知识)。
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { SessionService } from '../src/session.ts'
import { createStreamBridgeHandler, WORKBENCH_STREAM_SERVICE_KEY, WORKBENCH_TASKS_SERVICE_KEY, type PluginStreamHub } from '../src/stream.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { WORKBENCH_STREAM_ENDPOINT } from '../src/tenant.ts'
import { UserStore } from '../src/store.ts'

const SNAPSHOT_FRAME = 'id: 1\nevent: workbench\ndata: {"kind":"snapshot","seq":1,"snapshot":{}}\n\n'
const DELTA_FRAME = 'id: 2\nevent: workbench\ndata: {"kind":"tickets-updated","seq":2,"tickets":[]}\n\n'

/** 受控 live hub 假件(记录订阅/退订与续传参数;载荷为两帧固定文本)。 */
interface FakeHub extends PluginStreamHub {
  readonly subscribed: ((frame: string) => void)[]
  readonly replayIds: number[]
  readonly unsubCount: () => number
  push(frame: string): void
}

function fakeHub(overrides: Partial<PluginStreamHub> = {}): FakeHub {
  const subscribed: ((frame: string) => void)[] = []
  const replayIds: number[] = []
  let unsubscribed = 0
  const hub = {
    subscribed,
    replayIds,
    unsubCount: () => unsubscribed,
    push(frame: string) { for (const onFrame of subscribed) onFrame(frame) },
    ready: () => true,
    snapshotFrame: () => SNAPSHOT_FRAME,
    replayFrames: (lastEventId: number) => { replayIds.push(lastEventId); return [DELTA_FRAME] },
    subscribe: (onFrame: (frame: string) => void) => {
      subscribed.push(onFrame)
      return () => { unsubscribed += 1 }
    },
    ...overrides,
  }
  return hub
}

describe('工作台实时流桥(access 登记面)', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let auditEvents: AccessAuditEvent[]
  let cookie: string
  let adminCookie: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-stream-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
    auditEvents = []
    const user = store.createUserWithSuffix({ account: 'wb-user', password: 'Test-only-pass-9', role: 'user' }).user
    const token = session.issue({ userId: user.id, passwordVersion: user.passwordVersion })
    cookie = session.setCookieHeader(token).split(';')[0] ?? ''
    const admin = store.createUserWithSuffix({ account: 'wb-admin', password: 'Test-only-pass-9', role: 'admin' }).user
    const adminToken = session.issue({ userId: admin.id, passwordVersion: admin.passwordVersion })
    adminCookie = session.setCookieHeader(adminToken).split(';')[0] ?? ''
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const deps = (hub: PluginStreamHub | undefined, realm: string | null | undefined = 'wb-user') => ({
    store,
    session,
    reflect: {
      get: (name: string) => name === WORKBENCH_STREAM_SERVICE_KEY
        ? hub
        : name === WORKBENCH_TASKS_SERVICE_KEY && realm !== null && realm !== undefined ? { realm } : undefined,
    },
    audit: (event: AccessAuditEvent) => { auditEvents.push(event) },
  })

  /**
   * 起一个只挂本桥的最小 HTTP 服务,返回首个响应块(SSE 流不读尽——连接保持打开,
   * 读到首块即断开以触发服务端退订清理)。
   */
  const serve = async (hub: PluginStreamHub | undefined, requestHeaders: Record<string, string> = {}, method = 'GET', realm: string | null = 'wb-user'): Promise<{ status: number; headers: Record<string, string>; body: string; close(): Promise<void> }> => {
    const server = createServer((req, res) => { createStreamBridgeHandler(deps(hub, realm))(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo
    const controller = new AbortController()
    const close = (): Promise<void> => {
      server.closeAllConnections()
      return new Promise((resolve) => { server.close(() => { resolve() }) })
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}${WORKBENCH_STREAM_ENDPOINT}`, {
        method, headers: requestHeaders, signal: controller.signal,
      })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, name) => { headers[name] = value })
      const reader = response.body!.getReader()
      const first = await reader.read()
      const body = first.done ? '' : new TextDecoder().decode(first.value)
      controller.abort()
      return { status: response.status, headers, body, close }
    } catch (error) {
      await close()
      throw error
    }
  }

  it('守卫面:非 GET 405;未登录/会话失效 401(中文文案)', async () => {
    const hub = fakeHub()
    const denied = await serve(hub, {}, 'POST')
    expect(denied.status).toBe(405)
    expect(denied.body).toContain('仅支持 GET')
    await denied.close()

    const anonymous = await serve(hub)
    expect(anonymous.status).toBe(401)
    expect(anonymous.body).toContain('未登录')
    await anonymous.close()

    const stale = await serve(hub, { cookie: 'eterna_session=forged' })
    expect(stale.status).toBe(401)
    await stale.close()
  })

  it('fail-closed:hub 缺席或未就绪 503(装配竞态/插件停用不给假流)', async () => {
    const missing = await serve(undefined, { cookie })
    expect(missing.status).toBe(503)
    expect(missing.body).toContain('未就绪')
    await missing.close()

    const notReady = await serve(fakeHub({ ready: () => false }), { cookie })
    expect(notReady.status).toBe(503)
    await notReady.close()
  })

  it('装载:200 SSE 头(no-store)+ 先订阅后快照;Last-Event-ID 走续传分支', async () => {
    const hub = fakeHub()
    const ok = await serve(hub, { cookie })
    try {
      expect(ok.status).toBe(200)
      expect(ok.headers['content-type']).toContain('text/event-stream')
      expect(ok.headers['cache-control']).toContain('no-store')
      // 时序契约:先订阅(subscribe 已被调用)再写首帧(快照帧在响应体)
      expect(hub.subscribed.length).toBe(1)
      expect(ok.body.startsWith(SNAPSHOT_FRAME)).toBe(true)
    } finally {
      await ok.close()
    }

    const resume = await serve(hub, { cookie, 'last-event-id': '2' })
    try {
      expect(resume.status).toBe(200)
      expect(hub.replayIds).toEqual([2])
      expect(resume.body).toContain(DELTA_FRAME.trimEnd())
    } finally {
      await resume.close()
    }
  })

  it('增量转发与断连退订:订阅方推帧到响应流;连接关闭即退订', async () => {
    const hub = fakeHub()
    const server = createServer((req, res) => { createStreamBridgeHandler(deps(hub))(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo
    const controller = new AbortController()
    const response = await fetch(`http://127.0.0.1:${port}${WORKBENCH_STREAM_ENDPOINT}`, {
      headers: { cookie }, signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe(SNAPSHOT_FRAME)
    // 订阅通道推帧 → 响应流到达
    const pending = reader.read()
    hub.push(DELTA_FRAME)
    const second = await pending
    expect(new TextDecoder().decode(second.value)).toBe(DELTA_FRAME)
    // 断连 → 退订(hub 假件的退订闭包被调用)
    expect(hub.unsubCount()).toBe(0)
    controller.abort()
    await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
    expect(hub.unsubCount()).toBe(1)
    void reader
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })
  })

  it('归属门:非域主账号跨账号订阅 403 fail-closed;realm 缺席拒;admin 全量放行', async () => {
    const hub = fakeHub()
    const other = store.createUserWithSuffix({ account: 'wb-other', password: 'Test-only-pass-9', role: 'user' }).user
    const otherToken = session.issue({ userId: other.id, passwordVersion: other.passwordVersion })
    const otherCookie = session.setCookieHeader(otherToken).split(';')[0] ?? ''

    // 账号 B(非域主)不能订阅部署 realm 的工作台流,且不触发任何 hub 订阅
    const denied = await serve(hub, { cookie: otherCookie })
    try {
      expect(denied.status).toBe(403)
      expect(denied.headers['cache-control']).toContain('no-store')
      expect(denied.body).toContain('无权访问工作台实时流')
      expect(hub.subscribed.length).toBe(0)
    } finally {
      await denied.close()
    }

    // 非 admin 且 tasks realm 反射缺席 → fail-closed 403(不猜归属)
    const noRealm = await serve(hub, { cookie: otherCookie }, 'GET', null)
    try {
      expect(noRealm.status).toBe(403)
      expect(hub.subscribed.length).toBe(0)
    } finally {
      await noRealm.close()
    }

    // admin 全量放行(即使 realm 与账号名不同)
    const admin = await serve(hub, { cookie: adminCookie }, 'GET', 'some-other-realm')
    try {
      expect(admin.status).toBe(200)
      expect(admin.headers['content-type']).toContain('text/event-stream')
      expect(admin.body.startsWith(SNAPSHOT_FRAME)).toBe(true)
    } finally {
      await admin.close()
    }
  })

  it('多账号路由形态(realm="*"):非 admin 403,admin 也 fail-closed 503(不推全员工单流)', async () => {
    const hub = fakeHub()
    const denied = await serve(hub, { cookie }, 'GET', '*')
    try {
      expect(denied.status).toBe(403)
      expect(hub.subscribed.length).toBe(0)
    } finally {
      await denied.close()
    }
    const admin = await serve(hub, { cookie: adminCookie }, 'GET', '*')
    try {
      expect(admin.status).toBe(503)
      expect(admin.headers['cache-control']).toContain('no-store')
      expect(admin.body).toContain('未就绪')
      expect(hub.subscribed.length).toBe(0)
    } finally {
      await admin.close()
    }
  })

  it('端点路径单一事实源:桥常量与守卫清单登记行一致(G2-C4)', () => {
    expect(WORKBENCH_STREAM_ENDPOINT).toBe('/workbench/api/stream')
    expect(WORKBENCH_STREAM_SERVICE_KEY).toBe('eternaWorkbenchStream')
  })

  it('/access/api/me canSubscribeWorkbench 与 SSE 归属门同口径(同一 reflect/store/session 交叉验证)', async () => {
    const reflectOf = (hub: PluginStreamHub | undefined, realm: string | undefined) => ({
      get: (name: string) => name === WORKBENCH_STREAM_SERVICE_KEY
        ? hub
        : name === WORKBENCH_TASKS_SERVICE_KEY && realm !== undefined ? { realm } : undefined,
    })
    type MeResult = { status: number; raw: string; body: Record<string, unknown>; headers: Record<string, string> }
    const meOf = (
      cookie: string, hub: PluginStreamHub | undefined, realm: string | undefined,
    ): MeResult => {
      const accessDeps: AccessDeps = {
        store,
        session,
        loginWindow: new SlidingWindow(5, 60_000),
        globalWindow: new SlidingWindow(30, 60_000),
        audit: (event: AccessAuditEvent) => { auditEvents.push(event) },
        bridgeHome: () => 'http://app.local/',
        dataDir: dir,
        provisionWorkspace: async () => {},
        reflect: reflectOf(hub, realm),
      }
      const reply = handleAccessRequest(accessDeps, {
        method: 'GET', pathname: '/access/api/me', cookie, origin: undefined,
        host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined,
      })
      const headers: Record<string, string> = {}
      for (const [name, value] of reply.headers) headers[name.toLowerCase()] = value
      const raw = typeof reply.body === 'string' ? reply.body : ''
      return { status: reply.status, raw, body: JSON.parse(raw) as Record<string, unknown>, headers }
    }
    const streamOf = async (cookie: string, hub: PluginStreamHub | undefined, realm: string | undefined) =>
      serve(hub, { cookie }, 'GET', realm ?? null)

    const approver = store.createUserWithSuffix({ account: 'wb-approver', password: 'Test-only-pass-9', role: 'approver' }).user
    const approverToken = session.issue({ userId: approver.id, passwordVersion: approver.passwordVersion })
    const approverCookie = session.setCookieHeader(approverToken).split(';')[0] ?? ''
    const other = store.createUserWithSuffix({ account: 'wb-other', password: 'Test-only-pass-9', role: 'user' }).user
    const otherToken = session.issue({ userId: other.id, passwordVersion: other.passwordVersion })
    const otherCookie = session.setCookieHeader(otherToken).split(';')[0] ?? ''

    // [身份, hub 场景, realm] —— realm=undefined 表示 tasks 服务反射缺席
    const cases: Array<{ label: string; cookie: string; hub: PluginStreamHub | undefined; realm: string | undefined }> = [
      // 归属通过 → /me true,流不因权限 403(200 或就绪类 503)
      { label: 'admin + 就绪 hub + 他人 realm', cookie: adminCookie, hub: fakeHub(), realm: 'wb-user' },
      { label: 'admin + 就绪 hub + realm 缺席', cookie: adminCookie, hub: fakeHub(), realm: undefined },
      { label: 'admin + 就绪 hub + realm=*', cookie: adminCookie, hub: fakeHub(), realm: '*' },
      { label: 'admin + hub 缺席', cookie: adminCookie, hub: undefined, realm: 'wb-user' },
      { label: 'admin + hub 未就绪', cookie: adminCookie, hub: fakeHub({ ready: () => false }), realm: 'wb-user' },
      { label: 'user 域主 + 就绪 hub', cookie, hub: fakeHub(), realm: 'wb-user' },
      { label: 'approver 域主 + 就绪 hub', cookie: approverCookie, hub: fakeHub(), realm: 'wb-approver' },
      { label: 'user 域主 + hub 缺席(权限真/就绪假)', cookie, hub: undefined, realm: 'wb-user' },
      { label: 'user 域主 + hub 未就绪(权限真/就绪假)', cookie, hub: fakeHub({ ready: () => false }), realm: 'wb-user' },
      // 归属拒绝 → /me false,流 403 且不订阅
      { label: 'user 非域主', cookie: otherCookie, hub: fakeHub(), realm: 'wb-user' },
      { label: 'approver 非域主', cookie: approverCookie, hub: fakeHub(), realm: 'wb-user' },
      { label: 'user realm 缺席', cookie, hub: fakeHub(), realm: undefined },
      { label: 'approver realm 缺席', cookie: approverCookie, hub: fakeHub(), realm: undefined },
      { label: 'user realm=*', cookie, hub: fakeHub(), realm: '*' },
      { label: 'user 非域主 + hub 缺席', cookie: otherCookie, hub: undefined, realm: 'wb-user' },
    ]

    for (const item of cases) {
      const me = meOf(item.cookie, item.hub, item.realm)
      expect(me.status, item.label).toBe(200)
      expect(me.headers['cache-control'], item.label).toBe('no-store')
      expect(me.raw, item.label).not.toContain('"realm"')
      const can = me.body.canSubscribeWorkbench
      expect(typeof can, item.label).toBe('boolean')
      const stream = await streamOf(item.cookie, item.hub, item.realm)
      try {
        if (can === true) {
          expect(stream.status, item.label).not.toBe(403)
          expect([200, 503], item.label).toContain(stream.status)
        } else {
          expect(stream.status, item.label).toBe(403)
          expect(stream.headers['cache-control'], item.label).toContain('no-store')
          expect(stream.body, item.label).toContain('无权访问工作台实时流')
        }
        if (item.hub !== undefined && 'subscribed' in item.hub) {
          const hub = item.hub as FakeHub
          if (stream.status === 200) expect(hub.subscribed.length, item.label).toBe(1)
          else expect(hub.subscribed.length, item.label).toBe(0)
        }
      } finally {
        await stream.close()
      }
    }

    // 权限 vs 就绪分离:admin + 无 tasks/hub → /me true 且流 503(非 403)
    const adminMe = meOf(adminCookie, undefined, undefined)
    expect(adminMe.body.canSubscribeWorkbench).toBe(true)
    const adminStream = await streamOf(adminCookie, undefined, undefined)
    try {
      expect(adminStream.status).toBe(503)
      expect(adminStream.body).toContain('工作台实时流未就绪')
    } finally {
      await adminStream.close()
    }

    // 多账号聚合形态:admin /me true(归属通过),流仍 503 未就绪(非 403)
    const adminStarMe = meOf(adminCookie, fakeHub(), '*')
    expect(adminStarMe.body.canSubscribeWorkbench).toBe(true)
    const adminStarStream = await streamOf(adminCookie, fakeHub(), '*')
    try {
      expect(adminStarStream.status).toBe(503)
      expect(adminStarStream.body).toContain('多账号任务内核的工作台实时流尚未就绪')
    } finally {
      await adminStarStream.close()
    }
  })
})
