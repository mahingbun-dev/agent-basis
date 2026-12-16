const FAILURE_CATEGORY_ORDER = ["schema", "answer", "final_state", "trajectory", "budget", "harness", "assert"];
function renderReport(result) {
  const total = result.results.length;
  const pass = result.results.filter((item) => item.status === "pass").length;
  const fail = total - pass;
  const lines = [];
  lines.push("# DSH Evals Report", "");
  lines.push(`- pack: ${result.packDir}`);
  lines.push(`- adapter: ${result.adapterId}${result.adapterId === "auto" ? "(\u9010 case:golden \u7684 adapter \u5B57\u6BB5,\u7F3A\u7701 replay)" : ""}`);
  if (result.subset !== void 0) lines.push(`- subset: ${result.subset}`);
  lines.push(`- started_at: ${result.startedAt}`);
  lines.push(`- duration: ${(result.durationMs / 1e3).toFixed(1)}s`);
  lines.push("");
  lines.push("## \u603B\u89C8", "");
  lines.push("| total | pass | fail | pass_rate |", "|---|---|---|---|");
  lines.push(`| ${total} | ${pass} | ${fail} | ${total === 0 ? "n/a" : `${(pass / total * 100).toFixed(1)}%`} |`);
  lines.push("");
  lines.push("## \u5206 tags", "");
  const tagStats = tagBreakdown(result.results);
  if (tagStats.length === 0) {
    lines.push("(\u65E0 tag)");
  } else {
    lines.push("| tag | total | pass | fail | pass_rate |", "|---|---|---|---|---|");
    for (const row of tagStats) {
      lines.push(`| ${row.tag} | ${row.total} | ${row.pass} | ${row.total - row.pass} | ${(row.pass / row.total * 100).toFixed(1)}% |`);
    }
  }
  lines.push("");
  lines.push("## \u5931\u8D25\u539F\u56E0\u5206\u7C7B", "");
  const categoryCounts = failureCategoryCounts(result);
  if (categoryCounts.length === 0) {
    lines.push("\u65E0\u5931\u8D25\u3002");
  } else {
    lines.push("| category | count |", "|---|---|");
    for (const row of categoryCounts) lines.push(`| ${row.category} | ${row.count} |`);
  }
  if (result.loadErrors.length > 0) {
    lines.push("");
    lines.push(`schema \u52A0\u8F7D\u5931\u8D25\u6587\u4EF6(\u672A\u8BA1\u5165\u7528\u4F8B): ${result.loadErrors.length} \u4E2A`);
    for (const error of result.loadErrors) lines.push(`- ${error.file}: ${error.message}`);
  }
  const scored = result.results.filter((item) => item.sessionEval !== void 0);
  const unscored = result.results.filter((item) => item.sessionEvalError !== void 0);
  if (scored.length > 0 || unscored.length > 0) {
    lines.push("");
    lines.push("## \u4F1A\u8BDD\u8BC4\u6D4B\u89C4\u5219\u5206\uFF08--session-eval\uFF09", "");
    lines.push("\u53E3\u5F84\uFF1A\u4E0E\u5728\u7EBF\u300C\u8BC4\u6D4B\u300D\u9762\u677F\u540C\u4E00\u5957\u7EAF\u51FD\u6570\uFF08\u5185\u7F6E\u786E\u5B9A\u6027\u89C4\u5219 + metrics.yaml \u4E1A\u52A1\u89C4\u5219\uFF09\u3002\u56DE\u653E\u65E0\u6A21\u578B\uFF0C\u88C1\u5224\u578B\u4E0E\u9010\u8F6E\u6761\u76EE\u8DF3\u8FC7\uFF08\u4E0B\u8868\u300C\u8DF3\u8FC7\u300D\u5217\u8BA1\u6570\uFF09\u3002");
    const versions = [...new Set(scored.map((item) => item.sessionEval?.metricsVersion ?? null))];
    if (versions.length === 1 && versions[0] !== null) lines.push(`- metrics.yaml: v${versions[0]}`);
    lines.push("");
    lines.push("| \u89C4\u5219\u7ED3\u8BBA | \u6761\u6570 |", "|---|---|");
    for (const level of ["pass", "warn", "unrated"]) {
      lines.push(`| ${level} | ${scored.filter((item) => item.sessionEval?.rules.verdict.level === level).length} |`);
    }
    if (unscored.length > 0) lines.push(`| \u672A\u8BC4\u5206 | ${unscored.length} |`);
    lines.push("");
    lines.push("| case | \u89C4\u5219\u7ED3\u8BBA | \u672A\u8FC7\u5224\u5B9A\u9879 | \u4E1A\u52A1\u89C4\u5219\u672A\u8FC7/\u603B\u8BA1 | \u8DF3\u8FC7 |", "|---|---|---|---|---|");
    for (const item of result.results) {
      if (item.sessionEval === void 0) {
        lines.push(`| ${item.caseData.id} | \u672A\u8BC4\u5206 | - | - | ${item.sessionEvalError ?? ""} |`);
        continue;
      }
      const { rules, business, skipped } = item.sessionEval;
      const failedRules = rules.metrics.filter((metric) => metric.pass === false).map((metric) => metric.key).join(", ") || "-";
      const failedBusiness = business.filter((metric) => metric.status === "ok" && metric.value === false).length;
      lines.push(`| ${item.caseData.id} | ${rules.verdict.level}\uFF08${rules.verdict.label}\uFF09 | ${failedRules} | ${failedBusiness}/${business.length} | ${skipped.length} |`);
    }
  }
  lines.push("");
  lines.push("## \u7528\u4F8B\u660E\u7EC6", "");
  lines.push("| id | adapter | status | tags | \u5931\u8D25\u5206\u7C7B |", "|---|---|---|---|---|");
  for (const item of result.results) {
    const categories = [...new Set(item.failures.map((failure) => failure.category))].join(",") || "-";
    lines.push(`| ${item.caseData.id} | ${item.adapterId} | ${item.status} | ${item.caseData.tags.join(", ") || "-"} | ${categories} |`);
  }
  lines.push("");
  const failed = result.results.filter((item) => item.status === "fail");
  if (failed.length > 0) {
    lines.push("## \u5931\u8D25\u8BE6\u60C5", "");
    for (const item of failed) {
      lines.push(`### ${item.caseData.id}`, "");
      for (const failure of item.failures) lines.push(`- [${failure.category}] ${failure.message}`);
      if (item.notes.length > 0) {
        lines.push("", "notes:");
        for (const note of item.notes) lines.push(`- ${note}`);
      }
      lines.push("");
    }
  }
  return `${lines.join("\n")}
`;
}
function tagBreakdown(results) {
  const map = /* @__PURE__ */ new Map();
  for (const item of results) {
    const tags = item.caseData.tags.length > 0 ? item.caseData.tags : ["(untagged)"];
    for (const tag of tags) {
      const stat = map.get(tag) ?? { total: 0, pass: 0 };
      stat.total += 1;
      if (item.status === "pass") stat.pass += 1;
      map.set(tag, stat);
    }
  }
  return [...map.entries()].map(([tag, stat]) => ({ tag, ...stat })).sort((a, b) => a.tag.localeCompare(b.tag));
}
function failureCategoryCounts(result) {
  const counts = /* @__PURE__ */ new Map();
  for (const item of result.results) {
    for (const category of new Set(item.failures.map((failure) => failure.category))) {
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
  }
  const order = new Map(FAILURE_CATEGORY_ORDER.map((category, index) => [category, index]));
  return [...counts.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99));
}
export {
  renderReport
};
