import { createHash } from "node:crypto";
import { isRecord } from "./types.js";
class FeedbackWatcher {
  #store;
  #packId;
  #summaryLimit;
  #now;
  constructor(options) {
    this.#store = options.store;
    this.#packId = options.packId;
    this.#summaryLimit = options.summaryLimit ?? 160;
    this.#now = options.now ?? (() => Date.now());
  }
  /**
   * 消费一条 session 事件:
   * - feedback/message-put 且 rating='negative' → 入队 feedback_low 信号('enqueued'/'duplicate');
   * - 其余(positive 评分、delete、record 评语、无关事件)→ { signal: null, reason: 'ignored' }。
   */
  applyEvent(event) {
    if (event.type !== "feedback/message-put" || !isRecord(event.data)) {
      return { signal: null, reason: "ignored" };
    }
    const sessionId = asString(event.data["sessionId"]);
    const item = event.data["item"];
    if (sessionId.length === 0 || !isRecord(item)) return { signal: null, reason: "ignored" };
    const draft = screenFeedbackItem(item, sessionId, this.#summaryLimit);
    if (draft === null) return { signal: null, reason: "ignored" };
    return this.#store.enqueue({ ...draft, packId: this.#packId, ts: this.#now() });
  }
  /** 投影一段事件流,返回实际入队(enqueued)的信号。 */
  applyEvents(events) {
    return events.map((event) => this.applyEvent(event));
  }
}
function screenFeedbackItem(item, sessionId, summaryLimit = 160) {
  const rating = item["rating"];
  const messageId = asString(item["messageId"]);
  if (rating !== "negative" || messageId.length === 0) return null;
  const note = item["note"];
  const category = item["category"];
  const summary = typeof note === "string" && note.trim().length > 0 ? `\u4F4E\u5206\u53CD\u9988:${note.slice(0, summaryLimit)}` : `\u4F4E\u5206\u53CD\u9988(\u65E0\u8BC4\u8BED):message=${messageId}`;
  return {
    sessionId,
    kind: "feedback_low",
    ref: `feedback:${sessionId}:${messageId}`,
    payload: {
      summary,
      tags: [
        "feedback",
        "rating:negative",
        typeof category === "string" ? `category:${category}` : "category:none"
      ],
      trajectoryHash: trajectoryHashOf(sessionId),
      rating: "negative",
      messageId,
      ...typeof category === "string" && { category }
    }
  };
}
function trajectoryHashOf(sessionId) {
  return createHash("sha256").update(`session:${sessionId}`).digest("hex").slice(0, 16);
}
function asString(value) {
  return typeof value === "string" ? value : "";
}
export {
  FeedbackWatcher,
  screenFeedbackItem,
  trajectoryHashOf
};
