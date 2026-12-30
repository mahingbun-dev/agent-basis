#!/usr/bin/env node
/**
 * 部署前置检查（M-3）：扫描存量 users.db 中在新账号名规则下非法的账号。
 *
 * 用法：node deploy/check-accounts.mjs <实例数据目录 | users.db 路径>
 *
 * 新规则见 packages/access/src/account-name.ts：
 *   首字符必须为字母或数字（字母/数字开头），后续仅 `[A-Za-z0-9_.-]`，长度 2..32。
 * 旧规则（`[A-Za-z0-9_.-]{2,32}`）合法但新规则非法的遗留账号包括 `_ops`、`-svc`、
 * `.bot`、`..`、`.admin` 等。启动迁移/自检会按单账号隔离这类账号（拒登录/终端/模型/
 * 子进程，不触发全局降级），但仍应在升级前用本脚本排障并改名。
 *
 * 只读打开数据库；退出码：0 无非法账号，1 发现非法账号（输出统一改名报告：账号列表、
 * 改名 SQL、工作区目录迁移与 OS 用户 eterna-u<id> 说明），2 参数/读取错误。
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ACCOUNT_NAME_PATTERN,
  LEGACY_ACCOUNT_NAME_PATTERN,
  isLegacyInvalidAccountName,
  suggestedAccountName,
} from '../packages/access/src/account-name.ts'

const target = process.argv[2]
if (!target) {
  process.stderr.write('用法: node deploy/check-accounts.mjs <实例数据目录 | users.db 路径>\n')
  process.exit(2)
}
const resolved = resolve(target)
const dbPath = existsSync(join(resolved, 'access', 'users.db')) ? join(resolved, 'access', 'users.db') : resolved
if (!existsSync(dbPath)) {
  process.stderr.write(`[check-accounts] 找不到 users.db：${dbPath}\n`)
  process.exit(2)
}

let rows
try {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    rows = db.prepare('SELECT id, account FROM users ORDER BY id').all()
  } finally {
    db.close()
  }
} catch (error) {
  process.stderr.write(`[check-accounts] 读取失败：${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}

const invalid = rows.filter(row => typeof row.account !== 'string' || !ACCOUNT_NAME_PATTERN.test(row.account))
if (invalid.length === 0) {
  process.stdout.write(`[check-accounts] OK：${rows.length} 个账号均符合新账号名规则（${ACCOUNT_NAME_PATTERN}）\n`)
  process.exit(0)
}

const legacyCount = invalid.filter(row => isLegacyInvalidAccountName(row.account)).length
process.stderr.write(`[check-accounts] 发现 ${invalid.length} 个不符合新账号名规则的存量账号（${ACCOUNT_NAME_PATTERN}；其中旧规则合法遗留账号 ${legacyCount} 个，旧规则 ${LEGACY_ACCOUNT_NAME_PATTERN}）：\n`)
for (const row of invalid) {
  const account = String(row.account)
  const safeSuggestion = suggestedAccountName(account, Number(row.id))
  const sql = `UPDATE users SET account='${safeSuggestion.replaceAll("'", "''")}' WHERE id=${row.id}`
  process.stderr.write(`  - 账号列表：id=${row.id} account=${JSON.stringify(account)} → 建议改名为 ${JSON.stringify(safeSuggestion)}\n`)
  process.stderr.write(`    改名 SQL：${sql};\n`)
  process.stderr.write(`    目录迁移：mv <实例目录>/workspaces/${JSON.stringify(account)} <实例目录>/workspaces/${safeSuggestion}（目录不存在可跳过；改名后重新运行迁移以收紧属主/权限 0700）\n`)
  process.stderr.write(`    OS 用户迁移：OS 身份按用户 id 命名（eterna-u${row.id}），不随账号名变化；若此前按旧账号名手工建过 OS 用户/组，请按新账号名同步并 chown -R eterna-u${row.id} <实例目录>/workspaces/${safeSuggestion}\n`)
}
process.stderr.write('完成改名/目录重命名后重新运行本检查与迁移；未改名账号在启动迁移/自检时只会隔离该账号（拒登录/终端/模型，不影响其他账号，不触发全局降级）。\n')
process.exit(1)
