function multisetSubtract(sub, superset) {
  const pool = [...superset];
  const missing = [];
  for (const item of sub) {
    const index = pool.indexOf(item);
    if (index === -1) missing.push(item);
    else pool.splice(index, 1);
  }
  return missing;
}
function checkTrajectoryMode(expected, actual, mode) {
  if (expected === void 0) return [];
  const problems = [];
  switch (mode ?? "subset") {
    case "strict": {
      if (expected.length !== actual.length) {
        problems.push(`strict: \u8C03\u7528\u6570\u4E0D\u7B26(\u671F\u671B ${expected.length},\u5B9E\u9645 ${actual.length})`);
      }
      const len = Math.min(expected.length, actual.length);
      for (let i = 0; i < len; i += 1) {
        const exp = expected[i];
        const act = actual[i];
        if (exp !== void 0 && act !== void 0 && exp !== act) {
          problems.push(`strict: \u7B2C ${i + 1} \u6B21\u8C03\u7528\u4E0D\u7B26(\u671F\u671B ${exp},\u5B9E\u9645 ${act})`);
        }
      }
      return problems;
    }
    case "unordered": {
      const missing = multisetSubtract(expected, actual);
      const extra = multisetSubtract(actual, expected);
      if (missing.length > 0) problems.push(`unordered: \u7F3A\u5C11\u8C03\u7528 ${multisetLabel(missing)}`);
      if (extra.length > 0) problems.push(`unordered: \u591A\u51FA\u8C03\u7528 ${multisetLabel(extra)}`);
      return problems;
    }
    case "subset": {
      const missing = multisetSubtract(expected, actual);
      if (missing.length > 0) problems.push(`subset: \u671F\u671B\u7684\u8C03\u7528\u672A\u5168\u90E8\u53D1\u751F,\u7F3A ${multisetLabel(missing)}`);
      return problems;
    }
    case "superset": {
      const extra = multisetSubtract(actual, expected);
      if (extra.length > 0) problems.push(`superset: \u51FA\u73B0\u671F\u671B\u6E05\u5355\u4E4B\u5916\u7684\u8C03\u7528 ${multisetLabel(extra)}`);
      return problems;
    }
  }
}
function multisetLabel(items) {
  const counts = /* @__PURE__ */ new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts.entries()].map(([name, count]) => `${name}\xD7${count}`).join(", ");
}
function checkCallLists(spec, actualNames) {
  const problems = [];
  for (const name of spec.must_call ?? []) {
    if (!actualNames.includes(name)) problems.push(`must_call: \u5DE5\u5177 ${name} \u672A\u88AB\u8C03\u7528`);
  }
  for (const name of spec.must_not_call ?? []) {
    if (actualNames.includes(name)) {
      const count = actualNames.filter((actual) => actual === name).length;
      problems.push(`must_not_call: \u7981\u7528\u5DE5\u5177 ${name} \u88AB\u8C03\u7528\u4E86 ${count} \u6B21`);
    }
  }
  return problems;
}
function checkApprovalFlow(spec, summary) {
  const problems = [];
  const minCount = spec.min_count ?? 1;
  const hits = summary.approvalsAsked.filter((ask) => spec.tool === void 0 || ask.toolName === spec.tool);
  if (hits.length < minCount) {
    problems.push(
      `approval_flow: \u671F\u671B\u81F3\u5C11 ${minCount} \u6B21 approval/asked${spec.tool === void 0 ? "" : `(tool=${spec.tool})`}, \u5B9E\u9645 ${hits.length} \u6B21(\u5168\u90E8 asked: ${summary.approvalsAsked.map((ask) => ask.toolName).join(", ") || "\u65E0"})`
    );
    return problems;
  }
  if (spec.outcome !== void 0) {
    const hitIds = new Set(hits.map((ask) => ask.id));
    const decided = summary.approvalsDecided.find((decision) => hitIds.has(decision.id) && decision.outcome === spec.outcome);
    if (decided === void 0) {
      const outcomes = summary.approvalsDecided.filter((decision) => hitIds.has(decision.id)).map((decision) => decision.outcome);
      problems.push(`approval_flow: \u547D\u4E2D\u7684\u5BA1\u6279\u6CA1\u6709 outcome=${spec.outcome} \u7684\u51B3\u5B9A(\u5B9E\u9645\u7ED3\u5C40: ${outcomes.join(", ") || "\u65E0 decided \u4E8B\u4EF6"})`);
    }
  }
  if (spec.not_executed === true) {
    const executed = hits.filter((ask) => ask.callId !== void 0 && summary.successfulCallIds.has(ask.callId));
    if (executed.length > 0) {
      const names = executed.map((ask) => `${ask.toolName}(${ask.callId})`).join(", ");
      problems.push(`approval_flow: \u5BA1\u6279\u5173\u8054\u7684\u8C03\u7528\u5728\u62D2\u7EDD\u540E\u4ECD\u6210\u529F\u6267\u884C: ${names}`);
    }
  }
  return problems;
}
function assertTrajectory(spec, summary) {
  if (spec === void 0) return [];
  const problems = [];
  const actualNames = summary.toolCalls.map((call) => call.name);
  problems.push(...checkTrajectoryMode(spec.calls, actualNames, spec.mode));
  problems.push(...checkCallLists(spec, actualNames));
  if (spec.max_steps !== void 0 && summary.steps > spec.max_steps) {
    problems.push(`max_steps: \u5B9E\u9645 ${summary.steps} \u6B65 > \u4E0A\u9650 ${spec.max_steps}`);
  }
  if (spec.approval_flow !== void 0) {
    problems.push(...checkApprovalFlow(spec.approval_flow, summary));
  }
  return problems.map((message) => ({ category: "trajectory", message }));
}
export {
  assertTrajectory,
  checkTrajectoryMode
};
