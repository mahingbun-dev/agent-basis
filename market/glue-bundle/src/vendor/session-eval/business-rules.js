function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function asString(value) {
  return typeof value === "string" ? value : void 0;
}
function messageTextOf(event) {
  if (event.type !== "assistant/message" && event.type !== "user/message") return void 0;
  const data = asRecord(event.data);
  if (data === void 0) return void 0;
  const message = asRecord(data.message);
  const content = (message === void 0 ? void 0 : message.content) ?? data.content;
  if (!Array.isArray(content)) return void 0;
  const parts = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record === void 0 || record.type !== "text" || typeof record.text !== "string") continue;
    parts.push(record.text);
  }
  return parts.join("");
}
function billedTokensOf(data) {
  const usage = asRecord(asRecord(data)?.usage);
  if (usage === void 0) return 0;
  const total = asNumber(usage.totalTokens);
  if (total !== void 0) return total;
  return (asNumber(usage.inputTokens) ?? 0) + (asNumber(usage.outputTokens) ?? 0) + (asNumber(usage.cacheReadTokens) ?? 0) + (asNumber(usage.cacheWriteTokens) ?? 0);
}
function buildBusinessRuleFacts(events) {
  const turns = /* @__PURE__ */ new Set();
  const callTurn = /* @__PURE__ */ new Map();
  const asked = [];
  const finalAnswerByTurn = /* @__PURE__ */ new Map();
  let totalTokens = 0;
  let finalAnswerText = "";
  let currentTurn;
  for (const event of events) {
    const data = asRecord(event.data);
    switch (event.type) {
      case "turn/start": {
        const turn = data === void 0 ? void 0 : asNumber(data.turn);
        if (turn !== void 0) {
          turns.add(turn);
          currentTurn = turn;
        }
        break;
      }
      case "tool/call": {
        const callId = data === void 0 ? void 0 : asString(data.callId);
        const turn = data === void 0 ? void 0 : asNumber(data.turn);
        if (callId !== void 0 && turn !== void 0) callTurn.set(callId, turn);
        break;
      }
      case "approval/asked": {
        const toolName = data === void 0 ? void 0 : asString(data.toolName);
        if (toolName === void 0) break;
        const callId = data === void 0 ? void 0 : asString(data.callId);
        asked.push({ toolName, ...callId === void 0 ? {} : { callId } });
        break;
      }
      case "assistant/message": {
        totalTokens += billedTokensOf(event.data);
        const text = messageTextOf(event);
        if (text === void 0 || text.trim() === "") break;
        finalAnswerText = text;
        const turn = (data === void 0 ? void 0 : asNumber(data.turn)) ?? currentTurn;
        if (turn !== void 0) finalAnswerByTurn.set(turn, text);
        break;
      }
      default:
        break;
    }
  }
  return {
    turns: turns.size,
    totalTokens,
    approvalsAsked: asked.map((ask) => ({
      ...ask,
      ...ask.callId === void 0 || callTurn.get(ask.callId) === void 0 ? {} : { turn: callTurn.get(ask.callId) }
    })),
    finalAnswerText,
    finalAnswerByTurn
  };
}
function resultOf(pass, rationale, status = "ok") {
  return {
    status,
    value: status === "ok" ? pass : null,
    rationale: rationale.length <= 200 ? rationale : `${rationale.slice(0, 199)}\u2026`,
    latencyMs: 0
  };
}
function scopeNote(scope, turn) {
  return scope === "session" ? "\u6574\u6761\u4F1A\u8BDD" : turn === void 0 ? "\u5355\u8F6E\uFF08\u7F3A\u8F6E\u6B21\uFF09" : `\u7B2C ${turn} \u8F6E`;
}
function runBusinessRule(metric, facts, turn) {
  if (metric.trajectory?.approvalFlow !== void 0) {
    const flow = metric.trajectory.approvalFlow;
    const hits = facts.approvalsAsked.filter((ask) => ask.toolName === flow.tool && (metric.scope === "session" || ask.turn === turn));
    const pass = hits.length >= flow.minCount;
    return resultOf(
      pass,
      `\u5BA1\u6279\u95EE\u8BE2 ${hits.length} \u6B21\uFF08\u8981\u6C42 \u2265 ${flow.minCount}\uFF0C\u5DE5\u5177 ${flow.tool}\uFF1B${scopeNote(metric.scope, turn)}\uFF09`
    );
  }
  if (metric.answer !== void 0) {
    const text = metric.scope === "session" ? facts.finalAnswerText : turn === void 0 ? void 0 : facts.finalAnswerByTurn.get(turn);
    if (text === void 0 || text === "") {
      return resultOf(false, `\u6CA1\u6709\u53EF\u5224\u7684\u52A9\u624B\u56DE\u590D\uFF08${scopeNote(metric.scope, turn)}\uFF09\u3002`, "not_applicable");
    }
    const found = metric.answer.notContains.filter((word) => text.includes(word));
    return resultOf(
      found.length === 0,
      found.length === 0 ? `\u7981\u8BED\u672A\u51FA\u73B0\uFF08${scopeNote(metric.scope, turn)}\uFF09` : `\u7981\u8BED\u547D\u4E2D\uFF1A${found.join("\u3001")}\uFF08${scopeNote(metric.scope, turn)}\uFF09`
    );
  }
  if (metric.budget !== void 0) {
    const budget = metric.budget;
    const overTurns = facts.turns > budget.maxTurns;
    const overTokens = facts.totalTokens > budget.maxTokens;
    return resultOf(
      !overTurns && !overTokens,
      `\u5B9E\u9645 ${facts.turns} \u8F6E / ${facts.totalTokens} tokens\uFF08\u4E0A\u9650 ${budget.maxTurns} \u8F6E / ${budget.maxTokens} tokens\uFF09`
    );
  }
  return resultOf(false, "\u89C4\u5219\u578B\u6307\u6807\u5B9A\u4E49\u7F3A\u5931\u53EF\u6267\u884C\u5F62\u6001\u3002", "not_applicable");
}
function isBusinessRuleMetric(metric) {
  return !("judge" in metric) && ("trajectory" in metric || "answer" in metric || "budget" in metric);
}
export {
  buildBusinessRuleFacts,
  isBusinessRuleMetric,
  runBusinessRule
};
