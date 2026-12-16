const DEFAULT_PRICING = {
  "deepseek/deepseek-chat": { input: 0.27, cacheRead: 0.07, output: 1.1 },
  "deepseek/deepseek-reasoner": { input: 0.55, cacheRead: 0.14, output: 2.19 }
};
function routeKey(route) {
  return `${route.provider}/${route.model}`;
}
function lookupPrice(route, table = DEFAULT_PRICING) {
  const price = table[routeKey(route)] ?? table["*"];
  if (price === void 0) return void 0;
  return {
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead ?? price.input,
    cacheWrite: price.cacheWrite ?? price.input
  };
}
function estimateCostUsd(usage, price) {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  return usage.inputTokens / 1e6 * price.input + cacheRead / 1e6 * (price.cacheRead ?? price.input) + cacheWrite / 1e6 * (price.cacheWrite ?? price.input) + usage.outputTokens / 1e6 * price.output;
}
export {
  DEFAULT_PRICING,
  estimateCostUsd,
  lookupPrice,
  routeKey
};
