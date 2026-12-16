const EMPTY_BUSINESS_FILE = {
  version: 0,
  updatedAt: "",
  updatedBy: "",
  metrics: []
};
function businessYamlHeader(file) {
  return [
    "# \u672C\u6587\u4EF6\u7531\u300C\u8BBE\u7F6E \u2192 \u8BC4\u6D4B\u300D\u751F\u6210\uFF1B\u624B\u6539\u4F1A\u5728\u4E0B\u6B21\u4FDD\u5B58\u65F6\u88AB\u8986\u76D6\u3002",
    `# \u7248\u672C\uFF1Av${file.version}${file.updatedAt === "" ? "" : ` \xB7 \u66F4\u65B0\u4E8E ${file.updatedAt}`}${file.updatedBy === "" ? "" : ` \xB7 \u66F4\u65B0\u8005 ${file.updatedBy}`}`,
    "# \u6761\u76EE\u7248\u672C\u968F\u6BCF\u6B21\u4FDD\u5B58 +1\uFF1B\u505C\u7528\u5199 enabled: false\uFF0C\u4E0D\u5220\u884C\u3002"
  ].join("\n");
}
const KEY_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;
const QUOTE_TRIGGER = /[:#{}\[\],&*'"|]|^\s|\s$|^[-?]|^(true|false|null|~)$|^[-+]?\d/u;
function scalar(value) {
  if (value === "" || QUOTE_TRIGGER.test(value)) return `'${value.replace(/'/gu, "''")}'`;
  return value;
}
function numberText(value) {
  return Number.isFinite(value) ? String(value) : "0";
}
function boolText(value) {
  return value ? "true" : "false";
}
function metricLines(metric) {
  const lines = [
    "  - key: " + scalar(metric.key),
    "    name: " + scalar(metric.name),
    "    description: " + scalar(metric.description),
    "    category: " + metric.category,
    "    scope: " + metric.scope,
    "    gating: " + boolText(metric.gating),
    "    enabled: " + boolText(metric.enabled),
    "    version: " + numberText(metric.version)
  ];
  if (metric.judge !== void 0) {
    const judge = metric.judge;
    if (judge.model !== void 0) lines.push("    judge:", "      model: " + scalar(judge.model));
    else lines.push("    judge:");
    lines.push(
      "      window:",
      "        max_steps: " + numberText(judge.window.maxSteps),
      "      allow_skip: " + boolText(judge.allowSkip),
      "      pass:",
      "        min_score: " + numberText(judge.minScore),
      "      criteria:"
    );
    for (const criterion of judge.criteria) {
      lines.push(
        "        - text: " + scalar(criterion.text),
        "          weight: " + numberText(criterion.weight),
        "          critical: " + boolText(criterion.critical)
      );
    }
  }
  if (metric.trajectory?.approvalFlow !== void 0) {
    lines.push(
      "    trajectory:",
      "      approval_flow:",
      "        tool: " + scalar(metric.trajectory.approvalFlow.tool),
      "        min_count: " + numberText(metric.trajectory.approvalFlow.minCount)
    );
  }
  if (metric.answer !== void 0) {
    lines.push("    answer:", "      not_contains:");
    for (const word of metric.answer.notContains) lines.push("        - " + scalar(word));
  }
  if (metric.budget !== void 0) {
    lines.push(
      "    budget:",
      "      max_turns: " + numberText(metric.budget.maxTurns),
      "      max_tokens: " + numberText(metric.budget.maxTokens)
    );
  }
  return lines;
}
function serializeBusinessMetrics(file) {
  const lines = [
    businessYamlHeader(file),
    "version: " + numberText(file.version),
    "updated_at: " + scalar(file.updatedAt),
    "updated_by: " + scalar(file.updatedBy),
    "metrics:"
  ];
  if (file.metrics.length === 0) lines.push("  []");
  for (const metric of file.metrics) lines.push(...metricLines(metric));
  return `${lines.join("\n")}
`;
}
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function textField(record, key, label, max, required) {
  const value = record[key];
  if (value === void 0) return required ? { error: `${label}\u4E0D\u80FD\u4E3A\u7A7A\u3002` } : "";
  if (typeof value !== "string") return { error: `${label}\u5FC5\u987B\u662F\u6587\u672C\u3002` };
  const trimmed = value.trim();
  if (required && trimmed === "") return { error: `${label}\u4E0D\u80FD\u4E3A\u7A7A\u3002` };
  if (trimmed.length > max) return { error: `${label}\u4E0D\u80FD\u8D85\u8FC7 ${max} \u5B57\u3002` };
  return trimmed;
}
function isError(value) {
  return typeof value === "object";
}
function validateJudge(raw) {
  const record = asRecord(raw);
  if (record === void 0) return { ok: false, error: "judge \u5FC5\u987B\u662F\u5BF9\u8C61\u3002" };
  const modelRaw = record.model;
  if (modelRaw !== void 0 && (typeof modelRaw !== "string" || modelRaw.trim() === "")) {
    return { ok: false, error: "judge.model \u5FC5\u987B\u662F\u975E\u7A7A\u6587\u672C\u3002" };
  }
  const window = asRecord(record.window);
  const maxSteps = window?.max_steps;
  if (typeof maxSteps !== "number" || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) {
    return { ok: false, error: "judge.window.max_steps \u5FC5\u987B\u662F 1 \u5230 50 \u7684\u6574\u6570\uFF08\u8F6E\uFF09\u3002" };
  }
  const allowSkip = record.allow_skip;
  if (typeof allowSkip !== "boolean") return { ok: false, error: "judge.allow_skip \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002" };
  const pass = asRecord(record.pass);
  const minScore = pass?.min_score;
  if (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    return { ok: false, error: "judge.pass.min_score \u5FC5\u987B\u5728 0 \u5230 1 \u4E4B\u95F4\u3002" };
  }
  const criteriaRaw = record.criteria;
  if (!Array.isArray(criteriaRaw) || criteriaRaw.length === 0) {
    return { ok: false, error: "judge.criteria \u81F3\u5C11\u9700\u8981\u4E00\u6761\u5224\u5B9A\u6761\u4EF6\u3002" };
  }
  const criteria = [];
  let positiveWeight = 0;
  for (const [index, rawCriterion] of criteriaRaw.entries()) {
    const criterion = asRecord(rawCriterion);
    const position = `\u7B2C ${index + 1} \u6761\u5224\u5B9A\u6761\u4EF6`;
    if (criterion === void 0) return { ok: false, error: `${position}\u5FC5\u987B\u662F\u5BF9\u8C61\u3002` };
    const text = criterion.text;
    if (typeof text !== "string" || text.trim() === "") return { ok: false, error: `${position}\u7684\u5185\u5BB9\u4E0D\u80FD\u4E3A\u7A7A\u3002` };
    if (text.trim().length > 200) return { ok: false, error: `${position}\u4E0D\u80FD\u8D85\u8FC7 200 \u5B57\u3002` };
    const weight = criterion.weight;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight === 0 || weight < -5 || weight > 5) {
      return { ok: false, error: `${position}\u7684\u6743\u91CD\u5FC5\u987B\u662F -5 \u5230 5 \u4E4B\u95F4\u7684\u975E\u96F6\u6570\u3002` };
    }
    const critical = criterion.critical;
    if (typeof critical !== "boolean") return { ok: false, error: `${position}\u7684 critical \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002` };
    if (weight > 0) positiveWeight += weight;
    criteria.push({ text: text.trim(), weight, critical });
  }
  if (positiveWeight === 0) return { ok: false, error: "\u5224\u5B9A\u6761\u4EF6\u81F3\u5C11\u9700\u8981\u4E00\u6761\u6B63\u6743\u91CD\uFF08\u5426\u5219\u7B97\u4E0D\u51FA\u5F97\u5206\uFF09\u3002" };
  return {
    ok: true,
    judge: {
      ...modelRaw === void 0 ? {} : { model: modelRaw.trim() },
      window: { maxSteps },
      allowSkip,
      minScore,
      criteria
    }
  };
}
function validateBusinessMetric(input, options = {}) {
  const record = asRecord(input);
  if (record === void 0) return { ok: false, error: "\u6307\u6807\u5FC5\u987B\u662F\u5BF9\u8C61\u3002" };
  const keyRaw = record.key;
  if (typeof keyRaw !== "string" || !KEY_PATTERN.test(keyRaw)) {
    return { ok: false, error: "\u6807\u8BC6\u5FC5\u987B\u5339\u914D ^[a-z0-9][a-z0-9-]{1,39}$\uFF08\u5C0F\u5199\u5B57\u6BCD/\u6570\u5B57/\u8FDE\u5B57\u7B26\uFF0C2\u201340 \u4F4D\uFF09\u3002" };
  }
  if (options.existing !== void 0 && options.existing.key !== keyRaw) {
    return { ok: false, error: "\u5DF2\u4FDD\u5B58\u6307\u6807\u7684\u6807\u8BC6\u4E0D\u53EF\u4FEE\u6539\u3002" };
  }
  const name = textField(record, "name", "\u540D\u79F0", 20, true);
  if (isError(name)) return { ok: false, error: name.error };
  const description = textField(record, "description", "\u8BF4\u660E", 120, false);
  if (isError(description)) return { ok: false, error: description.error };
  const category = record.category;
  if (category !== "outcome" && category !== "process") return { ok: false, error: "\u7C7B\u522B\u53EA\u80FD\u662F outcome \u6216 process\u3002" };
  const scope = record.scope;
  if (scope !== "session" && scope !== "turn") return { ok: false, error: "\u8303\u56F4\u53EA\u80FD\u662F session \u6216 turn\u3002" };
  const gating = record.gating;
  if (gating !== void 0 && typeof gating !== "boolean") return { ok: false, error: "gating \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002" };
  const enabled = record.enabled;
  if (enabled !== void 0 && typeof enabled !== "boolean") return { ok: false, error: "enabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002" };
  const hasJudge = record.judge !== void 0;
  const ruleForms = ["trajectory", "answer", "budget"].filter((field) => record[field] !== void 0);
  if (hasJudge && ruleForms.length > 0) return { ok: false, error: "judge \u4E0E\u786E\u5B9A\u6027\u89C4\u5219\u4E0D\u80FD\u540C\u65F6\u51FA\u73B0\u3002" };
  if (!hasJudge && ruleForms.length !== 1) {
    return { ok: false, error: "\u5FC5\u987B\u4E14\u53EA\u80FD\u9009\u62E9\u4E00\u79CD\u5224\u5B9A\u65B9\u5F0F\uFF08judge / trajectory / answer / budget\uFF09\u3002" };
  }
  const judge = hasJudge ? validateJudge(record.judge) : void 0;
  if (judge !== void 0 && !judge.ok) return { ok: false, error: judge.error };
  let trajectory;
  if (record.trajectory !== void 0) {
    const flow = asRecord(asRecord(record.trajectory)?.approval_flow);
    const tool = flow?.tool;
    const minCount = flow?.min_count;
    if (typeof tool !== "string" || tool.trim() === "") return { ok: false, error: "trajectory.approval_flow.tool \u4E0D\u80FD\u4E3A\u7A7A\u3002" };
    if (typeof minCount !== "number" || !Number.isInteger(minCount) || minCount < 1) {
      return { ok: false, error: "trajectory.approval_flow.min_count \u5FC5\u987B\u662F\u6B63\u6574\u6570\u3002" };
    }
    trajectory = { approvalFlow: { tool: tool.trim(), minCount } };
  }
  let answer;
  if (record.answer !== void 0) {
    const words = asRecord(record.answer)?.not_contains;
    if (!Array.isArray(words) || words.length === 0 || words.some((word) => typeof word !== "string" || word.trim() === "")) {
      return { ok: false, error: "answer.not_contains \u81F3\u5C11\u9700\u8981\u4E00\u4E2A\u975E\u7A7A\u8BCD\u6761\u3002" };
    }
    answer = { notContains: words.map((word) => String(word).trim()) };
  }
  let budget;
  if (record.budget !== void 0) {
    if (scope !== "session") return { ok: false, error: "budget \u53EA\u652F\u6301\u6574\u6761\u4F1A\u8BDD\u8303\u56F4\uFF08scope \u5FC5\u987B\u662F session\uFF09\u3002" };
    const raw = asRecord(record.budget);
    const maxTurns = raw?.max_turns;
    const maxTokens = raw?.max_tokens;
    if (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1) {
      return { ok: false, error: "budget.max_turns \u5FC5\u987B\u662F\u6B63\u6574\u6570\u3002" };
    }
    if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1) {
      return { ok: false, error: "budget.max_tokens \u5FC5\u987B\u662F\u6B63\u6574\u6570\u3002" };
    }
    budget = { maxTurns, maxTokens };
  }
  const version = options.version ?? (options.existing === void 0 ? 1 : options.existing.version + 1);
  return {
    ok: true,
    metric: {
      key: keyRaw,
      name,
      description,
      category,
      scope,
      gating: gating ?? false,
      enabled: enabled ?? true,
      version,
      ...judge === void 0 ? {} : { judge: judge.judge },
      ...trajectory === void 0 ? {} : { trajectory },
      ...answer === void 0 ? {} : { answer },
      ...budget === void 0 ? {} : { budget }
    }
  };
}
function businessKindOf(metric) {
  return metric.judge !== void 0 ? "judge" : "rule";
}
function businessFormOf(metric) {
  if (metric.judge !== void 0) return "judge";
  if (metric.trajectory !== void 0) return "approval";
  if (metric.answer !== void 0) return "answer";
  if (metric.budget !== void 0) return "budget";
  return "unknown";
}
function metricInputOf(metric) {
  const input = {
    key: metric.key,
    name: metric.name,
    description: metric.description,
    category: metric.category,
    scope: metric.scope,
    gating: metric.gating,
    enabled: metric.enabled
  };
  if (metric.judge !== void 0) {
    input.judge = {
      ...metric.judge.model === void 0 ? {} : { model: metric.judge.model },
      window: { max_steps: metric.judge.window.maxSteps },
      allow_skip: metric.judge.allowSkip,
      pass: { min_score: metric.judge.minScore },
      criteria: metric.judge.criteria.map((criterion) => ({ ...criterion }))
    };
  }
  if (metric.trajectory?.approvalFlow !== void 0) {
    input.trajectory = {
      approval_flow: { tool: metric.trajectory.approvalFlow.tool, min_count: metric.trajectory.approvalFlow.minCount }
    };
  }
  if (metric.answer !== void 0) input.answer = { not_contains: [...metric.answer.notContains] };
  if (metric.budget !== void 0) input.budget = { max_turns: metric.budget.maxTurns, max_tokens: metric.budget.maxTokens };
  return input;
}
export {
  EMPTY_BUSINESS_FILE,
  businessFormOf,
  businessKindOf,
  businessYamlHeader,
  metricInputOf,
  serializeBusinessMetrics,
  validateBusinessMetric
};
