#!/usr/bin/env node
/**
 * 隔离基线启动自检 CLI（开发 84 §2.1 / §5.3）。
 *
 * 供 entrypoint 在 `exec dsh` 前调用：读取 users.db 中已有 OS 身份
 * （`eterna-u<id>` 且 getent 可解析）的账号作为真实检查对象；没有可用账号时
 * 复用 TS 实现的专用自检 uid 路径（`eterna-selfcheck` 临时创建/删除），第 3 项
 * 跨账号检查标 skipped。
 *
 * 输出：`--json` 时 stdout 仅输出 `{ok, checks, degraded, warnings}`；日志走 stderr。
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

function loadAccounts(env, tenantRoot, warnings = []) {
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  const accessDir = env['ETERNA_ACCESS_DIR'] ? resolve(env['ETERNA_ACCESS_DIR']) : join(dshHome, 'access')
  const dbPath = join(accessDir, 'users.db')
  if (!existsSync(dbPath)) return []
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const columns = db.prepare('PRAGMA table_info(users)').all()
    if (!Array.isArray(columns) || columns.length === 0) return []
    const names = new Set(columns.map(col => String(col.name)))
    const select = names.has('os_uid')
      ? 'SELECT id, account, os_uid FROM users ORDER BY id'
      : 'SELECT id, account FROM users ORDER BY id'
    const rows = db.prepare(select).all()
    const accounts = []
    let skippedNoOs = 0
    for (const row of rows) {
      const userId = Number(row.id)
      const account = typeof row.account === 'string' ? row.account : ''
      if (!Number.isSafeInteger(userId) || userId <= 0 || account.length === 0) continue
      if (!ACCOUNT_NAME_PATTERN.test(account)) {
        warnings.push(`账号 id=${String(row.id)} 的账号名非法，跳过该账号（不参与自检）`)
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
      if (!existsSync(root)) {
        warnings.push(`账号 ${account} 的工作区目录缺失，跳过该账号`)
        continue
      }
      accounts.push({ account, userId, osUser: found.user, uid: found.uid, gid: found.gid, root, workspace: root })
    }
    if (accounts.length === 0 && skippedNoOs > 0) {
      warnings.push(`users.db 中 ${String(skippedNoOs)} 个账号尚未创建 OS 身份（eterna-u<id>），改用专用自检账号`)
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
  const accounts = loadAccounts(env, tenantRoot, warnings)
  const result = runIsolationSelfcheck({
    env,
    tenantRoot,
    dshHome,
    ...(env['ETERNA_LANDLOCK_LAUNCHER'] ? { launcher: env['ETERNA_LANDLOCK_LAUNCHER'] } : {}),
    accounts,
    warnings,
  })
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
    process.stdout.write(`[isolation-selfcheck] 结论：${result.ok ? '通过' : '不通过（进入降级模式）'}\n`)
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
      degraded: true,
      checks: [{ name: 'drop-privileges', ok: false, detail: `自检执行异常：${message}` }],
      warnings: [`自检执行异常：${message}`],
    })}\n`)
    process.exitCode = 1
  })
}

export { loadAccounts, parseArgs }
