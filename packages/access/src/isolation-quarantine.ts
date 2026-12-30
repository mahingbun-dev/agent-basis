/**
 * 账号级隔离名单（B-1 / B-5）。
 *
 * 单个账号可控状态（`.tmp` 无法安全修复、旧账号名不符合新规则、账号根异常等）
 * 只隔离该账号：迁移不再把它计入已迁移名单，登录/终端/子进程解析均拒绝，
 * 不再把单账号错误放大为全实例降级（其他租户仍按正常降级包装运行）。
 *
 * 文件：`<accessDir>/isolation-quarantine.json`（0600，原子 rename 写入）。
 * 结构：`{ version: 1, accounts: { [account]: { reason, at } } }`。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface QuarantineRecord {
  reason: string
  at: string
}

export interface QuarantineFile {
  version: 1
  accounts: Record<string, QuarantineRecord>
}

export const QUARANTINE_FILE = 'isolation-quarantine.json'

export function resolveAccessDir(env: Record<string, string | undefined> = process.env): string {
  if (env['ETERNA_ACCESS_DIR']) return resolve(env['ETERNA_ACCESS_DIR'])
  const dshHome = resolve(env['DSH_HOME'] ?? process.cwd())
  return join(dshHome, 'access')
}

export function quarantineFilePath(accessDir: string): string {
  return join(resolve(accessDir), QUARANTINE_FILE)
}

export function loadQuarantine(accessDir: string): QuarantineFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(quarantineFilePath(accessDir), 'utf8'))
    if (
      parsed !== null && typeof parsed === 'object'
      && (parsed as { version?: unknown }).version === 1
      && (parsed as { accounts?: unknown }).accounts !== null
      && typeof (parsed as { accounts?: unknown }).accounts === 'object'
    ) {
      const accounts: Record<string, QuarantineRecord> = {}
      for (const [account, value] of Object.entries((parsed as { accounts: Record<string, unknown> }).accounts)) {
        if (value !== null && typeof value === 'object') {
          const record = value as { reason?: unknown; at?: unknown }
          accounts[account] = {
            reason: typeof record.reason === 'string' ? record.reason : 'isolated',
            at: typeof record.at === 'string' ? record.at : '',
          }
        }
      }
      return { version: 1, accounts }
    }
  } catch {
    // 缺失/损坏按空名单处理。
  }
  return { version: 1, accounts: {} }
}

export function saveQuarantine(accessDir: string, file: QuarantineFile): void {
  mkdirSync(resolve(accessDir), { recursive: true, mode: 0o700 })
  const target = quarantineFilePath(accessDir)
  const tmp = `${target}.tmp-${String(process.pid)}`
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // 保留创建模式。
  }
  renameSync(tmp, target)
}

export interface QuarantineUpdate {
  quarantine?: Record<string, string>
  clear?: readonly string[]
}

/** 合并更新隔离名单（保留未涉及账号）；变更时返回是否写盘。 */
export function updateQuarantine(accessDir: string, update: QuarantineUpdate): boolean {
  const current = loadQuarantine(accessDir)
  let changed = false
  const now = new Date().toISOString()
  for (const account of update.clear ?? []) {
    if (account in current.accounts) {
      Reflect.deleteProperty(current.accounts, account)
      changed = true
    }
  }
  for (const [account, reason] of Object.entries(update.quarantine ?? {})) {
    const existing = current.accounts[account]
    if (existing === undefined || existing.reason !== reason) {
      current.accounts[account] = { reason, at: now }
      changed = true
    }
  }
  if (changed) saveQuarantine(accessDir, current)
  return changed
}

export function isAccountQuarantined(accessDir: string, account: string): boolean {
  return Object.prototype.hasOwnProperty.call(loadQuarantine(accessDir).accounts, account)
}

export function quarantinedAccountList(accessDir: string): string[] {
  return Object.keys(loadQuarantine(accessDir).accounts).sort()
}
