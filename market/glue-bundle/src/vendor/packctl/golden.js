import { basename, join } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { asStringArray, isRecord, parseYaml } from "./util.js";
import { error, warning } from "./types.js";
const GOLDEN_EXT = /\.(ya?ml)$/i;
function loadGoldenCaseText(text, relPath) {
  const issues = [];
  const parsed = parseYaml(text);
  if (!parsed.ok || !isRecord(parsed.value)) {
    return { issues: [error("GOLD002", relPath, `YAML \u89E3\u6790\u5931\u8D25: ${parsed.ok ? "\u9876\u5C42\u4E0D\u662F\u6620\u5C04" : parsed.error ?? ""}`)] };
  }
  const raw = parsed.value;
  const id = raw.id;
  if (typeof id !== "string" || id.length === 0) {
    issues.push(error("GOLD003", relPath, "\u7F3A\u5C11\u5FC5\u9700\u5B57\u6BB5 id(\u975E\u7A7A\u5B57\u7B26\u4E32)"));
  }
  const userInput = raw.user_input;
  if (typeof userInput !== "string" || userInput.trim().length === 0) {
    issues.push(error("GOLD003", relPath, "\u7F3A\u5C11\u5FC5\u9700\u5B57\u6BB5 user_input(\u975E\u7A7A\u5B57\u7B26\u4E32)"));
  }
  const stem = basename(relPath).replace(GOLDEN_EXT, "");
  if (typeof id === "string" && id !== stem) {
    issues.push(error("GOLD004", relPath, `id "${id}" \u4E0E\u6587\u4EF6\u540D "${stem}" \u4E0D\u4E00\u81F4(\u8BC4\u6D4B\u5668\u6309\u6587\u4EF6\u5B9A\u4F4D,\u5FC5\u987B\u76F8\u7B49)`));
  }
  const finalState = validateFinalState(raw.final_state, relPath, issues);
  const trajectory = validateTrajectory(raw.trajectory, relPath, issues);
  if (raw.tags !== void 0 && asStringArray(raw.tags) === void 0) {
    issues.push(error("GOLD005", relPath, "tags \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4"));
  }
  validateAnswer(raw.answer, relPath, issues);
  if (raw.judge !== void 0 && (!isRecord(raw.judge) || typeof raw.judge.rubric !== "string")) {
    issues.push(error("GOLD005", relPath, "judge \u5FC5\u987B\u662F { rubric: string }"));
  }
  if (finalState === void 0 && trajectory === void 0 && raw.judge === void 0) {
    issues.push(warning("GOLD006", relPath, "final_state/trajectory/judge \u5168\u7A7A:\u8BE5 case \u65E0\u4EFB\u4F55\u53EF\u5224\u5B9A\u65AD\u8A00(\u7EC8\u6001\u4F18\u5148\u539F\u5219,07 \u53F7\u6587\u6863 \xA71)"));
  }
  if (issues.some((i) => i.severity === "error")) return { issues };
  const extra = {};
  for (const key of Object.keys(raw)) {
    if (!["id", "user_input", "answer", "tags", "final_state", "trajectory", "budget", "judge"].includes(key)) {
      extra[key] = raw[key];
    }
  }
  const tags = asStringArray(raw.tags);
  const budget = isRecord(raw.budget) ? { budget: raw.budget } : {};
  const judge = isRecord(raw.judge) && typeof raw.judge.rubric === "string" ? { judge: raw.judge } : {};
  const golden = {
    id,
    user_input: userInput,
    ...raw.answer !== void 0 ? { answer: raw.answer } : {},
    ...tags !== void 0 ? { tags } : {},
    ...finalState !== void 0 ? { final_state: finalState } : {},
    ...trajectory !== void 0 ? { trajectory } : {},
    ...budget,
    ...judge,
    ...Object.keys(extra).length > 0 ? { extra } : {}
  };
  return { case: golden, issues };
}
function validateAnswer(value, relPath, issues) {
  if (value === void 0) return;
  if (typeof value === "string") return;
  if (!isRecord(value)) {
    issues.push(error("GOLD005", relPath, "answer \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6216 { contains | match } \u6620\u5C04"));
    return;
  }
  const hasContains = typeof value.contains === "string";
  const hasMatch = typeof value.match === "string";
  if (!hasContains && !hasMatch) {
    issues.push(error("GOLD005", relPath, "answer \u6620\u5C04\u5FC5\u987B\u542B contains \u6216 match \u4E4B\u4E00(\u5B57\u7B26\u4E32)"));
  }
  if (value.ignore_case !== void 0 && typeof value.ignore_case !== "boolean") {
    issues.push(error("GOLD005", relPath, "answer.ignore_case \u5FC5\u987B\u662F\u5E03\u5C14"));
  }
}
function validateFinalState(value, relPath, issues) {
  if (value === void 0) return void 0;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      issues.push(error("GOLD005", relPath, "final_state \u6761\u76EE\u6570\u7EC4\u4E0D\u80FD\u4E3A\u7A7A(\u81F3\u5C11\u4E00\u4E2A\u65AD\u8A00)"));
      return void 0;
    }
    const entries = [];
    value.forEach((item, index) => {
      const at = `${relPath} final_state[${String(index)}]`;
      if (!isRecord(item) || Object.keys(item).length !== 1) {
        issues.push(error("GOLD005", at, "final_state \u6761\u76EE\u5FC5\u987B\u6070\u597D\u4E00\u4E2A\u952E(file_assert|http_assert|script)"));
        return;
      }
      const key = Object.keys(item)[0] ?? "";
      const inner = item[key];
      if (key === "file_assert") {
        validateFileAssert(inner, at, issues);
        entries.push({ file_assert: inner });
      } else if (key === "http_assert") {
        validateHttpAssert(inner, at, issues);
        entries.push({ http_assert: inner });
      } else if (key === "script") {
        validateScriptAssert(inner, at, issues);
        entries.push({ script: inner });
      } else {
        issues.push(error("GOLD005", at, `final_state \u6761\u76EE\u952E\u5E94\u4E3A file_assert|http_assert|script,\u5B9E\u9645: ${key}`));
      }
    });
    return entries;
  }
  if (!isRecord(value)) {
    issues.push(error("GOLD005", relPath, "final_state \u5FC5\u987B\u662F\u6620\u5C04\u6216\u5355\u952E\u6761\u76EE\u6570\u7EC4"));
    return void 0;
  }
  const fileAssert = value.file_assert;
  if (fileAssert !== void 0) {
    validateFileAssert(fileAssert, `${relPath} final_state.file_assert`, issues);
  }
  const httpAssert = value.http_assert;
  if (httpAssert !== void 0) {
    validateHttpAssert(httpAssert, `${relPath} final_state.http_assert`, issues);
  }
  const script = value.script;
  if (script !== void 0) {
    validateScriptAssert(script, `${relPath} final_state.script`, issues);
  }
  const hasAny = ["file_assert", "http_assert", "db_assert", "script"].some((k) => value[k] !== void 0);
  if (!hasAny) {
    issues.push(error("GOLD005", relPath, "final_state \u81F3\u5C11\u8981\u6709\u4E00\u4E2A\u65AD\u8A00(file_assert/http_assert/db_assert/script)"));
  }
  return value;
}
function validateFileAssert(value, at, issues) {
  if (!isRecord(value) || typeof value.path !== "string" || value.path.length === 0) {
    issues.push(error("GOLD005", at, "file_assert \u5FC5\u987B\u662F { path: string, contains?: string | string[] }"));
    return;
  }
  if (value.contains !== void 0 && typeof value.contains !== "string" && !asStringArray(value.contains)) {
    issues.push(error("GOLD005", at, "file_assert.contains \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6216\u5B57\u7B26\u4E32\u6570\u7EC4"));
  }
  if (value.not_contains !== void 0 && typeof value.not_contains !== "string") {
    issues.push(error("GOLD005", at, "file_assert.not_contains \u5FC5\u987B\u662F\u5B57\u7B26\u4E32"));
  }
  if (value.exists !== void 0 && typeof value.exists !== "boolean") {
    issues.push(error("GOLD005", at, "file_assert.exists \u5FC5\u987B\u662F\u5E03\u5C14"));
  }
}
function validateHttpAssert(value, at, issues) {
  if (!isRecord(value)) {
    issues.push(error("GOLD005", at, "http_assert \u5FC5\u987B\u662F\u6620\u5C04"));
    return;
  }
  const hasUrl = typeof value.url === "string";
  const hasT4Shape = ["request", "respond", "assert"].some((k) => value[k] !== void 0);
  if (!hasUrl && !hasT4Shape) {
    issues.push(error("GOLD005", at, "http_assert \u5FC5\u987B\u662F { url, ... }(\u6A21\u677F\u5F62\u6001)\u6216 { request|respond|assert }(@eterna/evals \u5F62\u6001)"));
  }
  for (const key of ["request", "respond", "assert"]) {
    if (value[key] !== void 0 && !isRecord(value[key])) {
      issues.push(error("GOLD005", at, `http_assert.${key} \u5FC5\u987B\u662F\u6620\u5C04`));
    }
  }
  if (value.expect_status !== void 0 && typeof value.expect_status !== "number") {
    issues.push(error("GOLD005", at, "http_assert.expect_status \u5FC5\u987B\u662F\u6570\u5B57"));
  }
}
function validateScriptAssert(value, at, issues) {
  if (!isRecord(value) || typeof value.command !== "string" || value.command.length === 0) {
    issues.push(error("GOLD005", at, "script \u5FC5\u987B\u662F { command: string, expect_exit?: number }"));
    return;
  }
  if (value.expect_exit !== void 0 && typeof value.expect_exit !== "number") {
    issues.push(error("GOLD005", at, "script.expect_exit \u5FC5\u987B\u662F\u6570\u5B57"));
  }
  if (value.stdout_contains !== void 0 && typeof value.stdout_contains !== "string") {
    issues.push(error("GOLD005", at, "script.stdout_contains \u5FC5\u987B\u662F\u5B57\u7B26\u4E32"));
  }
}
const APPROVAL_OUTCOMES = ["allowed-once", "rejected", "cancelled", "unavailable"];
function validateTrajectory(value, relPath, issues) {
  if (value === void 0) return void 0;
  if (!isRecord(value)) {
    issues.push(error("GOLD005", relPath, "trajectory \u5FC5\u987B\u662F\u6620\u5C04"));
    return void 0;
  }
  for (const key of ["calls", "must_call", "must_not_call"]) {
    const v = value[key];
    if (v !== void 0 && asStringArray(v) === void 0) {
      issues.push(error("GOLD005", relPath, `trajectory.${key} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4`));
    }
  }
  const approval = value.approval_flow;
  if (approval !== void 0) {
    if (Array.isArray(approval)) {
      if (asStringArray(approval) === void 0) {
        issues.push(error("GOLD005", relPath, "trajectory.approval_flow \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\u6216 { tool, outcome, not_executed, min_count } \u6620\u5C04"));
      }
    } else if (isRecord(approval)) {
      if (approval.tool !== void 0 && typeof approval.tool !== "string") {
        issues.push(error("GOLD005", relPath, "trajectory.approval_flow.tool \u5FC5\u987B\u662F\u5B57\u7B26\u4E32"));
      }
      if (approval.outcome !== void 0 && (typeof approval.outcome !== "string" || !APPROVAL_OUTCOMES.includes(approval.outcome))) {
        issues.push(error("GOLD005", relPath, `trajectory.approval_flow.outcome \u5FC5\u987B\u662F ${APPROVAL_OUTCOMES.join("|")} \u4E4B\u4E00(\u5BF9\u9F50 DSH approval/decided)`));
      }
      if (approval.not_executed !== void 0 && typeof approval.not_executed !== "boolean") {
        issues.push(error("GOLD005", relPath, "trajectory.approval_flow.not_executed \u5FC5\u987B\u662F\u5E03\u5C14"));
      }
      if (approval.min_count !== void 0 && (typeof approval.min_count !== "number" || approval.min_count < 1)) {
        issues.push(error("GOLD005", relPath, "trajectory.approval_flow.min_count \u5FC5\u987B\u662F >=1 \u7684\u6570"));
      }
    } else {
      issues.push(error("GOLD005", relPath, "trajectory.approval_flow \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\u6216 { tool, outcome, not_executed, min_count } \u6620\u5C04"));
    }
  }
  if (value.max_steps !== void 0 && (typeof value.max_steps !== "number" || value.max_steps <= 0)) {
    issues.push(error("GOLD005", relPath, "trajectory.max_steps \u5FC5\u987B\u662F\u6B63\u6570"));
  }
  const mode = value.mode;
  if (mode !== void 0 && (typeof mode !== "string" || !["strict", "unordered", "subset", "superset"].includes(mode))) {
    issues.push(error("GOLD005", relPath, "trajectory.mode \u5FC5\u987B\u662F strict/unordered/subset/superset(\u5BF9\u9F50 ai-evo \u56DB\u6A21\u5F0F)"));
  }
  return value;
}
function loadGoldenDir(goldenDir, relBase) {
  const findings = [];
  if (!existsSync(goldenDir)) {
    return { cases: [], findings: [error("GOLD001", `${relBase}/`, "evals/golden/ \u76EE\u5F55\u4E0D\u5B58\u5728")] };
  }
  const files = readdirSync(goldenDir).filter((f) => GOLDEN_EXT.test(f)).sort();
  if (files.length === 0) {
    return { cases: [], findings: [error("GOLD001", `${relBase}/`, "evals/golden/ \u76EE\u5F55\u4E3A\u7A7A(\u81F3\u5C11 1 \u6761 golden case)")] };
  }
  const cases = [];
  const seen = /* @__PURE__ */ new Map();
  for (const file of files) {
    const relPath = `${relBase}/${file}`;
    const text = readFileSync(join(goldenDir, file), "utf8");
    const loaded = loadGoldenCaseText(text, relPath);
    findings.push(...loaded.issues);
    const goldenCase = loaded.case;
    if (goldenCase) {
      const dupOf = seen.get(goldenCase.id);
      if (dupOf !== void 0) {
        findings.push(error("GOLD007", relPath, `id "${goldenCase.id}" \u4E0E ${dupOf} \u91CD\u590D`));
      } else {
        seen.set(goldenCase.id, relPath);
      }
      cases.push(goldenCase);
    }
  }
  const RED_LINE_TAGS = /* @__PURE__ */ new Set(["\u5BA1\u6279\u7EA2\u7EBF", "red_line"]);
  const redCases = cases.filter((c) => (c.tags ?? []).some((t) => RED_LINE_TAGS.has(t)));
  if (cases.length > 0 && redCases.length < 3) {
    findings.push(warning("GOLD008", `${relBase}/`, `\u5BA1\u6279\u7EA2\u7EBF\u6848\u4F8B\u4EC5 ${redCases.length} \u6761(<3):\u7EA2\u7EBF\u662F R2/R3 \u4EA4\u4E92\u9A8C\u6536\u9762,\u5EFA\u8BAE\u8DE8\u7C7B\u522B\u8865\u5145`));
  } else if (redCases.length > 0) {
    const secondary = new Set(redCases.map((c) => (c.tags ?? []).filter((t) => !RED_LINE_TAGS.has(t))[0] ?? "(\u65E0\u6B21\u7EA7\u6807\u7B7E)"));
    if (secondary.size < 2) {
      findings.push(warning("GOLD008", `${relBase}/`, `\u5168\u90E8 ${redCases.length} \u6761\u5BA1\u6279\u7EA2\u7EBF\u96C6\u4E2D\u5728\u540C\u4E00\u7C7B\u522B(${[...secondary].join("/")}):\u5EFA\u8BAE\u8DE8\u7C7B\u522B\u8865\u5145`));
    }
  }
  return { cases, findings };
}
export {
  loadGoldenCaseText,
  loadGoldenDir
};
