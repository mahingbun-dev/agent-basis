/**
 * T2 换血防漂移(2026-11-11):admit 包装行为断言(假 connection)。
 * - mux 路径 + 合法 eterna_session → per-user Peer(principal={kind:'eterna-user',userId}),按用户缓存;
 * - mux 路径 + 无/非法 cookie → 401(fail-closed,WP3.1 起绝不退回 owner Peer);策略面未就绪 503;
 * - 所有 /api/* required 路径(WP3.1)→ 必须带有效产品会话(无 401),官方认证通过后交原 admit;
 * - 裸知识库管理网关面 /api/eternaKnowledgeAdmin/* → 403(守卫路由独占);
 * - agentPresets 一元 RPC → eterna-user Peer(与 terminal/workspaceFiles 同款换血);
 * - dispose 后 admit 还原、Peer dispose。
 *
 * T6.1 市场面 admin 门(2026-11-19)→ T6.2 读放行/写 admin(2026-11-24):同一包装对
 * MARKET_SURFACE_PREFIXES 路径先按 eterna 登录态收口——无会话 401;admin 全量放行;
 * 非 admin 只放行读白名单(MARKET_MEMBER_METHODS + 两条 detail-file),其余 403。
 * 角色逐请求现查。
 *
 * TERM-004 终端一元门(2026-11-20 W5):`/api/terminal/*` 必须换血 eterna-user Peer
 * (rc.5 浏览器 admit 恒 owner,网关对 owner 跳过 decide → 服务入口守卫无身份可判);
 * 无 eterna 会话 401、策略面未就绪 503(fail-closed,绝不退回 owner)。
 *
 * ACC-008/SEC-004 文件面门(2026-11-20 W5):`/api/workspaceFiles/*` 同因换血
 * (workspaceFileScope lookup=会话资源);`/api/mcpManager/*` 仅 admin(403/401/503)。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { installMuxIsolation, MUX_PATH } from '../src/mux.ts'
import { DEFAULT_ATTACHMENT_ISOLATION_CONFIG, installAttachmentServiceWraps, type AttachmentIsolationDeps } from '../src/attachment-guard.ts'

type Admission = { peer?: unknown; rejection?: number }

describe('T2 换血:admit 包装', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let adminId: number
  let aliceCookie: string
  let adminCookie: string

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-mux-peer-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('mux-peer-secret-mux-peer-000'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    aliceId = alice.user.id
    aliceCookie = cookieOf(aliceId)
    const root = store.createUserWithSuffix({ account: 'root', password: 'password8' })
    store.setUserRole(root.user.id, 'admin')
    adminId = root.user.id
    adminCookie = cookieOf(root.user.id)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeConnection() {
    const created: Array<{ principal: unknown }> = []
    const original = vi.fn((_request: unknown): Admission => ({ peer: 'owner-peer' }))
    const connection = {
      created,
      original,
      admit: original as (request: unknown) => unknown,
      createPeer: vi.fn((options: { principal: unknown }) => {
        created.push(options)
        return { id: `peer-${created.length}`, principal: options.principal, dispose: vi.fn() }
      }),
    }
    return connection
  }

  const admitOf = (connection: ReturnType<typeof fakeConnection>) =>
    connection.admit as unknown as (request: unknown) => Admission

  const muxReq = (cookie?: string) => ({
    url: `http://app.local${MUX_PATH}`,
    headers: typeof cookie === 'string' ? { cookie } : {},
  })
  const httpReq = (cookie?: string) => ({
    url: 'http://app.local/api/session/list',
    headers: { get: (name: string) => name === 'cookie' ? cookie : undefined },
  })
  const marketReq = (path: string, cookie?: string) => ({
    url: `http://app.local${path}`,
    headers: typeof cookie === 'string' ? { cookie } : {},
  })

  it('mux+合法 cookie → eterna-user Peer,同用户复用缓存', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(install?.wrapped).toBe(true)
    expect(install?.muxActive).toBe(true)
    const a1 = admitOf(connection)(muxReq(aliceCookie))
    expect((a1.peer as { principal: unknown }).principal).toEqual({ kind: 'eterna-user', userId: aliceId })
    const a2 = admitOf(connection)(muxReq(aliceCookie))
    expect((a2.peer as { id: string }).id).toBe((a1.peer as { id: string }).id)
    expect(connection.created).toHaveLength(1)
    install?.dispose()
  })

  it('mux+无/非法产品 cookie → 401 fail-closed(不退回 owner Peer);策略面未就绪 503', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(admitOf(connection)(muxReq()).rejection).toBe(401)
    expect(admitOf(connection)(muxReq('eterna_session=garbage')).rejection).toBe(401)
    expect(connection.original).not.toHaveBeenCalled()
    expect(connection.created).toHaveLength(0)
    install?.dispose()

    // 策略面未就绪:合法 cookie 也 503(fail-closed,绝不退回 owner)
    const c2 = fakeConnection()
    const install2 = installMuxIsolation({ store, session }, c2, () => undefined)
    expect(admitOf(c2)(muxReq(aliceCookie)).rejection).toBe(503)
    expect(c2.original).not.toHaveBeenCalled()
    expect(c2.created).toHaveLength(0)
    install2?.dispose()
  })

  it('WP3.1 无状态 cookie 逐请求对账账本:密码版本不匹配/用户已删 → 401', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    const stale = `eterna_session=${session.issue({ userId: aliceId, passwordVersion: 999 })}`
    expect(admitOf(connection)(muxReq(stale)).rejection).toBe(401)
    expect(admitOf(connection)(marketReq('/api/session/list', stale)).rejection).toBe(401)
    expect(install?.authorize({ headers: { cookie: stale }, method: 'GET', url: new URL(`http://app.local${MUX_PATH}`), transport: 'upgrade' }, 'required'))
      .toEqual({ kind: 'deny', status: 401 })
    // 改密后旧 cookie 即刻失效(pwv 递增),新 cookie 可用
    store.setPassword(aliceId, 'password8', 'newpassword9')
    expect(admitOf(connection)(muxReq(aliceCookie)).rejection).toBe(401)
    const fresh = cookieOf(aliceId)
    expect((admitOf(connection)(muxReq(fresh)).peer as { principal: unknown }).principal).toEqual({ kind: 'eterna-user', userId: aliceId })
    // 删除用户后旧 cookie 失效
    store.deleteUser(aliceId, adminId)
    expect(admitOf(connection)(muxReq(fresh)).rejection).toBe(401)
    expect(connection.created).toHaveLength(1)
    install?.dispose()
  })

  it('非 mux/非市场/非 terminal 的 /api 路径:合法 cookie → 原 admit(owner,守卫路由硬性要求);无 cookie 401', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    const unary = admitOf(connection)(httpReq(aliceCookie))
    expect(unary.peer).toBe('owner-peer')
    expect(admitOf(connection)(httpReq()).rejection).toBe(401)
    expect(admitOf(connection)(httpReq('eterna_session=garbage')).rejection).toBe(401)
    expect(connection.created).toHaveLength(0)
    install?.dispose()
  })

  it('WP3.1 裸知识库管理网关面 /api/eternaKnowledgeAdmin/* → 403(admin 也不放行);非 /api 路径不受影响', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(admitOf(connection)(marketReq('/api/eternaKnowledgeAdmin/listAccounts', aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(marketReq('/api/eternaKnowledgeAdmin/saveDoc', adminCookie)).rejection).toBe(403)
    expect(admitOf(connection)(marketReq('/api/eternaKnowledgeAdmin/listAccounts')).rejection).toBe(401)
    expect(admitOf(connection)(marketReq('/api/knowledgeAdmin/listAccounts', aliceCookie)).peer).toBe('owner-peer')
    expect(admitOf(connection)(marketReq('/assets/app.js', aliceCookie)).peer).toBe('owner-peer')
    install?.dispose()
  })

  it('WP3.1 agentPresets 一元 RPC → eterna-user Peer(无 cookie 401 / 策略未就绪 503 / 近形路径不卷入)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const method of ['list', 'read', 'select', 'composed']) {
      const admitted = admitOf(connection)(marketReq(`/api/agentPresets/${method}`, aliceCookie))
      expect((admitted.peer as { principal: unknown }).principal, method).toEqual({ kind: 'eterna-user', userId: aliceId })
    }
    expect(admitOf(connection)(marketReq('/api/agentPresets/list')).rejection).toBe(401)
    expect(admitOf(connection)(marketReq('/api/agentPresetsX/list', aliceCookie)).peer).toBe('owner-peer')
    expect(connection.created).toHaveLength(1)
    install?.dispose()
    const c2 = fakeConnection()
    const i2 = installMuxIsolation({ store, session }, c2, () => undefined)
    expect(admitOf(c2)(marketReq('/api/agentPresets/list', aliceCookie)).rejection).toBe(503)
    i2?.dispose()
  })

  it('TERM-004 终端一元路径 → eterna-user Peer(与 mux 同用户缓存;无 cookie 401)', () => {
    // rc.5:terminal 六方法资源逐会话,但浏览器 admit 恒 owner Peer、网关对 owner
    // 跳过 decide——不在 admit 换血则服务入口守卫拿不到任何身份(跨租户读 cwd/shells)。
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const method of ['environment', 'shells', 'list', 'create', 'close', 'rename']) {
      const admitted = admitOf(connection)(marketReq(`/api/terminal/${method}`, aliceCookie))
      expect((admitted.peer as { principal: unknown }).principal, method).toEqual({ kind: 'eterna-user', userId: aliceId })
    }
    // 同用户复用缓存(不逐请求建 Peer)
    expect(connection.created).toHaveLength(1)
    const anonymous = admitOf(connection)(marketReq('/api/terminal/environment'))
    expect(anonymous.rejection).toBe(401)
    const badCookie = admitOf(connection)(marketReq('/api/terminal/environment', 'eterna_session=garbage'))
    expect(badCookie.rejection).toBe(401)
    // 近形路径不倒(不能把其它 /api 面卷进换血)
    for (const path of ['/api/terminalX/environment', '/api/terminals/list', '/api/session/list']) {
      expect(admitOf(connection)(marketReq(path, aliceCookie)).peer, path).toBe('owner-peer')
    }
    install?.dispose()
  })

  it('TERM-004 策略面未就绪 → 终端一元 503(fail-closed,绝不退回 owner)', () => {
    const connection = fakeConnection()
    const box: { service?: { registerPolicy: () => unknown } } = {}
    const install = installMuxIsolation({ store, session }, connection, () => box.service)
    expect(install?.muxActive).toBe(false)
    expect(admitOf(connection)(marketReq('/api/terminal/environment', aliceCookie)).rejection).toBe(503)
    expect(connection.original).not.toHaveBeenCalled()
    expect(connection.created).toHaveLength(0)
    // 策略服务挂载后现场补注册即放行为 eterna-user Peer(无需重装)
    box.service = { registerPolicy: vi.fn(() => vi.fn()) }
    const admitted = admitOf(connection)(marketReq('/api/terminal/environment', aliceCookie))
    expect((admitted.peer as { principal: unknown }).principal).toEqual({ kind: 'eterna-user', userId: aliceId })
    install?.dispose()
  })

  it('T6.2 市场面:非 admin 的写方法 403、无 eterna 会话 401,均不触达原 admit', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    const denied = admitOf(connection)(marketReq('/api/pluginManager/installBundle', aliceCookie))
    expect(denied.rejection).toBe(403)
    const anonymous = admitOf(connection)(marketReq('/api/pluginMarket/setIndexes'))
    expect(anonymous.rejection).toBe(401)
    const badCookie = admitOf(connection)(marketReq('/api/pluginManager/removeBundle', 'eterna_session=garbage'))
    expect(badCookie.rejection).toBe(401)
    expect(connection.original).not.toHaveBeenCalled()
    expect(connection.created).toHaveLength(0)
    install?.dispose()
  })

  it('T6.2 市场面:admin 对写方法与读方法都放行到原 admit(owner Peer)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const path of ['/api/pluginManager/installBundle', '/api/pluginManager/inspect', '/api/pluginManager/listBundles']) {
      expect(admitOf(connection)(marketReq(path, adminCookie)).peer, path).toBe('owner-peer')
    }
    expect(connection.original).toHaveBeenCalledTimes(3)
    install?.dispose()
  })

  it('T6.2 市场面:非 admin 的读方法放行到原 admit(插件页全员可见只读的请求级支撑)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    // 已安装页 + 详情页 + 发现页加载所需的全部读方法
    for (const method of [
      'listBundles', 'listPlugins', 'listVersions', 'listVersionExemptions', 'readBundleDetail',
    ]) {
      expect(admitOf(connection)(marketReq(`/api/pluginManager/${method}`, aliceCookie)).peer, method).toBe('owner-peer')
    }
    for (const method of ['listIndexes', 'search', 'readEntryDetail']) {
      expect(admitOf(connection)(marketReq(`/api/pluginMarket/${method}`, aliceCookie)).peer, method).toBe('owner-peer')
    }
    // 两条 detail-file 只读图片路由(带 query 也要放行)
    expect(admitOf(connection)(marketReq('/api/plugin-manager/detail-file?document=d&path=img/a.png', aliceCookie)).peer).toBe('owner-peer')
    expect(admitOf(connection)(marketReq('/api/plugin-market/detail-file?document=d&path=img/a.png', aliceCookie)).peer).toBe('owner-peer')
    install?.dispose()
  })

  it('T6.2 市场面:未知/未分类方法与仅安装流程消费的读一律 403(fail-closed)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    // 上游将来新增的方法名(读白名单外)默认拒——这是读白名单的核心保证
    for (const method of ['someFutureWrite', 'someFutureRead']) {
      expect(admitOf(connection)(marketReq(`/api/pluginManager/${method}`, aliceCookie)).rejection, method).toBe(403)
    }
    // inspect/registries:安装对话框专用,接受路径 spec 可探测宿主文件系统 → 不开放
    expect(admitOf(connection)(marketReq('/api/pluginManager/inspect', aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(marketReq('/api/pluginManager/registries', aliceCookie)).rejection).toBe(403)
    // 市场面内但不属已知详情页的路由同样拒
    expect(admitOf(connection)(marketReq('/api/plugin-manager/other', aliceCookie)).rejection).toBe(403)
    install?.dispose()
  })

  it('T6.2 路径覆盖:近形路径与个人插件面不倒', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    // 个人插件面(eterna 自己的守卫路由)与近似路径不在市场面:普通用户照常放行到原 admit
    for (const path of ['/api/my-plugins/list', '/api/pluginManagerX/list', '/api/pluginmanager/list', '/api/session/list']) {
      expect(admitOf(connection)(marketReq(path, aliceCookie)).peer, path).toBe('owner-peer')
    }
    install?.dispose()
  })

  it('T6.2 角色现查:同一已装包装,用户提为 admin 后写方法即刻放行(无重装/无缓存)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(admitOf(connection)(marketReq('/api/pluginManager/installBundle', aliceCookie)).rejection).toBe(403)
    store.setUserRole(aliceId, 'admin')
    expect(admitOf(connection)(marketReq('/api/pluginManager/installBundle', aliceCookie)).peer).toBe('owner-peer')
    store.setUserRole(aliceId, 'user')
    expect(admitOf(connection)(marketReq('/api/pluginManager/installBundle', aliceCookie)).rejection).toBe(403)
    install?.dispose()
  })

  it('ACC-008 文件面一元路径 → eterna-user Peer;无 cookie 401;近形路径不倒', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const method of ['list', 'stat', 'read', 'readBytes', 'search']) {
      const admitted = admitOf(connection)(marketReq(`/api/workspaceFiles/${method}`, aliceCookie))
      expect((admitted.peer as { principal: unknown }).principal, method).toEqual({ kind: 'eterna-user', userId: aliceId })
    }
    expect(admitOf(connection)(marketReq('/api/workspaceFiles/list')).rejection).toBe(401)
    expect(admitOf(connection)(marketReq('/api/workspaceFiles/list', 'eterna_session=garbage')).rejection).toBe(401)
    // 流 changes 走 mux,近形路径不得被换血(避免卷入无关 /api 面)
    for (const path of ['/api/workspaceFilesX/list', '/api/workspacefiles/list', '/api/workspaceFile/list']) {
      expect(admitOf(connection)(marketReq(path, aliceCookie)).peer, path).toBe('owner-peer')
    }
    install?.dispose()
  })

  it('MCPS-006 系统 MCP 管理面:非 admin 403、无 cookie 401、admin 换血 eterna-user Peer', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const method of ['probe', 'restart']) {
      expect(admitOf(connection)(marketReq(`/api/mcpManager/${method}`, aliceCookie)).rejection, method).toBe(403)
      const allowed = admitOf(connection)(marketReq(`/api/mcpManager/${method}`, adminCookie))
      expect((allowed.peer as { principal: unknown }).principal, method).toEqual({ kind: 'eterna-user', userId: adminId })
    }
    expect(admitOf(connection)(marketReq('/api/mcpManager/probe')).rejection).toBe(401)
    // 近形路径不倒;个人层 `/api/mcp-personal/*` 不属于本门(自己的守卫路由)
    for (const path of ['/api/mcpManagerX/probe', '/api/mcpmanager/probe', '/api/mcp-personal/list']) {
      expect(admitOf(connection)(marketReq(path, aliceCookie)).peer, path).toBe('owner-peer')
    }
    install?.dispose()
  })

  it('M-5 officeKit/desktopFiles 一元路径:换血 per-user Peer(普通用户可用,包装层判权限)、无 cookie 401、近形路径不倒', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    for (const path of ['/api/officeKit/render', '/api/officeKit/generation', '/api/desktopFiles/canOpen', '/api/desktopFiles/open', '/api/desktopFiles/applications']) {
      const alice = admitOf(connection)(marketReq(path, aliceCookie))
      expect((alice.peer as { principal: unknown }).principal, path).toEqual({ kind: 'eterna-user', userId: aliceId })
      expect(admitOf(connection)(marketReq(path)).rejection, path).toBe(401)
      expect(admitOf(connection)(marketReq(path, 'eterna_session=garbage')).rejection, path).toBe(401)
      const admin = admitOf(connection)(marketReq(path, adminCookie))
      expect((admin.peer as { principal: unknown }).principal, path).toEqual({ kind: 'eterna-user', userId: adminId })
      // rc.2 authorize 桥同口径
      const bridgedAlice = install?.authorize({ headers: { cookie: aliceCookie }, method: 'POST', url: new URL(`http://app.local${path}`), transport: 'http' }, 'required') as { kind: string; peer?: { principal: unknown } }
      expect(bridgedAlice.kind, path).toBe('allow')
      expect(bridgedAlice.peer?.principal, path).toEqual({ kind: 'eterna-user', userId: aliceId })
      expect(install?.authorize({ headers: {}, method: 'POST', url: new URL(`http://app.local${path}`), transport: 'http' }, 'required'), path)
        .toEqual({ kind: 'deny', status: 401 })
      const bridged = install?.authorize({ headers: { cookie: adminCookie }, method: 'POST', url: new URL(`http://app.local${path}`), transport: 'http' }, 'required') as { kind: string; peer?: { principal: unknown } }
      expect(bridged.kind, path).toBe('allow')
      expect(bridged.peer?.principal, path).toEqual({ kind: 'eterna-user', userId: adminId })
    }
    for (const path of ['/api/officeKitX/render', '/api/officekit/render', '/api/desktopFilesX/open', '/api/desktopfiles/open']) {
      expect(admitOf(connection)(marketReq(path, aliceCookie)).peer, path).toBe('owner-peer')
    }
    install?.dispose()

    // 策略面未就绪:mux 换血面 fail-closed 503(含 officeKit/desktopFiles)
    const c2 = fakeConnection()
    const i2 = installMuxIsolation({ store, session }, c2, () => undefined)
    for (const path of ['/api/officeKit/render', '/api/desktopFiles/open']) {
      expect(admitOf(c2)(marketReq(path, aliceCookie)).rejection, path).toBe(503)
      expect(admitOf(c2)(marketReq(path, adminCookie)).rejection, path).toBe(503)
      expect(i2?.authorize({ headers: { cookie: aliceCookie }, method: 'POST', url: new URL(`http://app.local${path}`), transport: 'http' }, 'required'), path)
        .toEqual({ kind: 'deny', status: 503 })
    }
    i2?.dispose()
  })

  it('MCPS-006 策略面未就绪 → 系统 MCP 一元 503(fail-closed)', () => {
    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, () => undefined)
    expect(admitOf(connection)(marketReq('/api/mcpManager/probe', adminCookie)).rejection).toBe(503)
    expect(admitOf(connection)(marketReq('/api/workspaceFiles/list', aliceCookie)).rejection).toBe(503)
    expect(connection.original).not.toHaveBeenCalled()
    install?.dispose()
  })

  it('dispose 还原 admit 并 dispose per-user Peer;策略注销', () => {
    const connection = fakeConnection()
    const disposePolicy = vi.fn()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn(() => disposePolicy) })
    admitOf(connection)(muxReq(aliceCookie))
    install?.dispose()
    expect(connection.admit).toBe(connection.original)
    expect(disposePolicy).toHaveBeenCalledTimes(1)
    expect(connection.created[0] && (connection.created[0].principal as { kind: string }).kind).toBe('eterna-user')
  })

  it('connection 缺席 → undefined(装载告警路径);remoteAccess 缺席 → 市场门先装、换血待补注册', () => {
    expect(installMuxIsolation({ store, session }, undefined, { registerPolicy: vi.fn() })).toBeUndefined()

    // T6.1:remoteAccess 晚挂载时 admit 包装(市场门)必须已在——不得出现无门窗口。
    const connection = fakeConnection()
    const box: { service?: { registerPolicy: () => unknown } } = {}
    const install = installMuxIsolation({ store, session }, connection, () => box.service)
    expect(install?.wrapped).toBe(true)
    expect(install?.muxActive).toBe(false)
    // 过渡态:策略面未就绪时 mux fail-closed 503(绝不退回 owner);市场门已生效
    expect(admitOf(connection)(muxReq(aliceCookie)).rejection).toBe(503)
    expect(admitOf(connection)(marketReq('/api/pluginManager/installBundle', aliceCookie)).rejection).toBe(403)
    // 服务晚挂载 → retryPolicy 补注册,换血即刻生效
    const disposePolicy = vi.fn()
    box.service = { registerPolicy: vi.fn(() => disposePolicy) }
    expect(install?.retryPolicy()).toBe(true)
    expect(install?.muxActive).toBe(true)
    expect((admitOf(connection)(muxReq(aliceCookie)).peer as { principal: unknown }).principal)
      .toEqual({ kind: 'eterna-user', userId: aliceId })
    install?.dispose()
    expect(disposePolicy).toHaveBeenCalledTimes(1)
  })

  describe('rc.2 webserver/authorize 桥', () => {
    const authorizeReq = (path: string, cookie?: string, transport: 'http' | 'upgrade' = path === MUX_PATH ? 'upgrade' : 'http') => ({
      headers: typeof cookie === 'string' ? { cookie } : {},
      method: transport === 'upgrade' ? 'GET' : 'POST',
      url: new URL(`http://app.local${path}`),
      transport,
    })

    it('非 /api 路径与 anonymous 返回 undefined 且不触碰原 admit;/api required 先经原 admit 且传 href', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
      expect(install).toBeDefined()
      expect(install?.authorize(authorizeReq('/index.html', aliceCookie), 'required')).toBeUndefined()
      expect(install?.authorize(authorizeReq('/assets/app.js', aliceCookie), 'required')).toBeUndefined()
      expect(install?.authorize(authorizeReq(MUX_PATH, aliceCookie), 'anonymous')).toBeUndefined()
      expect(install?.authorize(authorizeReq('/api/session/list', aliceCookie), 'anonymous')).toBeUndefined()
      expect(connection.original).not.toHaveBeenCalled()

      // /api/* required + 合法产品会话 → 官方认证 owner Peer(guard 路由/上游 unary 同现有语义)
      expect(install?.authorize(authorizeReq('/api/session/list', aliceCookie), 'required'))
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
      expect(connection.original).toHaveBeenCalledTimes(1)
      const facts = connection.original.mock.calls[0]?.[0] as { url?: unknown; transport?: unknown }
      expect(facts.url).toBe('http://app.local/api/session/list')
      // 无/非法产品会话 → 401(官方 cookie 单独不足以访问 API)
      expect(install?.authorize(authorizeReq('/api/session/list'), 'required')).toEqual({ kind: 'deny', status: 401 })
      expect(install?.authorize(authorizeReq('/api/session/list', 'eterna_session=garbage'), 'required'))
        .toEqual({ kind: 'deny', status: 401 })
      // bare knowledge admin 403;agentPresets 换血
      expect(install?.authorize(authorizeReq('/api/eternaKnowledgeAdmin/listAccounts', adminCookie), 'required'))
        .toEqual({ kind: 'deny', status: 403 })
      expect(install?.authorize(authorizeReq('/api/eternaKnowledgeAdmin/listAccounts'), 'required'))
        .toEqual({ kind: 'deny', status: 401 })
      const preset = install?.authorize(authorizeReq('/api/agentPresets/list', aliceCookie), 'required')
      expect(preset).toMatchObject({ kind: 'allow' })
      expect((preset as { peer: { principal: unknown } }).peer.principal).toEqual({ kind: 'eterna-user', userId: aliceId })
      expect(install?.authorize(authorizeReq('/api/agentPresets/list'), 'required')).toEqual({ kind: 'deny', status: 401 })
      // 请求未带产品会话时不建 per-user Peer
      expect(connection.created).toHaveLength(1)
      install?.dispose()
    })

    it('官方来源/凭据拒绝先于产品门:原 admit 401/403/503 原样映射为 deny,不建 per-user Peer', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
      for (const status of [401, 403, 503] as const) {
        connection.original.mockReturnValueOnce({ rejection: status })
        expect(install?.authorize(authorizeReq(MUX_PATH, adminCookie), 'required'), String(status)).toEqual({ kind: 'deny', status })
        connection.original.mockReturnValueOnce({ rejection: status })
        expect(install?.authorize(authorizeReq('/api/pluginManager/installBundle', adminCookie), 'required'), String(status)).toEqual({ kind: 'deny', status })
      }
      connection.original.mockReturnValueOnce({ rejection: 401 })
      expect(install?.authorize(authorizeReq('/api/terminal/environment', aliceCookie), 'required')).toEqual({ kind: 'deny', status: 401 })
      expect(connection.created).toHaveLength(0)
      install?.dispose()
    })

    it('WP3.1 mux:官方认证 + 合法产品 cookie → per-user Peer;无/非法产品 cookie 401 fail-closed(不退回 owner)', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
      const swapped = install?.authorize(authorizeReq(MUX_PATH, aliceCookie), 'required')
      expect(swapped).toMatchObject({ kind: 'allow' })
      expect((swapped as { peer: { principal: unknown } }).peer.principal).toEqual({ kind: 'eterna-user', userId: aliceId })
      expect(install?.authorize(authorizeReq(MUX_PATH), 'required')).toEqual({ kind: 'deny', status: 401 })
      expect(install?.authorize(authorizeReq(MUX_PATH, 'eterna_session=garbage'), 'required'))
        .toEqual({ kind: 'deny', status: 401 })
      expect(connection.created).toHaveLength(1)
      install?.dispose()
    })

    it('WP3.1 mux:策略面未就绪时 503 fail-closed(绝不退回 owner);官方认证拒绝仍先映射', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, () => undefined)
      expect(install?.authorize(authorizeReq(MUX_PATH, aliceCookie), 'required'))
        .toEqual({ kind: 'deny', status: 503 })
      connection.original.mockReturnValueOnce({ rejection: 401 })
      expect(install?.authorize(authorizeReq(MUX_PATH, aliceCookie), 'required')).toEqual({ kind: 'deny', status: 401 })
      expect(connection.created).toHaveLength(0)
      install?.dispose()
    })

    it('市场面:官方认证后无产品会话 401;非 admin 读放行(owner Peer)/写 403;admin 写放行', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
      expect(install?.authorize(authorizeReq('/api/pluginManager/listBundles'), 'required')).toEqual({ kind: 'deny', status: 401 })
      expect(install?.authorize(authorizeReq('/api/pluginManager/installBundle', aliceCookie), 'required')).toEqual({ kind: 'deny', status: 403 })
      expect(install?.authorize(authorizeReq('/api/pluginManager/listBundles', aliceCookie), 'required'))
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
      expect(install?.authorize(authorizeReq('/api/pluginManager/installBundle', adminCookie), 'required'))
        .toEqual({ kind: 'allow', peer: 'owner-peer' })
      install?.dispose()
    })

    it('terminal/workspaceFiles/mcpManager:官方认证后换血或 admin 门仍生效', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
      for (const path of ['/api/terminal/environment', '/api/workspaceFiles/list']) {
        const result = install?.authorize(authorizeReq(path, aliceCookie), 'required')
        expect(result, path).toMatchObject({ kind: 'allow' })
        expect((result as { peer: { principal: unknown } }).peer.principal, path).toEqual({ kind: 'eterna-user', userId: aliceId })
        expect(install?.authorize(authorizeReq(path), 'required'), path).toEqual({ kind: 'deny', status: 401 })
      }
      expect(install?.authorize(authorizeReq('/api/mcpManager/probe', aliceCookie), 'required')).toEqual({ kind: 'deny', status: 403 })
      const adminMcp = install?.authorize(authorizeReq('/api/mcpManager/probe', adminCookie), 'required')
      expect(adminMcp).toMatchObject({ kind: 'allow' })
      expect((adminMcp as { peer: { principal: unknown } }).peer.principal).toEqual({ kind: 'eterna-user', userId: adminId })
      expect(install?.authorize(authorizeReq('/api/mcpManager/probe'), 'required')).toEqual({ kind: 'deny', status: 401 })
      install?.dispose()
    })

    it('策略面未就绪:terminal/workspaceFiles/mcpManager fail-closed 503(不退回 owner)', () => {
      const connection = fakeConnection()
      const install = installMuxIsolation({ store, session }, connection, () => undefined)
      for (const path of ['/api/terminal/environment', '/api/workspaceFiles/list', '/api/mcpManager/probe']) {
        expect(install?.authorize(authorizeReq(path, adminCookie), 'required'), path).toEqual({ kind: 'deny', status: 503 })
      }
      install?.dispose()
    })
  })
  it('M-3 真实 mux admission(per-user Peer)驱动宿主包装:admin 每次调用写 allow+admin 审计,普通用户按租户/权限面判定', () => {
    const tenantRoot = join(dir, 'workspaces')
    const aliceRoot = join(tenantRoot, 'alice')
    const adminRoot = join(tenantRoot, 'root')
    const storeRoot = join(dir, 'data', 'attachments', 'v1')
    const cacheRoot = join(dir, 'data', 'cache', 'attachments')
    for (const p of [aliceRoot, adminRoot, join(storeRoot, 'objects'), cacheRoot]) mkdirSync(p, { recursive: true })
    const aliceFile = join(aliceRoot, 'note.txt')
    const adminFile = join(adminRoot, 'note.txt')
    writeFileSync(aliceFile, 'alice')
    writeFileSync(adminFile, 'admin')
    const objPath = join(storeRoot, 'objects', 'aa', 'a'.repeat(64))
    mkdirSync(join(storeRoot, 'objects', 'aa'), { recursive: true })
    writeFileSync(objPath, 'secret')

    const connection = fakeConnection()
    const install = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    const adminAdmission = admitOf(connection)(marketReq('/api/workspaceFiles/list', adminCookie))
    const aliceAdmission = admitOf(connection)(marketReq('/api/officeKit/render', aliceCookie))
    const adminPeer = (adminAdmission.peer as { principal: unknown } | undefined)
    const alicePeer = (aliceAdmission.peer as { principal: unknown } | undefined)
    expect(adminPeer?.principal).toEqual({ kind: 'eterna-user', userId: adminId })
    expect(alicePeer?.principal).toEqual({ kind: 'eterna-user', userId: aliceId })
    expect(adminAdmission.peer).not.toBe('owner-peer')
    // authorize 桥同一 per-user Peer 语义(用于 officeKit/desktopFiles)
    const bridgedAdmin = install?.authorize({ headers: { cookie: adminCookie }, method: 'POST', url: new URL('http://app.local/api/desktopFiles/canOpen'), transport: 'http' }, 'required') as { kind: string; peer?: { principal?: unknown } }
    expect(bridgedAdmin.kind).toBe('allow')
    expect(bridgedAdmin.peer?.principal).toEqual({ kind: 'eterna-user', userId: adminId })
    expect(bridgedAdmin.peer).not.toBe('owner-peer')

    const audits: Array<Record<string, unknown>> = []
    const calls: string[] = []
    const workspaceFiles = {
      read(...args: unknown[]) { void args; calls.push('wf.read'); return 'text' },
      readBytes(...args: unknown[]) { void args; calls.push('wf.readBytes'); return new Uint8Array() },
      stat(...args: unknown[]) { void args; calls.push('wf.stat'); return { size: 1 } },
    }
    const officeKit = { render(...args: unknown[]) { void args; calls.push('office.render'); return new Uint8Array() } }
    const desktopFiles = {
      canOpen(...args: unknown[]) { void args; calls.push('desktop.canOpen'); return true },
      open(...args: unknown[]) { void args; calls.push('desktop.open'); return true },
      applications(...args: unknown[]) { void args; calls.push('desktop.applications'); return [] },
    }
    const deps: AttachmentIsolationDeps = {
      store,
      sessionOwner: id => store.sessionOwner(id),
      accountOf: id => store.getUserById(id)?.account,
      roots: { store: storeRoot, cache: cacheRoot },
      cwdOf: () => aliceRoot,
      currentSessionId: () => undefined,
      env: { DSH_HOME: join(dir, 'data'), HOME: dir },
      config: DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
      accountRootOf: account => join(tenantRoot, account),
      tenantRoot,
      workspaceFiles,
      officeKit,
      desktopFiles,
    }
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    const adminCtx = { ctx: { invocation: { peer: adminAdmission.peer } } }
    const aliceCtx = { ctx: { invocation: { peer: aliceAdmission.peer } } }
    const denied = (run: () => unknown): Record<string, unknown> => {
      try {
        run()
      } catch (error) {
        expect(error).toMatchObject({ name: 'RemoteError', code: 'tenant/denied' })
        return audits.at(-1) as Record<string, unknown>
      }
      throw new Error('expected throw')
    }
    try {
      // admin(经真实 mux/admit 换血 per-user Peer): workspaceFiles/officeKit/desktopFiles 每次写 allow+admin
      expect(workspaceFiles.read.call(adminCtx, { workspaceRoot: adminRoot }, adminFile)).toBe('text')
      expect(audits.at(-1)).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'allow', admin: true, account: 'root', path: adminFile,
      })
      expect(workspaceFiles.read.call(adminCtx, { workspaceRoot: adminRoot }, objPath)).toBe('text')
      expect(audits.at(-1)).toMatchObject({ decision: 'allow', admin: true, account: 'root', objectId: `sha256:${'a'.repeat(64)}` })
      expect(officeKit.render.call(
        { ctx: { invocation: { peer: bridgedAdmin.peer } } },
        { workspaceRoot: adminRoot },
        adminFile,
      )).toBeInstanceOf(Uint8Array)
      expect(audits.at(-1)).toMatchObject({ surface: 'host', tool: 'officeKit.render', decision: 'allow', admin: true, account: 'root' })
      for (const method of ['canOpen', 'open', 'applications'] as const) {
        const fn: (...args: unknown[]) => unknown = desktopFiles[method]
        expect(fn.call({ ctx: { invocation: { peer: bridgedAdmin.peer } } }, adminFile)).toBeDefined()
        expect(audits.at(-1)).toMatchObject({ surface: 'host', tool: `desktopFiles.${method}`, decision: 'allow', admin: true, account: 'root' })
      }
      // 普通用户(经真实 mux/admit 换血 per-user Peer):普通路径放行无审计;库内拒绝;desktopFiles 仅 admin
      const before = audits.length
      expect(workspaceFiles.read.call(aliceCtx, { workspaceRoot: aliceRoot }, aliceFile)).toBe('text')
      expect(officeKit.render.call(aliceCtx, { workspaceRoot: aliceRoot }, aliceFile)).toBeInstanceOf(Uint8Array)
      expect(audits).toHaveLength(before)
      expect(denied(() => workspaceFiles.read.call(aliceCtx, { workspaceRoot: aliceRoot }, objPath))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'deny', reason: 'attachment-store', account: 'alice',
      })
      expect(denied(() => desktopFiles.canOpen.call(aliceCtx, aliceFile))).toMatchObject({
        surface: 'host', tool: 'desktopFiles.canOpen', decision: 'deny', reason: 'admin-only', account: 'alice',
      })
      expect(calls).toEqual(expect.arrayContaining(['wf.read', 'office.render', 'desktop.canOpen', 'desktop.open', 'desktop.applications']))
    } finally {
      wraps.dispose()
      install?.dispose()
    }
  })

})
