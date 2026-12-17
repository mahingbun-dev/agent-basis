import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parsePortraitDocument } from "./portrait.js";
import { buildMemoryMetrics, computeIndexZoneTokens, readMemoryAuditEvents } from "./metrics.js";
function emptyMetrics() {
  return {
    reviews: { approved: 0, rejected: 0, acceptanceRate: null },
    reviewLatencyMs: { count: 0, medianMs: null, maxMs: null },
    corrections: { count: 0, portraitEntries: 0, correctionRate: null },
    domainResolves: { total: 0, bound: 0, workspace: 0, merged: 0, promoted: 0, candidate: 0, none: 0 },
    indexZones: null
  };
}
function buildMemoryAccountView(dbPath) {
  const available = existsSync(dbPath);
  if (!available) {
    return {
      available,
      dbPath,
      entityCount: 0,
      totalRows: 0,
      recentKeys: [],
      entities: [],
      pendingCount: 0,
      pending: [],
      portrait: { available: false, version: null, generatedAt: null, sections: [] },
      domains: [],
      metrics: emptyMetrics()
    };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return {
      available,
      dbPath,
      entityCount: 0,
      totalRows: 0,
      recentKeys: [],
      entities: [],
      pendingCount: 0,
      pending: [],
      portrait: { available: false, version: null, generatedAt: null, sections: [] },
      domains: [],
      metrics: emptyMetrics()
    };
  }
  try {
    const totalRows = countOr(db, "SELECT COUNT(*) AS c FROM memory_entity") ?? 0;
    const entityCount = countOr(db, "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'") ?? countOr(db, "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL") ?? 0;
    const recentKeys = [];
    const entities = [];
    const pending = [];
    let pendingCount = 0;
    try {
      for (const row of db.prepare(
        "SELECT subject, key, updated_at FROM memory_entity WHERE invalid_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 5"
      ).all()) {
        const record = row;
        if (typeof record.subject === "string" && typeof record.key === "string" && typeof record.updated_at === "number") {
          recentKeys.push({ subject: record.subject, key: record.key, updatedAt: record.updated_at });
        }
      }
      let entityRows;
      try {
        entityRows = db.prepare(
          "SELECT subject, key, content, summary, updated_at FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' ORDER BY updated_at DESC, id DESC"
        ).all();
      } catch {
        entityRows = db.prepare(
          "SELECT subject, key, content, summary, updated_at FROM memory_entity WHERE invalid_at IS NULL ORDER BY updated_at DESC, id DESC"
        ).all();
      }
      for (const row of entityRows) {
        const record = row;
        if (typeof record.subject === "string" && typeof record.key === "string" && typeof record.content === "string" && typeof record.updated_at === "number") {
          entities.push({
            subject: record.subject,
            key: record.key,
            content: record.content,
            summary: typeof record.summary === "string" ? record.summary : "",
            updatedAt: record.updated_at
          });
        }
      }
      pendingCount = countOr(db, "SELECT COUNT(*) AS c FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL") ?? 0;
      for (const row of db.prepare(
        "SELECT id, subject, key, content, summary, source, origin_session_id, updated_at, scope, kind, confidence, domain_key, created_at FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 200"
      ).all()) {
        const record = row;
        if (typeof record.id === "number" && typeof record.subject === "string" && typeof record.key === "string" && typeof record.content === "string" && typeof record.updated_at === "number") {
          pending.push({
            id: record.id,
            subject: record.subject,
            key: record.key,
            content: record.content,
            summary: typeof record.summary === "string" ? record.summary : "",
            source: typeof record.source === "string" ? record.source : "agent",
            originSessionId: typeof record.origin_session_id === "string" ? record.origin_session_id : null,
            updatedAt: record.updated_at,
            scope: typeof record.scope === "string" ? record.scope : record.subject === "user" || record.subject.startsWith("user:") ? "user" : "domain",
            kind: typeof record.kind === "string" ? record.kind : "semantic",
            confidence: typeof record.confidence === "number" ? record.confidence : 0.8,
            domainKey: typeof record.domain_key === "string" ? record.domain_key : null,
            createdAt: typeof record.created_at === "number" ? record.created_at : record.updated_at
          });
        }
      }
    } catch {
    }
    const portrait = readPortraitView(join(dirname(dbPath), "portrait.md"));
    const domains = readDomainBrowse(db);
    return {
      available,
      dbPath,
      entityCount,
      totalRows,
      recentKeys,
      entities,
      pendingCount,
      pending,
      portrait,
      domains,
      metrics: readAccountMetrics(dbPath, db)
    };
  } finally {
    db.close();
  }
}
function countOr(db, sql) {
  try {
    const row = db.prepare(sql).get();
    return typeof row?.c === "number" ? row.c : void 0;
  } catch {
    return void 0;
  }
}
function readPortraitView(portraitPath) {
  if (!existsSync(portraitPath)) return { available: false, version: null, generatedAt: null, sections: [] };
  try {
    const parsed = parsePortraitDocument(readFileSync(portraitPath, "utf8"));
    return {
      available: parsed.sections.length > 0,
      version: parsed.version,
      generatedAt: parsed.generatedAt,
      sections: [...parsed.sections]
    };
  } catch {
    return { available: false, version: null, generatedAt: null, sections: [] };
  }
}
function readDomainBrowse(db) {
  let rows = [];
  try {
    rows = db.prepare(
      "SELECT domain_key, label, source, registered, session_count, memory_count, last_used_at FROM domain_registry ORDER BY (registered IS NULL), COALESCE(last_used_at, created_at) DESC, domain_key ASC"
    ).all();
  } catch {
    rows = [];
  }
  const pendingByDomain = /* @__PURE__ */ new Map();
  try {
    for (const row of db.prepare(
      "SELECT domain_key, COUNT(*) AS c FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL AND domain_key IS NOT NULL GROUP BY domain_key"
    ).all()) {
      const record = row;
      if (typeof record.domain_key === "string" && typeof record.c === "number") {
        pendingByDomain.set(record.domain_key, record.c);
      }
    }
  } catch {
  }
  const liveByDomain = /* @__PURE__ */ new Map();
  const sessionsByDomain = /* @__PURE__ */ new Map();
  const lastAtByDomain = /* @__PURE__ */ new Map();
  try {
    for (const row of db.prepare(`
      SELECT domain_key, COUNT(*) AS c, COUNT(DISTINCT origin_session_id) AS sessions, MAX(updated_at) AS last_at
      FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'
      AND scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default' GROUP BY domain_key
    `).all()) {
      const record = row;
      if (typeof record.domain_key !== "string") continue;
      if (typeof record.c === "number") liveByDomain.set(record.domain_key, record.c);
      if (typeof record.sessions === "number") sessionsByDomain.set(record.domain_key, record.sessions);
      if (typeof record.last_at === "number") lastAtByDomain.set(record.domain_key, record.last_at);
    }
  } catch {
  }
  const views = [];
  const seen = /* @__PURE__ */ new Set();
  for (const row of rows) {
    const record = row;
    if (typeof record.domain_key !== "string" || typeof record.label !== "string") continue;
    seen.add(record.domain_key);
    const rawMemoryCount = typeof record.memory_count === "number" ? record.memory_count : 0;
    views.push({
      domainKey: record.domain_key,
      label: record.label,
      source: typeof record.source === "string" ? record.source : "free",
      registered: typeof record.registered === "number" ? record.registered : null,
      sessionCount: typeof record.session_count === "number" ? record.session_count : 0,
      memoryCount: liveByDomain.get(record.domain_key) ?? rawMemoryCount,
      lastUsedAt: typeof record.last_used_at === "number" ? record.last_used_at : lastAtByDomain.get(record.domain_key) ?? null,
      pendingCount: pendingByDomain.get(record.domain_key) ?? 0
    });
  }
  let derivedRows = [];
  try {
    derivedRows = db.prepare(`
      SELECT domain_key, MIN(created_at) AS first_at, MAX(updated_at) AS last_at
      FROM memory_entity WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default'
      AND invalid_at IS NULL GROUP BY domain_key
    `).all();
  } catch {
    derivedRows = [];
  }
  for (const row of derivedRows) {
    const key = typeof row["domain_key"] === "string" ? row["domain_key"] : "";
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    const lastAt = typeof row["last_at"] === "number" ? row["last_at"] : null;
    views.push({
      domainKey: key,
      label: key,
      source: "free",
      registered: lastAt ?? 1,
      sessionCount: sessionsByDomain.get(key) ?? 0,
      memoryCount: liveByDomain.get(key) ?? 0,
      lastUsedAt: lastAt,
      pendingCount: pendingByDomain.get(key) ?? 0
    });
  }
  views.sort((a, b) => {
    if (a.registered === null !== (b.registered === null)) return a.registered === null ? 1 : -1;
    const left = a.lastUsedAt ?? a.registered ?? 0;
    const right = b.lastUsedAt ?? b.registered ?? 0;
    if (left !== right) return right - left;
    return a.domainKey < b.domainKey ? -1 : a.domainKey > b.domainKey ? 1 : 0;
  });
  return views;
}
function readAccountMetrics(dbPath, db) {
  const portraitEntries = countOr(
    db,
    "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' AND scope = 'user' AND kind = 'semantic'"
  ) ?? countOr(
    db,
    "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'"
  ) ?? 0;
  const indexZones = computeIndexZoneTokens(dbPath);
  const report = buildMemoryMetrics(readMemoryAuditEvents(join(dirname(dbPath), "memory-audit.jsonl")), {
    portraitEntries,
    ...indexZones !== null ? { indexZones } : {}
  });
  return {
    reviews: report.reviews,
    reviewLatencyMs: report.reviewLatencyMs,
    corrections: report.corrections,
    domainResolves: report.domainResolves,
    indexZones: report.indexZones ?? null
  };
}
export {
  buildMemoryAccountView
};
