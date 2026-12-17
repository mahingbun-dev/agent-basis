import { DatabaseSync } from "node:sqlite";
const FIELD_LIMITS = {
  subject: 256,
  key: 128,
  /** 物理容量上限;业务上限(Gm0 单条 ≤2000 字)在 Memory 门面 writeEntity 收紧。 */
  content: 65536,
  summary: 200,
  domainKey: 64,
  originSessionId: 256,
  originTurnRef: 256
};
const ENTITY_KINDS = ["episodic", "semantic", "procedural"];
const ENTITY_SCOPES = ["user", "domain", "legacy-org"];
const ENTITY_REVIEW_STATES = ["pending", "approved", "rejected"];
const ENTITY_SOURCES = ["explicit", "agent", "consolidation", "compaction"];
const DOMAIN_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SUBJECT_PREFIX_MIGRATION_VERSION = 1;
const MIGRATION_COLUMNS = [
  { name: "kind", ddl: "ALTER TABLE memory_entity ADD COLUMN kind TEXT NOT NULL DEFAULT 'semantic'" },
  { name: "scope", ddl: "ALTER TABLE memory_entity ADD COLUMN scope TEXT NOT NULL DEFAULT 'domain'" },
  { name: "domain_key", ddl: "ALTER TABLE memory_entity ADD COLUMN domain_key TEXT" },
  { name: "review_state", ddl: "ALTER TABLE memory_entity ADD COLUMN review_state TEXT NOT NULL DEFAULT 'approved'" },
  { name: "origin_session_id", ddl: "ALTER TABLE memory_entity ADD COLUMN origin_session_id TEXT" },
  { name: "origin_turn_ref", ddl: "ALTER TABLE memory_entity ADD COLUMN origin_turn_ref TEXT" },
  { name: "source", ddl: "ALTER TABLE memory_entity ADD COLUMN source TEXT NOT NULL DEFAULT 'agent'" },
  { name: "last_used_at", ddl: "ALTER TABLE memory_entity ADD COLUMN last_used_at INTEGER" },
  { name: "use_count", ddl: "ALTER TABLE memory_entity ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0" }
];
class EntityMemoryStore {
  #db;
  #now;
  #closed = false;
  constructor(dbPath, options = {}) {
    this.#db = new DatabaseSync(dbPath);
    this.#now = options.now ?? (() => Date.now());
    if (dbPath !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS memory_entity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT,
        valid_at INTEGER NOT NULL,
        invalid_at INTEGER,
        confidence REAL NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'semantic',
        scope TEXT NOT NULL DEFAULT 'domain',
        domain_key TEXT,
        review_state TEXT NOT NULL DEFAULT 'approved',
        origin_session_id TEXT,
        origin_turn_ref TEXT,
        source TEXT NOT NULL DEFAULT 'agent',
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS memory_entity_subject_key
        ON memory_entity(subject, key, valid_at);
    `);
    this.#migrate();
  }
  /**
   * M-M1 T1 开库迁移(幂等,19 号 §3):
   * 1. 缺列补列——PRAGMA table_info(memory_entity) 检测,已存在才跳过;
   * 2. 检索面新索引(scope 域过滤 / review_state 评审过滤,CREATE IF NOT EXISTS);
   * 3. 存量 subject 前缀迁移四分支——user_version 门闩保证一次性(重开不重跑,
   *    否则已改写的 project:* 行会被无前缀分支的 default 域覆盖)。
   */
  #migrate() {
    const present = new Set(
      this.#db.prepare("PRAGMA table_info(memory_entity)").all().map((row) => toStringValue(row["name"]))
    );
    for (const column of MIGRATION_COLUMNS) {
      if (!present.has(column.name)) this.#db.exec(column.ddl);
    }
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS memory_entity_scope_live
        ON memory_entity(scope, domain_key, invalid_at);
      CREATE INDEX IF NOT EXISTS memory_entity_review
        ON memory_entity(review_state, invalid_at);
    `);
    const versionRow = this.#db.prepare("PRAGMA user_version").get();
    if (versionRow !== void 0 && toNumber(versionRow["user_version"]) >= SUBJECT_PREFIX_MIGRATION_VERSION) return;
    this.#transaction(() => {
      const rows = this.#db.prepare("SELECT id, subject FROM memory_entity").all();
      const apply = this.#db.prepare("UPDATE memory_entity SET subject = ?, scope = ?, domain_key = ? WHERE id = ?");
      for (const row of rows) {
        const classified = classifyLegacySubject(toStringValue(row["subject"]));
        apply.run(classified.subject, classified.scope, classified.domainKey, toNumber(row["id"]));
      }
      this.#db.exec(`PRAGMA user_version = ${SUBJECT_PREFIX_MIGRATION_VERSION}`);
    });
  }
  /** 写入一条实体记忆(同键顶替;事务;返回携带 undo 的结果)。 */
  write(input) {
    this.#assertOpen();
    const subject = validateText("subject", input.subject, FIELD_LIMITS.subject);
    const key = validateKey(input.key);
    const content = validateText("content", input.content, FIELD_LIMITS.content);
    const summary = input.summary === void 0 ? null : validateText("summary", input.summary, FIELD_LIMITS.summary);
    const confidence = input.confidence ?? 0.8;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new RangeError(`[memory] confidence \u5FC5\u987B\u5728 [0,1],\u5F97\u5230:${confidence}`);
    }
    const kind = assertOneOf("kind", input.kind, "semantic", ENTITY_KINDS);
    const scope = assertOneOf("scope", input.scope, "domain", ENTITY_SCOPES);
    const reviewState = assertOneOf("reviewState", input.reviewState, "approved", ENTITY_REVIEW_STATES);
    const source = assertOneOf("source", input.source, "agent", ENTITY_SOURCES);
    const domainKey = resolveDomainKey(input.domainKey, scope, subject);
    const originSessionId = input.originSessionId === void 0 ? null : validateText("originSessionId", input.originSessionId, FIELD_LIMITS.originSessionId);
    const originTurnRef = input.originTurnRef === void 0 ? null : validateText("originTurnRef", input.originTurnRef, FIELD_LIMITS.originTurnRef);
    const now = this.#now();
    const validAt = input.validAt ?? now;
    let record;
    let superseded;
    this.#transaction(() => {
      superseded = this.#liveRowsOf(subject, key);
      const stamp = this.#db.prepare("UPDATE memory_entity SET invalid_at = ?, updated_at = ? WHERE id = ?");
      for (const row of superseded) stamp.run(now, now, row.id);
      const result = this.#db.prepare(`
        INSERT INTO memory_entity (
          subject, key, content, summary, valid_at, invalid_at, confidence,
          kind, scope, domain_key, review_state, origin_session_id, origin_turn_ref, source,
          last_used_at, use_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      `).run(
        subject,
        key,
        content,
        summary,
        validAt,
        confidence,
        kind,
        scope,
        domainKey,
        reviewState,
        originSessionId,
        originTurnRef,
        source,
        now,
        now
      );
      record = {
        id: Number(result.lastInsertRowid),
        subject,
        key,
        content,
        summary,
        validAt,
        invalidAt: null,
        confidence,
        createdAt: now,
        updatedAt: now,
        kind,
        scope,
        domainKey,
        reviewState,
        originSessionId,
        originTurnRef,
        source,
        lastUsedAt: null,
        useCount: 0
      };
    });
    if (record === void 0 || superseded === void 0) {
      throw new Error("[memory] \u5185\u90E8\u9519\u8BEF:\u4E8B\u52A1\u4F53\u672A\u4EA7\u51FA\u7ED3\u679C");
    }
    const written = record;
    const replaced = superseded;
    let undone = false;
    return {
      decision: replaced.length > 0 ? "update" : "add",
      record: written,
      superseded: replaced,
      undo: () => {
        if (undone || this.#closed) return;
        undone = true;
        this.#transaction(() => {
          this.#db.prepare("DELETE FROM memory_entity WHERE id = ?").run(written.id);
          const revive = this.#db.prepare("UPDATE memory_entity SET invalid_at = NULL, updated_at = ? WHERE id = ?");
          for (const row of replaced) revive.run(row.updatedAt, row.id);
        });
      }
    };
  }
  /** 读当前 live 行;不存在返回 null。 */
  read(subject, key) {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT * FROM memory_entity WHERE subject = ? AND key = ? AND invalid_at IS NULL ORDER BY valid_at DESC, id DESC LIMIT 1"
    ).get(subject, key);
    return row === void 0 ? null : toRecord(row);
  }
  /** 全历史(live + 已顶替),按 valid_at 升序(审计/审批卡片用)。 */
  readAll(subject, key) {
    this.#assertOpen();
    return this.#db.prepare(
      "SELECT * FROM memory_entity WHERE subject = ? AND key = ? ORDER BY valid_at ASC, id ASC"
    ).all(subject, key).map(toRecord);
  }
  /**
   * 检索 live 行:多词 AND(大小写不敏感,匹配 key/content/summary/subject 拼接),
   * 排序 confidence DESC → updated_at DESC,limit 截断(默认 20)。词项为空返回 []。
   * 默认只取 approved 且非 legacy-org(18 §3.2:pending/rejected 留档不检索;
   * legacy-org 只留档,Q1 决议);readAll 面向审计不受此限。
   * scope/domainKey/subject 过滤全部落在 SQL WHERE(相似度排序之前——
   * Zep scoped retrieval 口径,19 号 §3-T2.2)。
   */
  search(query, options = {}) {
    this.#assertOpen();
    const terms = query.trim().toLowerCase().split(/\s+/u).filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const limit = options.limit ?? 20;
    const conditions = [];
    const params = [];
    for (const [field, value] of [
      ["subject", options.subject],
      ["scope", options.scope],
      ["domain_key", options.domainKey]
    ]) {
      if (value !== void 0) {
        conditions.push(`${field} = ?`);
        params.push(value);
      }
    }
    const where = conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : "";
    const rows = this.#db.prepare(
      `${LIVE_FILTER_SQL}${where} ORDER BY confidence DESC, updated_at DESC`
    ).all(...params);
    const hits = [];
    for (const row of rows) {
      if (hits.length >= limit) break;
      const record = toRecord(row);
      const matchedIn = matchFields(record, terms);
      if (matchedIn !== null) hits.push({ record, matchedIn });
    }
    return hits;
  }
  /** 全部可注入 live 行(索引用);可按主体过滤;排序 confidence DESC → updated_at DESC。过滤口径同 search。 */
  listLive(subject) {
    this.#assertOpen();
    const rows = subject === void 0 ? this.#db.prepare(`${LIVE_FILTER_SQL} ORDER BY confidence DESC, updated_at DESC`).all() : this.#db.prepare(
      `${LIVE_FILTER_SQL} AND subject = ? ORDER BY confidence DESC, updated_at DESC`
    ).all(subject);
    return rows.map(toRecord);
  }
  /**
   * 查重扫描面(Memory 门面四操作决策用,19 号 §3-T2.4):给定一次 prospective
   * 写入,取**同 scope+kind** 的全部 live 行。不过滤 review_state——查重是内容层
   * 去重,pending 行同样构成「既有记忆」;domain scope 按 domain_key 限定(域之间
   * 独立,18 §1.3);user/legacy-org 不按 subject 分(存量 user:<名> 行与新 'user'
   * 行同属用户画像层)。排序 confidence → updated_at → id,调用方取首个最大重叠即稳定。
   */
  liveRowsForDedup(prospective) {
    this.#assertOpen();
    const scope = assertOneOf("scope", prospective.scope, "domain", ENTITY_SCOPES);
    const kind = assertOneOf("kind", prospective.kind, "semantic", ENTITY_KINDS);
    const domainKey = resolveDomainKey(prospective.domainKey, scope, prospective.subject);
    const rows = scope === "domain" ? this.#db.prepare(
      "SELECT * FROM memory_entity WHERE invalid_at IS NULL AND scope = ? AND kind = ? AND domain_key = ? ORDER BY confidence DESC, updated_at DESC, id DESC"
    ).all(scope, kind, domainKey) : this.#db.prepare(
      "SELECT * FROM memory_entity WHERE invalid_at IS NULL AND scope = ? AND kind = ? ORDER BY confidence DESC, updated_at DESC, id DESC"
    ).all(scope, kind);
    return rows.map(toRecord);
  }
  /**
   * 单域 live 行数(M-M2 T8 Gm0 容量闸用,19 号 §4-T8):scope='domain' + 解析后
   * domain_key 的 live 行计数(invalid_at IS NULL)。不过滤 review_state——容量
   * 口径与查重面(liveRowsForDedup)一致:pending 行同样占用单域上限。仅 domain
   * 作用域有意义,prospective 的 scope 固定按 'domain' 解析域键。
   */
  countLiveInDomain(prospective) {
    this.#assertOpen();
    const domainKey = resolveDomainKey(prospective.domainKey, "domain", prospective.subject);
    const row = this.#db.prepare(
      "SELECT COUNT(*) AS n FROM memory_entity WHERE invalid_at IS NULL AND scope = 'domain' AND domain_key = ?"
    ).get(domainKey);
    return toNumber(row?.["n"]);
  }
  /**
   * 评审队列读取(19 号 §3-T2.6:管理面专用,不经模型工具):按 review_state 取行
   * (pending 待审队列 / rejected 审计;含已软失效行——物理行留档可审计),
   * 排序 updated_at DESC → id DESC。默认上限 100。
   */
  listForReview(state, limit = 100) {
    this.#assertOpen();
    return this.#db.prepare(
      "SELECT * FROM memory_entity WHERE review_state = ? ORDER BY updated_at DESC, id DESC LIMIT ?"
    ).all(state, limit).map(toRecord);
  }
  /**
   * Gm1 软失效入口(19 号 §3-T2.7):live 行打 invalid_at(被更优提案顶替),
   * 不动 review_state(区别于 review(id,'rejected') 的人审拒绝)与 updated_at
   * (时效锚点是内容变更)。行不存在或已非 live 返回 null。事务内执行。
   */
  supersede(id) {
    this.#assertOpen();
    let updated = null;
    this.#transaction(() => {
      const existing = this.#db.prepare("SELECT * FROM memory_entity WHERE id = ?").get(id);
      if (existing === void 0 || toRecord(existing).invalidAt !== null) return;
      this.#db.prepare("UPDATE memory_entity SET invalid_at = ? WHERE id = ?").run(this.#now(), id);
      const after = this.#db.prepare("SELECT * FROM memory_entity WHERE id = ?").get(id);
      if (after !== void 0) updated = toRecord(after);
    });
    return updated;
  }
  /**
   * 遗忘 = 应用逆闭包**真删**:物理 DELETE 该 (subject, key) 的全部行(live+历史),
   * 非打标;返回被删行快照(供审计/审批卡片展示「删掉了什么」)。事务内执行。
   */
  forget(subject, key) {
    this.#assertOpen();
    let records = [];
    let changes = 0;
    this.#transaction(() => {
      records = this.readAll(subject, key);
      const result = this.#db.prepare("DELETE FROM memory_entity WHERE subject = ? AND key = ?").run(subject, key);
      changes = Number(result.changes);
    });
    return { forgotten: changes, records };
  }
  /** 全表行数(测试/巡检用;含历史行)。 */
  count() {
    this.#assertOpen();
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM memory_entity").get();
    return toNumber(row?.["n"]);
  }
  /**
   * 评审落定(M-M1 T1 数据层;Memory 门面与审批链路在 T2/T9 接):
   * - approved:review_state 置 approved(待审行转生效;不动 invalid_at——
   *   已软失效的行不因批准复活,复活走 write 顶替);
   * - rejected:打 invalid_at 软失效(物理行保留可审计,检索/索引不可再得;
   *   区别于 forget 的真删)。
   * 不动 updated_at(时效锚点是内容变更,评审/命中强化不是——T3 半衰期依赖)。
   * 行不存在返回 null。事务内执行。
   */
  review(id, decision) {
    this.#assertOpen();
    let updated = null;
    this.#transaction(() => {
      const existing = this.#db.prepare("SELECT * FROM memory_entity WHERE id = ?").get(id);
      if (existing === void 0) return;
      if (decision === "rejected") {
        this.#db.prepare("UPDATE memory_entity SET review_state = 'rejected', invalid_at = COALESCE(invalid_at, ?) WHERE id = ?").run(this.#now(), id);
      } else {
        this.#db.prepare("UPDATE memory_entity SET review_state = 'approved' WHERE id = ?").run(id);
      }
      const after = this.#db.prepare("SELECT * FROM memory_entity WHERE id = ?").get(id);
      if (after !== void 0) updated = toRecord(after);
    });
    return updated;
  }
  /**
   * 命中强化(MemoryBank S+=1,18 §4.2):live 行 use_count+1、last_used_at=now。
   * 只作用 live 行(软失效/历史行不强化);同批重复 id 去重(一次调用至多计一次);
   * 不动 updated_at(理由同 review)。返回实际强化的行数。事务内执行。
   */
  touch(ids) {
    this.#assertOpen();
    if (ids.length === 0) return 0;
    const now = this.#now();
    let touched = 0;
    this.#transaction(() => {
      const bump = this.#db.prepare(
        "UPDATE memory_entity SET use_count = use_count + 1, last_used_at = ? WHERE id = ? AND invalid_at IS NULL"
      );
      for (const id of new Set(ids)) touched += Number(bump.run(now, id).changes);
    });
    return touched;
  }
  /** 关库(会话结束/插件卸载时调用;幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  /** 事务包装:异常 ROLLBACK 后原样重抛。 */
  #transaction(body) {
    this.#db.exec("BEGIN");
    try {
      body();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[memory] EntityMemoryStore \u5DF2\u5173\u95ED");
  }
  /** live 行直查(write 顶替路径用,按 valid_at 升序稳定遍历)。 */
  #liveRowsOf(subject, key) {
    return this.#db.prepare(
      "SELECT * FROM memory_entity WHERE subject = ? AND key = ? AND invalid_at IS NULL ORDER BY valid_at ASC, id ASC"
    ).all(subject, key).map(toRecord);
  }
}
function matchFields(record, terms) {
  const fields = [
    ["key", record.key],
    ["content", record.content],
    ["summary", record.summary ?? ""],
    ["subject", record.subject]
  ];
  const lowers = fields.map(([, value]) => value.toLowerCase());
  for (const term of terms) {
    if (!lowers.some((lower) => lower.includes(term))) return null;
  }
  const pairs = fields.map(([name], index) => [name, lowers[index] ?? ""]);
  const matched = [];
  for (const [name, lower] of pairs) {
    if (terms.some((term) => lower.includes(term))) matched.push(name);
  }
  return matched;
}
const LIVE_FILTER_SQL = "SELECT * FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' AND scope != 'legacy-org'";
function classifyLegacySubject(subject) {
  if (hasLegacyPrefix(subject, "user:")) return { subject, scope: "user", domainKey: null };
  if (hasLegacyPrefix(subject, "project:")) {
    const name = subject.slice("project:".length);
    return { subject: `domain:${name}`, scope: "domain", domainKey: name };
  }
  if (hasLegacyPrefix(subject, "org:")) return { subject, scope: "legacy-org", domainKey: null };
  if (subject === "user") return { subject, scope: "user", domainKey: null };
  if (subject.startsWith("domain:") && subject.length > "domain:".length) {
    return { subject, scope: "domain", domainKey: subject.slice("domain:".length) };
  }
  return { subject, scope: "domain", domainKey: "default" };
}
function hasLegacyPrefix(subject, prefix) {
  return subject.startsWith(prefix) && subject.length > prefix.length;
}
function toRecord(row) {
  return {
    id: toNumber(row["id"]),
    subject: toStringValue(row["subject"]),
    key: toStringValue(row["key"]),
    content: toStringValue(row["content"]),
    summary: row["summary"] === null ? null : toStringValue(row["summary"]),
    validAt: toNumber(row["valid_at"]),
    invalidAt: row["invalid_at"] === null ? null : toNumber(row["invalid_at"]),
    confidence: toNumber(row["confidence"]),
    createdAt: toNumber(row["created_at"]),
    updatedAt: toNumber(row["updated_at"]),
    kind: toEnum("kind", row["kind"], ENTITY_KINDS),
    scope: toEnum("scope", row["scope"], ENTITY_SCOPES),
    domainKey: row["domain_key"] === null ? null : toStringValue(row["domain_key"]),
    reviewState: toEnum("review_state", row["review_state"], ENTITY_REVIEW_STATES),
    originSessionId: row["origin_session_id"] === null ? null : toStringValue(row["origin_session_id"]),
    originTurnRef: row["origin_turn_ref"] === null ? null : toStringValue(row["origin_turn_ref"]),
    source: toEnum("source", row["source"], ENTITY_SOURCES),
    lastUsedAt: row["last_used_at"] === null ? null : toNumber(row["last_used_at"]),
    useCount: toNumber(row["use_count"])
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
function validateText(field, value, max) {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new RangeError(`[memory] ${field} \u4E0D\u80FD\u4E3A\u7A7A`);
  if (trimmed.length > max) throw new RangeError(`[memory] ${field} \u8D85\u957F(${trimmed.length} > ${max})`);
  return trimmed;
}
function validateKey(value) {
  const key = validateText("key", value, FIELD_LIMITS.key);
  if (/\s/u.test(key)) throw new RangeError(`[memory] key \u4E0D\u80FD\u5305\u542B\u7A7A\u767D:${key}`);
  return key;
}
function assertOneOf(field, value, fallback, allowed) {
  const chosen = value ?? fallback;
  if (!allowed.includes(chosen)) {
    throw new RangeError(`[memory] ${field} \u5FC5\u987B\u662F ${allowed.join("|")} \u4E4B\u4E00,\u5F97\u5230:${chosen}`);
  }
  return chosen;
}
function coerceDomainKey(value) {
  if (typeof value !== "string") return void 0;
  const kebab = value.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64);
  return kebab.length > 0 ? kebab : void 0;
}
function resolveDomainKey(domainKey, scope, subject) {
  if (scope !== "domain") {
    if (domainKey !== void 0) {
      throw new RangeError(`[memory] domainKey \u4EC5 scope='domain' \u53EF\u643A\u5E26,\u5F53\u524D scope:${scope}`);
    }
    return null;
  }
  if (domainKey !== void 0) return validateDomainKey(domainKey);
  if (subject.startsWith("domain:")) {
    const derived = subject.slice("domain:".length);
    if (derived.length > 0) return validateDomainKey(derived);
  }
  return "default";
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
export {
  EntityMemoryStore,
  coerceDomainKey,
  resolveDomainKey
};
