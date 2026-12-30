#!/usr/bin/env node
/**
 * 隔离① + P0-1 上线迁移脚本（开发 84 §2.1 / §2.4 / §5.3）。
 *
 * 仅非降级模式执行（`ETERNA_DEGRADED_MODE=1` → 跳过并输出 JSON）。
 * 幂等：遍历 users.db 的全部账号（可用 `--account <name>` 限定）：
 *   1. ensureAccountUser（已有 OS 用户只查不建；缺失则 useradd / 兜底写 passwd）
 *   2. 写回 users.os_uid / users.os_user（缺列先 ALTER TABLE ADD COLUMN）
 *   3. 建账号根与每账号 0700 临时目录 `<tenantRoot>/<账号>/.tmp`
 *   4. 递归 chown -R uid:gid（lstat，跳过符号链接）
 *   5. 若 `ETERNA_MIGRATE_WORKSPACE_PERMS`（默认 1）非 '0'：
 *      normalizeWorkspaceTree（账号根 0700 / .tmp 0700 / 目录 0755 / 文件 0644，有 x → 0755）
 *      否则只保证账号根与 .tmp 为 0700（P0-1 归一跳过）
 * `--dry-run` 不写文件、不改权限/属主、不建 OS 用户、不改 users.db。
 * 统计以 JSON 输出到 stdout；日志写 stderr。退出码 0 成功 / 1 失败 / 2 参数错误。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ensureAccountUser } from '../packages/access/src/os-identity.ts'
import { normalizeWorkspaceTree } from '../packages/access/src/workspace-permissions.ts'

const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9_.-]{2,32}$/

function parseArgs(argv) {
  let dryRun = false
  let account
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--account') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--account 缺少账号名')
      account = value
      i += 1
    } else if (arg.startsWith('--account=')) {
      account = arg.slice('--account='.length)
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, dryRun, account }
    } else {
      const error = new Error(`未知参数：${arg}`)
      error.code = 'ARGS'
      throw error
    }
  }
  if (account !== undefined && !ACCOUNT_NAME_PATTERN.test(account)) {
    const error = new Error(`非法账号名：${account}`)
    error.code = 'ARGS'
    throw error
  }
  return { help: false, dryRun, account }
}

function lookupOsUserByName(name) {
  const result = spawnSync('getent', ['passwd', name], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  const line = result.stdout.trim()
  if (line.length === 0) return undefined
  const fields = line.split(':')
  if (fields.length < 4 || fields[0] !== name) return undefined
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) return undefined
  return { uid, gid, user: name }
}

function ensureOsColumns(db) {
  const columns = db.prepare('PRAGMA table_info(users)').all()
  const names = new Set(columns.map(col => String(col.name)))
  if (!names.has('os_uid')) db.exec('ALTER TABLE users ADD COLUMN os_uid INTEGER')
  if (!names.has('os_user')) db.exec('ALTER TABLE users ADD COLUMN os_user TEXT')
}

function chownRecursive(root, uid, gid, options) {
  const result = { visited: 0, changed: 0, skipped: 0, errors: [] }
  const visit = (target) => {
    let stats
    try {
      stats = lstatSync(target)
    } catch (error) {
      result.errors.push(`lstat 失败(${relative(root, target) || '.'})：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    result.visited += 1
    if (stats.isSymbolicLink()) {
      result.skipped += 1
      return
    }
    if (stats.uid !== uid || stats.gid !== gid) {
      if (!options.dryRun) {
        try {
          chownSync(target, uid, gid)
          result.changed += 1
        } catch (error) {
          result.errors.push(`chown 失败(${relative(root, target) || '.'})：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        result.changed += 1
      }
    }
    if (!stats.isDirectory()) return
    let children
    try {
      children = readdirSync(target)
    } catch (error) {
      result.errors.push(`readdir 失败(${relative(root, target) || '.'})：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const child of [...children].sort()) visit(join(target, child))
  }
  visit(root)
  return result
}

function ensureMode(target, mode, options) {
  if (!existsSync(target)) return { changed: false, error: undefined }
  let stats
  try {
    stats = lstatSync(target)
  } catch (error) {
    return { changed: false, error: `lstat 失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (stats.isSymbolicLink()) return { changed: false, skippedSymlink: true, error: undefined }
  if ((stats.mode & 0o7777) === mode) return { changed: false, error: undefined }
  if (options.dryRun) return { changed: true, error: undefined }
  try {
    chmodSync(target, mode)
    return { changed: true, error: undefined }
  } catch (error) {
    return { changed: false, error: `chmod 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function runMigration(env = process.env, options = {}) {
  const dryRun = options.dryRun === true
  const accountFilter = options.account
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  const tenantRoot = resolve(env['ETERNA_TENANT_ROOT'] ?? join(dshHome, 'workspaces'))
  const accessDir = env['ETERNA_ACCESS_DIR'] ? resolve(env['ETERNA_ACCESS_DIR']) : join(dshHome, 'access')
  const dbPath = join(accessDir, 'users.db')
  const permNormalize = env['ETERNA_MIGRATE_WORKSPACE_PERMS'] !== '0'
  const stats = {
    ok: true,
    degraded: false,
    skipped: false,
    dryRun,
    permNormalize,
    accounts: [],
    errors: [],
  }
  if (accountFilter !== undefined) stats.accountFilter = accountFilter

  if (env['ETERNA_DEGRADED_MODE'] === '1') {
    stats.degraded = true
    stats.skipped = true
    stats.reason = 'ETERNA_DEGRADED_MODE=1'
    return stats
  }
  if (!existsSync(dbPath)) {
    stats.skipped = true
    stats.reason = 'users.db 不存在'
    return stats
  }

  const envForNormalize = { ...env, ETERNA_TENANT_ROOT: tenantRoot, ETERNA_DEGRADED_MODE: '0' }
  const log = (message) => { process.stderr.write(`[migrate-isolation] ${message}\n`) }
  const osLookup = typeof options.lookup === 'function' ? options.lookup : lookupOsUserByName

  let db
  try {
    db = dryRun ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
    if (!dryRun) ensureOsColumns(db)
    const columns = db.prepare('PRAGMA table_info(users)').all()
    if (!Array.isArray(columns) || columns.length === 0) {
      stats.ok = false
      stats.errors.push('users 表不存在')
      return stats
    }
    const names = new Set(columns.map(col => String(col.name)))
    const select = names.has('os_uid')
      ? `SELECT id, account, os_uid${names.has('os_user') ? ', os_user' : ''} FROM users ORDER BY id`
      : 'SELECT id, account FROM users ORDER BY id'
    const rows = db.prepare(select).all()
    const accountById = new Map()
    for (const row of rows) accountById.set(Number(row.id), String(row.account))
    const targets = accountFilter === undefined
      ? rows
      : rows.filter(row => String(row.account) === accountFilter)
    if (accountFilter !== undefined && targets.length === 0) {
      stats.ok = false
      stats.errors.push(`未找到账号：${accountFilter}`)
      return stats
    }
    if (!dryRun) db.exec('BEGIN')
    let updateStatement
    try {
      for (const row of targets) {
        const userId = Number(row.id)
        const account = typeof row.account === 'string' ? row.account : ''
        const accountStats = {
          account,
          userId,
          osUser: undefined,
          uid: undefined,
          gid: undefined,
          osUserAction: 'unknown',
          osUidUpdated: false,
          createdRoot: false,
          createdTmp: false,
          chown: undefined,
          permissions: undefined,
          rootMode: undefined,
          tmpMode: undefined,
          errors: [],
        }
        if (!Number.isSafeInteger(userId) || userId <= 0) {
          accountStats.errors.push('非法用户编号')
          stats.errors.push(`${account || String(row.id)}：非法用户编号`)
          stats.accounts.push(accountStats)
          continue
        }
        if (!ACCOUNT_NAME_PATTERN.test(account)) {
          accountStats.errors.push('非法账号名')
          stats.errors.push(`${account || String(userId)}：非法账号名`)
          stats.accounts.push(accountStats)
          continue
        }
        let identity
        let lookupBefore
        try {
          lookupBefore = osLookup(`eterna-u${String(userId)}`)
          if (dryRun) {
            if (lookupBefore !== undefined) {
              identity = lookupBefore
              accountStats.osUserAction = 'existing'
            } else {
              accountStats.osUserAction = 'would-create'
            }
          } else {
            identity = ensureAccountUser(userId, {
              tenantRoot,
              accountOf: (id) => accountById.get(id),
              lookup: (name) => osLookup(name),
            })
            accountStats.osUserAction = lookupBefore === undefined ? 'created' : 'existing'
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          accountStats.errors.push(`OS 身份处理失败：${message}`)
          stats.errors.push(`${account}：OS 身份处理失败：${message}`)
        }
        if (identity !== undefined) {
          accountStats.osUser = identity.user ?? `eterna-u${String(userId)}`
          accountStats.uid = identity.uid
          accountStats.gid = identity.gid
          const changedUid = row.os_uid !== identity.uid || row.os_user !== accountStats.osUser
          if (changedUid) {
            if (dryRun) {
              accountStats.osUidUpdated = true
            } else {
              try {
                if (updateStatement === undefined) {
                  updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
                }
                updateStatement.run(identity.uid, accountStats.osUser, userId)
                accountStats.osUidUpdated = true
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                accountStats.errors.push(`写回 os_uid 失败：${message}`)
                stats.errors.push(`${account}：写回 os_uid 失败：${message}`)
              }
            }
          }
        }

        const root = join(tenantRoot, account)
        const tmpDir = join(root, '.tmp')
        const rootExists = existsSync(root)
        const tmpExists = existsSync(tmpDir)
        if (!dryRun) {
          try {
            if (!rootExists) {
              mkdirSync(root, { recursive: true, mode: 0o700 })
              accountStats.createdRoot = true
            }
            if (!tmpExists) {
              mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
              accountStats.createdTmp = true
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            accountStats.errors.push(`创建目录失败：${message}`)
            stats.errors.push(`${account}：创建目录失败：${message}`)
          }
        } else {
          if (!rootExists) accountStats.createdRoot = true
          if (!tmpExists) accountStats.createdTmp = true
        }

        if (identity !== undefined) {
          if (existsSync(root)) {
            const chownResult = chownRecursive(root, identity.uid, identity.gid, { dryRun })
            accountStats.chown = {
              visited: chownResult.visited,
              changed: chownResult.changed,
              skipped: chownResult.skipped,
              errors: chownResult.errors,
            }
            for (const message of chownResult.errors) {
              accountStats.errors.push(message)
              stats.errors.push(`${account}：${message}`)
            }
          }
          if (permNormalize) {
            if (existsSync(root)) {
              const noop = () => {}
              const tree = normalizeWorkspaceTree(root, {
                tenantRoot,
                uid: identity.uid,
                gid: identity.gid,
                env: envForNormalize,
                ...(dryRun ? { chmod: noop, chown: noop } : {}),
                log: (message) => {
                  accountStats.errors.push(message)
                  stats.errors.push(`${account}：${message}`)
                },
              })
              accountStats.permissions = { ...tree, skippedByEnv: false }
            } else {
              accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, missingRoot: true }
            }
          } else {
            accountStats.permissions = { skippedByEnv: true }
            if (existsSync(root)) {
              const rootMode = ensureMode(root, 0o700, { dryRun })
              const tmpMode = existsSync(tmpDir) ? ensureMode(tmpDir, 0o700, { dryRun }) : { changed: false, error: undefined }
              accountStats.rootMode = { desired: '0700', changed: rootMode.changed, ...(rootMode.error ? { error: rootMode.error } : {}) }
              accountStats.tmpMode = { desired: '0700', changed: tmpMode.changed, ...(tmpMode.error ? { error: tmpMode.error } : {}) }
              if (rootMode.error) {
                accountStats.errors.push(rootMode.error)
                stats.errors.push(`${account}：${rootMode.error}`)
              }
              if (tmpMode.error) {
                accountStats.errors.push(tmpMode.error)
                stats.errors.push(`${account}：${tmpMode.error}`)
              }
            }
          }
        }
        stats.accounts.push(accountStats)
      }
      if (!dryRun) db.exec('COMMIT')
    } catch (error) {
      if (!dryRun) {
        try { db.exec('ROLLBACK') } catch { /* 回滚失败保留原始异常 */ }
      }
      throw error
    }
    stats.ok = stats.errors.length === 0
    return stats
  } catch (error) {
    stats.ok = false
    stats.errors.push(error instanceof Error ? error.message : String(error))
    return stats
  } finally {
    try {
      db?.close()
    } catch {
      // 关闭失败不影响统计结果。
    }
  }
}

async function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`[migrate-isolation] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    process.stdout.write('usage: migrate-isolation.mjs [--dry-run] [--account <name>]\n')
    return
  }
  const stats = await runMigration(process.env, {
    dryRun: parsed.dryRun,
    ...(parsed.account !== undefined ? { account: parsed.account } : {}),
  })
  if (stats.degraded) process.stderr.write('[migrate-isolation] 降级模式：跳过迁移/权限归一\n')
  process.stdout.write(`${JSON.stringify(stats)}\n`)
  process.exitCode = stats.ok ? 0 : 1
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[migrate-isolation] 执行异常：${error instanceof Error ? error.message : String(error)}\n`)
    process.stdout.write(`${JSON.stringify({ ok: false, errors: [error instanceof Error ? error.message : String(error)] })}\n`)
    process.exitCode = 1
  })
}

export { parseArgs }
