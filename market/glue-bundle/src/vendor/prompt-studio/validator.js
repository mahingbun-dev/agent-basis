import { byteLength } from "./checksum.js";
import {
  INDUSTRIAL_RED_LINE_RULES,
  RED_LINE_RULES,
  RED_LINE_RULE_SETS
} from "./red-lines.js";
const MAX_PERSONA_BYTES = 65536;
const UNPAIRED_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function checkRedLines(text) {
  const issues = [];
  for (const rule of RED_LINE_RULES) {
    if (!rule.pattern.test(text)) {
      issues.push(`\u7F3A\u5C11\u7EA2\u7EBF\u6BB5\u300C${rule.label}\u300D:${rule.hint}`);
    }
  }
  return issues;
}
function checkRedLinesOfRuleSet(ruleSetId, text) {
  const rules = RED_LINE_RULE_SETS[ruleSetId];
  if (rules === void 0) {
    return [`\u672A\u77E5\u7EA2\u7EBF\u89C4\u5219\u96C6 ${ruleSetId}(\u6CE8\u518C\u8868\u7ED1\u5B9A\u4E0E\u89C4\u5219\u96C6\u672C\u4F53\u4E0D\u4E00\u81F4,fail-closed \u62D2\u6536)`];
  }
  const issues = [];
  for (const rule of rules) {
    if (!rule.pattern.test(text)) {
      issues.push(`\u7F3A\u5C11\u7EA2\u7EBF\u6BB5\u300C${rule.label}\u300D:${rule.hint}`);
    }
  }
  return issues;
}
function checkUtf8WellFormed(text) {
  const match = UNPAIRED_SURROGATE_RE.exec(text);
  if (match === null) return void 0;
  const at = match.index;
  return `persona \u542B\u65E0\u6CD5\u65E0\u635F\u7F16\u7801\u4E3A UTF-8 \u7684\u5B64\u7ACB\u4EE3\u7406\u9879(\u4F4D\u7F6E ${at},U+${text.codePointAt(at)?.toString(16).toUpperCase().padStart(4, "0")}),\u7F16\u7801\u540E\u4F1A\u88AB\u66FF\u6362\u6210 U+FFFD \u800C\u635F\u574F\u5185\u5BB9,\u62D2\u6536`;
}
function validatePersonaText(text) {
  if (typeof text !== "string") {
    return { ok: false, issues: ["persona \u5185\u5BB9\u5FC5\u987B\u662F\u5B57\u7B26\u4E32"] };
  }
  const issues = [];
  if (text.trim().length === 0) {
    issues.push("persona \u5185\u5BB9\u4E0D\u80FD\u4E3A\u7A7A(\u5168\u7A7A\u767D\u4EA6\u89C6\u4E3A\u7A7A)");
  }
  const utf8Issue = checkUtf8WellFormed(text);
  if (utf8Issue !== void 0) issues.push(utf8Issue);
  const bytes = byteLength(text);
  if (bytes > MAX_PERSONA_BYTES) {
    issues.push(`persona \u5185\u5BB9\u8D85\u51FA\u4E0A\u9650:${bytes} \u5B57\u8282 > ${MAX_PERSONA_BYTES} \u5B57\u8282(UTF-8 \u53E3\u5F84)`);
  }
  issues.push(...checkRedLines(text));
  return { ok: issues.length === 0, issues };
}
function validateEntryText(entry, text) {
  if (typeof text !== "string") {
    return { ok: false, issues: ["\u5185\u5BB9\u5FC5\u987B\u662F\u5B57\u7B26\u4E32"] };
  }
  const maxBytes = entry.maxBytes ?? MAX_PERSONA_BYTES;
  const issues = [];
  if (text.trim().length === 0) {
    issues.push("\u5185\u5BB9\u4E0D\u80FD\u4E3A\u7A7A(\u5168\u7A7A\u767D\u4EA6\u89C6\u4E3A\u7A7A)");
  }
  const utf8Issue = checkUtf8WellFormed(text);
  if (utf8Issue !== void 0) issues.push(utf8Issue);
  const bytes = byteLength(text);
  if (bytes > maxBytes) {
    issues.push(`\u5185\u5BB9\u8D85\u51FA\u4E0A\u9650:${bytes} \u5B57\u8282 > ${maxBytes} \u5B57\u8282(UTF-8 \u53E3\u5F84,\u672C\u6761\u76EE\u4E0A\u9650)`);
  }
  if (entry.redLine === "required") {
    const ruleSetId = entry.redLineRuleSet ?? "";
    issues.push(...checkRedLinesOfRuleSet(ruleSetId, text));
  }
  return { ok: issues.length === 0, issues };
}
export {
  INDUSTRIAL_RED_LINE_RULES,
  MAX_PERSONA_BYTES,
  RED_LINE_RULES,
  RED_LINE_RULE_SETS,
  checkRedLines,
  checkRedLinesOfRuleSet,
  checkUtf8WellFormed,
  validateEntryText,
  validatePersonaText
};
