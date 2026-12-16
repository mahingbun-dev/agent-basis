import { parseDocument } from "yaml";
import {
  EMPTY_BUSINESS_FILE,
  validateBusinessMetric
} from "./business-metrics.js";
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function entryInput(raw) {
  const judge = asRecord(raw.judge);
  const window = asRecord(judge?.window);
  const pass = asRecord(judge?.pass);
  const criteria = Array.isArray(judge?.criteria) ? judge.criteria.map((item) => {
    const criterion = asRecord(item);
    return { text: criterion?.text, weight: criterion?.weight, critical: criterion?.critical };
  }) : void 0;
  const trajectory = asRecord(raw.trajectory);
  const flow = asRecord(trajectory?.approval_flow);
  const answer = asRecord(raw.answer);
  const budget = asRecord(raw.budget);
  return {
    key: raw.key,
    name: raw.name,
    description: raw.description,
    category: raw.category,
    scope: raw.scope,
    gating: raw.gating,
    enabled: raw.enabled,
    version: raw.version,
    ...judge === void 0 ? {} : {
      judge: {
        ...judge.model === void 0 ? {} : { model: judge.model },
        window: { max_steps: window?.max_steps },
        allow_skip: judge.allow_skip,
        pass: { min_score: pass?.min_score },
        criteria
      }
    },
    ...trajectory === void 0 ? {} : { trajectory: { approval_flow: flow } },
    ...answer === void 0 ? {} : { answer },
    ...budget === void 0 ? {} : { budget: { max_turns: budget.max_turns, max_tokens: budget.max_tokens } }
  };
}
function parseBusinessMetrics(text) {
  const document = parseDocument(text, { strict: true, uniqueKeys: true });
  if (document.errors.length > 0) {
    const first = document.errors[0];
    const line = first?.linePos?.[0]?.line;
    const message = first?.message ?? "\u672A\u77E5\u8BED\u6CD5\u9519\u8BEF";
    return { ok: false, error: `YAML \u89E3\u6790\u5931\u8D25${line === void 0 ? "" : `\uFF08\u7B2C ${line} \u884C\uFF09`}\uFF1A${message}` };
  }
  const root = asRecord(document.toJS());
  if (root === void 0) return { ok: false, error: "\u6587\u4EF6\u9876\u5C42\u5FC5\u987B\u662F\u5BF9\u8C61\u3002" };
  const version = root.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    return { ok: false, error: "version \u5FC5\u987B\u662F\u975E\u8D1F\u6574\u6570\u3002" };
  }
  const updatedAt = typeof root.updated_at === "string" ? root.updated_at : "";
  const updatedBy = typeof root.updated_by === "string" ? root.updated_by : "";
  const rawMetrics = root.metrics;
  if (rawMetrics !== void 0 && !Array.isArray(rawMetrics)) return { ok: false, error: "metrics \u5FC5\u987B\u662F\u6570\u7EC4\u3002" };
  const metrics = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [index, raw] of (rawMetrics ?? []).entries()) {
    const record = asRecord(raw);
    if (record === void 0) return { ok: false, error: `metrics \u7B2C ${index + 1} \u9879\u5FC5\u987B\u662F\u5BF9\u8C61\u3002` };
    const key = typeof record.key === "string" ? record.key : `#${index + 1}`;
    if (seen.has(key)) return { ok: false, error: `metrics \u51FA\u73B0\u91CD\u590D key\uFF08${key}\uFF09\u3002` };
    seen.add(key);
    const rawVersion = typeof record.version === "number" && Number.isInteger(record.version) && record.version >= 1 ? record.version : 1;
    const parsed = validateBusinessMetric(entryInput(record), { version: rawVersion });
    if (!parsed.ok) return { ok: false, error: `\u6307\u6807\u300C${key}\u300D\u4E0D\u5408\u6CD5\uFF1A${parsed.error}` };
    metrics.push(parsed.metric);
  }
  return { ok: true, file: { version, updatedAt, updatedBy, metrics } };
}
function parseBusinessMetricsOrEmpty(text) {
  if (text === void 0 || text.trim() === "") return { file: EMPTY_BUSINESS_FILE };
  const parsed = parseBusinessMetrics(text);
  if (!parsed.ok) return { file: EMPTY_BUSINESS_FILE, warning: parsed.error };
  return { file: parsed.file };
}
export {
  parseBusinessMetrics,
  parseBusinessMetricsOrEmpty
};
