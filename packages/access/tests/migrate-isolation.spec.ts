/**
 * 隔离① + P0-1 上线迁移脚本单测（开发 84 §2.1/§2.4/§5.3/§7.1）与
 * `users.os_uid/os_user` 存储迁移（V-ISO-10）。使用临时目录 + 注入 lookup，无需 root/docker/网络。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UserStore } from '../src/store.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const migrateScriptPath = join(repoRoot, 'scripts/migrate-isolation.mjs')

interface ChownStats {
  visited: number
  changed: number
  skipped: number
  errors: string[]
}

interface PermissionStats {
  skippedByEnv?: boolean
  scanned?: number
  changed?: number
  skipped?: number
  missingRoot?: boolean
}

interface ModeStats {
  desired: string
  changed: boolean
  chownChanged?: boolean
  error?: string
}

interface AccountStats {
  account: string
  userId: number
  identity?: string
  identityError?: boolean
  osUser?: string
  uid?: number
  gid?: number
  osUserAction: string
  osUidUpdated: boolean
  createdRoot: boolean
  createdTmp: boolean
  chown?: ChownStats
  permissions?: PermissionStats
  rootMode?: ModeStats
  tmpMode?: ModeStats
  fastPath?: boolean
  quarantined?: boolean
  remediatedTmp?: boolean
  prepared?: boolean
  markerState?: string
  markerDrift?: boolean
  errors: string[]
}

interface MigrationStats {
  ok: boolean
  ready: boolean
  fatal: boolean
  fatalErrors: string[]
  identityErrors: string[]
  quarantined: string[]
  degraded: boolean
  skipped: boolean
  dryRun: boolean
  prepare: boolean
  permNormalize: boolean
  tenantRoot?: string
  warnings: string[]
  accounts: AccountStats[]
  errors: string[]
  reason?: string
  accountFilter?: string
  legacyAccounts?: Array<{
    id: number
    account: string
    suggestedAccount: string
    renameSql: string
    renameDirectory: string
    osUser: string
  }>
}

interface LookupResult {
  uid: number
  gid: number
  user: string
}

interface MigrateModule {
  runMigration: (
    env: Record<string, string | undefined>,
    options?: {
      dryRun?: boolean
      force?: boolean
      prepare?: boolean
      account?: string
      lookup?: (name: string) => LookupResult | undefined
      exec?: (cmd: string, args: string[]) => { status: number | null; stderr?: string }
      lookupByUid?: (uid: number) => { uid: number; user: string } | undefined
      lookupGroupByName?: (name: string) => { gid: number; group: string } | undefined
      lookupGroupByGid?: (gid: number) => { gid: number; group: string } | undefined
      beforeOpen?: (event: 'open-root' | 'open-child', path: string) => void
      fchown?: (fd: number, uid: number, gid: number, path: string) => void
      fchmod?: (fd: number, mode: number, path: string) => void
    },
  ) => Promise<MigrationStats>
  parseArgs: (argv: string[]) => { help: boolean; dryRun: boolean; force: boolean; prepare: boolean; account: string | undefined }
}

async function loadMigrateModule(): Promise<MigrateModule> {
  const url = pathToFileURL(migrateScriptPath).href
  const loaded: unknown = await import(url)
  return loaded as MigrateModule
}

const tmpUid = (() => {
  const uid = process.getuid?.() ?? 1001
  return uid > 0 ? uid : 1001
})()
const tmpGid = (() => {
  const gid = process.getgid?.() ?? 1001
  return gid > 0 ? gid : 1001
})()

function existingIdentity(): (name: string) => LookupResult {
  return (name: string): LookupResult => ({ uid: tmpUid, gid: tmpGid, user: name })
}

function createUsersDb(dbPath: string, rows: Array<{ id: number; account: string }>, withOsColumns = false): void {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL UNIQUE,
      nickname TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL CHECK(role IN ('admin','approver','user')),
      avatar BLOB,
      avatar_mime TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))${withOsColumns ? ',\n      os_uid INTEGER,\n      os_gid INTEGER,\n      os_user TEXT' : ''}
    )`)
    const insert = db.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)')
    for (const row of rows) insert.run(row.id, row.account, row.account, 'hash', 'user')
  } finally {
    db.close()
  }
}

function dbColumns(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('PRAGMA table_info(users)').all().map(row => String((row as { name: unknown }).name))
  } finally {
    db.close()
  }
}

function dbOsRows(dbPath: string): Array<{ id: number; account: string; os_uid: unknown; os_gid: unknown; os_user: unknown }> {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT id, account, os_uid, os_gid, os_user FROM users ORDER BY id').all() as Array<
      { id: number; account: string; os_uid: unknown; os_gid: unknown; os_user: unknown }
    >
  } finally {
    db.close()
  }
}

function makeTree(root: string): void {
  mkdirSync(join(root, 'sub'), { recursive: true })
  chmodSync(root, 0o755)
  writeFileSync(join(root, 'notes.txt'), 'hello\n')
  chmodSync(join(root, 'notes.txt'), 0o666)
  writeFileSync(join(root, 'script.sh'), '#!/bin/sh\necho ok\n')
  chmodSync(join(root, 'script.sh'), 0o700)
  writeFileSync(join(root, 'sub', 'nested.txt'), 'nested\n')
  chmodSync(join(root, 'sub', 'nested.txt'), 0o600)
  chmodSync(join(root, 'sub'), 0o777)
}

describe('migrate-isolation 脚本', () => {
  let mod: MigrateModule
  let dir: string
  let dshHome: string
  let tenantRoot: string
  let dbPath: string

  beforeEach(async () => {
    mod = await loadMigrateModule()
    dir = mkdtempSync(join(tmpdir(), 'eterna-migrate-'))
    dshHome = join(dir, 'dsh')
    tenantRoot = join(dshHome, 'workspaces')
    dbPath = join(dshHome, 'access', 'users.db')
    mkdirSync(join(dshHome, 'access'), { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('parseArgs：默认/--dry-run/--force/--prepare/--account 两种写法/--help/非法参数', () => {
    expect(mod.parseArgs([])).toEqual({ help: false, dryRun: false, force: false, prepare: false, account: undefined })
    expect(mod.parseArgs(['--dry-run', '--account', 'alice'])).toEqual({ help: false, dryRun: true, force: false, prepare: false, account: 'alice' })
    expect(mod.parseArgs(['--force'])).toEqual({ help: false, dryRun: false, force: true, prepare: false, account: undefined })
    expect(mod.parseArgs(['--prepare'])).toEqual({ help: false, dryRun: false, force: false, prepare: true, account: undefined })
    expect(mod.parseArgs(['--prepare', '--account=bob'])).toEqual({ help: false, dryRun: false, force: false, prepare: true, account: 'bob' })
    expect(mod.parseArgs(['--account=bob'])).toEqual({ help: false, dryRun: false, force: false, prepare: false, account: 'bob' })
    expect(mod.parseArgs(['--help'])).toEqual({ help: true, dryRun: false, force: false, prepare: false, account: undefined })
    expect(() => mod.parseArgs(['--account'])).toThrow(/缺少账号名/u)
    expect(() => mod.parseArgs(['--bogus'])).toThrow(/未知参数/u)
    expect(() => mod.parseArgs(['--account', '../x'])).toThrow(/非法账号名/u)
    expect(() => mod.parseArgs(['--account', 'a'])).toThrow(/非法账号名/u)
  })

  it('降级模式/缺少 users.db：跳过且不触碰 DB 与文件系统', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)

    const degraded = await mod.runMigration({ ETERNA_DEGRADED_MODE: '1', DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(degraded).toMatchObject({ ok: true, degraded: true, skipped: true, reason: 'ETERNA_DEGRADED_MODE=1' })
    expect(dbColumns(dbPath)).not.toContain('os_uid')
    expect(existsSync(join(aliceRoot, '.tmp'))).toBe(false)
    expect(statSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
    expect(statSync(aliceRoot).mode & 0o777).toBe(0o755)

    const missingHome = join(dir, 'empty-home')
    mkdirSync(missingHome, { recursive: true })
    const missing = await mod.runMigration({ DSH_HOME: missingHome }, { lookup: existingIdentity() })
    expect(missing).toMatchObject({ ok: true, degraded: false, skipped: true, reason: 'users.db 不存在' })
  })

  it('--dry-run：统计 would-create 但不建目录/不改权限/不改 DB 列', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)

    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { dryRun: true, lookup: () => undefined })
    expect(stats).toMatchObject({ ok: true, dryRun: true, permNormalize: true, errors: [] })
    expect(stats.accounts).toHaveLength(2)
    const alice = stats.accounts.find(a => a.account === 'alice')
    const bob = stats.accounts.find(a => a.account === 'bob')
    expect(alice).toMatchObject({ osUserAction: 'would-create', osUidUpdated: false, createdRoot: false, createdTmp: true })
    expect(bob).toMatchObject({ osUserAction: 'would-create', createdRoot: true, createdTmp: true })
    expect(alice?.osUser).toBeUndefined()

    expect(dbColumns(dbPath)).not.toContain('os_uid')
    expect(existsSync(join(aliceRoot, '.tmp'))).toBe(false)
    expect(existsSync(join(tenantRoot, 'bob'))).toBe(false)
    expect(statSync(aliceRoot).mode & 0o777).toBe(0o755)
    expect(statSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
  })

  it('非降级全量迁移：补列写身份、建根/.tmp 0700、chown 跳过符号链接、P0-1 归一且幂等', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }])
    const aliceRoot = join(tenantRoot, 'alice')
    makeTree(aliceRoot)
    const outsideFile = join(dir, 'outside.txt')
    writeFileSync(outsideFile, 'outside')
    chmodSync(outsideFile, 0o666)
    const linkPath = join(aliceRoot, 'link')
    symlinkSync(outsideFile, linkPath)

    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(stats.ok).toBe(true)
    expect(stats.errors).toEqual([])
    expect(stats.permNormalize).toBe(true)
    expect(stats.accounts).toHaveLength(2)
    const alice = stats.accounts.find(a => a.account === 'alice') as AccountStats
    const bob = stats.accounts.find(a => a.account === 'bob') as AccountStats

    expect(alice).toMatchObject({
      osUser: 'eterna-u1',
      uid: tmpUid,
      gid: tmpGid,
      osUserAction: 'existing',
      osUidUpdated: true,
      createdRoot: false,
      createdTmp: true,
      errors: [],
    })
    expect(alice.chown).toMatchObject({ visited: 7, changed: 0, skipped: 1, errors: [] })
    expect(alice.permissions).toMatchObject({ skippedByEnv: false, scanned: 7, changed: 5, skipped: 1 })
    expect(bob).toMatchObject({
      osUser: 'eterna-u2',
      uid: tmpUid,
      osUserAction: 'existing',
      osUidUpdated: true,
      createdRoot: true,
      createdTmp: true,
      errors: [],
    })

    expect(dbColumns(dbPath)).toEqual(expect.arrayContaining(['os_uid', 'os_user']))
    const rows = dbOsRows(dbPath)
    expect(rows).toEqual([
      { id: 1, account: 'alice', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u1' },
      { id: 2, account: 'bob', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u2' },
    ])

    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, '.tmp')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o644)
    expect(lstatSync(join(aliceRoot, 'script.sh')).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(aliceRoot, 'sub')).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(aliceRoot, 'sub', 'nested.txt')).mode & 0o777).toBe(0o644)
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(lstatSync(outsideFile).mode & 0o777).toBe(0o666)
    expect(lstatSync(join(tenantRoot, 'bob')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(tenantRoot, 'bob', '.tmp')).mode & 0o777).toBe(0o700)

    // 二次运行幂等：完成标记快路径（零遍历，符号链接不再触碰）
    const second = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(second.ok).toBe(true)
    expect(second.errors).toEqual([])
    const alice2 = second.accounts.find(a => a.account === 'alice') as AccountStats
    const bob2 = second.accounts.find(a => a.account === 'bob') as AccountStats
    expect(alice2).toMatchObject({
      osUserAction: 'existing',
      osUidUpdated: false,
      createdRoot: false,
      createdTmp: false,
      fastPath: true,
      errors: [],
    })
    expect(alice2.chown).toMatchObject({ visited: 0, changed: 0, skipped: 0, errors: [] })
    expect(alice2.permissions).toMatchObject({ scanned: 0, changed: 0, skipped: 0, fastPath: true })
    expect(bob2).toMatchObject({ osUidUpdated: false, createdRoot: false, createdTmp: false, fastPath: true })

    // --force 绕过完成标记：重新全量遍历（符号链接仍跳过且不修改目标）
    const forced = await mod.runMigration({ DSH_HOME: dshHome }, { force: true, lookup: existingIdentity() })
    expect(forced.ok).toBe(true)
    const aliceForced = forced.accounts.find(a => a.account === 'alice') as AccountStats
    expect(aliceForced.fastPath).toBeUndefined()
    expect(aliceForced.chown).toMatchObject({ changed: 0, skipped: 1, errors: [] })
    expect(aliceForced.permissions).toMatchObject({ changed: 0, skipped: 1 })
    expect(lstatSync(outsideFile).mode & 0o777).toBe(0o666)

    // 账号清单变化（新增 carol）使快路径失效：alice 仍快路径，carol 全量处理
    const rawDb = new DatabaseSync(dbPath)
    rawDb.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)')
      .run(3, 'carol', 'carol', 'hash', 'user')
    rawDb.close()
    const afterAdd = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(afterAdd.ok).toBe(true)
    expect(afterAdd.accounts.find(a => a.account === 'alice')?.fastPath).toBe(true)
    const carol = afterAdd.accounts.find(a => a.account === 'carol') as AccountStats
    expect(carol.fastPath).toBeUndefined()
    expect(existsSync(join(tenantRoot, 'carol', '.tmp'))).toBe(true)
  })

  it('ETERNA_MIGRATE_WORKSPACE_PERMS=0：跳过 P0-1 归一只保账号根/.tmp 0700，文件权限不动', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)

    const stats = await mod.runMigration(
      { DSH_HOME: dshHome, ETERNA_MIGRATE_WORKSPACE_PERMS: '0' },
      { lookup: existingIdentity() },
    )
    expect(stats.ok).toBe(true)
    expect(stats.permNormalize).toBe(false)
    const alice = stats.accounts[0] as AccountStats
    expect(alice.permissions).toEqual({ skippedByEnv: true })
    expect(alice.rootMode).toEqual({ desired: '0700', changed: true })
    expect(alice.tmpMode).toEqual({ desired: '0700', changed: false })
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, '.tmp')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)

    const second = await mod.runMigration(
      { DSH_HOME: dshHome, ETERNA_MIGRATE_WORKSPACE_PERMS: '0' },
      { lookup: existingIdentity() },
    )
    const alice2 = second.accounts[0] as AccountStats
    expect(alice2.rootMode).toMatchObject({ desired: '0700', changed: false })
    expect(alice2.tmpMode).toMatchObject({ desired: '0700', changed: false })
  })

  it('--account 过滤只处理指定账号并保留其他 marker；未找到 fatal；非法账号名/用户编号按账号隔离', async () => {
    createUsersDb(dbPath, [
      { id: 1, account: 'alice' },
      { id: 2, account: 'bob' },
      { id: 3, account: 'bad!name' },
    ])
    const filtered = await mod.runMigration(
      { DSH_HOME: dshHome },
      { account: 'bob', lookup: existingIdentity() },
    )
    expect(filtered.ok).toBe(true)
    expect(filtered.accountFilter).toBe('bob')
    expect(filtered.accounts.map(a => a.account)).toEqual(['bob'])
    expect(existsSync(join(tenantRoot, 'bob', '.tmp'))).toBe(true)
    expect(existsSync(join(tenantRoot, 'alice'))).toBe(false)
    const rowsAfterFilter = dbOsRows(dbPath)
    expect(rowsAfterFilter.find(r => r.account === 'alice')?.os_uid).toBeNull()
    expect(rowsAfterFilter.find(r => r.account === 'bob')?.os_uid).toBe(tmpUid)
    // --account 只更新 bob marker，保留已有其他账号 marker
    const statePath = join(dshHome, 'access', 'isolation-migrate-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(Object.keys(state.accounts)).toEqual(['bob'])
    const rawState = new DatabaseSync(dbPath)
    rawState.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)')
      .run(4, 'carol', 'carol', 'hash', 'user')
    rawState.close()
    const carolRun = await mod.runMigration({ DSH_HOME: dshHome }, { account: 'carol', lookup: existingIdentity() })
    expect(carolRun.ok).toBe(true)
    const state2 = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(Object.keys(state2.accounts).sort()).toEqual(['bob', 'carol'])

    const unknown = await mod.runMigration(
      { DSH_HOME: dshHome },
      { account: 'ghost', lookup: existingIdentity() },
    )
    expect(unknown.ok).toBe(false)
    expect(unknown.fatal).toBe(true)
    expect(unknown.fatalErrors.join('\n')).toContain('未找到账号：ghost')
    expect(unknown.errors.join('\n')).toContain('未找到账号：ghost')

    // 单账号非法账号名只隔离该账号，不触发全局失败（ok=true / fatal=false）
    const all = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(all.ok).toBe(true)
    expect(all.fatal).toBe(false)
    const bad = all.accounts.find(a => a.account === 'bad!name')
    expect(bad?.errors.join('\n')).toContain('非法账号名')
    expect(bad?.quarantined).toBe(true)
    expect(all.errors.join('\n')).toContain('非法账号名')
    expect(all.quarantined).toContain('bad!name')
    const quarantine = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, { reason: string }>
    }
    expect(quarantine.accounts['bad!name']?.reason).toContain('非法账号名')
    expect(quarantine.accounts['alice']).toBeUndefined()
    // 迁移成功后清掉历史隔离记录
    const rawClear = new DatabaseSync(dbPath)
    rawClear.prepare('DELETE FROM users WHERE account = ?').run('bad!name')
    rawClear.close()
    const afterClear = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(afterClear.ok).toBe(true)
    expect(afterClear.quarantined).toEqual([])
    const quarantine2 = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, unknown>
    }
    expect(quarantine2.accounts['bad!name']).toBeUndefined()

    const legacyWithZero = join(dir, 'zero.db')
    createUsersDb(legacyWithZero, [])
    const raw = new DatabaseSync(legacyWithZero)
    raw.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)').run(0, 'zero', 'zero', 'h', 'user')
    raw.close()
    // 将零号库放入 access 目录后实际运行
    mkdirSync(join(dir, 'zero-access'), { recursive: true })
    writeFileSync(join(dir, 'zero-access', 'users.db'), readFileSync(legacyWithZero))
    const zeroRun = await mod.runMigration(
      { DSH_HOME: dshHome, ETERNA_ACCESS_DIR: join(dir, 'zero-access') },
      { lookup: existingIdentity() },
    )
    expect(zeroRun.ok).toBe(true)
    expect(zeroRun.fatal).toBe(false)
    expect(zeroRun.errors.join('\n')).toContain('非法用户编号')
    expect(zeroRun.quarantined).toContain('zero')
  })

  it('账号名边界：. / .. / .tmp 拒绝对租户外或 .tmp 目标 chmod/chown；符号链接 .tmp 重建且不跟随', async () => {
    createUsersDb(dbPath, [
      { id: 1, account: 'alice' },
      { id: 2, account: '..' },
      { id: 3, account: '.tmp' },
    ])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    const outside = join(dir, 'outside-tmp-target')
    mkdirSync(outside)
    chmodSync(outside, 0o777)
    symlinkSync(outside, join(aliceRoot, '.tmp'))

    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    // 单账号错误只隔离这些账号，alice 正常迁移不全局降级
    expect(stats.ok).toBe(true)
    expect(stats.fatal).toBe(false)
    expect(stats.errors.join('\n')).toMatch(/非法账号名/u)
    expect(stats.accounts.some(a => a.account === '..')).toBe(true)
    expect(stats.accounts.some(a => a.account === '.tmp')).toBe(true)
    expect(stats.quarantined).toEqual(expect.arrayContaining(['..', '.tmp']))
    expect(stats.quarantined).not.toContain('alice')
    // .tmp 符号链接被移除并重建为 0700 真实目录；外部目标不变
    expect(lstatSync(join(aliceRoot, '.tmp')).isSymbolicLink()).toBe(false)
    expect(lstatSync(join(aliceRoot, '.tmp')).isDirectory()).toBe(true)
    expect(lstatSync(join(aliceRoot, '.tmp')).mode & 0o777).toBe(0o700)
    expect(lstatSync(outside).mode & 0o777).toBe(0o777)
    expect(existsSync(join(tenantRoot, '.tmp'))).toBe(false)

    // 账号根为符号链接 → 拒绝（不跟随）
    const bobLinkTarget = join(dir, 'bob-target')
    mkdirSync(bobLinkTarget)
    chmodSync(bobLinkTarget, 0o755)
    symlinkSync(bobLinkTarget, join(tenantRoot, 'bob'))
    const rawDb = new DatabaseSync(dbPath)
    rawDb.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)')
      .run(4, 'bob', 'bob', 'hash', 'user')
    rawDb.close()
    const stats2 = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(stats2.ok).toBe(true)
    expect(stats2.fatal).toBe(false)
    const bob = stats2.accounts.find(a => a.account === 'bob')
    expect(bob?.errors.join('\n')).toMatch(/账号路径越界|账号根不是真实目录/u)
    expect(bob?.quarantined).toBe(true)
    expect(stats2.quarantined).toContain('bob')
    expect(lstatSync(bobLinkTarget).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(tenantRoot, 'bob')).isSymbolicLink()).toBe(true)
  })

  it('.tmp 为普通文件/FIFO 时安全移除并重建 0700；旧 . 开头账号给出改名指引并被隔离', async () => {
    createUsersDb(dbPath, [
      { id: 1, account: 'alice' },
      { id: 2, account: 'bob' },
      { id: 3, account: '.admin' },
    ])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    writeFileSync(join(aliceRoot, '.tmp'), 'not a dir')
    chmodSync(join(aliceRoot, '.tmp'), 0o644)
    const bobRoot = join(tenantRoot, 'bob')
    mkdirSync(bobRoot, { recursive: true })
    const mkfifo = spawnSync('mkfifo', [join(bobRoot, '.tmp')], { encoding: 'utf8' })
    expect(mkfifo.status).toBe(0)

    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(stats.ok).toBe(true)
    expect(stats.fatal).toBe(false)
    const alice = stats.accounts.find(a => a.account === 'alice') as AccountStats & { remediatedTmp?: boolean }
    const bob = stats.accounts.find(a => a.account === 'bob') as AccountStats & { remediatedTmp?: boolean }
    expect(alice.errors).toEqual([])
    expect(alice.remediatedTmp).toBe(true)
    expect(bob.errors).toEqual([])
    expect(bob.remediatedTmp).toBe(true)
    for (const name of ['alice', 'bob']) {
      const tmp = lstatSync(join(tenantRoot, name, '.tmp'))
      expect(tmp.isDirectory()).toBe(true)
      expect(tmp.isSymbolicLink()).toBe(false)
      expect(tmp.mode & 0o777).toBe(0o700)
    }
    const legacy = stats.accounts.find(a => a.account === '.admin')
    expect(legacy?.quarantined).toBe(true)
    expect(legacy?.errors.join('\n')).toContain("UPDATE users SET account='admin' WHERE id=3")
    expect(stats.quarantined).toEqual(['.admin'])
    const rows = dbOsRows(dbPath)
    expect(rows.find(r => r.account === '.admin')?.os_uid).toBeNull()
    expect(rows.find(r => r.account === 'alice')?.os_uid).toBe(tmpUid)
  })

  it('M-3：遗留账号 _ops/-svc/.bot/.. 单账号隔离跳过并统一输出改名报告；不 exit1/不全局降级，正常账号成功', async () => {
    createUsersDb(dbPath, [
      { id: 1, account: 'alice' },
      { id: 2, account: '_ops' },
      { id: 3, account: '-svc' },
      { id: 4, account: '.bot' },
      { id: 5, account: '..' },
    ])
    // 预置遗留账号目录为 0755，确认迁移跳过时既不建 OS 用户也不 chown/chmod。
    const legacyRoot = join(tenantRoot, '_ops')
    mkdirSync(legacyRoot, { recursive: true })
    chmodSync(legacyRoot, 0o755)
    const lookups: string[] = []
    const lookup = (name: string): LookupResult => {
      lookups.push(name)
      return { uid: tmpUid, gid: tmpGid, user: name }
    }
    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { lookup })
    expect(stats.ok).toBe(true)
    expect(stats.fatal).toBe(false)
    expect(stats.degraded).toBe(false)
    expect(stats.quarantined).toEqual(expect.arrayContaining(['_ops', '-svc', '.bot', '..']))
    expect(stats.quarantined).not.toContain('alice')
    expect(stats.legacyAccounts?.map(item => item.account)).toEqual(['_ops', '-svc', '.bot', '..'])
    for (const item of stats.legacyAccounts ?? []) {
      expect(item.renameSql).toBe(`UPDATE users SET account='${item.suggestedAccount}' WHERE id=${String(item.id)}`)
      expect(item.osUser).toBe(`eterna-u${String(item.id)}`)
    }
    const legacyStats = stats.accounts.filter(a => ['_ops', '-svc', '.bot', '..'].includes(a.account))
    expect(legacyStats.every(a => a.quarantined === true)).toBe(true)
    expect(legacyStats.every(a => a.errors.join('\n').includes('UPDATE users SET account='))).toBe(true)
    expect(legacyStats.every(a => a.osUser === undefined && a.uid === undefined)).toBe(true)
    // 只为正常账号 alice(id=1) 做 OS 身份查询，遗留账号不建 OS 用户。
    expect(lookups.length).toBeGreaterThan(0)
    expect(lookups.every(name => name === 'eterna-u1')).toBe(true)
    expect(lstatSync(legacyRoot).mode & 0o777).toBe(0o755)
    const rows = dbOsRows(dbPath)
    expect(rows.find(r => r.account === 'alice')?.os_uid).toBe(tmpUid)
    for (const name of ['_ops', '-svc', '.bot', '..']) {
      expect(rows.find(r => r.account === name)?.os_uid).toBeNull()
    }
    const quarantine = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, { reason: string }>
    }
    for (const name of ['_ops', '-svc', '.bot', '..']) {
      expect(quarantine.accounts[name]?.reason).toContain('遗留非法账号名')
    }
    expect(quarantine.accounts.alice).toBeUndefined()

    // CLI 实际运行（仅遗留账号，避免依赖宿主 useradd）仍退出 0 并在 stderr 输出统一改名报告。
    const legacyHome = join(dir, 'legacy-cli-home')
    const legacyDb = join(legacyHome, 'access', 'users.db')
    createUsersDb(legacyDb, [
      { id: 2, account: '_ops' },
      { id: 3, account: '-svc' },
      { id: 4, account: '.bot' },
      { id: 5, account: '..' },
    ])
    const env = { ...process.env, DSH_HOME: legacyHome }
    Reflect.deleteProperty(env, 'ETERNA_DEGRADED_MODE')
    const cli = spawnSync(process.execPath, [migrateScriptPath], { encoding: 'utf8', env })
    expect(cli.status, cli.stderr + cli.stdout).toBe(0)
    expect(cli.stderr).toContain('遗留账号报告')
    expect(cli.stderr).toContain('账号列表')
    for (const name of ['_ops', '-svc', '.bot', '..']) {
      expect(cli.stderr).toContain(name)
    }
    expect(cli.stderr).toContain('改名 SQL：UPDATE users SET account=')
    expect(cli.stderr).toContain('目录迁移：mv ')
    expect(cli.stderr).toContain('OS 用户迁移')
    expect(cli.stderr).toContain('eterna-u2')
    const parsed = JSON.parse(cli.stdout) as MigrationStats
    expect(parsed).toMatchObject({ ok: true, fatal: false, degraded: false })
    expect(parsed.legacyAccounts).toHaveLength(4)
    expect(parsed.quarantined).toEqual(['_ops', '-svc', '.bot', '..'])
  })

  it('m-6 --prepare：只做账号根/.tmp 顶层最小修复，不做全树归一、不写完成标记；CLI 同样生效', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)
    mkdirSync(join(aliceRoot, 'sub'))
    chmodSync(join(aliceRoot, 'sub'), 0o777)

    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { prepare: true, lookup: existingIdentity() })
    expect(stats.ok).toBe(true)
    expect(stats.prepare).toBe(true)
    expect(stats.errors).toEqual([])
    const alice = stats.accounts.find(a => a.account === 'alice') as AccountStats
    expect(alice).toMatchObject({
      prepared: true,
      osUserAction: 'existing',
      osUidUpdated: true,
      createdTmp: true,
      errors: [],
    })
    expect(alice.rootMode).toMatchObject({ desired: '0700', changed: true })
    expect(alice.tmpMode).toMatchObject({ desired: '0700', changed: false })
    expect(alice.permissions).toMatchObject({ scanned: 0, changed: 0, prepare: true })
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, '.tmp')).mode & 0o777).toBe(0o700)
    // 全树归一留给自检通过后的全量迁移：文件/子目录权限与完成标记均未动
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
    expect(lstatSync(join(aliceRoot, 'sub')).mode & 0o777).toBe(0o777)
    expect(existsSync(join(dshHome, 'access', 'isolation-migrate-state.json'))).toBe(false)
    expect(dbOsRows(dbPath)[0]).toMatchObject({ os_uid: tmpUid, os_user: 'eterna-u1' })

    // 再次 --prepare 幂等
    const second = await mod.runMigration({ DSH_HOME: dshHome }, { prepare: true, lookup: existingIdentity() })
    const alice2 = second.accounts[0] as AccountStats
    expect(alice2.rootMode).toMatchObject({ desired: '0700', changed: false })
    expect(alice2.tmpMode).toMatchObject({ desired: '0700', changed: false })
    expect(alice2.osUidUpdated).toBe(false)

    // CLI --prepare：退出 0，JSON prepare=true，全树权限保持
    const cliHome = join(dir, 'prepare-cli-home')
    const cliDb = join(cliHome, 'access', 'users.db')
    createUsersDb(cliDb, [{ id: 1, account: 'alice' }])
    const cliRoot = join(cliHome, 'workspaces', 'alice')
    mkdirSync(cliRoot, { recursive: true })
    chmodSync(cliRoot, 0o755)
    writeFileSync(join(cliRoot, 'notes.txt'), 'x')
    chmodSync(join(cliRoot, 'notes.txt'), 0o666)
    const fakeBin = join(dir, 'fake-getent-bin')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(
      join(fakeBin, 'getent'),
      `#!/bin/sh\nif [ "$1" = "passwd" ] && [ "$2" = "eterna-u1" ]; then printf 'eterna-u1:x:${String(tmpUid)}:${String(tmpGid)}::/nonexistent:/bin/sh\\n'; exit 0; fi\nexit 2\n`,
      { mode: 0o755 },
    )
    chmodSync(join(fakeBin, 'getent'), 0o755)
    const env = { ...process.env, DSH_HOME: cliHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
    Reflect.deleteProperty(env, 'ETERNA_DEGRADED_MODE')
    const cli = spawnSync(process.execPath, [migrateScriptPath, '--prepare'], { encoding: 'utf8', env })
    expect(cli.status, cli.stderr + cli.stdout).toBe(0)
    const parsed = JSON.parse(cli.stdout) as MigrationStats
    expect(parsed).toMatchObject({ ok: true, prepare: true, warnings: [] })
    expect(lstatSync(cliRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(cliRoot, '.tmp')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(cliRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
    expect(existsSync(join(cliHome, 'access', 'isolation-migrate-state.json'))).toBe(false)
  })

  it('m-6 --prepare 属主与 OS 身份不一致：经 fd 修复顶层属主/0700，不因未定义引用隔离账号', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    const tmpDir = join(aliceRoot, '.tmp')
    mkdirSync(aliceRoot, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    chmodSync(tmpDir, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)

    const fakeUid = tmpUid + 1000
    const fakeGid = tmpGid + 2000
    const chownCalls: Array<{ fd: number; uid: number; gid: number; path: string; ino: number }> = []
    const chmodCalls: Array<{ fd: number; mode: number; path: string; ino: number }> = []
    const stats = await mod.runMigration(
      { DSH_HOME: dshHome },
      {
        prepare: true,
        lookup: name => ({ uid: fakeUid, gid: fakeGid, user: name }),
        // 非 root CI 无法真实 chown 到 fakeUid/fakeGid：注入 fchown 记录调用（fd 仍由实现真实打开）；
        // fchmod 注入后转发给真实 fchmodSync，验证钩子接线与磁盘 0700 同时生效。
        fchown: (fd, uid, gid, path) => { chownCalls.push({ fd, uid, gid, path, ino: fstatSync(fd).ino }) },
        fchmod: (fd, mode, path) => {
          chmodCalls.push({ fd, mode, path, ino: fstatSync(fd).ino })
          fchmodSync(fd, mode)
        },
      },
    )
    expect(stats.ok).toBe(true)
    expect(stats.fatal).toBe(false)
    expect(stats.errors).toEqual([])
    expect(stats.quarantined).toEqual([])
    expect(JSON.stringify(stats)).not.toMatch(/is not defined/u)
    const alice = stats.accounts.find(a => a.account === 'alice') as AccountStats
    expect(alice).toMatchObject({
      prepared: true,
      osUser: 'eterna-u1',
      uid: fakeUid,
      gid: fakeGid,
      osUidUpdated: true,
      errors: [],
    })
    expect(alice.quarantined).toBeUndefined()
    expect(alice.rootMode).toMatchObject({ desired: '0700', changed: true, chownChanged: true })
    expect(alice.tmpMode).toMatchObject({ desired: '0700', changed: true, chownChanged: true })
    expect(chownCalls).toHaveLength(2)
    expect(chownCalls.every(call => Number.isInteger(call.fd) && call.fd >= 0)).toBe(true)
    expect(chownCalls.map(call => ({ uid: call.uid, gid: call.gid, path: call.path, ino: call.ino }))).toEqual([
      { uid: fakeUid, gid: fakeGid, path: aliceRoot, ino: lstatSync(aliceRoot).ino },
      { uid: fakeUid, gid: fakeGid, path: tmpDir, ino: lstatSync(tmpDir).ino },
    ])
    expect(chmodCalls).toHaveLength(2)
    expect(chmodCalls.every(call => Number.isInteger(call.fd) && call.fd >= 0)).toBe(true)
    expect(chmodCalls.map(call => ({ mode: call.mode, path: call.path, ino: call.ino }))).toEqual([
      { mode: 0o700, path: aliceRoot, ino: lstatSync(aliceRoot).ino },
      { mode: 0o700, path: tmpDir, ino: lstatSync(tmpDir).ino },
    ])
    expect(existsSync(join(dshHome, 'access', 'isolation-quarantine.json'))).toBe(false)
    expect(existsSync(join(dshHome, 'access', 'isolation-migrate-state.json'))).toBe(false)
    expect(dbOsRows(dbPath)[0]).toMatchObject({ os_uid: fakeUid, os_user: 'eterna-u1' })
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(tmpDir).mode & 0o777).toBe(0o700)
    expect(lstatSync(aliceRoot).uid).toBe(tmpUid)
    expect(lstatSync(tmpDir).uid).toBe(tmpUid)
    // 全树归一仍未执行
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
  })

  it('防回归：migrate-isolation.mjs 的 node:fs 导入覆盖顶层修复所用 fs 函数，无未导入 chownSync 调用', () => {
    const source = readFileSync(migrateScriptPath, 'utf8')
    const fsImport = /import\s*\{([\s\S]*?)\}\s*from 'node:fs'/u.exec(source)?.[1] ?? ''
    expect(fsImport).toContain('fchownSync')
    expect(fsImport).toContain('fchmodSync')
    expect(source).not.toMatch(/(?:^|[^\w])chownSync\s*\(/mu)
  })

  it('m-6 完成标记存在但账号根漂移：prepare/full 均按账号隔离且不自动修复；人工修复后 prepare 清隔离并可恢复', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }])
    const first = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(first.ok).toBe(true)
    const statePath = join(dshHome, 'access', 'isolation-migrate-state.json')
    const beforeMarker = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(Object.keys(beforeMarker.accounts).sort()).toEqual(['alice', 'bob'])
    const bobRoot = join(tenantRoot, 'bob')
    chmodSync(bobRoot, 0o755)

    const prep = await mod.runMigration({ DSH_HOME: dshHome }, { prepare: true, lookup: existingIdentity() })
    expect(prep.ok).toBe(true)
    expect(prep.fatal).toBe(false)
    expect(prep.quarantined).toEqual(['bob'])
    const bobPrep = prep.accounts.find(a => a.account === 'bob') as AccountStats
    const alicePrep = prep.accounts.find(a => a.account === 'alice') as AccountStats
    expect(bobPrep).toMatchObject({ quarantined: true, markerDrift: true })
    expect(bobPrep.errors.join('\n')).toContain('迁移完成标记已存在但账号根/.tmp 异常')
    expect(bobPrep.errors.join('\n')).toContain('不自动修复')
    expect(alicePrep).toMatchObject({ prepared: true, markerState: 'complete-healthy' })
    expect(alicePrep.quarantined).toBeUndefined()
    // 不自动修复漂移的权限，且完成标记保留（下次启动仍 fail-closed）
    expect(lstatSync(bobRoot).mode & 0o777).toBe(0o755)
    const stateAfterPrepare = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(stateAfterPrepare.accounts.bob).toBeDefined()
    const quarantine = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, { reason: string }>
    }
    expect(quarantine.accounts.bob?.reason).toContain('迁移完成标记已存在但账号根/.tmp 异常')
    expect(quarantine.accounts.alice).toBeUndefined()

    // 全量路径同样 fail-closed，alice 仍走快路径正常
    const fullDrift = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(fullDrift.ok).toBe(true)
    expect(fullDrift.quarantined).toEqual(['bob'])
    expect(fullDrift.accounts.find(a => a.account === 'bob')).toMatchObject({ quarantined: true, markerDrift: true })
    expect(fullDrift.accounts.find(a => a.account === 'alice')).toMatchObject({ fastPath: true })
    expect(lstatSync(bobRoot).mode & 0o777).toBe(0o755)
    const stateAfterFull = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(stateAfterFull.accounts.bob).toBeDefined()

    // 人工修复属主/权限后，--prepare 确认健康并清除隔离（可恢复，不永久锁死）
    chmodSync(bobRoot, 0o700)
    const healed = await mod.runMigration({ DSH_HOME: dshHome }, { prepare: true, lookup: existingIdentity() })
    expect(healed.ok).toBe(true)
    expect(healed.quarantined).toEqual([])
    expect(healed.accounts.find(a => a.account === 'bob')).toMatchObject({ prepared: true, markerState: 'complete-healthy' })
    const quarantineAfter = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, unknown>
    }
    expect(quarantineAfter.accounts.bob).toBeUndefined()
    const afterHeal = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(afterHeal.accounts.find(a => a.account === 'bob')).toMatchObject({ fastPath: true })
  })

  it('m-6 半迁移（有 os_uid/身份但无完成标记且账号根 0755、文件未归一）：prepare 修复顶层后 full 归一补写完成标记，不永久锁死', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = 1').run(tmpUid, 'eterna-u1')
    raw.close()
    const aliceRoot = join(tenantRoot, 'alice')
    makeTree(aliceRoot)
    chmodSync(aliceRoot, 0o755)

    const prep = await mod.runMigration({ DSH_HOME: dshHome }, { prepare: true, lookup: existingIdentity() })
    expect(prep.ok).toBe(true)
    expect(prep.quarantined).toEqual([])
    expect(prep.accounts[0]).toMatchObject({ prepared: true })
    expect(prep.accounts[0]?.quarantined).toBeUndefined()
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
    expect(existsSync(join(dshHome, 'access', 'isolation-migrate-state.json'))).toBe(false)

    const full = await mod.runMigration({ DSH_HOME: dshHome }, { lookup: existingIdentity() })
    expect(full.ok).toBe(true)
    expect(full.quarantined).toEqual([])
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o644)
    expect(lstatSync(join(aliceRoot, 'sub')).mode & 0o777).toBe(0o755)
    const state = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-migrate-state.json'), 'utf8')) as {
      accounts: Record<string, { uid: number; gid: number }>
    }
    expect(state.accounts.alice).toMatchObject({ uid: tmpUid, gid: tmpGid })
    expect(dbOsRows(dbPath)[0]).toMatchObject({ os_uid: tmpUid, os_user: 'eterna-u1' })
  })

  it('m-12 完成标记写入失败：非致命 WARNING、退出 0、保留已提交权限/os_uid 并清理临时文件', async () => {
    const cliHome = join(dir, 'marker-fail-home')
    const cliDb = join(cliHome, 'access', 'users.db')
    createUsersDb(cliDb, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(cliHome, 'workspaces', 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'x')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)
    // 把完成标记路径做成目录，使 renameSync 失败
    const statePath = join(cliHome, 'access', 'isolation-migrate-state.json')
    mkdirSync(statePath)
    const fakeBin = join(dir, 'fake-getent-marker')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(
      join(fakeBin, 'getent'),
      `#!/bin/sh\nif [ "$1" = "passwd" ] && [ "$2" = "eterna-u1" ]; then printf 'eterna-u1:x:${String(tmpUid)}:${String(tmpGid)}::/nonexistent:/bin/sh\\n'; exit 0; fi\nexit 2\n`,
      { mode: 0o755 },
    )
    chmodSync(join(fakeBin, 'getent'), 0o755)
    const env = { ...process.env, DSH_HOME: cliHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
    Reflect.deleteProperty(env, 'ETERNA_DEGRADED_MODE')
    const cli = spawnSync(process.execPath, [migrateScriptPath], { encoding: 'utf8', env })
    expect(cli.status, cli.stderr + cli.stdout).toBe(0)
    const parsed = JSON.parse(cli.stdout) as MigrationStats
    expect(parsed).toMatchObject({ ok: true, fatal: false, prepare: false, errors: [], quarantined: [] })
    expect(parsed.warnings.join('\n')).toContain('写迁移完成标记失败')
    expect(parsed.warnings.join('\n')).toContain('已提交的权限/属主/os_uid 修改保留')
    expect(cli.stderr).toContain('[migrate-isolation] WARNING 写迁移完成标记失败')
    // 已提交的权限/属主/os_uid 修改保留
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, '.tmp')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o644)
    expect(dbOsRows(cliDb)[0]).toMatchObject({ os_uid: tmpUid, os_user: 'eterna-u1' })
    expect(lstatSync(statePath).isDirectory()).toBe(true)
    expect(readdirSync(join(cliHome, 'access')).filter(name => name.includes('.tmp-'))).toEqual([])
  })

  it('CLI：--dry-run 输出 JSON 并退出 0；未知参数退出 2；隔离/致命错误摘要写 stderr 且退出码分级', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const env = { ...process.env, DSH_HOME: dshHome }
    Reflect.deleteProperty(env, 'ETERNA_DEGRADED_MODE')
    const ok = spawnSync(process.execPath, [migrateScriptPath, '--dry-run'], { encoding: 'utf8', env })
    expect(ok.status).toBe(0)
    const parsed = JSON.parse(ok.stdout) as MigrationStats
    expect(parsed).toMatchObject({ ok: true, dryRun: true })
    const bad = spawnSync(process.execPath, [migrateScriptPath, '--bogus'], { encoding: 'utf8', env })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('未知参数')

    // m-13：运行期错误同步进 stderr（含账号/路径/errno，不含凭据）
    const badDb = new DatabaseSync(dbPath)
    badDb.prepare('INSERT INTO users (id, account, nickname, password_hash, role) VALUES (?, ?, ?, ?, ?)')
      .run(2, 'bad!name', 'bad', 'hash', 'user')
    badDb.close()
    const quarantined = spawnSync(process.execPath, [migrateScriptPath, '--dry-run'], { encoding: 'utf8', env })
    expect(quarantined.status).toBe(0)
    expect(quarantined.stderr).toContain('[migrate-isolation] QUARANTINE bad!name：非法账号名')
    // dry-run 不写隔离名单
    expect(existsSync(join(dshHome, 'access', 'isolation-quarantine.json'))).toBe(false)

    // 致命错误（users 表不存在）退出 1，stderr 用 ERROR 前缀
    const fatalHome = join(dir, 'fatal-home')
    mkdirSync(join(fatalHome, 'access'), { recursive: true })
    const emptyDb = new DatabaseSync(join(fatalHome, 'access', 'users.db'))
    emptyDb.exec('CREATE TABLE other (id INTEGER PRIMARY KEY)')
    emptyDb.close()
    const fatal = spawnSync(process.execPath, [migrateScriptPath], {
      encoding: 'utf8',
      env: { ...env, DSH_HOME: fatalHome },
    })
    expect(fatal.status).toBe(1)
    expect(fatal.stderr).toContain('[migrate-isolation] ERROR')
    expect(fatal.stderr).toContain('no such table: users')
  })
  it('M-2：ETERNA_MIGRATE_WORKSPACE_PERMS=0 走 fd 遍历，中间目录替换为 symlink 时不触碰根外目标', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    const innerDir = join(aliceRoot, 'inner')
    mkdirSync(innerDir, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    const notes = join(aliceRoot, 'notes.txt')
    writeFileSync(notes, 'x', { mode: 0o666 })
    chmodSync(notes, 0o666)
    const innerSecret = join(innerDir, 'secret.txt')
    writeFileSync(innerSecret, 's', { mode: 0o600 })
    chmodSync(innerSecret, 0o600)
    const outsideDir = join(dir, 'outside-optout-dir')
    mkdirSync(outsideDir, { mode: 0o777 })
    chmodSync(outsideDir, 0o777)
    const outsideSecret = join(outsideDir, 'secret.txt')
    writeFileSync(outsideSecret, 'outside', { mode: 0o666 })
    chmodSync(outsideSecret, 0o666)

    const fakeUid = tmpUid + 1000
    const fakeGid = tmpGid + 2000
    const chowns: string[] = []
    const chmods: string[] = []
    // 规范化 tenantRoot 后句柄路径为 realpath（macOS /var → /private/var）。
    const aliceCanonical = realpathSync(aliceRoot)
    const innerCanonical = join(aliceCanonical, 'inner')
    const notesCanonical = join(aliceCanonical, 'notes.txt')
    const innerSecretCanonical = join(innerCanonical, 'secret.txt')
    const outsideCanonical = realpathSync(outsideDir)
    const outsideSecretCanonical = join(outsideCanonical, 'secret.txt')
    let swapped = false
    const stats = await mod.runMigration(
      { DSH_HOME: dshHome, ETERNA_MIGRATE_WORKSPACE_PERMS: '0' },
      {
        lookup: name => ({ uid: fakeUid, gid: fakeGid, user: name }),
        beforeOpen: (event, path) => {
          if (!swapped && event === 'open-child' && path === innerCanonical) {
            swapped = true
            renameSync(innerDir, `${innerDir}-real`)
            symlinkSync(outsideDir, innerDir)
          }
        },
        fchown: (_fd, _uid, _gid, path) => { chowns.push(path) },
        fchmod: (_fd, _mode, path) => { chmods.push(path) },
      },
    )
    expect(swapped).toBe(true)
    expect(stats.ok).toBe(true)
    expect(stats.errors).toEqual([])
    const alice = stats.accounts[0] as AccountStats
    expect(alice.errors).toEqual([])
    expect(alice.permissions).toEqual({ skippedByEnv: true })
    expect(chmods).toContain(aliceCanonical)
    expect(chmods).not.toContain(outsideCanonical)
    expect(chmods).not.toContain(outsideSecretCanonical)
    expect(chowns).toContain(aliceCanonical)
    expect(chowns).toContain(notesCanonical)
    expect(chowns).not.toContain(outsideCanonical)
    expect(chowns).not.toContain(outsideSecretCanonical)
    expect(chowns).not.toContain(innerSecretCanonical)
    // 根外目标与实际目录模式/内容不被触碰。
    expect(lstatSync(outsideDir).mode & 0o777).toBe(0o777)
    expect(lstatSync(outsideSecret).mode & 0o777).toBe(0o666)
    expect(lstatSync(join(innerDir, 'secret.txt')).isSymbolicLink()).toBe(false)
    expect(lstatSync(join(`${innerDir}-real`, 'secret.txt')).mode & 0o777).toBe(0o600)
  })

  it('--dry-run 带 OS 身份：预置错误模式/属主报告将变更但不调用 fchmod/fchown、不改文件与 DB', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    const aliceRoot = join(tenantRoot, 'alice')
    const tmpDir = join(aliceRoot, '.tmp')
    const subDir = join(aliceRoot, 'sub')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    const notes = join(aliceRoot, 'notes.txt')
    const nested = join(subDir, 'nested.txt')
    writeFileSync(notes, 'x', { mode: 0o666 })
    writeFileSync(nested, 'n', { mode: 0o600 })
    chmodSync(aliceRoot, 0o755)
    chmodSync(tmpDir, 0o755)
    chmodSync(subDir, 0o700)
    chmodSync(notes, 0o666)
    chmodSync(nested, 0o600)
    const fakeUid = tmpUid + 1000
    const fakeGid = tmpGid + 2000
    const lookup = (name: string): LookupResult => ({ uid: fakeUid, gid: fakeGid, user: name })
    const calls: string[] = []
    const hooks = {
      lookup,
      fchmod: (_fd: number, _mode: number, path: string): void => { calls.push(`chmod:${path}`) },
      fchown: (_fd: number, _uid: number, _gid: number, path: string): void => { calls.push(`chown:${path}`) },
    }
    const stats = await mod.runMigration({ DSH_HOME: dshHome }, { ...hooks, dryRun: true })
    expect(stats.ok).toBe(true)
    expect(stats.errors).toEqual([])
    const alice = stats.accounts[0] as AccountStats
    expect(alice).toMatchObject({
      osUserAction: 'existing',
      osUser: 'eterna-u1',
      uid: fakeUid,
      gid: fakeGid,
      osUidUpdated: true,
      errors: [],
    })
    expect(alice.permissions?.changed).toBeGreaterThan(0)
    expect(alice.chown?.changed).toBeGreaterThan(0)
    expect(alice.chown?.errors).toEqual([])
    expect(calls).toEqual([])
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o755)
    expect(lstatSync(tmpDir).mode & 0o777).toBe(0o755)
    expect(lstatSync(subDir).mode & 0o777).toBe(0o700)
    expect(lstatSync(notes).mode & 0o777).toBe(0o666)
    expect(lstatSync(nested).mode & 0o777).toBe(0o600)
    expect(dbColumns(dbPath)).not.toContain('os_uid')
    expect(existsSync(join(dshHome, 'access', 'isolation-migrate-state.json'))).toBe(false)
    expect(existsSync(join(dshHome, 'access', 'isolation-quarantine.json'))).toBe(false)

    // opt-out --dry-run 同样带身份：报告 rootMode/tmpMode 将变更但不落盘。
    const optOutCalls: string[] = []
    const optOut = await mod.runMigration(
      { DSH_HOME: dshHome, ETERNA_MIGRATE_WORKSPACE_PERMS: '0' },
      {
        dryRun: true,
        lookup,
        fchmod: (_fd, _mode, path) => { optOutCalls.push(`chmod:${path}`) },
        fchown: (_fd, _uid, _gid, path) => { optOutCalls.push(`chown:${path}`) },
      },
    )
    expect(optOut.ok).toBe(true)
    const aliceOptOut = optOut.accounts[0] as AccountStats
    expect(aliceOptOut.rootMode).toEqual({ desired: '0700', changed: true })
    expect(aliceOptOut.tmpMode).toEqual({ desired: '0700', changed: true })
    expect(aliceOptOut.chown?.changed).toBeGreaterThan(0)
    expect(aliceOptOut.permissions).toEqual({ skippedByEnv: true })
    expect(optOutCalls).toEqual([])
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o755)
    expect(lstatSync(tmpDir).mode & 0o777).toBe(0o755)
    expect(lstatSync(notes).mode & 0o777).toBe(0o666)
    expect(dbColumns(dbPath)).not.toContain('os_uid')
  })

  // ── B1：持久卷身份重建与就绪（第三号裁定 §4） ──
  const captureStderr = async <T>(fn: () => Promise<T>): Promise<{ value: T; output: string }> => {
    const chunks: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk: string | Uint8Array, ..._rest: unknown[]): boolean => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }
    try {
      const value = await fn()
      return { value, output: chunks.join('') }
    } finally {
      process.stderr.write = original
    }
  }

  it('B1 身份重建 restored：OS 用户缺失时按持久 uid:gid 显式创建（禁 -o）、回读校验、写回标记并记录日志', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8801, 8801, 'eterna-u1')
    raw.close()
    let groupCreated = false
    let userCreated = false
    const calls: Array<{ file: string; args: string[] }> = []
    const chowns: Array<{ uid: number; gid: number; path: string }> = []
    const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: (name: string): LookupResult | undefined =>
        userCreated && name === 'eterna-u1' ? { uid: 8801, gid: 8801, user: name } : undefined,
      lookupByUid: () => undefined,
      lookupGroupByName: (name: string) => (groupCreated ? { gid: 8801, group: name } : undefined),
      lookupGroupByGid: () => undefined,
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        if (file === 'groupadd') groupCreated = true
        if (file === 'useradd') userCreated = true
        return { status: 0 }
      },
      fchown: (_fd: number, uid: number, gid: number, path: string) => { chowns.push({ uid, gid, path }) },
    }))
    const home = join(tenantRoot, 'alice')
    expect(calls).toEqual([
      { file: 'groupadd', args: ['-g', '8801', 'eterna-u1'] },
      { file: 'useradd', args: ['-r', '-M', '-u', '8801', '-g', '8801', '-d', home, '-s', '/bin/bash', 'eterna-u1'] },
    ])
    for (const call of calls) {
      expect(call.args).not.toContain('-o')
      expect(call.args).not.toContain('--non-unique')
    }
    expect(chowns.some(item => item.uid === 8801 && item.gid === 8801)).toBe(true)
    expect(stats).toMatchObject({ ok: true, ready: true, fatal: false, fatalErrors: [], identityErrors: [], errors: [], quarantined: [] })
    const alice = stats.accounts[0] as AccountStats
    expect(alice).toMatchObject({
      account: 'alice',
      identity: 'restored',
      osUserAction: 'restored',
      osUser: 'eterna-u1',
      uid: 8801,
      gid: 8801,
      osUidUpdated: false,
      errors: [],
    })
    expect(alice.quarantined).toBeUndefined()
    expect(dbOsRows(dbPath)).toEqual([
      { id: 1, account: 'alice', os_uid: 8801, os_gid: 8801, os_user: 'eterna-u1' },
    ])
    const marker = JSON.parse(readFileSync(join(dshHome, 'access', 'isolation-migrate-state.json'), 'utf8')) as {
      accounts: Record<string, { uid: number; gid: number }>
    }
    expect(marker.accounts.alice).toMatchObject({ uid: 8801, gid: 8801 })
    expect(lstatSync(home).mode & 0o777).toBe(0o700)
    expect(output).toMatch(/\[migrate-isolation\] 账号 alice identity=restored osUser=eterna-u1 uid=8801 gid=8801/u)
    expect(output).not.toMatch(/password|secret|token/iu)
  })

  it('B1 新账号 created：分配后立即写回 os_uid/os_gid/os_user，日志记录 identity=created', async () => {
    createUsersDb(dbPath, [{ id: 4, account: 'dave' }], true)
    let created = false
    const calls: Array<{ file: string; args: string[] }> = []
    const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: (name: string): LookupResult | undefined =>
        created && name === 'eterna-u4' ? { uid: tmpUid, gid: tmpGid, user: name } : undefined,
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        if (file === 'useradd') created = true
        return { status: 0 }
      },
      fchown: () => {},
    }))
    expect(calls).toEqual([
      { file: 'useradd', args: ['-r', '-M', '-d', join(tenantRoot, 'dave'), '-s', '/bin/bash', 'eterna-u4'] },
    ])
    expect(stats.ready).toBe(true)
    expect(stats.accounts[0]).toMatchObject({
      identity: 'created',
      osUserAction: 'created',
      osUser: 'eterna-u4',
      uid: tmpUid,
      gid: tmpGid,
      osUidUpdated: true,
    })
    expect(dbOsRows(dbPath)).toEqual([
      { id: 4, account: 'dave', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u4' },
    ])
    expect(output).toMatch(new RegExp(`账号 dave identity=created osUser=eterna-u4 uid=${tmpUid} gid=${tmpGid}`, 'u'))
  })

  it('B1 os_gid 回填：标记 gid（标记 uid==os_uid）→ 磁盘账号根 gid（属主 uid==os_uid）→ uid，并写回 DB', async () => {
    // ① 标记 gid：已有 marker 且健康，os_gid 为空；prepare 走 marker 快速路径并回填 os_gid。
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    {
      const raw = new DatabaseSync(dbPath)
      raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = 1').run(tmpUid, 'eterna-u1')
      raw.close()
      const aliceRoot = join(tenantRoot, 'alice')
      mkdirSync(join(aliceRoot, '.tmp'), { recursive: true, mode: 0o700 })
      chmodSync(aliceRoot, 0o700)
      chmodSync(join(aliceRoot, '.tmp'), 0o700)
      writeFileSync(join(dshHome, 'access', 'isolation-migrate-state.json'), JSON.stringify({
        version: 1,
        tenantRoot,
        permNormalize: true,
        accounts: { alice: { version: 1, tenantRoot, account: 'alice', uid: tmpUid, gid: tmpGid } },
      }))
      const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
        prepare: true,
        lookup: existingIdentity(),
      }))
      expect(stats).toMatchObject({ ok: true, ready: true, identityErrors: [] })
      expect(stats.accounts[0]).toMatchObject({
        identity: 'existing',
        osUser: 'eterna-u1',
        uid: tmpUid,
        gid: tmpGid,
        osUidUpdated: true,
        prepared: true,
        markerState: 'complete-healthy',
      })
      expect(dbOsRows(dbPath)).toEqual([
        { id: 1, account: 'alice', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u1' },
      ])
      expect(output).toContain('source=marker')
    }

    // ② 磁盘账号根 gid：无 marker，属主 uid == os_uid；prepare 回填 root-owner。
    rmSync(dshHome, { recursive: true, force: true })
    mkdirSync(join(dshHome, 'access'), { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
    createUsersDb(dbPath, [{ id: 2, account: 'bob' }], true)
    {
      const raw = new DatabaseSync(dbPath)
      raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = 2').run(tmpUid, 'eterna-u2')
      raw.close()
      const bobRoot = join(tenantRoot, 'bob')
      mkdirSync(bobRoot, { recursive: true, mode: 0o700 })
      chmodSync(bobRoot, 0o700)
      const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
        prepare: true,
        lookup: existingIdentity(),
      }))
      expect(stats).toMatchObject({ ok: true, ready: true, identityErrors: [] })
      expect(stats.accounts[0]).toMatchObject({
        identity: 'existing',
        uid: tmpUid,
        gid: tmpGid,
        osUidUpdated: true,
      })
      expect(dbOsRows(dbPath)).toEqual([
        { id: 2, account: 'bob', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u2' },
      ])
      expect(output).toContain('source=root-owner')
    }

    // ③ uid 回退：无 marker、账号根缺失；os_gid 回填为 uid。
    rmSync(dshHome, { recursive: true, force: true })
    mkdirSync(join(dshHome, 'access'), { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
    createUsersDb(dbPath, [{ id: 3, account: 'carol' }], true)
    {
      const raw = new DatabaseSync(dbPath)
      raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = 3').run(tmpUid, 'eterna-u3')
      raw.close()
      const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
        prepare: true,
        lookup: (name: string): LookupResult => ({ uid: tmpUid, gid: tmpUid, user: name }),
        fchown: () => {},
      }))
      expect(stats).toMatchObject({ ok: true, ready: true, identityErrors: [] })
      expect(stats.accounts[0]).toMatchObject({
        identity: 'existing',
        uid: tmpUid,
        gid: tmpUid,
        osUidUpdated: true,
      })
      expect(dbOsRows(dbPath)).toEqual([
        { id: 3, account: 'carol', os_uid: tmpUid, os_gid: tmpUid, os_user: 'eterna-u3' },
      ])
      expect(output).toContain('source=uid')
    }
  })

  it('B1 遗留 DB（os_uid 为空）存在完成标记：从标记恢复持久身份并写回三列', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(join(aliceRoot, '.tmp'), { recursive: true, mode: 0o700 })
    chmodSync(aliceRoot, 0o700)
    chmodSync(join(aliceRoot, '.tmp'), 0o700)
    writeFileSync(join(dshHome, 'access', 'isolation-migrate-state.json'), JSON.stringify({
      version: 1,
      tenantRoot,
      permNormalize: true,
      accounts: { alice: { version: 1, tenantRoot, account: 'alice', uid: tmpUid, gid: tmpGid } },
    }))
    const { value: stats } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
      prepare: true,
      lookup: existingIdentity(),
    }))
    expect(stats).toMatchObject({ ok: true, ready: true, identityErrors: [] })
    expect(stats.accounts[0]).toMatchObject({
      identity: 'existing',
      osUser: 'eterna-u1',
      uid: tmpUid,
      gid: tmpGid,
      osUidUpdated: true,
    })
    expect(dbOsRows(dbPath)).toEqual([
      { id: 1, account: 'alice', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u1' },
    ])
  })

  it('B1 --dry-run：持久身份存在但 OS 用户缺失只报告 would-restore，不调用 exec/不改 DB/不建目录', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8810, 8810, 'eterna-u1')
    raw.close()
    const calls: Array<{ file: string; args: string[] }> = []
    const stats = await mod.runMigration({ DSH_HOME: dshHome }, {
      dryRun: true,
      lookup: () => undefined,
      lookupByUid: () => undefined,
      lookupGroupByName: () => undefined,
      lookupGroupByGid: () => undefined,
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        return { status: 0 }
      },
      fchown: () => {},
    })
    expect(calls).toEqual([])
    expect(stats.ok).toBe(true)
    expect(stats.accounts[0]).toMatchObject({ identity: 'would-restore', osUser: 'eterna-u1', uid: 8810, gid: 8810 })
    expect(dbOsRows(dbPath)).toEqual([
      { id: 1, account: 'alice', os_uid: 8810, os_gid: 8810, os_user: 'eterna-u1' },
    ])
    expect(existsSync(join(tenantRoot, 'alice'))).toBe(false)
    expect(existsSync(join(dshHome, 'access', 'isolation-migrate-state.json'))).toBe(false)
  })

  it('B1 冲突 fail-loud：同名用户 uid/gid 与持久身份不一致 → identityErrors/fatal/ready=false，不改号不 chown，其他账号不受影响', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }, { id: 2, account: 'bob' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8810, 8810, 'eterna-u1')
    raw.close()
    const chowns: Array<{ uid: number; gid: number; path: string }> = []
    const calls: Array<{ file: string; args: string[] }> = []
    const { value: stats, output } = await captureStderr(() => mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: (name: string): LookupResult | undefined => {
        if (name === 'eterna-u1') return { uid: 1000, gid: 8810, user: name }
        if (name === 'eterna-u2') return { uid: tmpUid, gid: tmpGid, user: name }
        return undefined
      },
      lookupByUid: () => undefined,
      lookupGroupByName: () => undefined,
      lookupGroupByGid: () => undefined,
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        return { status: 0 }
      },
      fchown: (_fd: number, uid: number, gid: number, path: string) => { chowns.push({ uid, gid, path }) },
    }))
    expect(calls).toEqual([])
    expect(chowns.filter(item => item.path.startsWith(join(tenantRoot, 'alice')))).toEqual([])
    expect(stats).toMatchObject({ ok: false, ready: false, fatal: true })
    expect(stats.identityErrors).toHaveLength(1)
    expect(stats.identityErrors[0]).toContain('alice：')
    expect(stats.identityErrors[0]).toContain('OS 用户 eterna-u1 与持久身份不一致（磁盘 uid=1000 gid=8810，持久 uid=8810 gid=8810）')
    expect(stats.identityErrors[0]).toContain('不改号、不 chown、不自动修复')
    expect(stats.fatalErrors).toEqual(stats.identityErrors)
    expect(stats.quarantined).toEqual(['alice'])
    // 未被冲突影响的 bob 照常处理并写回新身份，alice 的持久行保持原值不被改写。
    expect(stats.accounts.find(a => a.account === 'alice')).toMatchObject({
      identityError: true,
      quarantined: true,
      uid: 8810,
      gid: 8810,
    })
    expect(stats.accounts.find(a => a.account === 'bob')).toMatchObject({
      identity: 'existing',
      osUserAction: 'existing',
      uid: tmpUid,
      gid: tmpGid,
    })
    expect(stats.accounts.find(a => a.account === 'bob')?.quarantined).toBeUndefined()
    expect(dbOsRows(dbPath)).toEqual([
      { id: 1, account: 'alice', os_uid: 8810, os_gid: 8810, os_user: 'eterna-u1' },
      { id: 2, account: 'bob', os_uid: tmpUid, os_gid: tmpGid, os_user: 'eterna-u2' },
    ])
    expect(output).toMatch(/\[migrate-isolation\] 账号 bob identity=existing/u)
    expect(output).not.toMatch(/账号 alice identity=/u)
  })

  it('B1 重建冲突 fail-loud：持久 uid 被其他用户占用 / 持久 gid 被其他组占用 → 不调用 groupadd/useradd、不 chown', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8811, 8811, 'eterna-u1')
    raw.close()
    const calls: Array<{ file: string; args: string[] }> = []
    const chowns: unknown[] = []
    const uidOccupied = await mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: () => undefined,
      lookupByUid: () => ({ uid: 8811, gid: 8811, user: 'gateone' }),
      lookupGroupByName: () => undefined,
      lookupGroupByGid: () => undefined,
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        return { status: 0 }
      },
      fchown: () => { chowns.push(1) },
    })
    expect(calls).toEqual([])
    expect(chowns).toEqual([])
    expect(uidOccupied).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
    expect(uidOccupied.identityErrors[0]).toContain('持久 uid 8811 已被用户 gateone 占用')
    expect(uidOccupied.identityErrors[0]).toContain('不改号、不 chown、不自动修复')
    expect(dbOsRows(dbPath)[0]).toEqual({ id: 1, account: 'alice', os_uid: 8811, os_gid: 8811, os_user: 'eterna-u1' })

    const gidOccupied = await mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: () => undefined,
      lookupByUid: () => undefined,
      lookupGroupByName: () => undefined,
      lookupGroupByGid: () => ({ gid: 8811, group: 'gateone' }),
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        return { status: 0 }
      },
      fchown: () => { chowns.push(1) },
    })
    expect(calls).toEqual([])
    expect(chowns).toEqual([])
    expect(gidOccupied).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
    expect(gidOccupied.identityErrors[0]).toContain('持久 gid 8811 已被组 gateone 占用')
    expect(gidOccupied.identityErrors[0]).toContain('不改号、不 chown、不自动修复')
  })

  it('B1 漂移 fail-loud：磁盘账号根属主 uid/gid 与持久身份不一致 → 不改权限/不 chown/不改号，DB 与标记保持', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8812, 8812, 'eterna-u1')
    raw.close()
    const aliceRoot = join(tenantRoot, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    chmodSync(aliceRoot, 0o755)
    writeFileSync(join(aliceRoot, 'notes.txt'), 'keep')
    chmodSync(join(aliceRoot, 'notes.txt'), 0o666)
    const chowns: unknown[] = []
    const calls: Array<{ file: string; args: string[] }> = []
    const stats = await mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: () => ({ uid: 8812, gid: 8812, user: 'eterna-u1' }),
      exec: (file: string, args: string[]) => {
        calls.push({ file, args })
        return { status: 0 }
      },
      fchown: () => { chowns.push(1) },
    })
    expect(calls).toEqual([])
    expect(chowns).toEqual([])
    expect(stats).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
    expect(stats.identityErrors[0]).toContain('磁盘账号根属主与持久身份不一致')
    expect(stats.identityErrors[0]).toContain('不改号、不 chown、不自动修复')
    expect(lstatSync(aliceRoot).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(aliceRoot, 'notes.txt')).mode & 0o777).toBe(0o666)
    expect(existsSync(join(aliceRoot, '.tmp'))).toBe(false)
    expect(dbOsRows(dbPath)[0]).toEqual({ id: 1, account: 'alice', os_uid: 8812, os_gid: 8812, os_user: 'eterna-u1' })
  })

  it('B1 标记与持久身份不一致 / 持久身份字段非法或不完整 → identityErrors/fatal', async () => {
    // 标记 uid/gid 与 users.db 持久身份不一致
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8813, 8813, 'eterna-u1')
    raw.close()
    const markerPath = join(dshHome, 'access', 'isolation-migrate-state.json')
    writeFileSync(markerPath, JSON.stringify({
      version: 1,
      tenantRoot,
      permNormalize: true,
      accounts: { alice: { version: 1, tenantRoot, account: 'alice', uid: 1111, gid: 1111 } },
    }))
    const markerMismatch = await mod.runMigration({ DSH_HOME: dshHome }, {
      lookup: () => ({ uid: 8813, gid: 8813, user: 'eterna-u1' }),
      fchown: () => {},
    })
    expect(markerMismatch).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
    expect(markerMismatch.identityErrors[0]).toContain('迁移完成标记与持久身份不一致')
    expect(markerMismatch.identityErrors[0]).toContain('不改号、不 chown、不自动修复')
    expect((JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: { alice: { uid: number } } }).accounts.alice.uid).toBe(1111)

    // 非法 os_uid / 非法 os_gid / os_user 规则不符 / os_gid 存在但 os_uid 缺失
    const cases: Array<{ set: string; expect: RegExp }> = [
      { set: "os_uid = 0, os_gid = 8814, os_user = 'eterna-u1'", expect: /users\.os_uid 非法/u },
      { set: "os_uid = 8814, os_gid = 0, os_user = 'eterna-u1'", expect: /users\.os_gid 非法/u },
      { set: "os_uid = 8814, os_gid = 8814, os_user = 'eterna-u9'", expect: /users\.os_user 与账号规则不一致/u },
      { set: "os_uid = NULL, os_gid = 8814, os_user = 'eterna-u1'", expect: /users\.os_gid 存在但 users\.os_uid 缺失/u },
    ]
    for (const item of cases) {
      rmSync(dshHome, { recursive: true, force: true })
      mkdirSync(join(dshHome, 'access'), { recursive: true })
      mkdirSync(tenantRoot, { recursive: true })
      createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
      const db = new DatabaseSync(dbPath)
      db.exec(`UPDATE users SET ${item.set} WHERE id = 1`)
      db.close()
      const result = await mod.runMigration({ DSH_HOME: dshHome }, {
        lookup: () => undefined,
        fchown: () => {},
      })
      expect(result, item.set).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
      expect(result.identityErrors[0], item.set).toMatch(item.expect)
      const row = dbOsRows(dbPath)[0]
      expect(row?.os_user, item.set).toBe(item.set.includes("'eterna-u9'") ? 'eterna-u9' : 'eterna-u1')
    }
  })

  it('B1 CLI：身份冲突退出码非 0（ok/fatal/ready 与 stderr ERROR），--prepare 同样 fail-loud', async () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }], true)
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = 1').run(8815, 8815, 'eterna-u1')
    raw.close()
    const fakeBin = join(dir, 'fake-bin-b1')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(
      join(fakeBin, 'getent'),
      '#!/bin/sh\nif [ "$1" = "passwd" ] && [ "$2" = "eterna-u1" ]; then printf \'eterna-u1:x:1000:8815::/nonexistent:/bin/sh\\n\'; exit 0; fi\nit 2\n',
      { mode: 0o755 },
    )
    chmodSync(join(fakeBin, 'getent'), 0o755)
    const env = { ...process.env, DSH_HOME: dshHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
    Reflect.deleteProperty(env, 'ETERNA_DEGRADED_MODE')
    for (const flag of ['--dry-run', '--prepare']) {
      const cli = spawnSync(process.execPath, [migrateScriptPath, flag], { encoding: 'utf8', env })
      expect(cli.status, `${flag}: ${cli.stderr}${cli.stdout}`).toBe(1)
      const parsed = JSON.parse(cli.stdout) as MigrationStats
      expect(parsed).toMatchObject({ ok: false, ready: false, fatal: true, quarantined: ['alice'] })
      expect(parsed.identityErrors.length).toBeGreaterThan(0)
      expect(parsed.identityErrors[0]).toContain('OS 用户 eterna-u1 与持久身份不一致')
      expect(cli.stderr).toContain('[migrate-isolation] ERROR')
      expect(cli.stderr).toContain('不改号、不 chown、不自动修复')
    }
  })

})

describe('UserStore OS 身份列（V-ISO-10）', () => {
  let dir: string
  let dbPath: string
  let store: UserStore | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-store-os-'))
    dbPath = join(dir, 'users.db')
    store = undefined
  })

  afterEach(() => {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('users.id AUTOINCREMENT：删除后编号不复用', () => {
    store = new UserStore(dbPath)
    const admin = store.createUserWithSuffix({ account: 'root', password: 'password8', role: 'admin' }).user
    const user = store.createUserWithSuffix({ account: 'carol', password: 'password8' }).user
    expect(user.id).toBeGreaterThan(admin.id)
    store.deleteUser(user.id, admin.id)
    const next = store.createUserWithSuffix({ account: 'dave', password: 'password8' }).user
    expect(next.id).toBeGreaterThan(user.id)
    expect(next.id).not.toBe(user.id)
  })

  it('setOsIdentity/getOsIdentity：校验、幂等写回、跨重启保留、坏行返回 undefined', () => {
    store = new UserStore(dbPath)
    const user = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user
    expect(store.getOsIdentity(user.id)).toBeUndefined()
    expect(store.getOsIdentity(99999)).toBeUndefined()
    store.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1001, gid: 1001 })
    expect(store.getOsIdentity(user.id)).toEqual({ uid: 1001, gid: 1001, osUser: 'eterna-u1' })
    store.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1001, gid: 1001 })
    expect(store.getOsIdentity(user.id)).toEqual({ uid: 1001, gid: 1001, osUser: 'eterna-u1' })
    store.setOsIdentity(user.id, { osUser: 'eterna-u2', uid: 1002, gid: 2002 })
    expect(store.getOsIdentity(user.id)).toEqual({ uid: 1002, gid: 2002, osUser: 'eterna-u2' })

    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 0, gid: 1001 }) }).toThrow(/非法 uid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: -3, gid: 1001 }) }).toThrow(/非法 uid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1.5, gid: 1001 }) }).toThrow(/非法 uid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1001, gid: 0 }) }).toThrow(/非法 gid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1001, gid: -2 }) }).toThrow(/非法 gid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: 'eterna-u1', uid: 1001, gid: undefined as unknown as number }) }).toThrow(/非法 gid/u)
    expect(() => { store?.setOsIdentity(user.id, { osUser: '', uid: 1001, gid: 1001 }) }).toThrow(/非法 osUser/u)
    expect(() => { store?.setOsIdentity(99999, { osUser: 'eterna-u99999', uid: 1001, gid: 1001 }) }).toThrow()
    expect(() => { store?.setOsIdentity(user.id, null as unknown as { osUser: string; uid: number; gid: number }) }).toThrow(/参数非法/u)

    store.close()
    store = new UserStore(dbPath)
    expect(store.getOsIdentity(user.id)).toEqual({ uid: 1002, gid: 2002, osUser: 'eterna-u2' })
    store.close()
    store = undefined

    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?').run(0, '', user.id)
    raw.close()
    store = new UserStore(dbPath)
    expect(store.getOsIdentity(user.id)).toBeUndefined()
  })

  it('存量库迁移：无 os 列旧表补列且既有行可写回身份', () => {
    createUsersDb(dbPath, [{ id: 1, account: 'alice' }])
    expect(dbColumns(dbPath)).not.toContain('os_uid')
    store = new UserStore(dbPath)
    expect(dbColumns(dbPath)).toEqual(expect.arrayContaining(['os_uid', 'os_gid', 'os_user']))
    expect(store.getOsIdentity(1)).toBeUndefined()
    store.setOsIdentity(1, { osUser: 'eterna-u1', uid: 1001, gid: 1001 })
    expect(store.getOsIdentity(1)).toEqual({ uid: 1001, gid: 1001, osUser: 'eterna-u1' })
    expect(store.getUserById(1)?.account).toBe('alice')
  })

  it('角色 CHECK 重建保留 os_uid/os_user 列与既有取值', () => {
    const raw = new DatabaseSync(dbPath)
    raw.exec(`CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL UNIQUE,
      nickname TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL CHECK(role IN ('admin','user')),
      avatar BLOB,
      avatar_mime TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      os_uid INTEGER,
      os_user TEXT
    )`)
    raw.prepare(
      'INSERT INTO users (id, account, nickname, password_hash, role, os_uid, os_user) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(1, 'root', 'root', 'hash', 'admin', 1234, 'eterna-u1')
    raw.close()

    store = new UserStore(dbPath)
    expect(store.getOsIdentity(1)).toEqual({ uid: 1234, osUser: 'eterna-u1' })
    const approver = store.createUserWithSuffix({ account: 'approver1', password: 'password8', role: 'approver' }).user
    expect(approver.id).toBe(2)
    expect(dbColumns(dbPath)).toEqual(expect.arrayContaining(['os_uid', 'os_gid', 'os_user']))
  })
})
