#!/usr/bin/env node
/**
 * 隔离① + P0-1 上线迁移脚本（开发 84 §2.1 / §2.4 / §5.3）。
 *
 * 仅非降级模式执行（`ETERNA_DEGRADED_MODE=1` → 跳过并输出 JSON）。
 * 两阶段（m-6）：
 * - `--prepare`（自检前最小修复）：只做账号根/.tmp 校验/重建、OS 身份补分配、账号根/.tmp
 *   属主与 0700 修复、写回 os_uid；不做全树 chown/权限归一、不写完成标记、不清历史隔离记录。
 *   已完成迁移（完成标记存在且身份一致）但账号根/.tmp 权限/属主/类型异常的账号按账号隔离，
 *   不自动修复（fail-closed）；人工修复后再次运行 --prepare 会清掉该隔离记录。
 * - 默认（自检通过后全量迁移）：全树 chown + P0-1 权限归一 + 写完成标记并清隔离记录；
 *   同样对“完成标记存在但账号根/.tmp 漂移”的账号隔离且不自动修复。
 * 幂等：遍历 users.db 的全部账号（可用 `--account <name>` 限定）：
 *   1. 账号根与 `.tmp` 校验/修复：账号根必须是非符号链接真实目录；`.tmp` 为符号链接
 *      或非目录（普通文件/FIFO 等）时 `lstat` 确认后安全 unlink 并重建 0700 真实目录
 *   2. ensureAccountUser（已有 OS 用户只查不建；缺失则 useradd / 兜底写 passwd）
 *   3. 单次遍历同时做 chown（lstat，跳过符号链接）与 P0-1 权限归一
 *      （账号根 0700 / .tmp 0700 / 目录 0755 / 文件 0644，有 x → 0755）
 *      `ETERNA_MIGRATE_WORKSPACE_PERMS=0` 跳过归一，只 chown 并保账号根/.tmp 0700
 *   4. 成功后才写回 users.os_uid / users.os_user（缺列先 ALTER TABLE ADD COLUMN）；
 *      失败账号不写 os_uid/UPD 并进入账号级隔离名单 `access/isolation-quarantine.json`
 *      （不导致全实例降级；登录/终端/子进程解析拒绝该账号）
 *   5. 版本/完成标记快路径：`access/isolation-migrate-state.json` 命中且账号根/.tmp
 *      仍为真实目录 0700、属主一致时跳过全树遍历；新账号或 `--force` 重跑；
 *      `--account` 只更新该账号并保留其他账号 marker。
 *      完成标记只在“非 dry-run + 非 --prepare + 全量迁移成功 + P0-1 归一启用
 *      （ETERNA_MIGRATE_WORKSPACE_PERMS!=0）”时写入；`--force` 成功同样写入。
 * `--dry-run` 不写状态/隔离名单/权限/属主、不建 OS 用户、不改 users.db。
 * 统计以 JSON 输出到 stdout；日志与错误写 stderr。
 * 退出码 0 = 无全局致命错误（单账号隔离、完成标记写入失败仍为 0；标记写入失败只记
 * WARNING 到 stderr/JSON `warnings`，不撤销已提交的权限/属主/os_uid 修改，下次启动全量重跑）；
 * 1 = 全局错误（DB/表/事务/隔离名单写入失败等）；2 参数错误。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ensureAccountUser } from '../packages/access/src/os-identity.ts'
import { normalizeWorkspaceTree } from '../packages/access/src/workspace-permissions.ts'
import {
  ACCOUNT_NAME_PATTERN,
  isLegacyInvalidAccountName,
  suggestedAccountName,
} from '../packages/access/src/account-name.ts'
import { validatedUserRoot } from '../packages/access/src/account-root.ts'
import { loadQuarantine, updateQuarantine } from '../packages/access/src/isolation-quarantine.ts'
const MIGRATION_STATE_VERSION = 1
const MIGRATION_STATE_FILE = 'isolation-migrate-state.json'

function parseArgs(argv) {
  let dryRun = false
  let force = false
  let prepare = false
  let account
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--force') force = true
    else if (arg === '--prepare') prepare = true
    else if (arg === '--account') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--account 缺少账号名')
      account = value
      i += 1
    } else if (arg.startsWith('--account=')) {
      account = arg.slice('--account='.length)
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, dryRun, force, prepare, account }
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
  return { help: false, dryRun, force, prepare, account }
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
  const additions = [
    ['os_uid', 'ALTER TABLE users ADD COLUMN os_uid INTEGER'],
    ['os_user', 'ALTER TABLE users ADD COLUMN os_user TEXT'],
  ]
  for (const [name, ddl] of additions) {
    if (names.has(name)) continue
    try {
      db.exec(ddl)
    } catch (error) {
      // m-14：并发迁移时另一侧可能已补列；duplicate column 视为已满足，其余错误抛出。
      const message = error instanceof Error ? error.message : String(error)
      if (/duplicate column/iu.test(message)) continue
      throw error
    }
  }
}

/** 账号根路径边界（M-1 / M-2）：与运行期共用 validatedUserRoot 唯一来源。 */
function safeAccountRoot(tenantRoot, account) {
  try {
    return validatedUserRoot(tenantRoot, account)
  } catch {
    return undefined
  }
}

function chownRecursive(root, uid, gid, options) {
  const result = { visited: 0, changed: 0, skipped: 0, errors: [] }
  // M-1：入口边界校验，越界（如 `..`/绝对路径）直接拒绝，绝不 chown 租户根外路径。
  const tenantRoot = options?.tenantRoot
  const account = options?.account
  if (typeof tenantRoot !== 'string' || typeof account !== 'string' || safeAccountRoot(resolve(tenantRoot), account) !== resolve(root)) {
    result.errors.push(`chownRecursive 路径越界：${String(root)}`)
    return result
  }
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
      children = readdirSync(target, { withFileTypes: true })
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      result.errors.push(`readdir 失败(${relative(root, target) || '.'})：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const child of children) visit(join(target, child))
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

function loadMigrationState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.version === MIGRATION_STATE_VERSION
      && parsed.accounts && typeof parsed.accounts === 'object') {
      return parsed
    }
  } catch {
    // 缺失/损坏按无标记处理（全量重跑）。
  }
  return { version: MIGRATION_STATE_VERSION, accounts: {} }
}

function saveMigrationState(statePath, state) {
  const tmp = `${statePath}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      // 保留创建模式。
    }
    renameSync(tmp, statePath)
    return undefined
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件可能未创建或已清理。
    }
    return error instanceof Error ? error.message : String(error)
  }
}

function lookupIdentity(osLookup, name) {
  try {
    const found = osLookup(name)
    if (found !== undefined && found !== null
      && Number.isSafeInteger(found.uid) && found.uid > 0
      && Number.isSafeInteger(found.gid) && found.gid > 0) {
      return found
    }
  } catch {
    // 查询失败按身份未知处理（走未完成迁移路径，由 ensureAccountUser 重试/报错）。
  }
  return undefined
}

function modeText(mode) {
  return `0${(mode & 0o7777).toString(8).padStart(3, '0')}`
}

/** 完成标记健康条件：账号根与 .tmp 均为真实目录、0700、属主一致。返回失败原因。 */
function checkMarkerRootHealth(root, tmpDir, identity) {
  const targets = [[root, '账号根'], [tmpDir, '.tmp']]
  for (const [target, label] of targets) {
    let stats
    try {
      stats = lstatSync(target)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { healthy: false, detail: `${label}缺失` }
      }
      return { healthy: false, detail: `lstat ${label}失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return { healthy: false, detail: `${label}不是真实目录` }
    }
    if ((stats.mode & 0o7777) !== 0o700) {
      return { healthy: false, detail: `${label}权限异常（mode=${modeText(stats.mode)}，期望 0700）` }
    }
    if (stats.uid !== identity.uid || stats.gid !== identity.gid) {
      return { healthy: false, detail: `${label}属主不匹配（期望 ${String(identity.uid)}:${String(identity.gid)}，实际 ${String(stats.uid)}:${String(stats.gid)}）` }
    }
  }
  return { healthy: true, detail: 'ok' }
}

/** --prepare 最小修复：只修账号根与 .tmp 的属主/0700（自检前置），不遍历子树。 */
function repairAccountRootTopLevel(root, tmpDir, identity, options) {
  const result = {
    rootMode: { desired: '0700', changed: false },
    tmpMode: { desired: '0700', changed: false },
    errors: [],
  }
  for (const [target, label, key] of [[root, '账号根', 'rootMode'], [tmpDir, '.tmp', 'tmpMode']]) {
    let stats
    try {
      stats = lstatSync(target)
    } catch (error) {
      if (options.dryRun && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        result[key] = { desired: '0700', changed: true }
        continue
      }
      const message = `lstat ${label}失败：${error instanceof Error ? error.message : String(error)}`
      result[key] = { desired: '0700', changed: false, error: message }
      result.errors.push(message)
      continue
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      const message = `${label}不是真实目录`
      result[key] = { desired: '0700', changed: false, error: message }
      result.errors.push(message)
      continue
    }
    let chownError
    if (stats.uid !== identity.uid || stats.gid !== identity.gid) {
      if (options.dryRun) {
        result[key].chownChanged = true
      } else {
        try {
          chownSync(target, identity.uid, identity.gid)
        } catch (error) {
          chownError = `chown ${label}失败：${error instanceof Error ? error.message : String(error)}`
          result.errors.push(chownError)
        }
      }
    }
    let modeChanged = false
    let chmodError
    if ((stats.mode & 0o7777) !== 0o700) {
      modeChanged = true
      if (!options.dryRun) {
        try {
          chmodSync(target, 0o700)
        } catch (error) {
          chmodError = `chmod ${label}失败：${error instanceof Error ? error.message : String(error)}`
          result.errors.push(chmodError)
        }
      }
    }
    result[key] = {
      desired: '0700',
      changed: modeChanged,
      ...(chownError ? { error: chownError } : {}),
      ...(chmodError ? { error: chmodError } : {}),
    }
  }
  return result
}

/** 快路径前置：标记版本/uid/gid/tenantRoot 匹配，且账号根与 .tmp 仍为真实 0700 目录、属主一致。 */
function canFastPath(entry, identity, tenantRoot, permNormalize) {
  if (!entry || !identity || !permNormalize) return false
  if (entry.version !== MIGRATION_STATE_VERSION) return false
  if (entry.tenantRoot !== tenantRoot) return false
  if (entry.uid !== identity.uid || entry.gid !== identity.gid) return false
  const root = safeAccountRoot(tenantRoot, entry.account)
  if (root === undefined) return false
  return checkMarkerRootHealth(root, join(root, '.tmp'), identity).healthy
}

export async function runMigration(env = process.env, options = {}) {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const prepare = options.prepare === true
  const accountFilter = options.account
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  const tenantRoot = resolve(env['ETERNA_TENANT_ROOT'] ?? join(dshHome, 'workspaces'))
  const accessDir = env['ETERNA_ACCESS_DIR'] ? resolve(env['ETERNA_ACCESS_DIR']) : join(dshHome, 'access')
  const dbPath = join(accessDir, 'users.db')
  const statePath = join(accessDir, MIGRATION_STATE_FILE)
  const permNormalize = env['ETERNA_MIGRATE_WORKSPACE_PERMS'] !== '0'
  const stats = {
    ok: true,
    fatal: false,
    degraded: false,
    skipped: false,
    dryRun,
    prepare,
    permNormalize,
    tenantRoot,
    accounts: [],
    errors: [],
    fatalErrors: [],
    warnings: [],
    quarantined: [],
    legacyAccounts: [],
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
  const osLookup = typeof options.lookup === 'function' ? options.lookup : lookupOsUserByName
  const migrationState = loadMigrationState(statePath)
  const existingQuarantine = loadQuarantine(accessDir)
  const nextAccountsState = { ...migrationState.accounts }
  const quarantineUpdates = {}
  const quarantineClears = []
  let stateDirty = false
  let fatalError = false

  let db
  try {
    db = dryRun ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
    } catch {
      // 旧版 node:sqlite 不支持该 pragma 时退回默认；后续 duplicate column 容错仍生效。
    }
    if (!dryRun) ensureOsColumns(db)
    const columns = db.prepare('PRAGMA table_info(users)').all()
    if (!Array.isArray(columns) || columns.length === 0) {
      stats.fatal = true
      stats.ok = false
      stats.fatalErrors.push('users 表不存在')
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
      stats.fatal = true
      stats.ok = false
      stats.fatalErrors.push(`未找到账号：${accountFilter}`)
      stats.errors.push(`未找到账号：${accountFilter}`)
      return stats
    }
    if (!dryRun) db.exec('BEGIN IMMEDIATE')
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
        stats.accounts.push(accountStats)

        const quarantineAccount = (message, extra = {}) => {
          accountStats.errors.push(message)
          accountStats.quarantined = true
          Object.assign(accountStats, extra)
          stats.errors.push(`${account || String(row.id)}：${message}`)
          if (!dryRun) {
            stats.quarantined.push(account)
            quarantineUpdates[account] = message
            // 失败账号不得残留在已迁移名单中（半迁移状态下次可重试）。
            if (account in nextAccountsState) {
              delete nextAccountsState[account]
              stateDirty = true
            }
          } else {
            stats.quarantined.push(account)
          }
        }
        // “完成标记存在但账号根/.tmp 漂移”：保留完成标记（下次启动仍按漂移隔离，必须人工修复
        // 属主/权限后才会恢复），不自动修复。
        const quarantineDriftAccount = (message) => {
          accountStats.errors.push(message)
          accountStats.quarantined = true
          accountStats.markerDrift = true
          stats.errors.push(`${account || String(row.id)}：${message}`)
          stats.quarantined.push(account)
          if (!dryRun) quarantineUpdates[account] = message
        }

        if (!Number.isSafeInteger(userId) || userId <= 0) {
          quarantineAccount('非法用户编号')
          continue
        }
        if (!ACCOUNT_NAME_PATTERN.test(account)) {
          if (isLegacyInvalidAccountName(account)) {
            const suggestion = suggestedAccountName(account, userId)
            const sql = `UPDATE users SET account='${suggestion.replaceAll("'", "''")}' WHERE id=${String(userId)}`
            const message = `遗留非法账号名（旧规则合法但新规则要求首字符为字母/数字；已隔离并跳过迁移，不建 OS 用户/不 chown）：请改名后重试：${sql}`
            quarantineAccount(message, {
              legacyAccount: true,
              suggestedAccount: suggestion,
              renameSql: sql,
            })
            stats.legacyAccounts.push({
              id: userId,
              account,
              suggestedAccount: suggestion,
              renameSql: sql,
              renameDirectory: `mv "${tenantRoot}/${account}" "${tenantRoot}/${suggestion}"`,
              osUser: `eterna-u${String(userId)}`,
            })
          } else {
            quarantineAccount('非法账号名')
          }
          continue
        }
        const root = safeAccountRoot(tenantRoot, account)
        if (root === undefined) {
          quarantineAccount('账号路径越界（拒绝 chmod/chown）')
          continue
        }
        const tmpDir = join(root, '.tmp')

        // ── 0. 已完成迁移标记识别（m-6/C-1）：标记版本/tenantRoot/账号/uid/gid 均与当前
        // OS 身份一致 = 该账号此前已完成全量迁移。此时账号根或 .tmp 被改权限/属主/类型/缺失，
        // 一律按账号隔离且不自动修复（no false allow）；人工修复权限/属主后再次运行 --prepare
        // 会确认健康并清除该隔离记录（可恢复，不永久锁死）。
        const markerEntry = migrationState.accounts[account]
        const markerCandidate = markerEntry !== null && typeof markerEntry === 'object'
          && markerEntry.version === MIGRATION_STATE_VERSION
          && markerEntry.tenantRoot === tenantRoot
          && markerEntry.account === account
        const markerPreLookup = markerCandidate ? lookupIdentity(osLookup, `eterna-u${String(userId)}`) : undefined
        const markerMatchesIdentity = markerPreLookup !== undefined
          && Number(markerEntry.uid) === markerPreLookup.uid
          && Number(markerEntry.gid) === markerPreLookup.gid
        if (markerMatchesIdentity) {
          const health = checkMarkerRootHealth(root, tmpDir, markerPreLookup)
          if (!health.healthy) {
            quarantineDriftAccount(`迁移完成标记已存在但账号根/.tmp 异常（已隔离，不自动修复；请人工修复属主/权限后重启）：${health.detail}`)
            continue
          }
          if (prepare) {
            accountStats.prepared = true
            accountStats.markerState = 'complete-healthy'
            accountStats.osUserAction = 'existing'
            accountStats.osUser = markerPreLookup.user ?? `eterna-u${String(userId)}`
            accountStats.uid = markerPreLookup.uid
            accountStats.gid = markerPreLookup.gid
            accountStats.chown = { visited: 0, changed: 0, skipped: 0, errors: [] }
            accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, skippedByEnv: false, fastPath: true }
            const markerChangedUid = row.os_uid !== markerPreLookup.uid || row.os_user !== accountStats.osUser
            if (markerChangedUid) {
              if (dryRun) {
                accountStats.osUidUpdated = true
              } else {
                try {
                  if (updateStatement === undefined) {
                    updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
                  }
                  updateStatement.run(markerPreLookup.uid, accountStats.osUser, userId)
                  accountStats.osUidUpdated = true
                } catch (error) {
                  quarantineAccount(`写回 os_uid 失败：${error instanceof Error ? error.message : String(error)}`)
                  continue
                }
              }
            }
            if (!dryRun) quarantineClears.push(account)
            continue
          }
        }
        if (markerCandidate && !markerMatchesIdentity) {
          quarantineDriftAccount('迁移完成标记已存在但 OS 身份缺失或与标记不一致（已隔离，不自动修复；请人工核查后重启）')
          continue
        }

        // ── 1. 账号根 / .tmp 预先校验与可修复重建（在 OS 用户/DB 写入之前）──
        let rootExists = false
        try {
          const rootStat = lstatSync(root)
          rootExists = true
          if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
            quarantineAccount(`账号根不是真实目录（拒绝符号链接/非目录）：${root}`)
            continue
          }
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            quarantineAccount(`lstat 账号根失败：${error instanceof Error ? error.message : String(error)}`)
            continue
          }
        }
        if (dryRun && !rootExists) {
          accountStats.createdRoot = true
        }
        let tmpExists = false
        let tmpSymlink = false
        let remediatedTmp = false
        if (rootExists) {
          let tmpStat
          try {
            tmpStat = lstatSync(tmpDir)
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
              quarantineAccount(`lstat .tmp 失败：${error instanceof Error ? error.message : String(error)}`)
              continue
            }
          }
          if (tmpStat !== undefined) {
            if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) {
              tmpSymlink = tmpStat.isSymbolicLink()
              remediatedTmp = true
              if (dryRun) {
                accountStats.remediatedTmp = true
                accountStats.createdTmp = true
              } else {
                try {
                  // lstat 已确认非目录（符号链接/普通文件/FIFO 等）；unlink 删除目录项本身，
                  // 不跟随符号链接、不触碰目标。
                  unlinkSync(tmpDir)
                  accountStats.remediatedTmp = true
                } catch (error) {
                  quarantineAccount(`移除 .tmp 符号链接/非目录失败：${error instanceof Error ? error.message : String(error)}`)
                  continue
                }
              }
            } else {
              tmpExists = true
            }
          }
        }
        if (!dryRun) {
          try {
            if (!rootExists) {
              mkdirSync(root, { recursive: true, mode: 0o700 })
              accountStats.createdRoot = true
              rootExists = true
            }
            if (!tmpExists) {
              mkdirSync(tmpDir, { mode: 0o700 })
              accountStats.createdTmp = true
              tmpExists = true
            }
          } catch (error) {
            quarantineAccount(`创建目录失败：${error instanceof Error ? error.message : String(error)}`)
            continue
          }
        } else {
          if (!tmpExists && !tmpSymlink) accountStats.createdTmp = true
        }

        // ── 2. OS 身份（失败按账号隔离，不影响其他账号）──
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
          quarantineAccount(`OS 身份处理失败：${message}`)
          continue
        }
        if (identity !== undefined) {
          accountStats.osUser = identity.user ?? `eterna-u${String(userId)}`
          accountStats.uid = identity.uid
          accountStats.gid = identity.gid
        }

        // ── 3a. --prepare：仅账号根/.tmp 最小修复（不做全树归一/不写完成标记）──
        const changedUid = identity !== undefined
          && (row.os_uid !== identity.uid || row.os_user !== accountStats.osUser)
        if (prepare) {
          accountStats.prepared = true
          if (identity === undefined) {
            quarantineAccount('OS 身份不可用（无法修复账号根属主）')
            continue
          }
          const top = repairAccountRootTopLevel(root, tmpDir, identity, { dryRun })
          accountStats.rootMode = top.rootMode
          accountStats.tmpMode = top.tmpMode
          accountStats.chown = { visited: 0, changed: 0, skipped: 0, errors: [] }
          accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, skippedByEnv: false, prepare: true }
          for (const message of top.errors) {
            accountStats.errors.push(message)
            stats.errors.push(`${account}：${message}`)
          }
          if (accountStats.errors.length > 0) {
            accountStats.quarantined = true
            if (!dryRun) {
              const reason = accountStats.errors.join('；')
              stats.quarantined.push(account)
              quarantineUpdates[account] = reason
              if (account in nextAccountsState) {
                delete nextAccountsState[account]
                stateDirty = true
              }
            } else {
              stats.quarantined.push(account)
            }
            continue
          }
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
                quarantineAccount(`写回 os_uid 失败：${error instanceof Error ? error.message : String(error)}`)
                continue
              }
            }
          }
          continue
        }

        // ── 3b. 快路径或全量 chown / P0-1 权限归一 ──
        const canSkip = !dryRun && !force && accountFilter === undefined && identity !== undefined
          && !remediatedTmp && !(account in existingQuarantine)
          && canFastPath({ ...migrationState.accounts[account], account }, identity, tenantRoot, permNormalize)
        if (canSkip) {
          accountStats.fastPath = true
          accountStats.chown = { visited: 0, changed: 0, skipped: 0, errors: [] }
          accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, skippedByEnv: false, fastPath: true }
          nextAccountsState[account] = migrationState.accounts[account]
          if (changedUid) {
            try {
              if (updateStatement === undefined) {
                updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
              }
              updateStatement.run(identity.uid, accountStats.osUser, userId)
              accountStats.osUidUpdated = true
            } catch (error) {
              quarantineAccount(`写回 os_uid 失败：${error instanceof Error ? error.message : String(error)}`)
              continue
            }
          }
          quarantineClears.push(account)
          continue
        }

        const accountErrorsBefore = accountStats.errors.length
        if (identity !== undefined) {
          if (existsSync(root)) {
            if (permNormalize) {
              const noop = () => {}
              const tree = normalizeWorkspaceTree(root, {
                tenantRoot,
                uid: identity.uid,
                gid: identity.gid,
                env: envForNormalize,
                reportChown: true,
                chownTmpSubtree: true,
                ...(dryRun ? { chmod: noop, chown: noop } : {}),
                log: (message) => {
                  accountStats.errors.push(message)
                  stats.errors.push(`${account}：${message}`)
                },
              })
              accountStats.chown = tree.chown
              accountStats.permissions = { scanned: tree.scanned, changed: tree.changed, skipped: tree.skipped, skippedByEnv: false }
            } else {
              const chownResult = chownRecursive(root, identity.uid, identity.gid, {
                dryRun,
                tenantRoot,
                account,
              })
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
              accountStats.permissions = { skippedByEnv: true }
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
          } else {
            if (permNormalize) accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, missingRoot: true }
            else accountStats.permissions = { skippedByEnv: true }
          }
        }

        if (accountStats.errors.length !== accountErrorsBefore) {
          accountStats.quarantined = true
          if (!dryRun) {
            const reason = accountStats.errors.join('；')
            stats.quarantined.push(account)
            quarantineUpdates[account] = reason
            if (account in nextAccountsState) {
              delete nextAccountsState[account]
              stateDirty = true
            }
          } else {
            stats.quarantined.push(account)
          }
          continue
        }

        // ── 4. 成功后才写回 os_uid/os_user 与完成标记；清掉历史隔离记录 ──
        if (identity !== undefined && !dryRun) {
          if (changedUid) {
            try {
              if (updateStatement === undefined) {
                updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_user = ? WHERE id = ?')
              }
              updateStatement.run(identity.uid, accountStats.osUser, userId)
              accountStats.osUidUpdated = true
            } catch (error) {
              quarantineAccount(`写回 os_uid 失败：${error instanceof Error ? error.message : String(error)}`)
              continue
            }
          }
        } else if (identity !== undefined && dryRun && changedUid) {
          accountStats.osUidUpdated = true
        }
        if (!dryRun && !prepare && identity !== undefined && permNormalize && !accountStats.quarantined) {
          nextAccountsState[account] = {
            account,
            uid: identity.uid,
            gid: identity.gid,
            userId,
            osUser: accountStats.osUser,
            tenantRoot,
            version: MIGRATION_STATE_VERSION,
          }
          stateDirty = true
          quarantineClears.push(account)
        }
      }
      if (!dryRun && !prepare && accountFilter === undefined) {
        // 全量运行：已从 users 表删除的账号不再保留隔离记录。
        const present = new Set(rows.map(row => String(row.account)))
        for (const account of Object.keys(existingQuarantine.accounts)) {
          if (!present.has(account)) quarantineClears.push(account)
        }
      }
      if (!dryRun) db.exec('COMMIT')
    } catch (error) {
      if (!dryRun) {
        try { db.exec('ROLLBACK') } catch { /* 回滚失败保留原始异常 */ }
      }
      throw error
    }
    if (!dryRun && !prepare && stateDirty) {
      const markerError = saveMigrationState(statePath, {
        version: MIGRATION_STATE_VERSION,
        tenantRoot,
        permNormalize,
        accounts: nextAccountsState,
      })
      if (markerError !== undefined) {
        // m-12：完成标记写失败不撤销已提交的权限/属主/os_uid 修改，按非致命告警处理
        // （退出码 0）；无标记时下次启动自动全量重跑。
        const message = `写迁移完成标记失败（已提交的权限/属主/os_uid 修改保留；下次启动将全量重跑）：${markerError}`
        stats.warnings.push(message)
        process.stderr.write(`[migrate-isolation] WARNING ${message}\n`)
      }
    }
    if (!dryRun && (Object.keys(quarantineUpdates).length > 0 || quarantineClears.length > 0)) {
      try {
        updateQuarantine(accessDir, { quarantine: quarantineUpdates, clear: quarantineClears })
      } catch (error) {
        // 隔离名单写失败属全局安全状态错误：fatal 降级比静默继续安全。
        const message = `写隔离名单失败：${error instanceof Error ? error.message : String(error)}`
        stats.fatal = true
        stats.fatalErrors.push(message)
        stats.errors.push(message)
      }
    }
    stats.ok = stats.fatalErrors.length === 0
    return stats
  } catch (error) {
    fatalError = true
    const message = error instanceof Error ? error.message : String(error)
    stats.fatal = true
    stats.ok = false
    stats.fatalErrors.push(message)
    stats.errors.push(message)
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
    process.stdout.write('usage: migrate-isolation.mjs [--dry-run] [--force] [--prepare] [--account <name>]\n')
    return
  }
  const stats = await runMigration(process.env, {
    dryRun: parsed.dryRun,
    force: parsed.force,
    prepare: parsed.prepare,
    ...(parsed.account !== undefined ? { account: parsed.account } : {}),
  })
  if (stats.degraded) process.stderr.write('[migrate-isolation] 降级模式：跳过迁移/权限归一\n')
  // m-13：错误摘要同步写 stderr（entrypoint 重定向进 isolation-migrate.log）。
  // 单账号错误只隔离该账号（stats.fatal=false，退出码 0），不会触发全实例降级。
  for (const message of stats.errors ?? []) {
    const prefix = (stats.fatalErrors ?? []).includes(message) ? 'ERROR' : 'QUARANTINE'
    process.stderr.write(`[migrate-isolation] ${prefix} ${message}\n`)
  }
  for (const message of stats.warnings ?? []) {
    if (!message.startsWith('写迁移完成标记失败')) {
      process.stderr.write(`[migrate-isolation] WARNING ${message}\n`)
    }
  }
  const legacyAccounts = stats.legacyAccounts ?? []
  if (legacyAccounts.length > 0) {
    process.stderr.write(`[migrate-isolation] 遗留账号报告：共 ${String(legacyAccounts.length)} 个账号名不符合新规则（旧规则合法但新规则非法），已按账号隔离并跳过迁移（不触发全实例降级）：\n`)
    for (const item of legacyAccounts) {
      process.stderr.write(`  - 账号列表：id=${String(item.id)} account=${JSON.stringify(item.account)} → 建议新账号名 ${JSON.stringify(item.suggestedAccount)}\n`)
      process.stderr.write(`    改名 SQL：${item.renameSql};\n`)
      process.stderr.write(`    目录迁移：${item.renameDirectory}（目录不存在可跳过；改名后重新运行迁移以收紧属主/权限 0700）\n`)
      process.stderr.write(`    OS 用户迁移：OS 身份按用户 id 命名（${item.osUser}），不随账号名变化；若此前按旧账号名手工建过 OS 用户/组，请按新账号名同步并 chown -R ${item.osUser} "<实例目录>/workspaces/${item.suggestedAccount}"\n`)
    }
  }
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
