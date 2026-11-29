/**
 * 路径派生(隔离铁律 T1/T4 的唯一落点;packctl 的 BOARD_PERSIST_ANCHORS 钉这里)。
 *
 * ## 个人空间
 * `<tenantRoot>/<账号>/.eterna/board.sqlite3`,与 memory / presence / tasks 同目录
 * 惯例。`tenantRoot = $ETERNA_TENANT_ROOT ?? $DSH_HOME/workspaces`;账号目录由
 * access 守卫开通,首次使用时把 `<workspace>/.eterna/` 懒建出来(node:sqlite 不建父目录)。
 *
 * ## 共享池(本插件在铁律上的唯一例外)
 * `join(process.cwd(), '.eterna/board-shared.sqlite3')`。部署契约 working_dir =
 * $DSH_HOME,故 cwd 基即 DSH_HOME 语义之下;单池承载跨账号看板,每次读写由
 * BoardService 按 board_member 判 ACL。**只存**看板/成员/邀请/任务/日程/活动,
 * 不存任何账号的其它数据。改道必须同步 tools/packctl/src/tenant.ts 的锚表与
 * docs/PLUGIN-AUTHORING.md §1.1-8。
 */
import { join } from 'node:path'

/** 租户根基目录($ETERNA_TENANT_ROOT → $DSH_HOME/workspaces → cwd/workspaces)。 */
export function defaultTenantRoot(): string {
  return process.env.ETERNA_TENANT_ROOT ?? join(process.env.DSH_HOME ?? process.cwd(), 'workspaces')
}

/** 账号工作区目录 → 个人库文件路径。 */
export function personalDbPath(workspaceDir: string): string {
  return join(workspaceDir, '.eterna', 'board.sqlite3')
}

/** 共享池路径(cwd 基 = DSH_HOME 语义;单池)。 */
export function sharedDbPath(): string {
  return join(process.cwd(), '.eterna', 'board-shared.sqlite3')
}

/**
 * 账号名合法性(拼路径前唯一断言点;与 presence/tasks 的 assertAccountName 同口径)。
 *
 * 账号名会被拼进路径。含 `/`、`\`、`..` 或 NUL 的账号能写到别的租户目录或越出
 * 根目录。access 在前端/注册面已经拦过,但库层不能**依赖**上游校验——这一层是
 * 最后一道,成本为零。
 */
export function assertAccountName(account: string): void {
  if (account === '' || account === '.' || account === '..' || account.includes('/')
    || account.includes('\\') || account.includes('\0')) {
    throw new Error(`非法租户账号「${account}」:必须是非空、不含路径分隔符的账号目录名`)
  }
}
