import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const MEMORY_AUDIT_FILENAME = "memory-audit.jsonl";
function defaultMemoryAuditPath(dbPath) {
  return join(dirname(dbPath), MEMORY_AUDIT_FILENAME);
}
class MemoryAuditLedger {
  #path;
  #now;
  #logger;
  #dirEnsured = false;
  constructor(options) {
    this.#path = options.path;
    this.#now = options.now ?? (() => Date.now());
    this.#logger = options.logger ?? {};
  }
  /** 账本文件路径(巡检面)。 */
  get path() {
    return this.#path;
  }
  /** 记一次整固落库(提案行)。 */
  recordProposal(entry) {
    this.#write({ kind: "proposal", time: this.#iso(), ...entry });
  }
  /** 记一次门控 skip(门控行)。 */
  recordGate(entry) {
    this.#write({ kind: "gate", time: this.#iso(), ...entry });
  }
  /** 记一次审批落定(审批行)。 */
  recordReview(entry) {
    this.#write({ kind: "review", time: this.#iso(), ...entry });
  }
  /** 记一次待审队列自动清理(TTL/超限软失效;不计入人工审批采纳率)。 */
  recordPendingPrune(entry) {
    this.#write({ kind: "pending-prune", time: this.#iso(), ...entry });
  }
  /** 记一次重量 Dream 四阶段的周报行(M-M3 T11)。 */
  recordDream(entry) {
    this.#write({ kind: "dream", time: this.#iso(), ...entry });
  }
  /** 记一次会话域解析定格(T13 域打标准确率/分布的数据源)。 */
  recordDomainResolve(entry) {
    this.#write({ kind: "domain-resolve", time: this.#iso(), ...entry });
  }
  /** 记一次画像纠正动作(T13 纠正率的分子)。 */
  recordCorrection(entry) {
    this.#write({ kind: "correction", time: this.#iso(), ...entry });
  }
  /** 回读全部事件(坏行忽略;文件不存在返回空数组)——测试与巡检面。 */
  readAll() {
    if (!existsSync(this.#path)) return [];
    let text;
    try {
      text = readFileSync(this.#path, "utf8");
    } catch {
      return [];
    }
    const events = [];
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
      }
    }
    return events;
  }
  #iso() {
    return new Date(this.#now()).toISOString();
  }
  /**
   * 追加一行(fail-open):目录惰性创建;写入失败 warn 不抛——理由见文件头
   * 「账本缺行不能中断整固/审批主流程」。重复失败逐条 warn,不静默吞掉。
   */
  #write(event) {
    try {
      if (!this.#dirEnsured) {
        mkdirSync(dirname(this.#path), { recursive: true });
        this.#dirEnsured = true;
      }
      appendFileSync(this.#path, `${JSON.stringify(event)}
`, "utf8");
    } catch (error) {
      this.#logger.warn?.(`[memory] \u5BA1\u8BA1\u8D26\u672C\u5199\u5165\u5931\u8D25(${this.#path}):${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
export {
  MEMORY_AUDIT_FILENAME,
  MemoryAuditLedger,
  defaultMemoryAuditPath
};
