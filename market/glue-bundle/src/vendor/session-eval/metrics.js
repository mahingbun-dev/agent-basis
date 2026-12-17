import { estimateCostUsd, lookupPrice } from "../observe/index.js";
import { formatCost } from "./format.js";
import { ISSUE_LIMIT } from "./types.js";
import { ISSUE_LIMIT as ISSUE_LIMIT2, ISSUE_OVERFLOW_NOTE } from "./types.js";
function percent(numerator, denominator) {
  return Math.round(numerator / denominator * 1e3) / 10;
}
function fixed1(value) {
  return value.toFixed(1);
}
function countMetric(input) {
  const status = input.status ?? "ok";
  return {
    key: input.key,
    name: input.name,
    category: "process",
    source: "rule",
    status,
    value: status === "ok" ? input.value : null,
    display: status === "ok" ? `${input.value} ${input.unit}`.trim() : "\u4E0D\u9002\u7528",
    direction: "lower",
    pass: status === "ok" && input.passWhenZero ? input.value === 0 : null,
    ...input.detail === void 0 ? {} : { detail: input.detail }
  };
}
function evaluateRules(input) {
  const { aggregate, trajectory } = input;
  const calls = trajectory.calls;
  const failedCalls = calls.filter((call) => call.failed);
  const invalidArgs = calls.filter((call) => !call.argsValid);
  const unknownCalls = calls.filter((call) => call.knownTool === false);
  const repeated = calls.filter((call) => call.repeatOf !== void 0);
  const errorTurns = aggregate.turnEnd.error ?? 0;
  const abortedTurns = aggregate.turnEnd.aborted ?? 0;
  const maxTokenTurns = aggregate.turnEnd["max-tokens"] ?? 0;
  const durations = trajectory.turns.map((turn) => turn.durationMs).filter((value) => value !== null);
  const averageDuration = durations.length === 0 ? null : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length);
  const metrics = [
    {
      key: "process.turns",
      name: "\u8F6E\u6570",
      category: "process",
      source: "rule",
      status: "ok",
      value: aggregate.turns,
      display: `${aggregate.turns} \u8F6E`,
      direction: "lower",
      pass: null
    },
    {
      key: "process.steps",
      name: "\u6B65\u6570",
      category: "process",
      source: "rule",
      status: "ok",
      value: aggregate.steps,
      display: `${aggregate.steps} \u6B65`,
      direction: "lower",
      pass: null,
      detail: "\u4E00\u6B65 = \u4E00\u6B21\u6A21\u578B\u8C03\u7528\u53CA\u5176\u8BF7\u6C42\u7684\u5DE5\u5177\u6267\u884C;dsh-evals \u7684 budget.max_turns \u6309\u8F6E\u8BA1,\u4E0D\u6309\u6B65\u8BA1\u3002"
    },
    countMetric({
      key: "process.tool_calls",
      name: "\u5DE5\u5177\u8C03\u7528",
      value: calls.length,
      unit: "\u6B21",
      passWhenZero: false,
      detail: calls.length === 0 ? "\u672C\u4F1A\u8BDD\u5C1A\u672A\u53D1\u8D77\u5DE5\u5177\u8C03\u7528\u3002" : void 0
    }),
    {
      key: "process.tool_success_rate",
      name: "\u5DE5\u5177\u6210\u529F\u7387",
      category: "process",
      source: "rule",
      status: calls.length === 0 ? "not_applicable" : "ok",
      value: calls.length === 0 ? null : percent(calls.length - failedCalls.length, calls.length),
      display: calls.length === 0 ? "\u4E0D\u9002\u7528" : `${fixed1(percent(calls.length - failedCalls.length, calls.length))}%`,
      direction: "higher",
      pass: null,
      detail: "\u5931\u8D25\u53E3\u5F84:\u7ED3\u679C message.isError \u6216\u643A\u5E26 error \u5B57\u6BB5(\u88AB\u62D2\u8C03\u7528\u540C\u6837\u5148\u8BB0 tool/call,\u6309 callId \u5224)\u3002"
    },
    countMetric({
      key: "process.tool_failures",
      name: "\u5DE5\u5177\u5931\u8D25",
      value: failedCalls.length,
      unit: "\u6B21",
      passWhenZero: true
    }),
    {
      key: "process.arg_valid_rate",
      name: "\u53C2\u6570\u5408\u6CD5\u7387",
      category: "process",
      source: "rule",
      status: calls.length === 0 ? "not_applicable" : "ok",
      value: calls.length === 0 ? null : percent(calls.length - invalidArgs.length, calls.length),
      display: calls.length === 0 ? "\u4E0D\u9002\u7528" : `${fixed1(percent(calls.length - invalidArgs.length, calls.length))}%`,
      direction: "higher",
      pass: null,
      detail: "\u5408\u6CD5 = \u6A21\u578B\u4EA7\u51FA\u7684 arguments \u662F\u53EF\u89E3\u6790\u7684 JSON \u5BF9\u8C61;\u4E0D\u6821\u9A8C\u5DE5\u5177 schema(\u9700\u8981\u5DE5\u5177\u5B9A\u4E49\u9762\u7684\u9010\u7248\u672C\u6BD4\u5BF9,P1)\u3002"
    },
    {
      key: "process.invalid_args",
      name: "\u53C2\u6570\u4E0D\u53EF\u89E3\u6790",
      category: "process",
      source: "rule",
      status: calls.length === 0 ? "not_applicable" : "ok",
      value: calls.length === 0 ? null : invalidArgs.length,
      display: calls.length === 0 ? "\u4E0D\u9002\u7528" : `${invalidArgs.length} \u6B21`,
      direction: "lower",
      pass: calls.length === 0 ? null : invalidArgs.length === 0
    },
    {
      key: "process.unknown_tool_calls",
      name: "\u672A\u77E5\u5DE5\u5177\u8C03\u7528",
      category: "process",
      source: "rule",
      status: trajectory.knownTools.length === 0 ? "not_applicable" : "ok",
      value: trajectory.knownTools.length === 0 ? null : unknownCalls.length,
      display: trajectory.knownTools.length === 0 ? "\u4E0D\u9002\u7528" : `${unknownCalls.length} \u6B21`,
      direction: "lower",
      pass: trajectory.knownTools.length === 0 ? null : unknownCalls.length === 0,
      detail: trajectory.knownTools.length === 0 ? "\u4F1A\u8BDD\u65E5\u5FD7\u91CC\u6CA1\u6709 request/header \u7684\u5DE5\u5177\u6E05\u5355,\u65E0\u6CD5\u5224\u5B9A\u8C03\u7528\u540D\u662F\u5426\u5408\u6CD5(\u4E0D\u4F2A\u62A5)\u3002" : "\u6E05\u5355\u6765\u6E90:request/header.header.tools \u7684\u5E76\u96C6(\u6BCF\u6B65\u88C5\u914D\u9762)\u3002"
    },
    countMetric({
      key: "process.repeat_calls",
      name: "\u91CD\u590D\u8C03\u7528",
      value: repeated.length,
      unit: "\u6B21",
      passWhenZero: true,
      detail: "\u540C\u540D + \u540C\u53C2\u6570(\u53BB\u9996\u5C3E\u7A7A\u767D)\u5728\u4F1A\u8BDD\u5185\u7B2C\u4E8C\u6B21\u53CA\u4EE5\u540E\u51FA\u73B0\u5373\u8BA1\u4E00\u6B21;\u7528\u4E8E\u53D1\u73B0\u539F\u5730\u6253\u8F6C,\u4E0D\u7B49\u4E8E\u9519\u8BEF\u3002"
    }),
    {
      key: "process.approval_denied",
      name: "\u5BA1\u6279\u62D2\u7EDD",
      category: "process",
      source: "rule",
      status: "ok",
      value: trajectory.approvals.denied,
      display: `${trajectory.approvals.denied} \u6B21`,
      direction: "lower",
      pass: trajectory.approvals.denied === 0,
      detail: `\u5DF2\u95EE ${trajectory.approvals.asked} \u6B21 / \u5DF2\u51B3 ${trajectory.approvals.decided} \u6B21;\u975E\u653E\u884C\u7ED3\u5C40(rejected/cancelled/unavailable)\u8BA1\u5165\u62D2\u7EDD\u3002`
    },
    {
      key: "process.error_turns",
      name: "\u5F02\u5E38\u7ED3\u675F\u8F6E",
      category: "process",
      source: "rule",
      status: "ok",
      value: errorTurns + abortedTurns + maxTokenTurns,
      display: `${errorTurns + abortedTurns + maxTokenTurns} \u8F6E`,
      direction: "lower",
      pass: errorTurns + abortedTurns + maxTokenTurns === 0,
      detail: `\u9519\u8BEF ${errorTurns} / \u4E2D\u6B62 ${abortedTurns} / \u89E6\u9876 ${maxTokenTurns}\u3002\u4E2D\u6B62\u5E38\u7531\u7528\u6237\u4E3B\u52A8\u53D6\u6D88,\u4E0D\u5FC5\u7136\u4EE3\u8868\u7F3A\u9677\u3002`
    },
    {
      key: "process.turn_latency",
      name: "\u8F6E\u8017\u65F6(\u5747\u503C)",
      category: "process",
      source: "rule",
      status: averageDuration === null ? "not_applicable" : "ok",
      value: averageDuration,
      display: averageDuration === null ? "\u4E0D\u9002\u7528" : `${(averageDuration / 1e3).toFixed(1)} \u79D2`,
      direction: "lower",
      pass: null,
      detail: averageDuration === null ? "\u4E8B\u4EF6\u6D41\u6CA1\u6709\u65F6\u95F4\u6233(\u6216\u6CA1\u6709\u5DF2\u7ED3\u675F\u7684\u8F6E),\u65E0\u6CD5\u8BA1\u7B97\u3002" : `\u6837\u672C ${durations.length} \u8F6E;\u8017\u65F6 = turn/end.time \u2212 turn/start.time\u3002`
    },
    {
      key: "process.tokens",
      name: "\u8BA1\u8D39 token",
      category: "process",
      source: "rule",
      status: "ok",
      value: aggregate.tokens.billed,
      display: `${aggregate.tokens.billed.toLocaleString("zh-CN")} tokens`,
      direction: "lower",
      pass: null,
      detail: `\u4E92\u65A5\u56DB\u6876:\u672A\u7F13\u5B58\u8F93\u5165 ${aggregate.tokens.input} / \u7F13\u5B58\u8BFB ${aggregate.tokens.cacheRead} / \u7F13\u5B58\u5199 ${aggregate.tokens.cacheWrite} / \u8F93\u51FA ${aggregate.tokens.output}(reasoning \u5DF2\u542B\u5728\u8F93\u51FA\u5185)\u3002`
    }
  ];
  const cost = costOfRoutes(aggregate);
  metrics.push({
    key: "process.cost_usd",
    name: "\u6210\u672C\u4F30\u7B97",
    category: "process",
    source: "rule",
    status: cost.costUsd === null ? "not_applicable" : "ok",
    value: cost.costUsd,
    display: cost.costUsd === null ? "\u4E0D\u9002\u7528" : formatCost(cost.costUsd),
    direction: "lower",
    pass: null,
    detail: cost.costUsd === null ? "\u4EF7\u683C\u8868\u672A\u547D\u4E2D\u672C\u4F1A\u8BDD\u7684 provider/model,\u6309 0 \u8BA1\u4F1A\u8BEF\u5BFC,\u6545\u4E0D\u4E0A\u62A5\u3002" : `\u6309 observe DEFAULT_PRICING \u4F30\u7B97(\u975E\u8D26\u5355);\u672A\u8BA1\u4EF7 token ${cost.unpricedBilledTokens}\u3002`
  });
  metrics.push({
    key: "process.cache_hit_rate",
    name: "\u7F13\u5B58\u547D\u4E2D\u7387",
    category: "process",
    source: "rule",
    status: aggregate.cacheHitRate === null ? "not_applicable" : "ok",
    value: aggregate.cacheHitRate === null ? null : percent(aggregate.cacheHitRate, 1),
    display: aggregate.cacheHitRate === null ? "\u4E0D\u9002\u7528" : `${fixed1(percent(aggregate.cacheHitRate, 1))}%`,
    direction: "higher",
    pass: null,
    detail: aggregate.cacheHitRate === null ? "\u6CA1\u6709\u4EFB\u4F55\u4E00\u6B21\u6A21\u578B\u8C03\u7528\u62A5\u544A\u7F13\u5B58\u6876(\u5C0F\u4F1A\u8BDD\u5E38\u89C1),\u4E0D\u4F2A\u62A5 0%\u3002" : "\u53E3\u5F84 = cacheRead / (input + cacheRead + cacheWrite),\u4E0E observe \u5B8C\u5168\u540C\u5F0F\u3002"
  });
  const issues = buildIssues(trajectory);
  const failures = metrics.filter((metric) => metric.pass === false);
  const verdict = buildVerdict(failures, trajectory);
  const pending = [
    "\u7ED3\u679C\u7C7B\u6307\u6807(\u4EFB\u52A1\u5B8C\u6210\u3001\u7EA6\u675F\u6EE1\u8DB3\u3001\u4E1A\u52A1 rubric)\u7531\u88C1\u5224\u5C42\u5F02\u6B65\u4EA7\u51FA\uFF0C\u4E0D\u5728\u89C4\u5219\u5FEB\u7167\u91CC\uFF1B\u89C1\u88C1\u5224\u533A\u3002",
    "\u901A\u8FC7\u7EBF\u9608\u503C\u9700\u8981\u6821\u51C6\u540E\u624D\u80FD\u7528\u4E8E\u95E8\u7981(\u6821\u51C6\u9762\u5F85\u5EFA);\u5F53\u524D\u6BD4\u7387\u7C7B\u53EA\u8BA1\u91CF\u3002",
    "pass^k \u4E00\u81F4\u6027\u9700\u8981\u91CD\u8DD1\u540C\u4E00\u4EFB\u52A1,\u4E0D\u5728\u7EBF\u505A(\u7B2C\u4E8C\u8F68 dsh-evals / ai-evo \u7684\u804C\u8D23)\u3002"
  ];
  return { metrics, issues, verdict, pending, costUsd: cost.costUsd };
}
function costOfRoutes(aggregate) {
  let costUsd = 0;
  let priced = false;
  for (const route of aggregate.routes) {
    if (!route.priced) continue;
    const price = lookupPrice(route);
    if (price === void 0) continue;
    costUsd += estimateCostUsd({
      inputTokens: route.tokens.input,
      outputTokens: route.tokens.output,
      cacheReadTokens: route.tokens.cacheRead,
      cacheWriteTokens: route.tokens.cacheWrite
    }, price);
    priced = true;
  }
  return {
    costUsd: priced ? Math.round(costUsd * 1e6) / 1e6 : null,
    unpricedBilledTokens: aggregate.unpricedBilledTokens
  };
}
function buildIssues(trajectory) {
  const issues = [];
  for (const call of trajectory.calls) {
    const where = { turn: call.turn, step: call.step };
    if (call.failed) {
      issues.push({
        turn: call.turn,
        kind: "tool_error",
        title: `\u7B2C ${call.turn} \u8F6E \xB7 ${call.name} \u8C03\u7528\u5931\u8D25`,
        detail: `step ${where.step}${call.errorCode === void 0 ? "" : ` \xB7 ${call.errorCode}`}`
      });
    }
    if (call.knownTool === false) {
      issues.push({
        turn: call.turn,
        kind: "tool_unknown",
        title: `\u7B2C ${call.turn} \u8F6E \xB7 \u8C03\u7528\u4E86\u4E0D\u5728\u5DE5\u5177\u9762\u6E05\u5355\u91CC\u7684\u5DE5\u5177 ${call.name}`,
        detail: `step ${where.step};\u6E05\u5355\u6765\u81EA request/header.header.tools\u3002`
      });
    }
    if (!call.argsValid) {
      issues.push({
        turn: call.turn,
        kind: "arg_invalid",
        title: `\u7B2C ${call.turn} \u8F6E \xB7 ${call.name} \u7684\u53C2\u6570\u4E0D\u662F\u5408\u6CD5 JSON \u5BF9\u8C61`,
        detail: `step ${where.step};\u539F\u59CB\u53C2\u6570\u524D 80 \u5B57:${call.arguments.slice(0, 80)}`
      });
    }
    if (call.repeatOf !== void 0) {
      issues.push({
        turn: call.turn,
        kind: "repeat",
        title: `\u7B2C ${call.turn} \u8F6E \xB7 ${call.name} \u91CD\u590D\u4E86\u7B2C ${call.repeatOf.turn} \u8F6E\u7684\u540C\u4E00\u8C03\u7528`,
        detail: "\u540C\u540D + \u540C\u53C2\u6570;\u82E5\u539F\u8C03\u7528\u662F\u5931\u8D25\u7684,\u91CD\u590D\u901A\u5E38\u662F\u91CD\u8BD5\u800C\u975E\u539F\u5730\u6253\u8F6C,\u9700\u7ED3\u5408\u5931\u8D25\u9879\u770B\u3002"
      });
    }
  }
  for (const turn of trajectory.turns) {
    if (turn.endReason !== "error") continue;
    issues.push({
      turn: turn.turn,
      kind: "turn_error",
      title: `\u7B2C ${turn.turn} \u8F6E\u5F02\u5E38\u7ED3\u675F`,
      detail: "turn/end.reason.kind = error;\u5931\u8D25\u8EAB\u4EFD\u89C1\u4F1A\u8BDD\u65E5\u5FD7\u7684 error \u4E8B\u4EF6\u3002"
    });
  }
  for (const toolName of trajectory.approvals.deniedToolNames) {
    issues.push({
      turn: 0,
      kind: "approval_denied",
      title: `\u5DE5\u5177 ${toolName} \u7684\u5BA1\u6279\u672A\u653E\u884C`,
      detail: "\u5BA1\u6279\u7ED3\u5C40\u975E allowed-once(rejected/cancelled/unavailable);\u8F6E\u6B21\u6309\u8C03\u7528\u914D\u5BF9\u53EF\u5F97,\u5F53\u524D\u672A\u5728\u5BA1\u6279\u4E8B\u4EF6\u4E0A\u643A\u5E26\u3002"
    });
  }
  if (trajectory.approvals.denied > trajectory.approvals.deniedToolNames.length) {
    issues.push({
      turn: 0,
      kind: "approval_denied",
      title: `\u53E6\u6709 ${trajectory.approvals.denied - trajectory.approvals.deniedToolNames.length} \u6B21\u5BA1\u6279\u672A\u653E\u884C`,
      detail: "\u5BA1\u6279\u4E8B\u4EF6\u672A\u643A\u5E26\u5DE5\u5177\u540D\u65F6\u53EA\u8BA1\u6570,\u4E0D\u81C6\u6D4B\u5F52\u5C5E\u3002"
    });
  }
  const sorted = issues.map((issue, index) => ({ issue, index })).sort((left, right) => {
    const leftTurn = left.issue.turn === 0 ? Number.MAX_SAFE_INTEGER : left.issue.turn;
    const rightTurn = right.issue.turn === 0 ? Number.MAX_SAFE_INTEGER : right.issue.turn;
    return leftTurn === rightTurn ? left.index - right.index : leftTurn - rightTurn;
  }).map((entry) => entry.issue);
  return sorted.slice(0, ISSUE_LIMIT);
}
function buildVerdict(failures, trajectory) {
  if (trajectory.window.events === 0) {
    return { level: "unrated", label: "\u672A\u8BC4\uFF1A\u4F1A\u8BDD\u5C1A\u65E0\u5185\u5BB9", reasons: ["\u5F53\u524D\u4F1A\u8BDD\u8FD8\u6CA1\u6709\u53EF\u6295\u5F71\u7684\u4E8B\u4EF6\u3002"] };
  }
  if (failures.length === 0) {
    return {
      level: "pass",
      label: "\u786E\u5B9A\u6027\u68C0\u67E5\u901A\u8FC7\uFF08\u7ED3\u679C\u7C7B\u672A\u8BC4\uFF09",
      reasons: [
        "\u96F6\u6A21\u578B\u6210\u672C\u89C4\u5219\u9879\u5168\u90E8\u65E0\u5F02\u5E38\u3002",
        "\u4EFB\u52A1\u5B8C\u6210\u4E0E\u4E1A\u52A1 rubric \u9700\u8981\u88C1\u5224\u6A21\u578B\uFF0CP1 \u4E4B\u524D\u4E0D\u5E76\u5165\u7ED3\u8BBA\u3002"
      ]
    };
  }
  return {
    level: "warn",
    label: `\u786E\u5B9A\u6027\u68C0\u67E5\uFF1A${failures.length} \u9879\u5F02\u5E38\uFF08\u7ED3\u679C\u7C7B\u672A\u8BC4\uFF09`,
    reasons: failures.map((metric) => `${metric.name}: ${metric.display}`)
  };
}
const RULE_METRIC_KEYS = [
  "process.turns",
  "process.steps",
  "process.tool_calls",
  "process.tool_success_rate",
  "process.tool_failures",
  "process.arg_valid_rate",
  "process.invalid_args",
  "process.unknown_tool_calls",
  "process.repeat_calls",
  "process.approval_denied",
  "process.error_turns",
  "process.turn_latency",
  "process.tokens",
  "process.cost_usd",
  "process.cache_hit_rate"
];
export {
  ISSUE_LIMIT2 as ISSUE_LIMIT,
  ISSUE_OVERFLOW_NOTE,
  RULE_METRIC_KEYS,
  evaluateRules
};
