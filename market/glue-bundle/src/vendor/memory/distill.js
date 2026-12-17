import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dedupTokens } from "./memory.js";
import { memoryOverridesPathForDb, readMemoryOverridesFile } from "./config-bridge.js";
import { BuiltinPiiGuard } from "./pii.js";
const DISTILL_ROOT_DIRNAME = "memory-distill";
function distillRootOf(dshHome) {
  return join(dshHome ?? process.env.DSH_HOME ?? process.cwd(), DISTILL_ROOT_DIRNAME);
}
const DEFAULT_DISTILL_MIN_USERS = 5;
const DISTILL_CLUSTER_OVERLAP = 0.6;
const DISTILL_MAX_ENTRIES_PER_ACCOUNT = 500;
const MAX_CLUSTER_EXAMPLES = 5;
const DISTILL_REPORT_SCHEMA = "eterna.memory.distill-report/1";
function resolveDistillGate(configEnabled, overrides) {
  return overrides.distillEnabled ?? configEnabled ?? false;
}
function distillMaskText(text, scanner) {
  const guard = scanner ?? new BuiltinPiiGuard();
  let findings;
  try {
    findings = guard.scan(text);
  } catch {
    return text;
  }
  if (findings.length === 0) return text;
  const sorted = [...findings].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const finding of sorted) {
    const last = merged[merged.length - 1];
    if (last !== void 0 && finding.start < last.end) {
      if (finding.end > last.end) last.end = finding.end;
      continue;
    }
    merged.push({ start: finding.start, end: finding.end, id: finding.patternId });
  }
  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start) + `[\u8131\u654F:${span.id}]`;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}
function accountParticipatesInDistill(accountDir) {
  const dbPath = join(accountDir, ".eterna", "memory.sqlite3");
  const overrides = readMemoryOverridesFile(memoryOverridesPathForDb(dbPath));
  return overrides.distillParticipate !== false;
}
function readApprovedEntitiesForDistill(accountDir) {
  const dbPath = join(accountDir, ".eterna", "memory.sqlite3");
  if (!existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return [];
  }
  try {
    const rows = db.prepare(
      "SELECT content, kind, domain_key FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved' ORDER BY COALESCE(last_used_at, 0) DESC LIMIT ?"
    ).all(DISTILL_MAX_ENTRIES_PER_ACCOUNT);
    const out = [];
    for (const row of rows) {
      const record = row;
      if (typeof record.content !== "string" || record.content.trim().length === 0) continue;
      out.push({
        content: record.content,
        kind: typeof record.kind === "string" ? record.kind : null,
        domainKey: typeof record.domain_key === "string" ? record.domain_key : null
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}
function tokenSetOverlap(a, b) {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}
function tallyOf(entries, pick) {
  const counts = {};
  for (const entry of entries) {
    const key = pick(entry) ?? "(\u672A\u5206\u57DF)";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
function sharedTokensOf(entries) {
  const freq = /* @__PURE__ */ new Map();
  for (const entry of entries) {
    for (const token of dedupTokens(entry.content)) {
      freq.set(token, (freq.get(token) ?? 0) + 1);
    }
  }
  return [...freq.entries()].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([token]) => token);
}
function aggregateDistillReport(options) {
  const minUsers = options.minUsers ?? DEFAULT_DISTILL_MIN_USERS;
  const mask = (text) => distillMaskText(text, options.pii);
  const errors = [];
  const entries = [];
  let optedOut = 0;
  let participating = 0;
  for (const ref of options.accounts) {
    let participates;
    try {
      participates = accountParticipatesInDistill(ref.dir);
    } catch (error) {
      errors.push({ account: ref.account, message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!participates) {
      optedOut += 1;
      continue;
    }
    participating += 1;
    try {
      for (const row of readApprovedEntitiesForDistill(ref.dir)) {
        entries.push({ account: ref.account, content: row.content, kind: row.kind, domainKey: row.domainKey });
      }
    } catch (error) {
      errors.push({ account: ref.account, message: error instanceof Error ? error.message : String(error) });
    }
  }
  const clusters = [];
  for (const entry of entries) {
    const tokens = dedupTokens(entry.content);
    if (tokens.size === 0) continue;
    let target;
    for (const cluster of clusters) {
      if (tokenSetOverlap(cluster.anchorTokens, tokens) >= DISTILL_CLUSTER_OVERLAP) {
        target = cluster;
        break;
      }
    }
    if (target !== void 0) {
      target.entries.push(entry);
    } else {
      clusters.push({ anchorTokens: tokens, entries: [entry] });
    }
  }
  const views = [];
  for (const cluster of clusters) {
    const accounts = [...new Set(cluster.entries.map((entry) => entry.account))];
    if (accounts.length < minUsers) continue;
    const firstEntry = cluster.entries[0];
    if (firstEntry === void 0) continue;
    const anchor = mask(firstEntry.content);
    const examplePairs = cluster.entries.map((entry) => [entry.account, mask(entry.content)]);
    views.push({
      label: anchor.length > 60 ? anchor.slice(0, 60) + "\u2026" : anchor,
      sharedTokens: sharedTokensOf(cluster.entries).map(mask),
      userCount: accounts.length,
      accounts,
      entriesCount: cluster.entries.length,
      kindCounts: tallyOf(cluster.entries, (entry) => entry.kind),
      domainCounts: tallyOf(cluster.entries, (entry) => entry.domainKey),
      examples: [...new Map(examplePairs).values()].slice(0, MAX_CLUSTER_EXAMPLES)
    });
  }
  views.sort((a, b) => b.userCount - a.userCount || b.entriesCount - a.entriesCount);
  return {
    schema: DISTILL_REPORT_SCHEMA,
    generatedAt: options.now,
    windowStart: options.windowStart,
    totals: {
      accounts: options.accounts.length,
      participating,
      optedOut,
      entities: entries.length
    },
    minUsers,
    sampleSufficient: participating >= minUsers,
    clusters: views,
    errors
  };
}
function writeJsonAtomic(path, value) {
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}
function utcDateOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
function writeDistillReport(outputDir, report) {
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, `report-${utcDateOf(report.generatedAt)}.json`), JSON.stringify(report, null, 2));
  writeJsonAtomic(join(outputDir, "latest.json"), report);
  const runLine = {
    ts: report.generatedAt,
    kind: "phase-a",
    totals: report.totals,
    clusters: report.clusters.length,
    sampleSufficient: report.sampleSufficient,
    errors: report.errors.length
  };
  appendFileSync(join(outputDir, "runs.jsonl"), JSON.stringify(runLine) + "\n");
}
function readLatestDistillReport(outputDir) {
  const path = join(outputDir, "latest.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed;
    if (record.schema !== DISTILL_REPORT_SCHEMA) return null;
    if (typeof record.generatedAt !== "number" || !Array.isArray(record.clusters)) return null;
    return parsed;
  } catch {
    return null;
  }
}
function createDistillTask(options) {
  const outputDir = options.outputDir ?? distillRootOf();
  const now = options.now ?? (() => Date.now());
  return (snapshot, signal) => {
    if (!options.enabled()) {
      return Promise.resolve({ kind: "nothing-to-save", detail: "\u5168\u5C40\u84B8\u998F\u90E8\u7F72\u95E8\u672A\u5F00,\u8DF3\u8FC7\u805A\u5408(\u6E38\u6807\u7167\u5E38\u63A8\u8FDB)" });
    }
    const report = aggregateDistillReport({
      accounts: options.accounts(),
      ...options.minUsers !== void 0 && { minUsers: options.minUsers },
      windowStart: snapshot.windowStart ?? snapshot.endedAt,
      now: now(),
      ...options.pii !== void 0 && { pii: options.pii }
    });
    if (signal.aborted) {
      return Promise.resolve({ kind: "nothing-to-save", detail: "\u84B8\u998F\u805A\u5408\u5DF2\u4E2D\u6B62,\u4E0D\u5199\u4EA7\u7269" });
    }
    try {
      writeDistillReport(outputDir, report);
    } catch (error) {
      return Promise.reject(new Error(`\u84B8\u998F\u62A5\u544A\u5199\u5165\u5931\u8D25(${outputDir}):${error instanceof Error ? error.message : String(error)}`));
    }
    const detail = `\u84B8\u998F\u62A5\u544A:${report.totals.participating} \u8D26\u53F7\u53C2\u4E0E(${report.totals.optedOut} \u9000\u51FA),${report.totals.entities} \u6761,\u2265${report.minUsers} \u7C07 ${report.clusters.length} \u4E2A` + (report.sampleSufficient ? "" : "(\u6837\u672C\u4E0D\u8DB3)") + (report.errors.length > 0 ? `,errors ${report.errors.length}` : "");
    options.logger?.info?.(`[memory] ${detail}`);
    return Promise.resolve(report.clusters.length > 0 ? { kind: "ran", detail } : { kind: "nothing-to-save", detail });
  };
}
export {
  DEFAULT_DISTILL_MIN_USERS,
  DISTILL_CLUSTER_OVERLAP,
  DISTILL_MAX_ENTRIES_PER_ACCOUNT,
  DISTILL_REPORT_SCHEMA,
  DISTILL_ROOT_DIRNAME,
  accountParticipatesInDistill,
  aggregateDistillReport,
  createDistillTask,
  distillMaskText,
  distillRootOf,
  readApprovedEntitiesForDistill,
  readLatestDistillReport,
  resolveDistillGate,
  writeDistillReport
};
