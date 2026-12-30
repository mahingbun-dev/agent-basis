/**
 * PR #261 第三轮评审 B-2/M-1/M-2:真实链路集成测试。
 *
 * 链路 = installMuxIsolation(admit/authorize 换血 per-user eterna-user Peer)
 *      → 真实上游 RemoteAccessService.decide(bindingsFor 策略)
 *      → 真实 @deepseek-ai/cordis 服务代理(this.ctx.invocation)
 *      → createHostReadGuardRegistry 已装配的 workspaceFiles/officeKit/desktopFiles 守卫。
 *
 * 覆盖:
 * - 产品请求(officeKit/desktopFiles/workspaceFiles)不再拿 owner Peer,而是 per-user eterna-user Peer;
 * - 真实 RemoteAccessService:officeKit/render 本人会话放行(含非 admin)、他人会话拒绝、
 *   officeKit/generation 全员放行;desktopFiles 全局动作仅 admin;
 * - 跨租户/绝对路径/他人 sessionId/保护路径/`~`/越界 symlink 在已装配守卫处抛
 *   tenant/denied(isDSHRemoteError)并写 access.host.read.guard 审计;
 * - M-2:workspaceFiles.changes 监听根外文件/受保护路径/他人会话被拒;
 * - 对照:owner/system 非产品调用原样放行。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { bindingsFor, installMuxIsolation } from '../src/mux.ts'
import {
  createHostReadGuardRegistry,
  HOST_GUARD_SERVICE_KEYS,
  HOST_READ_DENY_REASON,
  type HostGuardServiceKey,
  type HostReadAuditEntry,
} from '../src/host-read-guard.ts'

type Principal = { kind: string; userId?: number }

interface RemoteAccessLike {
  decide(request: {
    principal: Principal
    action: string
    resources: Array<{ kind: string; id?: string }>
    args?: unknown
  }): { kind: string; reason?: string }
}

interface CordisContextLike {
  provide(name: string, value: unknown): unknown
  reflect: { get(name: string, strict?: boolean): unknown }
  extend(props: Record<string, unknown>): CordisContextLike
  get(name: string): unknown
}

interface GuardServiceMap {
  workspaceFiles: {
    read: (...args: unknown[]) => unknown
    readBytes: (...args: unknown[]) => unknown
    stat: (...args: unknown[]) => unknown
    changes: (...args: unknown[]) => unknown
  }
  officeKit: { render: (...args: unknown[]) => unknown }
  desktopFiles: {
    canOpen: (...args: unknown[]) => unknown
    open: (...args: unknown[]) => unknown
    applications: (...args: unknown[]) => unknown
  }
}

function findPnpmRoot(): string {
  let dir = new URL('..', import.meta.url).pathname
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '.pnpm')
    if (existsSync(candidate)) return candidate
    dir = join(dir, '..')
  }
  throw new Error('找不到 node_modules/.pnpm')
}

/** 从 pnpm 虚拟仓载入上游真实 RemoteAccessService(access 包未直接依赖它)。 */
async function loadRemoteAccessService(): Promise<new (ctx: unknown) => RemoteAccessLike> {
  const pnpmRoot = findPnpmRoot()
  const entry = readdirSync(pnpmRoot).find(name => name.startsWith('@deepseek-ai+dsh-api-remote-access@'))
  if (entry === undefined) throw new Error('找不到 dsh-api-remote-access')
  const mod = await import(pathToFileURL(join(
    pnpmRoot, entry, 'node_modules', '@deepseek-ai', 'dsh-api-remote-access', 'lib', 'index.js',
  )).href) as { RemoteAccessService: new (ctx: unknown) => RemoteAccessLike }
  return mod.RemoteAccessService
}

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 15) })

describe('宿主读面守卫真实链路(mux → RemoteAccessService → Cordis 代理 → guard)', () => {
  let dir: string
  let tenantRoot: string
  let accessDir: string
  let aliceRoot: string
  let bobRoot: string
  let adminRoot: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let bobId: number
  let adminId: number
  let aliceCookie: string
  let adminCookie: string
  let audits: HostReadAuditEntry[]
  const rawCalls: string[] = []
  const resetCalls = (): void => { rawCalls.length = 0 }

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-guard-chain-'))
    tenantRoot = join(dir, 'tenants')
    accessDir = join(dir, 'access')
    aliceRoot = join(tenantRoot, 'alice')
    bobRoot = join(tenantRoot, 'bob')
    adminRoot = join(tenantRoot, 'root')
    for (const d of [aliceRoot, join(aliceRoot, 'sub'), bobRoot, adminRoot, accessDir, join(accessDir, '.secrets')]) {
      mkdirSync(d, { recursive: true })
    }
    writeFileSync(join(aliceRoot, 'doc.txt'), 'alice doc')
    writeFileSync(join(bobRoot, 'secret.txt'), 'bob secret')
    writeFileSync(join(adminRoot, 'admin.txt'), 'admin doc')
    writeFileSync(join(tenantRoot, 'secret.txt'), 'tenant root secret')
    writeFileSync(join(accessDir, 'users.db'), 'sqlite')
    writeFileSync(join(accessDir, 'secret.key'), 'key')
    writeFileSync(join(accessDir, '.secrets', 'token'), 'token')
    symlinkSync(join(aliceRoot, 'doc.txt'), join(adminRoot, 'to-alice.txt'))
    symlinkSync(bobRoot, join(aliceRoot, 'link'))
    symlinkSync(join(dir, 'outside.txt'), join(aliceRoot, 'escape.txt'))
    writeFileSync(join(dir, 'outside.txt'), 'outside')
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('guard-chain-secret-0000000000000'))
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    adminId = store.createUserWithSuffix({ account: 'root', password: 'password8' }).user.id
    store.setUserRole(adminId, 'admin')
    store.recordSession('s-alice', aliceId, null)
    store.recordSession('s-bob', bobId, null)
    store.recordSession('s-admin', adminId, null)
    aliceCookie = cookieOf(aliceId)
    adminCookie = cookieOf(adminId)
    audits = []
    resetCalls()
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeConnection() {
    const original = vi.fn((_request: unknown) => ({ peer: 'owner-peer' }))
    const connection = {
      original,
      admit: original as (request: unknown) => unknown,
      createPeer: vi.fn((options: { principal: unknown }) => ({
        id: `peer-${JSON.stringify(options.principal)}`, principal: options.principal, dispose: vi.fn(),
      })),
    }
    return connection
  }

  /** 经 mux admit 取某路径下真实被签发的 Peer principal。 */
  function principalViaMux(
    connection: ReturnType<typeof fakeConnection>,
    path: string,
    cookie: string,
  ): Principal {
    const admitted = (connection.admit as unknown as (req: unknown) => { peer?: { principal?: Principal }; rejection?: number })(
      { url: `http://app.local${path}`, headers: { cookie } },
    )
    expect(admitted.rejection, `mux admit ${path}`).toBeUndefined()
    expect(admitted.peer?.principal, `mux peer ${path}`).toBeDefined()
    return admitted.peer!.principal!
  }

  async function buildChain() {
    const { Context } = await import('@deepseek-ai/cordis')
    const RemoteAccessService = await loadRemoteAccessService()
    const ctx = new Context() as unknown as CordisContextLike
    const remoteAccess = new RemoteAccessService(ctx)
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session, tenantRoot }, connection, remoteAccess as never)
    expect(isolation).toBeDefined()
    expect(isolation?.muxActive).toBe(true)
    // 断言 mux 注册的策略 = bindingsFor(账本) 同源
    const probe = remoteAccess.decide({
      principal: { kind: 'eterna-user', userId: adminId },
      action: 'officeKit/render',
      resources: [{ kind: 'session', id: 's-admin' }],
    })
    expect(probe.kind).toBe('allow')
    // keep bindingsFor referenced:策略与 mux 注册同一函数
    expect(bindingsFor({ store, session }, adminId).some(b => b.resource.kind === 'session')).toBe(true)

    const mkRaw = (key: HostGuardServiceKey, methods: Record<string, (...args: unknown[]) => unknown>) => {
      const raw: Record<string, unknown> = {}
      for (const [name, fn] of Object.entries(methods)) {
        raw[name] = (...args: unknown[]) => {
          rawCalls.push(`${key}.${name}`)
          return fn(...args)
        }
      }
      Object.defineProperty(raw, Symbol.for('cordis.tracker'), {
        value: { associate: key, property: 'ctx' },
        enumerable: false,
      })
      raw.ctx = ctx
      return raw
    }
    const rawWorkspaceFiles = mkRaw('workspaceFiles', {
      read: () => ({ ok: true }),
      readBytes: () => ({ ok: true }),
      stat: () => ({ ok: true }),
      changes: () => ({ ok: true }),
    })
    const rawOfficeKit = mkRaw('officeKit', { render: () => ({ pdf: true }) })
    const rawDesktopFiles = mkRaw('desktopFiles', {
      canOpen: () => true,
      open: () => ({ opened: true }),
      applications: () => [],
    })
    const raws: Record<HostGuardServiceKey, unknown> = {
      workspaceFiles: rawWorkspaceFiles,
      officeKit: rawOfficeKit,
      desktopFiles: rawDesktopFiles,
    }
    for (const key of HOST_GUARD_SERVICE_KEYS) ctx.provide(key, raws[key])
    await tick()
    const disposers: Array<() => void> = []
    const registry = createHostReadGuardRegistry({
      deps: {
        store,
        tenantRoot,
        audit: (entry) => { audits.push(entry) },
        logger: { warn: vi.fn() },
      },
      disposers,
    })
    for (const key of HOST_GUARD_SERVICE_KEYS) {
      const proxy = ctx.reflect.get(key, false)
      expect(registry.installOn(key, proxy), `install ${key}`).toBeDefined()
    }
    const callAs = <K extends HostGuardServiceKey>(principal: Principal | undefined, key: K): GuardServiceMap[K] => {
      const scoped = principal === undefined
        ? ctx
        : ctx.extend({ invocation: { peer: { principal } } })
      return scoped.get(key) as GuardServiceMap[K]
    }
    return { ctx, remoteAccess, connection, isolation, registry, callAs, disposers }
  }

  const expectChainDenied = (fn: () => unknown, reason?: string): Error => {
    try {
      fn()
      throw new Error('expected denied')
    } catch (error) {
      const err = error as Error & { code?: string; details?: Record<string, unknown>; isDSHRemoteError?: boolean }
      expect(err.message).toBe(HOST_READ_DENY_REASON)
      expect(err.code).toBe('tenant/denied')
      expect(err.isDSHRemoteError).toBe(true)
      if (reason !== undefined) expect(err.details?.reason).toBe(reason)
      return err
    }
  }

  it('B-2/M-3:产品用户经 mux 取得 eterna-user Peer(非 owner);真实 decide 按会话/角色裁决', async () => {
    const { remoteAccess, connection, callAs } = await buildChain()
    const adminPeer = principalViaMux(connection, '/api/officeKit/render', adminCookie)
    expect(adminPeer).toEqual({ kind: 'eterna-user', userId: adminId })
    const adminWfPeer = principalViaMux(connection, '/api/workspaceFiles/read', adminCookie)
    expect(adminWfPeer).toEqual({ kind: 'eterna-user', userId: adminId })
    expect(principalViaMux(connection, '/api/desktopFiles/open', adminCookie))
      .toEqual({ kind: 'eterna-user', userId: adminId })

    // M-3:非 admin 的 officeKit 也拿到 per-user Peer(按账号根钳制);desktopFiles 仍 403
    const aliceDeniedDesktop = (connection.admit as unknown as (req: unknown) => { rejection?: number })({
      url: 'http://app.local/api/desktopFiles/open', headers: { cookie: aliceCookie },
    })
    expect(aliceDeniedDesktop.rejection).toBe(403)
    const alicePeer = principalViaMux(connection, '/api/officeKit/render', aliceCookie)
    expect(alicePeer).toEqual({ kind: 'eterna-user', userId: aliceId })
    expect(principalViaMux(connection, '/api/workspaceFiles/read', aliceCookie))
      .toEqual({ kind: 'eterna-user', userId: aliceId })

    // 真实 RemoteAccessService.decide
    expect(remoteAccess.decide({
      principal: adminPeer, action: 'officeKit/render', resources: [{ kind: 'session', id: 's-admin' }],
    }).kind).toBe('allow')
    expect(remoteAccess.decide({
      principal: adminPeer, action: 'officeKit/render', resources: [{ kind: 'session', id: 's-alice' }],
    }).kind).toBe('deny')
    expect(remoteAccess.decide({
      principal: alicePeer, action: 'officeKit/render', resources: [{ kind: 'session', id: 's-alice' }],
    }).kind).toBe('allow')
    expect(remoteAccess.decide({
      principal: alicePeer, action: 'officeKit/render', resources: [{ kind: 'session', id: 's-bob' }],
    }).kind).toBe('deny')
    expect(remoteAccess.decide({
      principal: alicePeer, action: 'officeKit/generation', resources: [{ kind: 'global' }],
    }).kind).toBe('allow')
    expect(remoteAccess.decide({
      principal: adminPeer, action: 'desktopFiles/open', resources: [{ kind: 'global' }],
    }).kind).toBe('allow')
    expect(remoteAccess.decide({
      principal: alicePeer, action: 'desktopFiles/open', resources: [{ kind: 'global' }],
    }).kind).toBe('deny')
    expect(remoteAccess.decide({
      principal: adminPeer, action: 'workspaceFiles/changes', resources: [{ kind: 'session', id: 's-admin' }],
    }).kind).toBe('allow')
    expect(remoteAccess.decide({
      principal: adminPeer, action: 'workspaceFiles/changes', resources: [{ kind: 'session', id: 's-bob' }],
    }).kind).toBe('deny')

    // 已装配 guard 对经 mux 取得的真实 principal 生效
    const adminOffice = callAs(adminPeer, 'officeKit')
    expect(adminOffice.render({ sessionId: 's-admin', workspaceRoot: adminRoot }, 'admin.txt', 'normal'))
      .toEqual({ pdf: true })
    expect(audits.at(-1)).toMatchObject({ ok: true, decision: 'allow', admin: true, tool: 'officeKit.render' })
    // 非 admin 本人会话同样可渲染本人根内文件
    const aliceOffice = callAs(alicePeer, 'officeKit')
    expect(aliceOffice.render({ sessionId: 's-alice', workspaceRoot: aliceRoot }, 'doc.txt', 'normal'))
      .toEqual({ pdf: true })
    expect(audits.at(-1)).toMatchObject({ account: 'alice', ok: true, decision: 'allow', admin: false, tool: 'officeKit.render' })
  })

  it('B-2:admin 经真实链路访问越界/保护路径/`~`/symlink/他人会话均 tenant/denied 并审计', async () => {
    const { connection, callAs } = await buildChain()
    const adminPeer = principalViaMux(connection, '/api/officeKit/render', adminCookie)
    const adminOffice = callAs(adminPeer, 'officeKit')
    const adminDesktop = callAs(adminPeer, 'desktopFiles')
    const adminWf = callAs(adminPeer, 'workspaceFiles')
    const scope = { sessionId: 's-admin', workspaceRoot: adminRoot }

    // 跨租户/绝对路径/保护路径/`~`/越界 symlink/他人 sessionId
    const cases: Array<[string, () => unknown, string]> = [
      ['office /etc/passwd', () => adminOffice.render(scope, '/etc/passwd', 'normal'), 'outside-tenant'],
      ['office alice file', () => adminOffice.render(scope, join(aliceRoot, 'doc.txt'), 'normal'), 'outside-tenant'],
      ['office protected key', () => adminOffice.render(scope, join(accessDir, 'secret.key'), 'normal'), 'protected-path'],
      ['office ~/.bashrc', () => adminOffice.render(scope, '~/.bashrc', 'normal'), 'home-prefix'],
      ['office escape symlink', () => adminOffice.render(scope, 'to-alice.txt', 'normal'), 'outside-tenant'],
      ['office 他人会话', () => adminOffice.render({ sessionId: 's-alice', workspaceRoot: adminRoot }, 'admin.txt', 'normal'), 'session-owner-mismatch'],
      ['desktop /etc/passwd', () => adminDesktop.open({ path: '/etc/passwd' }), 'outside-tenant'],
      ['desktop alice file', () => adminDesktop.open({ path: join(aliceRoot, 'doc.txt') }), 'outside-tenant'],
      ['desktop protected users.db', () => adminDesktop.open({ path: join(accessDir, 'users.db') }), 'protected-path'],
      ['desktop ~/.ssh/id_rsa', () => adminDesktop.applications('~/.ssh/id_rsa'), 'home-prefix'],
      ['desktop escape symlink', () => adminDesktop.open(join(adminRoot, 'to-alice.txt')), 'outside-tenant'],
      ['wf /etc/passwd', () => adminWf.read(scope, '/etc/passwd', {}), 'outside-tenant'],
      ['wf bob secret', () => adminWf.stat(scope, join(bobRoot, 'secret.txt')), 'outside-tenant'],
      ['wf protected users.db', () => adminWf.readBytes(scope, join(accessDir, 'users.db'), {}), 'protected-path'],
      ['wf 他人会话', () => adminWf.read({ sessionId: 's-alice', workspaceRoot: adminRoot }, 'admin.txt', {}), 'session-owner-mismatch'],
    ]
    for (const [label, fn, reason] of cases) {
      const before = audits.length
      expectChainDenied(fn, reason)
      expect(audits.length, label).toBe(before + 1)
      const last = audits.at(-1)
      expect(last, label).toMatchObject({ ok: false, decision: 'deny', account: 'root', reason })
      expect(typeof last?.tool, label).toBe('string')
    }
    // 以上拒绝均未触达上游实现
    expect(rawCalls).toEqual([])
  })

  it('M-1/M-2/M-3:非 admin 经真实链路:officeKit 按账号根放行/越界拒绝;desktopFiles 仍 admin-only;changes 根外被拒', async () => {
    const { connection, callAs } = await buildChain()
    const alicePeer = principalViaMux(connection, '/api/officeKit/render', aliceCookie)
    const aliceWf = callAs(alicePeer, 'workspaceFiles')
    const aliceOffice = callAs(alicePeer, 'officeKit')
    const aliceDesktop = callAs(alicePeer, 'desktopFiles')
    const scope = { sessionId: 's-alice', workspaceRoot: aliceRoot }

    // M-2:changes 本人根内放行、他人/根外/受保护拒绝
    expect(aliceWf.changes(scope, 'doc.txt', new AbortController().signal)).toEqual({ ok: true })
    expect(rawCalls).toEqual(['workspaceFiles.changes'])
    for (const [path, reason] of [
      [join(accessDir, 'users.db'), 'protected-path'],
      [join(bobRoot, 'secret.txt'), 'outside-tenant'],
      [join(tenantRoot, 'secret.txt'), 'outside-tenant'],
      ['~/.ssh/id_rsa', 'home-prefix'],
      ['link/secret.txt', 'outside-tenant'],
    ] as Array<[string, string]>) {
      expectChainDenied(() => aliceWf.changes(scope, path, new AbortController().signal), reason)
      expect(audits.at(-1)).toMatchObject({ ok: false, decision: 'deny', account: 'alice', tool: 'workspaceFiles.changes', reason })
    }
    expectChainDenied(
      () => aliceWf.changes({ sessionId: 's-bob', workspaceRoot: aliceRoot }, 'doc.txt', new AbortController().signal),
      'session-owner-mismatch',
    )

    // M-3:非 admin officeKit.render 本人根内放行并审计(默认 Office 预览可用)
    expect(aliceOffice.render(scope, 'doc.txt', 'normal')).toEqual({ pdf: true })
    expect(audits.at(-1)).toMatchObject({
      ok: true, decision: 'allow', account: 'alice', admin: false, tool: 'officeKit.render', path: 'doc.txt',
    })
    expect(rawCalls).toEqual(['workspaceFiles.changes', 'officeKit.render'])
    // 非 admin officeKit 越界/绝对路径/他人文件/保护路径/`~`/越界 symlink/他人会话全拒并审计
    for (const [label, fn, reason] of [
      ['office /etc/passwd', () => aliceOffice.render(scope, '/etc/passwd', 'normal'), 'outside-tenant'],
      ['office bob file', () => aliceOffice.render(scope, join(bobRoot, 'secret.txt'), 'normal'), 'outside-tenant'],
      ['office protected users.db', () => aliceOffice.render(scope, join(accessDir, 'users.db'), 'normal'), 'protected-path'],
      ['office ~/.bashrc', () => aliceOffice.render(scope, '~/.bashrc', 'normal'), 'home-prefix'],
      ['office escape symlink', () => aliceOffice.render(scope, 'escape.txt', 'normal'), 'outside-tenant'],
      ['office link escape', () => aliceOffice.render(scope, 'link/secret.txt', 'normal'), 'outside-tenant'],
      ['office 他人会话', () => aliceOffice.render({ sessionId: 's-bob', workspaceRoot: aliceRoot }, 'doc.txt', 'normal'), 'session-owner-mismatch'],
    ] as Array<[string, () => unknown, string]>) {
      const before = audits.length
      expectChainDenied(fn, reason)
      expect(audits.length, label).toBe(before + 1)
      expect(audits.at(-1), label).toMatchObject({ ok: false, decision: 'deny', account: 'alice', tool: 'officeKit.render', reason })
    }
    expect(rawCalls).toEqual(['workspaceFiles.changes', 'officeKit.render'])

    // M-1:desktopFiles 仍 admin-only(即便非 admin 经任何途径触达 guard 仍拒绝并审计)
    expectChainDenied(() => aliceDesktop.open({ path: join(aliceRoot, 'doc.txt') }), 'admin-only')
    expectChainDenied(() => aliceDesktop.applications(join(aliceRoot, 'doc.txt')), 'admin-only')
    expect(rawCalls).toEqual(['workspaceFiles.changes', 'officeKit.render'])
    expect(audits.at(-1)).toMatchObject({ ok: false, decision: 'deny', tool: 'desktopFiles.applications', reason: 'admin-only' })
  })

  it('owner/system 非产品调用原样放行(Cordis 无 invocation)', async () => {
    const { callAs } = await buildChain()
    const wf = callAs(undefined, 'workspaceFiles')
    const office = callAs(undefined, 'officeKit')
    expect(wf.read({ workspaceRoot: aliceRoot }, '/etc/passwd', {})).toEqual({ ok: true })
    expect(office.render({}, '/etc/hostname', 'normal')).toEqual({ pdf: true })
    expect(rawCalls).toEqual(['workspaceFiles.read', 'officeKit.render'])
  })
})
