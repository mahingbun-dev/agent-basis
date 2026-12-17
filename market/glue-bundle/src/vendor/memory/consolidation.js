import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MEMORY_TOOL_NAMES } from "./tools.js";
import { dedupTokens } from "./memory.js";
const CURSOR_TABLE = "consolidation_cursor";
const MIN_USER_PROSE_WORDS = 3;
const DEFAULT_DRAIN_TIMEOUT_MS = 6e4;
const DREAM_CURSOR_SESSION_ID = "dream";
const DISTILL_CURSOR_SESSION_ID = "distill";
const DEFAULT_DREAM_INTERVAL_HOURS = 24;
const DEFAULT_DISTILL_INTERVAL_HOURS = 24;
const MS_PER_HOUR = 36e5;
function dreamIntervalMs(hours) {
  if (hours === void 0 || !Number.isFinite(hours) || hours <= 0) {
    return DEFAULT_DREAM_INTERVAL_HOURS * MS_PER_HOUR;
  }
  return hours * MS_PER_HOUR;
}
function countUserProseWords(text) {
  return dedupTokens(text).size;
}
function evaluateSessionGates(facts) {
  if (facts.memoryWriteCalls > 0) return "direct-write";
  if (facts.maxUserProseWords < MIN_USER_PROSE_WORDS) return "no-user-prose";
  if (facts.approvalAsks > 0) return "credential-redline";
  return null;
}
class SessionGateFactsRegistry {
  #buckets = /* @__PURE__ */ new Map();
  /** 折叠一条会话事件(facts 单调只增:计数累加、词数取最大)。 */
  observe(sessionId, event) {
    if (!isRecord(event)) return;
    const current = this.factsOf(sessionId);
    let { memoryWriteCalls, maxUserProseWords, approvalAsks } = current;
    switch (event["type"]) {
      case "tool/call": {
        const data = event["data"];
        if (isRecord(data) && data["name"] === MEMORY_TOOL_NAMES[0]) memoryWriteCalls += 1;
        break;
      }
      case "user/message": {
        const data = event["data"];
        if (isRecord(data) && isRecord(data["source"]) && data["source"]["kind"] === "user") {
          maxUserProseWords = Math.max(maxUserProseWords, countUserProseWords(userTextOf(data)));
        }
        break;
      }
      case "approval/asked": {
        approvalAsks += 1;
        break;
      }
      default:
        break;
    }
    const next = { memoryWriteCalls, maxUserProseWords, approvalAsks };
    if (next.memoryWriteCalls === current.memoryWriteCalls && next.maxUserProseWords === current.maxUserProseWords && next.approvalAsks === current.approvalAsks) return;
    this.#buckets.set(sessionId, next);
  }
  /** 该会话的当前事实(无记录返回零事实;返回冻结副本,防外部篡改累积态)。 */
  factsOf(sessionId) {
    const stored = this.#buckets.get(sessionId);
    return stored === void 0 ? Object.freeze({ memoryWriteCalls: 0, maxUserProseWords: 0, approvalAsks: 0 }) : Object.freeze({ ...stored });
  }
  /** 摘除单会话(session/disposed 兜底:会话已走,事实不再需要)。 */
  clear(sessionId) {
    this.#buckets.delete(sessionId);
  }
}
function userTextOf(message) {
  const blocks = message["content"];
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const block of blocks) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    }
  }
  return parts.join(" ");
}
function userMessageTextOf(event) {
  if (!isRecord(event) || event["type"] !== "user/message") return "";
  const data = event["data"];
  if (!isRecord(data) || !isRecord(data["source"]) || data["source"]["kind"] !== "user") return "";
  return userTextOf(data);
}
class ConsolidationCursorStore {
  #db;
  #closed = false;
  constructor(dbPath) {
    this.#db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS ${CURSOR_TABLE} (
        session_id TEXT PRIMARY KEY,
        done_at INTEGER NOT NULL
      );
    `);
  }
  /**
   * 推进游标(单调:仅当 doneAt 更晚才覆写;乱序触发不回拨)。
   * 事务内执行,异常 ROLLBACK 后原样重抛。
   */
  markDone(sessionId, doneAt) {
    this.#assertOpen();
    if (!Number.isSafeInteger(doneAt) || doneAt < 0) {
      throw new RangeError(`[memory] done_at \u5FC5\u987B\u662F\u975E\u8D1F\u5B89\u5168\u6574\u6570,\u5F97\u5230:${String(doneAt)}`);
    }
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare(`
        INSERT INTO ${CURSOR_TABLE} (session_id, done_at) VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET done_at = MAX(done_at, excluded.done_at)
      `).run(sessionId, doneAt);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  /** 该会话最近一次整固完成时刻;未整固过返回 null。 */
  doneAt(sessionId) {
    this.#assertOpen();
    const row = this.#db.prepare(`SELECT done_at FROM ${CURSOR_TABLE} WHERE session_id = ?`).get(sessionId);
    if (row === void 0) return null;
    const value = row["done_at"];
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    throw new TypeError(`[memory] done_at \u5217\u51FA\u73B0\u975E\u6570\u503C:${String(value)}`);
  }
  /** 关库(插件卸载时调用;幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[memory] ConsolidationCursorStore \u5DF2\u5173\u95ED");
  }
}
const META_TABLE = "consolidation_meta";
class ConsolidationMetaStore {
  #db;
  #now;
  #closed = false;
  constructor(dbPath, options = {}) {
    this.#db = new DatabaseSync(dbPath);
    this.#now = options.now ?? (() => Date.now());
    if (dbPath !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS ${META_TABLE} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }
  /** 读一个元数据键;不存在返回 null。 */
  get(key) {
    this.#assertOpen();
    const row = this.#db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(key);
    if (row === void 0) return null;
    const value = row["value"];
    if (typeof value !== "string") throw new TypeError(`[memory] consolidation_meta.value \u5217\u51FA\u73B0\u975E\u6587\u672C:${String(value)}`);
    return value;
  }
  /** 读数值键;缺值或不可解析返回 null(防御式,坏值不炸 Prune/画像条件判定)。 */
  getNumber(key) {
    const raw = this.get(key);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  /** 写一个元数据键(事务内 upsert:覆盖旧值并刷新 updated_at)。 */
  set(key, value) {
    this.#assertOpen();
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare(`
        INSERT INTO ${META_TABLE} (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, value, this.#now());
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  /** 关库(幂等)。 */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  #assertOpen() {
    if (this.#closed) throw new Error("[memory] ConsolidationMetaStore \u5DF2\u5173\u95ED");
  }
}
const SKELETON_CONSOLIDATION_TASK = () => Promise.resolve({
  kind: "nothing-to-save",
  detail: "T6 \u9AA8\u67B6:\u63D0\u53D6\u6267\u884C\u4F53\u672A\u63A5\u5165(T7 \u843D\u5730 LLM \u63D0\u53D6)"
});
class SessionEndConsolidator {
  #cursor;
  #task;
  #dreamTask;
  #distillTask;
  #now;
  #logger;
  #drainTimeoutMs;
  #running;
  #pending;
  #disposed = false;
  #drain;
  constructor(options) {
    this.#cursor = options.cursor;
    this.#task = options.task ?? SKELETON_CONSOLIDATION_TASK;
    this.#dreamTask = options.dreamTask;
    this.#distillTask = options.distillTask;
    this.#now = options.now ?? (() => Date.now());
    this.#logger = options.logger ?? {};
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  }
  /**
   * 会话尾触发入口(顺序固定):
   * 1. 游标已覆盖本次会话尾标记(done_at ≥ endedAt)→ already-done;
   * 2. 三门控任一命中 → 推进游标,返回 skipped(已决策,不入调度);
   * 3. 全过 → 冻结快照入调度(单 running,后来者进 latest-pending 覆盖合并)。
   */
  consolidateOnSessionEnd(ref) {
    if (this.#disposed) return { kind: "already-done" };
    const doneAt = this.#cursor.doneAt(ref.sessionId);
    if (doneAt !== null && doneAt >= ref.endedAt) return { kind: "already-done" };
    const skip = evaluateSessionGates(ref.facts);
    if (skip !== null) {
      this.#cursor.markDone(ref.sessionId, this.#now());
      return { kind: "skipped", reason: skip };
    }
    this.#schedule(freezeSnapshot(ref));
    return { kind: "scheduled" };
  }
  /** 调度态观察面(测试/巡检;不进生产决策路径)。 */
  schedulerState() {
    return {
      running: this.#running?.snapshot.sessionId ?? null,
      pending: this.#pending?.sessionId ?? null
    };
  }
  /**
   * 重量 Dream 触发入口(M-M3 T11,19a 号 S4-B 退路:会话尾触发+时间阈值合并):
   * 轻量链落定后由 glue 在 turn/end(completed) 时调用。判定顺序:
   * 1. 未提供 dreamTask 或已 dispose → 'disabled'(不调度);
   * 2. dream 已在跑/已排队 → 'already-queued'(单 dream 语义,防背靠背重跑);
   * 3. `now - lastDreamAt < intervalMs`(lastDreamAt=游标 'dream' 行)→ 'not-due';
   * 4. 到期 → dream 快照入调度(与会话整固共用单 running+latest-pending),
   *    完成时由调度器 markDone 推进 'dream' 行 = 原子更新 lastDreamAt;
   *    error/abort 不推进,待下次会话尾补跑(T6 游标纪律逐字复用)。
   * Dream 无会话事实,不过三门控;Gather 窗口起点 = lastDreamAt ?? now-interval。
   */
  maybeEnqueueDream(nowMs, intervalMs) {
    if (this.#dreamTask === void 0 || this.#disposed) return "disabled";
    if (this.#running?.snapshot.jobKind === "dream" || this.#pending?.jobKind === "dream") {
      return "already-queued";
    }
    const last = this.#cursor.doneAt(DREAM_CURSOR_SESSION_ID);
    if (last !== null && nowMs - last < intervalMs) return "not-due";
    this.#schedule(dreamSnapshot(nowMs, last ?? nowMs - intervalMs));
    return "scheduled";
  }
  /**
   * 全局蒸馏触发入口(M-M4 Phase A,18 §8;与 maybeEnqueueDream 同构的时间阈值
   * 合并):轻量链/Dream 判定后由 glue 在 turn/end(completed) 时调用。判定顺序:
   * 1. 未提供 distillTask 或已 dispose → 'disabled'(不调度);
   * 2. distill 已在跑/已排队 → 'already-queued'(单 distill 语义,防背靠背重跑;
   *    与 Dream 互不阻挡——互为不同 jobKind,共用单 running 队列自然串行);
   * 3. `now - lastDistillAt < intervalMs`(lastDistillAt=游标 'distill' 行)→ 'not-due';
   * 4. 到期 → distill 快照入调度,完成时 markDone 推进 'distill' 行 = 原子更新
   *    lastDistillAt;error/abort 不推进,待下次会话尾补跑(T6 游标纪律逐字复用)。
   * 蒸馏无会话事实,不过三门控;窗口起点 = lastDistillAt ?? now-interval。
   */
  maybeEnqueueDistill(nowMs, intervalMs) {
    if (this.#distillTask === void 0 || this.#disposed) return "disabled";
    if (this.#running?.snapshot.jobKind === "distill" || this.#pending?.jobKind === "distill") {
      return "already-queued";
    }
    const last = this.#cursor.doneAt(DISTILL_CURSOR_SESSION_ID);
    if (last !== null && nowMs - last < intervalMs) return "not-due";
    this.#schedule(distillSnapshot(nowMs, last ?? nowMs - intervalMs));
    return "scheduled";
  }
  /**
   * 单会话 teardown(session/disposed 兜底):abort 匹配的 running、丢弃匹配的
   * pending,游标均不推进(abort 语义,留待该会话下次会话尾标记重试);
   * 不匹配的会话不受影响。同步返回,abort 后的收尾在内部 done 链上完成
   * (fire-and-forget,勿 await——S1 结论 B)。
   */
  abandonSession(sessionId) {
    if (this.#running?.snapshot.sessionId === sessionId) this.#running.controller.abort();
    if (this.#pending?.sessionId === sessionId) this.#pending = void 0;
  }
  /**
   * 全量 teardown(glue disposer):先 abort 在跑整固再释放,drain 上界
   * 默认 60s(挂死任务不再等);pending 丢弃且不推进游标;随后关游标库。
   * 幂等:重复调用共用同一条 drain。
   */
  dispose() {
    if (this.#drain !== void 0) return this.#drain;
    this.#disposed = true;
    this.#pending = void 0;
    this.#running?.controller.abort();
    this.#drain = (async () => {
      const running = this.#running;
      if (running !== void 0) {
        await Promise.race([
          running.done,
          new Promise((resolve) => {
            const timer = setTimeout(resolve, this.#drainTimeoutMs);
            timer.unref();
          })
        ]);
      }
      this.#cursor.close();
    })();
    return this.#drain;
  }
  /** 入调度:单 running;在跑时后来者进 latest-pending(覆盖合并,无 FIFO)。 */
  #schedule(snapshot) {
    if (this.#running !== void 0) {
      const superseded = this.#pending;
      const incomingKind = snapshot.jobKind ?? "session";
      const pendingKind = superseded?.jobKind ?? "session";
      const pendingPeriodic = pendingKind !== "session";
      if (pendingPeriodic && incomingKind !== pendingKind) {
        return;
      }
      this.#pending = snapshot;
      if (superseded !== void 0 && superseded.jobKind !== "dream" && superseded.jobKind !== "distill") {
        this.#cursor.markDone(superseded.sessionId, this.#now());
      }
      return;
    }
    this.#start(snapshot);
  }
  #start(snapshot) {
    const controller = new AbortController();
    const done = this.#execute(snapshot, controller);
    this.#running = { snapshot, controller, done };
  }
  /**
   * 执行一次整固:success/nothing-to-save 推进游标;error/abort 不推进
   * (待下次会话尾标记重试)。abort 后任务自行收尾(不抛)同样不推进——
   * 中止语义优先于任务结果(17 号 §2.4:error/abort 不推进)。
   */
  async #execute(snapshot, controller) {
    const task = snapshot.jobKind === "dream" && this.#dreamTask !== void 0 ? this.#dreamTask : snapshot.jobKind === "distill" && this.#distillTask !== void 0 ? this.#distillTask : this.#task;
    try {
      const result = await task(snapshot, controller.signal);
      if (controller.signal.aborted) {
        this.#logger.info?.(`[memory] \u4F1A\u8BDD\u5C3E\u6574\u56FA\u5DF2\u4E2D\u6B62,\u6E38\u6807\u4E0D\u63A8\u8FDB(${snapshot.sessionId})`);
      } else {
        this.#cursor.markDone(snapshot.sessionId, this.#now());
        this.#logger.info?.(
          `[memory] \u4F1A\u8BDD\u5C3E\u6574\u56FA\u5B8C\u6210(${snapshot.sessionId},turn ${snapshot.lastTurn}):${result.kind}` + (result.detail === void 0 ? "" : `\u2014\u2014${result.detail}`)
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        this.#logger.info?.(`[memory] \u4F1A\u8BDD\u5C3E\u6574\u56FA\u5DF2\u4E2D\u6B62,\u6E38\u6807\u4E0D\u63A8\u8FDB(${snapshot.sessionId}):${message}`);
      } else {
        this.#logger.warn?.(`[memory] \u4F1A\u8BDD\u5C3E\u6574\u56FA\u5931\u8D25,\u6E38\u6807\u4E0D\u63A8\u8FDB\u5F85\u91CD\u8BD5(${snapshot.sessionId}):${message}`);
      }
    } finally {
      this.#running = void 0;
      const next = this.#pending;
      this.#pending = void 0;
      if (next !== void 0 && !this.#disposed) this.#start(next);
    }
  }
}
function freezeSnapshot(ref) {
  return Object.freeze({
    jobKind: "session",
    sessionId: ref.sessionId,
    logPath: ref.logPath,
    lastTurn: ref.lastTurn,
    endedAt: ref.endedAt,
    facts: Object.freeze({ ...ref.facts })
  });
}
function dreamSnapshot(nowMs, windowStart) {
  return Object.freeze({
    jobKind: "dream",
    sessionId: DREAM_CURSOR_SESSION_ID,
    logPath: null,
    lastTurn: 0,
    endedAt: nowMs,
    windowStart,
    facts: Object.freeze({ memoryWriteCalls: 0, maxUserProseWords: 0, approvalAsks: 0 })
  });
}
function distillSnapshot(nowMs, windowStart) {
  return Object.freeze({
    jobKind: "distill",
    sessionId: DISTILL_CURSOR_SESSION_ID,
    logPath: null,
    lastTurn: 0,
    endedAt: nowMs,
    windowStart,
    facts: Object.freeze({ memoryWriteCalls: 0, maxUserProseWords: 0, approvalAsks: 0 })
  });
}
function resolveDshSessionsRoot() {
  return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions");
}
function findSessionLogPath(sessionsRoot, sessionId) {
  let areas;
  try {
    areas = readdirSync(sessionsRoot);
  } catch {
    return null;
  }
  for (const area of areas) {
    const logPath = join(sessionsRoot, area, sessionId, "session.v4.jsonl.zstd");
    try {
      if (statSync(logPath).isFile()) return logPath;
    } catch {
    }
  }
  return null;
}
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
export {
  ConsolidationCursorStore,
  ConsolidationMetaStore,
  DEFAULT_DISTILL_INTERVAL_HOURS,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_DREAM_INTERVAL_HOURS,
  DISTILL_CURSOR_SESSION_ID,
  DREAM_CURSOR_SESSION_ID,
  MIN_USER_PROSE_WORDS,
  SKELETON_CONSOLIDATION_TASK,
  SessionEndConsolidator,
  SessionGateFactsRegistry,
  countUserProseWords,
  distillSnapshot,
  dreamIntervalMs,
  dreamSnapshot,
  evaluateSessionGates,
  findSessionLogPath,
  resolveDshSessionsRoot,
  userMessageTextOf
};
