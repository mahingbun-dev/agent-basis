#!/usr/bin/env node
/**
 * 隔离① + P0-1 上线迁移脚本（开发 84 §2.1 / §2.4 / §5.3）。
 *
 * 仅非降级模式执行（`ETERNA_DEGRADED_MODE=1` → 跳过并输出 JSON）。
 * 两阶段（m-6）：
 * - `--prepare`（自检前最小修复）：只做账号根/.tmp 校验/重建、OS 身份补分配、账号根/.tmp
 *   属主与 0700 修复（经 `open(O_DIRECTORY|O_NOFOLLOW)` 句柄 `fstat/fchown/fchmod`）、写回 os_uid；
 *   不做全树 chown/权限归一、不写完成标记、不清历史隔离记录。
 *   已完成迁移（完成标记存在且身份一致）但账号根/.tmp 权限/属主/类型异常的账号按账号隔离，
 *   不自动修复（fail-closed）；人工修复后再次运行 --prepare 会清掉该隔离记录。
 * - 默认（自检通过后全量迁移）：全树 chown + P0-1 权限归一 + 写完成标记并清隔离记录；
 *   同样对“完成标记存在但账号根/.tmp 漂移”的账号隔离且不自动修复。
 * 幂等：遍历 users.db 的全部账号（可用 `--account <name>` 限定）：
 *   1. 账号根与 `.tmp` 校验/修复：账号根必须是非符号链接真实目录；`.tmp` 为符号链接
 *      或非目录（普通文件/FIFO 等）时 `lstat` 确认后安全 unlink 并重建 0700 真实目录
 *   2. ensureAccountUser（已有 OS 用户只查不建；缺失则 useradd / 兜底写 passwd）
 *   3. 单次遍历同时做 chown 与 P0-1 权限归一：经 normalizeWorkspaceTree 从规范 tenantRoot
 *      逐段 open(O_DIRECTORY|O_NOFOLLOW) + fstat/fchmod/fchown（不再按路径 chmod/chown），
 *      跳过符号链接（账号根 0700 / .tmp 0700 / 目录 0755 / 文件 0644，有 x → 0755）
 *      `ETERNA_MIGRATE_WORKSPACE_PERMS=0`（opt-out）也走同一 fd/O_NOFOLLOW 遍历：
 *      仅 chown 全树（含 `.tmp` 子树）+ 仅账号根/.tmp 应用 0700，其余模式不动
 *      （即 `rootAndTmpModesOnly: true`）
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
  closeSync,
  constants as FS,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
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
    ['os_gid', 'ALTER TABLE users ADD COLUMN os_gid INTEGER'],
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

function positiveId(value) {
  if (typeof value !== 'number') return undefined
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function rawPositiveId(value) {
  if (value === null || value === undefined || value === '') return undefined
  const num = typeof value === 'number' ? value : Number(value)
  return positiveId(num)
}

function hasRawValue(value) {
  return value !== null && value !== undefined && value !== ''
}

function normalizeExistingUser(osLookup, name) {
  let found
  try {
    found = osLookup(name)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  if (found === undefined || found === null) return {}
  if (typeof found !== 'object'
    || !Number.isSafeInteger(found.uid) || found.uid <= 0
    || !Number.isSafeInteger(found.gid) || found.gid <= 0) {
    return { error: `查询结果非法（用户 ${name} 的 uid/gid 无效）` }
  }
  return { user: { uid: found.uid, gid: found.gid, user: typeof found.user === 'string' && found.user.length > 0 ? found.user : name } }
}

function finalizeStats(stats) {
  stats.fatal = (stats.fatalErrors?.length ?? 0) > 0
  stats.ok = stats.fatalErrors.length === 0
  stats.ready = stats.ok === true
    && stats.fatalErrors.length === 0
    && (stats.errors?.length ?? 0) === 0
    && (stats.quarantined?.length ?? 0) === 0
  return stats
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

/**
 * --prepare 最小修复：只修账号根与 .tmp 的属主/0700（自检前置），不遍历子树。
 * 通过 `open(O_RDONLY|O_DIRECTORY|O_NOFOLLOW)` 句柄执行 `fstat/fchown/fchmod`（不按路径
 * chown/chmod）；测试可注入 `fchown(fd, uid, gid, path)` / `fchmod(fd, mode, path)`。
 */
function repairAccountRootTopLevel(root, tmpDir, identity, options = {}) {
  const dryRun = options.dryRun === true
  const fchown = typeof options.fchown === 'function' ? options.fchown : undefined
  const fchmod = typeof options.fchmod === 'function' ? options.fchmod : undefined
  const result = {
    rootMode: { desired: '0700', changed: false },
    tmpMode: { desired: '0700', changed: false },
    errors: [],
  }
  const oCloexec = FS.O_CLOEXEC ?? 0
  const openFlags = FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW | oCloexec
  for (const [target, label, key] of [[root, '账号根', 'rootMode'], [tmpDir, '.tmp', 'tmpMode']]) {
    let fd
    try {
      fd = openSync(target, openFlags)
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
      if (dryRun && code === 'ENOENT') {
        result[key] = { desired: '0700', changed: true }
        continue
      }
      const message = code === 'ELOOP' || code === 'ENOTDIR'
        ? `${label}不是真实目录`
        : `打开${label}失败：${error instanceof Error ? error.message : String(error)}`
      result[key] = { desired: '0700', changed: false, error: message }
      result.errors.push(message)
      continue
    }
    try {
      let stats
      try {
        stats = fstatSync(fd)
      } catch (error) {
        const message = `fstat ${label}失败：${error instanceof Error ? error.message : String(error)}`
        result[key] = { desired: '0700', changed: false, error: message }
        result.errors.push(message)
        continue
      }
      if (!stats.isDirectory()) {
        const message = `${label}不是真实目录`
        result[key] = { desired: '0700', changed: false, error: message }
        result.errors.push(message)
        continue
      }
      let chownChanged = false
      let chownError
      if (stats.uid !== identity.uid || stats.gid !== identity.gid) {
        if (dryRun) {
          chownChanged = true
        } else {
          try {
            if (fchown !== undefined) fchown(fd, identity.uid, identity.gid, target)
            else fchownSync(fd, identity.uid, identity.gid)
            chownChanged = true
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
        if (!dryRun) {
          try {
            if (fchmod !== undefined) fchmod(fd, 0o700, target)
            else fchmodSync(fd, 0o700)
          } catch (error) {
            chmodError = `chmod ${label}失败：${error instanceof Error ? error.message : String(error)}`
            result.errors.push(chmodError)
          }
        }
      }
      result[key] = {
        desired: '0700',
        changed: modeChanged,
        ...(chownChanged ? { chownChanged: true } : {}),
        ...(chownError ? { error: chownError } : {}),
        ...(chmodError ? { error: chmodError } : {}),
      }
    } finally {
      try {
        closeSync(fd)
      } catch {
        // 关闭失败不覆盖已记录的属主/模式结果
      }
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
    identityErrors: [],
    warnings: [],
    quarantined: [],
    legacyAccounts: [],
  }
  if (accountFilter !== undefined) stats.accountFilter = accountFilter

  if (env['ETERNA_DEGRADED_MODE'] === '1') {
    stats.degraded = true
    stats.skipped = true
    stats.reason = 'ETERNA_DEGRADED_MODE=1'
    return finalizeStats(stats)
  }
  if (!existsSync(dbPath)) {
    stats.skipped = true
    stats.reason = 'users.db 不存在'
    return finalizeStats(stats)
  }

  const envForNormalize = { ...env, ETERNA_TENANT_ROOT: tenantRoot, ETERNA_DEGRADED_MODE: '0' }
  const normalizeHooks = {
    ...(typeof options.beforeOpen === 'function' ? { beforeOpen: options.beforeOpen } : {}),
    ...(typeof options.fchown === 'function' ? { fchown: options.fchown } : {}),
    ...(typeof options.fchmod === 'function' ? { fchmod: options.fchmod } : {}),
  }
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
      return finalizeStats(stats)
    }
    const names = new Set(columns.map(col => String(col.name)))
    const selectParts = ['id', 'account']
    if (names.has('os_uid')) selectParts.push('os_uid')
    if (names.has('os_gid')) selectParts.push('os_gid')
    if (names.has('os_user')) selectParts.push('os_user')
    const select = `SELECT ${selectParts.join(', ')} FROM users ORDER BY id`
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
      return finalizeStats(stats)
    }
    if (!dryRun) db.exec('BEGIN IMMEDIATE')
    const identityDeps = {
      tenantRoot,
      accountOf: (id) => accountById.get(id),
      lookup: (name) => osLookup(name),
      ...(typeof options.exec === 'function' ? { exec: options.exec } : {}),
      ...(typeof options.lookupByUid === 'function' ? { lookupByUid: options.lookupByUid } : {}),
      ...(typeof options.lookupGroupByName === 'function' ? { lookupGroupByName: options.lookupGroupByName } : {}),
      ...(typeof options.lookupGroupByGid === 'function' ? { lookupGroupByGid: options.lookupGroupByGid } : {}),
    }
    let updateStatement
    try {
      for (const row of targets) {
        const userId = Number(row.id)
        const account = typeof row.account === 'string' ? row.account : ''
        const accountStats = {
          account,
          userId,
          identity: undefined,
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
        // 持久身份冲突/漂移（§4.2）：不改号、不 chown、不自动修复；隔离该账号，且作为
        // 环境级致命错误（identityErrors → fatal/ok=false/退出码非 0/DEGRADED）。
        // 保留完成标记不动（人工核查修复后重启确认一致即可恢复）。
        const quarantineIdentityAccount = (message) => {
          const detail = `${account || String(row.id)}：${message}`
          accountStats.errors.push(message)
          accountStats.quarantined = true
          accountStats.identityError = true
          stats.errors.push(detail)
          stats.identityErrors.push(detail)
          stats.fatalErrors.push(detail)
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

        const expectOsUser = `eterna-u${String(userId)}`
        const markerEntry = migrationState.accounts[account]
        const markerCandidate = markerEntry !== null && typeof markerEntry === 'object'
          && markerEntry.version === MIGRATION_STATE_VERSION
          && markerEntry.tenantRoot === tenantRoot
          && markerEntry.account === account
        const markerUid = markerCandidate ? rawPositiveId(markerEntry.uid) : undefined
        const markerGid = markerCandidate ? rawPositiveId(markerEntry.gid) : undefined
        // 只读探测账号根（不修改磁盘）：用于 os_gid 回填与属主漂移判定。
        let rootProbe
        try {
          const probeStat = lstatSync(root)
          rootProbe = probeStat.isSymbolicLink() || !probeStat.isDirectory()
            ? { kind: 'other' }
            : { kind: 'dir', stat: probeStat }
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            rootProbe = { kind: 'missing' }
          } else {
            rootProbe = { kind: 'error', message: error instanceof Error ? error.message : String(error) }
          }
        }

        // ── 身份重建（第三号裁定 §4.2）：持久身份 = users.db 的 (os_uid, os_gid, os_user)。
        // 必须在既有 marker 匹配/健康检查之前完成；冲突/漂移不改号、不 chown、不自动修复，
        // 记入 identityErrors 并隔离该账号（环境级失败）。
        const rowUidRaw = row.os_uid
        const rowGidRaw = row.os_gid
        const rowOsUserRaw = row.os_user
        const hasRowUid = hasRawValue(rowUidRaw)
        const hasRowGid = hasRawValue(rowGidRaw)
        const hasRowOsUser = hasRawValue(rowOsUserRaw)
        const rowUid = hasRowUid ? rawPositiveId(rowUidRaw) : undefined
        const rowGid = hasRowGid ? rawPositiveId(rowGidRaw) : undefined

        let identityIssue
        let persisted
        let identitySource
        if (hasRowUid) {
          if (rowUid === undefined) {
            identityIssue = `users.os_uid 非法（${JSON.stringify(rowUidRaw)}），持久身份不可信`
          } else if (hasRowGid && rowGid === undefined) {
            identityIssue = `users.os_gid 非法（${JSON.stringify(rowGidRaw)}），持久身份不可信`
          } else if (hasRowOsUser && rowOsUserRaw !== expectOsUser) {
            identityIssue = `users.os_user 与账号规则不一致（持久 ${JSON.stringify(rowOsUserRaw)}，期望 ${expectOsUser}）`
          } else {
            let gid = rowGid
            let backfillSource = 'users.db'
            if (gid === undefined) {
              // 回填顺序：标记 gid（标记 uid == os_uid）→ 磁盘账号根 gid（属主 uid == os_uid）→ uid。
              if (markerCandidate && markerUid === rowUid && markerGid !== undefined) {
                gid = markerGid
                backfillSource = 'marker'
              } else if (rootProbe.kind === 'dir' && rootProbe.stat.uid === rowUid) {
                gid = rootProbe.stat.gid
                backfillSource = 'root-owner'
              } else {
                gid = rowUid
                backfillSource = 'uid'
              }
            }
            persisted = { uid: rowUid, gid }
            identitySource = backfillSource
          }
        } else if (markerCandidate) {
          if (hasRowGid) {
            identityIssue = 'users.os_gid 存在但 users.os_uid 缺失，持久身份不完整'
          } else if (hasRowOsUser && rowOsUserRaw !== expectOsUser) {
            identityIssue = `users.os_user 与账号规则不一致（持久 ${JSON.stringify(rowOsUserRaw)}，期望 ${expectOsUser}）`
          } else if (markerUid === undefined) {
            identityIssue = `迁移完成标记缺少有效 uid（${JSON.stringify(markerEntry.uid)}），无法按持久身份恢复`
          } else {
            const gid = markerGid ?? (rootProbe.kind === 'dir' && rootProbe.stat.uid === markerUid ? rootProbe.stat.gid : markerUid)
            persisted = { uid: markerUid, gid }
            identitySource = 'marker'
          }
        } else if (hasRowGid) {
          identityIssue = 'users.os_gid 存在但 users.os_uid 缺失，持久身份不完整'
        } else if (hasRowOsUser) {
          identityIssue = 'users.os_user 存在但 users.os_uid 缺失，持久身份不完整'
        }
        if (identityIssue === undefined && persisted !== undefined) {
          if (markerCandidate) {
            if (markerUid === undefined || markerGid === undefined
              || markerUid !== persisted.uid || markerGid !== persisted.gid) {
              identityIssue = `迁移完成标记与持久身份不一致（标记 uid=${String(markerEntry.uid)} gid=${String(markerEntry.gid)}，持久 uid=${persisted.uid} gid=${persisted.gid}）；不改号、不 chown、不自动修复`
            }
          }
          if (identityIssue === undefined && rootProbe.kind === 'dir'
            && (rootProbe.stat.uid !== persisted.uid || rootProbe.stat.gid !== persisted.gid)) {
            identityIssue = `磁盘账号根属主与持久身份不一致（账号根 ${rootProbe.stat.uid}:${rootProbe.stat.gid}，持久 ${persisted.uid}:${persisted.gid}）；不改号、不 chown、不自动修复`
          }
        }
        if (identityIssue !== undefined) {
          if (persisted !== undefined) {
            accountStats.osUser = expectOsUser
            accountStats.uid = persisted.uid
            accountStats.gid = persisted.gid
            accountStats.identity = 'existing'
            accountStats.osUserAction = 'existing'
          }
          quarantineIdentityAccount(identityIssue)
          continue
        }

        let identity
        let identityAction
        if (persisted !== undefined) {
          // 持久身份路径：已有 OS 用户必须一致；缺失则显式按持久 uid:gid 重建（禁 -o/--non-unique）
          // 并回读校验实际 uid/gid == 持久值；任何冲突都 fail-loud。
          const probed = normalizeExistingUser(osLookup, expectOsUser)
          if (probed.error !== undefined) {
            accountStats.osUser = expectOsUser
            accountStats.uid = persisted.uid
            accountStats.gid = persisted.gid
            accountStats.identity = 'existing'
            accountStats.osUserAction = 'existing'
            quarantineIdentityAccount(`查询 OS 身份失败（持久 uid=${persisted.uid} gid=${persisted.gid}）：${probed.error}`)
            continue
          }
          if (probed.user !== undefined) {
            if (probed.user.uid !== persisted.uid || probed.user.gid !== persisted.gid) {
              accountStats.osUser = expectOsUser
              accountStats.uid = persisted.uid
              accountStats.gid = persisted.gid
              accountStats.identity = 'existing'
              accountStats.osUserAction = 'existing'
              quarantineIdentityAccount(
                `OS 用户 ${expectOsUser} 与持久身份不一致（磁盘 uid=${probed.user.uid} gid=${probed.user.gid}，持久 uid=${persisted.uid} gid=${persisted.gid}）；不改号、不 chown、不自动修复`,
              )
              continue
            }
            identity = { uid: probed.user.uid, gid: probed.user.gid, user: expectOsUser }
            identityAction = 'existing'
          } else if (dryRun) {
            identity = { uid: persisted.uid, gid: persisted.gid, user: expectOsUser }
            identityAction = 'would-restore'
          } else {
            try {
              const ensured = ensureAccountUser(userId, {
                ...identityDeps,
                expected: { uid: persisted.uid, gid: persisted.gid },
              })
              if (ensured.uid !== persisted.uid || ensured.gid !== persisted.gid) {
                throw new Error(`创建后回读 uid/gid 与持久身份不一致（期望 ${persisted.uid}:${persisted.gid}，实际 ${ensured.uid}:${ensured.gid}）`)
              }
              identity = { uid: ensured.uid, gid: ensured.gid, user: expectOsUser }
              identityAction = 'restored'
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              accountStats.osUser = expectOsUser
              accountStats.uid = persisted.uid
              accountStats.gid = persisted.gid
              accountStats.identity = 'existing'
              accountStats.osUserAction = 'existing'
              quarantineIdentityAccount(
                `无法按持久身份重建 OS 用户 ${expectOsUser}（持久 uid=${persisted.uid} gid=${persisted.gid}）：${message}；不改号、不 chown、不自动修复`,
              )
              continue
            }
          }
        } else {
          // 新账号（无持久身份、无完成标记）：沿用既有 ensureAccountUser 分配/复用逻辑；
          // 成功后立即随迁移写回持久 uid/gid/osUser。
          let lookupBefore
          try {
            lookupBefore = osLookup(expectOsUser)
            if (dryRun) {
              if (lookupBefore !== undefined) {
                identity = lookupBefore
                identityAction = 'existing'
              } else {
                identityAction = 'would-create'
              }
            } else {
              identity = ensureAccountUser(userId, identityDeps)
              identityAction = lookupBefore === undefined ? 'created' : 'existing'
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            quarantineAccount(`OS 身份处理失败：${message}`)
            continue
          }
        }
        accountStats.identity = identityAction
        accountStats.osUserAction = identityAction
        if (identity !== undefined) {
          accountStats.osUser = identity.user ?? expectOsUser
          accountStats.uid = identity.uid
          accountStats.gid = identity.gid
        }
        process.stderr.write(
          `[migrate-isolation] 账号 ${account} identity=${identityAction} osUser=${accountStats.osUser} uid=${String(accountStats.uid ?? '-')} gid=${String(accountStats.gid ?? '-')}${identitySource !== undefined ? ` source=${identitySource}` : ''}\n`,
        )

        // ── 0. 已完成迁移标记识别（m-6/C-1）：身份已按持久值校验/重建；标记版本/tenantRoot/
        // 账号/uid/gid 均与持久身份一致 = 该账号此前已完成全量迁移。此时账号根或 .tmp 被改
        // 权限/属主/类型/缺失，一律按账号隔离且不自动修复（no false allow）；人工修复权限/
        // 属主后再次运行 --prepare 会确认健康并清除该隔离记录（可恢复，不永久锁死）。
        if (markerCandidate) {
          const health = checkMarkerRootHealth(root, tmpDir, identity)
          if (!health.healthy) {
            quarantineDriftAccount(`迁移完成标记已存在但账号根/.tmp 异常（已隔离，不自动修复；请人工修复属主/权限后重启）：${health.detail}`)
            continue
          }
          if (prepare) {
            accountStats.prepared = true
            accountStats.markerState = 'complete-healthy'
            accountStats.chown = { visited: 0, changed: 0, skipped: 0, errors: [] }
            accountStats.permissions = { scanned: 0, changed: 0, skipped: 0, skippedByEnv: false, fastPath: true }
            const markerChanged = row.os_uid !== identity.uid
              || row.os_gid !== identity.gid
              || row.os_user !== accountStats.osUser
            if (markerChanged) {
              if (dryRun) {
                accountStats.osUidUpdated = true
              } else {
                try {
                  if (updateStatement === undefined) {
                    updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = ?')
                  }
                  updateStatement.run(identity.uid, identity.gid, accountStats.osUser, userId)
                  accountStats.osUidUpdated = true
                } catch (error) {
                  quarantineAccount(`写回 os_uid/os_gid 失败：${error instanceof Error ? error.message : String(error)}`)
                  continue
                }
              }
            }
            if (!dryRun) quarantineClears.push(account)
            continue
          }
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

        // ── 3a. --prepare：仅账号根/.tmp 最小修复（不做全树归一/不写完成标记）──
        const changedUid = identity !== undefined
          && (row.os_uid !== identity.uid || row.os_gid !== identity.gid || row.os_user !== accountStats.osUser)
        if (prepare) {
          accountStats.prepared = true
          if (identity === undefined) {
            quarantineAccount('OS 身份不可用（无法修复账号根属主）')
            continue
          }
          const top = repairAccountRootTopLevel(root, tmpDir, identity, { ...normalizeHooks, dryRun })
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
                  updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = ?')
                }
                updateStatement.run(identity.uid, identity.gid, accountStats.osUser, userId)
                accountStats.osUidUpdated = true
              } catch (error) {
                quarantineAccount(`写回 os_uid/os_gid 失败：${error instanceof Error ? error.message : String(error)}`)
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
                updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = ?')
              }
              updateStatement.run(identity.uid, identity.gid, accountStats.osUser, userId)
              accountStats.osUidUpdated = true
            } catch (error) {
              quarantineAccount(`写回 os_uid/os_gid 失败：${error instanceof Error ? error.message : String(error)}`)
              continue
            }
          }
          quarantineClears.push(account)
          continue
        }

        const accountErrorsBefore = accountStats.errors.length
        const recordTreeLog = (message) => {
          // `跳过符号链接` 属正常安全跳过（与旧 lstat/chownRecursive 语义一致），不按错误隔离账号。
          if (message.includes('跳过符号链接')) return
          accountStats.errors.push(message)
          stats.errors.push(`${account}：${message}`)
        }
        if (identity !== undefined) {
          if (existsSync(root)) {
            if (permNormalize) {
              const tree = normalizeWorkspaceTree(root, {
                tenantRoot,
                uid: identity.uid,
                gid: identity.gid,
                env: envForNormalize,
                reportChown: true,
                chownTmpSubtree: true,
                ...normalizeHooks,
                ...(dryRun ? { dryRun: true } : {}),
                log: recordTreeLog,
              })
              accountStats.chown = tree.chown
              accountStats.permissions = { scanned: tree.scanned, changed: tree.changed, skipped: tree.skipped, skippedByEnv: false }
            } else {
              // M-2：opt-out 也走 fd/O_NOFOLLOW 遍历（不再按路径 lstat→chown/chmod）；
              // 全树只 chown（含 .tmp 子树）、仅账号根/.tmp 应用 0700，其余模式不动。
              const tree = normalizeWorkspaceTree(root, {
                tenantRoot,
                uid: identity.uid,
                gid: identity.gid,
                env: envForNormalize,
                reportChown: true,
                chownTmpSubtree: true,
                rootAndTmpModesOnly: true,
                ...normalizeHooks,
                ...(dryRun ? { dryRun: true } : {}),
                log: recordTreeLog,
              })
              accountStats.chown = tree.chown
              accountStats.permissions = { skippedByEnv: true }
              const rootMode = tree.rootMode ?? { mode: 0o700, changed: false }
              const tmpMode = tree.tmpMode ?? { mode: 0o700, changed: false }
              accountStats.rootMode = { desired: '0700', changed: rootMode.changed, ...(rootMode.error ? { error: rootMode.error } : {}) }
              accountStats.tmpMode = { desired: '0700', changed: tmpMode.changed, ...(tmpMode.error ? { error: tmpMode.error } : {}) }
              // 模式错误已由 normalizeWorkspaceTree 经 log 回调记入 accountStats.errors/stats.errors。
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
                updateStatement = db.prepare('UPDATE users SET os_uid = ?, os_gid = ?, os_user = ? WHERE id = ?')
              }
              updateStatement.run(identity.uid, identity.gid, accountStats.osUser, userId)
              accountStats.osUidUpdated = true
            } catch (error) {
              quarantineAccount(`写回 os_uid/os_gid 失败：${error instanceof Error ? error.message : String(error)}`)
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
    return finalizeStats(stats)
  } catch (error) {
    fatalError = true
    const message = error instanceof Error ? error.message : String(error)
    stats.fatal = true
    stats.ok = false
    stats.fatalErrors.push(message)
    stats.errors.push(message)
    return finalizeStats(stats)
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
    process.stdout.write(`${JSON.stringify({
      ok: false,
      ready: false,
      fatal: true,
      identityErrors: [],
      errors: [error instanceof Error ? error.message : String(error)],
    })}\n`)
    process.exitCode = 1
  })
}

export { parseArgs }
