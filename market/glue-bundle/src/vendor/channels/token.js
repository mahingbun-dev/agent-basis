import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
const MIGRATION = `
CREATE TABLE IF NOT EXISTS approval_tokens (
  token_hash TEXT PRIMARY KEY,
  approval_request_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approval_tokens_request ON approval_tokens(approval_request_id);
`;
function hashApprovalToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
class ApprovalTokenService {
  db;
  now;
  defaultTtlMs;
  constructor(db, options = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? 30 * 60 * 1e3;
    this.db.exec(MIGRATION);
  }
  static open(path, options) {
    return new ApprovalTokenService(new DatabaseSync(path), options);
  }
  /**
   * 签发一枚绑定 (approvalRequestId, sessionId, decision) 的一次性令牌。
   * approve/reject 应各签发一枚(同一请求可并存多枚令牌,互不干扰、各自单次)。
   */
  issue(input) {
    if (input.approvalRequestId.length === 0 || input.sessionId.length === 0) {
      throw new Error("[channels] \u4EE4\u724C\u7B7E\u53D1\u53C2\u6570\u4E0D\u80FD\u4E3A\u7A7A");
    }
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new Error("[channels] ttlMs \u5FC5\u987B\u4E3A\u6B63\u6570");
    }
    const token = randomBytes(32).toString("base64url");
    const issuedAt = this.now();
    const expiresAt = issuedAt + input.ttlMs;
    this.db.prepare("INSERT INTO approval_tokens (token_hash, approval_request_id, session_id, decision, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      hashApprovalToken(token),
      input.approvalRequestId,
      input.sessionId,
      input.decision,
      issuedAt,
      expiresAt
    );
    return {
      token,
      approvalRequestId: input.approvalRequestId,
      decision: input.decision,
      issuedAt,
      expiresAt
    };
  }
  /** 便捷签发:按默认 TTL 一次签出 approve+reject 两枚(邮件/卡片双按钮)。 */
  issuePair(input) {
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    return {
      approve: this.issue({ ...input, ttlMs, decision: "approve" }),
      reject: this.issue({ ...input, ttlMs, decision: "reject" })
    };
  }
  /**
   * 校验并消费令牌(单次有效):
   * ok → 同时落 redeemed_at,返回绑定的请求/会话/决定;
   * already-used / expired / unknown-token → 不产生任何审批副作用。
   */
  redeem(token) {
    const tokenHash = hashApprovalToken(token);
    const row = this.db.prepare("SELECT token_hash, approval_request_id, session_id, decision, issued_at, expires_at, redeemed_at FROM approval_tokens WHERE token_hash = ?").get(tokenHash);
    if (row === void 0) return { ok: false, reason: "unknown-token" };
    if (row.redeemed_at !== null) return { ok: false, reason: "already-used" };
    if (this.now() >= row.expires_at) return { ok: false, reason: "expired" };
    const changed = Number(this.db.prepare("UPDATE approval_tokens SET redeemed_at = ? WHERE token_hash = ? AND redeemed_at IS NULL").run(this.now(), tokenHash).changes);
    if (changed !== 1) return { ok: false, reason: "already-used" };
    const decision = row.decision === "approve" ? "approve" : "reject";
    return {
      ok: true,
      approvalRequestId: row.approval_request_id,
      sessionId: row.session_id,
      decision
    };
  }
  /** 作废某审批请求的全部未用令牌;返回作废数量。 */
  revokeAll(approvalRequestId) {
    return Number(this.db.prepare("DELETE FROM approval_tokens WHERE approval_request_id = ?").run(approvalRequestId).changes);
  }
  /** 未消费且未过期的令牌数(观测用)。 */
  pendingCount(approvalRequestId) {
    const now = this.now();
    if (approvalRequestId === void 0) {
      const row2 = this.db.prepare("SELECT COUNT(*) AS n FROM approval_tokens WHERE redeemed_at IS NULL AND expires_at > ?").get(now);
      return row2.n;
    }
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM approval_tokens WHERE approval_request_id = ? AND redeemed_at IS NULL AND expires_at > ?").get(approvalRequestId, now);
    return row.n;
  }
  close() {
    this.db.close();
  }
}
export {
  ApprovalTokenService,
  hashApprovalToken
};
