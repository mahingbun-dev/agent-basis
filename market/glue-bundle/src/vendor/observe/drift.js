const DRIFT_GAUGES = ["costPerTurn", "billedTokensPerTurn", "cacheHitRate", "errorTurnRate", "turns"];
const DEFAULT_DRIFT_THRESHOLDS = {
  costPerTurn: { rel: 0.25, direction: "up" },
  billedTokensPerTurn: { rel: 0.25, direction: "up" },
  cacheHitRate: { abs: 0.1, direction: "both" },
  errorTurnRate: { rel: 0.5, abs: 0.1, direction: "up" },
  turns: { rel: 0.4, direction: "both" }
};
function gaugeValue(metrics, gauge) {
  switch (gauge) {
    case "costPerTurn":
      return metrics.perTurn.costPerTurn;
    case "billedTokensPerTurn":
      return metrics.perTurn.billedTokensPerTurn;
    case "cacheHitRate":
      return metrics.cacheHitRate;
    case "errorTurnRate":
      return metrics.perTurn.errorTurnRate;
    case "turns":
      return metrics.turns;
  }
}
function evaluateDrift(baseline, current, thresholds = DEFAULT_DRIFT_THRESHOLDS) {
  const items = [];
  for (const gauge of DRIFT_GAUGES) {
    const limit = thresholds[gauge] ?? DEFAULT_DRIFT_THRESHOLDS[gauge];
    const base = gaugeValue(baseline.metrics, gauge);
    const curr = gaugeValue(current.metrics, gauge);
    if (base === null || curr === null) {
      items.push({
        gauge,
        baseline: base ?? 0,
        current: curr ?? 0,
        delta: 0,
        changeRate: null,
        direction: "flat",
        status: "skipped-null",
        breached: false
      });
      continue;
    }
    const delta = curr - base;
    const direction = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
    const changeRate = base > 0 ? Math.abs(delta) / base : null;
    const limitOrDefault = limit ?? {};
    const relBreach = limitOrDefault.rel !== void 0 && changeRate !== null && changeRate > limitOrDefault.rel;
    const absBreach = limitOrDefault.abs !== void 0 && Math.abs(delta) > limitOrDefault.abs;
    const wanted = limitOrDefault.direction ?? "both";
    const directionOk = wanted === "both" || direction === wanted || direction === "flat";
    items.push({
      gauge,
      baseline: base,
      current: curr,
      delta,
      changeRate,
      direction,
      status: "compared",
      breached: (relBreach || absBreach) && directionOk,
      limit: limitOrDefault
    });
  }
  const breaches = items.filter((item) => item.breached);
  return {
    baseline: { label: baseline.label, at: baseline.at },
    current: { label: current.label, at: current.at },
    items,
    breaches,
    triggered: breaches.length > 0
  };
}
function driftSignal(report, packId, ts) {
  if (!report.triggered) return null;
  const parts = report.breaches.map((item) => `${item.gauge}:${item.baseline.toFixed(4)}\u2192${item.current.toFixed(4)}`);
  return {
    ...ts !== void 0 && { ts },
    packId,
    kind: "drift",
    ref: `drift:${report.baseline.label}->${report.current.label}`,
    payload: {
      summary: `\u6307\u6807\u6F02\u79FB(${report.breaches.length} \u9879\u8D85\u9608\u503C):${parts.join("; ")}`,
      tags: ["drift", ...report.breaches.map((item) => `gauge:${item.gauge}`)],
      baselineAt: report.baseline.at,
      currentAt: report.current.at,
      breaches: report.breaches.map((item) => ({
        gauge: item.gauge,
        baseline: item.baseline,
        current: item.current,
        delta: item.delta,
        changeRate: item.changeRate,
        limit: item.limit
      }))
    }
  };
}
export {
  DEFAULT_DRIFT_THRESHOLDS,
  DRIFT_GAUGES,
  driftSignal,
  evaluateDrift
};
