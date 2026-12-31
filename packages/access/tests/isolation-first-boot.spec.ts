/**
 * A/C 连续回归（开发 84 m-6 / 评审第四轮 A/B-5）：
 * 真实 UserStore + 真实 runMigration（--prepare / full）+ 真实 bootstrapIsolation + 真实
 * runIsolationSelfcheck（DI 假 exec/stat，无 root 依赖）+ 真实 provisionTenantWorkspace +
 * 真实 handleAccessRequest 登录链（403/200 与 Set-Cookie）。
 *
 * 覆盖：
 * 1. root 非降级空库首启：entry 迁移跳过（users.db 不存在）→ seed admin → 插件 bootstrap 将
 *    未开通且根不存在的账号判为“待开通”（不隔离/不降级/不建身份）→ 首次登录 200 + 开通
 *    账号根/.tmp 0700/属主/os_uid/工作区/审计 → 重启 prepare/full 写完成标记 → 再次登录 200；
 * 2. 完成标记存在的健康实例：账号根权限被改（0755）→ 重启 prepare/full 均隔离该账号且不
 *    自动修复、其他账号正常、全实例不降级、被隔离账号登录 403 其他 200；人工修复 0700 后
 *    prepare 清隔离并可恢复登录；
 * 3. 半迁移（有 os_uid/身份但无完成标记）：prepare 修顶层 → full 归一补写标记，不永久锁死；
 *    标记存在但 OS 身份缺失：fail-closed 按账号隔离（登录 403），身份恢复后 prepare 清隔离。
 */
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import { isAccountQuarantined, loadQuarantine, quarantineFilePath } from '../src/isolation-quarantine.ts'
import { runIsolationSelfcheck, type IsolationSelfcheckDeps, type StatLike } from '../src/isolation-selfcheck.ts'
import { bootstrapIsolation } from '../src/isolation-wiring.ts'
import { provisionTenantWorkspace } from '../src/plugin.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const migrateScriptPath = join(repoRoot, 'scripts/migrate-isolation.mjs')
const MIGRATION_STATE_FILE = 'isolation-migrate-state.json'
const LAUNCHER = '/fake/landlock-run'
const WORLD = '/fake-world-writable'
const MARKER = 'eterna-selfcheck'
const PASSWORD = 'password8'

const tmpUid = (() => {
  const uid = process.getuid?.() ?? 1001
  return uid > 0 ? uid : 1001
})()
const tmpGid = (() => {
  const gid = process.getgid?.() ?? 1001
  return gid > 0 ? gid : 1001
})()

interface LookupResult {
  uid: number
  gid: number
  user: string
}

interface MigrateAccountStats {
  account: string
  prepared?: boolean
  markerState?: string
  markerDrift?: boolean
  fastPath?: boolean
  quarantined?: boolean
  uid?: number
  gid?: number
  errors: string[]
  rootMode?: { desired: string; changed: boolean }
}

interface MigrationStats {
  ok: boolean
  ready: boolean
  fatal: boolean
  skipped: boolean
  reason?: string
  prepare: boolean
  tenantRoot?: string
  warnings: string[]
  errors: string[]
  fatalErrors: string[]
  identityErrors: string[]
  quarantined: string[]
  accounts: MigrateAccountStats[]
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
      fchown?: (fd: number, uid: number, gid: number, path: string) => void
    },
  ) => Promise<MigrationStats>
}

async function loadMigrateModule(): Promise<MigrateModule> {
  const loaded: unknown = await import(pathToFileURL(migrateScriptPath).href)
  return loaded as MigrateModule
}

function existingIdentity(name: string): LookupResult {
  return { uid: tmpUid, gid: tmpGid, user: name }
}

function fakeLookup(name: string): LookupResult {
  return existingIdentity(name)
}

function statLike(overrides: Partial<StatLike> = {}): StatLike {
  return {
    uid: tmpUid,
    gid: tmpGid,
    mode: 0o755,
    isDirectory: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  }
}

/** 假自检 exec：id -u 回传 chains 里的 --reuid；world/账号 B 写入被拒；读取一律拒绝。 */
function fakeSelfcheckExec(): (file: string, args: string[]) => { status: number | null; stdout?: string; stderr?: string } {
  return (file: string, args: string[]): { status: number | null; stdout?: string; stderr?: string } => {
    void file
    const cmd = args[args.length - 1] ?? ''
    if (cmd === 'id -u') {
      const reuid = args[0]?.match(/^--reuid=(\d+)$/u)?.[1] ?? String(tmpUid)
      return { status: 0, stdout: `${reuid}\n` }
    }
    if (cmd.startsWith('ls -A ')) return { status: 2, stderr: 'ls: Permission denied' }
    if (cmd.startsWith('cat ')) return { status: 1, stderr: 'cat: Permission denied' }
    if (cmd.startsWith('touch ')) {
      if (cmd.includes(WORLD) || cmd.includes('/bob')) return { status: 1, stderr: 'touch: Permission denied' }
      return { status: 0 }
    }
    if (cmd.startsWith('printf ')) return { status: 0, stdout: MARKER }
    return { status: 0 }
  }
}

function realModeStat(path: string): StatLike {
  try {
    const actual = lstatSync(path)
    return {
      uid: tmpUid,
      gid: tmpGid,
      mode: actual.mode,
      isDirectory: () => actual.isDirectory(),
      isSymbolicLink: () => actual.isSymbolicLink(),
    }
  } catch {
    return statLike()
  }
}

function selfcheckDeps(dir: string, tenantRoot: string, protectedDir: string): IsolationSelfcheckDeps {
  return {
    env: {},
    tenantRoot,
    dshHome: dir,
    launcher: LAUNCHER,
    protectedDir,
    worldWritablePath: WORLD,
    exists: (path: string): boolean =>
      path === LAUNCHER || path === WORLD || path === protectedDir || existsSync(path),
    lookup: (): { uid: number; gid: number } => ({ uid: tmpUid, gid: tmpGid }),
    chown: (): void => {},
    stat: (): StatLike => statLike(),
    lstat: (path: string): StatLike => realModeStat(path),
    exec: fakeSelfcheckExec(),
  }
}

function fakeReflect(): { get: (key: string, strict?: boolean) => unknown } {
  return {
    get: (key: string): unknown => {
      if (key === 'workspaceController') {
        return {
          create: (request: unknown): unknown => {
            const path = (request as { path: string }).path
            return { workspace: { workspaceId: `w-${path}`, path }, created: true }
          },
        }
      }
      if (key === 'sessionController') {
        return {
          create: (request: unknown): unknown => ({
            sessionId: `s-${(request as { workspaceId: string }).workspaceId}`,
          }),
        }
      }
      return undefined
    },
  }
}

function request(overrides: Partial<AccessRequest>): AccessRequest {
  return {
    method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
    host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
  }
}

function cookieOf(reply: AccessReply): string | undefined {
  return reply.headers.find(([name]) => name === 'set-cookie')?.[1]
}

function postLogin(deps: AccessDeps, account: string, password: string): AccessReply {
  return handleAccessRequest(deps, request({
    method: 'POST',
    pathname: '/login',
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify({ account, password })),
  }))
}

function makeLoginDeps(
  store: UserStore,
  accessDir: string,
  tenantRoot: string,
  auditEvents: AccessAuditEvent[],
): { deps: AccessDeps; flush: () => Promise<void> } {
  let pending: Promise<void> = Promise.resolve()
  const audit = (event: AccessAuditEvent): void => { auditEvents.push(event) }
  const deps: AccessDeps = {
    store,
    session: new SessionService(Buffer.from('test-secret-test-secret-test-s')),
    loginWindow: new SlidingWindow(100, 60_000, () => 1_000_000),
    globalWindow: new SlidingWindow(100, 60_000, () => 1_000_000),
    audit,
    bridgeHome: () => 'http://app.local/?token=test',
    dataDir: accessDir,
    isAccountQuarantined: account => isAccountQuarantined(accessDir, account),
    provisionWorkspace: (user) => {
      pending = provisionTenantWorkspace({
        store,
        reflect: fakeReflect(),
        tenantRoot,
        audit,
        ensureOsIdentity: (target) => {
          const osUser = `eterna-u${String(target.id)}`
          store.setOsIdentity(target.id, { osUser, uid: tmpUid, gid: tmpGid })
          return { uid: tmpUid, gid: tmpGid, osUser }
        },
      }, user)
      return pending
    },
  }
  return { deps, flush: async () => { await pending } }
}

interface BootFixture {
  degraded: boolean
  immediate: boolean
  error?: string
  env: Record<string, string | undefined>
  log: string[]
  errorLog: string[]
  audit: AccessAuditEvent[]
  selfcheckAccounts: string[][]
}

function bootPlugin(
  store: UserStore,
  accessDir: string,
  tenantRoot: string,
  dir: string,
  protectedDir: string,
): BootFixture {
  const env: Record<string, string | undefined> = {}
  const log: string[] = []
  const errorLog: string[] = []
  const audit: AccessAuditEvent[] = []
  const selfcheckAccounts: string[][] = []
  const base = selfcheckDeps(dir, tenantRoot, protectedDir)
  const runSelfcheck = (deps: IsolationSelfcheckDeps): ReturnType<typeof runIsolationSelfcheck> => {
    selfcheckAccounts.push((deps.accounts ?? []).map(a => a.account ?? ''))
    return runIsolationSelfcheck(deps)
  }
  const result = bootstrapIsolation({
    env,
    tenantRoot,
    canManageOsIdentities: () => true,
    listUsers: () => store.listUsers(),
    hasProvisionedWorkspace: userId => store.ownsAnyWorkspace(userId),
    ensureOsIdentity: (userId) => {
      const osUser = `eterna-u${String(userId)}`
      store.setOsIdentity(userId, { osUser, uid: tmpUid, gid: tmpGid })
      return { uid: tmpUid, gid: tmpGid, osUser }
    },
    runSelfcheck,
    selfcheckDeps: base,
    isQuarantined: account => isAccountQuarantined(accessDir, account),
    quarantineAccount: (account, reason): void => {
      const file = loadQuarantine(accessDir)
      file.accounts[account] = { reason, at: new Date().toISOString() }
      mkdirSync(accessDir, { recursive: true, mode: 0o700 })
      writeFileSync(quarantineFilePath(accessDir), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    },
    audit: event => audit.push(event),
    log: { log: message => log.push(message), error: message => errorLog.push(message) },
  })
  return {
    degraded: result.degraded,
    immediate: result.immediate,
    ...(result.immediate ? {} : (result.error !== undefined ? { error: result.error } : {})),
    env,
    log,
    errorLog,
    audit,
    selfcheckAccounts,
  }
}

function migrateEnv(dshHome: string, tenantRoot: string, accessDir: string): Record<string, string | undefined> {
  return {
    DSH_HOME: dshHome,
    ETERNA_TENANT_ROOT: tenantRoot,
    ETERNA_ACCESS_DIR: accessDir,
    ETERNA_DEGRADED_MODE: '0',
  }
}

const ENV_KEYS = [
  'ETERNA_DEGRADED_MODE', 'ETERNA_ALLOW_FULL_ACCESS', 'ETERNA_TENANT_ROOT', 'ETERNA_ACCESS_DIR', 'DSH_HOME',
] as const

describe('A/C 首启、漂移与半迁移连续回归', () => {
  let mod: MigrateModule
  let dir: string
  let accessDir: string
  let tenantRoot: string
  let dbPath: string
  let markerPath: string
  let protectedDir: string
  let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>
  let consoleErrorSpy: MockInstance<typeof console.error>

  beforeEach(async () => {
    mod = await loadMigrateModule()
    savedEnv = {}
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      Reflect.deleteProperty(process.env, key)
    }
    dir = mkdtempSync(join(tmpdir(), 'eterna-first-boot-'))
    accessDir = join(dir, 'access')
    tenantRoot = join(dir, 'workspaces')
    dbPath = join(accessDir, 'users.db')
    markerPath = join(accessDir, MIGRATION_STATE_FILE)
    protectedDir = join(dir, 'protected-root-0700')
    mkdirSync(accessDir, { recursive: true, mode: 0o700 })
    mkdirSync(tenantRoot, { recursive: true })
    mkdirSync(protectedDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(protectedDir, 'probe'), MARKER, { mode: 0o600 })
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = savedEnv[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('A：root 非降级空库首启 → 首次登录 200 开通 → 重启 prepare/full 写标记 → 再次登录 200', async () => {
    const env = migrateEnv(dir, tenantRoot, accessDir)
    // entry 先于插件运行：users.db 尚不存在 → 跳过
    const firstEntry = await mod.runMigration(env, { lookup: fakeLookup })
    expect(firstEntry).toMatchObject({ ok: true, skipped: true, reason: 'users.db 不存在' })

    // 插件创建 DB 并 seed 管理员
    const store = new UserStore(dbPath)
    try {
      expect(store.seedAdmin('admin', PASSWORD)).toBe(true)
      const admin = store.listUsers().find(user => user.account === 'admin')
      expect(admin).toBeDefined()
      const adminId = admin!.id
      const adminRoot = join(tenantRoot, 'admin')
      expect(existsSync(adminRoot)).toBe(false)
      expect(store.getOsIdentity(adminId)).toBeUndefined()
      expect(store.ownsAnyWorkspace(adminId)).toBe(false)

      // 启动门禁：合法待开通账号不隔离/不降级/不补建 OS 身份/不纳入自检候选
      const boot1 = bootPlugin(store, accessDir, tenantRoot, dir, protectedDir)
      expect(boot1).toMatchObject({ degraded: false, immediate: false })
      expect(boot1.env['ETERNA_DEGRADED_MODE']).toBeUndefined()
      expect(boot1.selfcheckAccounts).toEqual([[]])
      expect(boot1.log.join('\n')).toContain('admin 尚未开通工作区')
      expect(boot1.audit.at(-1)).toMatchObject({
        kind: 'access.isolation.selfcheck',
        ok: true,
        detail: { ok: true, pendingAccounts: ['admin'] },
      })
      expect(boot1.audit.at(-1)?.detail?.quarantinedAccounts).toBeUndefined()
      expect(isAccountQuarantined(accessDir, 'admin')).toBe(false)
      expect(loadQuarantine(accessDir).accounts).toEqual({})
      expect(store.getOsIdentity(adminId)).toBeUndefined()
      expect(existsSync(adminRoot)).toBe(false)

      // 首次登录：200 + Set-Cookie；异步开通账号根/.tmp/OS 身份/工作区/审计
      const auditEvents: AccessAuditEvent[] = []
      const { deps, flush } = makeLoginDeps(store, accessDir, tenantRoot, auditEvents)
      const reply = postLogin(deps, 'admin', PASSWORD)
      expect(reply.status).toBe(200)
      expect(cookieOf(reply)).toContain('HttpOnly')
      expect(JSON.parse(reply.body as string)).toMatchObject({ ok: true })
      await flush()

      expect(store.getOsIdentity(adminId)).toEqual({ uid: tmpUid, gid: tmpGid, osUser: `eterna-u${String(adminId)}` })
      expect(store.ownsAnyWorkspace(adminId)).toBe(true)
      expect(existsSync(adminRoot)).toBe(true)
      const rootStat = statSync(adminRoot)
      expect(rootStat.mode & 0o777).toBe(0o700)
      expect(rootStat.uid).toBe(tmpUid)
      expect(rootStat.gid).toBe(tmpGid)
      const tmpStat = statSync(join(adminRoot, '.tmp'))
      expect(tmpStat.mode & 0o777).toBe(0o700)
      expect(tmpStat.isDirectory()).toBe(true)
      expect(auditEvents.some(e => e.kind === 'access.login' && e.ok === true && e.account === 'admin')).toBe(true)
      expect(auditEvents.some(e => e.kind === 'access.tenant'
        && e.detail?.action === 'workspace.provision'
        && e.detail?.path === adminRoot)).toBe(true)
      expect(isAccountQuarantined(accessDir, 'admin')).toBe(false)
    } finally {
      store.close()
    }

    // 重启：entry prepare → full 写完成标记；插件 bootstrap 复用健康账号；再次登录 200
    const prepare = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
    expect(prepare.ok).toBe(true)
    expect(prepare.quarantined).toEqual([])
    expect(existsSync(markerPath)).toBe(false)
    const full = await mod.runMigration(env, { lookup: fakeLookup })
    expect(full.ok).toBe(true)
    expect(full.quarantined).toEqual([])
    expect(existsSync(markerPath)).toBe(true)

    const store2 = new UserStore(dbPath)
    try {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
        accounts: Record<string, { uid: number; gid: number; account: string; tenantRoot: string }>
      }
      const admin = store2.listUsers().find(user => user.account === 'admin')
      expect(admin).toBeDefined()
      expect(marker.accounts['admin']).toMatchObject({
        account: 'admin', uid: tmpUid, gid: tmpGid, tenantRoot,
      })

      const boot2 = bootPlugin(store2, accessDir, tenantRoot, dir, protectedDir)
      expect(boot2).toMatchObject({ degraded: false, immediate: false })
      expect(boot2.selfcheckAccounts).toEqual([['admin']])
      expect(boot2.log.join('\n')).not.toContain('尚未开通工作区')
      expect(boot2.audit.at(-1)).toMatchObject({ kind: 'access.isolation.selfcheck', ok: true })
      expect(isAccountQuarantined(accessDir, 'admin')).toBe(false)

      const auditEvents2: AccessAuditEvent[] = []
      const { deps, flush } = makeLoginDeps(store2, accessDir, tenantRoot, auditEvents2)
      const reply2 = postLogin(deps, 'admin', PASSWORD)
      expect(reply2.status).toBe(200)
      expect(cookieOf(reply2)).toContain('HttpOnly')
      await flush()
      expect(auditEvents2.some(e => e.kind === 'access.login' && e.ok === true && e.account === 'admin')).toBe(true)
    } finally {
      store2.close()
    }
  })

  it('C-1：完成标记后账号根漂移 0755 → 重启仅隔离该账号（403），其他账号 200；修复后可恢复', async () => {
    const env = migrateEnv(dir, tenantRoot, accessDir)
    const store = new UserStore(dbPath)
    store.createUserWithSuffix({ account: 'alice', password: PASSWORD })
    store.createUserWithSuffix({ account: 'bob', password: PASSWORD })
    store.close()

    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    for (const root of [aliceRoot, bobRoot]) {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'notes.txt'), 'hello\n')
      chmodSync(join(root, 'notes.txt'), 0o666)
    }

    const prepare0 = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
    expect(prepare0.ok).toBe(true)
    expect(prepare0.quarantined).toEqual([])
    const full0 = await mod.runMigration(env, { lookup: fakeLookup })
    expect(full0.ok).toBe(true)
    expect(full0.quarantined).toEqual([])
    const initialMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(Object.keys(initialMarker.accounts).sort()).toEqual(['alice', 'bob'])

    const store1 = new UserStore(dbPath)
    try {
      // 初始健康实例：根已落盘但尚未开通工作区 → 非待开通，照常校验通过
      const healthyBoot = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(healthyBoot).toMatchObject({ degraded: false, immediate: false })
      expect(healthyBoot.log.join('\n')).not.toContain('尚未开通工作区')
      expect(healthyBoot.selfcheckAccounts).toEqual([['alice', 'bob']])
      expect(healthyBoot.audit.at(-1)).toMatchObject({ kind: 'access.isolation.selfcheck', ok: true })

      const auditEvents: AccessAuditEvent[] = []
      const { deps, flush } = makeLoginDeps(store1, accessDir, tenantRoot, auditEvents)
      expect(postLogin(deps, 'alice', PASSWORD).status).toBe(200)
      await flush()
      expect(postLogin(deps, 'bob', PASSWORD).status).toBe(200)
      await flush()

      // 账号根漂移：bob 根被改为 0755
      chmodSync(bobRoot, 0o755)
      const driftPrepare = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
      expect(driftPrepare.ok).toBe(true)
      expect(driftPrepare.fatal).toBe(false)
      expect(driftPrepare.quarantined).toEqual(['bob'])
      const bobDrift = driftPrepare.accounts.find(a => a.account === 'bob')
      const alicePrepare = driftPrepare.accounts.find(a => a.account === 'alice')
      expect(bobDrift).toMatchObject({ quarantined: true, markerDrift: true })
      expect(bobDrift?.markerState).toBeUndefined()
      expect(bobDrift?.errors.join('\n')).toContain('迁移完成标记已存在但账号根/.tmp 异常')
      expect(bobDrift?.errors.join('\n')).toContain('不自动修复')
      expect(alicePrepare).toMatchObject({ prepared: true, markerState: 'complete-healthy' })
      expect(alicePrepare?.quarantined).toBeUndefined()
      // 不自动修复、保留完成标记
      expect(statSync(bobRoot).mode & 0o777).toBe(0o755)
      const markerAfterPrepare = JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: Record<string, unknown> }
      expect(Object.keys(markerAfterPrepare.accounts).sort()).toEqual(['alice', 'bob'])

      const driftFull = await mod.runMigration(env, { lookup: fakeLookup })
      expect(driftFull.ok).toBe(true)
      expect(driftFull.quarantined).toEqual(['bob'])
      expect(driftFull.accounts.find(a => a.account === 'bob')?.markerDrift).toBe(true)
      expect(statSync(bobRoot).mode & 0o777).toBe(0o755)
      const quarantine = loadQuarantine(accessDir)
      expect(Object.keys(quarantine.accounts)).toEqual(['bob'])
      expect(quarantine.accounts['bob']?.reason).toContain('迁移完成标记已存在但账号根/.tmp 异常')

      // 重启插件门禁：全实例不降级，bob 被隔离跳过，alice 正常
      const driftBoot = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(driftBoot).toMatchObject({ degraded: false, immediate: false })
      expect(driftBoot.env['ETERNA_DEGRADED_MODE']).toBeUndefined()
      expect(driftBoot.log.join('\n')).toContain('跳过已隔离账号 bob')
      expect(driftBoot.selfcheckAccounts).toEqual([['alice']])
      expect(driftBoot.audit.at(-1)).toMatchObject({ kind: 'access.isolation.selfcheck', ok: true })

      // 登录链：bob 403（不签发 cookie、审计 quarantined），alice 200 + Set-Cookie
      const auditEvents2: AccessAuditEvent[] = []
      const { deps: deps2, flush: flush2 } = makeLoginDeps(store1, accessDir, tenantRoot, auditEvents2)
      const bobReply = postLogin(deps2, 'bob', PASSWORD)
      expect(bobReply.status).toBe(403)
      expect(JSON.parse(bobReply.body as string)).toEqual({ error: '账号已被隔离，请联系管理员处理' })
      expect(cookieOf(bobReply)).toContain('Max-Age=0')
      expect(auditEvents2.some(e => e.kind === 'access.login' && e.account === 'bob' && e.ok === false
        && e.detail?.reason === 'quarantined')).toBe(true)
      await flush2()
      const aliceReply = postLogin(deps2, 'alice', PASSWORD)
      expect(aliceReply.status).toBe(200)
      expect(cookieOf(aliceReply)).toContain('HttpOnly')
      await flush2()

      // 人工修复权限为 0700 → prepare 确认健康并清除隔离 → bob 恢复登录 200（标记保留）
      chmodSync(bobRoot, 0o700)
      const repairPrepare = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
      expect(repairPrepare.ok).toBe(true)
      expect(repairPrepare.quarantined).toEqual([])
      const repairedBob = repairPrepare.accounts.find(a => a.account === 'bob')
      expect(repairedBob).toMatchObject({ prepared: true, markerState: 'complete-healthy' })
      expect(repairedBob?.markerDrift).toBeUndefined()
      expect(loadQuarantine(accessDir).accounts).toEqual({})
      const markerAfterRepair = JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: Record<string, unknown> }
      expect(Object.keys(markerAfterRepair.accounts).sort()).toEqual(['alice', 'bob'])

      const recoveredBoot = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(recoveredBoot).toMatchObject({ degraded: false, immediate: false })
      expect(recoveredBoot.log.join('\n')).not.toContain('跳过已隔离账号 bob')
      expect(recoveredBoot.selfcheckAccounts).toEqual([['alice', 'bob']])

      const auditEvents3: AccessAuditEvent[] = []
      const { deps: deps3, flush: flush3 } = makeLoginDeps(store1, accessDir, tenantRoot, auditEvents3)
      const recoveredReply = postLogin(deps3, 'bob', PASSWORD)
      expect(recoveredReply.status).toBe(200)
      expect(cookieOf(recoveredReply)).toContain('HttpOnly')
      await flush3()
    } finally {
      store1.close()
    }
  })

  it('C-2：半迁移（有 os_uid/身份但无标记/根 0755）可恢复；标记存在但 OS 身份缺失 fail-closed 后可恢复', async () => {
    const env = migrateEnv(dir, tenantRoot, accessDir)
    const store = new UserStore(dbPath)
    const alice = store.createUserWithSuffix({ account: 'alice', password: PASSWORD }).user
    const bob = store.createUserWithSuffix({ account: 'bob', password: PASSWORD }).user
    // 模拟半迁移：已写 os_uid/os_user（OS 身份存在），但无完成标记，账号根 0755、文件权限未归一
    store.setOsIdentity(alice.id, { osUser: `eterna-u${String(alice.id)}`, uid: tmpUid, gid: tmpGid })
    store.setOsIdentity(bob.id, { osUser: `eterna-u${String(bob.id)}`, uid: tmpUid, gid: tmpGid })
    store.close()
    for (const account of ['alice', 'bob']) {
      const root = join(tenantRoot, account)
      mkdirSync(root, { recursive: true })
      chmodSync(root, 0o755)
      writeFileSync(join(root, 'notes.txt'), 'half\n')
      chmodSync(join(root, 'notes.txt'), 0o666)
    }

    const prepare = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
    expect(prepare.ok).toBe(true)
    expect(prepare.quarantined).toEqual([])
    expect(existsSync(markerPath)).toBe(false)
    for (const account of ['alice', 'bob']) {
      const root = join(tenantRoot, account)
      expect(statSync(root).mode & 0o777).toBe(0o700)
      // prepare 不做全树归一
      expect(statSync(join(root, 'notes.txt')).mode & 0o777).toBe(0o666)
      expect(prepare.accounts.find(a => a.account === account)).toMatchObject({ prepared: true })
      expect(prepare.accounts.find(a => a.account === account)?.quarantined).toBeUndefined()
    }

    const full = await mod.runMigration(env, { lookup: fakeLookup })
    expect(full.ok).toBe(true)
    expect(full.quarantined).toEqual([])
    for (const account of ['alice', 'bob']) {
      const root = join(tenantRoot, account)
      expect(statSync(root).mode & 0o777).toBe(0o700)
      expect(statSync(join(root, 'notes.txt')).mode & 0o777).toBe(0o644)
    }
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(Object.keys(marker.accounts).sort()).toEqual(['alice', 'bob'])

    const store1 = new UserStore(dbPath)
    try {
      const bootHealthy = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(bootHealthy).toMatchObject({ degraded: false, immediate: false })
      expect(bootHealthy.selfcheckAccounts).toEqual([['alice', 'bob']])
      const auditEvents: AccessAuditEvent[] = []
      const { deps, flush } = makeLoginDeps(store1, accessDir, tenantRoot, auditEvents)
      expect(postLogin(deps, 'alice', PASSWORD).status).toBe(200)
      await flush()
      expect(postLogin(deps, 'bob', PASSWORD).status).toBe(200)
      await flush()

      // B1：标记存在但 bob 的 OS 身份缺失（如 /etc/passwd 丢失）→ 按持久 uid:gid 显式重建并回读，
      // 不改号、不复用随机分配；marker 保留，恢复后不是隔离。
      const bobOsUser = `eterna-u${String(bob.id)}`
      let bobRestored = false
      let bobGroupCreated = false
      const bobExec: Array<{ cmd: string; args: string[] }> = []
      const missingIdentityLookup = (name: string): LookupResult | undefined => {
        if (name === bobOsUser) return bobRestored ? { uid: tmpUid, gid: tmpGid, user: name } : undefined
        return fakeLookup(name)
      }
      const restoreExec = (cmd: string, args: string[]): { status: number | null; stderr?: string } => {
        bobExec.push({ cmd, args })
        if (cmd === 'groupadd') {
          expect(args).toEqual(['-g', String(tmpGid), bobOsUser])
          bobGroupCreated = true
          return { status: 0 }
        }
        if (cmd === 'useradd') {
          expect(args).toEqual(['-r', '-M', '-u', String(tmpUid), '-g', String(tmpGid), '-d', join(tenantRoot, 'bob'), '-s', '/bin/bash', bobOsUser])
          expect(args).not.toContain('-o')
          expect(args).not.toContain('--non-unique')
          bobRestored = true
          return { status: 0 }
        }
        return { status: 0 }
      }
      const restorePrepare = await mod.runMigration(env, {
        prepare: true,
        lookup: missingIdentityLookup,
        exec: restoreExec,
        lookupByUid: () => undefined,
        lookupGroupByName: name => (name === bobOsUser && bobGroupCreated ? { gid: tmpGid, group: name } : undefined),
        lookupGroupByGid: () => undefined,
      })
      expect(restorePrepare.ok).toBe(true)
      expect(restorePrepare.fatal).toBe(false)
      expect(restorePrepare.identityErrors).toEqual([])
      expect(restorePrepare.quarantined).toEqual([])
      expect(restorePrepare.accounts.find(a => a.account === 'bob')).toMatchObject({
        prepared: true,
        markerState: 'complete-healthy',
        identity: 'restored',
        osUser: bobOsUser,
        uid: tmpUid,
        gid: tmpGid,
      })
      expect(restorePrepare.accounts.find(a => a.account === 'alice')).toMatchObject({ markerState: 'complete-healthy' })
      expect(bobExec.map(c => c.cmd)).toEqual(['groupadd', 'useradd'])
      expect(Object.keys((JSON.parse(readFileSync(markerPath, 'utf8')) as { accounts: Record<string, unknown> }).accounts).sort())
        .toEqual(['alice', 'bob'])
      expect(isAccountQuarantined(accessDir, 'bob')).toBe(false)
      const restoredBoot = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(restoredBoot).toMatchObject({ degraded: false, immediate: false })
      expect(restoredBoot.selfcheckAccounts).toEqual([['alice', 'bob']])

      // 同名用户已存在但 uid/gid 与持久身份不一致 → 身份完整性失败（fatal/非 0/隔离/不改号），
      // 其他账号仍正常；alice 不因 bob 冲突被改号。
      const aliceRootBefore = statSync(join(tenantRoot, 'alice'))
      const bobRootBefore = statSync(join(tenantRoot, 'bob'))
      const conflictLookup = (name: string): LookupResult | undefined =>
        (name === bobOsUser ? { uid: tmpUid + 7, gid: tmpGid + 9, user: name } : fakeLookup(name))
      const conflictPrepare = await mod.runMigration(env, { prepare: true, lookup: conflictLookup })
      expect(conflictPrepare.ok).toBe(false)
      expect(conflictPrepare.fatal).toBe(true)
      expect(conflictPrepare.ready).toBe(false)
      expect(conflictPrepare.identityErrors.join('\n')).toContain('与持久身份不一致')
      expect(conflictPrepare.quarantined).toEqual(['bob'])
      expect(conflictPrepare.accounts.find(a => a.account === 'alice')).toMatchObject({ markerState: 'complete-healthy' })
      expect(conflictPrepare.accounts.find(a => a.account === 'bob')?.errors.join('\n')).toContain('不改号')
      expect(statSync(join(tenantRoot, 'alice')).uid).toBe(aliceRootBefore.uid)
      expect(statSync(join(tenantRoot, 'bob')).uid).toBe(bobRootBefore.uid)
      expect(statSync(join(tenantRoot, 'bob')).mode & 0o777).toBe(0o700)
      expect(isAccountQuarantined(accessDir, 'bob')).toBe(true)

      const failBoot = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(failBoot).toMatchObject({ degraded: false, immediate: false })
      expect(failBoot.log.join('\n')).toContain('跳过已隔离账号 bob')
      expect(failBoot.selfcheckAccounts).toEqual([['alice']])
      const failAudit: AccessAuditEvent[] = []
      const { deps: failDeps, flush: failFlush } = makeLoginDeps(store1, accessDir, tenantRoot, failAudit)
      const bobDenied = postLogin(failDeps, 'bob', PASSWORD)
      expect(bobDenied.status).toBe(403)
      expect(cookieOf(bobDenied)).toContain('Max-Age=0')
      await failFlush()
      expect(postLogin(failDeps, 'alice', PASSWORD).status).toBe(200)
      await failFlush()

      // 冲突消除（同名用户恢复与持久身份一致）→ prepare 确认健康清隔离 → bob 可登录
      const recoveredPrepare = await mod.runMigration(env, { prepare: true, lookup: fakeLookup })
      expect(recoveredPrepare.ok).toBe(true)
      expect(recoveredPrepare.ready).toBe(true)
      expect(recoveredPrepare.quarantined).toEqual([])
      expect(recoveredPrepare.accounts.find(a => a.account === 'bob')).toMatchObject({
        prepared: true, markerState: 'complete-healthy', identity: 'existing',
      })
      expect(loadQuarantine(accessDir).accounts).toEqual({})
      const bootRecovered = bootPlugin(store1, accessDir, tenantRoot, dir, protectedDir)
      expect(bootRecovered).toMatchObject({ degraded: false, immediate: false })
      expect(bootRecovered.selfcheckAccounts).toEqual([['alice', 'bob']])
      const recoverAudit: AccessAuditEvent[] = []
      const { deps: recoverDeps, flush: recoverFlush } = makeLoginDeps(store1, accessDir, tenantRoot, recoverAudit)
      const recovered = postLogin(recoverDeps, 'bob', PASSWORD)
      expect(recovered.status).toBe(200)
      expect(cookieOf(recovered)).toContain('HttpOnly')
      await recoverFlush()
    } finally {
      store1.close()
    }
  })
})
