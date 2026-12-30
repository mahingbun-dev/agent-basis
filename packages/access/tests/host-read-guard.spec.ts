/**
 * PR #261 第二轮评审 B-3/B-4 回归:宿主读面守卫。
 * - workspaceFiles.read/readBytes/stat(含 options.baseFile)按调用者账号根物理 withinRoot 钳制;
 * - 绝对路径/`~`/symlink 越界/跨租户/受保护文件(users.db、secret.key、.secrets)全拒;
 * - officeKit.render 对全部产品用户按本人账号根钳制(非 admin 放行本人根内);
 *   desktopFiles.* 仅 admin,且路径同样钳在本人账号根;
 * - 拒绝给标准 RemoteError(tenant/denied)并审计;非产品 principal(owner/system)原样放行;
 * - 服务实例级幂等 + dispose 还原 + 新实例重装。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHostReadGuardRegistry,
  HOST_GUARD_SERVICE_KEYS,
  HOST_READ_DENY_REASON,
  installHostReadGuards,
  isProtectedHostPath,
  validatedHostAccountRoot,
  type HostReadAuditEntry,
  type HostReadGuardDeps,
} from '../src/host-read-guard.ts'

type AnyFn = (...args: unknown[]) => unknown

const invocation = (kind: string, userId?: number) => ({
  ctx: { invocation: { peer: { principal: { kind, ...(userId === undefined ? {} : { userId }) } } } },
})

describe('宿主读面守卫(B-3/B-4)', () => {
  let root: string
  let tenantRoot: string
  let accessDir: string
  let aliceRoot: string
  let bobRoot: string
  let adminRoot: string
  let audits: HostReadAuditEntry[]
  let deps: HostReadGuardDeps

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eterna-host-guard-'))
    tenantRoot = join(root, 'tenants')
    accessDir = join(root, 'access')
    aliceRoot = join(tenantRoot, 'alice')
    bobRoot = join(tenantRoot, 'bob')
    adminRoot = join(tenantRoot, 'root')
    for (const dir of [aliceRoot, join(aliceRoot, 'sub'), bobRoot, adminRoot, accessDir, join(accessDir, '.secrets')]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(aliceRoot, 'doc.txt'), 'alice doc')
    writeFileSync(join(aliceRoot, 'sub', 'child.txt'), 'alice child')
    writeFileSync(join(bobRoot, 'secret.txt'), 'bob secret')
    writeFileSync(join(adminRoot, 'admin.txt'), 'admin doc')
    writeFileSync(join(tenantRoot, 'secret.txt'), 'tenant root secret')
    writeFileSync(join(accessDir, 'users.db'), 'sqlite')
    writeFileSync(join(accessDir, 'secret.key'), 'key')
    writeFileSync(join(accessDir, '.secrets', 'token'), 'token')
    writeFileSync(join(aliceRoot, 'users.db'), 'nested users.db')
    writeFileSync(join(aliceRoot, 'secret.key'), 'nested secret.key')
    mkdirSync(join(aliceRoot, '.secrets'))
    writeFileSync(join(aliceRoot, '.secrets', 'nested'), 'nested')
    symlinkSync(bobRoot, join(aliceRoot, 'link'))
    symlinkSync(join(root, 'outside.txt'), join(aliceRoot, 'escape.txt'))
    writeFileSync(join(root, 'outside.txt'), 'outside')
    symlinkSync(join(aliceRoot, 'doc.txt'), join(aliceRoot, 'ok-link.txt'))

    audits = []
    const users = new Map<number, { account: string; role: string }>([
      [1, { account: 'alice', role: 'user' }],
      [2, { account: 'bob', role: 'user' }],
      [3, { account: 'root', role: 'admin' }],
    ])
    const sessions = new Map<string, number>([['s1', 1], ['s2', 2], ['s3', 3]])
    deps = {
      store: {
        getUserById: (id: number) => users.get(id),
        sessionOwner: (id: string) => sessions.get(id),
      },
      tenantRoot,
      audit: (entry: HostReadAuditEntry) => { audits.push(entry) },
      logger: { warn: vi.fn() },
    }
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const expectDenied = (fn: () => unknown, reason?: string): void => {
    try {
      fn()
      throw new Error('expected denied')
    } catch (error) {
      const err = error as Error & { code?: string; details?: Record<string, unknown>; name?: string; isDSHRemoteError?: boolean }
      expect(err.message).toBe(HOST_READ_DENY_REASON)
      expect(err.name).toBe('RemoteError')
      expect(err.isDSHRemoteError).toBe(true)
      expect(err.code).toBe('tenant/denied')
      if (reason !== undefined) expect(err.details?.reason).toBe(reason)
    }
  }

  const makeWorkspaceFiles = () => {
    const original = vi.fn(function (this: unknown, ..._args: unknown[]) {
      return { ok: true }
    })
    return {
      original,
      service: { read: original, readBytes: original, stat: original, changes: original },
    }
  }

  it('workspaceFiles.read/stat:账号根内正常文件放行,根外/受保护/绝对/~ /symlink 全拒', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const read = wf.service.read as AnyFn
    const stat = wf.service.stat as AnyFn
    const alice = invocation('eterna-user', 1)
    const scope = { sessionId: 's1', workspaceRoot: aliceRoot }

    // 放行:相对/绝对/根内符号链接目标均在账号根内
    for (const p of ['doc.txt', join(aliceRoot, 'doc.txt'), 'ok-link.txt']) {
      expect(read.call(alice, scope, p, {}, new AbortController().signal)).toEqual({ ok: true })
      expect(stat.call(alice, scope, p, new AbortController().signal)).toEqual({ ok: true })
    }
    const allowedCalls = wf.original.mock.calls.length
    expect(allowedCalls).toBe(6)

    const deniedPaths: Array<[string, string, string?]> = [
      ['/etc/passwd', 'outside-tenant'],
      [join(bobRoot, 'secret.txt'), 'outside-tenant'],
      [join(tenantRoot, 'secret.txt'), 'outside-tenant'],
      ['../bob/secret.txt', 'outside-tenant'],
      [join(accessDir, 'users.db'), 'protected-path'],
      [join(accessDir, 'secret.key'), 'protected-path'],
      [join(accessDir, '.secrets', 'token'), 'protected-path'],
      ['users.db', 'protected-path'],
      ['secret.key', 'protected-path'],
      ['.secrets/nested', 'protected-path'],
      ['~/.ssh/id_rsa', 'home-prefix'],
      ['~alice/doc.txt', 'home-prefix'],
      ['escape.txt', 'outside-tenant'],
      ['link/secret.txt', 'outside-tenant'],
      ['link/../secret.txt', 'outside-tenant'],
    ]
    for (const [p, reason] of deniedPaths) {
      expectDenied(() => read.call(alice, scope, p, {}, new AbortController().signal), reason)
      expectDenied(() => stat.call(alice, scope, p, new AbortController().signal), reason)
    }
    expect(wf.original).toHaveBeenCalledTimes(allowedCalls)
    expect(audits.length).toBe(deniedPaths.length * 2)
    expect(audits[0]).toMatchObject({
      account: 'alice',
      ok: false,
      decision: 'deny',
      surface: 'host',
      tool: 'workspaceFiles.read',
      reason: 'outside-tenant',
    })
  })

  it('workspaceFiles 跨租户会话:scope.sessionId 归属他人 → 拒绝', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const alice = invocation('eterna-user', 1)
    const read = wf.service.read as AnyFn
    expectDenied(
      () => read.call(alice, { sessionId: 's2', workspaceRoot: aliceRoot }, 'doc.txt', {}, new AbortController().signal),
      'session-owner-mismatch',
    )
    expect(wf.original).not.toHaveBeenCalled()
    // 无 sessionId(内部调用形态)不做会话归属判定,仍受账号根约束
    expect(read.call(alice, { workspaceRoot: aliceRoot }, 'doc.txt', {}, new AbortController().signal)).toEqual({ ok: true })
  })

  it('workspaceFiles.readBytes:无 baseFile 正常钳制;baseFile 派生路径/绝对/越界/受保护均拒', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const readBytes = wf.service.readBytes as AnyFn
    const alice = invocation('eterna-user', 1)
    const scope = { sessionId: 's1', workspaceRoot: aliceRoot }
    const signal = new AbortController().signal

    expect(readBytes.call(alice, scope, 'doc.txt', {}, signal)).toEqual({ ok: true })
    expect(readBytes.call(alice, scope, join(aliceRoot, 'sub', 'child.txt'), {}, signal)).toEqual({ ok: true })
    expectDenied(() => readBytes.call(alice, scope, '/etc/passwd', {}, signal), 'outside-tenant')
    expectDenied(() => readBytes.call(alice, scope, 'escape.txt', {}, signal), 'outside-tenant')

    // baseFile 为账号根内正常文件:相对 path 允许
    expect(readBytes.call(alice, scope, 'sub/child.txt', { baseFile: 'doc.txt' }, signal)).toEqual({ ok: true })
    expect(readBytes.call(alice, scope, 'sub/child.txt', { baseFile: join(aliceRoot, 'doc.txt') }, signal))
      .toEqual({ ok: true })
    // baseFile 越界/受保护/~ 拒绝(即使相对 path 正常)
    expectDenied(
      () => readBytes.call(alice, scope, 'child.txt', { baseFile: join(bobRoot, 'secret.txt') }, signal),
      'outside-tenant',
    )
    expectDenied(
      () => readBytes.call(alice, scope, 'x.txt', { baseFile: join(accessDir, 'users.db') }, signal),
      'protected-path',
    )
    expectDenied(
      () => readBytes.call(alice, scope, 'x.txt', { baseFile: 'users.db' }, signal),
      'protected-path',
    )
    expectDenied(
      () => readBytes.call(alice, scope, 'x.txt', { baseFile: '~/.bashrc' }, signal),
      'home-prefix',
    )
    // 派生路径越界:.. 逃出账号根 → outside-tenant
    expectDenied(
      () => readBytes.call(alice, scope, '../../bob/secret.txt', { baseFile: 'doc.txt' }, signal),
      'outside-tenant',
    )
    // 派生路径越界且目标存在 → outside-tenant
    expectDenied(
      () => readBytes.call(alice, scope, '../bob/secret.txt', { baseFile: 'doc.txt' }, signal),
      'outside-tenant',
    )
    // baseFile 提供时 path 必须相对(绝对路径即便指向账号根内也由上游拒绝,这里 fail-closed)
    expectDenied(
      () => readBytes.call(alice, scope, join(aliceRoot, 'doc.txt'), { baseFile: 'doc.txt' }, signal),
      'basefile-path-not-relative',
    )
    // 正常:baseFile 为账号根内符号链接,派生仍在本根内(ok-link.txt → doc.txt,同级 sub/child)
    expect(readBytes.call(alice, scope, 'sub/child.txt', { baseFile: 'ok-link.txt' }, signal)).toEqual({ ok: true })
    // 非字符串参数 fail-closed
    expectDenied(() => readBytes.call(alice, scope, 123, {}, signal), 'invalid-path')
    expectDenied(() => readBytes.call(alice, scope, 'doc.txt', { baseFile: 123 }, signal), 'invalid-path')
  })

  it('M-2 workspaceFiles.changes:账号根内放行;根外/受保护/绝对/~ /symlink/跨租户会话全拒', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const changes = wf.service.changes as AnyFn
    const alice = invocation('eterna-user', 1)
    const scope = { sessionId: 's1', workspaceRoot: aliceRoot }
    const signal = new AbortController().signal

    for (const p of ['doc.txt', join(aliceRoot, 'doc.txt'), 'ok-link.txt']) {
      expect(changes.call(alice, scope, p, signal)).toEqual({ ok: true })
    }
    const allowedCalls = wf.original.mock.calls.length
    expect(allowedCalls).toBe(3)

    for (const [p, reason] of [
      ['/etc/passwd', 'outside-tenant'],
      [join(bobRoot, 'secret.txt'), 'outside-tenant'],
      [join(tenantRoot, 'secret.txt'), 'outside-tenant'],
      ['../bob/secret.txt', 'outside-tenant'],
      [join(accessDir, 'users.db'), 'protected-path'],
      [join(accessDir, 'secret.key'), 'protected-path'],
      [join(accessDir, '.secrets', 'token'), 'protected-path'],
      ['users.db', 'protected-path'],
      ['.secrets/nested', 'protected-path'],
      ['~/.ssh/id_rsa', 'home-prefix'],
      ['escape.txt', 'outside-tenant'],
      ['link/secret.txt', 'outside-tenant'],
      ['link/../secret.txt', 'outside-tenant'],
    ] as Array<[string, string]>) {
      expectDenied(() => changes.call(alice, scope, p, signal), reason)
    }
    expectDenied(
      () => changes.call(alice, { sessionId: 's2', workspaceRoot: aliceRoot }, 'doc.txt', signal),
      'session-owner-mismatch',
    )
    expect(wf.original).toHaveBeenCalledTimes(allowedCalls)
    expect(audits.at(-1)).toMatchObject({ account: 'alice', ok: false, decision: 'deny', tool: 'workspaceFiles.changes' })
    // 缺 sessionId 的内部形态仍须受账号根钳制
    expect(changes.call(alice, { workspaceRoot: aliceRoot }, 'doc.txt', signal)).toEqual({ ok: true })
    expectDenied(() => changes.call(alice, { workspaceRoot: aliceRoot }, join(accessDir, 'users.db'), signal), 'protected-path')
  })

  it('非产品调用(owner/system)原样放行;受限账号/管理员同样受账号根限制', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const read = wf.service.read as AnyFn
    const owner = { ctx: { invocation: { principal: { kind: 'owner' } } } }
    expect(read.call(owner, { workspaceRoot: aliceRoot }, '/etc/passwd', {}, new AbortController().signal))
      .toEqual({ ok: true })
    // 管理员在 workspaceFiles 读面同样只允许本人账号根(与 desktopFiles 仅 admin 不同)
    const admin = invocation('eterna-user', 3)
    expectDenied(
      () => read.call(admin, { workspaceRoot: adminRoot }, join(aliceRoot, 'doc.txt'), {}, new AbortController().signal),
      'outside-tenant',
    )
    expect(read.call(admin, { workspaceRoot: adminRoot }, join(adminRoot, 'admin.txt'), {}, new AbortController().signal))
      .toEqual({ ok: true })
  })

  it('身份不完整(eterna-user 缺 userId/账号)fail-closed 拒绝并审计', () => {
    const wf = makeWorkspaceFiles()
    installHostReadGuards(deps, { workspaceFiles: wf.service })
    const read = wf.service.read as AnyFn
    expectDenied(
      () => read.call(invocation('eterna-user'), { workspaceRoot: aliceRoot }, 'doc.txt', {}, new AbortController().signal),
      'unresolvable',
    )
    expectDenied(
      () => read.call(invocation('eterna-user', 99), { workspaceRoot: aliceRoot }, 'doc.txt', {}, new AbortController().signal),
      'unresolvable',
    )
    expect(wf.original).not.toHaveBeenCalled()
    expect(audits[0]).toMatchObject({ ok: false, decision: 'deny', reason: 'unresolvable', tool: 'workspaceFiles.read' })
  })

  it('officeKit.render:全部产品用户限本人账号根(非 admin 根内放行);跨租户/越界/symlink/他人会话拒绝', () => {
    const original = vi.fn(() => ({ pdf: true }))
    const service = { render: original }
    installHostReadGuards(deps, { officeKit: service })
    const render = service.render as AnyFn
    const signal = new AbortController().signal
    const alice = invocation('eterna-user', 1)
    const admin = invocation('eterna-user', 3)
    const owner = { ctx: { invocation: { principal: { kind: 'owner' } } } }

    // M-3:非 admin 本人根内放行并审计 allow(admin:false)
    expect(render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, 'doc.txt', 'normal', signal))
      .toEqual({ pdf: true })
    expect(original).toHaveBeenCalledTimes(1)
    expect(audits.at(-1)).toMatchObject({
      account: 'alice', ok: true, decision: 'allow', admin: false, tool: 'officeKit.render', path: 'doc.txt',
    })
    // 非 admin 绝对路径/跨租户/受保护/~ /越界 symlink/他人会话拒绝
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, '/etc/passwd', 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, join(bobRoot, 'secret.txt'), 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, join(accessDir, 'secret.key'), 'normal', signal), 'protected-path')
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, '~/.bashrc', 'normal', signal), 'home-prefix')
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, 'escape.txt', 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(alice, { sessionId: 's1', workspaceRoot: aliceRoot }, 'link/secret.txt', 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(alice, { sessionId: 's2', workspaceRoot: aliceRoot }, 'doc.txt', 'normal', signal), 'session-owner-mismatch')
    expect(original).toHaveBeenCalledTimes(1)

    // admin 正常文档放行并审计 allow(admin:true)
    expect(render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, 'admin.txt', 'normal', signal))
      .toEqual({ pdf: true })
    expect(audits.at(-1)).toMatchObject({
      account: 'root', ok: true, decision: 'allow', admin: true, tool: 'officeKit.render',
    })
    // admin 绝对路径/跨租户/受保护/~ 拒绝
    expectDenied(() => render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, '/etc/passwd', 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, join(aliceRoot, 'doc.txt'), 'normal', signal), 'outside-tenant')
    expectDenied(() => render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, join(accessDir, 'secret.key'), 'normal', signal), 'protected-path')
    expectDenied(() => render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, '~/.bashrc', 'normal', signal), 'home-prefix')
    // admin 用他人 sessionId 跨租户 → 拒绝;symlink 越界也拒绝(在 admin 根建 symlink)
    symlinkSync(join(aliceRoot, 'doc.txt'), join(adminRoot, 'to-alice.txt'))
    expectDenied(
      () => render.call(admin, { sessionId: 's3', workspaceRoot: adminRoot }, 'to-alice.txt', 'normal', signal),
      'outside-tenant',
    )
    expectDenied(
      () => render.call(admin, { sessionId: 's1', workspaceRoot: adminRoot }, 'admin.txt', 'normal', signal),
      'session-owner-mismatch',
    )
    // 非产品(owner)放行
    expect(render.call(owner, {}, '/etc/hostname', 'normal', signal)).toEqual({ pdf: true })
  })

  it('desktopFiles:非 admin 三个方法全拒;admin 仅限本人账号根;owner 放行', () => {
    const canOpen = vi.fn((_request?: unknown): boolean => true)
    const open = vi.fn((_request?: unknown, _signal?: unknown): { opened: boolean } => ({ opened: true }))
    const applications = vi.fn((_request?: unknown, _signal?: unknown): unknown[] => [])
    const service = { canOpen, open, applications }
    installHostReadGuards(deps, { desktopFiles: service })
    const alice = invocation('eterna-user', 1)
    const admin = invocation('eterna-user', 3)
    const owner = { ctx: { invocation: { principal: { kind: 'owner' } } } }
    const signal = new AbortController().signal

    expectDenied(() => service.canOpen.call(alice), 'admin-only')
    expectDenied(() => service.open.call(alice, { path: join(aliceRoot, 'doc.txt') }, signal), 'admin-only')
    expectDenied(() => service.applications.call(alice, { path: join(aliceRoot, 'doc.txt') }, signal), 'admin-only')
    expect(open).not.toHaveBeenCalled()
    expect(applications).not.toHaveBeenCalled()
    const auditBase = audits.length

    expect(service.canOpen.call(admin)).toBe(true)
    expect(service.open.call(admin, { path: join(adminRoot, 'admin.txt') }, signal)).toEqual({ opened: true })
    expect(service.applications.call(admin, { path: join(adminRoot, 'admin.txt') }, signal)).toEqual([])
    // admin 允许直通同样写 allow 审计(canOpen 无路径,open/applications 带 path)
    expect(audits.slice(auditBase)).toEqual([
      { account: 'root', ok: true, decision: 'allow', admin: true, surface: 'host', tool: 'desktopFiles.canOpen' },
      {
        account: 'root', ok: true, decision: 'allow', admin: true, surface: 'host',
        tool: 'desktopFiles.open', path: join(adminRoot, 'admin.txt'),
      },
      {
        account: 'root', ok: true, decision: 'allow', admin: true, surface: 'host',
        tool: 'desktopFiles.applications', path: join(adminRoot, 'admin.txt'),
      },
    ])
    expectDenied(() => service.open.call(admin, { path: '/etc/passwd' }, signal), 'outside-tenant')
    expectDenied(() => service.open.call(admin, { path: join(aliceRoot, 'doc.txt') }, signal), 'outside-tenant')
    expectDenied(() => service.applications.call(admin, { path: join(aliceRoot, 'doc.txt') }, signal), 'outside-tenant')
    expectDenied(() => service.open.call(admin, { path: join(accessDir, 'secret.key') }, signal), 'protected-path')
    expectDenied(() => service.open.call(admin, '~/.bashrc', signal), 'home-prefix')
    // 字符串首参形态也支持
    expect(service.open.call(admin, join(adminRoot, 'admin.txt'), signal)).toEqual({ opened: true })
    // owner 放行
    expect(service.open.call(owner, { path: '/etc/hostname' }, signal)).toEqual({ opened: true })
  })

  it('账号根校验等价 validatedUserRoot 且不创建目录', () => {
    const valid = validatedHostAccountRoot(tenantRoot, 'alice')
    expect(valid).toBe(aliceRoot)
    expect(validatedHostAccountRoot(tenantRoot, 'Mr.Ma')).toBe(join(tenantRoot, 'Mr.Ma'))
    expect(existsSync(join(tenantRoot, 'Mr.Ma'))).toBe(false)
    for (const bad of ['..', '.hidden', '-dash', '_under', 'a/b', 'a'.repeat(33), '']) {
      expect(validatedHostAccountRoot(tenantRoot, bad), bad).toBeUndefined()
    }
    expect(isProtectedHostPath(join(accessDir, 'users.db-wal'))).toBe(true)
    expect(isProtectedHostPath('/x/.SECRETS/token')).toBe(true)
    expect(isProtectedHostPath(join(aliceRoot, 'doc.txt'))).toBe(false)
  })

  it('注册表:同实例幂等、dispose 还原、新实例重新包装、缺失方法告警跳过', () => {
    const disposers: Array<() => void> = []
    const installed: Array<{ service: string; wrapped: readonly string[]; skipped: readonly string[] }> = []
    const registry = createHostReadGuardRegistry({
      deps,
      disposers,
      onInstall: (info) => { installed.push(info) },
    })
    const wf1 = { read: vi.fn(), readBytes: vi.fn(), stat: vi.fn(), changes: vi.fn() }
    const wf1Read = wf1.read
    const cleanup1 = registry.installOn('workspaceFiles', wf1)
    expect(cleanup1).toBeDefined()
    expect(registry.installOn('workspaceFiles', wf1)).toBe(cleanup1)
    expect(wf1.read).not.toBe(wf1Read)
    expect(disposers).toContain(cleanup1)
    expect(installed.at(-1)).toMatchObject({ service: 'workspaceFiles', wrapped: ['workspaceFiles.read', 'workspaceFiles.readBytes', 'workspaceFiles.stat', 'workspaceFiles.changes'] })

    // 缺失方法:跳过并记录
    const partial = { read: vi.fn() }
    const cleanupP = registry.installOn('workspaceFiles', partial)
    expect(cleanupP).toBeDefined()
    expect(installed.at(-1)).toMatchObject({ wrapped: ['workspaceFiles.read'] })
    expect(installed.at(-1)?.skipped).toEqual(['workspaceFiles.readBytes', 'workspaceFiles.stat', 'workspaceFiles.changes'])
    cleanupP?.()

    // dispose 还原原方法并移出 disposers
    cleanup1?.()
    expect(wf1.read).toBe(wf1Read)
    expect(disposers).not.toContain(cleanup1)
    // 新实例重新包装
    const wf2 = { read: vi.fn(), readBytes: vi.fn(), stat: vi.fn(), changes: vi.fn() }
    const original2 = wf2.read
    expect(registry.installOn('workspaceFiles', wf2)).toBeDefined()
    expect(wf2.read).not.toBe(original2)
    registry.dispose()
    expect(wf2.read).toBe(original2)
    expect(HOST_GUARD_SERVICE_KEYS).toEqual(['workspaceFiles', 'officeKit', 'desktopFiles'])
  })
})
