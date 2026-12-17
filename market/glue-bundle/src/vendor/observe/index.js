import { FeedbackWatcher } from "./feedback.js";
import { aggregateSessionMetrics } from "./metrics.js";
import { SignalStore } from "./signals.js";
import { DEFAULT_DRIFT_THRESHOLDS, driftSignal, evaluateDrift } from "./drift.js";
import { FeedbackWatcher as FeedbackWatcher2, screenFeedbackItem, trajectoryHashOf } from "./feedback.js";
import { aggregateSessionMetrics as aggregateSessionMetrics2 } from "./metrics.js";
import { DEFAULT_PRICING, estimateCostUsd, lookupPrice, routeKey } from "./pricing.js";
import { enqueueApprovalSignal, SignalDecodeError, SignalStore as SignalStore2 } from "./signals.js";
import { DEFAULT_DRIFT_THRESHOLDS as DEFAULT_DRIFT_THRESHOLDS2, DRIFT_GAUGES, driftSignal as driftSignal2, evaluateDrift as evaluateDrift2 } from "./drift.js";
import { isRecord, SIGNAL_KINDS } from "./types.js";
const OBSERVE_SERVICE_ID = "@eterna/observe";
function createObservatory(options) {
  const signals = new SignalStore(options.store, { ...options.now !== void 0 && { now: options.now } });
  const feedback = new FeedbackWatcher({
    store: signals,
    packId: options.packId,
    ...options.now !== void 0 && { now: options.now }
  });
  const aggregateOptions = {
    ...options.pricing !== void 0 && { pricing: options.pricing }
  };
  const driftThresholds = options.driftThresholds ?? DEFAULT_DRIFT_THRESHOLDS;
  const id = OBSERVE_SERVICE_ID;
  return {
    id,
    signals,
    feedback,
    aggregate: (events) => aggregateSessionMetrics(events, aggregateOptions),
    drift: (baseline, current) => evaluateDrift(baseline, current, driftThresholds),
    reportDrift(report) {
      const draft = driftSignal(report, options.packId);
      if (draft === null) return { signal: null, reason: "ignored" };
      return signals.enqueue(draft);
    },
    dispose: () => {
      signals.close();
    }
  };
}
export {
  DEFAULT_DRIFT_THRESHOLDS2 as DEFAULT_DRIFT_THRESHOLDS,
  DEFAULT_PRICING,
  DRIFT_GAUGES,
  FeedbackWatcher2 as FeedbackWatcher,
  OBSERVE_SERVICE_ID,
  SIGNAL_KINDS,
  SignalDecodeError,
  SignalStore2 as SignalStore,
  aggregateSessionMetrics2 as aggregateSessionMetrics,
  createObservatory,
  driftSignal2 as driftSignal,
  enqueueApprovalSignal,
  estimateCostUsd,
  evaluateDrift2 as evaluateDrift,
  isRecord,
  lookupPrice,
  routeKey,
  screenFeedbackItem,
  trajectoryHashOf
};
