import { aggregateSessionMetrics } from "../observe/index.js";
import { buildBusinessRuleFacts, isBusinessRuleMetric, runBusinessRule } from "./business-rules.js";
import { parseBusinessMetrics } from "./business-yaml.js";
import { evaluateRules } from "./metrics.js";
import { projectTrajectory } from "./trajectory.js";
function businessDisplay(status, value) {
  if (status === "not_applicable") return "\u4E0D\u9002\u7528";
  if (status === "error") return "\u51FA\u9519";
  return value === true ? "\u901A\u8FC7" : "\u672A\u8FC7";
}
const BLOCKER_REASON = {
  disabled: "\u5DF2\u505C\u7528",
  turn: "\u9010\u8F6E\u53E3\u5F84\uFF08\u56DE\u653E\u53EA\u7B97\u6574\u6761\u4F1A\u8BDD\uFF09",
  judge: "\u88C1\u5224\u578B\uFF08\u56DE\u653E\u65E0\u6A21\u578B\uFF09"
};
function scoreReplayEvents(input) {
  if (input.events.length === 0) return { ok: false, error: "\u6CA1\u6709\u4F1A\u8BDD\u4E8B\u4EF6\u53EF\u8BC4\u3002" };
  try {
    const aggregate = aggregateSessionMetrics(input.events);
    const trajectory = projectTrajectory(input.sessionId, input.events);
    const evaluation = evaluateRules({ aggregate, trajectory });
    const business = [];
    const skipped = [];
    let metricsVersion = null;
    if (input.metricsYaml !== void 0) {
      const parsed = parseBusinessMetrics(input.metricsYaml);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      metricsVersion = parsed.file.version;
      const facts = buildBusinessRuleFacts(input.events);
      for (const metric of parsed.file.metrics) {
        if (!metric.enabled) {
          skipped.push({ key: metric.key, reason: BLOCKER_REASON.disabled });
          continue;
        }
        if (metric.scope === "turn") {
          skipped.push({ key: metric.key, reason: BLOCKER_REASON.turn });
          continue;
        }
        if (!isBusinessRuleMetric(metric)) {
          skipped.push({ key: metric.key, reason: BLOCKER_REASON.judge });
          continue;
        }
        const result = runBusinessRule(metric, facts);
        const status = result.status === "ok" || result.status === "not_applicable" || result.status === "error" ? result.status : "error";
        business.push({
          key: metric.key,
          name: metric.name,
          category: metric.category,
          scope: metric.scope,
          status,
          value: status === "ok" ? result.value : null,
          display: businessDisplay(status, result.value),
          rationale: result.rationale
        });
      }
    }
    return {
      ok: true,
      score: {
        rules: {
          metrics: evaluation.metrics,
          issues: evaluation.issues,
          verdict: evaluation.verdict,
          costUsd: evaluation.costUsd
        },
        business,
        skipped,
        metricsVersion
      }
    };
  } catch {
    return { ok: false, error: "\u89C4\u5219\u6C42\u503C\u5931\u8D25\uFF08\u4E8B\u4EF6\u6D41\u5F62\u6001\u5F02\u5E38\uFF09\u3002" };
  }
}
function validateReplayMetrics(text) {
  const parsed = parseBusinessMetrics(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, version: parsed.file.version, count: parsed.file.metrics.length };
}
export {
  scoreReplayEvents,
  validateReplayMetrics
};
