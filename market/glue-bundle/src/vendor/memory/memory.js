import { EntityMemoryStore, resolveDomainKey } from "./entity-store.js";
import { buildEntityIndex, stalenessSuffix } from "./index-builder.js";
import { MemoryAuditLedger, defaultMemoryAuditPath } from "./audit.js";
import { buildMemoryMetrics, computeIndexZoneTokens } from "./metrics.js";
import { NotesStore } from "./notes.js";
import { BuiltinPiiGuard } from "./pii.js";
const MEMORY_SERVICE_ID = "@eterna/memory";
const MEMORY_DEDUP_MERGE_OVERLAP = 0.6;
const MEMORY_DEDUP_NOOP_OVERLAP = 0.9;
const MEMORY_CONTENT_MAX_CHARS = 2e3;
const MEMORY_PER_DOMAIN_LIVE_LIMIT = 200;
const MEMORY_GM1_JUDGE_MIN_OVERLAP = 0.3;
const MEMORY_AUTO_APPROVE_CONFIDENCE = 0.75;
const MEMORY_PENDING_MAX_ITEMS = 50;
const MEMORY_PENDING_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1e3;
function resolveWriteReviewState(input, policy) {
  if (policy === "explicit-only") return input.source === "explicit" ? "approved" : "pending";
  if (policy === "full-auto" && input.source !== "compaction") return "approved";
  if (input.source === "compaction") return "pending";
  if (input.reviewState !== void 0) return input.reviewState;
  if (input.source === "explicit") return "approved";
  const scope = input.scope ?? "domain";
  const kind = input.kind ?? "semantic";
  if (scope === "domain") {
    if (kind === "episodic") return "approved";
    if ((input.confidence ?? 0.8) >= MEMORY_AUTO_APPROVE_CONFIDENCE) return "approved";
  }
  return "pending";
}
function tokenOverlapRatio(a, b) {
  const left = dedupTokens(a);
  const right = dedupTokens(b);
  if (left.size === 0 && right.size === 0) return 1;
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}
function dedupTokens(content) {
  return new Set(content.toLowerCase().match(/[\p{Script=Han}]|[a-z0-9]+/gu) ?? []);
}
function mergeMemoryContents(existing, incoming, maxChars = MEMORY_CONTENT_MAX_CHARS) {
  const existingTokens = dedupTokens(existing);
  let adds = false;
  for (const token of dedupTokens(incoming)) {
    if (!existingTokens.has(token)) {
      adds = true;
      break;
    }
  }
  if (!adds) return existing;
  const budget = maxChars - existing.length - 1;
  if (budget <= 0) return existing;
  return `${existing}
${fitToChars(incoming, budget)}`;
}
function fitToChars(text, budget) {
  if (text.length <= budget) return text;
  let cut = text.slice(0, budget);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 55296 && last <= 56319) cut = cut.slice(0, -1);
  return cut;
}
function createMemory(options) {
  const piiGuard = options.pii ?? new BuiltinPiiGuard();
  const now = options.now ?? (() => Date.now());
  const entities = new EntityMemoryStore(options.dbPath, { now });
  const notes = new NotesStore(options.workspaceDir, piiGuard);
  const writePolicyOf = options.writePolicy;
  const limits = {
    contentMaxChars: options.contentMaxChars ?? MEMORY_CONTENT_MAX_CHARS,
    perDomainLimit: options.perDomainLimit ?? MEMORY_PER_DOMAIN_LIVE_LIMIT,
    pendingMaxItems: options.pendingMaxItems ?? MEMORY_PENDING_MAX_ITEMS,
    pendingTtlMs: options.pendingTtlMs ?? MEMORY_PENDING_TTL_DAYS * DAY_MS
  };
  const audit = options.audit ?? new MemoryAuditLedger({ path: defaultMemoryAuditPath(options.dbPath) });
  let disposed = false;
  const prunePending = (pruneOptions = {}) => {
    if (disposed) return { expired: 0, overflow: 0, expiredIds: [], overflowIds: [] };
    const nowMs = pruneOptions.now ?? now();
    const ttlMs = pruneOptions.ttlMs ?? limits.pendingTtlMs;
    const maxItems = pruneOptions.maxItems ?? limits.pendingMaxItems;
    const pending = entities.listForReview("pending", 1e6).filter((record) => record.invalidAt === null);
    if (pending.length === 0) return { expired: 0, overflow: 0, expiredIds: [], overflowIds: [] };
    const toAudit = (record) => ({
      id: record.id,
      subject: record.subject,
      key: record.key,
      scope: record.scope,
      kind: record.kind,
      source: record.source,
      confidence: record.confidence
    });
    const expiredRecords = ttlMs > 0 && nowMs > 0 ? pending.filter((record) => nowMs - record.updatedAt > ttlMs) : [];
    for (const record of expiredRecords) entities.review(record.id, "rejected");
    if (expiredRecords.length > 0) {
      audit.recordPendingPrune({ reason: "ttl", items: expiredRecords.map(toAudit) });
    }
    const expiredSet = new Set(expiredRecords.map((record) => record.id));
    const remaining = pending.filter((record) => !expiredSet.has(record.id));
    let overflowRecords = [];
    if (maxItems >= 0 && remaining.length > maxItems) {
      const rank = (record) => {
        if (record.source === "compaction") return 3;
        if (record.scope === "user") return 2;
        if (record.confidence < MEMORY_AUTO_APPROVE_CONFIDENCE) return 1;
        return 0;
      };
      overflowRecords = [...remaining].sort((a, b) => rank(a) - rank(b) || a.updatedAt - b.updatedAt || a.id - b.id).slice(0, remaining.length - maxItems);
      for (const record of overflowRecords) entities.review(record.id, "rejected");
      audit.recordPendingPrune({ reason: "overflow", items: overflowRecords.map(toAudit) });
    }
    return {
      expired: expiredRecords.length,
      overflow: overflowRecords.length,
      expiredIds: expiredRecords.map((record) => record.id),
      overflowIds: overflowRecords.map((record) => record.id)
    };
  };
  return {
    id: MEMORY_SERVICE_ID,
    notes,
    entities,
    piiGuard,
    writeEntity(input) {
      piiGuard.assertClean(
        { subject: input.subject, key: input.key, content: input.content, ...input.summary !== void 0 && { summary: input.summary } },
        `entity:${input.subject}/${input.key}`
      );
      const contentLength = input.content.trim().length;
      if (contentLength > limits.contentMaxChars) {
        throw new RangeError(`[memory] \u5355\u6761\u8BB0\u5FC6\u6B63\u6587\u8D85\u957F(${contentLength} > ${limits.contentMaxChars} \u5B57):\u8BF7\u62C6\u5206\u4E3A\u591A\u6761\u4E00\u4E2A\u4E8B\u5B9E\u7684\u8BB0\u5FC6,\u6216\u5148\u6574\u56FA\u65E2\u6709\u6761\u76EE`);
      }
      const result = decideAndWrite(entities, input, writePolicyOf?.(), limits);
      prunePending();
      return result;
    },
    async writeNote(file, content) {
      return notes.write(file, content);
    },
    async appendNote(file, content) {
      return notes.append(file, content);
    },
    readEntity(subject, key) {
      return entities.read(subject, key);
    },
    async search(query, searchOptions = {}) {
      const limit = searchOptions.limit ?? 20;
      const entityHits = entities.search(query, {
        ...searchOptions.subject !== void 0 && { subject: searchOptions.subject },
        ...searchOptions.scope !== void 0 && { scope: searchOptions.scope },
        ...searchOptions.domainKey !== void 0 && { domainKey: searchOptions.domainKey },
        limit
      }).map((hit) => ({
        source: `entity:${hit.record.subject}/${hit.record.key}#${hit.record.id}`,
        kind: "entity",
        title: `${hit.record.subject}/${hit.record.key}`,
        summary: withStalenessMark(hit.record.summary ?? excerpt(hit.record.content), hit.record.updatedAt, now())
      }));
      if (entityHits.length >= limit) return entityHits.slice(0, limit);
      if (searchOptions.includeNotes === false) return entityHits;
      const noteHits = (await notes.search(query, { limit: limit - entityHits.length })).map((hit) => ({
        source: `notes:${hit.source}`,
        kind: "note",
        title: hit.source,
        summary: hit.excerpt
      }));
      return [...entityHits, ...noteHits];
    },
    forget(subject, key) {
      return entities.forget(subject, key);
    },
    review(id, decision) {
      return entities.review(id, decision);
    },
    listForReview(state, limit) {
      return entities.listForReview(state, limit);
    },
    prunePending,
    touch(ids) {
      return entities.touch(ids);
    },
    supersede(id) {
      return entities.supersede(id);
    },
    buildIndex(indexOptions = {}) {
      return buildEntityIndex(entities.listLive(), indexOptions);
    },
    recordDomainResolve(entry) {
      audit.recordDomainResolve(entry);
    },
    recordCorrection(entry) {
      audit.recordCorrection(entry);
    },
    metrics() {
      const portraitEntries = entities.listLive("user").filter((record) => record.kind === "semantic").length;
      const indexZones = computeIndexZoneTokens(options.dbPath);
      return buildMemoryMetrics(audit.readAll(), { portraitEntries, ...indexZones !== null ? { indexZones } : {} });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      entities.close();
    }
  };
}
function excerpt(content) {
  const chars = Array.from(content.trim());
  return chars.length <= 60 ? chars.join("") : `${chars.slice(0, 60).join("")}\u2026`;
}
function withStalenessMark(text, updatedAt, nowMs) {
  const suffix = stalenessSuffix(updatedAt, nowMs);
  return suffix === "" ? text : `${text} ${suffix}`;
}
function decideAndWrite(entities, input, writePolicy, limits) {
  const reviewState = resolveWriteReviewState(input, writePolicy);
  const sameKey = entities.read(input.subject, input.key);
  if (sameKey !== null && tokenOverlapRatio(sameKey.content, input.content) >= MEMORY_DEDUP_NOOP_OVERLAP) {
    return noopResult(sameKey);
  }
  if (sameKey !== null) {
    return withDecision("update", entities.write({ ...input, reviewState }));
  }
  if (input.skipCrossKeyDedup !== true) {
    let best;
    for (const row of entities.liveRowsForDedup(input)) {
      const ratio = tokenOverlapRatio(row.content, input.content);
      if (ratio >= MEMORY_DEDUP_MERGE_OVERLAP && (best === void 0 || ratio > best.ratio)) {
        best = { row, ratio };
      }
    }
    if (best !== void 0 && best.ratio >= MEMORY_DEDUP_NOOP_OVERLAP) {
      return noopResult(best.row);
    }
    if (best !== void 0) {
      const { row } = best;
      const summary = input.summary ?? row.summary;
      const merged = entities.write({
        subject: row.subject,
        key: row.key,
        content: mergeMemoryContents(row.content, input.content, limits.contentMaxChars),
        ...summary !== null && { summary },
        confidence: Math.max(row.confidence, input.confidence ?? 0.8),
        ...input.validAt !== void 0 && { validAt: input.validAt },
        kind: row.kind,
        scope: row.scope,
        ...row.domainKey !== null && { domainKey: row.domainKey },
        reviewState,
        ...input.source !== void 0 && { source: input.source },
        ...input.originSessionId !== void 0 && { originSessionId: input.originSessionId },
        ...input.originTurnRef !== void 0 && { originTurnRef: input.originTurnRef }
      });
      return withDecision("update", merged);
    }
  }
  assertDomainLiveCapacity(entities, input, limits.perDomainLimit);
  return withDecision("add", entities.write({ ...input, reviewState }));
}
function assertDomainLiveCapacity(entities, input, perDomainLimit) {
  const scope = input.scope ?? "domain";
  if (scope !== "domain") return;
  const domainKey = resolveDomainKey(input.domainKey, scope, input.subject);
  if (domainKey === null) return;
  const live = entities.countLiveInDomain({ subject: input.subject, ...input.domainKey !== void 0 && { domainKey: input.domainKey } });
  if (live >= perDomainLimit) {
    throw new RangeError(
      `[memory] \u57DF ${domainKey} \u7684 live \u8BB0\u5FC6\u5DF2\u8FBE\u4E0A\u9650 ${perDomainLimit}(perDomainLimit),\u62D2\u7EDD\u65B0\u589E:\u8BF7\u5148\u6574\u56FA(consolidation)\u6216\u7528 memory_forget \u6E05\u7406\u8BE5\u57DF\u540E\u518D\u5199\u5165`
    );
  }
}
function withDecision(decision, result) {
  return {
    decision,
    record: result.record,
    superseded: result.superseded,
    undo: () => {
      result.undo();
    }
  };
}
function noopResult(existing) {
  return { decision: "noop", record: existing, superseded: [], undo: () => void 0 };
}
export {
  MEMORY_AUTO_APPROVE_CONFIDENCE,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_DEDUP_MERGE_OVERLAP,
  MEMORY_DEDUP_NOOP_OVERLAP,
  MEMORY_GM1_JUDGE_MIN_OVERLAP,
  MEMORY_PENDING_MAX_ITEMS,
  MEMORY_PENDING_TTL_DAYS,
  MEMORY_PER_DOMAIN_LIVE_LIMIT,
  MEMORY_SERVICE_ID,
  createMemory,
  dedupTokens,
  mergeMemoryContents,
  resolveWriteReviewState,
  tokenOverlapRatio
};
