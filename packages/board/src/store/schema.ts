/**
 * 库打开与建表:个人库与共享池共用同一套 task/event 表结构。
 *
 * ## 两种库、一套任务表
 * 个人空间与共享看板的任务/日程字段完全相同,差别只在 `board_id` 是否为空与
 * 库文件位置。共用 DDL 让读写代码只有一条路径;共享池另外多四张表(board /
 * board_member / board_invite / activity)承载跨租户的成员与审计。
 *
 * ## 版本守卫
 * 与 tasks / presence 同款:库版本高于当前 → 拒开(未来版本写的库不误读);
 * 低于最老可迁移版本 → 拒开并提示换目录。首版直接建 v1,后续升版在打开事务里
 * 逐级迁移。
 *
 * ## 打开序列(每一步都有历史事故背书)
 * 1. `mkdirSync(dirname, {recursive:true, mode:0o700})` —— node:sqlite **不会**
 *    自建父目录(全新卷首启炸库事故);
 * 2. `new DatabaseSync(path)` + `chmod 0o600` —— 库里有跨账号数据,必须收权限;
 * 3. `journal_mode=WAL` + `synchronous=FULL` —— 断电不丢已提交写;
 * 4. 建表与写版本号在同一个事务里 —— 半建成的库不可用。
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 当前 schema 版本。 */
export const SCHEMA_VERSION = 1
/** 仍可迁移(实际上=直接拒开)的最老版本。 */
export const OLDEST_SCHEMA = 1

/** kv 里存 schema 版本的键。 */
export const SCHEMA_KEY = 'board/schema'

/** 库类型。 */
export type DbMode = 'personal' | 'shared'

/** 解释 `version` 为何拒开。 */
export function tooOld(version: number): string {
  return `board 数据库 schema ${version} 早于本版本可迁移的 schema ${OLDEST_SCHEMA};请换用新的状态目录`
}

/** task/event 两库共用的 DDL。 */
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
  due_on TEXT,
  repeat TEXT NOT NULL,
  repeat_until TEXT,
  repeat_of TEXT,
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
CREATE UNIQUE INDEX IF NOT EXISTS task_repeat_once
  ON task (IFNULL(board_id, ''), repeat_of, scheduled_on) WHERE repeat_of IS NOT NULL;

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

/** 读 kv 里的 schema 版本(缺行 = 全新库)。 */
function readVersion(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(SCHEMA_KEY) as { value?: string } | undefined
  if (row === undefined || typeof row.value !== 'string') return undefined
  const parsed = Number(row.value)
  return Number.isInteger(parsed) ? parsed : undefined
}

/**
 * 打开(或创建)一个 board 库。
 *
 * @param path - 绝对路径(个人库 = 工作区派生;共享池 = cwd 基)。
 * @param mode - personal / shared,决定额外的表。
 * @returns 已建表、已写版本的连接;调用方负责 close。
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
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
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
