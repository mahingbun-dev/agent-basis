#!/usr/bin/env node
/**
 * 隔离基线启动自检 CLI（开发 84 §2.1 / §5.3）。
 *
 * 供 entrypoint 在 `exec dsh` 前调用：读取 users.db 中已有 OS 身份
 * （`eterna-u<id>` 且 getent 可解析）的账号作为真实检查对象；没有可用账号时
 * 复用 TS 实现的专用自检 uid 路径（`eterna-selfcheck` 临时创建/删除），第 3 项
 * 跨账号检查标 skipped。
 *
 * 输出：`--json` 时 stdout 仅输出 `{ok, checks, degraded}`；日志走 stderr。
 * 退出码：0 = 通过；1 = 不通过（调用方必须进入降级模式并强制
 * `ETERNA_ALLOW_FULL_ACCESS=0`）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { runIsolationSelfcheck } from '../packages/access/src/isolation-selfcheck.ts'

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

function loadAccounts(env, tenantRoot) {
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
    for (const row of rows) {
      const userId = Number(row.id)
      const account = typeof row.account === 'string' ? row.account : ''
      if (!Number.isSafeInteger(userId) || userId <= 0 || account.length === 0) continue
      const found = lookupOsUser(userId)
      if (found === undefined) continue
      const root = join(tenantRoot, account)
      if (!existsSync(root)) {
        process.stderr.write(`[isolation-selfcheck] 账号 ${account} 的工作区目录缺失，跳过该账号\n`)
        continue
      }
      accounts.push({ account, userId, osUser: found.user, uid: found.uid, gid: found.gid, root, workspace: root })
    }
    return accounts
  } catch (error) {
    process.stderr.write(`[isolation-selfcheck] 读取 users.db 失败：${error instanceof Error ? error.message : String(error)}\n`)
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
  try {
    if (!existsSync(tenantRoot)) mkdirSync(tenantRoot, { recursive: true, mode: 0o755 })
  } catch {
    // 目录无法创建时交给自检给出明确失败结论。
  }
  const accounts = loadAccounts(env, tenantRoot)
  const result = runIsolationSelfcheck({
    env,
    tenantRoot,
    dshHome,
    ...(env['ETERNA_LANDLOCK_LAUNCHER'] ? { launcher: env['ETERNA_LANDLOCK_LAUNCHER'] } : {}),
    accounts,
  })
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    for (const check of result.checks) {
      const status = check.ok ? (check.skipped ? 'SKIP' : 'OK') : 'FAIL'
      process.stdout.write(`[isolation-selfcheck] ${status} ${check.name}: ${check.detail}\n`)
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
    })}\n`)
    process.exitCode = 1
  })
}

export { loadAccounts, parseArgs }
