function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function asString(value) {
  return typeof value === "string" ? value : void 0;
}
function toolCallOf(event) {
  if (event.type !== "tool/call") return void 0;
  const data = asRecord(event.data);
  if (data === void 0) return void 0;
  const turn = asNumber(data.turn);
  const step = asNumber(data.step);
  const callId = asString(data.callId);
  const name = asString(data.name);
  const args = asString(data.arguments);
  if (turn === void 0 || step === void 0 || callId === void 0 || name === void 0 || args === void 0) {
    return void 0;
  }
  return { turn, step, callId, name, arguments: args };
}
function approvalAskedOf(event) {
  if (event.type !== "approval/asked") return void 0;
  const data = asRecord(event.data);
  if (data === void 0) return void 0;
  const id = asString(data.id);
  const toolName = asString(data.toolName);
  if (id === void 0 || toolName === void 0) return void 0;
  const callId = asString(data.callId);
  return { id, toolName, ...callId === void 0 ? {} : { callId } };
}
const APPROVAL_OUTCOMES = ["allowed-once", "rejected", "cancelled", "unavailable"];
function approvalDecidedOf(event) {
  if (event.type !== "approval/decided") return void 0;
  const data = asRecord(event.data);
  if (data === void 0) return void 0;
  const id = asString(data.id);
  const outcome = asString(data.outcome);
  if (id === void 0 || outcome === void 0 || !APPROVAL_OUTCOMES.includes(outcome)) return void 0;
  return { id, outcome };
}
function usageOf(event) {
  if (event.type !== "assistant/message") return void 0;
  const data = asRecord(event.data);
  const usage = data === void 0 ? void 0 : asRecord(data.usage);
  if (usage === void 0) return void 0;
  const inputTokens = asNumber(usage.inputTokens);
  const outputTokens = asNumber(usage.outputTokens);
  if (inputTokens === void 0 || outputTokens === void 0) return void 0;
  const totalTokens = asNumber(usage.totalTokens);
  const cacheReadTokens = asNumber(usage.cacheReadTokens);
  const cacheWriteTokens = asNumber(usage.cacheWriteTokens);
  const reasoningTokens = asNumber(usage.reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    ...totalTokens === void 0 ? {} : { totalTokens },
    ...cacheReadTokens === void 0 ? {} : { cacheReadTokens },
    ...cacheWriteTokens === void 0 ? {} : { cacheWriteTokens },
    ...reasoningTokens === void 0 ? {} : { reasoningTokens }
  };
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
    if (record === void 0) continue;
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("");
}
function summarize(events) {
  const turnSeen = /* @__PURE__ */ new Set();
  const stepSeen = /* @__PURE__ */ new Set();
  const toolCalls = [];
  const asked = [];
  const decided = [];
  const successfulCallIds = /* @__PURE__ */ new Set();
  let totalTokens = 0;
  let finalAnswerText = "";
  for (const event of events) {
    switch (event.type) {
      case "turn/start": {
        const data = asRecord(event.data);
        const turn = data === void 0 ? void 0 : asNumber(data.turn);
        if (turn !== void 0) turnSeen.add(turn);
        break;
      }
      case "step/start": {
        const data = asRecord(event.data);
        const turn = data === void 0 ? void 0 : asNumber(data.turn);
        const step = data === void 0 ? void 0 : asNumber(data.step);
        if (turn !== void 0 && step !== void 0) stepSeen.add(`${turn}:${step}`);
        break;
      }
      case "tool/call": {
        const call = toolCallOf(event);
        if (call !== void 0) toolCalls.push(call);
        break;
      }
      case "tool/result": {
        const callId = successfulCallIdOf(event);
        if (callId !== void 0) successfulCallIds.add(callId);
        break;
      }
      case "approval/asked": {
        const ask = approvalAskedOf(event);
        if (ask !== void 0) asked.push(ask);
        break;
      }
      case "approval/decided": {
        const decision = approvalDecidedOf(event);
        if (decision !== void 0) decided.push(decision);
        break;
      }
      case "assistant/message": {
        const usage = usageOf(event);
        if (usage !== void 0) {
          totalTokens += usage.totalTokens ?? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        }
        const text = messageTextOf(event);
        if (text !== void 0 && text.length > 0) finalAnswerText = text;
        break;
      }
      default:
        break;
    }
  }
  return {
    turns: turnSeen.size,
    steps: stepSeen.size,
    toolCalls,
    totalTokens,
    approvalsAsked: asked,
    approvalsDecided: decided,
    successfulCallIds,
    finalAnswerText,
    eventCount: events.length
  };
}
function successfulCallIdOf(event) {
  if (event.type !== "tool/result") return void 0;
  const data = asRecord(event.data);
  const message = data === void 0 ? void 0 : asRecord(data.message);
  if (message === void 0 || message.isError === true || data?.error !== void 0) return void 0;
  const callId = asString(message.toolCallId);
  return callId;
}
export {
  approvalAskedOf,
  approvalDecidedOf,
  messageTextOf,
  summarize,
  toolCallOf,
  usageOf
};
