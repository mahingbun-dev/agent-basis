#!/usr/bin/env node
/**
 * 隔离③（B3）历史孤儿账号目录 / 残留 OS 用户清理 CLI（不启动 dsh 服务、不走 HTTP）。
 *
 * 用法：
 *   node scripts/cleanup-account-dir.mjs [--account <name>] [--dry-run | --apply [--yes]]
 *
 * - 不带 `--account`：只扫描并输出 JSON 行（stdout）：`<tenantRoot>` 下不在 users.db
 *   `users` 表的孤儿目录、`/etc/passwd` 中不匹配任何 `users.os_user` 的残留
 *   `eterna-u*` 系统用户，以及 `pending_cleanup` 持久待清理记录（`pendingCleanup` /
 *   `pendingCleanupCount`）；不删除任何内容。
 * - `--account <name>`：默认 dry-run（只输出计划 JSON，不删除）；`--apply` 复用
 *   `cleanupUser` 执行完整清理（账号目录 → userdel 前置校验 → 隔离元数据 → 清除
 *   `pending_cleanup`），并在 `<accessDir>/cleanup-audit.log` 追加 0600 审计 JSON 行。
 *   非交互/非 TTY 下 `--apply` 必须显式 `--yes`，否则拒绝执行。
 * - 账号名复用 `isValidAccountName` 白名单；路径经 `safeAccountRoot` 限定在 tenantRoot 下。
 * - 仅处理 users 表中已不存在的同名账号（同名重注册存在 → 拒绝）。
 */
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DatabaseSync } from 'node:sqlite'
import {
  activeProcessesOfUid,
  cleanupUser,
  listOsUsers,
  lookupOsUser,
} from '../packages/access/src/account-cleanup.ts'
import { isValidAccountName, safeAccountRoot } from '../packages/access/src/account-name.ts'
import { loadQuarantine, resolveAccessDir } from '../packages/access/src/isolation-quarantine.ts'
import { isDegradedMode } from '../packages/access/src/isolation-state.ts'
import { checkCleanupTargetInDb, ensurePendingCleanupSchema } from '../packages/access/src/store.ts'

const MIGRATE_STATE_FILE = 'isolation-migrate-state.json'
const AUDIT_LOG_FILE = 'cleanup-audit.log'
const OS_USER_PATTERN = /^eterna-u(\d+)$/u

function usage() {
  return [
    '用法: node scripts/cleanup-account-dir.mjs [--account <name>] [--dry-run] [--apply] [--yes]',
    '  不带 --account  列出孤儿账号目录与残留 eterna-u* 系统用户（只读扫描）',
    '  --account <name>  指定历史孤儿账号目录（默认 dry-run）',
    '  --dry-run         只打印清理计划，不删除（默认）',
    '  --apply           执行清理（非交互需同时给 --yes；会写 cleanup-audit.log）',
    '  --yes             确认执行 --apply',
  ].join('\n')
}

function parseArgs(argv) {
  let account
  let apply = false
  let dryRun = false
  let yes = false
  let help = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--account') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value.length === 0) return { error: '--account 缺少账号名' }
      account = value
      i += 1
    } else if (arg.startsWith('--account=')) {
      account = arg.slice('--account='.length)
      if (account.length === 0) return { error: '--account 缺少账号名' }
    } else if (arg === '--apply') apply = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--yes') yes = true
    else if (arg === '--help' || arg === '-h') help = true
    else return { error: `未知参数: ${String(arg)}` }
  }
  if (apply && dryRun) return { error: '--apply 与 --dry-run 不可同时使用' }
  if (apply && account === undefined) return { error: '--apply 需要显式 --account <name>（批量删除请人工核对后逐个处理）' }
  return { account, apply, dryRun: !apply, yes, help }
}

function resolveTenantRoot(env) {
  return env.ETERNA_TENANT_ROOT !== undefined && env.ETERNA_TENANT_ROOT !== ''
    ? resolve(env.ETERNA_TENANT_ROOT)
    : join(env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : process.cwd(), 'workspaces')
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function readUsersSnapshot(db) {
  const accounts = new Set()
  const ids = new Set()
  const osUsers = new Set()
  let hasOsColumns = true
  try {
    for (const row of db.prepare('SELECT id, account, os_user FROM users').all()) {
      accounts.add(row.account)
      ids.add(row.id)
      if (typeof row.os_user === 'string' && row.os_user !== '') osUsers.add(row.os_user)
    }
  } catch {
    hasOsColumns = false
    for (const row of db.prepare('SELECT id, account FROM users').all()) {
      accounts.add(row.account)
      ids.add(row.id)
    }
  }
  return { accounts, ids, osUsers, hasOsColumns }
}

function readPendingCleanup(db) {
  try {
    const rows = db.prepare('SELECT id, account, os_user, os_uid, created_at FROM pending_cleanup ORDER BY id').all()
    return rows.map((row) => {
      const osUid = typeof row.os_uid === 'number' && Number.isSafeInteger(row.os_uid) && row.os_uid > 0 ? row.os_uid : undefined
      return {
        id: row.id,
        account: row.account,
        osUser: row.os_user,
        ...(osUid === undefined ? {} : { osUid }),
        createdAt: row.created_at,
      }
    })
  } catch {
    // 旧库/只读库尚未建 pending_cleanup 表时视为无待清理记录。
    return []
  }
}

function listOrphanDirs(tenantRoot, accounts) {
  const result = []
  let entries
  try {
    entries = readdirSync(tenantRoot, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (accounts.has(entry.name)) continue
    result.push(entry.name)
  }
  return result.sort()
}

function listResidualOsUsers(snapshot) {
  const result = []
  for (const entry of listOsUsers()) {
    if (!OS_USER_PATTERN.test(entry.user)) continue
    const idMatch = entry.user.match(OS_USER_PATTERN)
    const id = idMatch !== null ? Number(idMatch[1]) : 0
    if (snapshot.osUsers.has(entry.user)) continue
    if (snapshot.hasOsColumns && snapshot.ids.has(id)) continue
    result.push(entry.user)
  }
  return result.sort()
}

function readMarker(accessDir, account) {
  try {
    const parsed = JSON.parse(readFileSync(join(accessDir, MIGRATE_STATE_FILE), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const accounts = parsed.accounts
    if (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts)) return undefined
    const marker = accounts[account]
    if (marker === null || typeof marker !== 'object' || Array.isArray(marker)) return undefined
    return marker
  } catch {
    return undefined
  }
}

function markerUserId(marker) {
  if (marker === undefined) return 0
  if (typeof marker.userId === 'number' && Number.isSafeInteger(marker.userId) && marker.userId > 0) return marker.userId
  if (typeof marker.osUser === 'string') {
    const match = marker.osUser.match(OS_USER_PATTERN)
    if (match !== null) {
      const id = Number(match[1])
      if (Number.isSafeInteger(id) && id > 0) return id
    }
  }
  return 0
}

function resolveOrphanId(account, rootPath, marker) {
  const fromMarker = markerUserId(marker)
  if (fromMarker > 0) return fromMarker
  for (const entry of listOsUsers()) {
    const match = entry.user.match(OS_USER_PATTERN)
    if (match === null) continue
    if (entry.home === undefined) continue
    if (resolve(entry.home) !== rootPath) continue
    const id = Number(match[1])
    if (Number.isSafeInteger(id) && id > 0) return id
  }
  return 0
}

function pendingBindingOf(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    account: row.account,
    osUser: row.os_user,
    ...(typeof row.os_uid === 'number' && Number.isSafeInteger(row.os_uid) && row.os_uid > 0
      ? { osUid: row.os_uid }
      : {}),
  }
}

function createStoreAdapter(db) {
  return {
    verifyCleanupTarget(id, account) {
      return checkCleanupTargetInDb(db, id, account)
    },
    osIdentityReferenced(id, osUser, uid) {
      const row = db.prepare('SELECT id FROM users WHERE id != ? AND (os_user = ? OR os_uid = ?) LIMIT 1')
        .get(id, osUser, uid)
      return row !== undefined
    },
    pendingCleanupOf(id, account) {
      try {
        const row = db.prepare('SELECT id, account, os_user, os_uid FROM pending_cleanup WHERE id = ? AND account = ?')
          .get(id, account)
        return pendingBindingOf(row)
      } catch {
        return undefined
      }
    },
    clearPendingCleanup(id, account) {
      if (account === undefined) {
        db.prepare('DELETE FROM pending_cleanup WHERE id = ?').run(id)
      } else {
        db.prepare('DELETE FROM pending_cleanup WHERE id = ? AND account = ?').run(id, account)
      }
    },
  }
}

function appendAudit(accessDir, event) {
  mkdirSync(accessDir, { recursive: true, mode: 0o700 })
  const logPath = join(accessDir, AUDIT_LOG_FILE)
  appendFileSync(logPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(logPath, 0o600)
  } catch {
    // 保留写入时模式。
  }
  return logPath
}

async function confirmApply(account) {
  if (!process.stdin.isTTY) return false
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await rl.question(`确认清理孤儿账号目录 ${account}（含 OS 用户/隔离元数据）? 输入 yes 继续: `)
    return answer.trim().toLowerCase() === 'yes'
  } finally {
    rl.close()
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.error !== undefined) {
    process.stderr.write(`${parsed.error}\n${usage()}\n`)
    process.exit(2)
  }
  if (parsed.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  const env = process.env
  const accessDir = resolveAccessDir(env)
  const dbPath = join(accessDir, 'users.db')
  if (!existsSync(dbPath)) {
    process.stderr.write(`users.db 不存在: ${dbPath}\n`)
    process.exit(1)
  }

  if (parsed.account === undefined) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const snapshot = readUsersSnapshot(db)
      const tenantRoot = resolveTenantRoot(env)
      const orphanDirs = listOrphanDirs(tenantRoot, snapshot.accounts)
      const residualOsUsers = listResidualOsUsers(snapshot)
      const pendingCleanup = readPendingCleanup(db)
      printJson({
        kind: 'access.cleanup.scan',
        orphanDirs,
        residualOsUsers,
        pendingCleanup,
        orphanDirCount: orphanDirs.length,
        residualOsUserCount: residualOsUsers.length,
        pendingCleanupCount: pendingCleanup.length,
      })
    } finally {
      db.close()
    }
    process.exit(0)
  }

  const account = parsed.account
  if (!isValidAccountName(account)) {
    printJson({ kind: 'access.user.cleanup', ok: false, account, reason: 'invalid-account-name', error: '账号名不符合白名单' })
    process.exit(1)
  }
  const tenantRoot = resolveTenantRoot(env)
  const rootPath = safeAccountRoot(tenantRoot, account)
  if (rootPath === undefined) {
    printJson({ kind: 'access.user.cleanup', ok: false, account, reason: 'path-outside-tenant-root', error: '账号目录解析越界' })
    process.exit(1)
  }

  if (parsed.dryRun) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const snapshot = readUsersSnapshot(db)
      const existing = db.prepare('SELECT id FROM users WHERE account = ?').get(account)
      if (existing !== undefined || snapshot.accounts.has(account)) {
        printJson({
          kind: 'access.user.cleanup',
          mode: 'dry-run',
          ok: false,
          orphan: false,
          account,
          reason: 'account-still-exists',
          accountId: existing?.id ?? null,
        })
        process.exitCode = 1
        return
      }
      const marker = readMarker(accessDir, account)
      const pending = readPendingCleanup(db).find(row => row.account === account)
      const id = pending !== undefined ? pending.id : resolveOrphanId(account, rootPath, marker)
      const osUser = id > 0 ? `eterna-u${id}` : undefined
      const osEntry = osUser === undefined ? undefined : lookupOsUser(osUser)
      let dirExists = false
      let dirIsSymlink = false
      let dirOwnerUid = null
      let topLevelEntries = []
      try {
        const stats = lstatSync(rootPath)
        dirExists = true
        dirIsSymlink = stats.isSymbolicLink()
        dirOwnerUid = stats.uid
        if (stats.isDirectory() && !stats.isSymbolicLink()) topLevelEntries = [...readdirSync(rootPath)].sort()
      } catch {
        dirExists = false
      }
      const quarantine = Object.prototype.hasOwnProperty.call(loadQuarantine(accessDir).accounts, account)
      printJson({
        kind: 'access.user.cleanup',
        mode: 'dry-run',
        ok: true,
        orphan: true,
        account,
        userId: id > 0 ? id : null,
        osUser: osUser ?? null,
        osUserPresent: osEntry !== undefined,
        osUserUid: osEntry?.uid ?? null,
        dirExists,
        dirIsSymlink,
        dirOwnerUid,
        topLevelEntries,
        hasMigrateMarker: marker !== undefined,
        quarantined: quarantine,
        pendingCleanup: pending ?? null,
      })
      return
    } finally {
      db.close()
    }
  }

  // --apply
  if (!parsed.yes) {
    if (!process.stdin.isTTY) {
      printJson({ kind: 'access.user.cleanup', mode: 'apply', ok: false, account, reason: 'confirmation-required', error: '非交互执行 --apply 必须显式提供 --yes' })
      process.exit(2)
    }
    const confirmed = await confirmApply(account)
    if (!confirmed) {
      printJson({ kind: 'access.user.cleanup', mode: 'apply', ok: false, account, reason: 'confirmation-declined', error: '已取消' })
      process.exit(2)
    }
  }

  const db = new DatabaseSync(dbPath)
  try {
    const existing = db.prepare('SELECT id FROM users WHERE account = ?').get(account)
    if (existing !== undefined) {
      const report = {
        removed: [],
        failed: [{ path: account, reason: 'account-still-exists', error: '账号仍存在于 users 表，拒绝清理孤儿目录' }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      }
      printJson({ kind: 'access.user.cleanup', mode: 'apply', ok: false, account, cleanup: report })
      try {
        appendAudit(accessDir, {
          at: new Date().toISOString(),
          actor: 'cli:cleanup-account-dir',
          kind: 'access.user.cleanup',
          account,
          ok: false,
          detail: { reason: 'account-still-exists', retry: false, cleanup: report },
        })
      } catch {
        // 审计写失败不吞掉主结论（stdout 已输出）。
      }
      process.exitCode = 1
      return
    }
    ensurePendingCleanupSchema(db)
    const marker = readMarker(accessDir, account)
    const pending = readPendingCleanup(db).find(row => row.account === account)
    const id = pending !== undefined ? pending.id : resolveOrphanId(account, rootPath, marker)
    const adapter = createStoreAdapter(db)
    const report = await cleanupUser(
      { id, account },
      {
        tenantRoot,
        accessDir,
        env,
        degraded: isDegradedMode(env),
        store: adapter,
        lookup: lookupOsUser,
        listOsUsers,
        activeProcesses: activeProcessesOfUid,
      },
    )
    const ok = report.failed.length === 0
    printJson({
      kind: 'access.user.cleanup',
      mode: 'apply',
      ok,
      account,
      userId: id > 0 ? id : null,
      removed: report.removed,
      failed: report.failed,
      ...(report.osUserDeleted === undefined ? {} : { osUserDeleted: report.osUserDeleted }),
      keptSharedPool: report.keptSharedPool,
      keptGlobalAttachments: report.keptGlobalAttachments,
      pendingCleanup: pending ?? null,
      pendingCleanupCleared: pending !== undefined && ok,
      cleanup: report,
    })
    try {
      appendAudit(accessDir, {
        at: new Date().toISOString(),
        actor: 'cli:cleanup-account-dir',
        kind: 'access.user.cleanup',
        account,
        ok,
        detail: {
          reason: ok ? 'ok' : (report.failed[0]?.reason ?? 'cleanup-failed'),
          retry: !ok,
          ...(id > 0 ? { targetId: id } : {}),
          cleanup: report,
        },
      })
    } catch (error) {
      process.stderr.write(`写审计日志失败: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    process.exitCode = ok ? 0 : 1
  } finally {
    db.close()
  }
}

await main()
