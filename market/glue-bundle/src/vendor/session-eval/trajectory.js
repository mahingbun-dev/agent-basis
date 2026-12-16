function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function asString(value) {
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
function count(value) {
  const number = asNumber(value);
  return number === void 0 || number < 0 ? 0 : number;
}
function projectTrajectory(sessionId, events) {
  const turns = /* @__PURE__ */ new Map();
  const calls = [];
  const callsById = /* @__PURE__ */ new Map();
  const approvals = /* @__PURE__ */ new Map();
  const toolNames = /* @__PURE__ */ new Set();
  const buckets = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  let modelCalls = 0;
  let cacheReported = 0;
  let route = null;
  let firstSeq;
  let lastSeq;
  let firstTime;
  let lastTime;
  const turnOf = (turn) => {
    const current = turns.get(turn);
    if (current !== void 0) return current;
    const created = { turn, steps: 0, toolCalls: 0, failedCalls: 0, durationMs: null };
    turns.set(turn, created);
    return created;
  };
  for (const event of events) {
    if (event.seq !== void 0) {
      firstSeq ??= event.seq;
      lastSeq = event.seq;
    }
    if (event.time !== void 0) {
      firstTime ??= event.time;
      lastTime = event.time;
    }
    const data = asRecord(event.data);
    if (data === void 0) continue;
    switch (event.type) {
      case "turn/start": {
        const turn = asNumber(data.turn);
        if (turn === void 0) break;
        const current = turnOf(turn);
        if (current.startTime === void 0 && event.time !== void 0) current.startTime = event.time;
        break;
      }
      case "turn/end": {
        const turn = asNumber(data.turn);
        if (turn === void 0) break;
        const current = turnOf(turn);
        const reason = asRecord(data.reason);
        current.endReason = asString(reason?.kind) ?? "unknown";
        if (current.startTime !== void 0 && event.time !== void 0) {
          current.durationMs = Math.max(0, event.time - current.startTime);
        }
        break;
      }
      case "step/start": {
        const turn = asNumber(data.turn);
        if (turn === void 0) break;
        turnOf(turn).steps += 1;
        break;
      }
      case "assistant/message": {
        const usageData = asRecord(data.usage);
        if (usageData === void 0) break;
        const input = count(usageData.inputTokens);
        const output = count(usageData.outputTokens);
        const cacheRead = count(usageData.cacheReadTokens);
        const cacheWrite = count(usageData.cacheWriteTokens);
        modelCalls += 1;
        if (usageData.cacheReadTokens !== void 0 || usageData.cacheWriteTokens !== void 0) cacheReported += 1;
        buckets.input += input;
        buckets.output += output;
        buckets.cacheRead += cacheRead;
        buckets.cacheWrite += cacheWrite;
        buckets.reasoning += count(usageData.reasoningTokens);
        break;
      }
      case "tool/call": {
        const turn = asNumber(data.turn);
        const step = asNumber(data.step);
        const callId = asString(data.callId);
        const name = asString(data.name);
        if (turn === void 0 || step === void 0 || callId === void 0 || name === void 0) break;
        const rawArguments = typeof data.arguments === "string" ? data.arguments : "";
        const record = {
          turn,
          step,
          callId,
          name,
          arguments: rawArguments,
          argsValid: argsValid(rawArguments),
          failed: false
        };
        calls.push({ record });
        callsById.set(callId, record);
        turnOf(turn).toolCalls += 1;
        break;
      }
      case "tool/result": {
        const message = asRecord(data.message);
        const callId = asString(message?.toolCallId);
        if (callId === void 0) break;
        const call = callsById.get(callId);
        const failed = message?.isError === true || data.error !== void 0;
        if (call === void 0) break;
        const becameFailed = failed && !call.failed;
        call.failed = failed;
        const error = asRecord(data.error);
        const code = asString(error?.code) ?? asString(error?.name);
        if (failed && code !== void 0) call.errorCode = code;
        if (becameFailed) turnOf(call.turn).failedCalls += 1;
        break;
      }
      case "request/header": {
        const header = asRecord(data.header);
        const config = asRecord(header?.config);
        route = readRoute(config) ?? route;
        for (const schema of asArray(header?.tools)) {
          const name = asString(asRecord(schema)?.name);
          if (name !== void 0) toolNames.add(name);
        }
        break;
      }
      case "request/context": {
        route = readRoute(data) ?? route;
        break;
      }
      case "approval/asked": {
        const id = asString(data.id);
        if (id === void 0) break;
        approvals.set(id, {
          id,
          ...asString(data.callId) === void 0 ? {} : { callId: asString(data.callId) },
          ...asString(data.toolName) === void 0 ? {} : { toolName: asString(data.toolName) }
        });
        break;
      }
      case "approval/decided": {
        const id = asString(data.id);
        const outcome = asString(data.outcome);
        if (id === void 0 || outcome === void 0) break;
        const approval = approvals.get(id) ?? { id };
        approval.decidedOutcome = outcome;
        approvals.set(id, approval);
        break;
      }
      default:
        break;
    }
  }
  const known = toolNames.size > 0 ? toolNames : void 0;
  const repeatSeen = /* @__PURE__ */ new Map();
  const frozenCalls = [];
  let repeatCount = 0;
  for (const { record } of calls) {
    const key = `${record.name}\0${record.arguments.trim()}`;
    const previous = repeatSeen.get(key);
    const repeatOf = previous === void 0 ? void 0 : previous;
    if (previous === void 0) repeatSeen.set(key, { turn: record.turn, step: record.step });
    else repeatCount += 1;
    frozenCalls.push({
      turn: record.turn,
      step: record.step,
      callId: record.callId,
      name: record.name,
      arguments: record.arguments,
      argsValid: record.argsValid,
      failed: record.failed,
      ...record.errorCode === void 0 ? {} : { errorCode: record.errorCode },
      ...known === void 0 ? {} : { knownTool: known.has(record.name) },
      ...repeatOf === void 0 ? {} : { repeatOf }
    });
  }
  const usage = {
    input: buckets.input,
    output: buckets.output,
    cacheRead: buckets.cacheRead,
    cacheWrite: buckets.cacheWrite,
    reasoning: buckets.reasoning,
    billed: buckets.input + buckets.cacheRead + buckets.cacheWrite + buckets.output
  };
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const frozenTurns = [...turns.values()].sort((left, right) => left.turn - right.turn).map((turn) => ({
    turn: turn.turn,
    steps: turn.steps,
    toolCalls: turn.toolCalls,
    failedCalls: turn.failedCalls,
    ...turn.endReason === void 0 ? {} : { endReason: turn.endReason },
    durationMs: turn.durationMs
  }));
  return {
    sessionId,
    window: {
      events: events.length,
      ...firstSeq === void 0 ? {} : { firstSeq },
      ...lastSeq === void 0 ? {} : { lastSeq },
      ...firstTime === void 0 ? {} : { firstTime },
      ...lastTime === void 0 ? {} : { lastTime }
    },
    turns: frozenTurns,
    calls: frozenCalls,
    approvals: freezeApprovals(approvals),
    usage,
    modelCalls,
    cacheHitRate: cacheReported > 0 && promptTokens > 0 ? usage.cacheRead / promptTokens : null,
    knownTools: [...toolNames],
    route
  };
}
function argsValid(raw) {
  const text = raw.trim();
  if (text === "") return false;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function readRoute(value) {
  const provider = asString(value?.provider);
  const model = asString(value?.model);
  return provider === void 0 || model === void 0 ? null : { provider, model };
}
function freezeApprovals(approvals) {
  let decided = 0;
  let denied = 0;
  const deniedCallIds = [];
  const deniedToolNames = [];
  for (const approval of approvals.values()) {
    if (approval.decidedOutcome === void 0) continue;
    decided += 1;
    if (approval.decidedOutcome === "allowed-once") continue;
    denied += 1;
    if (approval.callId !== void 0) deniedCallIds.push(approval.callId);
    if (approval.toolName !== void 0) deniedToolNames.push(approval.toolName);
  }
  return { asked: approvals.size, decided, denied, deniedCallIds, deniedToolNames };
}
export {
  projectTrajectory
};
