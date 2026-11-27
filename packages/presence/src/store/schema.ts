/**
 * presence 库 schema 版本与守卫(与 tasks/src/store/schema.ts 同款机制,不复用其常量:
 * 两库独立演进,共用常量会让任一包升版强制另一包升版)。
 *
 * 前向守卫 + tooOld 拒开的口径与 tasks 一致:
 * - 库版本高于 SCHEMA_VERSION 拒开(未来版本写的库不误读);
 * - 低于 OLDEST_SCHEMA 拒开并提示换新状态目录。
 */
export const SCHEMA_VERSION = 1
export const OLDEST_SCHEMA = 1

/** 解释 `version` 为何拒开。 */
export const tooOld = (version: number): string =>
  `presence 数据库 schema ${version} 早于本版本可迁移的 schema ${OLDEST_SCHEMA};请换用新的状态目录`

/**
 * 建表 DDL(单事务执行)。
 *
 * 三张表对应三类事实,刻意**不合并**:
 * - `claim`:工作声明(可变的当前意图,带 TTL 语义由查询侧过滤);
 * - `message`:消息台账(append-heavy,状态单向推进);
 * - `kv`:库级元数据(schema 版本、每用户覆盖配置)。
 *
 * 索引按**查询形状**建,不按字段顺序:花名册按 session 读 claim、收件箱按 to+state
 * 读 message、幂等按 (from, client_ref) 唯一。
 */
export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS claim (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  paths TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS claim_by_session ON claim (session_id, status);
CREATE INDEX IF NOT EXISTS claim_active ON claim (status, updated_at);

CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  from_session_id TEXT NOT NULL,
  to_session_id TEXT NOT NULL,
  body TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  client_ref TEXT,
  reply_to TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS message_inbox ON message (to_session_id, state, created_at);
CREATE INDEX IF NOT EXISTS message_outbox ON message (from_session_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS message_idempotent ON message (from_session_id, client_ref)
  WHERE client_ref IS NOT NULL;
`
