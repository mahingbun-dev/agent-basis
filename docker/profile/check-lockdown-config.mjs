#!/usr/bin/env node
/**
 * 临时止血(2026-12-30 负责人临时处置;设计文档 85):entrypoint 启动前预检。
 *
 * 与 packages/access/src/lockdown.ts 同规则校验 ETERNA_LOCKDOWN_TRUSTED_ONLY /
 * ETERNA_TRUSTED_ACCOUNTS,并在措施开启时核对 users.db 中名单账号存在(首启空库时
 * 按 store.seedAdmin 规则模拟播种管理员)。失败打印 >&2 并以非 0 退出,entrypoint
 * 据此 FATAL 拒启——防「开关没打开却以为打开」「名单没配好锁死所有人」。
 *
 * 参数/环境:
 *   node check-lockdown-config.mjs --access-dir <dir> [--env-keys 便于测试?]
 * 直接用 process.env;可导出纯函数供 node --test 调用。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const LOCKDOWN_SWITCH_ENV = 'ETERNA_LOCKDOWN_TRUSTED_ONLY'
export const LOCKDOWN_TRUSTED_ENV = 'ETERNA_TRUSTED_ACCOUNTS'
export const ACCOUNT_RE = /^[A-Za-z0-9_.-]{2,32}$/

function validateAccount(account, password) {
  if (!ACCOUNT_RE.test(account)) throw new Error('bad account')
  if (password.length < 8 || password.length > 128) throw new Error('bad password')
}

/** 同 lockdown.ts parseLockdownEnv 的规则。 */
export function parseLockdownEnv(env) {
  const rawSwitch = env[LOCKDOWN_SWITCH_ENV]
  const normalized = rawSwitch === undefined ? '' : String(rawSwitch).trim()
  if (normalized !== '' && normalized !== '0' && normalized !== '1') {
    return {
      ok: false,
      enabled: false,
      error: `${LOCKDOWN_SWITCH_ENV} 只接受 '1'(开启)或 '0'/留空(关闭),当前值无法识别(拒绝启动,避免误以为措施已开启)`,
    }
  }
  const enabled = normalized === '1'
  const rawList = env[LOCKDOWN_TRUSTED_ENV]
  if (!enabled) {
    const warning = rawList !== undefined && String(rawList).trim() !== ''
      ? `${LOCKDOWN_TRUSTED_ENV} 已配置但 ${LOCKDOWN_SWITCH_ENV} 未开启(≠1),名单被忽略`
      : undefined
    return { ok: true, enabled: false, ...(warning === undefined ? {} : { warning }) }
  }
  if (rawList === undefined || String(rawList).trim() === '') {
    return {
      ok: false,
      enabled: true,
      error: `${LOCKDOWN_SWITCH_ENV}=1 时 ${LOCKDOWN_TRUSTED_ENV} 必填且不能为空(否则所有账号都会被拒绝)`,
    }
  }
  const items = String(rawList).split(',').map(item => item.trim())
  const seen = new Set()
  for (const [index, item] of items.entries()) {
    if (item === '') {
      return {
        ok: false,
        enabled: true,
        error: `${LOCKDOWN_TRUSTED_ENV} 第 ${index + 1} 项为空(检查多余的逗号或空白)`,
      }
    }
    try {
      validateAccount(item, '00000000')
    } catch {
      return {
        ok: false,
        enabled: true,
        error: `${LOCKDOWN_TRUSTED_ENV} 第 ${index + 1} 项账号名不合法: ${item}`,
      }
    }
    if (seen.has(item)) {
      return { ok: false, enabled: true, error: `${LOCKDOWN_TRUSTED_ENV} 含重复账号: ${item}` }
    }
    seen.add(item)
  }
  return { ok: true, enabled: true, trustedAccounts: [...seen] }
}

/**
 * 读取 users.db 的账号集合(只读);库不存在/表不存在/表空按「空账号集」处理
 * (对应首启场景),不创建/修改数据库文件。数据库损坏/查询失败 → 抛错。
 */
export function readExistingAccounts(dbPath) {
  if (!existsSync(dbPath)) return { accounts: [], empty: true, seeded: false }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    let accounts = []
    try {
      const rows = db.prepare('SELECT account FROM users').all()
      accounts = rows.map(row => String(row.account))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/no such table/i.test(message)) return { accounts: [], empty: true, seeded: false }
      throw error
    }
    return { accounts, empty: accounts.length === 0, seeded: false }
  } finally {
    db.close()
  }
}

/**
 * 纯校验:基于账号集判断名单是否有效。
 * - 关闭:直接通过(带可选 warning);
 * - 开启:名单账号须全部存在;若 users 表为空(missing),仅当 ETERNA_ACCESS_ADMIN_USER
 *   与 ETERNA_ACCESS_ADMIN_PASSWORD 非空(会播种)且名单恰好只含该账号时才视为存在,
 *   否则 FATAL(空库无法满足名单 → 拒启,防锁死)。
 * 返回 { ok, ... }。
 */
export function evaluateLockdownConfig(env, accounts) {
  const parsed = parseLockdownEnv(env)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  if (!parsed.enabled) return { ok: true, enabled: false, warning: parsed.warning }
  const existing = new Set(accounts)
  const willSeed = accounts.length === 0
    && typeof env.ETERNA_ACCESS_ADMIN_USER === 'string' && env.ETERNA_ACCESS_ADMIN_USER !== ''
    && typeof env.ETERNA_ACCESS_ADMIN_PASSWORD === 'string' && env.ETERNA_ACCESS_ADMIN_PASSWORD !== ''
  const missing = []
  for (const account of parsed.trustedAccounts) {
    if (existing.has(account)) continue
    if (willSeed && env.ETERNA_ACCESS_ADMIN_USER === account) continue
    missing.push(account)
  }
  if (missing.length > 0) {
    const suggestion = accounts.length === 0
      ? '(users.db 为空:开启措施时首启须把 ETERNA_ACCESS_ADMIN_USER 列入名单并由其播种管理员,或先在 users.db 建号)'
      : '(请先在 users.db 建号或修正名单)'
    return {
      ok: false,
      error: `${LOCKDOWN_TRUSTED_ENV} 中的账号不存在于 users.db: ${missing.join(', ')}${suggestion}`,
    }
  }
  return { ok: true, enabled: true, trustedAccounts: parsed.trustedAccounts }
}

export function checkLockdownConfig(env, accessDir) {
  let accounts
  try {
    accounts = readExistingAccounts(join(accessDir, 'users.db')).accounts
  } catch (error) {
    return {
      ok: false,
      error: `无法读取 users.db: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (accounts === undefined) accounts = []
  const result = evaluateLockdownConfig(env, accounts)
  if (!result.ok) {
    return { ok: false, error: `${result.error}(拒绝启动,避免误以为措施已开启或把所有人锁在外面)` }
  }
  return result
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const idx = argv.indexOf('--access-dir')
  if (idx < 0 || argv[idx + 1] === undefined || argv[idx + 1] === '') {
    throw new Error('用法: check-lockdown-config.mjs --access-dir <ETERNA_ACCESS_DIR>')
  }
  return checkLockdownConfig(env, argv[idx + 1])
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const result = main()
    if (!result.ok) {
      console.error(`[lockdown-config] FATAL ${result.error}`)
      process.exit(1)
    }
    if (result.enabled) {
      console.log(`[lockdown-config] 临时限制已开启: 可信账号 ${result.trustedAccounts.length} 个,网页终端暂停`)
    } else {
      if (result.warning !== undefined) console.warn(`[lockdown-config] WARNING ${result.warning}`)
      console.log('[lockdown-config] 临时限制未开启(行为与历史一致)')
    }
  } catch (error) {
    console.error(`[lockdown-config] FATAL ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
