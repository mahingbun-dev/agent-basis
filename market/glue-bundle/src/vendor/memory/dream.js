import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clusterSignals } from "../evolve/index.js";
import { DEFAULT_DREAM_INTERVAL_HOURS, DREAM_CURSOR_SESSION_ID } from "./consolidation.js";
import { coerceDomainKey } from "./entity-store.js";
import { buildMemoryManifest, resolveCuratorRoute, runCuratorOneShot } from "./extraction.js";
import { MEMORY_HALF_LIFE_DAYS, buildEntityIndex, memoryRecallScore } from "./index-builder.js";
import { MEMORY_PER_DOMAIN_LIVE_LIMIT } from "./memory.js";
import {
  buildPortrait,
  buildPortraitClassifyUserText,
  parsePortraitClassifyOutput,
  PORTRAIT_CLASSIFY_MAX_TOKENS,
  PORTRAIT_CLASSIFY_PROMPT
} from "./portrait.js";
const MS_PER_DAY = 864e5;
const MS_PER_HOUR = 36e5;
const DREAM_CONSOLIDATION_PROMPT = [
  "# \u8BB0\u5FC6\u6574\u56FA(curator,\u91CD\u91CF Dream Consolidate \u9636\u6BB5)",
  "",
  "\u4F60\u662F\u5468\u671F\u6027\u8BB0\u5FC6\u6574\u56FA\u5668\u3002\u4F9D\u636E\u4E0B\u65B9\u7684\u300C\u5F53\u524D\u76D8\u70B9\u300D\u300C\u7A97\u53E3\u671F episodic \u8BB0\u5F55\u300D\u300C\u91CD\u590D\u6A21\u5F0F\u7C07\u300D\u4E0E\u300C\u73B0\u6709\u8BB0\u5FC6\u6E05\u5355\u300D,\u4EA7\u51FA\u4E09\u7C7B\u6574\u56FA\u52A8\u4F5C\u3002\u4F60\u6CA1\u6709\u5DE5\u5177\u3001\u6CA1\u6709\u6587\u4EF6\u7CFB\u7EDF\u8BBF\u95EE\u6743,\u4E5F\u4E0D\u9700\u8981\u4EFB\u4F55\u9A8C\u8BC1:\u53EA\u7528\u7ED9\u51FA\u7684\u6750\u6599\u5224\u65AD,\u4E0D\u5F97\u5F15\u7528\u6216\u81C6\u9020\u6750\u6599\u4E4B\u5916\u7684\u4FE1\u606F,\u4E0D\u5F97\u5047\u88C5\u5DF2\u67E5\u8BC1\u3002",
  "",
  "## \u6574\u56FA\u7EAA\u5F8B",
  "",
  "- \u57DF\u5185\u664B\u5347(promotions)\u53EA\u80FD\u51FA\u81EA\u300C\u91CD\u590D\u6A21\u5F0F\u7C07\u300D:\u540C\u4E00\u6A21\u5F0F\u5728\u540C\u57DF\u91CD\u590D\u51FA\u73B0\u624D\u503C\u5F97\u6C89\u6DC0\u4E3A semantic(\u4E8B\u5B9E)\u6216 procedural(\u600E\u4E48\u505A)\u8BB0\u5FC6;\u4E00\u6B21\u6027\u610F\u5916\u4E0D\u6C89\u6DC0\u3002",
  "- \u7A33\u5B9A\u504F\u597D(preferences)\u53EA\u6536\u5728\u7A97\u53E3\u671F\u6750\u6599\u4E2D\u53CD\u590D\u51FA\u73B0\u3001\u53EF\u8DE8\u4F1A\u8BDD\u6210\u7ACB\u7684\u7528\u6237\u504F\u597D,\u5199\u5165\u7528\u6237\u753B\u50CF\u5C42;\u62FF\u4E0D\u51C6\u5C31\u4E0D\u6536\u3002",
  "- \u5220\u9664\u88AB\u8BC1\u4F2A\u4E8B\u5B9E(retractions)\u53EA\u9488\u5BF9\u300C\u73B0\u6709\u8BB0\u5FC6\u6E05\u5355\u300D\u4E2D\u88AB\u7A97\u53E3\u671F\u6750\u6599\u8BC1\u660E\u5DF2\u4E0D\u6210\u7ACB\u6216\u5DF2\u8FC7\u671F\u7684\u6761\u76EE,\u5FC5\u987B\u5F15\u7528\u5176 subject \u4E0E key;\u62FF\u4E0D\u51C6\u5C31\u4E0D\u63D0\u3002",
  "- \u76F8\u5BF9\u65E5\u671F(\u300C\u6628\u5929\u300D\u300C3 \u5929\u524D\u300D)\u6362\u7B97\u4E3A\u7EDD\u5BF9\u65E5\u671F;\u8D1F\u5411\u63AA\u8F9E\u8F6C\u4E3A\u6B63\u5411;\u4E00\u6761\u8BB0\u5FC6\u4E00\u4E2A\u4E8B\u5B9E,\u6B63\u6587\u81EA\u5305\u542B\u3002",
  "- \u664B\u5347\u4E0E\u504F\u597D\u63D0\u6848\u5148\u5BF9\u7167\u300C\u73B0\u6709\u8BB0\u5FC6\u6E05\u5355\u300D\u67E5\u91CD:\u5185\u5BB9\u5DF2\u88AB\u65E2\u6709\u6761\u76EE\u8986\u76D6\u7684\u4E0D\u91CD\u590D\u63D0\u6848\u3002",
  "",
  "## \u8F93\u51FA\u683C\u5F0F(\u4E25\u683C)",
  "",
  "\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u4E2A JSON \u5BF9\u8C61,\u4E0D\u9644\u5E26\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u6CE8\u91CA\u6216\u4EE3\u7801\u5757\u56F4\u680F:",
  '{"promotions":[{"domain_key":"deploy","kind":"procedural","key":"deploy-blue-green","content":"\u90E8\u7F72\u91C7\u7528\u84DD\u7EFF\u7B56\u7565:\u5148\u8D77\u65B0\u5B9E\u4F8B,\u5065\u5EB7\u68C0\u67E5\u901A\u8FC7\u540E\u5207\u6D41\u91CF\u3002","summary":"\u90E8\u7F72\u7528\u84DD\u7EFF","confidence":0.8}],"preferences":[{"key":"weekly-report-language","content":"\u5468\u62A5\u7528\u4E2D\u6587\u3002","summary":"\u5468\u62A5\u7528\u4E2D\u6587","confidence":0.9}],"retractions":[{"subject":"domain:deploy","key":"stale-fact","reason":"\u7A97\u53E3\u671F\u6750\u6599\u5DF2\u786E\u8BA4\u8BE5\u505A\u6CD5\u5E9F\u6B62"}]}',
  "- \u5B57\u6BB5\u53E3\u5F84:promotions \u7684 kind \u53EA\u80FD\u662F semantic \u6216 procedural,domain_key \u4E3A kebab-case;preferences \u65E0 scope \u5B57\u6BB5(\u56FA\u5B9A\u7528\u6237\u753B\u50CF\u5C42);retractions \u7684 subject \u5F62\u6001\u4E3A user \u6216 domain:<\u57DF\u952E>(\u4E0E\u6E05\u5355\u884C\u9996\u4E00\u81F4)\u3002",
  "- \u65E0\u52A8\u4F5C\u7684\u6570\u7EC4\u7559\u7A7A []\u3002"
].join("\n");
const DREAM_CONFLICT_PROMPT = [
  "# \u8BB0\u5FC6\u5BF9\u8D26(curator,\u91CD\u91CF Dream \u77DB\u76FE\u5BF9\u8D26)",
  "",
  "\u4F60\u662F\u8BB0\u5FC6\u4E0E\u6307\u4EE4\u6587\u4EF6\u7684\u5BF9\u8D26\u5668\u3002\u5224\u65AD\u4E0B\u65B9\u300C\u8BB0\u5FC6\u6E05\u5355\u300D\u4E2D\u7684\u6761\u76EE\u662F\u5426\u4E0E\u300C\u6307\u4EE4\u6587\u4EF6\u300D(AGENTS.md/NOTES)\u7684\u660E\u6587\u89C4\u5219\u76F4\u63A5\u77DB\u76FE\u3002\u4F60\u6CA1\u6709\u5DE5\u5177\u3001\u6CA1\u6709\u6587\u4EF6\u7CFB\u7EDF\u8BBF\u95EE\u6743,\u4E5F\u4E0D\u9700\u8981\u4EFB\u4F55\u9A8C\u8BC1:\u53EA\u7528\u7ED9\u51FA\u7684\u6750\u6599\u5224\u65AD,\u4E0D\u5F97\u5F15\u7528\u6216\u81C6\u9020\u6750\u6599\u4E4B\u5916\u7684\u4FE1\u606F,\u4E0D\u5F97\u5047\u88C5\u5DF2\u67E5\u8BC1\u3002",
  "",
  "## \u5BF9\u8D26\u7EAA\u5F8B",
  "",
  "- \u53EA\u6807\u300C\u76F4\u63A5\u77DB\u76FE\u300D:\u8BB0\u5FC6\u7684\u8BF4\u6CD5\u4E0E\u6307\u4EE4\u6587\u4EF6\u7684\u660E\u6587\u89C4\u5219\u4E0D\u80FD\u540C\u65F6\u6210\u7ACB;\u8FD1\u4F3C\u3001\u8865\u5145\u7EC6\u5316\u6216\u65E0\u5173\u90FD\u4E0D\u7B97\u77DB\u76FE\u3002",
  "- \u4E0D\u786E\u5B9A\u4E0D\u6807;\u8F93\u51FA\u4E0D\u6539\u5199\u6307\u4EE4\u6587\u4EF6,\u53EA\u6807\u6CE8\u8BB0\u5FC6\u6761\u76EE\u5F85\u6838\u5BF9(\u51B2\u7A81\u7531\u7CFB\u7EDF\u8BB0 CONFLICT-FLAG \u5E76\u5217\u5165\u5468\u62A5)\u3002",
  "- subject \u7684\u53D6\u503C\u5F62\u6001\u4E3A user \u6216 domain:<\u57DF\u952E>,\u4E0E\u8BB0\u5FC6\u6E05\u5355\u884C\u9996\u65B9\u62EC\u53F7\u5185\u7684\u6807\u6CE8\u4E00\u81F4\u3002",
  "",
  "## \u8F93\u51FA\u683C\u5F0F(\u4E25\u683C)",
  "",
  "\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u4E2A JSON \u5BF9\u8C61,\u4E0D\u9644\u5E26\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u6CE8\u91CA\u6216\u4EE3\u7801\u5757\u56F4\u680F:",
  '{"conflicts":[{"subject":"user","key":"weekly-report-language","file":"AGENTS.md","reason":"\u8BB0\u5FC6\u79F0\u5468\u62A5\u7528\u82F1\u6587,\u4E0E AGENTS.md\u300C\u5468\u62A5\u4E00\u5F8B\u4E2D\u6587\u300D\u77DB\u76FE"}]}',
  '- \u65E0\u51B2\u7A81\u8F93\u51FA {"conflicts":[]}\u3002'
].join("\n");
const DEFAULT_DREAM_MAX_TURNS = 50;
const DEFAULT_EPISODIC_TTL_DAYS = 30;
const DEFAULT_EPISODIC_PER_DOMAIN_LIMIT = MEMORY_PER_DOMAIN_LIVE_LIMIT;
const DEFAULT_USER_PROMOTION_SAMPLE_RATE = 1;
const DEFAULT_DREAM_CONSOLIDATION_MAX_TOKENS = 2048;
const DEFAULT_DREAM_CONFLICT_MAX_TOKENS = 512;
const DREAM_MIN_CLUSTER_COUNT = 2;
const CONFLICT_FLAG_PREFIX = "[CONFLICT-FLAG]";
const PORTRAIT_REGEN_INTERVAL_HOURS = 24;
const PORTRAIT_META_GENERATED_AT = "portrait.generated_at";
const PORTRAIT_META_USER_COUNT = "portrait.user_count";
function orientMemory(memory, options = {}) {
  const live = memory.entities.listLive();
  const domainCounts = /* @__PURE__ */ new Map();
  let userLiveCount = 0;
  for (const row of live) {
    if (row.scope === "user") userLiveCount += 1;
    if (row.scope === "domain" && row.domainKey !== null) {
      domainCounts.set(row.domainKey, (domainCounts.get(row.domainKey) ?? 0) + 1);
    }
  }
  const index = buildEntityIndex(live, {
    ...options.halfLifeDays !== void 0 && { halfLifeDays: options.halfLifeDays },
    ...options.now !== void 0 && { now: options.now }
  });
  return {
    userLiveCount,
    domainCounts: [...domainCounts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([domainKey, liveCount]) => ({ domainKey, liveCount })),
    pendingCount: memory.listForReview("pending", 1e5).length,
    indexTokens: index.estimatedTokens
  };
}
function gatherEpisodicWindow(memory, options) {
  const maxRows = options.maxRows ?? DEFAULT_DREAM_MAX_TURNS;
  const rows = memory.entities.listLive().filter((row) => row.kind === "episodic" && row.updatedAt >= options.windowStart).sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
  return {
    rows: rows.slice(0, maxRows),
    windowStart: options.windowStart,
    maxRows,
    truncated: rows.length > maxRows
  };
}
function clusterEpisodicRows(rows) {
  const byDomain = /* @__PURE__ */ new Map();
  for (const row of rows) {
    if (row.scope !== "domain") continue;
    const domainKey = row.domainKey ?? "default";
    byDomain.set(domainKey, [...byDomain.get(domainKey) ?? [], row]);
  }
  const views = [];
  for (const [domainKey, domainRows] of byDomain) {
    const rowOfId = new Map(domainRows.map((row) => [row.id, row]));
    for (const cluster of clusterSignals(domainRows.map((row) => toSignalLike(row, domainKey)))) {
      if (cluster.count < DREAM_MIN_CLUSTER_COUNT) continue;
      views.push({
        domainKey,
        key: cluster.key,
        count: cluster.count,
        members: cluster.signals.map((signal) => {
          const row = rowOfId.get(Number(signal.id));
          return {
            key: row?.key ?? signal.ref,
            summary: row === void 0 ? signal.payload.summary : row.summary ?? excerptForCluster(row.content)
          };
        })
      });
    }
  }
  return views;
}
function toSignalLike(row, domainKey) {
  return {
    id: row.id,
    ts: row.updatedAt,
    packId: domainKey,
    kind: row.kind,
    ref: `memory:${row.id}`,
    payload: { summary: row.summary ?? excerptForCluster(row.content), tags: [] }
  };
}
function excerptForCluster(content) {
  const chars = Array.from(content.trim());
  return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 80).join("")}\u2026`;
}
const RELATIVE_DAY_TOKENS = [
  ["\u524D\u5929", -2],
  ["\u6628\u5929", -1],
  ["\u4ECA\u5929", 0],
  ["\u660E\u5929", 1],
  ["\u540E\u5929", 2]
];
function absolutizeRelativeDates(text, nowMs) {
  let result = text;
  for (const [token, deltaDays] of RELATIVE_DAY_TOKENS) {
    const pattern = new RegExp(`${token}(?!\\(\\d{4}-\\d{2}-\\d{2}\\))`, "gu");
    result = result.replace(pattern, (match) => `${match}(${isoDateOf(nowMs, deltaDays)})`);
  }
  result = result.replace(/(\d+)\s*天前(?!\(\d{4}-\d{2}-\d{2}\))/gu, (match, digits) => `${match}(${isoDateOf(nowMs, -Number(digits))})`);
  result = result.replace(/(\d+)\s*天后(?!\(\d{4}-\d{2}-\d{2}\))/gu, (match, digits) => `${match}(${isoDateOf(nowMs, Number(digits))})`);
  return result;
}
function isoDateOf(nowMs, deltaDays) {
  const date = new Date(nowMs + deltaDays * MS_PER_DAY);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
class DreamParseError extends Error {
  name = "DreamParseError";
  constructor(detail) {
    super(`[memory] Dream \u8F93\u51FA\u4E0D\u53EF\u89E3\u6790:${detail}`);
  }
}
function parseDreamConsolidationOutput(text) {
  const record = parseDreamObject(text);
  const promotions = [];
  const preferences = [];
  const retractions = [];
  let dropped = 0;
  for (const item of asArray(record["promotions"])) {
    const proposal = coercePromotion(item);
    if (proposal === null) dropped += 1;
    else promotions.push(proposal);
  }
  for (const item of asArray(record["preferences"])) {
    const proposal = coercePreference(item);
    if (proposal === null) dropped += 1;
    else preferences.push(proposal);
  }
  for (const item of asArray(record["retractions"])) {
    const proposal = coerceRetraction(item);
    if (proposal === null) dropped += 1;
    else retractions.push(proposal);
  }
  return { promotions, preferences, retractions, dropped };
}
function parseDreamConflictOutput(text) {
  const record = parseDreamObject(text);
  const conflicts = [];
  let dropped = 0;
  for (const item of asArray(record["conflicts"])) {
    const conflict = coerceConflict(item);
    if (conflict === null) dropped += 1;
    else conflicts.push(conflict);
  }
  return { conflicts, dropped };
}
function parseDreamObject(text) {
  const candidates = [text];
  const fence = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  if (fence?.[1] !== void 0) candidates.push(fence[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value;
      }
    } catch {
    }
  }
  throw new DreamParseError(previewOf(text));
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
const PROPOSAL_KEY_MAX = 128;
function coercePromotion(item) {
  if (!isRecord(item)) return null;
  const domainKey = coerceDomainKey(item["domain_key"]);
  if (domainKey === void 0) return null;
  const kind = item["kind"];
  if (kind !== "semantic" && kind !== "procedural") return null;
  return withTextFields(item, (key, content, summary, confidence) => ({
    domainKey,
    kind,
    key,
    content,
    ...summary !== void 0 && { summary },
    ...confidence !== void 0 && { confidence }
  }));
}
function coercePreference(item) {
  if (!isRecord(item)) return null;
  return withTextFields(item, (key, content, summary, confidence) => ({
    key,
    content,
    ...summary !== void 0 && { summary },
    ...confidence !== void 0 && { confidence }
  }));
}
function coerceRetraction(item) {
  if (!isRecord(item)) return null;
  const subject = item["subject"];
  if (typeof subject !== "string" || !isValidDreamSubject(subject)) return null;
  const key = item["key"];
  if (typeof key !== "string" || key.length === 0 || key.length > PROPOSAL_KEY_MAX || /\s/u.test(key)) return null;
  const reason = optionalText(item["reason"]);
  return { subject, key, ...reason !== void 0 && { reason } };
}
function coerceConflict(item) {
  if (!isRecord(item)) return null;
  const subject = item["subject"];
  if (typeof subject !== "string" || !isValidDreamSubject(subject)) return null;
  const key = item["key"];
  if (typeof key !== "string" || key.length === 0 || key.length > PROPOSAL_KEY_MAX || /\s/u.test(key)) return null;
  const file = optionalText(item["file"]);
  const reason = optionalText(item["reason"]);
  return { subject, key, ...file !== void 0 && { file }, ...reason !== void 0 && { reason } };
}
function withTextFields(item, build) {
  const key = item["key"];
  if (typeof key !== "string" || key.length === 0 || key.length > PROPOSAL_KEY_MAX || /\s/u.test(key)) return null;
  const rawContent = item["content"];
  if (typeof rawContent !== "string" || rawContent.trim().length === 0) return null;
  const summary = optionalText(item["summary"]);
  let confidence;
  const rawConfidence = item["confidence"];
  if (typeof rawConfidence === "number" && Number.isFinite(rawConfidence)) {
    confidence = Math.min(1, Math.max(0, rawConfidence));
  } else if (rawConfidence !== void 0) {
    return null;
  }
  return build(key, rawContent.trim(), summary, confidence);
}
function isValidDreamSubject(subject) {
  if (subject === "user") return true;
  if (!subject.startsWith("domain:")) return false;
  return coerceDomainKey(subject.slice("domain:".length)) !== void 0;
}
function optionalText(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
function previewOf(text) {
  const chars = Array.from(text);
  return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 80).join("")}\u2026`;
}
function sampleForReview(key, rate) {
  const normalized = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1;
  if (normalized >= 1) return true;
  if (normalized <= 0) return false;
  return fnv1aUnit(key) < normalized;
}
function fnv1aUnit(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}
function applyDreamConsolidation(memory, output, options) {
  const promotions = { count: 0 };
  const preferences = { count: 0 };
  const retractions = { count: 0 };
  const skipped = [];
  const pending = [];
  const prunedEntries = [];
  const write = (input) => {
    const result = memory.writeEntity(input);
    if (result.record.reviewState === "pending") pending.push(result.record);
  };
  for (const proposal of output.promotions) {
    try {
      write({
        subject: `domain:${proposal.domainKey}`,
        key: proposal.key,
        content: absolutizeRelativeDates(proposal.content, options.runAt),
        ...proposal.summary !== void 0 && { summary: absolutizeRelativeDates(proposal.summary, options.runAt) },
        ...proposal.confidence !== void 0 && { confidence: proposal.confidence },
        kind: proposal.kind,
        scope: "domain",
        domainKey: proposal.domainKey,
        source: "consolidation",
        originSessionId: DREAM_CURSOR_SESSION_ID,
        originTurnRef: `dream:${options.runAt}`
      });
      promotions.count += 1;
    } catch (error) {
      recordSkip(skipped, proposal.key, error, options.logger, "\u664B\u5347\u63D0\u6848\u843D\u5E93\u88AB\u8DF3\u8FC7");
    }
  }
  for (const proposal of output.preferences) {
    try {
      const reviewState = sampleForReview(proposal.key, options.userPromotionSampleRate ?? DEFAULT_USER_PROMOTION_SAMPLE_RATE) ? void 0 : "approved";
      write({
        subject: "user",
        key: proposal.key,
        content: absolutizeRelativeDates(proposal.content, options.runAt),
        ...proposal.summary !== void 0 && { summary: absolutizeRelativeDates(proposal.summary, options.runAt) },
        ...proposal.confidence !== void 0 && { confidence: proposal.confidence },
        kind: "semantic",
        scope: "user",
        source: "consolidation",
        originSessionId: DREAM_CURSOR_SESSION_ID,
        originTurnRef: `dream:${options.runAt}`,
        ...reviewState !== void 0 && { reviewState }
      });
      preferences.count += 1;
    } catch (error) {
      recordSkip(skipped, proposal.key, error, options.logger, "\u504F\u597D\u63D0\u6848\u843D\u5E93\u88AB\u8DF3\u8FC7");
    }
  }
  for (const proposal of output.retractions) {
    try {
      const row = memory.readEntity(proposal.subject, proposal.key);
      if (row === null || row.invalidAt !== null) {
        skipped.push(`${proposal.subject}/${proposal.key}:\u56DE\u6536\u76EE\u6807\u4E0D\u5B58\u5728\u6216\u5DF2\u5931\u6548`);
        continue;
      }
      if (memory.supersede(row.id) !== null) {
        retractions.count += 1;
        prunedEntries.push({ subject: proposal.subject, key: proposal.key, reason: "retracted" });
      }
    } catch (error) {
      recordSkip(skipped, proposal.key, error, options.logger, "\u56DE\u6536\u63D0\u6848\u843D\u5730\u88AB\u8DF3\u8FC7");
    }
  }
  return {
    promotions: promotions.count,
    preferences: preferences.count,
    retractions: retractions.count,
    skipped: skipped.length,
    skipReasons: skipped,
    pending,
    prunedEntries
  };
}
const CONFLICT_MATERIAL_MAX_FILES = 10;
const CONFLICT_MATERIAL_FILE_CHARS = 2e3;
function collectConflictMaterials(options) {
  const files = [];
  if (options.agentsPath !== void 0) {
    const text = readTextBounded(options.agentsPath);
    if (text !== null) files.push({ file: "AGENTS.md", text });
  }
  if (options.notesDir !== void 0) files.push(...readNotesMaterials(options.notesDir));
  return files.length > 0 ? files.slice(0, CONFLICT_MATERIAL_MAX_FILES) : null;
}
function readTextBounded(path, maxChars = CONFLICT_MATERIAL_FILE_CHARS) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const chars = Array.from(trimmed);
  return chars.length <= maxChars ? chars.join("") : `${chars.slice(0, maxChars).join("")}\u2026(\u5DF2\u622A\u65AD)`;
}
function readNotesMaterials(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      pushMaterial(files, entry.name, readTextBounded(join(root, entry.name)));
      continue;
    }
    if (entry.isDirectory()) {
      let sub;
      try {
        sub = readdirSync(join(root, entry.name), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      } catch {
        continue;
      }
      for (const item of sub) {
        if (item.isFile() && item.name.endsWith(".md")) {
          pushMaterial(files, `${entry.name}/${item.name}`, readTextBounded(join(root, entry.name, item.name)));
        }
      }
    }
  }
  return files;
}
function pushMaterial(files, file, text) {
  if (text !== null && files.length < CONFLICT_MATERIAL_MAX_FILES) files.push({ file, text });
}
function applyConflictFlags(memory, conflicts, options) {
  let conflictFlags = 0;
  const skipped = [];
  for (const item of conflicts) {
    try {
      const row = memory.readEntity(item.subject, item.key);
      if (row === null || row.invalidAt !== null) {
        skipped.push(`${item.subject}/${item.key}:\u5BF9\u8D26\u76EE\u6807\u4E0D\u5B58\u5728\u6216\u5DF2\u5931\u6548`);
        continue;
      }
      if (row.summary !== null && row.summary.startsWith(CONFLICT_FLAG_PREFIX)) continue;
      const base = row.summary ?? excerptForCluster(row.content);
      memory.entities.write({
        subject: row.subject,
        key: row.key,
        content: row.content,
        summary: fitSummaryChars(`${CONFLICT_FLAG_PREFIX}(${item.file ?? "\u6307\u4EE4\u6587\u4EF6"}) ${base}`),
        validAt: row.validAt,
        confidence: row.confidence,
        kind: row.kind,
        scope: row.scope,
        ...row.domainKey !== null && { domainKey: row.domainKey },
        // provenance 保留原行出处(顶替后的标注行仍可追溯原始观察)
        ...row.originSessionId !== null && { originSessionId: row.originSessionId },
        ...row.originTurnRef !== null && { originTurnRef: row.originTurnRef },
        reviewState: "approved",
        source: "consolidation"
      });
      conflictFlags += 1;
    } catch (error) {
      recordSkip(skipped, item.key, error, options.logger, "CONFLICT-FLAG \u843D\u5E93\u88AB\u8DF3\u8FC7");
    }
  }
  return { conflictFlags, skipped: skipped.length, skipReasons: skipped };
}
function fitSummaryChars(text, max = 200) {
  const chars = Array.from(text);
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, max).join("")}\u2026`;
}
function pruneMemory(memory, options) {
  const ttlDays = options.ttlDays ?? DEFAULT_EPISODIC_TTL_DAYS;
  const perDomainLimit = options.perDomainLimit ?? DEFAULT_EPISODIC_PER_DOMAIN_LIMIT;
  const halfLifeDays = options.halfLifeDays ?? MEMORY_HALF_LIFE_DAYS;
  const cutoff = options.nowMs - ttlDays * MS_PER_DAY;
  const pruned = [];
  let expired = 0;
  for (const row of memory.entities.listLive()) {
    if (row.kind === "episodic" && row.updatedAt < cutoff) {
      if (memory.supersede(row.id) !== null) {
        expired += 1;
        pruned.push({ subject: row.subject, key: row.key, reason: "expired" });
      }
    }
  }
  const groups = /* @__PURE__ */ new Map();
  for (const row of memory.entities.listLive()) {
    if (row.scope !== "domain" || row.domainKey === null) continue;
    const bucket = groups.get(row.domainKey);
    if (bucket === void 0) groups.set(row.domainKey, [row]);
    else bucket.push(row);
  }
  let evicted = 0;
  const evictedByDomain = [];
  for (const [domainKey, rows] of groups) {
    if (rows.length <= perDomainLimit) continue;
    const ranked = [...rows].sort((a, b) => {
      const left = memoryRecallScore(a, options.nowMs, halfLifeDays);
      const right = memoryRecallScore(b, options.nowMs, halfLifeDays);
      if (left !== right) return left - right;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return a.id - b.id;
    });
    let countInDomain = 0;
    for (const row of ranked.slice(0, rows.length - perDomainLimit)) {
      if (memory.supersede(row.id) !== null) {
        evicted += 1;
        countInDomain += 1;
        pruned.push({ subject: row.subject, key: row.key, reason: "evicted" });
      }
    }
    evictedByDomain.push({ domainKey, count: countInDomain });
  }
  return { expired, evicted, evictedByDomain, pruned };
}
async function maybeRegeneratePortrait(memory, options) {
  const enabled = options.enabled ?? true;
  const currentVersion = options.portraitPath === void 0 ? 0 : readPortraitVersion(options.portraitPath);
  if (!enabled || options.portraitPath === void 0) {
    return { regenerated: false, version: currentVersion, reason: "\u753B\u50CF\u518D\u751F\u6210\u5173\u95ED\u6216\u7F3A\u5199\u5165\u8DEF\u5F84", llmCalls: 0 };
  }
  const userCount = memory.entities.listLive().filter((row) => row.scope === "user").length;
  const lastCount = options.meta.getNumber(PORTRAIT_META_USER_COUNT);
  const lastGenAt = options.meta.getNumber(PORTRAIT_META_GENERATED_AT);
  const dueByAge = lastGenAt === null || options.nowMs - lastGenAt >= PORTRAIT_REGEN_INTERVAL_HOURS * MS_PER_HOUR;
  const dueByCount = lastCount !== null && Math.abs(userCount - lastCount) >= 1;
  if (!dueByAge && !dueByCount) {
    return { regenerated: false, version: currentVersion, reason: "\u672A\u5230\u518D\u751F\u6210\u6761\u4EF6(\u8BA1\u6570\u4E0E\u95F4\u9694\u5747\u672A\u89E6\u53D1)", llmCalls: 0 };
  }
  const version = currentVersion + 1;
  let sectionHints;
  let classifyCalled = false;
  const eligible = memory.entities.listLive().filter(
    (row) => row.scope === "user" && row.kind === "semantic" && row.reviewState === "approved" && row.invalidAt === null
  );
  if (options.classify !== void 0 && eligible.length > 0) {
    classifyCalled = true;
    try {
      sectionHints = await options.classify(eligible);
    } catch (error) {
      options.logger?.warn?.(
        `[memory] \u753B\u50CF LLM \u5F52\u7C7B\u5931\u8D25,\u56DE\u843D\u5173\u952E\u8BCD\u542F\u53D1\u5F0F:${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  const markdown = buildPortrait(memory.entities.listLive(), {
    ...options.registry !== void 0 && { domains: options.registry.list() },
    ...sectionHints !== void 0 && sectionHints.size > 0 ? { sectionHints } : {},
    version,
    now: () => options.nowMs,
    ...options.halfLifeDays !== void 0 && { halfLifeDays: options.halfLifeDays }
  });
  try {
    writeFileSync(options.portraitPath, markdown, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger?.warn?.(`[memory] \u753B\u50CF\u5199\u5165\u5931\u8D25(\u7559\u5F85\u4E0B\u6B21 Dream \u91CD\u8BD5,${options.portraitPath}):${message}`);
    return { regenerated: false, version, reason: `\u753B\u50CF\u5199\u5165\u5931\u8D25:${message}`, llmCalls: classifyCalled ? 1 : 0 };
  }
  options.meta.set(PORTRAIT_META_GENERATED_AT, String(options.nowMs));
  options.meta.set(PORTRAIT_META_USER_COUNT, String(userCount));
  const reason = dueByCount ? `user \u5C42 approved \u8BB0\u5FC6\u6570\u53D8\u5316(${lastCount}\u2192${userCount})` : lastGenAt === null ? "\u9996\u6B21\u751F\u6210" : "\u8DDD\u4E0A\u6B21\u518D\u751F\u6210\u5DF2\u5230 24h";
  return { regenerated: true, version, reason, llmCalls: classifyCalled ? 1 : 0 };
}
async function classifyPortraitSections(ctx, route, records, signal) {
  const { text } = await runCuratorOneShot(
    ctx,
    route,
    PORTRAIT_CLASSIFY_PROMPT,
    buildPortraitClassifyUserText(records),
    PORTRAIT_CLASSIFY_MAX_TOKENS,
    "\u753B\u50CF\u5F52\u7C7B",
    { signal }
  );
  return parsePortraitClassifyOutput(text, records.map((record) => record.id));
}
function readPortraitVersion(portraitPath) {
  let raw;
  try {
    raw = readFileSync(portraitPath, "utf8");
  } catch {
    return 0;
  }
  const match = /^version: (\d+)$/mu.exec(raw);
  if (match === null) return 0;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 0;
}
function buildDreamConsolidationUserText(input) {
  const domainLines = input.orient.domainCounts.map((d) => `- ${d.domainKey}:live ${d.liveCount} \u6761`);
  const episodicLines = input.gathered.rows.map((row) => {
    const scope = `domain:${row.domainKey ?? "default"}`;
    return `- [${scope}] ${row.key} \u2014 ${row.summary ?? excerptForCluster(row.content)}`;
  });
  const clusterLines = input.clusters.flatMap((cluster) => [
    `- \u57DF ${cluster.domainKey},\u6A21\u5F0F ${cluster.key},\u51FA\u73B0 ${cluster.count} \u6B21:`,
    ...cluster.members.map((member) => `  - ${member.key} \u2014 ${member.summary}`)
  ]);
  const truncationNote = input.gathered.truncated ? `(\u5DF2\u6309\u65B0\u8FD1\u622A\u65AD\u81F3 ${input.gathered.maxRows} \u6761)` : "";
  return [
    "## \u5F53\u524D\u76D8\u70B9(Orient)",
    `- user \u5C42 live \u8BB0\u5FC6:${input.orient.userLiveCount} \u6761;\u5F85\u5BA1(pending):${input.orient.pendingCount} \u6761`,
    `- \u7D22\u5F15\u89C4\u6A21:\u7EA6 ${input.orient.indexTokens} token`,
    "- \u5404\u57DF live \u8BB0\u5FC6:",
    domainLines.length > 0 ? domainLines.join("\n") : "- (\u65E0)",
    "",
    `## \u7A97\u53E3\u671F episodic \u8BB0\u5F55(\u81EA ${new Date(input.gathered.windowStart).toISOString()} \u8D77,\u65B0\u8FD1\u4F18\u5148${truncationNote})`,
    episodicLines.length > 0 ? episodicLines.join("\n") : "(\u65E0)",
    "",
    "## \u91CD\u590D\u6A21\u5F0F\u7C07(\u57DF\u5185\u664B\u5347\u63D0\u6848\u53EA\u80FD\u51FA\u81EA\u8FD9\u91CC;\u51FA\u73B0\u6B21\u6570 \u22652 \u624D\u5217\u51FA)",
    clusterLines.length > 0 ? clusterLines.join("\n") : "(\u65E0)",
    "",
    "## \u73B0\u6709\u8BB0\u5FC6\u6E05\u5355(\u67E5\u91CD;retractions \u7684 subject/key \u987B\u51FA\u81EA\u8FD9\u91CC)",
    input.manifest,
    "",
    `## \u5F53\u524D\u65E5\u671F:${isoDateOf(input.nowMs, 0)}(\u76F8\u5BF9\u65E5\u671F\u5FC5\u987B\u6362\u7B97\u4E3A\u7EDD\u5BF9\u65E5\u671F)`
  ].join("\n");
}
function buildDreamConflictUserText(input) {
  return [
    "## \u6307\u4EE4\u6587\u4EF6(\u5BF9\u8D26\u57FA\u51C6)",
    ...input.materials.map((material) => `### ${material.file}
${material.text}`),
    "",
    "## \u8BB0\u5FC6\u6E05\u5355(\u9010\u6761\u6838\u5BF9;subject \u5F62\u6001=user \u6216 domain:<\u57DF\u952E>)",
    input.manifest
  ].join("\n");
}
function createDreamTask(options) {
  return async (snapshot, signal) => {
    const nowMs = options.now?.() ?? snapshot.endedAt;
    const orient = orientMemory(options.memory, {
      now: () => nowMs,
      ...options.halfLifeDays !== void 0 && { halfLifeDays: options.halfLifeDays }
    });
    const gathered = gatherEpisodicWindow(options.memory, {
      windowStart: snapshot.windowStart ?? nowMs - (options.intervalMs ?? DEFAULT_DREAM_INTERVAL_HOURS * MS_PER_HOUR),
      ...options.maxTurns !== void 0 && { maxRows: options.maxTurns }
    });
    const route = options.route ?? await resolveCuratorRoute(options.ctx, options.model);
    let llmCalls = 0;
    const clusters = clusterEpisodicRows(gathered.rows);
    const manifest = buildMemoryManifest(options.memory.entities.listLive());
    const { text: consolidationText } = await runCuratorOneShot(
      options.ctx,
      route,
      DREAM_CONSOLIDATION_PROMPT,
      buildDreamConsolidationUserText({ orient, gathered, clusters, manifest, nowMs }),
      options.maxTokens ?? DEFAULT_DREAM_CONSOLIDATION_MAX_TOKENS,
      "\u6574\u56FA",
      { signal }
    );
    llmCalls += 1;
    const consolidation = parseDreamConsolidationOutput(consolidationText);
    const applied = applyDreamConsolidation(options.memory, consolidation, {
      runAt: nowMs,
      ...options.userPromotionSampleRate !== void 0 && { userPromotionSampleRate: options.userPromotionSampleRate },
      ...options.logger !== void 0 && { logger: options.logger }
    });
    let conflictFlags = 0;
    let conflictSkipped = 0;
    const skipReasons = [...applied.skipReasons];
    const materials = collectConflictMaterials(options);
    if (materials !== null) {
      const { text: conflictText } = await runCuratorOneShot(
        options.ctx,
        route,
        DREAM_CONFLICT_PROMPT,
        buildDreamConflictUserText({ materials, manifest }),
        DEFAULT_DREAM_CONFLICT_MAX_TOKENS,
        "\u5BF9\u8D26",
        { signal }
      );
      llmCalls += 1;
      const conflicts = parseDreamConflictOutput(conflictText);
      const flags = applyConflictFlags(options.memory, conflicts.conflicts, {
        runAt: nowMs,
        ...options.logger !== void 0 && { logger: options.logger }
      });
      conflictFlags = flags.conflictFlags;
      conflictSkipped = flags.skipped;
      skipReasons.push(...flags.skipReasons);
    }
    signal.throwIfAborted();
    const prune = pruneMemory(options.memory, {
      nowMs,
      ...options.ttlDays !== void 0 && { ttlDays: options.ttlDays },
      ...options.perDomainLimit !== void 0 && { perDomainLimit: options.perDomainLimit },
      ...options.halfLifeDays !== void 0 && { halfLifeDays: options.halfLifeDays }
    });
    const portrait = await maybeRegeneratePortrait(options.memory, {
      meta: options.meta,
      ...options.portraitPath !== void 0 && { portraitPath: options.portraitPath },
      ...options.registry !== void 0 && { registry: options.registry },
      ...options.portraitEnabled !== void 0 && { enabled: options.portraitEnabled },
      ...options.halfLifeDays !== void 0 && { halfLifeDays: options.halfLifeDays },
      nowMs,
      ...options.logger !== void 0 && { logger: options.logger },
      // T-C LLM 归类(归类器内部 due 才触发 curator 调用;失败回落启发式)
      classify: (records) => classifyPortraitSections(options.ctx, route, records, signal)
    });
    llmCalls += portrait.llmCalls;
    const pendingItems = applied.pending.map((record) => ({
      id: record.id,
      subject: record.subject,
      key: record.key,
      summary: record.summary ?? ""
    }));
    const dreamEntry = {
      runAt: nowMs,
      promotions: applied.promotions,
      preferences: applied.preferences,
      retractions: applied.retractions,
      conflictFlags,
      expired: prune.expired,
      evicted: prune.evicted,
      portraitRegenerated: portrait.regenerated,
      llmCalls,
      skipped: applied.skipped + conflictSkipped,
      skipReasons,
      pending: pendingItems,
      pruned: [...applied.prunedEntries, ...prune.pruned]
    };
    options.audit?.recordDream(dreamEntry);
    return {
      kind: "ran",
      detail: `Dream \u56DB\u9636\u6BB5\u5B8C\u6210:Orient(user ${orient.userLiveCount},\u7D22\u5F15 ${orient.indexTokens}t) Gather(${gathered.rows.length} \u6761${gathered.truncated ? ",\u5DF2\u622A\u65AD" : ""}) Consolidate(\u664B\u5347 ${applied.promotions}/\u504F\u597D ${applied.preferences}/\u56DE\u6536 ${applied.retractions}/FLAG ${conflictFlags}/\u8DF3 ${applied.skipped + conflictSkipped}) Prune(TTL ${prune.expired}/\u6324\u51FA ${prune.evicted}) \u753B\u50CF${portrait.regenerated ? ` v${portrait.version}` : " \u672A\u53D8"}(${route.provider}/${route.model})`
    };
  };
}
function recordSkip(skipped, key, error, logger, label) {
  const message = error instanceof Error ? error.message : String(error);
  skipped.push(`${key}:${message}`);
  logger?.warn?.(`[memory] ${label}(${key}):${message}`);
}
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
export {
  CONFLICT_FLAG_PREFIX,
  DEFAULT_DREAM_CONFLICT_MAX_TOKENS,
  DEFAULT_DREAM_CONSOLIDATION_MAX_TOKENS,
  DEFAULT_DREAM_MAX_TURNS,
  DEFAULT_EPISODIC_PER_DOMAIN_LIMIT,
  DEFAULT_EPISODIC_TTL_DAYS,
  DEFAULT_USER_PROMOTION_SAMPLE_RATE,
  DREAM_CONFLICT_PROMPT,
  DREAM_CONSOLIDATION_PROMPT,
  DREAM_MIN_CLUSTER_COUNT,
  DreamParseError,
  PORTRAIT_META_GENERATED_AT,
  PORTRAIT_META_USER_COUNT,
  PORTRAIT_REGEN_INTERVAL_HOURS,
  absolutizeRelativeDates,
  applyConflictFlags,
  applyDreamConsolidation,
  buildDreamConflictUserText,
  buildDreamConsolidationUserText,
  clusterEpisodicRows,
  collectConflictMaterials,
  createDreamTask,
  gatherEpisodicWindow,
  maybeRegeneratePortrait,
  orientMemory,
  parseDreamConflictOutput,
  parseDreamConsolidationOutput,
  pruneMemory,
  sampleForReview
};
