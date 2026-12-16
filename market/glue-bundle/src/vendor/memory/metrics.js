import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryAuditLedger } from "./audit.js";
import { buildEntityIndex } from "./index-builder.js";
function buildMemoryMetrics(events, extras) {
  const introducedAt = /* @__PURE__ */ new Map();
  for (const event of events) {
    if (event.kind !== "proposal" && event.kind !== "dream") continue;
    const at = Date.parse(event.time);
    if (!Number.isFinite(at)) continue;
    for (const item of event.pending) {
      if (!introducedAt.has(item.id)) introducedAt.set(item.id, at);
    }
  }
  let approved = 0;
  let rejected = 0;
  const latencies = [];
  for (const event of events) {
    if (event.kind !== "review") continue;
    if (event.decision === "approved") approved += 1;
    else rejected += 1;
    const introduced = introducedAt.get(event.id);
    const reviewedAt = Date.parse(event.time);
    if (introduced !== void 0 && Number.isFinite(reviewedAt)) {
      const latency = reviewedAt - introduced;
      if (latency >= 0) latencies.push(latency);
    }
  }
  latencies.sort((a, b) => a - b);
  let corrections = 0;
  const domainResolves = { total: 0, bound: 0, workspace: 0, merged: 0, promoted: 0, candidate: 0, none: 0 };
  for (const event of events) {
    if (event.kind === "correction") corrections += 1;
    if (event.kind !== "domain-resolve") continue;
    domainResolves.total += 1;
    if (event.bound) domainResolves.bound += 1;
    if (event.source === "workspace") domainResolves.workspace += 1;
    else if (event.source === "merged") domainResolves.merged += 1;
    else if (event.source === "promoted") domainResolves.promoted += 1;
    else if (event.source === "candidate") domainResolves.candidate += 1;
    else domainResolves.none += 1;
  }
  const decided = approved + rejected;
  const mid = Math.floor(latencies.length / 2);
  const medianMs = latencies.length === 0 ? null : latencies.length % 2 === 1 ? latencies[mid] ?? null : ((latencies[mid - 1] ?? 0) + (latencies[mid] ?? 0)) / 2;
  const maxMs = latencies.length > 0 ? latencies[latencies.length - 1] ?? null : null;
  return {
    reviews: {
      approved,
      rejected,
      acceptanceRate: decided > 0 ? approved / decided : null
    },
    reviewLatencyMs: { count: latencies.length, medianMs, maxMs },
    corrections: {
      count: corrections,
      portraitEntries: extras.portraitEntries,
      correctionRate: extras.portraitEntries > 0 ? corrections / extras.portraitEntries : null
    },
    domainResolves,
    ...extras.indexZones !== void 0 ? { indexZones: extras.indexZones } : {}
  };
}
function computeIndexZoneTokens(dbPath, options = {}) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const domainKey = options.domainKey ?? latestRegisteredDomainKey(db);
    const portrait = readPortraitBody(options.portraitPath ?? join(dirname(dbPath), "portrait.md"));
    if (portrait.length === 0 && domainKey === void 0) return null;
    const indexOptions = {
      ...portrait.length > 0 ? { portrait } : {},
      ...domainKey !== void 0 ? { domainKey } : {},
      ...options.now !== void 0 ? { now: options.now } : {}
    };
    return buildEntityIndex(readIndexRecords(db), indexOptions).zoneTokens ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
function latestRegisteredDomainKey(db) {
  try {
    const row = db.prepare(
      "SELECT domain_key FROM domain_registry WHERE registered IS NOT NULL ORDER BY COALESCE(last_used_at, created_at) DESC, domain_key ASC LIMIT 1"
    ).get();
    return typeof row?.domain_key === "string" ? row.domain_key : void 0;
  } catch {
    return void 0;
  }
}
function readIndexRecords(db) {
  const rows = db.prepare(
    "SELECT id, subject, key, content, summary, confidence, updated_at, use_count, scope, domain_key FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' AND scope != 'legacy-org'"
  ).all();
  const records = [];
  for (const row of rows) {
    const record = row;
    if (typeof record.id === "number" && typeof record.subject === "string" && typeof record.key === "string" && typeof record.content === "string" && typeof record.confidence === "number" && typeof record.updated_at === "number" && typeof record.use_count === "number" && typeof record.scope === "string") {
      records.push({
        id: record.id,
        subject: record.subject,
        key: record.key,
        content: record.content,
        summary: typeof record.summary === "string" ? record.summary : null,
        confidence: record.confidence,
        updatedAt: record.updated_at,
        useCount: record.use_count,
        scope: record.scope,
        domainKey: typeof record.domain_key === "string" ? record.domain_key : null
      });
    }
  }
  return records;
}
function readPortraitBody(path) {
  try {
    if (!existsSync(path)) return "";
    return readFileSync(path, "utf8").replace(/^---\n[\s\S]*?\n---\n?/u, "").trim();
  } catch {
    return "";
  }
}
function readMemoryAuditEvents(auditPath) {
  return new MemoryAuditLedger({ path: auditPath }).readAll();
}
export {
  buildMemoryMetrics,
  computeIndexZoneTokens,
  readMemoryAuditEvents
};
