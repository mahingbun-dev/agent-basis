import { InteractConfigError } from "./errors.js";
import { stableStringify } from "./types.js";
const PARAMS_PREVIEW_LIMIT = 2e3;
function buildApprovalCard(input) {
  const issues = [];
  if (input.action.name === "") issues.push("action.name \u4E0D\u80FD\u4E3A\u7A7A");
  if (input.why.name === "") issues.push("why.name \u4E0D\u80FD\u4E3A\u7A7A");
  const files = input.impact.files ?? [];
  const externalSystems = input.impact.externalSystems ?? [];
  if (files.length === 0 && externalSystems.length === 0) {
    issues.push("impact \u81F3\u5C11\u8981\u6709\u4E00\u6761\u5F71\u54CD\u9762(\u6587\u4EF6\u6216\u5916\u90E8\u7CFB\u7EDF\u5BF9\u8C61)");
  }
  if (input.matchedRule.grade !== "R2" && input.matchedRule.grade !== "R3") {
    issues.push("matchedRule.grade \u53EA\u5141\u8BB8 R2|R3(R0/R1 \u4E0D\u51FA\u5BA1\u6279\u5361\u7247)");
  }
  if (input.matchedRule.ruleId === "") issues.push("matchedRule.ruleId \u4E0D\u80FD\u4E3A\u7A7A");
  if (input.matchedRule.grade !== "R3" && input.r3 !== void 0) {
    issues.push("r3 \u9644\u52A0\u63A7\u5236\u53EA\u5141\u8BB8\u51FA\u73B0\u5728 R3 \u5361\u7247");
  }
  if (issues.length > 0) throw new InteractConfigError("\u5BA1\u6279\u5361\u7247\u8F7D\u8377\u6821\u9A8C\u5931\u8D25", issues);
  const paramsPreview = previewParams(input.action.params);
  const whatSummary = `${input.action.kind === "command" ? "\u547D\u4EE4" : "API"} ${input.action.name}${paramsPreview === "" ? "" : ` ${paramsPreview}`}`;
  const whySummary = `${sourceLabel(input.why.source)}:${input.why.name}${input.why.entry === void 0 ? "" : `(${input.why.entry})`}`;
  const rollbackStatement = input.rollback.reversible ? `\u53EF\u56DE\u6EDA:\u5DF2\u6CE8\u518C\u9006\u95ED\u5305${input.rollback.inverseOf === void 0 ? "" : `(${input.rollback.inverseOf})`}` : "\u4E0D\u53EF\u9006:\u8BE5\u52A8\u4F5C\u672A\u6CE8\u518C\u9006\u95ED\u5305,\u6267\u884C\u540E\u65E0\u6CD5\u81EA\u52A8\u64A4\u9500";
  const card = {
    whatWillHappen: {
      kind: input.action.kind,
      name: input.action.name,
      paramsPreview,
      summary: whatSummary
    },
    why: { ...input.why, summary: whySummary },
    impact: {
      ...input.impact,
      files: [...files],
      externalSystems: [...externalSystems],
      summary: [
        ...files.map((file) => `\u6587\u4EF6 ${file.path}${file.diffSummary === void 0 ? "" : `(${file.diffSummary})`}`),
        ...externalSystems.map((ext) => `\u5916\u90E8\u7CFB\u7EDF ${ext.system}:${ext.object}`)
      ].join(" / ")
    },
    rollback: { ...input.rollback, statement: rollbackStatement },
    matchedRule: { ...input.matchedRule },
    ...input.r3 !== void 0 && { r3: { ...input.r3, escalateTo: [...input.r3.escalateTo] } },
    renderedDetail: ""
  };
  return { ...card, renderedDetail: renderDetail(card) };
}
function cardToQuestionItems(card, options = {}) {
  const approve = options.approveLabel ?? "\u5141\u8BB8\u6267\u884C\u4E00\u6B21";
  const reject = options.rejectLabel ?? "\u62D2\u7EDD";
  const id = options.id ?? `approve:${card.matchedRule.ruleId}`;
  const optionsList = [
    { label: approve, description: "\u672C\u6B21\u5141\u8BB8,\u4E0D\u4EA7\u751F\u6301\u4E45\u6388\u6743(EternaAgent \u4EC5\u4E00\u6B21\u6027\u6388\u6743)" },
    { label: reject, description: "\u62D2\u7EDD\u8BE5\u52A8\u4F5C\u5E76\u505C\u6B62\u6267\u884C" }
  ];
  const mainQuestion = {
    id,
    question: `\u662F\u5426\u5141\u8BB8\u6267\u884C ${card.whatWillHappen.name}?(${card.matchedRule.grade} \xB7 ${card.matchedRule.ruleId})`,
    ...card.renderedDetail !== "" && { detail: card.renderedDetail },
    header: card.matchedRule.grade === "R3" ? "R3 \u9AD8\u5371\u5BA1\u6279" : "R2 \u786E\u8BA4",
    options: optionsList,
    intent: {
      kind: "approval",
      approve,
      reject,
      subject: { name: card.why.name }
    }
  };
  const items = [mainQuestion];
  if (card.r3?.doubleConfirm === true) {
    items.push({
      id: `${id}:confirm`,
      question: "\u4E8C\u6B21\u786E\u8BA4:\u5DF2\u77E5\u6089\u5F71\u54CD\u9762\u4E0E\u56DE\u6EDA\u6027,\u4ECD\u8981\u6267\u884C\u8BE5\u9AD8\u5371\u52A8\u4F5C?",
      header: "R3 \u4E8C\u6B21\u786E\u8BA4",
      options: [...optionsList]
    });
  }
  return items;
}
function previewParams(params) {
  if (params === void 0) return "";
  const serialized = stableStringify(params);
  return serialized.length > PARAMS_PREVIEW_LIMIT ? `${serialized.slice(0, PARAMS_PREVIEW_LIMIT)}\u2026(\u8D85\u957F\u5DF2\u6298\u53E0,\u5171 ${serialized.length} \u5B57\u7B26)` : serialized;
}
function sourceLabel(source) {
  switch (source) {
    case "sop":
      return "SOP \u6761\u76EE";
    case "skill":
      return "skill";
    case "golden":
      return "golden case";
    case "user":
      return "\u7528\u6237\u6307\u4EE4";
  }
}
function renderDetail(card) {
  const lines = [];
  lines.push("## \u5C06\u53D1\u751F\u4EC0\u4E48");
  lines.push(`- ${card.whatWillHappen.summary}`);
  if (card.whatWillHappen.paramsPreview !== "") lines.push(`- \u53C2\u6570:${card.whatWillHappen.paramsPreview}`);
  lines.push("## \u4E3A\u4EC0\u4E48");
  lines.push(`- ${card.why.summary}${card.why.goldenCase === void 0 ? "" : `(\u5173\u8054 golden:${card.why.goldenCase})`}`);
  lines.push("## \u5F71\u54CD\u9762");
  for (const file of card.impact.files) {
    lines.push(`- \u6587\u4EF6 ${file.path}${file.diffSummary === void 0 ? "" : `:${file.diffSummary}`}`);
  }
  for (const ext of card.impact.externalSystems) {
    lines.push(`- \u5916\u90E8\u7CFB\u7EDF ${ext.system}:${ext.object}`);
  }
  lines.push("## \u56DE\u6EDA\u6027");
  lines.push(`- ${card.rollback.statement}${card.rollback.note === void 0 ? "" : `(${card.rollback.note})`}`);
  lines.push("## \u547D\u4E2D\u89C4\u5219");
  lines.push(`- ${card.matchedRule.grade} \xB7 ${card.matchedRule.ruleId}:${card.matchedRule.reason}`);
  if (card.r3 !== void 0) {
    lines.push("## R3 \u9644\u52A0\u63A7\u5236");
    lines.push(`- \u5347\u7EA7\u7ED9:${card.r3.escalateTo.length > 0 ? card.r3.escalateTo.join("\u3001") : "(\u672A\u914D\u7F6E)"}`);
    lines.push(`- \u51B7\u9759\u671F:${card.r3.coolingPeriodSec > 0 ? `${card.r3.coolingPeriodSec} \u79D2` : "\u672A\u914D\u7F6E"}`);
    lines.push(`- \u4E8C\u6B21\u786E\u8BA4:${card.r3.doubleConfirm ? "\u9700\u8981" : "\u4E0D\u9700\u8981"}`);
  }
  return lines.join("\n");
}
export {
  PARAMS_PREVIEW_LIMIT,
  buildApprovalCard,
  cardToQuestionItems
};
