import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { BlockAssembler, LlmError } from "@deepseek-ai/dsh-llm";
import { deepFreeze } from "@deepseek-ai/dsh-util-values";
import { buildMemoryApprovalCard, buildSessionDigest, MEMORY_REVIEW_GRADE } from "./approval.js";
import { coerceDomainKey } from "./entity-store.js";
import { DEFAULT_DOMAIN_TAG_MAX_TOKENS, DOMAIN_TAGGING_PROMPT, buildDomainTaggingUserText } from "./domain.js";
import {
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_DEDUP_NOOP_OVERLAP,
  MEMORY_GM1_JUDGE_MIN_OVERLAP,
  mergeMemoryContents,
  tokenOverlapRatio
} from "./memory.js";
const EXTRACTION_PROMPT = [
  "# \u8BB0\u5FC6\u63D0\u53D6(curator,\u4F1A\u8BDD\u5C3E\u6574\u56FA)",
  "",
  "\u4F60\u662F\u4E00\u6B21\u6027\u8BB0\u5FC6\u63D0\u53D6\u5668\u3002\u5206\u6790\u4E0B\u65B9\u300C\u4F1A\u8BDD\u5FEB\u7167\u300D,\u5BF9\u7167\u300C\u73B0\u6709\u8BB0\u5FC6\u6E05\u5355\u300D,\u53EA\u63D0\u51FA\u503C\u5F97\u8DE8\u4F1A\u8BDD\u957F\u671F\u4FDD\u7559\u7684\u8BB0\u5FC6\u63D0\u6848\u3002\u4F60\u6CA1\u6709\u5DE5\u5177\u3001\u6CA1\u6709\u6587\u4EF6\u7CFB\u7EDF\u8BBF\u95EE\u6743,\u4E5F\u4E0D\u9700\u8981\u4EFB\u4F55\u9A8C\u8BC1:\u53EA\u7528\u7ED9\u51FA\u7684\u6750\u6599\u5224\u65AD,\u4E0D\u5F97\u5F15\u7528\u6216\u81C6\u9020\u6750\u6599\u4E4B\u5916\u7684\u4FE1\u606F,\u4E0D\u5F97\u5047\u88C5\u5DF2\u67E5\u8BC1\u3002",
  "",
  "## \u63D0\u53D6\u7EAA\u5F8B",
  "",
  "- \u53EA\u63D0\u53D6\u786E\u5B9A\u5BF9\u540E\u7EED\u4F1A\u8BDD\u6709\u5E2E\u52A9\u7684\u5185\u5BB9;\u62FF\u4E0D\u51C6\u5C31\u4E0D\u63D0\u53D6\u3002\u7528\u6237\u753B\u50CF(scope=user)\u63D0\u6848\u5C24\u5176\u4FDD\u5B88\u3002",
  "- \u4ED3\u5E93\u6587\u6863\u3001AGENTS.md\u3001NOTES \u5DF2\u8BB0\u5F55\u7684\u5185\u5BB9\u4E0D\u63D0\u53D6;\u53EA\u5BF9\u672C\u6B21\u4F1A\u8BDD\u6709\u610F\u4E49\u3001\u6CA1\u6709\u957F\u671F\u4EF7\u503C\u7684\u5185\u5BB9\u4E0D\u63D0\u53D6\u3002",
  "- \u4E00\u6761\u8BB0\u5FC6\u4E00\u4E2A\u4E8B\u5B9E,\u6B63\u6587\u81EA\u5305\u542B\u3002",
  "- \u76F8\u5BF9\u65E5\u671F(\u300C\u4E0B\u5468\u300D\u300C\u6628\u5929\u300D)\u6362\u7B97\u4E3A\u7EDD\u5BF9\u65E5\u671F;\u8D1F\u5411\u63AA\u8F9E\u8F6C\u4E3A\u6B63\u5411(\u8BB0\u300C\u5468\u62A5\u7528\u4E2D\u6587\u300D,\u4E0D\u8BB0\u300C\u5468\u62A5\u4E0D\u7528\u82F1\u6587\u300D)\u3002",
  "- \u4EE5\u300C[\u538B\u7F29\u68C0\u67E5\u70B9(\u4E8C\u624B\u6458\u8981)]\u300D\u6807\u6CE8\u7684\u5185\u5BB9\u6765\u81EA\u538B\u7F29\u68C0\u67E5\u70B9:\u5B83\u662F\u4E8C\u624B\u6458\u8981,\u53EA\u4F5C\u7406\u89E3\u4F1A\u8BDD\u4E0A\u4E0B\u6587\u7684 episodic \u7EBF\u7D22;\u5176\u4E2D\u6CA1\u6709\u539F\u59CB\u8BC1\u636E(\u7528\u6237\u539F\u8BDD\u3001\u5DE5\u5177\u7ED3\u679C)\u652F\u6491\u7684\u65AD\u8A00,\u4E0D\u5F97\u63D0\u53D6\u4E3A semantic/procedural\u3002",
  "- \u5199\u5165\u524D\u5148\u5BF9\u7167\u73B0\u6709\u8BB0\u5FC6\u6E05\u5355\u67E5\u91CD:\u5185\u5BB9\u5DF2\u88AB\u65E2\u6709\u6761\u76EE\u8986\u76D6\u65F6\u4E0D\u91CD\u590D\u63D0\u6848;\u5E94\u66F4\u65B0\u65F6\u7528 update \u5E76\u6CBF\u7528\u65E2\u6709\u6761\u76EE\u7684 key,\u4E0D\u8981\u65B0\u5EFA\u91CD\u590D\u6761\u76EE\u3002",
  "- \u7528\u6237\u660E\u786E\u8BF4\u300C\u8BB0\u4F4F\u2026\u300D\u65F6,\u7ACB\u5373\u4E3A\u8BE5\u5185\u5BB9\u4EA7\u51FA add/update \u63D0\u6848;\u7528\u6237\u660E\u786E\u8981\u6C42\u5FD8\u8BB0\u67D0\u6761\u8BB0\u5FC6\u65F6,\u7ACB\u5373\u5BF9\u65E2\u6709\u6761\u76EE\u4EA7\u51FA forget \u63D0\u6848(\u5F15\u7528\u5176 key)\u3002\u9664\u6B64\u4E4B\u5916\u7981\u6B62\u63D0\u51FA forget\u2014\u2014\u9057\u5FD8\u53EA\u80FD\u51FA\u4E8E\u7528\u6237\u663E\u5F0F\u8981\u6C42\u3002",
  "",
  "## \u8F93\u51FA\u683C\u5F0F(\u4E25\u683C)",
  "",
  "- \u6CA1\u6709\u503C\u5F97\u4FDD\u5B58\u7684\u5185\u5BB9\u65F6,\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u884C:Nothing to save",
  "- \u6709\u63D0\u6848\u65F6,\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u4E2A JSON \u6570\u7EC4,\u4E0D\u9644\u5E26\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u6CE8\u91CA\u6216\u4EE3\u7801\u5757\u56F4\u680F:",
  '  [{"op":"add","scope":"domain","kind":"semantic","domain_key":"deploy","key":"deploy-blue-green","content":"\u90E8\u7F72\u91C7\u7528\u84DD\u7EFF\u7B56\u7565:\u5148\u8D77\u65B0\u5B9E\u4F8B,\u5065\u5EB7\u68C0\u67E5\u901A\u8FC7\u540E\u5207\u6D41\u91CF\u3002","summary":"\u90E8\u7F72\u7528\u84DD\u7EFF","confidence":0.8}]',
  "- \u5B57\u6BB5\u53E3\u5F84:",
  "  - op:add(\u65B0\u5EFA)/ update(\u66F4\u65B0\u65E2\u6709\u6761\u76EE,\u6CBF\u7528\u5176 key)/ forget(\u5220\u9664\u65E2\u6709\u6761\u76EE,\u5F15\u7528\u5176 key)",
  "  - scope:user(\u7528\u6237\u753B\u50CF\u5C42,\u8DE8\u9879\u76EE\u7684\u7528\u6237\u504F\u597D\u4E0E\u4E60\u60EF)/ domain(\u5F53\u524D\u5DE5\u4F5C\u57DF\u7684\u4E8B\u5B9E\u4E0E\u7ED3\u8BBA)",
  "  - kind:semantic(\u4E8B\u5B9E)/ episodic(\u4F1A\u8BDD\u4E8B\u4EF6\u8BB0\u5F55)/ procedural(\u600E\u4E48\u505A:\u6D41\u7A0B\u3001\u6B65\u9AA4\u3001\u65B9\u6CD5)",
  "  - domain_key:kebab-case \u57DF\u952E;scope=domain \u65F6\u5FC5\u586B,scope=user \u65F6\u7701\u7565",
  "  - key:\u7A33\u5B9A\u8BB0\u5FC6\u952E,\u4E0D\u542B\u7A7A\u767D;add \u81EA\u62DF,update/forget \u6CBF\u7528\u65E2\u6709\u6761\u76EE\u7684 key",
  "  - content:\u8BB0\u5FC6\u6B63\u6587,\u4E00\u4E2A\u4E8B\u5B9E\u3001\u81EA\u5305\u542B;forget \u65F6\u53EF\u7701\u7565",
  "  - summary:\u53EF\u9009,\u4E00\u53E5\u8BDD\u6458\u8981",
  "  - confidence:\u53EF\u9009,0 \u5230 1 \u7684\u7F6E\u4FE1\u5EA6"
].join("\n");
const NOTHING_TO_SAVE_MARKER = "Nothing to save";
const DEFAULT_CURATOR_MODEL = "deepseek-flash";
const FALLBACK_CURATOR_PROVIDER = "deepseek";
const DEFAULT_EXTRACTION_MAX_TOKENS = 2048;
async function resolveCuratorRoute(ctx, model) {
  const target = model ?? DEFAULT_CURATOR_MODEL;
  const discovered = await discoverProvider(ctx, target);
  return { provider: discovered ?? FALLBACK_CURATOR_PROVIDER, model: target };
}
async function discoverProvider(ctx, model) {
  try {
    for (const provider of ctx.llm.listProviders()) {
      try {
        const models = await ctx.llm.listModels(provider.id);
        if (models.some((entry) => entry.id === model)) return provider.id;
      } catch {
      }
    }
  } catch {
  }
  return void 0;
}
async function runExtractionCall(ctx, route, userText, options = {}) {
  const maxTokens = options.maxTokens ?? DEFAULT_EXTRACTION_MAX_TOKENS;
  const { text, usage } = await runCuratorOneShot(ctx, route, EXTRACTION_PROMPT, userText, maxTokens, "\u63D0\u53D6", options);
  return { text, route, maxTokens, ...usage !== void 0 && { usage } };
}
async function runCuratorOneShot(ctx, route, system, userText, maxTokens, label, options) {
  const signal = options.signal;
  const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, signal);
  const messages = [{ role: "user", content: [{ type: "text", text: userText }] }];
  const streamOptions = deepFreeze({
    ...call.config,
    system,
    messages,
    maxTokens,
    ...signal !== void 0 ? { signal } : {}
  });
  const assembler = new BlockAssembler();
  for await (const chunk of call.stream(streamOptions)) {
    signal?.throwIfAborted();
    assembler.push(chunk);
  }
  signal?.throwIfAborted();
  const error = finishError(assembler.finish, label);
  if (error !== void 0) throw error;
  const text = blocksToText(assembler.blocks());
  if (text.trim().length === 0) throw new Error(`[memory] ${label}\u8F93\u51FA\u4E3A\u7A7A\u6587\u672C(\u6A21\u578B\u672A\u4EA7\u51FA\u4EFB\u4F55 text \u5757)`);
  return { text, ...assembler.usage !== void 0 && { usage: assembler.usage } };
}
function finishError(finish, label) {
  switch (finish.kind) {
    case "error":
    case "aborted": {
      return LlmError.fromFailure(finish.failure);
    }
    case "max-tokens": {
      const truncated = new Error(`[memory] ${label}\u8F93\u51FA\u5728 token \u4E0A\u9650\u5904\u622A\u65AD(\u8F93\u51FA\u4E0D\u5B8C\u6574)`);
      truncated.code = "MAX_TOKENS";
      return truncated;
    }
    default:
      return void 0;
  }
}
function blocksToText(blocks) {
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}
const CONTRADICTION_JUDGE_PROMPT = [
  "# \u8BB0\u5FC6\u4E00\u81F4\u6027\u5224\u5B9A(curator,Gm1 \u4E00\u81F4\u6027\u95F8)",
  "",
  "\u4F60\u662F\u8BB0\u5FC6\u4E00\u81F4\u6027\u5224\u5B9A\u5668\u3002\u5224\u65AD\u4E0B\u65B9\u300C\u65B0\u63D0\u6848\u300D\u4E0E\u300C\u65E2\u6709\u8BB0\u5FC6\u300D\u4E24\u6BB5\u6587\u5B57\u7684\u5173\u7CFB\u3002\u4F60\u6CA1\u6709\u5DE5\u5177\u3001\u6CA1\u6709\u6587\u4EF6\u7CFB\u7EDF\u8BBF\u95EE\u6743,\u4E5F\u4E0D\u9700\u8981\u4EFB\u4F55\u9A8C\u8BC1:\u53EA\u7528\u7ED9\u51FA\u7684\u4E24\u6BB5\u6587\u5B57\u5224\u65AD,\u4E0D\u5F97\u5F15\u7528\u6216\u81C6\u9020\u5916\u90E8\u4FE1\u606F,\u4E0D\u5F97\u5047\u88C5\u5DF2\u67E5\u8BC1\u3002",
  "",
  "## \u5224\u5B9A\u53E3\u5F84(\u8F93\u51FA\u6709\u4E14\u4EC5\u6709\u4E00\u884C)",
  "",
  "- contradiction:\u4E24\u8005\u5BF9\u540C\u4E00\u4E3B\u9898\u7ED9\u51FA\u4E0D\u76F8\u5BB9\u7684\u8BF4\u6CD5,\u91C7\u7EB3\u65B0\u63D0\u6848\u5219\u65E7\u8BB0\u5FC6\u5FC5\u987B\u4F5C\u5E9F(\u4F8B:\u300C\u5468\u62A5\u7528\u4E2D\u6587\u300D\u4E0E\u300C\u5468\u62A5\u6539\u7528\u82F1\u6587\u300D)\u3002",
  "- complementary:\u4E24\u8005\u4E92\u8865,\u6216\u662F\u5BF9\u540C\u4E00\u4E8B\u5B9E\u7684\u8865\u5145\u7EC6\u5316,\u5E94\u5408\u5E76\u8FDB\u65E2\u6709\u6761\u76EE(\u4F8B:\u300C\u5468\u62A5\u7528\u4E2D\u6587\u300D\u4E0E\u300C\u5468\u62A5\u7528\u4E2D\u6587\u5E76\u9644\u56FE\u8868\u300D)\u3002",
  "- unrelated:\u91CD\u53E0\u53EA\u662F\u7528\u8BCD\u5DE7\u5408,\u4E3B\u9898\u4E0D\u540C,\u65B0\u63D0\u6848\u5E94\u72EC\u7ACB\u4FDD\u7559(\u4F8B:\u300C\u5468\u62A5\u7528\u4E2D\u6587\u300D\u4E0E\u300C\u754C\u9762\u7528\u4E2D\u6587\u300D)\u3002",
  "",
  "## \u8F93\u51FA\u683C\u5F0F(\u4E25\u683C)",
  "",
  "\u53EA\u8F93\u51FA contradiction\u3001complementary\u3001unrelated \u4E09\u4E2A\u8BCD\u4E4B\u4E00,\u4E0D\u9644\u5E26\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u6CE8\u91CA\u6216\u4EE3\u7801\u5757\u56F4\u680F\u3002"
].join("\n");
const DEFAULT_JUDGMENT_MAX_TOKENS = 32;
const GM1_VERDICTS = ["contradiction", "complementary", "unrelated"];
function parseGm1Verdict(text) {
  const lowered = text.trim().toLowerCase();
  let found;
  for (const verdict of GM1_VERDICTS) {
    const at = lowered.indexOf(verdict);
    if (at >= 0 && (found === void 0 || at < found.at)) found = { verdict, at };
  }
  if (found === void 0) throw new Error(`[memory] Gm1 \u5224\u5B9A\u8F93\u51FA\u4E0D\u53EF\u89E3\u6790:${previewOf(lowered)}`);
  return found.verdict;
}
function buildJudgmentUserText(incoming, existing) {
  return [
    "## \u65B0\u63D0\u6848",
    incoming,
    "",
    `## \u65E2\u6709\u8BB0\u5FC6(${existing.subject}/${existing.key})`,
    existing.content
  ].join("\n");
}
function createGm1Judge(ctx, route, options = {}) {
  const maxTokens = options.maxTokens ?? DEFAULT_JUDGMENT_MAX_TOKENS;
  return async (incoming, existing, signal) => {
    const { text } = await runCuratorOneShot(
      ctx,
      route,
      CONTRADICTION_JUDGE_PROMPT,
      buildJudgmentUserText(incoming, existing),
      maxTokens,
      "\u5224\u5B9A",
      { ...signal !== void 0 && { signal } }
    );
    return parseGm1Verdict(text);
  };
}
function createDomainTagger(ctx, route, options = {}) {
  const maxTokens = options.maxTokens ?? DEFAULT_DOMAIN_TAG_MAX_TOKENS;
  return async (input) => {
    const { text } = await runCuratorOneShot(
      ctx,
      route,
      DOMAIN_TAGGING_PROMPT,
      buildDomainTaggingUserText(input),
      maxTokens,
      "\u6253\u6807",
      {}
    );
    return text;
  };
}
class ExtractionParseError extends Error {
  name = "ExtractionParseError";
  constructor(detail) {
    super(`[memory] \u63D0\u53D6\u8F93\u51FA\u4E0D\u53EF\u89E3\u6790:${detail}`);
  }
}
function parseExtractionOutput(text) {
  const trimmed = text.trim();
  if (trimmed === NOTHING_TO_SAVE_MARKER || trimmed === `${NOTHING_TO_SAVE_MARKER}.`) {
    return { kind: "nothing-to-save" };
  }
  const value = parseLooseJsonArray(trimmed);
  if (value === void 0) throw new ExtractionParseError(previewOf(trimmed));
  if (!Array.isArray(value)) throw new ExtractionParseError(`\u9876\u5C42\u4E0D\u662F JSON \u6570\u7EC4:${previewOf(trimmed)}`);
  const proposals = [];
  let dropped = 0;
  for (const item of value) {
    const proposal = coerceProposal(item);
    if (proposal === null) {
      dropped += 1;
      continue;
    }
    proposals.push(proposal);
  }
  return { kind: "proposals", proposals, dropped };
}
function parseLooseJsonArray(trimmed) {
  const candidates = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed);
  if (fence?.[1] !== void 0) candidates.push(fence[1].trim());
  const firstBracket = trimmed.indexOf("[");
  const lastBracket = trimmed.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(trimmed.slice(firstBracket, lastBracket + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
    }
  }
  return void 0;
}
function previewOf(text) {
  const chars = Array.from(text);
  return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 80).join("")}\u2026`;
}
const PROPOSAL_KEY_MAX = 128;
function coerceProposal(item) {
  if (!isRecord(item)) return null;
  const { op, scope, kind } = item;
  if (op !== "add" && op !== "update" && op !== "forget") return null;
  if (scope !== "user" && scope !== "domain") return null;
  if (kind !== "semantic" && kind !== "episodic" && kind !== "procedural") return null;
  const key = item["key"];
  if (typeof key !== "string" || key.length === 0 || key.length > PROPOSAL_KEY_MAX || /\s/u.test(key)) return null;
  const rawContent = item["content"];
  const content = typeof rawContent === "string" ? rawContent : "";
  if (op !== "forget" && content.trim().length === 0) return null;
  const rawSummary = item["summary"];
  const summary = typeof rawSummary === "string" && rawSummary.trim().length > 0 ? rawSummary.trim() : void 0;
  const rawConfidence = item["confidence"];
  let confidence;
  if (typeof rawConfidence === "number" && Number.isFinite(rawConfidence)) {
    confidence = Math.min(1, Math.max(0, rawConfidence));
  } else if (rawConfidence !== void 0) {
    return null;
  }
  const domainKey = scope === "domain" ? coerceDomainKey(item["domain_key"]) : void 0;
  return {
    op,
    scope,
    kind,
    ...domainKey !== void 0 && { domainKey },
    key,
    content,
    ...summary !== void 0 && { summary },
    ...confidence !== void 0 && { confidence }
  };
}
function isCompactionCheckpointSource(source) {
  return isRecord(source) && source["kind"] === "compact-checkpoint";
}
const CHECKPOINT_TRANSCRIPT_PREFIX = "[\u538B\u7F29\u68C0\u67E5\u70B9(\u4E8C\u624B\u6458\u8981)] ";
function sessionLogHasCheckpoint(logText) {
  for (const line of logText.split("\n")) {
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || event["type"] !== "user/message") continue;
    const data = event["data"];
    if (isRecord(data) && isCompactionCheckpointSource(data["source"])) return true;
  }
  return false;
}
const EXTRACTION_RECENT_MESSAGES = 60;
const EXTRACTION_MAX_TRANSCRIPT_CHARS = 24e3;
const MAX_SESSION_LOG_BYTES = 8 * 1024 * 1024;
const ZSTD_MAGIC = 4247762216;
function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset === buffer.length) break;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) break;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    let lastBlock = false;
    for (; ; ) {
      if (buffer.length - offset < 3) {
        lastBlock = true;
        break;
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      lastBlock = (blockHeader & 1) !== 0;
      const blockType = blockHeader >>> 1 & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        lastBlock = false;
        break;
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        lastBlock = true;
        break;
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (!lastBlock) break;
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}
function decodeZstdLog(buffer) {
  const parts = [];
  for (const frame of scanZstdFrames(buffer)) {
    parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString("utf8"));
  }
  return parts.join("");
}
function buildSessionTranscript(logText, options = {}) {
  const recent = options.recentMessages ?? EXTRACTION_RECENT_MESSAGES;
  const maxChars = options.maxChars ?? EXTRACTION_MAX_TRANSCRIPT_CHARS;
  const entries = [];
  for (const line of logText.split("\n")) {
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    const data = event["data"];
    if (!isRecord(data)) continue;
    if (event["type"] === "user/message") {
      if (isRecord(data["source"]) && data["source"]["kind"] === "user") {
        const text = textBlocksOf(data["content"]);
        if (text.length > 0) entries.push(`[\u7528\u6237] ${text}`);
        continue;
      }
      if (isCompactionCheckpointSource(data["source"])) {
        const text = textBlocksOf(data["content"]);
        if (text.length > 0) entries.push(`${CHECKPOINT_TRANSCRIPT_PREFIX}${text}`);
      }
      continue;
    }
    if (event["type"] === "assistant/message") {
      const message = data["message"];
      if (isRecord(message)) {
        const text = textBlocksOf(message["content"]);
        if (text.length > 0) entries.push(`[\u52A9\u624B] ${text}`);
      }
    }
  }
  let kept = entries.slice(-recent);
  let droppedCount = entries.length - kept.length;
  while (kept.length > 0 && kept.reduce((total, entry) => total + entry.length, 0) > maxChars) {
    kept = kept.slice(1);
    droppedCount += 1;
  }
  if (droppedCount > 0) return [`(\u66F4\u65E9\u7684 ${droppedCount} \u6761\u6D88\u606F\u5DF2\u622A\u65AD)`, ...kept].join("\n");
  return kept.join("\n");
}
function textBlocksOf(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      if (block["text"].trim().length > 0) parts.push(block["text"].trim());
    }
  }
  return parts.join(" ");
}
const EXTRACTION_MANIFEST_MAX_ROWS = 200;
const MANIFEST_EXCERPT_CHARS = 40;
function buildMemoryManifest(records, maxRows = EXTRACTION_MANIFEST_MAX_ROWS) {
  if (records.length === 0) return "(\u65E0)";
  const lines = [];
  for (const record of records.slice(0, maxRows)) {
    const scope = record.scope === "user" ? "user" : `domain:${record.domainKey ?? "default"}`;
    lines.push(`- [${scope}/${record.kind}] ${record.key}:${record.summary ?? excerptOf(record.content)}(confidence ${record.confidence.toFixed(2)})`);
  }
  if (records.length > maxRows) lines.push(`- \u2026\u2026(\u53E6\u6709 ${records.length - maxRows} \u6761\u7701\u7565)`);
  return lines.join("\n");
}
function excerptOf(content) {
  const chars = Array.from(content.trim());
  return chars.length <= MANIFEST_EXCERPT_CHARS ? chars.join("") : `${chars.slice(0, MANIFEST_EXCERPT_CHARS).join("")}\u2026`;
}
function buildExtractionUserText(input) {
  return [
    "## \u4F1A\u8BDD\u5FEB\u7167(\u53EA\u4F9D\u636E\u4EE5\u4E0B\u6750\u6599\u63D0\u53D6)",
    input.transcript.length === 0 ? "(\u672C\u6BB5\u4F1A\u8BDD\u65E0\u7528\u6237/\u52A9\u624B\u6587\u672C)" : input.transcript,
    "",
    "## \u73B0\u6709\u8BB0\u5FC6\u6E05\u5355(\u63D0\u6848\u524D\u67E5\u91CD;update/forget \u987B\u6CBF\u7528\u5176\u4E2D key)",
    input.manifest
  ].join("\n");
}
async function applyExtractionProposals(memory, proposals, provenance, logger, gm1) {
  const counts = { add: 0, update: 0, noop: 0, forgotten: 0, superseded: 0, skipped: 0 };
  const skipReasons = [];
  const pending = [];
  const tally = (result) => {
    if (result.decision === "add") counts.add += 1;
    else if (result.decision === "update") counts.update += 1;
    else counts.noop += 1;
  };
  const write = (input) => {
    const result = memory.writeEntity(input);
    if (result.record.reviewState === "pending") pending.push(result.record);
    return result;
  };
  for (const proposal of proposals) {
    try {
      if (proposal.op === "forget") {
        counts.forgotten += memory.forget(subjectOf(proposal), proposal.key).forgotten;
        continue;
      }
      if (proposal.op === "add" && gm1 !== void 0) {
        const candidate = findGm1Candidate(memory, proposal);
        if (candidate !== void 0) {
          let verdict;
          try {
            verdict = await gm1.judge(proposal.content, candidate.row, gm1.signal);
          } catch (error) {
            counts.skipped += 1;
            const reason = error instanceof Error ? error.message : String(error);
            skipReasons.push(`${proposal.key}:Gm1 \u5224\u5B9A\u5931\u8D25\u62E6\u622A(fail-closed):${reason}`);
            logger?.warn?.(`[memory] Gm1 \u5224\u5B9A\u8C03\u7528\u5931\u8D25,\u63D0\u6848\u62E6\u622A\u4E0D\u843D\u5E93(${proposal.key}):${reason}`);
            continue;
          }
          if (verdict === "contradiction") {
            tally(write({ ...writeInputOf(proposal, provenance), skipCrossKeyDedup: true }));
            if (memory.supersede(candidate.row.id) !== null) counts.superseded += 1;
            continue;
          }
          if (verdict === "complementary") {
            const { row } = candidate;
            const merged = mergeMemoryContents(row.content, proposal.content);
            const summary = proposal.summary ?? row.summary;
            tally(write({
              subject: row.subject,
              key: row.key,
              content: merged,
              ...summary !== null && { summary },
              confidence: Math.max(row.confidence, proposal.confidence ?? 0.8),
              kind: row.kind,
              scope: row.scope,
              ...row.domainKey !== null && { domainKey: row.domainKey },
              source: provenance.source,
              originSessionId: provenance.sessionId,
              originTurnRef: provenance.turnRef
            }));
            continue;
          }
          tally(write({ ...writeInputOf(proposal, provenance), skipCrossKeyDedup: true }));
          continue;
        }
      }
      tally(write(writeInputOf(proposal, provenance)));
    } catch (error) {
      counts.skipped += 1;
      const reason = error instanceof Error ? error.message : String(error);
      skipReasons.push(`${proposal.key}:${reason}`);
      logger?.warn?.(`[memory] \u63D0\u53D6\u63D0\u6848\u843D\u5E93\u88AB\u8DF3\u8FC7(${proposal.key}):${reason}`);
    }
  }
  return { ...counts, pending, skipReasons };
}
function findGm1Candidate(memory, proposal) {
  let best;
  for (const row of memory.entities.liveRowsForDedup({
    subject: subjectOf(proposal),
    scope: proposal.scope,
    kind: proposal.kind,
    ...proposal.domainKey !== void 0 && { domainKey: proposal.domainKey }
  })) {
    const ratio = tokenOverlapRatio(row.content, proposal.content);
    if (ratio >= MEMORY_GM1_JUDGE_MIN_OVERLAP && ratio < MEMORY_DEDUP_NOOP_OVERLAP && (best === void 0 || ratio > best.ratio)) {
      best = { row, ratio };
    }
  }
  return best;
}
function writeInputOf(proposal, provenance) {
  return {
    subject: subjectOf(proposal),
    key: proposal.key,
    content: proposal.content,
    ...proposal.summary !== void 0 && { summary: proposal.summary },
    ...proposal.confidence !== void 0 && { confidence: proposal.confidence },
    kind: proposal.kind,
    scope: proposal.scope,
    ...proposal.domainKey !== void 0 && { domainKey: proposal.domainKey },
    source: provenance.source,
    originSessionId: provenance.sessionId,
    originTurnRef: provenance.turnRef
  };
}
function subjectOf(proposal) {
  return proposal.scope === "user" ? "user" : `domain:${proposal.domainKey ?? "default"}`;
}
async function flushSessionLog(ctx, sessionId) {
  const sessions = ctx.sessions;
  if (sessions === void 0) return;
  const session = sessions.get(sessionId);
  if (session === void 0) return;
  await sessions.flush(session);
}
function createExtractionTask(options) {
  return async (snapshot, signal) => {
    if (snapshot.logPath === null) {
      return { kind: "nothing-to-save", detail: "\u4F1A\u8BDD\u65E5\u5FD7\u7F3A\u5E2D,\u65E0\u4ECE\u63D0\u53D6(\u5DF2\u5904\u7406,\u4E0D\u91CD\u8BD5)" };
    }
    await flushSessionLog(options.ctx, snapshot.sessionId);
    let logText;
    try {
      logText = decodeZstdLog(readFileSync(snapshot.logPath).subarray(0, MAX_SESSION_LOG_BYTES));
    } catch (error) {
      throw new Error(`[memory] \u4F1A\u8BDD\u65E5\u5FD7\u8BFB\u53D6\u5931\u8D25(${snapshot.logPath}):${error instanceof Error ? error.message : String(error)}`);
    }
    const proposalSource = sessionLogHasCheckpoint(logText) ? "compaction" : options.source ?? "consolidation";
    const transcript = buildSessionTranscript(logText, {
      ...options.recentMessages !== void 0 && { recentMessages: options.recentMessages },
      ...options.maxTranscriptChars !== void 0 && { maxChars: options.maxTranscriptChars }
    });
    if (transcript.length === 0) {
      return { kind: "nothing-to-save", detail: "\u4F1A\u8BDD\u5FEB\u7167\u65E0\u7528\u6237/\u52A9\u624B\u6587\u672C,\u65E0\u4ECE\u63D0\u53D6" };
    }
    const manifest = buildMemoryManifest(options.memory.entities.listLive(), options.manifestMaxRows);
    const route = options.route ?? await resolveCuratorRoute(options.ctx, options.model);
    const call = await runExtractionCall(
      options.ctx,
      route,
      buildExtractionUserText({ transcript, manifest }),
      { ...options.maxTokens !== void 0 && { maxTokens: options.maxTokens }, signal }
    );
    const parsed = parseExtractionOutput(call.text);
    let report;
    if (parsed.kind === "proposals") {
      report = await applyExtractionProposals(options.memory, parsed.proposals, {
        sessionId: snapshot.sessionId,
        turnRef: `turn:${snapshot.lastTurn}`,
        source: proposalSource
      }, options.logger, {
        judge: createGm1Judge(options.ctx, route, {
          ...options.judgmentMaxTokens !== void 0 && { maxTokens: options.judgmentMaxTokens }
        }),
        signal
      });
      recordProposalAudit(options, snapshot.sessionId, snapshot.lastTurn, report, transcript, proposalSource);
    }
    const episodicWritten = await writeSessionEpisodicSummary(options, snapshot, transcript, route, signal);
    if (parsed.kind === "nothing-to-save" && episodicWritten === false) {
      return { kind: "nothing-to-save", detail: `Nothing to save(${route.provider}/${route.model})` };
    }
    const episodicDetail = episodicWritten === false ? ";episodic \u4F1A\u8BDD\u53F2\u8DF3\u8FC7(PII/\u6821\u9A8C)" : episodicWritten === "llm" ? ";episodic \u4F1A\u8BDD\u53F2\u843D\u57DF(\u6458\u8981)" : ";episodic \u4F1A\u8BDD\u53F2\u843D\u57DF(\u539F\u6587\u56DE\u843D)";
    const proposalDetail = parsed.kind === "proposals" && report !== void 0 ? `\u63D0\u6848 ${parsed.proposals.length} \u6761(\u5F03 ${parsed.dropped},\u8DF3 ${report.skipped}):add ${report.add} / update ${report.update} / noop ${report.noop} / forget ${report.forgotten} / supersede ${report.superseded}` : "Nothing to save";
    return {
      kind: "ran",
      detail: `${proposalDetail}${episodicDetail}(${route.provider}/${route.model})`
    };
  };
}
const EPISODIC_SUMMARY_MAX_CHARS = 60;
const EPISODIC_LLM_SUMMARY_MAX_CHARS = 500;
const EPISODIC_SUMMARY_INPUT_MAX_CHARS = 1600;
const EPISODIC_SUMMARY_MAX_TOKENS = 256;
const EPISODIC_SUMMARY_PROMPT = [
  "# \u4F1A\u8BDD\u53F2\u6458\u8981(curator,\u8F7B\u91CF\u94FE episodic \u884C)",
  "",
  "\u4F60\u4F1A\u770B\u5230\u4E00\u6BB5\u7EC8\u7AEF\u4F1A\u8BDD\u8BB0\u5F55([\u7528\u6237]/[\u52A9\u624B] \u884C)\u3002\u628A\u5B83\u538B\u7F29\u6210\u4E00\u6BB5\u5BA2\u89C2\u7684\u4F1A\u8BDD\u53F2\u6458\u8981,\u4F9B\u8BB0\u5FC6\u57DF\u7D22\u5F15\u540E\u7EED\u68C0\u7D22\u3002",
  "",
  "\u7EAA\u5F8B:",
  "- \u53EA\u5199\u4F1A\u8BDD\u4E2D\u5B9E\u9645\u53D1\u751F\u7684\u4E8B:\u7528\u6237\u8981\u505A\u4EC0\u4E48\u3001\u505A\u4E86\u54EA\u4E9B\u64CD\u4F5C\u3001\u5F97\u5230\u4EC0\u4E48\u7ED3\u679C;",
  "- \u4E0D\u63D0\u5EFA\u8BAE\u3001\u4E0D\u8BC4\u4EF7\u3001\u4E0D\u81C6\u6D4B\u4F1A\u8BDD\u4E4B\u5916\u7684\u5185\u5BB9;",
  "- \u300C[\u538B\u7F29\u68C0\u67E5\u70B9(\u4E8C\u624B\u6458\u8981)]\u300D\u6807\u6CE8\u7684\u5185\u5BB9\u662F\u4E8C\u624B\u6458\u8981,\u53EA\u4F5C\u80CC\u666F\u7EBF\u7D22,\u4E0D\u5F97\u628A\u5176\u4E2D\u7684\u65AD\u8A00\u590D\u8FF0\u4E3A\u672C\u6B21\u4F1A\u8BDD\u7684\u4E8B\u5B9E;",
  "- \u4E00\u6BB5\u8FDE\u7EED\u4E2D\u6587\u6563\u6587,\u2264500 \u5B57,\u4E0D\u5206\u884C\u3001\u4E0D\u52A0\u6807\u9898\u3001\u4E0D\u52A0\u5217\u8868;",
  "- \u53EA\u8F93\u51FA\u6458\u8981\u6B63\u6587,\u4E0D\u8F93\u51FA\u4EFB\u4F55\u5176\u5B83\u6587\u5B57(\u524D\u540E\u90FD\u4E0D\u52A0\u8BF4\u660E)\u3002"
].join("\n");
function buildEpisodicSummaryUserText(transcript) {
  return fitRecentTranscript(transcript, EPISODIC_SUMMARY_INPUT_MAX_CHARS);
}
function parseEpisodicSummaryOutput(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return void 0;
  if (/^nothing to save\b/iu.test(trimmed) || trimmed === "\u65E0" || trimmed === "\u6CA1\u6709") return void 0;
  const chars = Array.from(trimmed);
  return chars.length <= EPISODIC_LLM_SUMMARY_MAX_CHARS ? trimmed : `${chars.slice(0, EPISODIC_LLM_SUMMARY_MAX_CHARS).join("")}\u2026`;
}
async function writeSessionEpisodicSummary(options, snapshot, transcript, route, signal) {
  if (options.domainOf === void 0) return false;
  const domainKey = options.domainOf(snapshot.sessionId) ?? "default";
  const subject = `domain:${domainKey}`;
  const key = `session-${snapshot.sessionId}`;
  let content = fitRecentTranscript(transcript, MEMORY_CONTENT_MAX_CHARS);
  let summarized = false;
  try {
    const { text } = await runCuratorOneShot(
      options.ctx,
      route,
      EPISODIC_SUMMARY_PROMPT,
      buildEpisodicSummaryUserText(transcript),
      EPISODIC_SUMMARY_MAX_TOKENS,
      "episodic \u6458\u8981",
      { signal }
    );
    const parsed = parseEpisodicSummaryOutput(text);
    if (parsed !== void 0) {
      content = parsed;
      summarized = true;
    }
  } catch (error) {
    options.logger?.warn?.(
      `[memory] episodic \u6458\u8981\u76F4\u8C03\u5931\u8D25,\u56DE\u843D\u539F\u6587\u622A\u65AD:${error instanceof Error ? error.message : String(error)}`
    );
  }
  try {
    const summary = firstUserHeadline(transcript);
    options.memory.writeEntity({
      subject,
      key,
      content,
      ...summary !== void 0 && { summary },
      kind: "episodic",
      scope: "domain",
      domainKey,
      confidence: 0.5,
      source: options.source ?? "consolidation",
      originSessionId: snapshot.sessionId,
      originTurnRef: `turn:${snapshot.lastTurn}`
    });
    return summarized ? "llm" : "fallback";
  } catch (error) {
    options.logger?.warn?.(
      `[memory] episodic \u4F1A\u8BDD\u53F2\u884C\u843D\u5E93\u8DF3\u8FC7(${subject}/${key}):${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}
function fitRecentTranscript(transcript, maxChars) {
  if (transcript.length <= maxChars) return transcript;
  let start = transcript.length - maxChars;
  const head = transcript.charCodeAt(start);
  if (head >= 56320 && head <= 57343) start += 1;
  const cut = transcript.slice(start);
  const newline = cut.indexOf("\n");
  return newline >= 0 && newline + 1 < cut.length ? cut.slice(newline + 1) : cut;
}
function firstUserHeadline(transcript) {
  const line = transcript.split("\n").find((entry) => entry.startsWith("[\u7528\u6237] "));
  if (line === void 0) return void 0;
  const text = line.slice("[\u7528\u6237] ".length).trim();
  if (text.length === 0) return void 0;
  const chars = Array.from(text);
  return chars.length <= EPISODIC_SUMMARY_MAX_CHARS ? text : `${chars.slice(0, EPISODIC_SUMMARY_MAX_CHARS).join("")}\u2026`;
}
function recordProposalAudit(options, sessionId, turn, report, transcript, source) {
  const audit = options.audit;
  if (audit === void 0) return;
  try {
    const pendingItems = report.pending.map((record) => ({
      id: record.id,
      subject: record.subject,
      key: record.key,
      summary: record.summary ?? ""
    }));
    let card;
    if (pendingItems.length > 0) {
      const approvalCard = buildMemoryApprovalCard({
        sessionId,
        turnRef: `turn:${turn}`,
        sessionDigest: buildSessionDigest(transcript, options.memory.piiGuard),
        items: pendingItems,
        ...options.storeLabel !== void 0 && { storeLabel: options.storeLabel }
      });
      card = {
        title: approvalCard.why.name,
        ruleId: approvalCard.matchedRule.ruleId,
        grade: MEMORY_REVIEW_GRADE,
        detail: approvalCard.renderedDetail
      };
    }
    audit.recordProposal({
      sessionId,
      turn,
      source,
      add: report.add,
      update: report.update,
      noop: report.noop,
      forgotten: report.forgotten,
      superseded: report.superseded,
      skipped: report.skipped,
      skipReasons: report.skipReasons,
      pending: pendingItems,
      ...card !== void 0 && { card }
    });
  } catch (error) {
    options.logger?.warn?.(`[memory] \u63D0\u6848\u5BA1\u8BA1\u843D\u8D26\u5931\u8D25(\u4E0D\u70B8\u4EFB\u52A1,\u63D0\u6848\u5DF2\u843D\u5E93):${error instanceof Error ? error.message : String(error)}`);
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
export {
  CHECKPOINT_TRANSCRIPT_PREFIX,
  CONTRADICTION_JUDGE_PROMPT,
  DEFAULT_CURATOR_MODEL,
  DEFAULT_EXTRACTION_MAX_TOKENS,
  DEFAULT_JUDGMENT_MAX_TOKENS,
  EPISODIC_SUMMARY_MAX_TOKENS,
  EPISODIC_SUMMARY_PROMPT,
  EXTRACTION_MANIFEST_MAX_ROWS,
  EXTRACTION_MAX_TRANSCRIPT_CHARS,
  EXTRACTION_PROMPT,
  EXTRACTION_RECENT_MESSAGES,
  ExtractionParseError,
  FALLBACK_CURATOR_PROVIDER,
  MAX_SESSION_LOG_BYTES,
  NOTHING_TO_SAVE_MARKER,
  applyExtractionProposals,
  buildExtractionUserText,
  buildJudgmentUserText,
  buildMemoryManifest,
  buildSessionTranscript,
  createDomainTagger,
  createExtractionTask,
  createGm1Judge,
  decodeZstdLog,
  isCompactionCheckpointSource,
  parseExtractionOutput,
  parseGm1Verdict,
  resolveCuratorRoute,
  runCuratorOneShot,
  runExtractionCall,
  sessionLogHasCheckpoint
};
