/**
 * 库打开与建表:个人库与共享池共用同一套 task/event 表结构。
 *
 * ## 两种库、一套任务表
 * 个人空间与共享看板的任务/日程字段完全相同,差别只在 `board_id` 是否为空与
 * 库文件位置。共用 DDL 让读写代码只有一条路径;共享池另外多四张表(board /
 * board_member / board_invite / activity)承载跨租户的成员与审计。
 *
 * ## 版本守卫与迁移
 * 与 tasks / presence 同款:库版本高于当前 → 拒开(未来版本写的库不误读);
 * 低于最老可迁移版本 → 拒开并提示换目录。打开事务里逐级迁移。
 *
 * ## v1 → v2(2026-11-30 重复任务重设计)
 * v1 把重复任务按窗口物化成许多 `repeat_of` 行;v2 改为「一条任务 + 完成即滚
 * 到下一次」。迁移口径:
 * 1. 新增列 `scheduled_time` / `due_time` / `repeat_anchor_on` /
 *    `repeat_done_count` / `repeat_last_done`(PRAGMA table_info 幂等补);
 * 2. 老模板补 `repeat_anchor_on = scheduled_on ?? due_on`(种子日);
 * 3. 老的物化实例:未被用户动过的(仍是 todo、rev=1、标题/说明/优先级与模板
 *    一致)→ 删除;动过的 → `repeat_of` 置 NULL 降级为普通任务。**不静默删
 *    用户数据**是这里唯一的取舍原则;
 * 4. 删 `task_repeat_once` 唯一索引(不再有实例行)。
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 当前 schema 版本。 */
export const SCHEMA_VERSION = 2
/** 仍可迁移的最老版本。 */
export const OLDEST_SCHEMA = 1

/** kv 里存 schema 版本的键。 */
export const SCHEMA_KEY = 'board/schema'

/** 库类型。 */
export type DbMode = 'personal' | 'shared'

/** 解释 `version` 为何拒开。 */
export function tooOld(version: number): string {
  return `board 数据库 schema ${version} 早于本版本可迁移的 schema ${OLDEST_SCHEMA};请换用新的状态目录`
}

/** task/event 两库共用的 DDL(v2;新库直接建齐,迁移只补列)。 */
const CORE_DDL = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  board_id TEXT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  priority INTEGER NOT NULL,
  scheduled_on TEXT,
  scheduled_time TEXT,
  due_on TEXT,
  due_time TEXT,
  repeat TEXT NOT NULL,
  repeat_anchor_on TEXT,
  repeat_until TEXT,
  repeat_done_count INTEGER NOT NULL DEFAULT 0,
  repeat_last_done TEXT,
  done_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL,
  source TEXT NOT NULL,
  capture_text TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  assignee TEXT,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS task_board ON task (board_id, status, scheduled_on);
CREATE INDEX IF NOT EXISTS task_due ON task (due_on);

CREATE TABLE IF NOT EXISTS event (
  id TEXT PRIMARY KEY,
  board_id TEXT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  start_on TEXT NOT NULL,
  end_on TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS event_board ON event (board_id, start_on);
`

/** 个人库专属:提醒去重(提醒是"我的",不是看板的)。 */
const PERSONAL_DDL = `
CREATE TABLE IF NOT EXISTS reminder_sent (
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  on_date TEXT NOT NULL,
  PRIMARY KEY (task_id, kind, on_date)
);
`

/** 共享池专属:看板、成员、邀请、活动记录。 */
const SHARED_DDL = `
CREATE TABLE IF NOT EXISTS board (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS board_member (
  board_id TEXT NOT NULL,
  account TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL,
  invited_by TEXT,
  invited_at TEXT,
  joined_at TEXT,
  PRIMARY KEY (board_id, account)
);
CREATE INDEX IF NOT EXISTS member_account ON board_member (account, state);

CREATE TABLE IF NOT EXISTS board_invite (
  token TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by TEXT,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS invite_board ON board_invite (board_id);

CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  actor_account TEXT NOT NULL,
  verb TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_board ON activity (board_id, at);
`

/** v2 新增列(迁移与幂等补列共用;类型必须与 CORE_DDL 一致)。 */
const V2_COLUMNS: readonly { readonly name: string; readonly ddl: string }[] = [
  { name: 'scheduled_time', ddl: 'ALTER TABLE task ADD COLUMN scheduled_time TEXT' },
  { name: 'due_time', ddl: 'ALTER TABLE task ADD COLUMN due_time TEXT' },
  { name: 'repeat_anchor_on', ddl: 'ALTER TABLE task ADD COLUMN repeat_anchor_on TEXT' },
  { name: 'repeat_done_count', ddl: 'ALTER TABLE task ADD COLUMN repeat_done_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'repeat_last_done', ddl: 'ALTER TABLE task ADD COLUMN repeat_last_done TEXT' },
]

/** 读 kv 里的 schema 版本(缺行 = 全新库)。 */
function readVersion(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(SCHEMA_KEY) as { value?: string } | undefined
  if (row === undefined || typeof row.value !== 'string') return undefined
  const parsed = Number(row.value)
  return Number.isInteger(parsed) ? parsed : undefined
}

/** 表里现有的列名集合(迁移幂等的前提)。 */
function columnNames(db: DatabaseSync, table: string): ReadonlySet<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]
  return new Set(rows.map(row => row.name))
}

/**
 * v1 → v2 迁移(在打开事务里执行;只做增量,不破坏)。
 *
 * @returns 迁移动作摘要(日志/测试断言用)。
 */
export function migrateV1ToV2(db: DatabaseSync): {
  readonly addedColumns: readonly string[]
  readonly droppedInstances: number
  readonly orphanedInstances: number
  readonly seededAnchors: number
} {
  const existing = columnNames(db, 'task')
  // 全新库直接建的是 v2(DQL 里没有 repeat_of):没有实例行可收敛,只需补列幂等。
  const hasLegacyInstances = existing.has('repeat_of')
  const addedColumns: string[] = []
  for (const column of V2_COLUMNS) {
    if (existing.has(column.name)) continue
    db.exec(column.ddl)
    addedColumns.push(column.name)
  }
  if (!hasLegacyInstances) {
    return { addedColumns, droppedInstances: 0, orphanedInstances: 0, seededAnchors: 0 }
  }

  // 老模板补种子日(重复但没种子的行:用当前日期兜底,避免算下一期时无锚点)。
  const seeded = db.prepare(
    `UPDATE task SET repeat_anchor_on = COALESCE(scheduled_on, due_on)
     WHERE repeat != 'none' AND repeat_anchor_on IS NULL AND (scheduled_on IS NOT NULL OR due_on IS NOT NULL)`,
  ).run()
  const seededAnchors = Number(seeded.changes)

  // 物化实例清理:未动过的删,动过的降级为独立任务。
  const instanceCleanup = db.prepare(
    `DELETE FROM task
     WHERE repeat_of IS NOT NULL
       AND status = 'todo'
       AND rev = 1
       AND EXISTS (
         SELECT 1 FROM task AS template
         WHERE template.id = task.repeat_of
           AND template.title = task.title
           AND template.notes = task.notes
           AND template.priority = task.priority
       )`,
  ).run()
  const droppedInstances = Number(instanceCleanup.changes)
  const orphaned = db.prepare(
    'UPDATE task SET repeat_of = NULL WHERE repeat_of IS NOT NULL',
  ).run()

  db.exec('DROP INDEX IF EXISTS task_repeat_once')
  // 列本身也删掉(残留列会让"v2 库不该有 repeat_of"的形状断言失效;
  // SQLite 3.35+ 支持 DROP COLUMN,Node 24 内置版本满足)。
  try {
    db.exec('ALTER TABLE task DROP COLUMN repeat_of')
  } catch {
    // 极老 SQLite 不支持 DROP COLUMN:索引已删、值已清空,功能不受影响。
  }

  return { addedColumns, droppedInstances, orphanedInstances: Number(orphaned.changes), seededAnchors }
}

/**
 * 打开(或创建)一个 board 库。
 *
 * @param path - 绝对路径(个人库 = 工作区派生;共享池 = cwd 基)。
 * @param mode - personal / shared,决定额外的表。
 * @returns 已建表、已迁移、已写版本的连接;调用方负责 close。
 */
export function openBoardDb(path: string, mode: DbMode): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  chmodSync(path, 0o600)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')

  db.exec('SAVEPOINT board_schema')
  try {
    // 先建表再读版本:kv 表本身也要先存在,否则读版本会撞 "no such table: kv"。
    // `IF NOT EXISTS` 让这一步对既有库是幂等的。
    db.exec(CORE_DDL)
    db.exec(mode === 'personal' ? PERSONAL_DDL : SHARED_DDL)

    const version = readVersion(db)
    if (version !== undefined && version > SCHEMA_VERSION) {
      throw new Error(`board 数据库 schema ${version} 高于本版本支持的 ${SCHEMA_VERSION};请升级插件`)
    }
    if (version !== undefined && version < OLDEST_SCHEMA) {
      throw new Error(tooOld(version))
    }
    // v1 老库:补列、种子锚点、收敛物化实例(全部幂等,重复打开安全)。
    if (version !== undefined && version < SCHEMA_VERSION) {
      migrateV1ToV2(db)
    }
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SCHEMA_KEY, String(SCHEMA_VERSION))
    db.exec('RELEASE board_schema')
  } catch (error) {
    try {
      db.exec('ROLLBACK TO board_schema; RELEASE board_schema')
    } catch {
      // 事务未开成时回滚会再抛;以原错误为准。
    }
    db.close()
    throw error
  }
  return db
}
