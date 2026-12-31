#!/usr/bin/env node
/**
 * 隔离基线启动自检 CLI（开发 84 §2.1 / §5.3）。
 *
 * 供 entrypoint 在迁移之后、`exec dsh` 前调用（B-5）：只读取已成功迁移
 * （`os_uid` 已写回且等于 getent 解析到的 uid）且不在隔离名单中的账号作为真实检查
 * 对象；账号根异常（非真实目录/属主不符/非 0700）由 runIsolationSelfcheck 按账号
 * 隔离并写入 `access/isolation-quarantine.json`（不拉全实例失败）；没有可用账号时
 * 复用 TS 实现的专用自检 uid 路径（`eterna-selfcheck` 临时创建/删除），第 3 项
 * 跨账号检查标 skipped。
 *
 * B1：收集 users.db 已持久化 uid/gid 作为避让集合传给自检专用账号挑选逻辑（不得占号），
 * 跳过已隔离账号或 isolatedAccounts 非空时 `ready=false`（PASS 行标注部分账号隔离）。
 * 输出：`--json` 时 stdout 仅输出 `{ok, ready, checks, degraded, warnings, isolatedAccounts}`；日志走 stderr。
 * 退出码：0 = 通过；1 = 不通过（调用方必须进入降级模式并强制
 * `ETERNA_ALLOW_FULL_ACCESS=0`）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ACCOUNT_NAME_PATTERN, safeAccountRoot } from '../packages/access/src/account-name.ts'
import { prepareSelfcheckPrerequisites, runIsolationSelfcheck } from '../packages/access/src/isolation-selfcheck.ts'
import { loadQuarantine, updateQuarantine } from '../packages/access/src/isolation-quarantine.ts'

function parseArgs(argv) {
  let json = false
  for (const arg of argv) {
    if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('usage: isolation-selfcheck.mjs [--json]\n')
      process.exit(0)
    } else {
      process.stderr.write(`[isolation-selfcheck] 未知参数：${arg}\n`)
      process.exit(2)
    }
  }
  return { json }
}

function lookupOsUser(userId) {
  const name = `eterna-u${String(userId)}`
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

function loadAccounts(env, tenantRoot, warnings = [], invalidAccounts = [], meta = {}) {
  const reservedUids = Array.isArray(meta.reservedUids) ? meta.reservedUids : []
  const reservedGids = Array.isArray(meta.reservedGids) ? meta.reservedGids : []
  const skippedQuarantinedAccounts = Array.isArray(meta.skippedQuarantinedAccounts) ? meta.skippedQuarantinedAccounts : []
  meta.reservedUids = reservedUids
  meta.reservedGids = reservedGids
  meta.skippedQuarantinedAccounts = skippedQuarantinedAccounts
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  const accessDir = env['ETERNA_ACCESS_DIR'] ? resolve(env['ETERNA_ACCESS_DIR']) : join(dshHome, 'access')
  const dbPath = join(accessDir, 'users.db')
  if (!existsSync(dbPath)) return []
  const quarantined = loadQuarantine(accessDir).accounts
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const columns = db.prepare('PRAGMA table_info(users)').all()
    if (!Array.isArray(columns) || columns.length === 0) return []
    const names = new Set(columns.map(col => String(col.name)))
    const selectColumns = ['id', 'account']
    if (names.has('os_uid')) selectColumns.push('os_uid')
    if (names.has('os_gid')) selectColumns.push('os_gid')
    const rows = db.prepare(`SELECT ${selectColumns.join(', ')} FROM users ORDER BY id`).all()
    for (const row of rows) {
      if (names.has('os_uid')) {
        const uid = Number(row.os_uid)
        if (Number.isSafeInteger(uid) && uid > 0) reservedUids.push(uid)
      }
      if (names.has('os_gid')) {
        const gid = Number(row.os_gid)
        if (Number.isSafeInteger(gid) && gid > 0) reservedGids.push(gid)
      }
    }
    const accounts = []
    let skippedNoOs = 0
    let skippedUnmigrated = 0
    let skippedQuarantined = 0
    for (const row of rows) {
      const userId = Number(row.id)
      const account = typeof row.account === 'string' ? row.account : ''
      if (!Number.isSafeInteger(userId) || userId <= 0 || account.length === 0) continue
      if (Object.prototype.hasOwnProperty.call(quarantined, account)) {
        skippedQuarantined += 1
        skippedQuarantinedAccounts.push(account)
        continue
      }
      if (!ACCOUNT_NAME_PATTERN.test(account)) {
        warnings.push(`账号 id=${String(row.id)}（${JSON.stringify(account)}）的账号名不符合当前规则，单独隔离并跳过自检（不触发全局降级；请改名：UPDATE users SET account='<新账号名>' WHERE id=${String(row.id)}）`)
        invalidAccounts.push(account)
        continue
      }
      const root = safeAccountRoot(tenantRoot, account)
      if (root === undefined) {
        warnings.push(`账号 ${account} 的工作区路径越界，跳过该账号`)
        continue
      }
      const found = lookupOsUser(userId)
      if (found === undefined) {
        skippedNoOs += 1
        continue
      }
      // 只纳入已成功迁移的账号：os_uid 必须已写回且等于 OS 实际 uid（B-5 半迁移防护）。
      if (!names.has('os_uid') || Number(row.os_uid) !== found.uid) {
        skippedUnmigrated += 1
        continue
      }
      if (!existsSync(root)) {
        warnings.push(`账号 ${account} 的工作区目录缺失，跳过该账号`)
        continue
      }
      accounts.push({ account, userId, osUser: found.user, uid: found.uid, gid: found.gid, root, workspace: root })
    }
    if (accounts.length === 0 && skippedNoOs > 0) {
      warnings.push(`users.db 中 ${String(skippedNoOs)} 个账号尚未创建 OS 身份（eterna-u<id>），改用专用自检账号`)
    }
    if (accounts.length === 0 && skippedUnmigrated > 0) {
      warnings.push(`users.db 中 ${String(skippedUnmigrated)} 个账号尚未完成迁移（os_uid 未写回），改用专用自检账号`)
    }
    if (skippedQuarantined > 0) {
      warnings.push(`跳过 ${String(skippedQuarantined)} 个已隔离账号（不参与自检）`)
    }
    return accounts
  } catch (error) {
    warnings.push(`读取 users.db 失败：${error instanceof Error ? error.message : String(error)}`)
    return []
  } finally {
    try {
      db?.close()
    } catch {
      // 关闭失败不影响自检。
    }
  }
}

async function main() {
  const { json } = parseArgs(process.argv.slice(2))
  const env = process.env
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  const tenantRoot = resolve(env['ETERNA_TENANT_ROOT'] ?? join(dshHome, 'workspaces'))
  const warnings = []
  if (env['ETERNA_DEGRADED_MODE'] !== '1') {
    // B-1：探针前置条件——只授予 DSH_HOME/tenantRoot 穿越权 0711，不放宽内容读。
    try {
      prepareSelfcheckPrerequisites({ dshHome, tenantRoot })
    } catch (error) {
      warnings.push(`自检前置权限准备失败（DSH_HOME/tenantRoot 0711）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const accessDir = env['ETERNA_ACCESS_DIR'] ? resolve(env['ETERNA_ACCESS_DIR']) : join(dshHome, 'access')
  const invalidAccounts = []
  const meta = { reservedUids: [], reservedGids: [], skippedQuarantinedAccounts: [] }
  const accounts = loadAccounts(env, tenantRoot, warnings, invalidAccounts, meta)
  const rawLauncher = env['ETERNA_LANDLOCK_LAUNCHER']
  const result = runIsolationSelfcheck({
    env,
    tenantRoot,
    dshHome,
    ...(typeof rawLauncher === 'string' && rawLauncher.trim().length > 0 ? { launcher: rawLauncher } : {}),
    accounts,
    warnings,
    reservedUids: meta.reservedUids,
    reservedGids: meta.reservedGids,
    skippedQuarantinedAccounts: meta.skippedQuarantinedAccounts,
  })
  const isolated = [...new Set([
    ...(result.isolatedAccounts ?? []).filter(account => typeof account === 'string' && account.length > 0),
    ...invalidAccounts,
  ])]
  if (isolated.length > 0) {
    if (result.isolatedAccounts === undefined) result.isolatedAccounts = [...isolated]
    else result.isolatedAccounts = isolated
    try {
      const updates = {}
      for (const account of isolated) {
        updates[account] = ACCOUNT_NAME_PATTERN.test(account)
          ? '自检账号根异常（已隔离）'
          : '账号名不符合当前规则（已隔离；请按迁移/check-accounts 输出的改名步骤处理后重跑）'
      }
      updateQuarantine(accessDir, { quarantine: updates })
    } catch (error) {
      result.warnings.push(`写入隔离名单失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const ready = result.ok && isolated.length === 0 && meta.skippedQuarantinedAccounts.length === 0
  result.ready = ready
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    for (const check of result.checks) {
      const status = check.ok ? (check.skipped ? 'SKIP' : 'OK') : 'FAIL'
      process.stdout.write(`[isolation-selfcheck] ${status} ${check.name}: ${check.detail}\n`)
    }
    for (const warning of result.warnings) {
      process.stderr.write(`[isolation-selfcheck] WARNING ${warning}\n`)
    }
    const conclusion = !result.ok
      ? '不通过（进入降级模式）'
      : ready
        ? 'PASS（就绪）'
        : 'PASS(部分账号隔离) ready=false'
    process.stdout.write(`[isolation-selfcheck] 结论：${conclusion}\n`)
  }
  process.exitCode = result.ok ? 0 : 1
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[isolation-selfcheck] 执行异常：${message}\n`)
    process.stdout.write(`${JSON.stringify({
      ok: false,
      ready: false,
      degraded: true,
      checks: [{ name: 'drop-privileges', ok: false, detail: `自检执行异常：${message}` }],
      warnings: [`自检执行异常：${message}`],
    })}\n`)
    process.exitCode = 1
  })
}

export { loadAccounts, parseArgs }
