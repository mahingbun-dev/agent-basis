import { buildApprovalCard, cardToQuestionItems } from "../interact/index.js";
const MEMORY_REVIEW_CARD_TITLE = "\u4ECE\u672C\u6B21\u4F1A\u8BDD\u5B66\u5230\u2026";
const MEMORY_APPROVE_LABEL = "\u8BB0\u4F4F";
const MEMORY_REJECT_LABEL = "\u8DF3\u8FC7";
const MEMORY_REVIEW_RULE_ID = "memory.consolidation-review";
const MEMORY_REVIEW_GRADE = "R2";
const MEMORY_CARD_DIGEST_MAX_CHARS = 80;
const MEMORY_DIGEST_PII_FALLBACK = "\u4F1A\u8BDD\u5185\u5BB9\u542B\u654F\u611F\u4FE1\u606F,\u6458\u8981\u7701\u7565(\u8BE6\u60C5\u89C1\u51FA\u5904\u4F1A\u8BDD)";
const MEMORY_DIGEST_ABSENT = "(\u51FA\u5904\u4F1A\u8BDD\u65E0\u6587\u672C\u6458\u8981)";
function truncateDigest(text, maxChars = MEMORY_CARD_DIGEST_MAX_CHARS) {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 55296 && last <= 56319) cut = cut.slice(0, -1);
  return `${cut}\u2026`;
}
function buildSessionDigest(transcript, pii) {
  const firstLine = transcript.split("\n").find((line) => line.trim().length > 0) ?? "";
  const digest = truncateDigest(firstLine.replace(/^\[(?:用户|助手)\]\s*/u, "").trim());
  if (digest.length === 0) return MEMORY_DIGEST_ABSENT;
  try {
    pii.assertClean(digest, "memory:approval-card-digest");
    return digest;
  } catch {
    return MEMORY_DIGEST_PII_FALLBACK;
  }
}
function buildMemoryApprovalCard(spec) {
  if (spec.items.length === 0) {
    throw new RangeError("[memory] \u5BA1\u6279\u5361\u7247\u81F3\u5C11\u8981\u6709\u4E00\u6761\u5F85\u5BA1\u8BB0\u5FC6(\u65E0\u5F85\u5BA1\u884C\u4E0D\u7EC4\u5361)");
  }
  const keys = spec.items.map((item) => item.key);
  const input = {
    action: {
      kind: "api",
      name: "memory.review",
      params: { sessionId: spec.sessionId, turnRef: spec.turnRef, ids: spec.items.map((item) => item.id), keys }
    },
    why: {
      source: "user",
      name: MEMORY_REVIEW_CARD_TITLE,
      entry: `\u51FA\u5904\u4F1A\u8BDD\u6458\u8981:${spec.sessionDigest}`
    },
    impact: {
      files: [{
        path: spec.storeLabel ?? ".eterna/memory.sqlite3",
        diffSummary: `\u5F85\u5BA1\u8BB0\u5FC6 ${spec.items.length} \u6761:${keys.join("\u3001")}`
      }]
    },
    rollback: {
      reversible: true,
      inverseOf: "\u8BC4\u5BA1\u62D2\u7EDD(\u8F6F\u5931\u6548)",
      note: "\u6279\u51C6\u540E\u4ECD\u53EF\u968F\u65F6\u62D2\u7EDD(\u8F6F\u5931\u6548)\u6216\u7528 memory_forget \u7269\u7406\u5220\u9664"
    },
    matchedRule: {
      ruleId: MEMORY_REVIEW_RULE_ID,
      grade: MEMORY_REVIEW_GRADE,
      reason: "\u6574\u56FA/\u6458\u8981\u63D0\u6848\u9ED8\u8BA4\u5F85\u5BA1:user \u5C42\u4E0E semantic/procedural \u8BB0\u5FC6\u9700\u4EBA\u5DE5\u6279\u51C6\u624D\u751F\u6548(08 \u53F7 \xA75.4 \u5BA1\u6279\u6863)"
    },
    subjectName: MEMORY_REVIEW_CARD_TITLE
  };
  return buildApprovalCard(input);
}
function memoryApprovalAskRequest(card, questionId) {
  return {
    questions: cardToQuestionItems(card, {
      id: questionId,
      approveLabel: MEMORY_APPROVE_LABEL,
      rejectLabel: MEMORY_REJECT_LABEL
    })
  };
}
function withReviewAudit(memory, ledger) {
  return {
    ...memory,
    review(id, decision) {
      const record = memory.review(id, decision);
      if (record !== null) {
        ledger.recordReview({ id, decision, subject: record.subject, key: record.key });
      }
      return record;
    }
  };
}
export {
  MEMORY_APPROVE_LABEL,
  MEMORY_CARD_DIGEST_MAX_CHARS,
  MEMORY_DIGEST_ABSENT,
  MEMORY_DIGEST_PII_FALLBACK,
  MEMORY_REJECT_LABEL,
  MEMORY_REVIEW_CARD_TITLE,
  MEMORY_REVIEW_GRADE,
  MEMORY_REVIEW_RULE_ID,
  buildMemoryApprovalCard,
  buildSessionDigest,
  memoryApprovalAskRequest,
  truncateDigest,
  withReviewAudit
};
