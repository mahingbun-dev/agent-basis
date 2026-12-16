import { parse } from "yaml";
import { InteractConfigError, isRecord } from "./errors.js";
import { matchAnyGlob, stableStringify } from "./types.js";
const NO_ANSWER_STRATEGIES = ["suspend", "escalate", "fail"];
const TOP_LEVEL_KEYS = /* @__PURE__ */ new Set(["pack", "default_grade", "on_no_answer", "rules"]);
const RULE_KEYS = /* @__PURE__ */ new Set([
  "id",
  "grade",
  "tools",
  "args_contains",
  "reason",
  "on_no_answer",
  "escalate_to",
  "cooling_period_sec",
  "double_confirm"
]);
const R3_ONLY_KEYS = ["escalate_to", "cooling_period_sec", "double_confirm"];
class HitlPolicy {
  doc;
  constructor(doc) {
    this.doc = doc;
  }
  /** 解析 YAML 文本并校验;失败抛 InteractConfigError(fail-closed,宿主不得降级放行)。 */
  static parse(yamlText) {
    let raw;
    try {
      raw = parse(yamlText);
    } catch (error) {
      throw new InteractConfigError(`hitl.yaml \u4E0D\u662F\u5408\u6CD5 YAML:${error instanceof Error ? error.message : String(error)}`);
    }
    return HitlPolicy.load(raw);
  }
  /** 校验已解析的对象(供宿主从别的来源——如 Obsidian 前置 matter——喂入)。 */
  static load(raw) {
    const issues = [];
    if (!isRecord(raw)) {
      throw new InteractConfigError("hitl.yaml \u6839\u8282\u70B9\u5FC5\u987B\u662F\u6620\u5C04(mapping)");
    }
    for (const key of Object.keys(raw)) {
      if (!TOP_LEVEL_KEYS.has(key)) issues.push(`\u9876\u5C42\u672A\u77E5\u952E "${key}"`);
    }
    if (typeof raw.pack !== "undefined" && typeof raw.pack !== "string") {
      issues.push("pack \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
    }
    if (typeof raw.default_grade !== "string" || raw.default_grade !== "R2" && raw.default_grade !== "R3") {
      issues.push("default_grade \u5FC5\u586B\u4E14\u53EA\u5141\u8BB8 R2|R3(fail-closed:\u672A\u547D\u4E2D\u89C4\u5219\u7684\u52A8\u4F5C\u5FC5\u987B\u8D70\u4EBA)");
    }
    const globalNoAnswer = readNoAnswer(raw.on_no_answer, issues, "\u9876\u5C42 on_no_answer");
    const rawRules = raw.rules;
    if (typeof rawRules !== "undefined" && !Array.isArray(rawRules)) {
      issues.push("rules \u5FC5\u987B\u662F\u5217\u8868");
    }
    const rules = parseRules(rawRules, issues, globalNoAnswer);
    if (issues.length > 0) {
      throw new InteractConfigError("hitl.yaml \u6821\u9A8C\u5931\u8D25", issues);
    }
    const defaultGrade = raw.default_grade;
    return new HitlPolicy({
      ...typeof raw.pack === "string" && { pack: raw.pack },
      defaultGrade,
      onNoAnswer: globalNoAnswer ?? "suspend",
      rules
    });
  }
  /** 解析后的文档(只读投影)。 */
  get document() {
    return this.doc;
  }
  /** 按 id 取规则(审批卡片「命中规则」溯源)。 */
  ruleById(id) {
    return this.doc.rules.find((rule) => rule.id === id);
  }
  /**
   * 分档裁决:命中规则的取**最高档**(风险优先),同档取最前;未命中回落 default_grade。
   * args_contains 存在时要求稳定串化参数命中任一子串(与 governance 规则引擎的 argsContains 同语义)。
   */
  gradeFor(call) {
    let winner;
    for (const rule of this.doc.rules) {
      if (!matchAnyGlob(call.name, rule.tools)) continue;
      if (rule.argsContains !== void 0 && rule.argsContains.length > 0) {
        const serialized = stableStringify(call.arguments ?? {});
        if (!rule.argsContains.some((needle) => serialized.includes(needle))) continue;
      }
      if (winner === void 0 || gradeRank(rule.grade) > gradeRank(winner.grade)) winner = rule;
    }
    if (winner !== void 0) {
      return {
        grade: winner.grade,
        rule: winner,
        reason: winner.reason !== "" ? winner.reason : `\u547D\u4E2D\u89C4\u5219 ${winner.id}`
      };
    }
    return {
      grade: this.doc.defaultGrade,
      reason: "\u672A\u547D\u4E2D\u4EFB\u4F55 hitl.yaml \u89C4\u5219,\u56DE\u843D default_grade(fail-closed)"
    };
  }
}
function parseRules(rawRules, issues, globalNoAnswer) {
  const rules = [];
  const seenIds = /* @__PURE__ */ new Set();
  if (!Array.isArray(rawRules)) return rules;
  rawRules.forEach((rawRule, index) => {
    const where = `rules[${index}]`;
    if (!isRecord(rawRule)) {
      issues.push(`${where} \u5FC5\u987B\u662F\u6620\u5C04`);
      return;
    }
    for (const key of Object.keys(rawRule)) {
      if (!RULE_KEYS.has(key)) issues.push(`${where} \u672A\u77E5\u952E "${key}"`);
    }
    const id = rawRule.id;
    if (typeof id !== "string" || id === "") {
      issues.push(`${where}.id \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
    } else if (seenIds.has(id)) {
      issues.push(`${where}.id \u91CD\u590D:"${id}"`);
    } else {
      seenIds.add(id);
    }
    const grade = rawRule.grade;
    if (typeof grade !== "string" || !["R0", "R1", "R2", "R3"].includes(grade)) {
      issues.push(`${where}.grade \u5FC5\u987B\u662F R0|R1|R2|R3`);
    }
    const tools = readStringArray(rawRule.tools, issues, `${where}.tools`);
    if (tools.length === 0) issues.push(`${where}.tools \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u5217\u8868`);
    const argsContains = readStringArray(rawRule.args_contains, issues, `${where}.args_contains`);
    if (typeof rawRule.args_contains !== "undefined" && argsContains.length === 0) {
      issues.push(`${where}.args_contains \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u5217\u8868`);
    }
    if (typeof rawRule.reason !== "undefined" && typeof rawRule.reason !== "string") {
      issues.push(`${where}.reason \u5FC5\u987B\u662F\u5B57\u7B26\u4E32`);
    }
    const ruleNoAnswer = readNoAnswer(rawRule.on_no_answer, issues, `${where}.on_no_answer`);
    if (grade !== "R3") {
      for (const key of R3_ONLY_KEYS) {
        if (typeof rawRule[key] !== "undefined") issues.push(`${where}.${key} \u53EA\u5141\u8BB8\u51FA\u73B0\u5728 R3 \u6761\u76EE`);
      }
    }
    let escalateTo = [];
    let coolingPeriodSec = 0;
    let doubleConfirm = false;
    if (grade === "R3") {
      escalateTo = readStringArray(rawRule.escalate_to, issues, `${where}.escalate_to`);
      if (typeof rawRule.escalate_to !== "undefined" && escalateTo.length === 0) {
        issues.push(`${where}.escalate_to \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u5217\u8868`);
      }
      const cooling = rawRule.cooling_period_sec;
      if (typeof cooling !== "undefined") {
        if (typeof cooling !== "number" || !Number.isInteger(cooling) || cooling <= 0) {
          issues.push(`${where}.cooling_period_sec \u5FC5\u987B\u662F\u6B63\u6574\u6570(\u79D2)`);
        } else {
          coolingPeriodSec = cooling;
        }
      }
      if (typeof rawRule.double_confirm !== "undefined") {
        if (typeof rawRule.double_confirm !== "boolean") {
          issues.push(`${where}.double_confirm \u5FC5\u987B\u662F\u5E03\u5C14\u503C`);
        } else {
          doubleConfirm = rawRule.double_confirm;
        }
      }
    }
    if (typeof id !== "string" || id === "" || typeof grade !== "string" || !isRiskGrade(grade)) return;
    rules.push({
      id,
      grade,
      tools,
      ...argsContains.length > 0 && { argsContains },
      reason: typeof rawRule.reason === "string" ? rawRule.reason : "",
      onNoAnswer: ruleNoAnswer ?? globalNoAnswer ?? "suspend",
      escalateTo,
      coolingPeriodSec,
      doubleConfirm
    });
  });
  return rules;
}
function isRiskGrade(value) {
  return value === "R0" || value === "R1" || value === "R2" || value === "R3";
}
function readNoAnswer(value, issues, where) {
  if (typeof value === "undefined") return void 0;
  if (typeof value !== "string" || !NO_ANSWER_STRATEGIES.includes(value)) {
    issues.push(`${where} \u53EA\u5141\u8BB8 ${NO_ANSWER_STRATEGIES.join("|")}`);
    return void 0;
  }
  return value;
}
function readStringArray(value, issues, where) {
  if (typeof value === "undefined") return [];
  if (!Array.isArray(value)) {
    issues.push(`${where} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u5217\u8868`);
    return [];
  }
  const items = [];
  value.forEach((item, index) => {
    if (typeof item !== "string" || item === "") {
      issues.push(`${where}[${index}] \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
    } else {
      items.push(item);
    }
  });
  return items;
}
function gradeRank(grade) {
  return ["R0", "R1", "R2", "R3"].indexOf(grade);
}
export {
  HitlPolicy
};
