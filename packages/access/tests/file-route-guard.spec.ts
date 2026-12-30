import { hashPassword } from '../src/password.ts'
/**
 * WP3.3 `/api/file` 路径守卫回归。
 *
 * 背景(rc.2 media-references):上游 `/api/file?path=<绝对路径>` 对已认证连接直接用
 * `ctx.fs` 读宿主任意文件,不校验归属;WP3.1 实测双 cookie 产品账号可读 `/etc/hosts`
 * (302→200)。修复:在 admit/authorize 双入口按「本人租户根 `<tenantRoot>/<account>`
 * ∪ 本人已登记工作区根」收口(withinRoot 双侧 realpath,防 .. / symlink 逃逸),
 * 越界 403,缺/非法 path 400,无产品会话 401。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { FILE_ROUTE_PATH, fileRouteRejection, installMuxIsolation } from '../src/mux.ts'

type Admission = { peer?: unknown; rejection?: number }

describe('WP3.3 /api/file 路径归属守卫', () => {
  let dir: string
  let tenantRoot: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let bobId: number
  let adminId: number
  let aliceCookie: string
  let bobCookie: string
  let adminCookie: string
  let aliceRoot: string
  let bobRoot: string
  let legacyAliceWorkspace: string
  let legacyBobWorkspace: string
  let aliceFile: string
  let bobFile: string
  let legacyAliceFile: string
  let legacyBobFile: string
  let symlinkEscape: string
  let outsideFile: string

  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-file-guard-'))
    tenantRoot = join(dir, 'tenant-root')
    aliceRoot = join(tenantRoot, 'alice')
    bobRoot = join(tenantRoot, 'bob')
    legacyAliceWorkspace = join(dir, 'legacy', 'alice-project')
    legacyBobWorkspace = join(dir, 'legacy', 'bob-project')
    for (const target of [aliceRoot, bobRoot, legacyAliceWorkspace, legacyBobWorkspace, join(dir, 'outside')]) {
      mkdirSync(target, { recursive: true })
    }
    aliceFile = join(aliceRoot, 'notes.md')
    bobFile = join(bobRoot, 'secret.txt')
    legacyAliceFile = join(legacyAliceWorkspace, 'doc.md')
    legacyBobFile = join(legacyBobWorkspace, 'private.md')
    outsideFile = join(dir, 'outside', 'host-like.txt')
    writeFileSync(aliceFile, '# alice doc\n')
    writeFileSync(bobFile, 'bob secret\n')
    writeFileSync(legacyAliceFile, '# legacy alice\n')
    writeFileSync(legacyBobFile, '# legacy bob\n')
    writeFileSync(outsideFile, 'outside\n')
    symlinkEscape = join(aliceRoot, 'escape-link.txt')
    symlinkSync('/etc/hosts', symlinkEscape)

    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('file-guard-secret-file-guard-000'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    const root = store.createUserWithSuffix({ account: 'root', password: 'password8' })
    store.setUserRole(root.user.id, 'admin')
    aliceId = alice.user.id
    bobId = bob.user.id
    adminId = root.user.id
    aliceCookie = cookieOf(aliceId)
    bobCookie = cookieOf(bobId)
    adminCookie = cookieOf(adminId)
    store.recordWorkspace('w-alice-legacy', aliceId, legacyAliceWorkspace)
    store.recordWorkspace('w-bob-legacy', bobId, legacyBobWorkspace)
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeConnection() {
    const original = vi.fn((_request: unknown): Admission => ({ peer: 'owner-peer' }))
    const connection = {
      original,
      admit: original as (request: unknown) => unknown,
      createPeer: vi.fn((options: { principal: unknown }) => ({
        id: 'peer', principal: options.principal, dispose: vi.fn(),
      })),
    }
    return connection
  }

  const admitOf = (connection: ReturnType<typeof fakeConnection>) =>
    connection.admit as unknown as (request: unknown) => Admission

  const fileUrl = (target: string): string =>
    `http://app.local${FILE_ROUTE_PATH}?path=${encodeURIComponent(target)}`

  const fileReq = (url: string, cookie?: string) => ({
    url,
    headers: typeof cookie === 'string' ? { cookie } : {},
  })

  const authorizeReq = (url: string, cookie?: string) => ({
    headers: typeof cookie === 'string' ? { cookie } : {},
    method: 'GET',
    url: new URL(url),
    transport: 'http' as const,
  })

  function install() {
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session, tenantRoot }, connection, { registerPolicy: vi.fn() })
    expect(isolation).toBeDefined()
    return { connection, isolation }
  }

  it('无产品会话(含仅官方认证放行) → 401;admit 侧原 admit 不触达', () => {
    const { connection, isolation } = install()
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile))).rejection).toBe(401)
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), 'eterna_session=garbage')).rejection).toBe(401)
    expect(connection.original).not.toHaveBeenCalled()
    // authorize 先做官方凭据准入(原 admit),再按产品会话拒绝——最终仍 401
    expect(isolation?.authorize(authorizeReq(fileUrl(aliceFile)), 'required')).toEqual({ kind: 'deny', status: 401 })
    isolation?.dispose()
  })

  it('本人租户根文件:admit → 原 admit(owner Peer);authorize → allow(owner Peer)', () => {
    const { connection, isolation } = install()
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), aliceCookie)).peer).toBe('owner-peer')
    expect(isolation?.authorize(authorizeReq(fileUrl(aliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'allow', peer: 'owner-peer' })
    expect(connection.original).toHaveBeenCalledTimes(2)
    isolation?.dispose()
  })

  it('本人登记的工作区:租户根内的收窄工作区允许;租户根外遗留脏账本/他人工作区 403(m-9)', () => {
    const { connection, isolation } = install()
    const insideWorkspace = join(aliceRoot, 'project')
    mkdirSync(insideWorkspace, { recursive: true })
    writeFileSync(join(insideWorkspace, 'doc.md'), '# inside\n')
    store.recordWorkspace('w-alice-inside', aliceId, insideWorkspace)
    expect(admitOf(connection)(fileReq(fileUrl(join(insideWorkspace, 'doc.md')), aliceCookie)).peer).toBe('owner-peer')
    expect(isolation?.authorize(authorizeReq(fileUrl(join(insideWorkspace, 'doc.md')), aliceCookie), 'required'))
      .toEqual({ kind: 'allow', peer: 'owner-peer' })
    // 租户根外遗留工作区登记不再信任(拦截既有脏账本扩权)
    expect(admitOf(connection)(fileReq(fileUrl(legacyAliceFile), aliceCookie)).rejection).toBe(403)
    expect(isolation?.authorize(authorizeReq(fileUrl(legacyAliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 403 })
    // bob 读 alice 的租户根/旧工作区 → 403;alice 读 bob 的 → 403
    for (const [label, cookie, target] of [
      ['bob->aliceRoot', bobCookie, aliceFile], ['bob->aliceLegacy', bobCookie, legacyAliceFile],
      ['alice->bobRoot', aliceCookie, bobFile], ['alice->bobLegacy', aliceCookie, legacyBobFile],
    ] as const) {
      const before = connection.original.mock.calls.length
      expect(admitOf(connection)(fileReq(fileUrl(target), cookie)).rejection, label).toBe(403)
      expect(connection.original.mock.calls.length, label).toBe(before)
      expect(isolation?.authorize(authorizeReq(fileUrl(target), cookie), 'required'), label)
        .toEqual({ kind: 'deny', status: 403 })
    }
    isolation?.dispose()
  })

  it('宿主绝对路径(/etc/hosts)/无关目录/路径穿越/symlink 逃逸 → 403(admin 也不豁免)', () => {
    const { connection, isolation } = install()
    const traversal = `${aliceRoot}/../bob/secret.txt`
    const targets = ['/etc/hosts', outsideFile, traversal, symlinkEscape]
    for (const [label, cookie] of [['alice', aliceCookie], ['admin', adminCookie]] as const) {
      for (const target of targets) {
        const before = connection.original.mock.calls.length
        expect(admitOf(connection)(fileReq(fileUrl(target), cookie)).rejection, `${label}:${target}`).toBe(403)
        expect(connection.original.mock.calls.length, `${label}:${target}`).toBe(before)
        expect(isolation?.authorize(authorizeReq(fileUrl(target), cookie), 'required'), `${label}:${target}`)
          .toEqual({ kind: 'deny', status: 403 })
      }
    }
    // admin 读本人租户根仍放行(只按归属,不按角色豁免)
    expect(admitOf(connection)(fileReq(fileUrl(join(tenantRoot, 'root', 'x.md')), adminCookie)).peer).toBe('owner-peer')
    isolation?.dispose()
  })

  it('缺失/空/相对路径/NUL → 400;重复 path 取首值(与上游 URLSearchParams 同口径)', () => {
    const { connection, isolation } = install()
    for (const url of [
      `http://app.local${FILE_ROUTE_PATH}`,
      `http://app.local${FILE_ROUTE_PATH}?path=`,
      `http://app.local${FILE_ROUTE_PATH}?path=notes.md`,
      `http://app.local${FILE_ROUTE_PATH}?path=${encodeURIComponent(`${aliceRoot}/x\u0000y`)}`,
    ]) {
      expect(admitOf(connection)(fileReq(url, aliceCookie)).rejection, url).toBe(400)
      expect(isolation?.authorize(authorizeReq(url, aliceCookie), 'required'), url)
        .toEqual({ kind: 'deny', status: 400 })
    }
    // path=/etc/hosts&path=<alice>:上游 params.get 取首值 → 403
    const poisoned = `http://app.local${FILE_ROUTE_PATH}?path=${encodeURIComponent('/etc/hosts')}&path=${encodeURIComponent(aliceFile)}`
    expect(admitOf(connection)(fileReq(poisoned, aliceCookie)).rejection).toBe(403)
    const benign = `http://app.local${FILE_ROUTE_PATH}?path=${encodeURIComponent(aliceFile)}&path=${encodeURIComponent('/etc/hosts')}`
    expect(admitOf(connection)(fileReq(benign, aliceCookie)).peer).toBe('owner-peer')
    isolation?.dispose()
  })

  it('缺 tenantRoot 时 fail-closed:租户根与已登记遗留工作区均 403(m-9)', () => {
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(fileReq(fileUrl(legacyAliceFile), aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(fileReq(fileUrl(legacyBobFile), aliceCookie)).rejection).toBe(403)
    isolation?.dispose()
  })

  it('authorize 官方认证拒绝仍先映射(401/503),不因路径守卫改写成 403/400', () => {
    const { connection, isolation } = install()
    connection.original.mockReturnValueOnce({ rejection: 401 })
    expect(isolation?.authorize(authorizeReq(fileUrl(aliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 401 })
    connection.original.mockReturnValueOnce({ rejection: 503 })
    expect(isolation?.authorize(authorizeReq(fileUrl(aliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 503 })
    isolation?.dispose()
  })

  it('M-3 存量 `..` 账号:/api/file 不再裸 join tenantRoot(父目录越界 403),会话门也拒(401)', () => {
    const legacy = store.createUserWithSuffix({ account: 'legacy', password: 'password8' }).user
    const legacyCookie = cookieOf(legacy.id)
    const db = new DatabaseSync(join(dir, 'users.db'))
    try {
      db.prepare('UPDATE users SET account = ? WHERE id = ?').run('..', legacy.id)
    } finally {
      db.close()
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // tenantRoot/.. 即 dir;旧裸 join 会把 outsideFile 纳入“本人根”
      const deps = { store, session, tenantRoot }
      expect(fileRouteRejection(deps, legacy.id, fileUrl(outsideFile))).toBe(403)
      expect(fileRouteRejection(deps, legacy.id, fileUrl(outsideFile))).toBe(403)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('account=..'))
    } finally {
      errorSpy.mockRestore()
    }
    const audits: Array<Record<string, unknown>> = []
    const { connection, isolation } = (() => {
      const connection = fakeConnection()
      const isolation = installMuxIsolation({
        store, session, tenantRoot, audit: (event) => { audits.push(event as unknown as Record<string, unknown>) },
      }, connection, { registerPolicy: vi.fn() })
      expect(isolation).toBeDefined()
      return { connection, isolation }
    })()
    expect(admitOf(connection)(fileReq(fileUrl(outsideFile), legacyCookie)).rejection).toBe(401)
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), legacyCookie)).rejection).toBe(401)
    expect(connection.original).not.toHaveBeenCalled()
    expect(audits).toEqual([
      { kind: 'access.session.rejected', account: '..', detail: { reason: 'invalid-account-name' } },
      { kind: 'access.session.rejected', account: '..', detail: { reason: 'invalid-account-name' } },
    ])
    isolation?.dispose()
  })

  it('#262 隔离账号:eternaUserOf 拒绝既有 cookie(401 + 审计),不触达原 admit', () => {
    const connection = fakeConnection()
    const audits: Array<Record<string, unknown>> = []
    const isolation = installMuxIsolation({
      store, session, tenantRoot,
      isAccountQuarantined: account => account === 'alice',
      audit: (event) => { audits.push(event as unknown as Record<string, unknown>) },
      clearCookieHeader: () => session.clearCookieHeader(),
    }, connection, { registerPolicy: vi.fn() })
    const denied = admitOf(connection)(fileReq(fileUrl(aliceFile), aliceCookie))
    // rc.2 connection.admit 仅支持 { rejection: 401|403|503},无 Set-Cookie 通道
    expect(denied).toEqual({ rejection: 401 })
    expect(connection.original).not.toHaveBeenCalled()
    expect(audits).toEqual([
      { kind: 'access.session.rejected', account: 'alice', detail: { reason: 'quarantined' } },
    ])
    expect(admitOf(connection)(fileReq(fileUrl(bobFile), bobCookie)).peer).toBe('owner-peer')
    isolation?.dispose()
  })

  it('M-3 隔离账号:fileRouteRejection 显式 403 且 console.error 只记一次', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const deps = {
        store, session, tenantRoot,
        isAccountQuarantined: (account: string) => account === 'alice',
      }
      expect(fileRouteRejection(deps, aliceId, fileUrl(aliceFile))).toBe(403)
      expect(fileRouteRejection(deps, aliceId, fileUrl(aliceFile))).toBe(403)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('account=alice'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('reason=quarantined'))
    } finally {
      errorSpy.mockRestore()
    }
  })
  it('存量 .. 账号(fileRouteRejection):/data/access/users.db 与 /data/workspaces/other/x 均 403 且不读', () => {
    const dataRoot = join(dir, 'data')
    const dataTenantRoot = join(dataRoot, 'workspaces')
    mkdirSync(join(dataRoot, 'access'), { recursive: true })
    mkdirSync(join(dataRoot, 'workspaces', 'other'), { recursive: true })
    const usersDb = join(dataRoot, 'access', 'users.db')
    const otherFile = join(dataRoot, 'workspaces', 'other', 'x')
    writeFileSync(usersDb, 'db')
    writeFileSync(otherFile, 'secret')
    const raw = new DatabaseSync(join(dir, 'users.db'))
    let legacyId: number
    try {
      raw.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run('..', 'legacy', hashPassword('password8'), 'user')
      const row = raw.prepare("SELECT id FROM users WHERE account = '..'").get() as { id: number }
      legacyId = row.id
    } finally {
      raw.close()
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const deps = { store, session, tenantRoot: dataTenantRoot }
      expect(fileRouteRejection(deps, legacyId, fileUrl(usersDb))).toBe(403)
      expect(fileRouteRejection(deps, legacyId, fileUrl(otherFile))).toBe(403)
      // 合规账号仍可按本人租户根放行
      expect(fileRouteRejection({ store, session, tenantRoot: join(dir, 'tenant-root') }, aliceId, fileUrl(aliceFile))).toBeUndefined()
      // 同进程的 M-3 测试可能已消耗一次性日志
      for (const [message] of errorSpy.mock.calls) expect(message).toContain('account=..')
    } finally {
      errorSpy.mockRestore()
    }
  })
  it('B-1:/api/file 物理语义(link/../x、link/sub/../../x、s -> /etc/ssl)均 403', () => {
    const { connection, isolation } = install()
    const outsideTree = join(dir, 'outside-tree')
    mkdirSync(join(outsideTree, 'sub'), { recursive: true })
    writeFileSync(join(outsideTree, 'x'), 'outside-x\n')
    writeFileSync(join(outsideTree, 'sub', 'y'), 'outside-y\n')
    const linkDirEscape = join(aliceRoot, 'link')
    symlinkSync(join(outsideTree, 'sub'), linkDirEscape)
    const sslLink = join(aliceRoot, 's')
    symlinkSync('/etc/ssl', sslLink)
    // 原始字符串必须保留 `..`,不能先 join/resolve 词法折叠(折叠后会落回本人根假放行)。
    const targets = [
      ['link/../x', `${linkDirEscape}/../x`],
      ['link/sub/../../x', `${linkDirEscape}/sub/../../x`],
      ['s/../passwd', `${sslLink}/../passwd`],
      ['s/../hosts', `${sslLink}/../hosts`],
    ] as const
    for (const [label, target] of targets) {
      for (const cookie of [aliceCookie, adminCookie]) {
        const before = connection.original.mock.calls.length
        expect(admitOf(connection)(fileReq(fileUrl(target), cookie)).rejection, `${label}:${target}`).toBe(403)
        expect(connection.original.mock.calls.length, `${label}:${target}`).toBe(before)
        expect(isolation?.authorize(authorizeReq(fileUrl(target), cookie), 'required'), `${label}:${target}`)
          .toEqual({ kind: 'deny', status: 403 })
      }
    }
    // 链接目标存在但仍在本人根内时正常放行
    const insideTarget = join(aliceRoot, 'inside-target')
    mkdirSync(insideTarget)
    writeFileSync(join(insideTarget, 'ok.md'), 'ok')
    symlinkSync(insideTarget, join(aliceRoot, 'inside-link'))
    expect(admitOf(connection)(fileReq(fileUrl(join(aliceRoot, 'inside-link', 'ok.md')), aliceCookie)).peer).toBe('owner-peer')
    isolation?.dispose()
  })
  it('存量遗留非法账号（_ops/-svc/.bot/..）：/api/file 一律 403，不退化为裸 join/tenantRoot', () => {
    const legacyUsers = [
      { id: 91, account: '_ops' },
      { id: 92, account: '-svc' },
      { id: 93, account: '.bot' },
      { id: 94, account: '..' },
    ]
    const raw = new DatabaseSync(join(dir, 'users.db'))
    try {
      for (const user of legacyUsers) {
        raw.prepare('INSERT INTO users (id, account, nickname, password_hash, password_version, role) VALUES (?, ?, ?, ?, 1, ?)')
          .run(user.id, user.account, user.account, 'hash', 'user')
      }
    } finally {
      raw.close()
    }
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session, tenantRoot }, connection, { registerPolicy: vi.fn() })
    for (const user of legacyUsers) {
      expect(fileRouteRejection({ store, session, tenantRoot }, user.id, fileUrl(aliceFile))).toBe(403)
      const cookie = `eterna_session=${session.issue({ userId: user.id, passwordVersion: 1 })}`
      expect(admitOf(connection)(fileReq(fileUrl(aliceFile), cookie)).rejection, user.account).toBe(401)
      expect(admitOf(connection)(fileReq(fileUrl(join(tenantRoot, '..', 'etc', 'hosts')), cookie)).rejection, user.account).toBe(401)
    }
    isolation?.dispose()
  })
})
