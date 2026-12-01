/**
 * presence SQLite 存储:一租户一库,库路径派生自账号工作区。
 *
 * ## 为什么是"一账号一库"而不是"一张全局表 + tenant 列"
 * 与 tasks(34 号 §2.3 A1 拍板)和 memory(23 号 §3.1 方案 C)同一裁定:多租户隔离
 * 靠**物理分库**保证,查询天然不跨租户,而不是靠每条 SQL 记得加 WHERE。漏一个
 * WHERE 是静默的越权读;分错库是立即的 open 失败。后者可测,前者不可测。
 *
 * ## 路径必须派生自 workspaces/<账号>/(tenant-scan T1 断言面)
 * `tenantRoot = $ETERNA_TENANT_ROOT ?? $DSH_HOME/workspaces`,库落
 * `<tenantRoot>/<account>/.eterna/presence.sqlite3`——与 memory/tasks 同目录惯例。
 * 禁 `os.tmpdir()`、禁绝对路径字面量、禁 `..` 逃逸(assertAccountName 兜路径段)。
 *
 * ## 为什么 realm 名要断言
 * account 名会被拼进路径。一个含 `/` 或 `..` 的 account 能写到别的租户目录或越出
 * 根目录。access 的账号校验在前端/注册面已经拦过,但库层不能**依赖**上游校验——
 * 这一层的断言是最后一道,且成本为零。
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Claim, ClaimStatus, DeliveryMode, MessageState, PresenceMessage } from '../types.ts'
import { OLDEST_SCHEMA, SCHEMA_DDL, SCHEMA_VERSION, tooOld } from './schema.ts'

/** kv 键(唯一真值源,读写两侧共用)。 */
export const KV = {
  store: { schema: 'presence/schema' },
  /** 每用户覆盖配置(JSON;设置分区保存)。 */
  settings: 'presence/settings',
} as const

/** 租户根基目录($ETERNA_TENANT_ROOT → $DSH_HOME/workspaces → cwd/workspaces)。 */
export function defaultTenantRoot(): string {
  return process.env.ETERNA_TENANT_ROOT ?? join(process.env.DSH_HOME ?? process.cwd(), 'workspaces')
}

/** 账号工作区目录 → 本包库文件路径(与 memory/tasks 的 `.eterna/` 同目录惯例)。 */
export function presenceDbPath(workspaceDir: string): string {
  return join(workspaceDir, '.eterna', 'presence.sqlite3')
}

/** account 必须是安全的账号目录名(非空、非 `.`/`..`、无路径分隔符与 NUL)——fail-closed 防逃逸。 */
export function assertAccountName(account: string): void {
  if (account === '' || account === '.' || account === '..' || account.includes('/')
    || account.includes('\\') || account.includes('\0')) {
    throw new Error(`非法租户账号「${account}」:必须是非空、不含路径分隔符的账号目录名`)
  }
}

/** Store 构造选项。 */
export interface PresenceStoreOptions {
  /** 账号工作区目录;显式给定即覆盖 tenantRoot+account 派生(realm 路由默认工厂用)。 */
  readonly workspaceDir?: string
  /** 租户根基目录;缺省 {@link defaultTenantRoot}。 */
  readonly tenantRoot?: string
  /** 时钟注入(测试与 TTL 判定;缺省 Date.now)。 */
  readonly now?: () => number
}

/** 行形状(数据库 → 类型面的收窄点,避免 as 乱飞)。 */
interface ClaimRow {
  readonly id: string
  readonly session_id: string
  readonly topic: string
  readonly paths: string
  readonly status: string
  readonly created_at: string
  readonly updated_at: string
}

interface MessageRow {
  readonly id: string
  readonly from_session_id: string
  readonly to_session_id: string
  readonly body: string
  readonly mode: string
  readonly state: string
  readonly client_ref: string | null
  readonly reply_to: string | null
  readonly note: string | null
  readonly created_at: string
  readonly delivered_at: string | null
  readonly settled_at: string | null
}

/** 声明写入入参(未落库的新声明)。 */
export interface ClaimInput {
  readonly id: string
  readonly sessionId: string
  readonly topic: string
  readonly paths: readonly string[]
  readonly createdAt: string
}

/** 消息写入入参。 */
export interface MessageInput {
  readonly id: string
  readonly fromSessionId: string
  readonly toSessionId: string
  readonly text: string
  readonly mode: DeliveryMode
  readonly clientRef?: string
  readonly replyTo?: string
  readonly createdAt: string
}

/** ISO 时间(库内一律 ISO 8601 字符串,便于人读与 SQL 排序)。 */
function iso(at: number): string {
  return new Date(at).toISOString()
}

/** ISO 时间的 epoch ms(解析失败回 NaN,由查询侧过滤)。 */
function epoch(text: string): number {
  return Date.parse(text)
}

/** 行 → Claim(JSON 解析失败降级为空 paths,不让脏行炸掉整个花名册)。 */
function toClaim(row: ClaimRow): Claim {
  let paths: string[] = []
  try {
    const parsed: unknown = JSON.parse(row.paths)
    if (Array.isArray(parsed)) paths = parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    paths = []
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    topic: row.topic,
    paths,
    status: asClaimStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 状态收窄(未知值一律 active:宁可多一条告警,不可静默丢一条声明)。 */
function asClaimStatus(value: string): ClaimStatus {
  return value === 'done' || value === 'dropped' ? value : 'active'
}

/** 状态收窄(未知值一律 pending:未确认送达的单必须能被重试,不可当已送达)。 */
function asMessageState(value: string): MessageState {
  return value === 'delivered' || value === 'answered' || value === 'acked' || value === 'expired'
    ? value
    : 'pending'
}

/** 投递档收窄(未知值一律 queue:不打断对方是最安全的默认)。 */
function asMode(value: string): DeliveryMode {
  return value === 'steer' || value === 'inject' ? value : 'queue'
}

/** 行 → 消息。 */
function toMessage(row: MessageRow): PresenceMessage {
  const state = asMessageState(row.state)
  const text = row.body
  return {
    id: row.id,
    fromSessionId: row.from_session_id,
    toSessionId: row.to_session_id,
    text,
    mode: asMode(row.mode),
    state,
    ...row.client_ref === null ? {} : { clientRef: row.client_ref },
    ...row.reply_to === null ? {} : { replyTo: row.reply_to },
    ...row.note === null ? {} : { note: row.note },
    createdAt: row.created_at,
    ...row.delivered_at === null ? {} : { deliveredAt: row.delivered_at },
    ...row.settled_at === null ? {} : { settledAt: row.settled_at },
  }
}

/**
 * 状态推进的**单向秩**(数值越大越靠后;同秩可互相覆盖但不可回退)。
 *
 * 为什么必须在库层钉秩而不是只靠 `from` 匹配:初版只做 `WHERE state = ?`(CAS),
 * 结果调用方传 `('delivered','pending')` 时 SQL 匹配成功、状态真的倒退了——
 * 倒退会让同一条消息被**重复投递**,而重复唤醒比丢失更扰人。秩判定放在 SQL 里
 * 与 CAS 同一原子语句执行,不会被并发绕过。
 */
const MESSAGE_RANK: Readonly<Record<MessageState, number>> = {
  pending: 0,
  delivered: 1,
  answered: 2,
  acked: 2,
  expired: 2,
}

/**
 * 单租户 presence 库。
 *
 * 全部写操作都接受外部时间戳(不自己取 Date.now):TTL/过期判定由调用方统一
 * 用注入的时钟算,库层只存事实。这让"过期"可测,而不会因为测试跑得慢而抖动。
 */
export class PresenceStore {
  readonly db: DatabaseSync
  /** 库文件绝对路径(tenant-scan 断言与运维面共用)。 */
  readonly path: string
  /** 本库绑定的账号(realm 路由键)。 */
  readonly account: string
  /** 该账号的工作区目录(库路径派生基)。 */
  readonly workspaceDir: string
  readonly #now: () => number

  /**
   * 打开(或创建)账号的库;schema 守卫与建表在一个事务内完成。
   * @param account - 账号目录名(须通过 {@link assertAccountName})。
   * @param options - 目录覆盖与时钟注入。
   * @throws 库版本不可迁移/不可识别,或建表失败。
   */
  constructor(account: string, options: PresenceStoreOptions = {}) {
    assertAccountName(account)
    this.account = account
    this.#now = options.now ?? ((): number => Date.now())
    const workspace = options.workspaceDir ?? join(options.tenantRoot ?? defaultTenantRoot(), account)
    this.workspaceDir = workspace
    this.path = presenceDbPath(workspace)
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(this.path)
    try {
      chmodSync(this.path, 0o600)
      // WAL + synchronous=FULL:tasks 同款。跨会话消息是「送达即生效」的事实,
      // 不能因为掉电丢掉一条已返回成功的投递记录。
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.readKV(KV.store.schema)
      if (version !== undefined && Number(version) > SCHEMA_VERSION) {
        throw new Error(`不支持的 presence 数据库版本 ${version}`)
      }
      if (version !== undefined && Number(version) < OLDEST_SCHEMA) throw new Error(tooOld(Number(version)))
      this.atomic(() => {
        this.db.exec(SCHEMA_DDL)
        this.writeKV(KV.store.schema, String(SCHEMA_VERSION))
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** 现在(注入时钟;epoch ms)。 */
  now(): number {
    return this.#now()
  }

  /** 单事务(savepoint 语义:嵌套调用时内层失败只回滚自己)。 */
  atomic<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT presence_atomic')
    try {
      const value = fn()
      this.db.exec('RELEASE presence_atomic')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK TO presence_atomic')
      this.db.exec('RELEASE presence_atomic')
      throw error
    }
  }

  /** 关闭句柄(插件配逆/路由逐出调用)。 */
  close(): void {
    this.db.close()
  }

  // ── kv ─────────────────────────────────────────────────────────────
  /** 读 kv(不存在返回 undefined)。 */
  readKV(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  /** 写 kv(upsert)。 */
  writeKV(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  /**
   * 删 kv(不存在即无操作)。
   *
   * 「恢复部署默认」必须真的删行而不是写回当前生效值——否则部署基线以后变了,
   * 用户会被钉在旧值上(看起来像默认,实际是一条隐藏覆盖)。
   */
  deleteKV(key: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key)
  }

  // ── claim ──────────────────────────────────────────────────────────
  /**
   * 写入/替换一个会话的 active 声明。
   *
   * **每会话至多一条 active 声明**:新声明把该会话此前的 active 声明置为 dropped。
   * 理由——声明是"我现在在做什么"的单值事实,不是历史列表;留着旧 active 会让
   * 查重把同一会话干完的活报成撞车。历史仍保留(dropped),供 P3 审计面用。
   *
   * @param input - 新声明(含调用方生成 id 与时间戳)。
   * @returns 落库后的声明。
   */
  declareClaim(input: ClaimInput): Claim {
    return this.atomic(() => {
      this.db.prepare("UPDATE claim SET status = 'dropped', updated_at = ? WHERE session_id = ? AND status = 'active'")
        .run(input.createdAt, input.sessionId)
      this.db.prepare(
        'INSERT INTO claim (id, session_id, topic, paths, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(input.id, input.sessionId, input.topic, JSON.stringify(input.paths), 'active', input.createdAt, input.createdAt)
      const row = this.db.prepare('SELECT * FROM claim WHERE id = ?').get(input.id) as ClaimRow | undefined
      if (row === undefined) throw new Error('claim 写入后读不回,库状态异常')
      return toClaim(row)
    })
  }

  /**
   * 结束一个会话的 active 声明(完成/放弃)。
   * @param sessionId - 会话 id。
   * @param status - done 或 dropped。
   * @param at - ISO 时间。
   * @returns 受影响条数(0 = 本来就没有 active 声明,不是错误)。
   */
  endClaim(sessionId: string, status: Exclude<ClaimStatus, 'active'>, at: string): number {
    const result = this.db.prepare("UPDATE claim SET status = ?, updated_at = ? WHERE session_id = ? AND status = 'active'")
      .run(status, at, sessionId)
    return Number(result.changes)
  }

  /** 某会话当前的 active 声明。 */
  activeClaimOf(sessionId: string): Claim | undefined {
    const row = this.db.prepare("SELECT * FROM claim WHERE session_id = ? AND status = 'active'").get(sessionId) as ClaimRow | undefined
    return row === undefined ? undefined : toClaim(row)
  }

  /**
   * 参与查重的 active 声明(排除自己会话、按 TTL 过滤过期)。
   *
   * TTL 在**查询侧**过滤而不是落库过期——声明过期不该写库(那需要定时器),
   * 且过期声明留着仍可审计。
   *
   * @param excludeSessionId - 排除的会话(通常是调用方自己)。
   * @param ttlMs - 有效期;`updatedAt` 早于 now-ttl 的不返回。
   * @param limit - 条数上限(热路径防护)。
   */
  liveClaims(excludeSessionId: string, ttlMs: number, limit = 200): readonly Claim[] {
    const cutoff = iso(this.#now() - ttlMs)
    const rows = this.db.prepare(
      "SELECT * FROM claim WHERE status = 'active' AND session_id <> ? AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?",
    ).all(excludeSessionId, cutoff, limit) as unknown as ClaimRow[]
    return rows.map(toClaim)
  }

  /** 全部 active 声明(花名册用;调用方自己按可见性过滤)。 */
  activeClaims(ttlMs: number, limit = 500): readonly Claim[] {
    const cutoff = iso(this.#now() - ttlMs)
    const rows = this.db.prepare(
      "SELECT * FROM claim WHERE status = 'active' AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?",
    ).all(cutoff, limit) as unknown as ClaimRow[]
    return rows.map(toClaim)
  }

  // ── message ────────────────────────────────────────────────────────
  /**
   * 落一条待投递消息。
   *
   * 幂等:`(from_session_id, client_ref)` 上建了部分唯一索引;调用方带 clientRef
   * 重发时**先查后写**(见 {@link byClientRef}),命中即复用——不靠 INSERT OR IGNORE
   * 吞掉异常,因为调用方需要拿回既有单去做投递重试。
   *
   * @param input - 消息入参。
   * @returns 落库后的消息。
   */
  insertMessage(input: MessageInput): PresenceMessage {
    this.db.prepare(
      'INSERT INTO message (id, from_session_id, to_session_id, body, mode, state, client_ref, reply_to, created_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.id, input.fromSessionId, input.toSessionId, input.text, input.mode, 'pending',
      input.clientRef ?? null, input.replyTo ?? null, input.createdAt,
    )
    const row = this.db.prepare('SELECT * FROM message WHERE id = ?').get(input.id) as MessageRow | undefined
    if (row === undefined) throw new Error('message 写入后读不回,库状态异常')
    return toMessage(row)
  }

  /** 按幂等键查既有消息。 */
  byClientRef(fromSessionId: string, clientRef: string): PresenceMessage | undefined {
    const row = this.db.prepare('SELECT * FROM message WHERE from_session_id = ? AND client_ref = ?')
      .get(fromSessionId, clientRef) as MessageRow | undefined
    return row === undefined ? undefined : toMessage(row)
  }

  /** 按 id 查消息。 */
  messageById(id: string): PresenceMessage | undefined {
    const row = this.db.prepare('SELECT * FROM message WHERE id = ?').get(id) as MessageRow | undefined
    return row === undefined ? undefined : toMessage(row)
  }

  /**
   * 状态推进(**单向**,秩只增不减;不倒退)。见模块级 {@link MESSAGE_RANK}。
   *
   * @param id - 消息 id。
   * @param from - 期望的当前状态(CAS)。
   * @param to - 目标状态(秩不得低于 from)。
   * @param at - ISO 时间。
   * @param note - 失败/过期原因(可选)。
   * @returns 是否真的推进了;倒退或 CAS 失败都返回 false。
   */
  advanceMessage(id: string, from: MessageState, to: MessageState, at: string, note?: string): boolean {
    if (MESSAGE_RANK[to] < MESSAGE_RANK[from]) return false
    const settled = to === 'pending' ? null : at
    const delivered = to === 'delivered' ? at : null
    const result = this.db.prepare(
      'UPDATE message SET state = ?, note = COALESCE(?, note), '
      + 'delivered_at = COALESCE(?, delivered_at), settled_at = COALESCE(?, settled_at) '
      + 'WHERE id = ? AND state = ?',
    ).run(to, note ?? null, delivered, settled, id, from)
    return Number(result.changes) > 0
  }

  /**
   * 某会话的收件箱(按状态过滤,新在前)。
   * @param sessionId - 收件会话。
   * @param states - 关心的状态;缺省全部。
   * @param limit - 条数上限。
   */
  inboxOf(sessionId: string, states?: readonly MessageState[], limit = 50): readonly PresenceMessage[] {
    if (states === undefined) {
      const rows = this.db.prepare(
        'SELECT * FROM message WHERE to_session_id = ? ORDER BY created_at DESC LIMIT ?',
      ).all(sessionId, limit) as unknown as MessageRow[]
      return rows.map(toMessage)
    }
    if (states.length === 0) return []
    const placeholders = states.map(() => '?').join(', ')
    const rows = this.db.prepare(
      `SELECT * FROM message WHERE to_session_id = ? AND state IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`,
    ).all(sessionId, ...states, limit) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /** 某会话的待投递(pending)消息,**旧在前**(按到达顺序投递,不插队)。 */
  pendingTo(sessionId: string, limit = 20): readonly PresenceMessage[] {
    const rows = this.db.prepare(
      "SELECT * FROM message WHERE to_session_id = ? AND state = 'pending' ORDER BY created_at ASC LIMIT ?",
    ).all(sessionId, limit) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /**
   * 全部 pending 消息(启动补投用;按到达顺序)。
   * @param limit - 条数上限。
   */
  allPending(limit = 200): readonly PresenceMessage[] {
    const rows = this.db.prepare(
      "SELECT * FROM message WHERE state = 'pending' ORDER BY created_at ASC LIMIT ?",
    ).all(limit) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /** 该会话是否已有一条 pending 消息(避免同一目标重复投递又重复落库的判断入口)。 */
  hasPendingTo(sessionId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS n FROM message WHERE to_session_id = ? AND state = 'pending' LIMIT 1")
      .get(sessionId) as { n: number } | undefined
    return row !== undefined
  }
}

/** 便于诊断:把一个值安全转成 SQL 入参(不把 undefined 递给 SQLite)。 */
export function sqlValue(value: string | number | null | undefined): SQLInputValue {
  return value ?? null
}

/** 时钟缺省(导出给需要与库同一口径的调用方)。 */
export const nowIso = (at: number): string => iso(at)

/** 解析 ISO(导出给需要与库同一口径的调用方)。 */
export const parseIso = (text: string): number => epoch(text)
