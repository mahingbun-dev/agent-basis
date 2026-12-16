import { DatabaseSync } from "node:sqlite";
import { isRecord } from "./types.js";
class SignalDecodeError extends Error {
  // 显式字段而非参数属性(2026-11-25):dsh 宿主以 Node strip-only TS 直载 src,参数属性
  // 触发 SyntaxError ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX 让整条 import 链炸;包级
  // tsc/vitest 走 esbuild 拦不住(真实 boot 才发现,见 56 号 P0 首轮门禁)。
  rowId;
  constructor(rowId, cause) {
    super(`[observe] evolve_signal#${rowId} \u89E3\u7801\u5931\u8D25:${cause}`);
    this.name = "SignalDecodeError";
    this.rowId = rowId;
  }
}
const SIGNAL_KINDS_SQL = [
  "feedback_low",
  "approval_modified",
  "approval_rejected",
  "eval_fail",
  "drift",
  "audit_scan"
].map((kind) => `'${kind}'`).join(",");
const SCHEMA = `
CREATE TABLE IF NOT EXISTS evolve_signal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  pack_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN (${SIGNAL_KINDS_SQL})),
  ref TEXT NOT NULL,
  payload TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  trajectory_hash TEXT,
  UNIQUE (kind, ref)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_evolve_signal_ts ON evolve_signal (ts);
CREATE INDEX IF NOT EXISTS idx_evolve_signal_trajectory ON evolve_signal (trajectory_hash);
CREATE INDEX IF NOT EXISTS idx_evolve_signal_pack_kind ON evolve_signal (pack_id, kind);
`;
const CLUSTER_SQL = `
SELECT trajectory_hash AS hash,
       COUNT(*) AS n,
       GROUP_CONCAT(DISTINCT kind) AS kinds,
       GROUP_CONCAT(ref, char(10)) AS refs,
       MIN(ts) AS first_ts,
       MAX(ts) AS last_ts
FROM evolve_signal
WHERE trajectory_hash IS NOT NULL
`;
class SignalStore {
  #db;
  #insert;
  #getById;
  #getByKindRef;
  #now;
  #closed = false;
  constructor(path, options = {}) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
    this.#insert = this.#db.prepare(
      "INSERT INTO evolve_signal (ts, pack_id, session_id, kind, ref, payload, tags, trajectory_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kind, ref) DO NOTHING"
    );
    this.#getById = this.#db.prepare("SELECT * FROM evolve_signal WHERE id = ?");
    this.#getByKindRef = this.#db.prepare("SELECT * FROM evolve_signal WHERE kind = ? AND ref = ?");
    this.#now = options.now ?? (() => Date.now());
  }
  /** 是否已关库(close 的幂等性由 closed 暴露)。 */
  get closed() {
    return this.#closed;
  }
  /**
   * 入队一条信号(带 (kind, ref) 去重):
   * - 新增 → 写入,返回 reason 'enqueued';
   * - 重复 → 不写,返回既有信号与 reason 'duplicate'(幂等重放)。
   * payload.summary 必须非空(审计语义:每条信号必须人读可述),tags 必须全字符串。
   */
  enqueue(input) {
    if (typeof input.payload.summary !== "string" || input.payload.summary.length === 0) {
      throw new TypeError("[observe] evolve_signal.payload.summary \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
    }
    if (input.payload.tags.some((tag) => typeof tag !== "string")) {
      throw new TypeError("[observe] evolve_signal.payload.tags \u5FC5\u987B\u5168\u662F\u5B57\u7B26\u4E32");
    }
    this.#assertOpen();
    const ts = input.ts ?? this.#now();
    const result = this.#insert.run(
      ts,
      input.packId,
      input.sessionId ?? null,
      input.kind,
      input.ref,
      JSON.stringify(input.payload),
      JSON.stringify([...input.payload.tags]),
      input.payload.trajectoryHash ?? null
    );
    if (result.changes === 0n || result.changes === 0) {
      const row = this.#getByKindRef.get(input.kind, input.ref);
      if (row === void 0) {
        throw new Error(`[observe] (kind=${input.kind}, ref=${input.ref}) \u51B2\u7A81\u4F46\u8BFB\u4E0D\u56DE\u65E2\u6709\u884C`);
      }
      return { signal: decodeRow(row), reason: "duplicate" };
    }
    return {
      signal: {
        id: Number(result.lastInsertRowid),
        ts,
        packId: input.packId,
        ...input.sessionId !== void 0 && { sessionId: input.sessionId },
        kind: input.kind,
        ref: input.ref,
        payload: input.payload
      },
      reason: "enqueued"
    };
  }
  /** 读单条(按存储 id)。 */
  get(id) {
    this.#assertOpen();
    const row = this.#getById.get(id);
    return row === void 0 ? void 0 : decodeRow(row);
  }
  /** 条件查询(ts 升序,limit 默认 1000)。 */
  list(query = {}) {
    this.#assertOpen();
    const { where, params } = buildWhere(query);
    const rows = this.#db.prepare(`SELECT * FROM evolve_signal ${where} ORDER BY ts ASC, id ASC LIMIT ?`).all(...params, query.limit ?? 1e3);
    return rows.map((row) => decodeRow(row));
  }
  /** 条件计数。 */
  count(query = {}) {
    this.#assertOpen();
    const { where, params } = buildWhere(query);
    const row = this.#db.prepare(`SELECT COUNT(*) AS n FROM evolve_signal ${where}`).get(...params);
    return Number(row?.["n"] ?? 0);
  }
  /**
   * 按 trajectory_hash 聚类(reflector 入口,设计 10 §3):
   * 返回 count >= minCount 的簇(按 count 降序),供「同一 (模式, 根因) ≥ repeatThreshold 才立项」判断。
   */
  clusterByTrajectory(options = {}) {
    this.#assertOpen();
    const minCount = options.minCount ?? 1;
    const rows = options.since === void 0 ? this.#db.prepare(`${CLUSTER_SQL} GROUP BY trajectory_hash`).all() : this.#db.prepare(`${CLUSTER_SQL} AND ts >= ? GROUP BY trajectory_hash`).all(options.since);
    return rows.map((row) => decodeCluster(row)).filter((cluster) => cluster.count >= minCount).sort((a, b) => b.count - a.count);
  }
  /** 关库(构造的逆 effect;幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[observe] SignalStore \u5DF2 close,\u4E0D\u53EF\u518D\u64CD\u4F5C");
  }
}
function buildWhere(query) {
  const clauses = [];
  const params = [];
  if (query.kind !== void 0) {
    clauses.push("kind = ?");
    params.push(query.kind);
  }
  if (query.packId !== void 0) {
    clauses.push("pack_id = ?");
    params.push(query.packId);
  }
  if (query.sessionId !== void 0) {
    clauses.push("session_id = ?");
    params.push(query.sessionId);
  }
  if (query.tag !== void 0) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)");
    params.push(query.tag);
  }
  if (query.trajectoryHash !== void 0) {
    clauses.push("trajectory_hash = ?");
    params.push(query.trajectoryHash);
  }
  if (query.since !== void 0) {
    clauses.push("ts >= ?");
    params.push(query.since);
  }
  return { where: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params };
}
function decodeRow(row) {
  const id = Number(row["id"]);
  let payload;
  try {
    payload = JSON.parse(asString(row["payload"]));
  } catch {
    throw new SignalDecodeError(id, "payload \u4E0D\u662F\u5408\u6CD5 JSON");
  }
  if (!isRecord(payload)) throw new SignalDecodeError(id, "payload \u4E0D\u662F JSON object");
  const summary = payload["summary"];
  if (typeof summary !== "string" || summary.length === 0) {
    throw new SignalDecodeError(id, "payload.summary \u7F3A\u5931");
  }
  const tags = payload["tags"];
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) {
    throw new SignalDecodeError(id, "payload.tags \u4E0D\u662F\u5B57\u7B26\u4E32\u6570\u7EC4");
  }
  const sessionIdRaw = row["session_id"];
  const trajectoryHash = payload["trajectoryHash"];
  const normalized = {
    summary,
    tags: [...tags],
    ...typeof trajectoryHash === "string" && trajectoryHash.length > 0 && { trajectoryHash },
    ...extrasOf(payload)
  };
  return {
    id,
    ts: Number(row["ts"]),
    packId: asString(row["pack_id"]),
    ...typeof sessionIdRaw === "string" && { sessionId: sessionIdRaw },
    kind: asString(row["kind"]),
    ref: asString(row["ref"]),
    payload: normalized
  };
}
function extrasOf(payload) {
  const extras = {};
  for (const key of Object.keys(payload)) {
    if (key === "summary" || key === "tags" || key === "trajectoryHash") continue;
    extras[key] = payload[key];
  }
  return extras;
}
function decodeCluster(row) {
  return {
    trajectoryHash: asString(row["hash"]),
    count: Number(row["n"]),
    kinds: asString(row["kinds"]).split(",").filter((kind) => kind.length > 0),
    refs: asString(row["refs"]).split("\n").filter((ref) => ref.length > 0),
    firstTs: Number(row["first_ts"]),
    lastTs: Number(row["last_ts"])
  };
}
function asString(value) {
  return typeof value === "string" ? value : "";
}
function enqueueApprovalSignal(store, event, packId) {
  if (event.type !== "approval/decided" || !isRecord(event.data)) {
    return { signal: null, reason: "ignored" };
  }
  if (event.data["outcome"] !== "rejected") {
    return { signal: null, reason: "ignored" };
  }
  const ref = `approval:${asString(event.data["id"])}`;
  return store.enqueue({
    packId,
    kind: "approval_rejected",
    ref,
    payload: { summary: `\u5BA1\u6279\u88AB\u62D2:${ref}`, tags: ["approval", "decision:rejected"] }
  });
}
export {
  SignalDecodeError,
  SignalStore,
  enqueueApprovalSignal
};
