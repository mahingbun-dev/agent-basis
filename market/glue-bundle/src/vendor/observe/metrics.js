import { DEFAULT_PRICING, estimateCostUsd, lookupPrice } from "./pricing.js";
import { isRecord } from "./types.js";
const UNKNOWN_ROUTE = { provider: "unknown", model: "unknown" };
function aggregateSessionMetrics(events, options = {}) {
  const pricing = options.pricing ?? DEFAULT_PRICING;
  const turns = /* @__PURE__ */ new Set();
  const steps = /* @__PURE__ */ new Set();
  const turnEnd = {};
  let currentRoute = UNKNOWN_ROUTE;
  const routes = /* @__PURE__ */ new Map();
  let cacheReportedCalls = 0;
  let events0 = 0;
  let firstTime;
  let lastTime;
  let firstSeq;
  let lastSeq;
  for (const event of events) {
    events0 += 1;
    if (event.time !== void 0) {
      firstTime ??= event.time;
      lastTime = event.time;
    }
    if (event.seq !== void 0) {
      firstSeq ??= event.seq;
      lastSeq = event.seq;
    }
    if (!isRecord(event.data)) continue;
    switch (event.type) {
      case "turn/start": {
        const turn = readNonNegative(event.data["turn"]);
        if (turn !== void 0) turns.add(turn);
        break;
      }
      case "step/start": {
        const turn = readNonNegative(event.data["turn"]);
        const step = readNonNegative(event.data["step"]);
        if (turn !== void 0 && step !== void 0) steps.add(`${turn}:${step}`);
        break;
      }
      case "turn/end": {
        const turn = readNonNegative(event.data["turn"]);
        if (turn !== void 0) turns.add(turn);
        const reason = isRecord(event.data["reason"]) ? typeof event.data["reason"]["kind"] === "string" ? event.data["reason"]["kind"] : "unknown" : "unknown";
        turnEnd[reason] = (turnEnd[reason] ?? 0) + 1;
        break;
      }
      case "request/header": {
        const header = event.data["header"];
        if (!isRecord(header)) break;
        const config = header["config"];
        if (!isRecord(config)) break;
        const route = readRoute(config);
        if (route !== void 0) currentRoute = route;
        break;
      }
      case "request/context": {
        const route = readRoute(event.data);
        if (route !== void 0) currentRoute = route;
        break;
      }
      case "assistant/message": {
        const usage = readUsage(event.data["usage"]);
        if (usage === void 0) break;
        const bucket = routeBucket(routes, currentRoute, pricing);
        bucket.calls += 1;
        bucket.input += usage.inputTokens;
        bucket.output += usage.outputTokens;
        bucket.cacheRead += usage.cacheReadTokens ?? 0;
        bucket.cacheWrite += usage.cacheWriteTokens ?? 0;
        bucket.reasoning += usage.reasoningTokens ?? 0;
        if (usage.cacheReadTokens !== void 0 || usage.cacheWriteTokens !== void 0) {
          cacheReportedCalls += 1;
        }
        break;
      }
      default:
        break;
    }
  }
  const routeMetrics = [];
  let total = emptyBuckets();
  let costUsd = 0;
  let unpricedBilledTokens = 0;
  for (const bucket of routes.values()) {
    const tokens = freezeBuckets(bucket);
    const cost = bucket.priced && bucket.price !== void 0 ? estimateCostUsd(
      {
        inputTokens: bucket.input,
        outputTokens: bucket.output,
        ...bucket.cacheRead > 0 && { cacheReadTokens: bucket.cacheRead },
        ...bucket.cacheWrite > 0 && { cacheWriteTokens: bucket.cacheWrite }
      },
      bucket.price
    ) : 0;
    if (!bucket.priced) unpricedBilledTokens += tokens.billed;
    costUsd += cost;
    total = addBuckets(total, tokens);
    routeMetrics.push({ provider: bucket.provider, model: bucket.model, calls: bucket.calls, tokens, costUsd: cost, priced: bucket.priced });
  }
  const promptTotal = total.input + total.cacheRead + total.cacheWrite;
  const cacheHitRate = cacheReportedCalls > 0 && promptTotal > 0 ? total.cacheRead / promptTotal : null;
  const turnCount = turns.size;
  const errorTurns = turnEnd["error"] ?? 0;
  return {
    turns: turnCount,
    steps: steps.size,
    modelCalls: routeMetrics.reduce((sum, route) => sum + route.calls, 0),
    tokens: total,
    cacheHitRate,
    costUsd,
    unpricedBilledTokens,
    turnEnd,
    routes: routeMetrics,
    window: {
      events: events0,
      ...firstTime !== void 0 && { firstTime },
      ...lastTime !== void 0 && { lastTime },
      ...firstSeq !== void 0 && { firstSeq },
      ...lastSeq !== void 0 && { lastSeq }
    },
    perTurn: {
      costPerTurn: turnCount > 0 ? costUsd / turnCount : null,
      billedTokensPerTurn: turnCount > 0 ? total.billed / turnCount : null,
      errorTurnRate: turnCount > 0 ? errorTurns / turnCount : null
    }
  };
}
function routeBucket(routes, route, pricing) {
  const key = `${route.provider}/${route.model}`;
  let bucket = routes.get(key);
  if (bucket === void 0) {
    const price = lookupPrice(route, pricing);
    bucket = {
      provider: route.provider,
      model: route.model,
      calls: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      priced: price !== void 0,
      price
    };
    routes.set(key, bucket);
  }
  return bucket;
}
function emptyBuckets() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, billed: 0 };
}
function freezeBuckets(bucket) {
  const input = bucket.input;
  const output = bucket.output;
  const cacheRead = bucket.cacheRead;
  const cacheWrite = bucket.cacheWrite;
  return { input, output, cacheRead, cacheWrite, reasoning: bucket.reasoning, billed: input + cacheRead + cacheWrite + output };
}
function addBuckets(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
    billed: a.billed + b.billed
  };
}
function readRoute(record) {
  const provider = record["provider"];
  const model = record["model"];
  if (typeof provider !== "string" || provider.length === 0) return void 0;
  if (typeof model !== "string" || model.length === 0) return void 0;
  return { provider, model };
}
function readUsage(value) {
  if (!isRecord(value)) return void 0;
  const inputTokens = readNonNegative(value["inputTokens"]);
  const outputTokens = readNonNegative(value["outputTokens"]);
  if (inputTokens === void 0 || outputTokens === void 0) return void 0;
  const totalTokens = readNonNegative(value["totalTokens"]);
  const cacheReadTokens = readNonNegative(value["cacheReadTokens"]);
  const cacheWriteTokens = readNonNegative(value["cacheWriteTokens"]);
  const reasoningTokens = readNonNegative(value["reasoningTokens"]);
  return {
    inputTokens,
    outputTokens,
    ...totalTokens !== void 0 && { totalTokens },
    ...cacheReadTokens !== void 0 && { cacheReadTokens },
    ...cacheWriteTokens !== void 0 && { cacheWriteTokens },
    ...reasoningTokens !== void 0 && { reasoningTokens }
  };
}
function readNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
}
export {
  aggregateSessionMetrics
};
