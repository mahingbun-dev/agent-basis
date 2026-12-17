import { DatabaseSync } from "node:sqlite";
import { coerceDomainKey } from "./entity-store.js";
const DEFAULT_MIN_SESSIONS_FOR_NEW_DOMAIN = 3;
const FIELD_LIMITS = { domainKey: 64, label: 128 };
const DOMAIN_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const DOMAIN_SOURCES = ["workspace", "taxonomy", "free"];
class DomainRegistryStore {
  #db;
  #now;
  #minSessions;
  #closed = false;
  constructor(dbPath, options = {}) {
    this.#db = new DatabaseSync(dbPath);
    this.#now = options.now ?? (() => Date.now());
    this.#minSessions = options.minSessionsForNewDomain ?? DEFAULT_MIN_SESSIONS_FOR_NEW_DOMAIN;
    if (!Number.isInteger(this.#minSessions) || this.#minSessions < 1) {
      this.#db.close();
      throw new RangeError(`[memory] minSessionsForNewDomain \u5FC5\u987B\u662F \u22651 \u7684\u6574\u6570,\u5F97\u5230:${String(options.minSessionsForNewDomain)}`);
    }
    if (dbPath !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS domain_registry (
        domain_key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        source TEXT NOT NULL,
        hit_sessions INTEGER NOT NULL DEFAULT 0,
        registered INTEGER,
        session_count INTEGER NOT NULL DEFAULT 0,
        memory_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS domain_hit_sessions (
        domain_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        hit_at INTEGER NOT NULL,
        PRIMARY KEY (domain_key, session_id)
      );
    `);
    this.syncFromMemories();
  }
  /**
   * 存量记忆回填(2026-12-15 修复,域注册表按账号分库配套):
   * 多租户分库后记忆落各账号库,但旧实现域注册表只在部署根库——账号库里
   * `memory_entity` 已有大量 domain_key(如 dsh-plugins/dsh-agui)却从不进注册表,
   * 面板域浏览空、chip 选不到、打标候选集为空导致碎片化。开库时把库里已有
   * 域键幂等回填为已注册域(已有记忆证明该域已被使用),并按 origin_session_id
   * 回填 domain_hit_sessions 标记(重启/状态丢失后可按会话反查所属域)。
   * 幂等可重入(开库自动调用;提取/写入新增域键后由消费面再调一次同步)。
   * 只读查询失败(全新库/旧 schema)静默跳过;键不合 kebab 规范的行忽略。
   */
  syncFromMemories() {
    let rows;
    let markers;
    try {
      rows = this.#db.prepare(`
        SELECT domain_key,
               COUNT(DISTINCT COALESCE(origin_session_id, 'row:' || id)) AS sessions,
               MIN(created_at) AS first_at,
               MAX(updated_at) AS last_at
        FROM memory_entity
        WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default'
        GROUP BY domain_key
      `).all();
      markers = this.#db.prepare(`
        SELECT domain_key, origin_session_id, MAX(updated_at) AS hit_at
        FROM memory_entity
        WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default'
          AND origin_session_id IS NOT NULL AND origin_session_id <> ''
          AND origin_session_id NOT IN ('dream', 'distill')
        GROUP BY domain_key, origin_session_id
      `).all();
    } catch {
      return;
    }
    if (rows.length === 0) return;
    const now = this.#now();
    const valid = rows.map((raw) => ({
      key: typeof raw["domain_key"] === "string" ? raw["domain_key"] : "",
      sessions: toNumber(raw["sessions"]),
      firstAt: toNumber(raw["first_at"]),
      lastAt: toNumber(raw["last_at"])
    })).filter((row) => DOMAIN_KEY_PATTERN.test(row.key) && row.key.length <= FIELD_LIMITS.domainKey && row.key !== "default");
    if (valid.length === 0) return;
    this.#transaction(() => {
      const select = this.#db.prepare("SELECT * FROM domain_registry WHERE domain_key = ?");
      const insert = this.#db.prepare(`
        INSERT INTO domain_registry (
          domain_key, label, source, hit_sessions, registered, session_count, memory_count, last_used_at, created_at
        ) VALUES (?, ?, 'free', ?, ?, ?, 0, ?, ?)
      `);
      const refresh = this.#db.prepare(`
        UPDATE domain_registry SET
          registered = COALESCE(registered, ?),
          hit_sessions = MAX(hit_sessions, ?),
          session_count = MAX(session_count, ?),
          last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN ? ELSE last_used_at END
        WHERE domain_key = ?
      `);
      for (const row of valid) {
        const existing = select.get(row.key);
        if (existing === void 0) {
          insert.run(row.key, row.key, row.sessions, now, row.sessions, row.lastAt, row.firstAt);
        } else {
          refresh.run(now, row.sessions, row.sessions, row.lastAt, row.lastAt, row.key);
        }
      }
      const marker = this.#db.prepare(
        "INSERT OR IGNORE INTO domain_hit_sessions (domain_key, session_id, hit_at) VALUES (?, ?, ?)"
      );
      for (const raw of markers) {
        const key = typeof raw["domain_key"] === "string" ? raw["domain_key"] : "";
        const sessionId = typeof raw["origin_session_id"] === "string" ? raw["origin_session_id"].trim() : "";
        if (!DOMAIN_KEY_PATTERN.test(key) || key.length > FIELD_LIMITS.domainKey || key === "default") continue;
        if (sessionId.length === 0 || sessionId.length > SESSION_ID_MAX_CHARS) continue;
        marker.run(key, sessionId, toNumber(raw["hit_at"]));
      }
    });
  }
  /**
   * 会话域恢复(重启/内存态丢失后的持久证据反查):该会话命中过且已注册的域,
   * 按最近命中倒序取第一条。只读;未命中/仅候选 → null。
   */
  resolveSessionDomain(sessionId) {
    this.#assertOpen();
    const session = validateSessionId(sessionId);
    this.syncFromMemories();
    const row = this.#db.prepare(`
      SELECT r.* FROM domain_hit_sessions h
      JOIN domain_registry r ON r.domain_key = h.domain_key
      WHERE h.session_id = ? AND r.registered IS NOT NULL
      ORDER BY h.hit_at DESC, r.domain_key ASC
      LIMIT 1
    `).get(session);
    return row === void 0 ? null : this.#withLiveCount(toDomainRecord(row));
  }
  /**
   * workspace 即显式域:登记即注册(跳过打标,18 §1.3)。
   * 重复调用 = upsert:更新 label、刷新最近使用,保留首次注册时间与既有计数;
   * 已有自由域候选经此调用升格为 workspace(hit_sessions 留档)。
   */
  ensureWorkspaceDomain(domainKey, label) {
    this.#assertOpen();
    const key = validateDomainKey(domainKey);
    const name = validateLabel(label);
    const now = this.#now();
    this.#db.prepare(`
      INSERT INTO domain_registry (domain_key, label, source, registered, last_used_at, created_at)
      VALUES (?, ?, 'workspace', ?, ?, ?)
      ON CONFLICT(domain_key) DO UPDATE SET
        label = excluded.label,
        source = 'workspace',
        registered = COALESCE(registered, excluded.registered),
        last_used_at = excluded.last_used_at
    `).run(key, name, now, now, now);
    return this.#mustResolve(key);
  }
  /**
   * 自由域候选命中计数(Q2:≥minSessions 个**独立会话**命中才转正;调用方
   * 按「每会话至多一次」纪律触发,store 只管计数与转正)。
   * - 未登记键:首轮即建候选行(source='free',label 缺省=域键本身);
   * - 候选中:hit_sessions+1,达到阈值置 registered 转正;
   * - 已注册:候选通道关闭(hit_sessions 封存、registered 不动),只刷新
   *   last_used_at。
   * 返回计数/转正后的最新行。事务内执行。
   */
  recordHit(candidateKey, label) {
    this.#assertOpen();
    const key = validateDomainKey(candidateKey);
    return this.#transaction(() => this.#recordHitLocked(key, label));
  }
  /** recordHit 的事务内执行体(recordSessionHit 在自身事务内复用,禁止嵌套 BEGIN)。 */
  #recordHitLocked(key, label) {
    const now = this.#now();
    const existing = this.#select(key);
    if (existing === null) {
      this.#db.prepare(`
        INSERT INTO domain_registry (domain_key, label, source, hit_sessions, last_used_at, created_at)
        VALUES (?, ?, 'free', 1, ?, ?)
      `).run(key, label === void 0 ? key : validateLabel(label), now, now);
    } else if (existing.registered === null) {
      const hitSessions = existing.hitSessions + 1;
      const registered = hitSessions >= this.#minSessions ? now : null;
      this.#db.prepare("UPDATE domain_registry SET hit_sessions = ?, registered = ?, last_used_at = ? WHERE domain_key = ?").run(hitSessions, registered, now, key);
    } else {
      this.#db.prepare("UPDATE domain_registry SET last_used_at = ? WHERE domain_key = ?").run(now, key);
    }
    return this.#mustResolve(key);
  }
  /**
   * 会话域命中(T10,「每会话每域至多一次」的持久去重):domain_hit_sessions
   * 落 marker 行(主键 (domain_key, session_id)),进程重启后同会话重复解析
   * 不会二次计数——「≥3 **独立**会话才转正」(Q2)的纪律由持久 marker 钉死,
   * 不依赖调用方内存态。
   * - 首次:marker 落行后,已注册域按 touchUsed 口径 session_count+1;
   *   候选/未登记键走 recordHit 计数(达标即转正);
   * - 重复(该会话已对该域计过):不计数不刷新,仅回读当前行。
   * 事务内执行;label 仅未登记键首建时生效(既有行不改 label)。
   */
  recordSessionHit(domainKey, sessionId, label) {
    this.#assertOpen();
    const key = validateDomainKey(domainKey);
    const session = validateSessionId(sessionId);
    return this.#transaction(() => {
      const marker = this.#db.prepare("SELECT hit_at FROM domain_hit_sessions WHERE domain_key = ? AND session_id = ?").get(key, session);
      if (marker !== void 0) {
        return { counted: false, record: this.#mustResolve(key) };
      }
      this.#db.prepare("INSERT INTO domain_hit_sessions (domain_key, session_id, hit_at) VALUES (?, ?, ?)").run(key, session, this.#now());
      const existing = this.#select(key);
      if (existing !== null && existing.registered !== null) {
        this.#db.prepare("UPDATE domain_registry SET session_count = session_count + 1, last_used_at = ? WHERE domain_key = ?").run(this.#now(), key);
        return { counted: true, record: this.#mustResolve(key) };
      }
      return { counted: true, record: this.#recordHitLocked(key, label) };
    });
  }
  /** 该会话对某域的最近一次命中时刻;未命中过返回 null(T13 观察面/测试用)。 */
  sessionHitAt(domainKey, sessionId) {
    this.#assertOpen();
    const row = this.#db.prepare("SELECT hit_at FROM domain_hit_sessions WHERE domain_key = ? AND session_id = ?").get(validateDomainKey(domainKey), validateSessionId(sessionId));
    if (row === void 0) return null;
    const value = row["hit_at"];
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    throw new TypeError(`[memory] domain_hit_sessions.hit_at \u5217\u51FA\u73B0\u975E\u6570\u503C:${String(value)}`);
  }
  /** 按域键取一行;不存在返回 null。 */
  resolve(domainKey) {
    this.#assertOpen();
    return this.#select(domainKey);
  }
  /**
   * 全量列表;onlyRegistered=true 只取已转正域(T10 打标「先归并」的候选集)。
   * 排序:已注册在前,组内按最近使用降序(缺省回落创建时间),键名稳定兜底。
   */
  list(onlyRegistered = false) {
    this.#assertOpen();
    const order = "ORDER BY (registered IS NULL), COALESCE(last_used_at, created_at) DESC, domain_key ASC";
    const rows = onlyRegistered ? this.#db.prepare(`SELECT * FROM domain_registry WHERE registered IS NOT NULL ${order}`).all() : this.#db.prepare(`SELECT * FROM domain_registry ${order}`).all();
    return rows.map((row) => this.#withLiveCount(toDomainRecord(row)));
  }
  /**
   * 域被会话使用:session_count+1、last_used_at=now。
   * 未登记键返回 null(不隐式建行——建行只走 ensure/recordHit 两条显式通道)。
   */
  touchUsed(domainKey) {
    this.#assertOpen();
    const key = validateDomainKey(domainKey);
    this.#db.prepare(
      "UPDATE domain_registry SET session_count = session_count + 1, last_used_at = ? WHERE domain_key = ?"
    ).run(this.#now(), key);
    return this.#select(key);
  }
  /** 关库(插件卸载时调用;幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[memory] DomainRegistryStore \u5DF2\u5173\u95ED");
  }
  #select(domainKey) {
    const row = this.#db.prepare("SELECT * FROM domain_registry WHERE domain_key = ?").get(domainKey);
    return row === void 0 ? null : this.#withLiveCount(toDomainRecord(row));
  }
  /** 写入路径回读(行必在;守卫仅为类型收窄,不掩盖逻辑缺口)。 */
  #mustResolve(domainKey) {
    const row = this.#db.prepare("SELECT * FROM domain_registry WHERE domain_key = ?").get(domainKey);
    if (row === void 0) throw new Error("[memory] \u5185\u90E8\u9519\u8BEF:\u57DF\u884C\u5199\u5165\u540E\u4E0D\u53EF\u8BFB");
    return this.#withLiveCount(toDomainRecord(row));
  }
  /**
   * memoryCount 投影现算(2026-11-16 修复,M-M1 评审遗留):registry 的
   * memory_count 列自 T1 建表起无任何维护者(写入路径不碰该列),恒 0——
   * 面板域浏览「记忆 N 条」与画像工作区索引节全部失真。改为读取时对
   * memory_entity 现算(live + approved + 该域);registry 列废弃留档不再读。
   * entity 表由 EntityMemoryStore 开库迁移保证存在(同库),但防御旧库/异构
   * 读取面:查询失败 fail-open 记 0(计数是展示位,不赌)。
   */
  #withLiveCount(record) {
    return { ...record, memoryCount: this.#liveMemoryCount(record.domainKey) };
  }
  #liveMemoryCount(domainKey) {
    try {
      const row = this.#db.prepare(
        "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' AND scope = 'domain' AND domain_key = ?"
      ).get(domainKey);
      return typeof row?.c === "number" ? row.c : Number(row?.c ?? 0);
    } catch {
      return 0;
    }
  }
  /** 事务包装:异常 ROLLBACK 后原样重抛(与 entity-store 同款,带回传值)。 */
  #transaction(body) {
    this.#db.exec("BEGIN");
    try {
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
function toDomainRecord(row) {
  return {
    domainKey: toStringValue(row["domain_key"]),
    label: toStringValue(row["label"]),
    source: toEnum("source", row["source"], DOMAIN_SOURCES),
    hitSessions: toNumber(row["hit_sessions"]),
    registered: row["registered"] === null ? null : toNumber(row["registered"]),
    sessionCount: toNumber(row["session_count"]),
    memoryCount: toNumber(row["memory_count"]),
    lastUsedAt: row["last_used_at"] === null ? null : toNumber(row["last_used_at"]),
    createdAt: toNumber(row["created_at"])
  };
}
function toNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new TypeError(`[memory] sqlite \u6570\u503C\u5217\u51FA\u73B0\u975E\u6570\u503C:${String(value)}`);
}
function toStringValue(value) {
  if (typeof value === "string") return value;
  throw new TypeError(`[memory] sqlite \u6587\u672C\u5217\u51FA\u73B0\u975E\u6587\u672C:${String(value)}`);
}
function toEnum(field, value, allowed) {
  const text = toStringValue(value);
  if (allowed.includes(text)) return text;
  throw new TypeError(`[memory] sqlite \u5217 ${field} \u51FA\u73B0\u672A\u77E5\u679A\u4E3E\u503C:${text}`);
}
function validateDomainKey(value) {
  const trimmed = value.trim();
  if (!DOMAIN_KEY_PATTERN.test(trimmed)) {
    throw new RangeError(`[memory] domainKey \u5FC5\u987B\u662F kebab-case(\u5C0F\u5199\u5B57\u6BCD\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26):${trimmed}`);
  }
  if (trimmed.length > FIELD_LIMITS.domainKey) {
    throw new RangeError(`[memory] domainKey \u8D85\u957F(${trimmed.length} > ${FIELD_LIMITS.domainKey})`);
  }
  return trimmed;
}
function validateLabel(value) {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new RangeError("[memory] label \u4E0D\u80FD\u4E3A\u7A7A");
  if (trimmed.length > FIELD_LIMITS.label) throw new RangeError(`[memory] label \u8D85\u957F(${trimmed.length} > ${FIELD_LIMITS.label})`);
  return trimmed;
}
function validateSessionId(value) {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new RangeError("[memory] sessionId \u4E0D\u80FD\u4E3A\u7A7A");
  if (trimmed.length > SESSION_ID_MAX_CHARS) {
    throw new RangeError(`[memory] sessionId \u8D85\u957F(${trimmed.length} > ${SESSION_ID_MAX_CHARS})`);
  }
  return trimmed;
}
const SESSION_ID_MAX_CHARS = 128;
const DEFAULT_DOMAIN_TAG_MAX_TOKENS = 128;
const DOMAIN_TAG_CANDIDATE_LIMIT = 50;
const DOMAIN_TAG_MESSAGE_MAX_CHARS = 4e3;
const DOMAIN_TAGGING_PROMPT = [
  "# \u4F1A\u8BDD\u57DF\u6253\u6807(curator,\u57DF\u68C0\u6D4B\u4E0E\u6CE8\u518C)",
  "",
  "\u4F60\u662F\u4F1A\u8BDD\u57DF\u6253\u6807\u5668\u3002\u5224\u65AD\u4E0B\u65B9\u7684\u300C\u9996\u6761\u7528\u6237\u6D88\u606F\u300D\u5C5E\u4E8E\u54EA\u4E2A\u529F\u80FD\u57DF(\u5982\u90E8\u7F72\u3001\u5408\u540C\u5BA1\u67E5\u3001\u5185\u5BB9\u53D1\u5E03\u8FD9\u7C7B\u53EF\u8DE8\u4F1A\u8BDD\u590D\u7528\u7684\u4E3B\u9898\u57DF)\u3002\u4F60\u6CA1\u6709\u5DE5\u5177\u3001\u6CA1\u6709\u6587\u4EF6\u7CFB\u7EDF\u8BBF\u95EE\u6743,\u4E5F\u4E0D\u9700\u8981\u4EFB\u4F55\u9A8C\u8BC1:\u53EA\u7528\u7ED9\u51FA\u7684\u6750\u6599\u5224\u65AD,\u4E0D\u5F97\u5F15\u7528\u6216\u81C6\u9020\u6750\u6599\u4E4B\u5916\u7684\u4FE1\u606F,\u4E0D\u5F97\u5047\u88C5\u5DF2\u67E5\u8BC1\u3002",
  "",
  "## \u6253\u6807\u7EAA\u5F8B",
  "",
  "- \u5148\u5F52\u5E76:\u82E5\u6D88\u606F\u4E3B\u9898\u843D\u5728\u300C\u5DF2\u6CE8\u518C\u57DF\u6E05\u5355\u300D\u4E2D\u7684\u67D0\u4E2A\u57DF,\u5FC5\u987B\u9009\u5B83,\u4E0D\u5F97\u53E6\u8D77\u65B0\u540D\u6216\u8FD1\u4F3C\u53D8\u4F53\u3002",
  "- \u53EA\u6709\u6D88\u606F\u56F4\u7ED5\u4E00\u4E2A\u660E\u786E\u3001\u53EF\u8DE8\u4F1A\u8BDD\u590D\u7528\u7684\u4E3B\u9898\u57DF,\u4E14\u4E0D\u5728\u6E05\u5355\u4E2D\u65F6,\u624D\u63D0\u8BAE\u65B0\u57DF;\u57DF\u8981\u6982\u62EC\u4E3B\u9898,\u4E0D\u8981\u590D\u8FF0\u6D88\u606F\u7EC6\u8282\u3002",
  "- \u9664\u7EAF\u7CB9\u7684\u5BD2\u6684\u95EE\u5019\u6216\u65E0\u4E3B\u9898\u95F2\u8C08\u5916,\u4E0D\u8981\u8F7B\u6613\u5224\u5B9A\u4E0D\u6253\u6807:\u4E00\u6B21\u5177\u4F53\u7684\u5F00\u53D1/\u8C03\u7814/\u8FD0\u7EF4/\u5199\u4F5C\u4EFB\u52A1\u4E5F\u5E94\u5F52\u5165\u5176\u4E3B\u9898\u57DF(\u5DF2\u6709\u5BF9\u5E94\u57DF\u65F6\u76F4\u63A5\u5F52\u5E76)\u3002",
  "",
  "## \u8F93\u51FA\u683C\u5F0F(\u4E25\u683C)",
  "",
  "\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u4E2A JSON \u5BF9\u8C61,\u4E0D\u9644\u5E26\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u6CE8\u91CA\u6216\u4EE3\u7801\u5757\u56F4\u680F:",
  '- \u5F52\u5E76\u5230\u5DF2\u6CE8\u518C\u57DF:{"match":"deploy"}',
  '- \u63D0\u8BAE\u65B0\u57DF:{"new":{"key":"contract-review","label":"\u5408\u540C\u5BA1\u67E5"}}(key \u4E3A kebab-case \u5C0F\u5199\u5B57\u6BCD\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26,\u226464;label \u4E3A\u7B80\u77ED\u4E2D\u6587\u5C55\u793A\u540D)',
  "- \u4E0D\u6253\u6807:{}"
].join("\n");
class DomainTagParseError extends Error {
  name = "DomainTagParseError";
  constructor(detail) {
    super(`[memory] \u4F1A\u8BDD\u57DF\u6253\u6807\u8F93\u51FA\u4E0D\u53EF\u89E3\u6790:${detail}`);
  }
}
function parseDomainTagOutput(text) {
  const value = parseLooseJsonObject(text.trim());
  if (value === void 0) throw new DomainTagParseError(previewOf(text));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DomainTagParseError(`\u9876\u5C42\u4E0D\u662F JSON \u5BF9\u8C61:${previewOf(text)}`);
  }
  const record = value;
  const match = record["match"];
  if (typeof match === "string") {
    const key = coerceDomainKey(match);
    return key === void 0 ? { kind: "none" } : { kind: "match", domainKey: key };
  }
  const proposed = record["new"];
  if (typeof proposed === "object" && proposed !== null && !Array.isArray(proposed)) {
    const key = coerceDomainKey(proposed["key"]);
    if (key === void 0) return { kind: "none" };
    const rawLabel = proposed["label"];
    const label = typeof rawLabel === "string" && rawLabel.trim().length > 0 ? rawLabel.trim() : void 0;
    return { kind: "new", domainKey: key, ...label !== void 0 && { label } };
  }
  return { kind: "none" };
}
function parseLooseJsonObject(trimmed) {
  const candidates = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed);
  if (fence?.[1] !== void 0) candidates.push(fence[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
    }
  }
  return void 0;
}
function previewOf(text) {
  const chars = Array.from(text);
  return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 80).join("")}\u2026`;
}
function buildDomainTaggingUserText(input) {
  const domains = input.registeredDomains.slice(0, DOMAIN_TAG_CANDIDATE_LIMIT);
  const lines = domains.map((row) => `- ${row.domainKey}:${row.label}`);
  if (input.registeredDomains.length > domains.length) {
    lines.push(`- \u2026\u2026(\u53E6\u6709 ${input.registeredDomains.length - domains.length} \u4E2A\u5DF2\u6CE8\u518C\u57DF\u7701\u7565)`);
  }
  const message = fitTagMessage(input.firstUserMessage);
  return [
    "## \u9996\u6761\u7528\u6237\u6D88\u606F(\u53EA\u4F9D\u636E\u4EE5\u4E0B\u6750\u6599\u5224\u65AD)",
    message.length === 0 ? "(\u7A7A\u6D88\u606F)" : message,
    "",
    "## \u5DF2\u6CE8\u518C\u57DF\u6E05\u5355(\u5148\u5F52\u5E76:\u547D\u4E2D\u5176\u4E00\u8F93\u51FA match)",
    lines.length === 0 ? "(\u65E0)" : lines.join("\n")
  ].join("\n");
}
function fitTagMessage(text) {
  const chars = Array.from(text.trim());
  if (chars.length <= DOMAIN_TAG_MESSAGE_MAX_CHARS) return chars.join("");
  return `${chars.slice(0, DOMAIN_TAG_MESSAGE_MAX_CHARS).join("")}
(\u6D88\u606F\u8FC7\u957F,\u5DF2\u622A\u65AD)`;
}
function workspaceDomainKey(name) {
  const kebab = coerceDomainKey(name.trim());
  if (kebab !== void 0) return kebab;
  return `ws-${fnv1aHex(name.trim())}`;
}
function fnv1aHex(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
const NONE_RESOLUTION = {
  domainKey: null,
  label: null,
  source: "none",
  bound: false,
  counted: false
};
async function resolveDomain(input, tagger, options = {}) {
  const { registry, sessionId } = input;
  validateSessionId(sessionId);
  registry.syncFromMemories();
  const workspaceName = input.workspaceName?.trim();
  if (workspaceName !== void 0 && workspaceName.length > 0) {
    const key2 = workspaceDomainKey(workspaceName);
    const record = registry.ensureWorkspaceDomain(key2, workspaceName);
    const hit2 = registry.recordSessionHit(key2, sessionId);
    return { domainKey: key2, label: record.label, source: "workspace", bound: true, counted: hit2.counted };
  }
  const message = input.firstUserMessage?.trim() ?? "";
  if (message.length === 0 || tagger === void 0) return NONE_RESOLUTION;
  const candidates = registry.list(true).slice(0, options.maxCandidates ?? DOMAIN_TAG_CANDIDATE_LIMIT);
  const output = await tagger({ firstUserMessage: message, registeredDomains: candidates });
  const parsed = parseDomainTagOutput(output);
  if (parsed.kind === "none") return NONE_RESOLUTION;
  const key = parsed.domainKey;
  const row = registry.resolve(key);
  const wasRegistered = row !== null && row.registered !== null;
  const fallbackLabel = row?.label ?? key;
  const label = parsed.kind === "new" && parsed.label !== void 0 ? parsed.label : fallbackLabel;
  const hit = registry.recordSessionHit(key, sessionId, wasRegistered ? void 0 : label);
  const after = hit.record;
  if (after.registered !== null) {
    return {
      domainKey: key,
      label: after.label,
      source: wasRegistered ? "merged" : "promoted",
      bound: true,
      counted: hit.counted
    };
  }
  return { domainKey: key, label, source: "candidate", bound: false, counted: hit.counted };
}
export {
  DEFAULT_DOMAIN_TAG_MAX_TOKENS,
  DEFAULT_MIN_SESSIONS_FOR_NEW_DOMAIN,
  DOMAIN_TAGGING_PROMPT,
  DOMAIN_TAG_CANDIDATE_LIMIT,
  DOMAIN_TAG_MESSAGE_MAX_CHARS,
  DomainRegistryStore,
  DomainTagParseError,
  buildDomainTaggingUserText,
  parseDomainTagOutput,
  resolveDomain,
  workspaceDomainKey
};
