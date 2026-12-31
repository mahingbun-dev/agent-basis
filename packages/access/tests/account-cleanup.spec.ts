/**
 * 隔离③（B3）账号删除清理核心单测：
 * 删除顺序、路径/符号链接守卫、释放钩子先于删除、fs.rm 失败/超时不 userdel、
 * userdel 前置校验（持久 os_uid / users 引用 / passwd uid 占用 / 活动进程）、
 * 降级跳过 userdel、O-ISO-3 保留共享池与全局附件、同名重注册拒绝、绑定校验。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupUser,
  type CleanupDeps,
  type CleanupOsUser,
  type CleanupReport,
  type CleanupRmOptions,
  type CleanupStoreAdapter,
} from '../src/account-cleanup.ts'
import type { CleanupTargetCheck, UserCleanupBinding } from '../src/store.ts'
import { CleanupPendingError, UserStore } from '../src/store.ts'

function accountsOf(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { accounts?: Record<string, unknown> }
  return parsed.accounts ?? {}
}

const ACCOUNT = 'alice'
const USER_ID = 42
const OS_USER = 'eterna-u42'
const OS_UID = 1001
const ADMIN_PASSWORD = 'Test-only-pass-9'

interface Fixture {
  readonly dir: string
  readonly tenantRoot: string
  readonly accessDir: string
  readonly accountDir: string
  readonly store: CleanupStoreAdapter
  readonly storeState: {
    verify: CleanupTargetCheck
    referenced: boolean
    binding: UserCleanupBinding | undefined
    cleared: number[]
    verifyCalls: number
  }
  readonly fake: {
    osUsers: CleanupOsUser[]
    activePids: number[]
    execStatus: number
    execStderr: string
  }
  readonly events: string[]
  readonly execCalls: Array<{ file: string; args: string[] }>
  readonly markerPath: string
  readonly quarantinePath: string
  cleanup: (overrides?: Partial<CleanupDeps>) => Promise<CleanupReport>
  deps: (overrides?: Partial<CleanupDeps>) => CleanupDeps
}

const fixtures: Fixture[] = []

function makeFixture(options: { withDir?: boolean; withMarker?: boolean; withQuarantine?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-account-cleanup-'))
  const tenantRoot = join(dir, 'tenant')
  const accessDir = join(dir, 'access')
  mkdirSync(tenantRoot, { recursive: true })
  mkdirSync(accessDir, { recursive: true })
  const accountDir = join(tenantRoot, ACCOUNT)
  if (options.withDir !== false) {
    mkdirSync(join(accountDir, '.eterna'), { recursive: true })
    writeFileSync(join(accountDir, 'note.txt'), 'x')
    writeFileSync(join(accountDir, '.eterna', 'skills.txt'), 'x')
  }
  const markerPath = join(accessDir, 'isolation-migrate-state.json')
  const quarantinePath = join(accessDir, 'isolation-quarantine.json')
  if (options.withMarker !== false) {
    writeFileSync(markerPath, `${JSON.stringify({
      version: 1,
      tenantRoot,
      permNormalize: true,
      accounts: {
        [ACCOUNT]: {
          account: ACCOUNT,
          uid: OS_UID,
          gid: OS_UID,
          userId: USER_ID,
          osUser: OS_USER,
          tenantRoot,
          version: 1,
        },
      },
    }, null, 2)}\n`)
  }
  if (options.withQuarantine !== false) {
    writeFileSync(quarantinePath, `${JSON.stringify({
      version: 1,
      accounts: {
        [ACCOUNT]: { reason: 'test', at: '2026-01-01T00:00:00.000Z' },
        other: { reason: 'keep', at: '2026-01-01T00:00:00.000Z' },
      },
    }, null, 2)}\n`)
  }

  const events: string[] = []
  const execCalls: Array<{ file: string; args: string[] }> = []
  const fake = {
    osUsers: [] as CleanupOsUser[],
    activePids: [] as number[],
    execStatus: 0,
    execStderr: '',
  }
  const storeState = {
    verify: { ok: true } as CleanupTargetCheck,
    referenced: false,
    binding: undefined as UserCleanupBinding | undefined,
    cleared: [] as number[],
    verifyCalls: 0,
  }
  const store: CleanupStoreAdapter = {
    verifyCleanupTarget: () => {
      storeState.verifyCalls += 1
      return storeState.verify
    },
    osIdentityReferenced: () => storeState.referenced,
    cleanupBindingOf: () => storeState.binding,
    clearCleanupBinding: (id) => {
      storeState.cleared.push(id)
      if (storeState.binding?.id === id) storeState.binding = undefined
    },
  }
  const lookup = (name: string): CleanupOsUser | undefined => fake.osUsers.find(entry => entry.user === name)
  const fakeLstat = (path: string): { isSymbolicLink(): boolean; isDirectory(): boolean; uid: number } => {
    const real = lstatSync(path)
    return { isSymbolicLink: () => real.isSymbolicLink(), isDirectory: () => real.isDirectory(), uid: OS_UID }
  }
  const deps = (overrides: Partial<CleanupDeps> = {}): CleanupDeps => ({
    tenantRoot,
    accessDir,
    env: {},
    degraded: false,
    timeoutMs: 2000,
    store,
    lookup,
    listOsUsers: () => fake.osUsers,
    activeProcesses: () => fake.activePids,
    lstat: fakeLstat,
    exec: (file, args) => {
      execCalls.push({ file, args })
      events.push(`exec:${file}:${args.join(' ')}`)
      return { status: fake.execStatus, stdout: '', stderr: fake.execStderr }
    },
    rm: async (path: string, rmOptions: CleanupRmOptions) => {
      events.push('rm')
      await fsp.rm(path, {
        recursive: rmOptions.recursive,
        force: rmOptions.force,
        maxRetries: rmOptions.maxRetries,
      })
    },
    ...overrides,
  })
  const fixture: Fixture = {
    dir, tenantRoot, accessDir, accountDir, store, storeState, fake, events, execCalls, markerPath, quarantinePath,
    deps,
    cleanup: (overrides = {}) => cleanupUser({ id: USER_ID, account: ACCOUNT }, deps(overrides)),
  }
  fixtures.push(fixture)
  return fixture
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

function withOsUser(fixture: Fixture, uid = OS_UID): void {
  fixture.fake.osUsers.push({ uid, gid: uid, user: OS_USER })
}

describe('cleanupUser 隔离③核心', () => {
  it('正常清理：释放钩子 → fs.rm → userdel → 移除隔离元数据/迁移标记 → 清绑定', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    const order: string[] = []
    const report = await fixture.cleanup({
      close: {
        memory: (account) => { order.push(`memory:${account}`); fixture.events.push('close:memory'); return true },
        knowledge: (account) => { order.push(`knowledge:${account}`); return true },
        board: (account) => { order.push(`board:${account}`); return true },
        tasks: async (account) => { order.push(`tasks:${account}`); fixture.events.push('close:tasks'); return true },
      },
    })
    expect(report).toEqual({
      removed: ['.eterna', 'note.txt'],
      failed: [],
      osUserDeleted: true,
      keptSharedPool: true,
      keptGlobalAttachments: true,
    })
    expect(order).toEqual([
      `memory:${ACCOUNT}`,
      `knowledge:${ACCOUNT}`,
      `board:${ACCOUNT}`,
      `tasks:${ACCOUNT}`,
    ])
    expect(fixture.events.indexOf('close:memory')).toBeLessThan(fixture.events.indexOf('rm'))
    expect(fixture.events.indexOf('close:tasks')).toBeLessThan(fixture.events.indexOf('rm'))
    expect(fixture.events.indexOf('rm')).toBeLessThan(fixture.events.indexOf('exec:userdel:eterna-u42'))
    expect(fixture.execCalls).toEqual([{ file: 'userdel', args: [OS_USER] }])
    expect(existsSync(fixture.accountDir)).toBe(false)
    const marker = JSON.parse(readFileSync(fixture.markerPath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(marker.accounts[ACCOUNT]).toBeUndefined()
    const quarantine = JSON.parse(readFileSync(fixture.quarantinePath, 'utf8')) as { accounts: Record<string, unknown> }
    expect(quarantine.accounts[ACCOUNT]).toBeUndefined()
    expect(quarantine.accounts['other']).toBeDefined()
    expect(fixture.storeState.cleared).toEqual([USER_ID])
    expect(fixture.storeState.binding).toBeUndefined()
    // failed 与报告不泄漏绝对路径
    expect(JSON.stringify(report)).not.toContain(fixture.dir)
  })

  it('目录不存在幂等：仍可完成 userdel 与元数据清理；OS 用户也不存在时直接成功', async () => {
    const fixture = makeFixture({ withDir: false })
    withOsUser(fixture)
    const report = await fixture.cleanup()
    expect(report).toEqual({
      removed: [],
      failed: [],
      osUserDeleted: true,
      keptSharedPool: true,
      keptGlobalAttachments: true,
    })
    expect(fixture.execCalls).toEqual([{ file: 'userdel', args: [OS_USER] }])
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeUndefined()

    const fixture2 = makeFixture({ withDir: false })
    const report2 = await fixture2.cleanup()
    expect(report2).toEqual({
      removed: [],
      failed: [],
      keptSharedPool: true,
      keptGlobalAttachments: true,
    })
    expect(fixture2.execCalls).toEqual([])
    expect(existsSync(fixture2.markerPath)).toBe(true)
    expect(accountsOf(fixture2.markerPath)[ACCOUNT]).toBeUndefined()
  })

  it('非法账号名（../B）拒绝清理，不触碰越界目录/不 userdel', async () => {
    const fixture = makeFixture()
    writeFileSync(join(fixture.dir, 'B'), 'outside')
    const report = await cleanupUser({ id: USER_ID, account: '../B' }, fixture.deps())
    expect(report.failed).toMatchObject([{ reason: 'invalid-account-name' }])
    expect(report.removed).toEqual([])
    expect(report.osUserDeleted).toBeUndefined()
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(join(fixture.dir, 'B'))).toBe(true)
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(JSON.stringify(report)).not.toContain(fixture.tenantRoot)
  })

  it('账号根为符号链接拒绝清理，链接目标保持完好；fs.rm 对目录内符号链接只删链接本身', async () => {
    const fixture = makeFixture({ withDir: false })
    const outside = join(fixture.dir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    symlinkSync(outside, fixture.accountDir)
    withOsUser(fixture)
    const report = await fixture.cleanup()
    expect(report.failed).toMatchObject([{ path: ACCOUNT, reason: 'symlink-root' }])
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    expect(lstatSync(fixture.accountDir).isSymbolicLink()).toBe(true)

    // Node fs.rm(recursive) 语义验证：目录内符号链接只删除链接，不删除目标。
    const container = join(fixture.dir, 'container')
    mkdirSync(container)
    const innerLink = join(container, 'link')
    symlinkSync(outside, innerLink)
    await fsp.rm(container, { recursive: true, force: true })
    expect(existsSync(container)).toBe(false)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })

  it('fs.rm 失败：记录 fs-rm-failed、不 userdel、保留元数据与绑定、不泄漏绝对路径', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    const report = await fixture.cleanup({
      rm: async () => {
        throw new Error(`EIO: rm failed at ${join(fixture.tenantRoot, ACCOUNT)}`)
      },
    })
    expect(report.failed).toHaveLength(1)
    expect(report.failed[0]).toMatchObject({ path: ACCOUNT, reason: 'fs-rm-failed' })
    expect(report.failed[0]?.error).toContain('<path>')
    expect(report.failed[0]?.error).not.toContain(fixture.tenantRoot)
    expect(report.removed).toEqual([])
    expect(report.osUserDeleted).toBe(false)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeDefined()
    expect(accountsOf(fixture.quarantinePath)[ACCOUNT]).toBeDefined()
    expect(fixture.storeState.cleared).toEqual([])
    expect(JSON.stringify(report)).not.toContain(fixture.dir)
  })

  it('fs.rm 超时（ETERNA_ACCOUNT_CLEANUP_TIMEOUT_MS）：记 timeout、不 userdel', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const report = await fixture.cleanup({
      timeoutMs: undefined,
      env: { ETERNA_ACCOUNT_CLEANUP_TIMEOUT_MS: '30' },
      rm: () => new Promise<void>(() => {}),
    })
    expect(report.failed).toMatchObject([{ path: ACCOUNT, reason: 'timeout' }])
    expect(report.osUserDeleted).toBe(false)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.storeState.cleared).toEqual([])
  })

  it('活动对象释放失败：记 failed、不删目录、不 userdel、不做半删', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const report = await fixture.cleanup({
      close: {
        memory: () => true,
        board: () => { throw new Error(`sqlite busy ${fixture.accountDir}`) },
        tasks: () => true,
      },
    })
    expect(report.failed).toMatchObject([{ path: 'board', reason: 'close-failed' }])
    expect(report.failed[0]?.error).toContain('<path>')
    expect(report.failed[0]?.error).not.toContain(fixture.tenantRoot)
    expect(report.removed).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.execCalls).toEqual([])
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeDefined()
    expect(accountsOf(fixture.quarantinePath)[ACCOUNT]).toBeDefined()
  })

  it('活动进程存在：拒绝清理（不删目录、不 userdel）；仅在 userdel 前发现也拒绝 userdel', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const report = await fixture.cleanup({ activeProcesses: () => [1234] })
    expect(report.failed).toMatchObject([{ path: 'process', reason: 'active-process' }])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.execCalls).toEqual([])

    const fixture2 = makeFixture()
    withOsUser(fixture2)
    let calls = 0
    const report2 = await fixture2.cleanup({
      activeProcesses: () => {
        calls += 1
        return calls === 1 ? [] : [5678]
      },
    })
    expect(calls).toBe(2)
    expect(report2.failed).toMatchObject([{ path: 'process', reason: 'active-process' }])
    expect(report2.osUserDeleted).toBe(false)
    expect(fixture2.execCalls).toEqual([])
    expect(existsSync(fixture2.accountDir)).toBe(false)
    // userdel 失败后保留元数据供重试
    expect(accountsOf(fixture2.markerPath)[ACCOUNT]).toBeDefined()
  })

  it('userdel 失败记录为 failed 不抛出；保留标记/隔离名单/绑定，重试成功后再清理', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    fixture.fake.execStatus = 1
    fixture.fake.execStderr = 'userdel: user is currently used by process 99'
    const first = await fixture.cleanup()
    expect(first.failed).toMatchObject([{ path: OS_USER, reason: 'userdel-failed' }])
    expect(first.failed[0]?.error).toContain('userdel')
    expect(first.osUserDeleted).toBe(false)
    expect(existsSync(fixture.accountDir)).toBe(false)
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeDefined()
    expect(accountsOf(fixture.quarantinePath)[ACCOUNT]).toBeDefined()
    expect(fixture.storeState.cleared).toEqual([])
    expect(fixture.storeState.binding).toBeDefined()

    fixture.fake.execStatus = 0
    fixture.fake.execStderr = ''
    const second = await fixture.cleanup()
    expect(second).toEqual({
      removed: [],
      failed: [],
      osUserDeleted: true,
      keptSharedPool: true,
      keptGlobalAttachments: true,
    })
    expect(fixture.execCalls).toHaveLength(2)
    expect(fixture.storeState.cleared).toEqual([USER_ID])
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeUndefined()
  })

  it('降级模式跳过 userdel（仍删除目录与元数据）', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    const report = await fixture.cleanup({ degraded: true })
    expect(report.failed).toEqual([])
    expect(report.removed).toEqual(['.eterna', 'note.txt'])
    expect(report.osUserDeleted).toBe(false)
    expect(report.keptSharedPool).toBe(true)
    expect(report.keptGlobalAttachments).toBe(true)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(false)
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeUndefined()
    expect(fixture.storeState.cleared).toEqual([USER_ID])
  })

  it('O-ISO-3：仅删账号目录，保留共享看板池与全局附件对象', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const sharedPool = join(fixture.tenantRoot, 'board-shared.sqlite3')
    const attachmentsDir = join(fixture.dir, 'attachments', 'v1')
    mkdirSync(attachmentsDir, { recursive: true })
    writeFileSync(sharedPool, 'shared-cards')
    writeFileSync(join(attachmentsDir, 'obj-1'), 'global-attachment')
    writeFileSync(join(fixture.tenantRoot, 'sibling-account-dir'), 'keep')
    const report = await fixture.cleanup()
    expect(report.failed).toEqual([])
    expect(report.keptSharedPool).toBe(true)
    expect(report.keptGlobalAttachments).toBe(true)
    expect(readFileSync(sharedPool, 'utf8')).toBe('shared-cards')
    expect(readFileSync(join(attachmentsDir, 'obj-1'), 'utf8')).toBe('global-attachment')
    expect(existsSync(join(fixture.tenantRoot, 'sibling-account-dir'))).toBe(true)
    expect(existsSync(fixture.accountDir)).toBe(false)
  })

  it('userdel 前置校验：passwd uid 与持久 os_uid 不一致 → 拒绝（不 userdel、不删目录）', async () => {
    const fixture = makeFixture()
    withOsUser(fixture, 2002)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    const report = await fixture.cleanup()
    expect(report.failed).toMatchObject([{ path: OS_USER, reason: 'os-uid-mismatch' }])
    expect(report.osUserDeleted).toBe(false)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(true)
  })

  it('userdel 前置校验：其他账号行引用该 OS 身份 → 删目录后拒绝 userdel 并记 failed', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    fixture.storeState.referenced = true
    const report = await fixture.cleanup()
    expect(report.failed).toMatchObject([{ path: OS_USER, reason: 'os-uid-in-use' }])
    expect(report.osUserDeleted).toBe(false)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(false)
    expect(accountsOf(fixture.markerPath)[ACCOUNT]).toBeDefined()
  })

  it('userdel 前置校验：passwd 中同 uid 被另一系统用户占用 → 拒绝 userdel', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    fixture.fake.osUsers.push({ uid: OS_UID, gid: OS_UID, user: 'eterna-u99' })
    fixture.storeState.binding = { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID }
    const report = await fixture.cleanup()
    expect(report.failed).toMatchObject([{ path: OS_USER, reason: 'os-uid-in-use' }])
    expect(report.osUserDeleted).toBe(false)
    expect(fixture.execCalls).toEqual([])
    expect(existsSync(fixture.accountDir)).toBe(false)
  })

  it('目录属主与预期 uid 不一致 → 拒绝清理', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const report = await fixture.cleanup({
      lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 9999 }),
    })
    expect(report.failed).toMatchObject([{ path: ACCOUNT, reason: 'owner-uid-mismatch' }])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.execCalls).toEqual([])
  })

  it('绑定校验：account/osUser/osUid 不匹配、id=0 带绑定、迁移标记不一致 → binding-mismatch 且不删除', async () => {
    const fixture = makeFixture()
    withOsUser(fixture)
    const badBindings: UserCleanupBinding[] = [
      { id: USER_ID, account: 'bob', osUser: OS_USER, osUid: OS_UID },
      { id: USER_ID, account: ACCOUNT, osUser: 'eterna-u99', osUid: OS_UID },
      { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: 0 },
    ]
    for (const binding of badBindings) {
      const report = await fixture.cleanup({ binding })
      expect(report.failed).toMatchObject([{ path: 'account', reason: 'binding-mismatch' }])
      expect(existsSync(fixture.accountDir)).toBe(true)
      expect(fixture.execCalls).toEqual([])
    }
    const zeroReport = await cleanupUser({ id: 0, account: ACCOUNT }, fixture.deps({
      binding: { id: 1, account: ACCOUNT, osUser: 'eterna-u1', osUid: OS_UID },
    }))
    expect(zeroReport.failed).toMatchObject([{ reason: 'binding-mismatch' }])

    // 迁移标记 userId 不一致（例如旧绑定指向别的账号）。
    writeFileSync(fixture.markerPath, `${JSON.stringify({
      version: 1,
      accounts: { [ACCOUNT]: { userId: 99, uid: OS_UID, osUser: OS_USER, account: ACCOUNT } },
    })}\n`)
    const markerReport = await fixture.cleanup()
    expect(markerReport.failed).toMatchObject([{ path: 'account', reason: 'binding-mismatch' }])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.execCalls).toEqual([])

    // marker.uid 与绑定 os_uid 不一致。
    writeFileSync(fixture.markerPath, `${JSON.stringify({
      version: 1,
      accounts: { [ACCOUNT]: { userId: USER_ID, uid: 3003, osUser: OS_USER, account: ACCOUNT } },
    })}\n`)
    const uidReport = await fixture.cleanup({
      binding: { id: USER_ID, account: ACCOUNT, osUser: OS_USER, osUid: OS_UID },
    })
    expect(uidReport.failed).toMatchObject([{ path: 'account', reason: 'binding-mismatch' }])
    expect(existsSync(fixture.accountDir)).toBe(true)
    expect(fixture.execCalls).toEqual([])
  })

  it('pending_cleanup 持久化与注册阻断：清理失败保留并跨重开生效，成功后清除且同名重注册为新编号/干净目录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-account-pending-'))
    fixtures.push({
      dir,
      tenantRoot: join(dir, 'tenant'),
      accessDir: join(dir, 'access'),
      accountDir: join(dir, 'tenant', ACCOUNT),
      store: {} as CleanupStoreAdapter,
      storeState: {
        verify: { ok: true }, referenced: false, binding: undefined, cleared: [], verifyCalls: 0,
      },
      fake: { osUsers: [], activePids: [], execStatus: 0, execStderr: '' },
      events: [],
      execCalls: [],
      markerPath: join(dir, 'access', 'isolation-migrate-state.json'),
      quarantinePath: join(dir, 'access', 'isolation-quarantine.json'),
      cleanup: () => Promise.resolve({ removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true }),
      deps: () => { throw new Error('unused') },
    })
    const tenantRoot = join(dir, 'tenant')
    const accessDir = join(dir, 'access')
    mkdirSync(tenantRoot, { recursive: true })
    mkdirSync(accessDir, { recursive: true })
    const dbPath = join(accessDir, 'users.db')
    const accountDir = join(tenantRoot, ACCOUNT)
    let store = new UserStore(dbPath)
    try {
      const admin = store.createUserWithSuffix({ account: 'admin', password: ADMIN_PASSWORD, role: 'admin' }).user
      const oldUser = store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }).user
      mkdirSync(accountDir, { recursive: true })
      writeFileSync(join(accountDir, 'old.txt'), 'old')
      const raw = new DatabaseSync(dbPath)
      try {
        raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
          .run(OS_UID, `eterna-u${oldUser.id}`, oldUser.id)
      } finally {
        raw.close()
      }
      const binding = store.deleteUser(oldUser.id, admin.id)
      expect(binding).toEqual({
        id: oldUser.id, account: ACCOUNT, osUser: `eterna-u${oldUser.id}`, osUid: OS_UID,
      })
      expect(store.pendingCleanupOf(oldUser.id, ACCOUNT)).toEqual(binding)
      expect(store.pendingCleanupByAccount(ACCOUNT)).toMatchObject({ ...binding })
      expect(typeof store.pendingCleanupByAccount(ACCOUNT)?.createdAt).toBe('number')
      expect(store.listPendingCleanups()).toHaveLength(1)
      expect(() => store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }))
        .toThrow(CleanupPendingError)
      expect(store.listUsers()).toHaveLength(1)

      // 模拟进程重启：pending 记录仍在，同名注册仍被阻断。
      store.close()
      store = new UserStore(dbPath)
      expect(store.pendingCleanupOf(oldUser.id, ACCOUNT)).toEqual(binding)
      expect(store.pendingCleanupByAccount(ACCOUNT)).toMatchObject({ ...binding })
      expect(typeof store.pendingCleanupByAccount(ACCOUNT)?.createdAt).toBe('number')
      expect(() => store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }))
        .toThrow(CleanupPendingError)

      const osUsers: CleanupOsUser[] = [
        { uid: OS_UID, gid: OS_UID, user: `eterna-u${oldUser.id}`, home: accountDir },
      ]
      const execCalls: Array<{ file: string; args: string[] }> = []
      const deps = (overrides: Partial<CleanupDeps> = {}): CleanupDeps => ({
        tenantRoot,
        accessDir,
        env: {},
        degraded: false,
        timeoutMs: 2000,
        store,
        lookup: name => osUsers.find(entry => entry.user === name),
        listOsUsers: () => osUsers,
        activeProcesses: () => [],
        lstat: (path: string) => {
          const real = lstatSync(path)
          return { isSymbolicLink: () => real.isSymbolicLink(), isDirectory: () => real.isDirectory(), uid: OS_UID }
        },
        exec: (file, args) => {
          execCalls.push({ file, args })
          return { status: 0, stdout: '', stderr: '' }
        },
        ...overrides,
      })

      // 清理失败：pending 保留、目录/系统用户/内存绑定不动、同名注册仍阻断。
      const failedReport = await cleanupUser({ id: oldUser.id, account: ACCOUNT }, deps({
        rm: async () => { throw new Error('EACCES') },
      }))
      expect(failedReport.failed).toMatchObject([{ path: ACCOUNT, reason: 'fs-rm-failed' }])
      expect(failedReport.removed).toEqual([])
      expect(failedReport.osUserDeleted).toBe(false)
      expect(execCalls).toEqual([])
      expect(existsSync(join(accountDir, 'old.txt'))).toBe(true)
      expect(store.pendingCleanupByAccount(ACCOUNT)).toMatchObject({ ...binding })
      expect(store.pendingCleanupOf(oldUser.id, ACCOUNT)).toEqual(binding)
      expect(() => store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }))
        .toThrow(CleanupPendingError)

      // 清理全成功：pending 清除、绑定清理、userdel 旧用户。
      const okReport = await cleanupUser({ id: oldUser.id, account: ACCOUNT }, deps())
      expect(okReport).toEqual({
        removed: ['old.txt'],
        failed: [],
        osUserDeleted: true,
        keptSharedPool: true,
        keptGlobalAttachments: true,
      })
      expect(execCalls).toEqual([{ file: 'userdel', args: [`eterna-u${oldUser.id}`] }])
      expect(store.pendingCleanupByAccount(ACCOUNT)).toBeUndefined()
      expect(store.listPendingCleanups()).toEqual([])
      expect(store.cleanupBindingOf(oldUser.id, ACCOUNT)).toBeUndefined()
      expect(existsSync(accountDir)).toBe(false)

      // 同名重注册恢复：新 id / 新 OS 用户名 / 干净目录（无旧顶层文件）。
      const newUser = store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }).user
      expect(newUser.id).not.toBe(oldUser.id)
      expect(`eterna-u${newUser.id}`).not.toBe(binding.osUser)
      expect(existsSync(accountDir)).toBe(false)
      expect(existsSync(join(accountDir, 'old.txt'))).toBe(false)
    } finally {
      try { store.close() } catch { /* 已关闭 */ }
    }
  })

  it('同名重注册：users 表核对返回 account-name-reused → 拒绝删目录与 userdel，新账号目录/OS 用户/元数据完好', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-account-reuse-'))
    fixtures.push({
      dir,
      tenantRoot: join(dir, 'tenant'),
      accessDir: join(dir, 'access'),
      accountDir: join(dir, 'tenant', ACCOUNT),
      store: {} as CleanupStoreAdapter,
      storeState: {
        verify: { ok: true }, referenced: false, binding: undefined, cleared: [], verifyCalls: 0,
      },
      fake: { osUsers: [], activePids: [], execStatus: 0, execStderr: '' },
      events: [],
      execCalls: [],
      markerPath: join(dir, 'access', 'isolation-migrate-state.json'),
      quarantinePath: join(dir, 'access', 'isolation-quarantine.json'),
      cleanup: () => Promise.resolve({ removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true }),
      deps: () => { throw new Error('unused') },
    })
    const tenantRoot = join(dir, 'tenant')
    const accessDir = join(dir, 'access')
    mkdirSync(tenantRoot, { recursive: true })
    mkdirSync(accessDir, { recursive: true })
    const store = new UserStore(join(accessDir, 'users.db'))
    try {
      const admin = store.createUserWithSuffix({ account: 'admin', password: ADMIN_PASSWORD, role: 'admin' }).user
      const oldUser = store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }).user
      const accountDir = join(tenantRoot, ACCOUNT)
      mkdirSync(accountDir, { recursive: true })
      writeFileSync(join(accountDir, 'old.txt'), 'old')
      const binding = store.deleteUser(oldUser.id, admin.id)
      expect(binding).toEqual({ id: oldUser.id, account: ACCOUNT, osUser: `eterna-u${oldUser.id}` })
      expect(store.verifyCleanupTarget(oldUser.id, ACCOUNT)).toEqual({ ok: true })
      // 新语义下 pending_cleanup 阻断同名注册；此处移除 pending 模拟 B3 前遗留的
      // 已删同名账号（绕过注册阻断），验证 users 表核对这道最后防线。
      expect(() => store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }))
        .toThrow(CleanupPendingError)
      store.clearPendingCleanup(oldUser.id, ACCOUNT)

      // 模拟旧目录清理后同名重注册：新账号目录为干净新目录（含自己的数据）。
      rmSync(accountDir, { recursive: true, force: true })
      mkdirSync(accountDir, { recursive: true })
      const newUser = store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }).user
      expect(newUser.id).not.toBe(oldUser.id)
      writeFileSync(join(accountDir, 'new.txt'), 'new')
      const blocked = store.verifyCleanupTarget(oldUser.id, ACCOUNT)
      expect(blocked).toEqual({ ok: false, reason: 'account-name-reused', accountId: newUser.id })

      writeFileSync(join(accessDir, 'isolation-migrate-state.json'), `${JSON.stringify({
        version: 1,
        accounts: { [ACCOUNT]: { account: ACCOUNT, userId: oldUser.id, uid: OS_UID, osUser: `eterna-u${oldUser.id}` } },
      })}\n`)
      writeFileSync(join(accessDir, 'isolation-quarantine.json'), `${JSON.stringify({
        version: 1,
        accounts: { [ACCOUNT]: { reason: 'test', at: '2026-01-01T00:00:00.000Z' } },
      })}\n`)
      const execCalls: Array<{ file: string; args: string[] }> = []
      const osUsers: CleanupOsUser[] = [
        { uid: OS_UID, gid: OS_UID, user: `eterna-u${oldUser.id}` },
        { uid: OS_UID + 1, gid: OS_UID + 1, user: `eterna-u${newUser.id}` },
      ]
      const report = await cleanupUser({ id: oldUser.id, account: ACCOUNT }, {
        tenantRoot,
        accessDir,
        env: {},
        degraded: false,
        store,
        lookup: name => osUsers.find(entry => entry.user === name),
        listOsUsers: () => osUsers,
        activeProcesses: () => [],
        lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: OS_UID }),
        exec: (file, args) => {
          execCalls.push({ file, args })
          return { status: 0, stdout: '', stderr: '' }
        },
      })
      expect(report.failed).toMatchObject([{ path: ACCOUNT, reason: 'account-name-reused' }])
      expect(report.removed).toEqual([])
      expect(report.osUserDeleted).toBeUndefined()
      expect(report.keptSharedPool).toBe(true)
      expect(report.keptGlobalAttachments).toBe(true)
      expect(execCalls).toEqual([])
      expect(readFileSync(join(accountDir, 'new.txt'), 'utf8')).toBe('new')
      expect(existsSync(join(accountDir, 'new.txt'))).toBe(true)
      expect(osUsers.find(entry => entry.user === `eterna-u${newUser.id}`)).toBeDefined()
      expect(accountsOf(join(accessDir, 'isolation-migrate-state.json'))[ACCOUNT]).toBeDefined()
      expect(accountsOf(join(accessDir, 'isolation-quarantine.json'))[ACCOUNT]).toBeDefined()
      expect(store.cleanupBindingOf(oldUser.id, ACCOUNT)).toEqual(binding)
      expect(JSON.stringify(report)).not.toContain(dir)
    } finally {
      store.close()
    }
  })

  it('已删账号 uid 被新账号占用（users 表 os_uid 引用）→ 不 userdel、记 failed；新账号行完好', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-account-uid-'))
    const tenantRoot = join(dir, 'tenant')
    const accessDir = join(dir, 'access')
    mkdirSync(tenantRoot, { recursive: true })
    mkdirSync(accessDir, { recursive: true })
    const store = new UserStore(join(accessDir, 'users.db'))
    try {
      const admin = store.createUserWithSuffix({ account: 'admin', password: ADMIN_PASSWORD, role: 'admin' }).user
      const oldUser = store.createUserWithSuffix({ account: ACCOUNT, password: ADMIN_PASSWORD }).user
      const oldUid = 3003
      const oldOsUser = `eterna-u${oldUser.id}`
      const accountDir = join(tenantRoot, ACCOUNT)
      mkdirSync(accountDir, { recursive: true })
      writeFileSync(join(accountDir, 'old.txt'), 'old')
      const raw = new DatabaseSync(join(accessDir, 'users.db'))
      try {
        raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?').run(oldUid, oldOsUser, oldUser.id)
      } finally {
        raw.close()
      }
      const binding = store.deleteUser(oldUser.id, admin.id)
      expect(binding.osUid).toBe(oldUid)

      // 新账号占用已删账号的 uid（模拟 uid 复用/异常登记）。
      const newUser = store.createUserWithSuffix({ account: 'bob', password: ADMIN_PASSWORD }).user
      const raw2 = new DatabaseSync(join(accessDir, 'users.db'))
      try {
        raw2.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
          .run(oldUid, `eterna-u${newUser.id}`, newUser.id)
      } finally {
        raw2.close()
      }
      writeFileSync(join(accessDir, 'isolation-migrate-state.json'), `${JSON.stringify({
        version: 1,
        accounts: { [ACCOUNT]: { account: ACCOUNT, userId: oldUser.id, uid: oldUid, osUser: oldOsUser } },
      })}
`)
      writeFileSync(join(accessDir, 'isolation-quarantine.json'), `${JSON.stringify({
        version: 1,
        accounts: { [ACCOUNT]: { reason: 'test', at: '2026-01-01T00:00:00.000Z' } },
      })}
`)

      const execCalls: Array<{ file: string; args: string[] }> = []
      const osUsers: CleanupOsUser[] = [
        { uid: oldUid, gid: oldUid, user: oldOsUser },
        { uid: oldUid + 1, gid: oldUid + 1, user: `eterna-u${newUser.id}` },
      ]
      const report = await cleanupUser({ id: oldUser.id, account: ACCOUNT }, {
        tenantRoot,
        accessDir,
        env: {},
        degraded: false,
        store,
        lookup: name => osUsers.find(entry => entry.user === name),
        listOsUsers: () => osUsers,
        activeProcesses: () => [],
        lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: oldUid }),
        exec: (file, args) => {
          execCalls.push({ file, args })
          return { status: 0, stdout: '', stderr: '' }
        },
      })
      expect(store.osIdentityReferenced(oldUser.id, oldOsUser, oldUid)).toBe(true)
      expect(report.failed).toMatchObject([{ path: oldOsUser, reason: 'os-uid-in-use' }])
      expect(report.osUserDeleted).toBe(false)
      expect(execCalls).toEqual([])
      expect(existsSync(accountDir)).toBe(false)
      expect(store.getUserById(newUser.id)?.account).toBe('bob')
      expect(accountsOf(join(accessDir, 'isolation-migrate-state.json'))[ACCOUNT]).toBeDefined()
      expect(accountsOf(join(accessDir, 'isolation-quarantine.json'))[ACCOUNT]).toBeDefined()
      expect(store.cleanupBindingOf(oldUser.id, ACCOUNT)).toEqual(binding)
    } finally {
      store.close()
    }
    rmSync(dir, { recursive: true, force: true })
  })
})
