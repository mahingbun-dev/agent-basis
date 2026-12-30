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
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { FILE_ROUTE_PATH, fileRouteRejection, installMuxIsolation } from '../src/mux.ts'
import { hashPassword } from '../src/password.ts'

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
  let linkDirEscape: string
  let sslLink: string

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
    // B-1:物理路径守卫必须按段解析 symlink 后再处理 `..`,不能先词法折叠。
    const outsideTree = join(dir, 'outside-tree')
    mkdirSync(join(outsideTree, 'sub'), { recursive: true })
    writeFileSync(join(outsideTree, 'x'), 'outside-x\n')
    writeFileSync(join(outsideTree, 'sub', 'y'), 'outside-y\n')
    linkDirEscape = join(aliceRoot, 'link')
    symlinkSync(join(outsideTree, 'sub'), linkDirEscape)
    sslLink = join(aliceRoot, 's')
    symlinkSync('/etc/ssl', sslLink)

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

  it('登记的 workspacePath 仅限本人账号根内；租户根外/共享根条目一律 403，他人工作区 403', () => {
    const { connection, isolation } = install()
    // M-3/#260：租户根外的历史登记工作区不再放行（本人账号根 = <tenantRoot>/<account>）
    expect(admitOf(connection)(fileReq(fileUrl(legacyAliceFile), aliceCookie)).rejection).toBe(403)
    expect(isolation?.authorize(authorizeReq(fileUrl(legacyAliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 403 })
    // 租户根内但不在本人账号根内的登记工作区（共享根/他人根）同样拒绝
    const sharedRoot = join(tenantRoot, 'shared')
    mkdirSync(sharedRoot, { recursive: true })
    const sharedFile = join(sharedRoot, 'shared.md')
    writeFileSync(sharedFile, 'shared\n')
    store.recordWorkspace('w-shared', aliceId, sharedRoot)
    store.recordWorkspace('w-tenant-root', aliceId, tenantRoot)
    expect(admitOf(connection)(fileReq(fileUrl(sharedFile), aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(fileReq(fileUrl(bobFile), aliceCookie)).rejection).toBe(403)
    // 本人账号根内的路径正常放行
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), aliceCookie)).peer).toBe('owner-peer')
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
      const deps = { store, tenantRoot: dataTenantRoot }
      expect(fileRouteRejection(deps, legacyId, fileUrl(usersDb))).toBe(403)
      expect(fileRouteRejection(deps, legacyId, fileUrl(otherFile))).toBe(403)
      // 合规账号仍可按本人租户根放行
      expect(fileRouteRejection({ store, tenantRoot: join(dir, 'tenant-root') }, aliceId, fileUrl(aliceFile))).toBeUndefined()
      expect(errorSpy.mock.calls.some(args => String(args[0]).includes('拒绝非法账号工作区根') && String(args[0]).includes('".."'))).toBe(true)
    } finally {
      errorSpy.mockRestore()
    }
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

  it('缺 tenantRoot 时 fail-closed:租户根与登记工作区路径一律 403(m-9 必须归属本人账号根)', () => {
    const connection = fakeConnection()
    const isolation = installMuxIsolation({ store, session }, connection, { registerPolicy: vi.fn() })
    expect(admitOf(connection)(fileReq(fileUrl(aliceFile), aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(fileReq(fileUrl(legacyAliceFile), aliceCookie)).rejection).toBe(403)
    expect(admitOf(connection)(fileReq(fileUrl(legacyBobFile), aliceCookie)).rejection).toBe(403)
    expect(isolation?.authorize(authorizeReq(fileUrl(legacyAliceFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 403 })
    isolation?.dispose()
  })

  it('m-9:登记在他人账号根/租户其他位置的工作区路径不得放行(仅本人账号根内)', () => {
    const { connection, isolation } = install()
    // 即使被登记为 alice 的工作区,路径落在 bob 账号根内也必须 403
    store.recordWorkspace('w-alice-sibling', aliceId, bobRoot)
    store.recordWorkspace('w-alice-sibling-file', aliceId, join(bobRoot, 'secret.txt'))
    expect(admitOf(connection)(fileReq(fileUrl(bobFile), aliceCookie)).rejection).toBe(403)
    expect(isolation?.authorize(authorizeReq(fileUrl(bobFile), aliceCookie), 'required'))
      .toEqual({ kind: 'deny', status: 403 })
    isolation?.dispose()
  })

  it('B-1:/api/file 物理语义(link/../x、link/sub/../../x、s -> /etc/ssl)均 403', () => {
    const { connection, isolation } = install()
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
})
