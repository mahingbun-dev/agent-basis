/**
 * 隔离③（B3）删除/重试路由与审计单测：
 * - 异步 onUserDeleted 必须等待完成后才落审计/响应；成功 delete 响应体不变，
 *   detail.cleanup 带结构化报告（含 O-ISO-3 保留共享池/全局附件标记）；
 * - 清理失败保留旧响应形状（cleanupFailed/warning）并落 access.user.cleanup ok:false；
 * - cleanup-retry 与 users 表核对：id 存在/同名重注册拒绝（409），仅 id 与 account
 *   均查无才执行完整异步清理；错误 id/account 组合不触发回调；
 * - CLI cleanup-account-dir.mjs：scan / dry-run / apply --yes / 审计日志 / 拒绝。
 */
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { cleanupUser, type CleanupOsUser, type CleanupReport, type CleanupRmOptions } from '../src/account-cleanup.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { type AccessReply, type AccessRequest } from '../src/http.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'

const PASSWORD = 'Test-only-pass-9'
const CLI_SCRIPT = fileURLToPath(new URL('../../../scripts/cleanup-account-dir.mjs', import.meta.url))

const cleanupDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function accountsOf(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { accounts?: Record<string, unknown> }
  return parsed.accounts ?? {}
}

function bodyOf(reply: AccessReply): Record<string, unknown> {
  expect(typeof reply.body).toBe('string')
  return JSON.parse(reply.body as string) as Record<string, unknown>
}

function makeReq(overrides: Partial<AccessRequest>): AccessRequest {
  return {
    method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
    host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined,
    ...overrides,
  }
}

interface RouteEnv {
  readonly dir: string
  readonly tenantRoot: string
  readonly accessDir: string
  readonly store: UserStore
  readonly auditEvents: AccessAuditEvent[]
  readonly deps: AccessDeps
  readonly adminCookie: string
  readonly execCalls: Array<{ file: string; args: string[] }>
  readonly osUsers: CleanupOsUser[]
  cleanupDeps: () => Parameters<typeof cleanupUser>[1]
  login: (account: string, password?: string) => string
}

function makeRouteEnv(): RouteEnv {
  const dir = tempDir('eterna-delete-audit-')
  const tenantRoot = join(dir, 'tenant')
  const accessDir = join(dir, 'access')
  mkdirSync(tenantRoot, { recursive: true })
  mkdirSync(accessDir, { recursive: true })
  const store = new UserStore(join(accessDir, 'users.db'))
  const auditEvents: AccessAuditEvent[] = []
  const execCalls: Array<{ file: string; args: string[] }> = []
  const osUsers: CleanupOsUser[] = []
  const session = new SessionService(Buffer.from('test-secret-test-secret-test-s'))
  const now = 1_000_000
  const deps: AccessDeps = {
    store,
    session,
    loginWindow: new SlidingWindow(5, 60_000, () => now),
    globalWindow: new SlidingWindow(30, 60_000, () => now),
    audit: event => auditEvents.push(event),
    bridgeHome: () => 'http://app.local/?token=bridge-token',
    dataDir: accessDir,
    provisionWorkspace: async () => {},
  }
  store.createUserWithSuffix({ account: 'Mr.Ma', password: PASSWORD, role: 'admin' })
  const login = (account: string, password = PASSWORD): string => {
    const reply = handleAccessRequest(deps, makeReq({
      method: 'POST', pathname: '/login', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account, password })),
    }))
    expect(reply.status).toBe(200)
    const cookie = reply.headers.find(([name]) => name === 'set-cookie')?.[1]
    return cookie ?? ''
  }
  const adminCookie = login('Mr.Ma')
  const cleanupDeps = (): Parameters<typeof cleanupUser>[1] => ({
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
      const expected = osUsers.find(entry => entry.home === path)?.uid ?? osUsers[0]?.uid ?? (process.geteuid?.() ?? 0)
      return { isSymbolicLink: () => real.isSymbolicLink(), isDirectory: () => real.isDirectory(), uid: expected }
    },
    exec: (file, args) => {
      execCalls.push({ file, args })
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  return {
    dir, tenantRoot, accessDir, store, auditEvents, deps, adminCookie, execCalls, osUsers, cleanupDeps, login,
  }
}

function addAccountFixture(env: RouteEnv, account: string): { id: number; accountDir: string; osUser: string; uid: number } {
  const user = env.store.createUserWithSuffix({ account, password: PASSWORD }).user
  const accountDir = join(env.tenantRoot, account)
  mkdirSync(join(accountDir, '.eterna'), { recursive: true })
  writeFileSync(join(accountDir, 'note.txt'), 'x')
  writeFileSync(join(accountDir, '.eterna', 'skills.txt'), 'x')
  const uid = 2000 + user.id
  const osUser = `eterna-u${user.id}`
  env.osUsers.push({ uid, gid: uid, user: osUser, home: accountDir })
  writeFileSync(join(env.accessDir, 'isolation-migrate-state.json'), `${JSON.stringify({
    version: 1,
    tenantRoot: env.tenantRoot,
    accounts: {
      [account]: { account, uid, gid: uid, userId: user.id, osUser, tenantRoot: env.tenantRoot, version: 1 },
    },
  }, null, 2)}\n`)
  writeFileSync(join(env.accessDir, 'isolation-quarantine.json'), `${JSON.stringify({
    version: 1,
    accounts: { [account]: { reason: 'test', at: '2026-01-01T00:00:00.000Z' } },
  }, null, 2)}\n`)
  return { id: user.id, accountDir, osUser, uid }
}

function deleteReq(env: RouteEnv, id: number): AccessRequest {
  return makeReq({ method: 'DELETE', pathname: `/access/api/users/${id}`, cookie: env.adminCookie })
}

function retryReq(env: RouteEnv, payload: unknown): AccessRequest {
  return makeReq({
    method: 'POST', pathname: '/access/api/users/cleanup-retry', cookie: env.adminCookie,
    body: Buffer.from(JSON.stringify(payload)),
  })
}

describe('删除审计与异步清理（隔离③）', () => {
  it('异步 onUserDeleted 被完整等待：成功响应体不变，detail.cleanup 为结构化报告且保留共享池/全局附件', async () => {
    const env = makeRouteEnv()
    const target = addAccountFixture(env, 'alice')
    const sharedPool = join(env.tenantRoot, 'board-shared.sqlite3')
    const attachment = join(env.dir, 'attachments', 'v1', 'obj-1')
    mkdirSync(join(env.dir, 'attachments', 'v1'), { recursive: true })
    writeFileSync(sharedPool, 'shared')
    writeFileSync(attachment, 'global')
    let callbackFinished = false
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async (user) => {
        await new Promise(resolveLater => setTimeout(resolveLater, 25))
        callbackFinished = true
        return cleanupUser(user, env.cleanupDeps())
      },
    }
    const reply = await handleAccessRequest(deps, deleteReq(env, target.id))
    expect(callbackFinished).toBe(true)
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true })
    expect(env.store.getUserById(target.id)).toBeUndefined()
    expect(existsSync(target.accountDir)).toBe(false)
    expect(readFileSync(sharedPool, 'utf8')).toBe('shared')
    expect(readFileSync(attachment, 'utf8')).toBe('global')
    expect(env.execCalls).toEqual([{ file: 'userdel', args: [target.osUser] }])
    const marker = JSON.parse(readFileSync(join(env.accessDir, 'isolation-migrate-state.json'), 'utf8')) as {
      accounts: Record<string, unknown>
    }
    expect(marker.accounts['alice']).toBeUndefined()
    const quarantine = JSON.parse(readFileSync(join(env.accessDir, 'isolation-quarantine.json'), 'utf8')) as {
      accounts: Record<string, unknown>
    }
    expect(quarantine.accounts['alice']).toBeUndefined()
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete',
      account: 'alice',
      detail: {
        cleanup: {
          removed: ['.eterna', 'note.txt'],
          failed: [],
          osUserDeleted: true,
          keptSharedPool: true,
          keptGlobalAttachments: true,
        },
      },
    })
    const successAudit = env.auditEvents.at(-1)
    expect(successAudit?.detail).not.toHaveProperty('retry')
    expect(JSON.stringify(successAudit)).not.toContain(env.tenantRoot)
  })

  it('回调试图把保留标记写成 false 时仍强制 O-ISO-3 标记 true', async () => {
    const env = makeRouteEnv()
    const target = addAccountFixture(env, 'alice')
    const forged = {
      removed: ['note.txt'],
      failed: [],
      keptSharedPool: false,
      keptGlobalAttachments: false,
    } as unknown as CleanupReport
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async () => forged,
    }
    const reply = await handleAccessRequest(deps, deleteReq(env, target.id))
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true })
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete',
      detail: {
        cleanup: {
          removed: ['note.txt'],
          failed: [],
          keptSharedPool: true,
          keptGlobalAttachments: true,
        },
      },
    })
  })

  it('失败响应形状与旧版一致；落 access.user.delete ok:false + access.user.cleanup ok:false（最后一条）', async () => {
    const env = makeRouteEnv()
    const target = addAccountFixture(env, 'dave')
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async () => ({
        removed: [],
        failed: [{ path: 'dave', reason: 'account-name-reused', error: '同名账号已重新注册，拒绝删除账号目录与系统用户' }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      }),
    }
    const reply = await handleAccessRequest(deps, deleteReq(env, target.id))
    expect(reply.status).toBe(200)
    const body = bodyOf(reply)
    expect(body).toMatchObject({
      ok: true,
      cleanupFailed: true,
      warning: '用户已删除，但关联数据清理失败（个人技能或 companion 令牌可能残留），请重试清理',
    })
    expect(String(body.cleanupError)).toContain('account-name-reused')
    expect(env.store.getUserById(target.id)).toBeUndefined()
    const deleteEvents = env.auditEvents.filter(event => event.kind === 'access.user.delete')
    expect(deleteEvents).toHaveLength(1)
    expect(deleteEvents[0]).toMatchObject({
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: String(body.cleanupError) },
    })
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup',
      account: 'dave',
      ok: false,
      detail: {
        reason: 'account-name-reused',
        retry: true,
        targetId: target.id,
        error: String(body.cleanupError),
        cleanup: {
          removed: [],
          failed: [{ path: 'dave', reason: 'account-name-reused' }],
          keptSharedPool: true,
          keptGlobalAttachments: true,
        },
      },
    })
  })

  it('异步回调 reject 与无效返回值分别映射清理失败审计', async () => {
    const env = makeRouteEnv()
    const erin = addAccountFixture(env, 'erin')
    const rejectDeps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async () => { throw new Error('异步清理炸了') },
    }
    const rejected = await handleAccessRequest(rejectDeps, deleteReq(env, erin.id))
    expect(rejected.status).toBe(200)
    expect(bodyOf(rejected)).toMatchObject({
      ok: true, cleanupFailed: true, cleanupError: '异步清理炸了',
    })
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'erin', ok: false,
      detail: {
        reason: 'cleanup-failed', retry: true, targetId: erin.id, error: '异步清理炸了',
        cleanup: { failed: [{ path: 'cleanup', reason: 'cleanup-failed', error: '异步清理炸了' }] },
      },
    })

    const frank = addAccountFixture(env, 'frank')
    const invalidDeps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async () => 'oops' as unknown as CleanupReport,
    }
    const invalid = await handleAccessRequest(invalidDeps, deleteReq(env, frank.id))
    expect(invalid.status).toBe(200)
    expect(bodyOf(invalid)).toMatchObject({
      ok: true, cleanupFailed: true, cleanupError: '清理回调返回无效结果',
    })
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'frank', ok: false,
      detail: {
        reason: 'invalid-cleanup-result', retry: true, targetId: frank.id,
        cleanup: { failed: [{ path: 'cleanup', reason: 'invalid-cleanup-result' }] },
      },
    })
  })

  it('删除清理失败（fs.rm 报错）→ 不 userdel/保留目录；cleanup-retry 完整重跑成功后再 userdel', async () => {
    const env = makeRouteEnv()
    const target = addAccountFixture(env, 'grace')
    let failRm = true
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async user => cleanupUser(user, {
        ...env.cleanupDeps(),
        rm: async (path: string, options: CleanupRmOptions) => {
          if (failRm) throw new Error(`EIO rm ${path}`)
          await fsp.rm(path, {
            recursive: options.recursive, force: options.force, maxRetries: options.maxRetries,
          })
        },
      }),
    }
    const failedReply = await handleAccessRequest(deps, deleteReq(env, target.id))
    expect(failedReply.status).toBe(200)
    expect(bodyOf(failedReply)).toMatchObject({ ok: true, cleanupFailed: true })
    expect(existsSync(target.accountDir)).toBe(true)
    expect(env.execCalls).toEqual([])
    expect(env.store.getUserById(target.id)).toBeUndefined()
    // 删除失败审计：先 access.user.delete 失败，再 access.user.cleanup 失败（最后一条）
    const deleteFailed = env.auditEvents.filter(event => event.kind === 'access.user.delete')
    expect(deleteFailed).toHaveLength(1)
    expect(deleteFailed[0]).toMatchObject({ ok: false, detail: { reason: 'cleanup-failed' } })
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'grace', ok: false,
      detail: {
        reason: 'fs-rm-failed', retry: true, targetId: target.id,
        cleanup: {
          removed: [], failed: [{ path: 'grace', reason: 'fs-rm-failed' }],
          keptSharedPool: true, keptGlobalAttachments: true,
        },
      },
    })
    expect(JSON.stringify(env.auditEvents)).not.toContain(env.tenantRoot)
    // 失败时 pending_cleanup 保留（注册阻断/重启后重试的持久依据）。
    expect(env.store.pendingCleanupByAccount('grace')).toMatchObject({
      id: target.id, account: 'grace', osUser: target.osUser,
    })

    // 失败后重试：完整清理（目录/OS 用户/隔离元数据），而不是只跑旧两步。
    failRm = false
    env.auditEvents.length = 0
    let retryCallbackFinished = false
    const retryDeps: AccessDeps = {
      ...deps,
      onUserDeleted: async (user) => {
        await new Promise(resolveLater => setTimeout(resolveLater, 15))
        retryCallbackFinished = true
        return cleanupUser(user, {
          ...env.cleanupDeps(),
          rm: async (path: string, options: CleanupRmOptions) => {
            await fsp.rm(path, {
              recursive: options.recursive, force: options.force, maxRetries: options.maxRetries,
            })
          },
        })
      },
    }
    const okReply = await handleAccessRequest(retryDeps, retryReq(env, { id: target.id, account: 'grace' }))
    expect(retryCallbackFinished).toBe(true)
    expect(okReply.status).toBe(200)
    expect(bodyOf(okReply)).toEqual({ ok: true })
    expect(existsSync(target.accountDir)).toBe(false)
    expect(env.execCalls).toEqual([{ file: 'userdel', args: [target.osUser] }])
    expect(accountsOf(join(env.accessDir, 'isolation-migrate-state.json'))['grace']).toBeUndefined()
    expect(accountsOf(join(env.accessDir, 'isolation-quarantine.json'))['grace']).toBeUndefined()
    expect(env.store.pendingCleanupByAccount('grace')).toBeUndefined()
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete', account: 'grace', ok: true,
      detail: {
        retry: true, targetId: target.id,
        cleanup: {
          removed: ['.eterna', 'note.txt'],
          failed: [],
          osUserDeleted: true,
          keptSharedPool: true,
          keptGlobalAttachments: true,
        },
      },
    })
  })

  it('cleanup-retry 核对：id 存在 → 409 拒绝；同名重注册 → 409 拒绝且不删新目录；错误组合不触发回调', async () => {
    const env = makeRouteEnv()
    const frank = env.store.createUserWithSuffix({ account: 'frank', password: PASSWORD }).user
    let callbackCalls = 0
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async () => {
        callbackCalls += 1
        return { removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true }
      },
    }
    env.auditEvents.length = 0
    // id 存在（账号未删除）→ 拒绝
    const stillExists = await handleAccessRequest(deps, retryReq(env, { id: frank.id, account: 'frank' }))
    expect(stillExists.status).toBe(409)
    expect(bodyOf(stillExists)).toEqual({
      ok: false, error: '账号尚未删除，拒绝清理重试', reason: 'account-still-exists',
    })
    expect(callbackCalls).toBe(0)
    expect(env.auditEvents.filter(event => event.kind === 'access.user.delete')).toMatchObject([
      { ok: false, detail: { reason: 'cleanup-failed', cleanup: '账号尚未删除，拒绝清理重试', retry: true } },
    ])
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'frank', ok: false,
      detail: {
        reason: 'account-still-exists', retry: true, targetId: frank.id,
        cleanup: { failed: [{ path: 'account', reason: 'account-still-exists' }], keptSharedPool: true, keptGlobalAttachments: true },
      },
    })

    // 错误 id/account 组合：id 存在但 account 不匹配 → 仍按 id 存在拒绝
    env.auditEvents.length = 0
    const wrongAccount = await handleAccessRequest(deps, retryReq(env, { id: frank.id, account: 'nope' }))
    expect(wrongAccount.status).toBe(409)
    expect(bodyOf(wrongAccount)).toMatchObject({ ok: false, reason: 'account-still-exists' })
    expect(callbackCalls).toBe(0)

    // 同名重注册：删 alice 后以新 id 注册同名账号 → 旧 id/account 重试被拒，新目录完好。
    // 新语义下 pending_cleanup 会阻断同名注册；此处移除 pending 模拟 B3 前的遗留
    // 同名重注册，验证 users 表核对这道最后防线。
    const oldAlice = addAccountFixture(env, 'alice')
    expect(handleAccessRequest(env.deps, deleteReq(env, oldAlice.id)).status).toBe(200)
    expect(env.store.getUserById(oldAlice.id)).toBeUndefined()
    env.store.clearPendingCleanup(oldAlice.id, 'alice')
    rmSync(oldAlice.accountDir, { recursive: true, force: true })
    mkdirSync(oldAlice.accountDir, { recursive: true })
    writeFileSync(join(oldAlice.accountDir, 'new.txt'), 'new')
    const newAlice = env.store.createUserWithSuffix({ account: 'alice', password: PASSWORD }).user
    expect(newAlice.id).not.toBe(oldAlice.id)
    env.auditEvents.length = 0
    const reused = await handleAccessRequest(deps, retryReq(env, { id: oldAlice.id, account: 'alice' }))
    expect(reused.status).toBe(409)
    expect(bodyOf(reused)).toEqual({
      ok: false, error: '同名账号已重新注册，拒绝清理重试', reason: 'account-name-reused',
    })
    expect(callbackCalls).toBe(0)
    expect(readFileSync(join(oldAlice.accountDir, 'new.txt'), 'utf8')).toBe('new')
    expect(existsSync(join(oldAlice.accountDir, 'new.txt'))).toBe(true)
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'alice', ok: false,
      detail: { reason: 'account-name-reused', retry: true, targetId: oldAlice.id },
    })

    // 错误组合：id 查无但 account 存在（不同 id）→ account-name-reused
    const combo = await handleAccessRequest(deps, retryReq(env, { id: 999999, account: 'alice' }))
    expect(combo.status).toBe(409)
    expect(bodyOf(combo)).toMatchObject({ ok: false, reason: 'account-name-reused' })
    expect(callbackCalls).toBe(0)

    // 仅当 id 与 account 均查无才执行
    env.auditEvents.length = 0
    const absent = await handleAccessRequest(deps, retryReq(env, { id: 999999, account: 'ghost' }))
    expect(absent.status).toBe(200)
    expect(bodyOf(absent)).toEqual({ ok: true })
    expect(callbackCalls).toBe(1)
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete', account: 'ghost', ok: true,
      detail: {
        retry: true, targetId: 999999,
        cleanup: { removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true },
      },
    })
  })

  it('失败清理留 pending：同名注册 409 cleanup-pending 不建号；跨重开后 retry 用持久绑定成功并清除，再注册拿新编号/干净目录', async () => {
    const env = makeRouteEnv()
    const target = addAccountFixture(env, 'restartee')
    const dbPath = join(env.accessDir, 'users.db')
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
        .run(target.uid, target.osUser, target.id)
    } finally {
      raw.close()
    }
    let failRm = true
    const depsFail: AccessDeps = {
      ...env.deps,
      onUserDeleted: async user => cleanupUser(user, {
        ...env.cleanupDeps(),
        rm: async (path: string, options: CleanupRmOptions) => {
          if (failRm) throw new Error('EACCES')
          await fsp.rm(path, {
            recursive: options.recursive, force: options.force, maxRetries: options.maxRetries,
          })
        },
      }),
    }
    env.auditEvents.length = 0
    const failedReply = await handleAccessRequest(depsFail, deleteReq(env, target.id))
    expect(failedReply.status).toBe(200)
    expect(bodyOf(failedReply)).toMatchObject({ ok: true, cleanupFailed: true })
    expect(env.store.getUserById(target.id)).toBeUndefined()
    expect(env.store.pendingCleanupByAccount('restartee')).toMatchObject({
      id: target.id, account: 'restartee', osUser: target.osUser, osUid: target.uid,
    })
    expect(existsSync(target.accountDir)).toBe(true)
    expect(existsSync(join(target.accountDir, 'note.txt'))).toBe(true)
    expect(env.execCalls).toEqual([])

    // 同名注册被 409 阻断，不建行、不审计成功、旧目录不被新账号复用。
    env.auditEvents.length = 0
    const createReq = makeReq({
      method: 'POST', pathname: '/access/api/users', cookie: env.adminCookie,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'restartee', password: PASSWORD })),
    })
    const blocked = handleAccessRequest(env.deps, createReq)
    expect(blocked.status).toBe(409)
    expect(bodyOf(blocked)).toEqual({
      ok: false,
      error: 'cleanup-pending',
      reason: 'cleanup-pending',
      message: '该账号名存在未完成的清理任务，请先重试清理',
    })
    expect(env.store.listUsers().filter(user => user.account === 'restartee')).toEqual([])
    expect(existsSync(join(target.accountDir, 'note.txt'))).toBe(true)
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.add', account: 'restartee', ok: false,
      detail: { reason: 'cleanup-pending' },
    })

    // 模拟进程重启：关闭旧 store 并重新打开同一 users.db；pending 记录仍在。
    env.store.close()
    const store2 = new UserStore(dbPath)
    const cleanupDeps2 = (): Parameters<typeof cleanupUser>[1] => ({
      ...env.cleanupDeps(),
      store: store2,
      rm: async (path: string, options: CleanupRmOptions) => {
        if (failRm) throw new Error('EACCES')
        await fsp.rm(path, {
          recursive: options.recursive, force: options.force, maxRetries: options.maxRetries,
        })
      },
    })
    const retryDeps: AccessDeps = {
      ...env.deps,
      store: store2,
      onUserDeleted: async user => cleanupUser(user, cleanupDeps2()),
    }
    try {
      expect(store2.cleanupBindingOf(target.id, 'restartee')).toBeUndefined()
      expect(store2.pendingCleanupByAccount('restartee')).toMatchObject({
        id: target.id, account: 'restartee', osUser: target.osUser, osUid: target.uid,
      })
      env.auditEvents.length = 0
      const stillBlocked = handleAccessRequest(retryDeps, createReq)
      expect(stillBlocked.status).toBe(409)
      expect(bodyOf(stillBlocked)).toMatchObject({ ok: false, reason: 'cleanup-pending' })
      expect(store2.listUsers().filter(user => user.account === 'restartee')).toEqual([])
      expect(env.auditEvents.at(-1)).toMatchObject({
        kind: 'access.user.add', account: 'restartee', ok: false,
        detail: { reason: 'cleanup-pending' },
      })

      // pending 记录 id 与请求 id 不一致 → 409 拒绝，不触发清理。
      env.auditEvents.length = 0
      const mismatch = await handleAccessRequest(
        { ...retryDeps, onUserDeleted: async () => { throw new Error('不应触发清理') } },
        retryReq(env, { id: target.id + 1000, account: 'restartee' }),
      )
      expect(mismatch.status).toBe(409)
      expect(bodyOf(mismatch)).toEqual({
        ok: false,
        error: '该账号存在其他待清理记录，拒绝清理重试',
        reason: 'cleanup-pending-mismatch',
      })
      expect(existsSync(target.accountDir)).toBe(true)
      expect(env.auditEvents.at(-1)).toMatchObject({
        kind: 'access.user.cleanup', account: 'restartee', ok: false,
        detail: { reason: 'cleanup-pending-mismatch', retry: true, targetId: target.id + 1000 },
      })

      // 同 id 但账号名大小写不一致 → 同样 409 拒绝（不可绕过持久绑定错拼账号名清理）。
      env.auditEvents.length = 0
      const caseMismatch = await handleAccessRequest(
        { ...retryDeps, onUserDeleted: async () => { throw new Error('不应触发清理') } },
        retryReq(env, { id: target.id, account: 'Restartee' }),
      )
      expect(caseMismatch.status).toBe(409)
      expect(bodyOf(caseMismatch)).toMatchObject({ ok: false, reason: 'cleanup-pending-mismatch' })
      expect(existsSync(target.accountDir)).toBe(true)

      // 重试成功：从持久 pending 恢复绑定（含 os_uid）→ 清理目录/userdel/元数据/清除 pending。
      failRm = false
      env.auditEvents.length = 0
      const retried = await handleAccessRequest(retryDeps, retryReq(env, {
        id: target.id, account: 'restartee',
      }))
      expect(retried.status).toBe(200)
      expect(bodyOf(retried)).toEqual({ ok: true })
      expect(existsSync(target.accountDir)).toBe(false)
      expect(env.execCalls).toEqual([{ file: 'userdel', args: [target.osUser] }])
      expect(store2.pendingCleanupByAccount('restartee')).toBeUndefined()
      expect(store2.listPendingCleanups()).toEqual([])
      expect(accountsOf(join(env.accessDir, 'isolation-migrate-state.json'))['restartee']).toBeUndefined()
      expect(accountsOf(join(env.accessDir, 'isolation-quarantine.json'))['restartee']).toBeUndefined()
      expect(env.auditEvents.at(-1)).toMatchObject({
        kind: 'access.user.delete', account: 'restartee', ok: true,
        detail: {
          retry: true, targetId: target.id,
          cleanup: { removed: ['.eterna', 'note.txt'], failed: [], osUserDeleted: true },
        },
      })

      // 同名重注册恢复：新编号/新 eterna-u<id>，目录干净无旧文件。
      env.auditEvents.length = 0
      const recreated = handleAccessRequest(retryDeps, createReq)
      expect(recreated.status).toBe(201)
      const createdBody = bodyOf(recreated)
      expect(createdBody).toMatchObject({ finalAccount: 'restartee' })
      const newUser = (createdBody.user ?? {}) as Record<string, unknown>
      expect(typeof newUser.id).toBe('number')
      expect(newUser.id).not.toBe(target.id)
      expect(newUser.account).toBe('restartee')
      expect(`eterna-u${String(newUser.id)}`).not.toBe(target.osUser)
      expect(store2.listUsers().filter(user => user.account === 'restartee')).toHaveLength(1)
      expect(store2.pendingCleanupByAccount('restartee')).toBeUndefined()
      expect(existsSync(target.accountDir)).toBe(false)
      expect(existsSync(join(target.accountDir, 'note.txt'))).toBe(false)
    } finally {
      store2.close()
    }
  })

  it('历史孤儿（无 pending 记录）cleanup-retry 仍按 marker 校验完成清理', async () => {
    const env = makeRouteEnv()
    const accountDir = join(env.tenantRoot, 'legacy')
    mkdirSync(join(accountDir, '.eterna'), { recursive: true })
    writeFileSync(join(accountDir, 'old.txt'), 'old')
    const osUser = 'eterna-u777'
    const uid = 2777
    env.osUsers.push({ uid, gid: uid, user: osUser, home: accountDir })
    writeFileSync(join(env.accessDir, 'isolation-migrate-state.json'), `${JSON.stringify({
      version: 1,
      tenantRoot: env.tenantRoot,
      accounts: {
        legacy: { account: 'legacy', uid, gid: uid, userId: 777, osUser, tenantRoot: env.tenantRoot, version: 1 },
      },
    }, null, 2)}\n`)
    writeFileSync(join(env.accessDir, 'isolation-quarantine.json'), `${JSON.stringify({
      version: 1,
      accounts: { legacy: { reason: 'test', at: '2026-01-01T00:00:00.000Z' } },
    }, null, 2)}\n`)
    expect(env.store.pendingCleanupByAccount('legacy')).toBeUndefined()
    const deps: AccessDeps = {
      ...env.deps,
      onUserDeleted: async user => cleanupUser(user, env.cleanupDeps()),
    }
    env.auditEvents.length = 0
    const reply = await handleAccessRequest(deps, retryReq(env, { id: 777, account: 'legacy' }))
    expect(reply.status).toBe(200)
    expect(bodyOf(reply)).toEqual({ ok: true })
    expect(existsSync(accountDir)).toBe(false)
    expect(env.execCalls).toEqual([{ file: 'userdel', args: [osUser] }])
    expect(env.store.pendingCleanupByAccount('legacy')).toBeUndefined()
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.delete', account: 'legacy', ok: true,
      detail: {
        retry: true, targetId: 777,
        cleanup: {
          removed: ['.eterna', 'old.txt'], failed: [], osUserDeleted: true,
          keptSharedPool: true, keptGlobalAttachments: true,
        },
      },
    })
  })

  it('cleanup-retry 核对失败（DB 抛错）→ 500 且不触发回调、落失败审计', async () => {
    const env = makeRouteEnv()
    const admin = env.store.getUserById(1)
    expect(admin).toBeDefined()
    let callbackCalls = 0
    const store = new Proxy(env.store, {
      get(target, prop, receiver) {
        if (prop === 'verifyCleanupTarget') {
          return () => { throw new Error('db locked') }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    const deps: AccessDeps = {
      ...env.deps,
      store,
      onUserDeleted: async () => {
        callbackCalls += 1
        return { removed: [], failed: [], keptSharedPool: true, keptGlobalAttachments: true }
      },
    }
    const reply = await handleAccessRequest(deps, retryReq(env, { id: 999, account: 'ghost' }))
    expect(reply.status).toBe(500)
    expect(bodyOf(reply)).toEqual({ ok: false, error: '清理前核对失败', reason: 'db-check-failed' })
    expect(callbackCalls).toBe(0)
    expect(env.auditEvents.at(-1)).toMatchObject({
      kind: 'access.user.cleanup', account: 'ghost', ok: false,
      detail: { reason: 'db-check-failed', retry: true, targetId: 999, error: 'db locked' },
    })
  })
})

describe('孤儿清理 CLI（scripts/cleanup-account-dir.mjs）', () => {
  interface CliEnv {
    readonly dir: string
    readonly home: string
    readonly tenantRoot: string
    readonly accessDir: string
    readonly scriptEnv: Record<string, string>
  }
  function makeCliEnv(): CliEnv {
    const dir = tempDir('eterna-cleanup-cli-')
    const home = join(dir, 'home')
    const tenantRoot = join(home, 'workspaces')
    const accessDir = join(home, 'access')
    mkdirSync(tenantRoot, { recursive: true })
    mkdirSync(accessDir, { recursive: true })
    const store = new UserStore(join(accessDir, 'users.db'))
    try {
      store.createUserWithSuffix({ account: 'taken', password: PASSWORD })
    } finally {
      store.close()
    }
    mkdirSync(join(tenantRoot, 'taken'), { recursive: true })
    writeFileSync(join(tenantRoot, 'taken', 'keep.txt'), 'taken')
    mkdirSync(join(tenantRoot, 'oldorphan'), { recursive: true })
    writeFileSync(join(tenantRoot, 'oldorphan', 'data.txt'), 'orphan')
    const scriptEnv: Record<string, string> = {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: process.env['HOME'] ?? home,
      DSH_HOME: home,
      ETERNA_ACCESS_DIR: accessDir,
      ETERNA_TENANT_ROOT: tenantRoot,
    }
    return { dir, home, tenantRoot, accessDir, scriptEnv }
  }
  function runCli(env: CliEnv, args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
      encoding: 'utf8',
      env: env.scriptEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  function parseLines(stdout: string): Array<Record<string, unknown>> {
    return stdout.trim().split(/\r?\n/u).filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
  }

  it('scan 列出孤儿目录与残留 OS 用户（只读）；dry-run 不删除；apply 需 --yes 并写 0600 审计日志', () => {
    const env = makeCliEnv()
    const scan = runCli(env, [])
    expect(scan.status).toBe(0)
    const scanLines = parseLines(scan.stdout)
    expect(scanLines).toHaveLength(1)
    expect(scanLines[0]).toMatchObject({
      kind: 'access.cleanup.scan',
      orphanDirs: ['oldorphan'],
      orphanDirCount: 1,
    })
    expect(Array.isArray(scanLines[0]?.residualOsUsers)).toBe(true)
    expect(existsSync(join(env.tenantRoot, 'oldorphan', 'data.txt'))).toBe(true)

    const dry = runCli(env, ['--account', 'oldorphan'])
    expect(dry.status).toBe(0)
    expect(parseLines(dry.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'dry-run', ok: true, orphan: true, account: 'oldorphan',
      dirExists: true, topLevelEntries: ['data.txt'],
    })
    expect(existsSync(join(env.tenantRoot, 'oldorphan', 'data.txt'))).toBe(true)
    expect(existsSync(join(env.accessDir, 'cleanup-audit.log'))).toBe(false)

    const noYes = runCli(env, ['--account', 'oldorphan', '--apply'])
    expect(noYes.status).toBe(2)
    expect(parseLines(noYes.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'apply', ok: false, reason: 'confirmation-required',
    })
    expect(existsSync(join(env.tenantRoot, 'oldorphan', 'data.txt'))).toBe(true)

    const applied = runCli(env, ['--account', 'oldorphan', '--apply', '--yes'])
    expect(applied.status).toBe(0)
    const applyLine = parseLines(applied.stdout)[0]
    expect(applyLine).toMatchObject({
      kind: 'access.user.cleanup', mode: 'apply', ok: true, account: 'oldorphan',
      removed: ['data.txt'], failed: [], keptSharedPool: true, keptGlobalAttachments: true,
    })
    expect(existsSync(join(env.tenantRoot, 'oldorphan'))).toBe(false)
    expect(existsSync(join(env.tenantRoot, 'taken', 'keep.txt'))).toBe(true)
    const auditPath = join(env.accessDir, 'cleanup-audit.log')
    expect(existsSync(auditPath)).toBe(true)
    expect(statSync(auditPath).mode & 0o777).toBe(0o600)
    const auditLines = parseLines(readFileSync(auditPath, 'utf8'))
    expect(auditLines).toHaveLength(1)
    expect(auditLines[0]).toMatchObject({
      actor: 'cli:cleanup-account-dir', kind: 'access.user.cleanup', account: 'oldorphan', ok: true,
      detail: { reason: 'ok', retry: false, cleanup: { removed: ['data.txt'], failed: [] } },
    })
  })

  it('CLI scan 输出 pendingCleanup；dry-run 标注；apply --yes 使用持久绑定清理并清除 pending', () => {
    const env = makeCliEnv()
    const dbPath = join(env.accessDir, 'users.db')
    const store = new UserStore(dbPath)
    let pendingId = 0
    try {
      const admin = store.createUserWithSuffix({ account: 'admin', password: PASSWORD, role: 'admin' }).user
      const old = store.createUserWithSuffix({ account: 'pendingorphan', password: PASSWORD }).user
      pendingId = old.id
      const dir = join(env.tenantRoot, 'pendingorphan')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'pending.txt'), 'p')
      store.deleteUser(old.id, admin.id)
    } finally {
      store.close()
    }
    const scan = runCli(env, [])
    expect(scan.status).toBe(0)
    const scanLine = parseLines(scan.stdout)[0]
    expect(scanLine).toMatchObject({
      kind: 'access.cleanup.scan',
      pendingCleanupCount: 1,
      pendingCleanup: [{ id: pendingId, account: 'pendingorphan', osUser: `eterna-u${pendingId}` }],
    })
    expect(scanLine?.orphanDirs).toContain('pendingorphan')

    const dry = runCli(env, ['--account', 'pendingorphan'])
    expect(dry.status).toBe(0)
    expect(parseLines(dry.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'dry-run', ok: true, orphan: true, account: 'pendingorphan',
      pendingCleanup: { id: pendingId, account: 'pendingorphan', osUser: `eterna-u${pendingId}` },
    })
    expect(existsSync(join(env.tenantRoot, 'pendingorphan', 'pending.txt'))).toBe(true)

    const applied = runCli(env, ['--account', 'pendingorphan', '--apply', '--yes'])
    expect(applied.status).toBe(0)
    expect(parseLines(applied.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'apply', ok: true, account: 'pendingorphan',
      removed: ['pending.txt'], failed: [],
      pendingCleanupCleared: true,
      keptSharedPool: true, keptGlobalAttachments: true,
    })
    expect(existsSync(join(env.tenantRoot, 'pendingorphan'))).toBe(false)
    const reopened = new UserStore(dbPath)
    try {
      expect(reopened.pendingCleanupByAccount('pendingorphan')).toBeUndefined()
      expect(reopened.listPendingCleanups()).toEqual([])
    } finally {
      reopened.close()
    }
    const rescan = runCli(env, [])
    expect(rescan.status).toBe(0)
    expect(parseLines(rescan.stdout)[0]).toMatchObject({ pendingCleanup: [], pendingCleanupCount: 0 })
  })

  it('CLI 拒绝已存在账号/非法账号名；--apply --dry-run 互斥', () => {
    const env = makeCliEnv()
    const taken = runCli(env, ['--account', 'taken', '--apply', '--yes'])
    expect(taken.status).toBe(1)
    expect(parseLines(taken.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'apply', ok: false, account: 'taken',
      cleanup: { failed: [{ path: 'taken', reason: 'account-still-exists' }] },
    })
    expect(existsSync(join(env.tenantRoot, 'taken', 'keep.txt'))).toBe(true)

    const dryTaken = runCli(env, ['--account', 'taken'])
    expect(dryTaken.status).toBe(1)
    expect(parseLines(dryTaken.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', mode: 'dry-run', ok: false, orphan: false, reason: 'account-still-exists',
    })

    const invalid = runCli(env, ['--account', '../escape'])
    expect(invalid.status).toBe(1)
    expect(parseLines(invalid.stdout)[0]).toMatchObject({
      kind: 'access.user.cleanup', ok: false, reason: 'invalid-account-name',
    })

    const conflict = runCli(env, ['--account', 'oldorphan', '--apply', '--dry-run'])
    expect(conflict.status).toBe(2)
    expect(existsSync(join(env.tenantRoot, 'oldorphan', 'data.txt'))).toBe(true)
  })
})

