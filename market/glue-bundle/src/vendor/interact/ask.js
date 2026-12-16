import { InteractConfigError, isRecord } from "./errors.js";
const MAX_QUESTIONS_PER_CARD = 3;
function mergeQuestionDrafts(batches, maxPerCard = MAX_QUESTIONS_PER_CARD) {
  if (!Number.isInteger(maxPerCard) || maxPerCard <= 0) {
    throw new InteractConfigError(`maxPerCard \u5FC5\u987B\u662F\u6B63\u6574\u6570,\u6536\u5230 ${maxPerCard}`);
  }
  const droppedDuplicateIds = [];
  const seenIds = /* @__PURE__ */ new Set();
  const unique = [];
  for (const batch of batches) {
    for (const draft of batch) {
      validateDraft(draft);
      if (seenIds.has(draft.id)) {
        droppedDuplicateIds.push(draft.id);
        continue;
      }
      seenIds.add(draft.id);
      unique.push(draft);
    }
  }
  const cards = [];
  for (let index = 0; index < unique.length; index += maxPerCard) {
    cards.push(unique.slice(index, index + maxPerCard));
  }
  return { cards, droppedDuplicateIds };
}
function validateDraft(draft) {
  const issues = [];
  if (!isRecord(draft)) {
    throw new InteractConfigError("\u95EE\u9898\u8349\u7A3F\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  if (typeof draft.id !== "string" || draft.id === "") issues.push("id \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  if (typeof draft.question !== "string" || draft.question === "") issues.push("question \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  if (draft.options !== void 0) {
    if (!Array.isArray(draft.options) || draft.options.length === 0) {
      issues.push("options \u5FC5\u987B\u662F\u975E\u7A7A\u5217\u8868(\u65E0\u9009\u9879\u8BF7\u7701\u7565\u8BE5\u5B57\u6BB5)");
    } else {
      draft.options.forEach((option, index) => {
        if (!isRecord(option) || typeof option.label !== "string" || option.label === "") {
          issues.push(`options[${index}].label \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
        }
      });
    }
  }
  if (draft.multiSelect !== void 0 && typeof draft.multiSelect !== "boolean") {
    issues.push("multiSelect \u5FC5\u987B\u662F\u5E03\u5C14\u503C");
  }
  if (issues.length > 0) throw new InteractConfigError(`\u95EE\u9898\u8349\u7A3F\u6821\u9A8C\u5931\u8D25(id=${String(draft.id)})`, issues);
}
class TurnQuestionMerger {
  maxPerCard;
  onFlush;
  currentTurnId;
  currentBatches = [];
  statsAcc = { asksIn: 0, questionsIn: 0, cardsOut: 0, duplicatesDropped: 0 };
  constructor(options = {}) {
    this.maxPerCard = options.maxPerCard ?? MAX_QUESTIONS_PER_CARD;
    this.onFlush = options.onFlush;
  }
  /**
   * 向指定 turn 追加一批问题草稿。
   * 若上一缓冲属于别的 turn:自动 flush 它并**返回其结果**(调用方应把返回值当作被顶替 turn 的卡片发出);
   * 同 turn 或无缓冲时返回 undefined(本批已入缓冲,等待该 turn 结束 flush)。
   */
  add(turnId, drafts) {
    if (this.currentTurnId !== void 0 && this.currentTurnId !== turnId) {
      const flushed = this.flushCurrent();
      this.currentTurnId = turnId;
      this.currentBatches = [drafts];
      this.statsAcc.asksIn += 1;
      this.statsAcc.questionsIn += drafts.length;
      return flushed;
    }
    this.currentTurnId = turnId;
    this.currentBatches.push(drafts);
    this.statsAcc.asksIn += 1;
    this.statsAcc.questionsIn += drafts.length;
    return void 0;
  }
  /** flush 当前缓冲(空缓冲返回 undefined);不指定 turnId 则 flush 任何在缓冲的 turn。 */
  flush(turnId) {
    if (this.currentTurnId === void 0) return void 0;
    if (turnId !== void 0 && this.currentTurnId !== turnId) return void 0;
    return this.flushCurrent();
  }
  /** 当前是否有未 flush 的缓冲。 */
  get pendingTurnId() {
    return this.currentTurnId;
  }
  /** 累计合并统计(observe 消费)。 */
  stats() {
    const { asksIn, questionsIn, cardsOut, duplicatesDropped } = this.statsAcc;
    return {
      asksIn,
      questionsIn,
      cardsOut,
      duplicatesDropped,
      interruptionsSaved: asksIn - cardsOut,
      mergeRate: asksIn > 0 ? 1 - cardsOut / asksIn : 0
    };
  }
  flushCurrent() {
    const turnId = this.currentTurnId;
    if (turnId === void 0 || this.currentBatches.length === 0) {
      this.currentTurnId = void 0;
      this.currentBatches = [];
      return void 0;
    }
    const merged = mergeQuestionDrafts(this.currentBatches, this.maxPerCard);
    const result = {
      turnId,
      payloads: merged.cards.map((card) => ({ questions: card })),
      cardCount: merged.cards.length,
      questionCount: merged.cards.reduce((sum, card) => sum + card.length, 0),
      droppedDuplicateIds: merged.droppedDuplicateIds
    };
    this.statsAcc.cardsOut += result.cardCount;
    this.statsAcc.duplicatesDropped += result.droppedDuplicateIds.length;
    this.currentTurnId = void 0;
    this.currentBatches = [];
    this.onFlush?.(result);
    return result;
  }
}
export {
  MAX_QUESTIONS_PER_CARD,
  TurnQuestionMerger,
  mergeQuestionDrafts,
  validateDraft
};
