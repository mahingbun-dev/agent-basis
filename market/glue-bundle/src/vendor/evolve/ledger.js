import { DatabaseSync } from "node:sqlite";
const TRANSITIONS = {
  proposed: ["verified", "superseded"],
  verified: ["approved", "superseded"],
  approved: ["released", "superseded"],
  released: ["superseded", "rolled_back"],
  superseded: [],
  rolled_back: []
};
const KINDS = ["skill", "knowledge", "rule", "memory"];
const STATUSES = ["proposed", "verified", "approved", "released", "superseded", "rolled_back"];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS evolve_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  pack TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('skill','knowledge','rule','memory')),
  signal_ids TEXT NOT NULL DEFAULT '[]',
  mast_label TEXT NOT NULL,
  proposal_ref TEXT NOT NULL,
  verification TEXT,
  release TEXT,
  effect TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed','verified','approved','released','superseded','rolled_back')),
  superseded_by INTEGER REFERENCES evolve_ledger(id),
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_pack ON evolve_ledger (pack, status);
CREATE INDEX IF NOT EXISTS idx_ledger_status ON evolve_ledger (status);
`;
class LedgerTransitionError extends Error {
  constructor(id, from, to) {
    super(`[evolve] \u8D26\u672C#${id} \u4E0D\u5141\u8BB8 ${from} \u2192 ${to}(\u5408\u6CD5\u76EE\u6807:${TRANSITIONS[from].join("/") || "\u7EC8\u6001"})`);
    this.name = "LedgerTransitionError";
  }
}
class LedgerStore {
  #db;
  #now;
  #closed = false;
  constructor(path, options = {}) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
    this.#now = options.now ?? (() => Date.now());
  }
  get closed() {
    return this.#closed;
  }
  /** 提案落账(status=proposed):血缘起点 = 信号 id 列表 + 提案引用。 */
  propose(input) {
    this.#assertOpen();
    const ts = input.ts ?? this.#now();
    const result = this.#db.prepare(
      "INSERT INTO evolve_ledger (ts, pack, kind, signal_ids, mast_label, proposal_ref, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?)"
    ).run(ts, input.pack, input.kind, JSON.stringify([...input.signalIds]), input.mastLabel, input.proposalRef, ts);
    const id = Number(result.lastInsertRowid);
    const record = this.get(id);
    if (record === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} \u843D\u8D26\u540E\u8BFB\u4E0D\u56DE(\u5185\u90E8\u9519\u8BEF)`);
    return record;
  }
  /** proposed → verified:附 G0/G1/G2 + 探针验证报告。 */
  markVerified(id, verification) {
    return this.#transition(id, "verified", { verification });
  }
  /** verified → approved:PR 式人审通过(审批人身份在 markReleased 的 ReleaseRecord.approver 落账)。 */
  markApproved(id) {
    return this.#transition(id, "approved", {});
  }
  /** approved → released:版本 + tag + 审批人。 */
  markReleased(id, release) {
    return this.#transition(id, "released", { release });
  }
  /** → superseded:被更新提案取代(新旧链上 supersededBy 指向取代者)。 */
  markSuperseded(id, supersededBy) {
    if (this.get(supersededBy) === void 0) {
      throw new Error(`[evolve] superseded_by \u6307\u5411\u7684\u8D26\u672C#${supersededBy} \u4E0D\u5B58\u5728`);
    }
    return this.#transition(id, "superseded", { supersededBy });
  }
  /** released → rolled_back:回滚 = git revert + 账本记 rolled_back(skill 重读机制即时生效)。 */
  markRolledBack(id) {
    return this.#transition(id, "rolled_back", {});
  }
  /** 效果回填(released 记录的 T+7d before/after;不改状态,只补 effect)。 */
  recordEffect(id, effect) {
    this.#assertOpen();
    const current = this.get(id);
    if (current === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} \u4E0D\u5B58\u5728`);
    if (current.status !== "released") {
      throw new Error(`[evolve] \u6548\u679C\u56DE\u586B\u53EA\u5BF9 released \u8BB0\u5F55\u5F00\u653E(\u5F53\u524D ${current.status})`);
    }
    this.#db.prepare("UPDATE evolve_ledger SET effect = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(effect), this.#now(), id);
    const updated = this.get(id);
    if (updated === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} \u56DE\u586B\u540E\u8BFB\u4E0D\u56DE(\u5185\u90E8\u9519\u8BEF)`);
    return updated;
  }
  get(id) {
    this.#assertOpen();
    const row = this.#db.prepare("SELECT * FROM evolve_ledger WHERE id = ?").get(id);
    return row === void 0 ? void 0 : decodeRow(row);
  }
  list(query = {}) {
    this.#assertOpen();
    const clauses = [];
    const params = [];
    if (query.pack !== void 0) {
      clauses.push("pack = ?");
      params.push(query.pack);
    }
    if (query.kind !== void 0) {
      clauses.push("kind = ?");
      params.push(query.kind);
    }
    if (query.status !== void 0) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const rows = this.#db.prepare(`SELECT * FROM evolve_ledger ${where} ORDER BY ts ASC, id ASC LIMIT ?`).all(...params, query.limit ?? 1e3);
    return rows.map((row) => decodeRow(row));
  }
  /**
   * 血缘链(设计 10 §6 lineage):pack 的全部记录按时间序 + supersededBy 边,
   * 回答「这条行为变化后来被什么取代/回滚没有」。
   */
  lineage(pack) {
    return this.list({ pack, limit: 1e4 });
  }
  /** 关库(构造的逆 effect;幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  #transition(id, to, extra) {
    this.#assertOpen();
    const current = this.get(id);
    if (current === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} \u4E0D\u5B58\u5728`);
    if (!TRANSITIONS[current.status].includes(to)) {
      throw new LedgerTransitionError(id, current.status, to);
    }
    this.#db.prepare("UPDATE evolve_ledger SET status = ?, updated_at = ?, verification = COALESCE(?, verification), release = COALESCE(?, release), superseded_by = COALESCE(?, superseded_by) WHERE id = ?").run(
      to,
      this.#now(),
      extra.verification !== void 0 ? JSON.stringify(extra.verification) : null,
      extra.release !== void 0 ? JSON.stringify(extra.release) : null,
      extra.supersededBy ?? null,
      id
    );
    const updated = this.get(id);
    if (updated === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} \u8FC1\u79FB\u540E\u8BFB\u4E0D\u56DE(\u5185\u90E8\u9519\u8BEF)`);
    return updated;
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[evolve] LedgerStore \u5DF2 close,\u4E0D\u53EF\u518D\u64CD\u4F5C");
  }
}
function decodeRow(row) {
  const id = Number(row["id"]);
  return {
    id,
    ts: Number(row["ts"]),
    pack: String(row["pack"]),
    kind: assertKind(row["kind"], id),
    signalIds: parseJsonArray(row["signal_ids"], id, "signal_ids"),
    mastLabel: String(row["mast_label"]),
    proposalRef: String(row["proposal_ref"]),
    ...row["verification"] === null ? {} : { verification: parseJson(row["verification"], id, "verification") },
    ...row["release"] === null ? {} : { release: parseJson(row["release"], id, "release") },
    ...row["effect"] === null ? {} : { effect: parseJson(row["effect"], id, "effect") },
    status: assertStatus(row["status"], id),
    ...row["superseded_by"] === null ? {} : { supersededBy: Number(row["superseded_by"]) },
    updatedAt: Number(row["updated_at"])
  };
}
function parseJson(value, id, field) {
  try {
    return JSON.parse(String(value));
  } catch (cause) {
    throw new Error(`[evolve] \u8D26\u672C#${id}.${field} \u4E0D\u662F\u5408\u6CD5 JSON:${cause instanceof Error ? cause.message : String(cause)}`);
  }
}
function parseJsonArray(value, id, field) {
  const parsed = parseJson(value, id, field);
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
    throw new Error(`[evolve] \u8D26\u672C#${id}.${field} \u4E0D\u662F\u5B57\u7B26\u4E32\u6570\u7EC4`);
  }
  return [...parsed];
}
function assertKind(value, id) {
  const kind = KINDS.find((k) => k === value);
  if (kind === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} kind \u975E\u6CD5:${String(value)}`);
  return kind;
}
function assertStatus(value, id) {
  const status = STATUSES.find((s) => s === value);
  if (status === void 0) throw new Error(`[evolve] \u8D26\u672C#${id} status \u975E\u6CD5:${String(value)}`);
  return status;
}
export {
  LedgerStore,
  LedgerTransitionError
};
