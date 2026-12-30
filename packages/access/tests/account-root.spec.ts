/**
 * 跨 PR M-4 / #260 B-3+m-10:账号工作区根契约(`@eterna/access/account-root`)。
 * 覆盖:subpath 导入、账号白名单、WorkspaceRootError 字段、根外/兄弟账号 symlink 拒绝、
 * ENOENT 放行、普通账号放行,以及宿主服务包装对非法账号 fail-closed(不再把 `..` 解析成 /data)。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceRootError, validatedUserRoot } from '@eterna/access/account-root'
import {
  DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
  installAttachmentServiceWraps,
  type AttachmentIsolationConfig,
  type AttachmentIsolationDeps,
  type OfficeKitFace,
  type WorkspaceFilesFace,
} from '../src/attachment-guard.ts'
import { UserStore } from '../src/store.ts'


interface Ctx {
  dir: string
  dshHome: string
  tenantRoot: string
  aliceRoot: string
  bobRoot: string
  adminRoot: string
  storeRoot: string
  cacheRoot: string
  dbPath: string
  store: UserStore
  aliceId: number
  bobId: number
  adminId: number
  legacyId: number
  legacyAdminId: number
}

function cfg(): AttachmentIsolationConfig {
  return { ...DEFAULT_ATTACHMENT_ISOLATION_CONFIG }
}

describe('@eterna/access/account-root 契约与 fail-closed', () => {
  let ctx: Ctx

  beforeEach(() => {
    // 以真实路径作基座,macOS /var -> /private/var 下也符合 realpath(root) 校验语义
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'eterna-account-root-'))
    const dshHome = join(dir, 'data')
    const tenantRoot = join(dir, 'workspaces')
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    const adminRoot = join(tenantRoot, 'admin')
    const storeRoot = join(dshHome, 'attachments', 'v1')
    const cacheRoot = join(dshHome, 'cache', 'attachments')
    for (const path of [aliceRoot, bobRoot, adminRoot, join(storeRoot, 'objects'), join(cacheRoot, 'request-images')]) {
      mkdirSync(path, { recursive: true })
    }
    const dbPath = join(dir, 'users.db')
    const store = new UserStore(dbPath)
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user
    const admin = store.createUserWithSuffix({ account: 'admin', password: 'password8', role: 'admin' }).user
    const legacy = store.createUserWithSuffix({ account: 'legacy', password: 'password8' }).user
    const legacyAdmin = store.createUserWithSuffix({ account: 'legacyadmin', password: 'password8', role: 'admin' }).user
    // 模拟旧正则时代入库的存量非法账号(绕过 Store 校验直接改库)
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE users SET account = ? WHERE id = ?').run('..', legacy.id)
      db.prepare('UPDATE users SET account = ? WHERE id = ?').run('_ops', legacyAdmin.id)
    } finally {
      db.close()
    }
    ctx = {
      dir, dshHome, tenantRoot, aliceRoot, bobRoot, adminRoot, storeRoot, cacheRoot, dbPath, store,
      aliceId: alice.id, bobId: bob.id, adminId: admin.id, legacyId: legacy.id, legacyAdminId: legacyAdmin.id,
    }
  })

  afterEach(() => {
    ctx.store.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('subpath 导出 validatedUserRoot/WorkspaceRootError,package.json exports 含 ./account-root', () => {
    expect(typeof validatedUserRoot).toBe('function')
    expect(new WorkspaceRootError('x', '理由')).toMatchObject({
      name: 'WorkspaceRootError', account: 'x', message: '账号工作区根不可用(理由)',
    })
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, string>
    }
    expect(pkg.exports['./account-root']).toBe('./src/account-root.ts')
  })

  it('账号白名单:2-32 位首字符字母数字,拒绝 .. / . / _ops / -bot / 中文 / 超长', () => {
    const bad = ['', 'a', '.', '..', '/', 'a/b', '../x', '_ops', '-bot', '.admin', '有中文', 'a'.repeat(33), 'a b']
    for (const account of bad) {
      expect(() => validatedUserRoot(ctx.tenantRoot, account), account).toThrow(WorkspaceRootError)
      try {
        validatedUserRoot(ctx.tenantRoot, account)
      } catch (error) {
        expect(error).toBeInstanceOf(WorkspaceRootError)
        expect((error as WorkspaceRootError).account).toBe(account)
      }
    }
    for (const account of ['ab', 'Mr.Ma', 'zhangsan01', 'a_b-c.d', 'a'.repeat(32)]) {
      expect(validatedUserRoot(ctx.tenantRoot, account)).toBe(join(ctx.tenantRoot, account))
    }
  })

  it('已存在账号根:真实目录放行;文件、根外 symlink、bob->alice 兄弟 symlink 与悬空 symlink 拒绝', () => {
    expect(validatedUserRoot(ctx.tenantRoot, 'alice')).toBe(ctx.aliceRoot)
    expect(validatedUserRoot(ctx.tenantRoot, 'admin')).toBe(ctx.adminRoot)
    // 不存在(ENOENT)放行待创建
    expect(validatedUserRoot(ctx.tenantRoot, 'newbie')).toBe(join(ctx.tenantRoot, 'newbie'))
    expect(existsSync(join(ctx.tenantRoot, 'newbie'))).toBe(false)

    // 真实目录位置上的普通文件 -> 拒绝
    writeFileSync(join(ctx.tenantRoot, 'fileacct'), 'x')
    expect(() => validatedUserRoot(ctx.tenantRoot, 'fileacct')).toThrow(/不是真实目录/)

    // 根外 symlink
    const outside = join(ctx.dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(ctx.tenantRoot, 'outlink'))
    expect(() => validatedUserRoot(ctx.tenantRoot, 'outlink')).toThrow(WorkspaceRootError)

    // 兄弟账号 symlink: bob -> alice(#260 m-10)
    rmSync(ctx.bobRoot, { recursive: true, force: true })
    symlinkSync(ctx.aliceRoot, ctx.bobRoot)
    try {
      validatedUserRoot(ctx.tenantRoot, 'bob')
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceRootError)
      expect((error as WorkspaceRootError).account).toBe('bob')
    }
    expect(validatedUserRoot(ctx.tenantRoot, 'alice')).toBe(ctx.aliceRoot)

    // 修复为真实目录后放行
    rmSync(ctx.bobRoot)
    mkdirSync(ctx.bobRoot)
    expect(validatedUserRoot(ctx.tenantRoot, 'bob')).toBe(ctx.bobRoot)

    // 悬空 symlink(lstat 命中 symlink)拒绝
    symlinkSync(join(ctx.dir, 'missing-target'), join(ctx.tenantRoot, 'dangling'))
    expect(() => validatedUserRoot(ctx.tenantRoot, 'dangling')).toThrow(WorkspaceRootError)
  })

  it('宿主服务 fail-closed: `..` 存量账号不再把 /data 当账号根;兄弟 symlink 账号根被拒并审计;合法账号放行', () => {
    const wfPath = join(ctx.aliceRoot, 'note.txt')
    writeFileSync(wfPath, 'alice-note')
    const calls: string[] = []
    const workspaceFiles: WorkspaceFilesFace = {
      read(...args: unknown[]) { calls.push(['read', ...args].join(':')); return 'ok' },
      readBytes(): Uint8Array { return Buffer.from('ok') },
      stat(): { size: number } { return { size: 1 } },
    }
    const officeKit: OfficeKitFace = {
      render(...args: unknown[]) { calls.push(['render', ...args].join(':')); return Buffer.from('pdf') },
    }
    const audits: Array<Record<string, unknown>> = []
    const deps: AttachmentIsolationDeps = {
      store: ctx.store,
      sessionOwner: () => undefined,
      accountOf: userId => ctx.store.getUserById(userId)?.account,
      roots: { store: ctx.storeRoot, cache: ctx.cacheRoot },
      cwdOf: () => undefined,
      currentSessionId: () => undefined,
      env: { DSH_HOME: ctx.dshHome, HOME: ctx.dir },
      config: cfg(),
      logger: { warn: () => {}, error: () => {} },
      accountRootOf: account => validatedUserRoot(ctx.tenantRoot, account),
      tenantRoot: ctx.tenantRoot,
      workspaceFiles,
      officeKit,
    }
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    const asUser = (userId: number) => ({
      ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId } } } },
    })
    const denyOf = (run: () => unknown): Record<string, unknown> => {
      try {
        run()
      } catch (error) {
        expect(error).toMatchObject({ name: 'RemoteError', code: 'tenant/denied' })
        return audits.at(-1) as Record<string, unknown>
      }
      throw new Error('expected throw')
    }
    try {
      // `..` 存量账号:即使目标在 /data(若 accountRootFor 裸拼为 /data)也必须拒绝,不能命中放行
      const legacyCtx = asUser(ctx.legacyId)
      expect(denyOf(() => workspaceFiles.read?.call(legacyCtx, {}, join(ctx.dshHome, 'users.db')))).toMatchObject({
        decision: 'deny', surface: 'host', tool: 'workspaceFiles.read', reason: 'outside-account-root', account: '..',
      })
      expect(denyOf(() => officeKit.render?.call(legacyCtx, {}, join(ctx.dshHome, 'users.db')))).toMatchObject({
        decision: 'deny', surface: 'host', tool: 'officeKit.render', reason: 'outside-account-root', account: '..',
      })
      // `_ops` 非法 admin 同样 fail-closed(校验先于 admin 分支)
      const legacyAdminCtx = asUser(ctx.legacyAdminId)
      expect(denyOf(() => workspaceFiles.read?.call(legacyAdminCtx, {}, wfPath))).toMatchObject({
        reason: 'outside-account-root', account: '_ops',
      })

      // 兄弟 symlink: bob -> alice,读 bob 账号根里的文件也拒绝并审计
      rmSync(ctx.bobRoot, { recursive: true, force: true })
      symlinkSync(ctx.aliceRoot, ctx.bobRoot)
      const auditBefore = audits.length
      expect(denyOf(() => workspaceFiles.read?.call(asUser(ctx.bobId), {}, wfPath))).toMatchObject({
        decision: 'deny', reason: 'outside-account-root', account: 'bob', tool: 'workspaceFiles.read',
      })
      expect(audits.length).toBeGreaterThan(auditBefore)

      // 合法账号正常放行(不误伤)
      const okBefore = audits.length
      expect(workspaceFiles.read?.call(asUser(ctx.aliceId), {}, wfPath)).toBe('ok')
      expect(officeKit.render?.call(asUser(ctx.aliceId), {}, wfPath)).toEqual(Buffer.from('pdf'))
      expect(audits).toHaveLength(okBefore)
      // admin 合法账号:放行并写 allow+admin 审计
      expect(workspaceFiles.read?.call(asUser(ctx.adminId), {}, wfPath)).toBe('ok')
      expect(audits.at(-1)).toMatchObject({ decision: 'allow', admin: true, account: 'admin', tool: 'workspaceFiles.read' })
    } finally {
      wraps.dispose()
    }
    expect(calls.length).toBeGreaterThan(0)
  })
})


describe('validatedUserRoot(A3/B-1 统一账号工作区根校验)', () => {
  let root = ''
  let tenantRoot = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eterna-validated-root-'))
    tenantRoot = join(root, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('合法账号:返回 <tenantRoot>/<account> 且不创建目录(纯校验)', () => {
    for (const account of ['Mr.Ma', 'a.b-c_1']) {
      expect(validatedUserRoot(tenantRoot, account)).toBe(join(resolve(tenantRoot), account))
      expect(() => validatedUserRoot(tenantRoot, account)).not.toThrow()
    }
  })

  it('非法账号(.. / _x / .x / -x / 路径穿越)一律抛 WorkspaceRootError 且不建目录', () => {
    for (const account of ['..', '.', '_x', '.x', '-x', '../../etc', 'a/../b', '', 'a'.repeat(33)]) {
      expect(() => validatedUserRoot(tenantRoot, account), account).toThrow(WorkspaceRootError)
    }
    expect(() => validatedUserRoot(tenantRoot, '..')).toThrow(/账号不符合规范白名单/)
  })

  it('符号链接逃逸:tenantRoot 内指向外部的链接解析后越界拒绝', () => {
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
    // 创建链接作为账号目录,resolve 后 withinRoot(realpath) 必须拒绝
    symlinkSync(outside, join(tenantRoot, 'evil'))
    expect(() => validatedUserRoot(tenantRoot, 'evil')).toThrow(WorkspaceRootError)
  })

  it('M-4/m-10:账号根是同级兄弟符号链接(bob -> alice)也必须拒绝', () => {
    mkdirSync(join(tenantRoot, 'alice'))
    symlinkSync(join(tenantRoot, 'alice'), join(tenantRoot, 'bob'))
    expect(() => validatedUserRoot(tenantRoot, 'bob')).toThrow(WorkspaceRootError)
    expect(() => validatedUserRoot(tenantRoot, 'bob')).toThrow(/不是真实目录/)
    // 指向自身根内其它目录的符号链接同样不是真实账号根
    symlinkSync(join(tenantRoot, 'alice'), join(tenantRoot, 'carol'))
    expect(() => validatedUserRoot(tenantRoot, 'carol')).toThrow(/不是真实目录/)
    // 真实目录正常返回;普通文件不是目录拒绝
    expect(validatedUserRoot(tenantRoot, 'alice')).toBe(join(resolve(tenantRoot), 'alice'))
    writeFileSync(join(tenantRoot, 'notdir'), 'x')
    expect(() => validatedUserRoot(tenantRoot, 'notdir')).toThrow(/不是真实目录/)
  })

  it('m-C:大小写不敏感文件系统(macOS APFS)上 alice/ALICE 别名必须拒绝', () => {
    mkdirSync(join(tenantRoot, 'alice'))
    expect(validatedUserRoot(tenantRoot, 'alice')).toBe(join(resolve(tenantRoot), 'alice'))
    // Linux ext4 等大小写敏感文件系统上 ALICE 是独立路径(不存在→放行),
    // 仅在文件系统实际把 ALICE 解析到既有 alice 目录时断言拒绝。
    if (!existsSync(join(tenantRoot, 'ALICE'))) return
    expect(() => validatedUserRoot(tenantRoot, 'ALICE')).toThrow(WorkspaceRootError)
    expect(() => validatedUserRoot(tenantRoot, 'Alice')).toThrow(/账号根真实路径不一致/)
  })
})
