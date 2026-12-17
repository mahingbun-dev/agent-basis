import { parseJsonLoose, resolveRoutes } from "./models.js";
const MAST_PATTERNS = [
  // ── spec-defect:规范缺陷(Specification & Integration)──────────────────
  { code: "F1", category: "spec-defect", label: "\u89C4\u8303\u542B\u7CCA(specification ambiguities)", keywords: ["\u542B\u7CCA", "\u6B67\u4E49", "\u4E0D\u660E\u786E", "ambiguous", "underspecified"] },
  { code: "F2", category: "spec-defect", label: "\u89C4\u8303\u8FDD\u80CC(specification compliance)", keywords: ["\u8FDD\u80CC", "\u4E0D\u5408\u89C4", "\u8FDD\u53CD", "compliance", "\u8FDD\u89C4"] },
  { code: "F3", category: "spec-defect", label: "\u96C6\u6210\u534F\u8C03\u5931\u6548(integration & coordination)", keywords: ["\u96C6\u6210", "\u534F\u8C03", "\u5BF9\u63A5\u5931\u8D25", "integration", "coordination"] },
  { code: "F7", category: "spec-defect", label: "\u4F18\u5148\u7EA7/\u8303\u56F4\u5931\u63A7(task prioritization & scope)", keywords: ["\u8D85\u8303\u56F4", "\u8303\u56F4\u5931\u63A7", "\u4F18\u5148\u7EA7", "scope", "prioritization"] },
  // ── agent-mismatch:agent 间失配(Inter/Intra-agent + Identity)───────────
  { code: "F4", category: "agent-mismatch", label: "\u903B\u8F91\u9519\u8BEF(logical errors)", keywords: ["\u903B\u8F91", "\u7B97\u9519", "\u63A8\u65AD", "logical", "reasoning"] },
  { code: "F5", category: "agent-mismatch", label: "\u6A21\u578B\u77E5\u8BC6\u7F3A\u53E3(model knowledge gap)", keywords: ["\u4E0D\u77E5\u9053", "\u77E5\u8BC6\u7F3A", "\u6CA1\u67E5\u5230", "knowledge", "hallucination", "\u5E7B\u89C9"] },
  { code: "F6", category: "agent-mismatch", label: "\u56E0\u679C\u8BEF\u5224(false cause-effect)", keywords: ["\u56E0\u679C", "\u8BEF\u5224", "\u9519\u5F52\u56E0", "cause"] },
  { code: "F8", category: "agent-mismatch", label: "\u8EAB\u4EFD\u8BEF\u8FF0(identity misrepresentation)", keywords: ["\u8EAB\u4EFD", "\u5192\u5145", "identity"] },
  { code: "F9", category: "agent-mismatch", label: "\u504F\u597D/\u4EF7\u503C\u5931\u914D(preference misalignment)", keywords: ["\u504F\u597D", "\u7528\u6237\u4E0D\u6EE1", "\u98CE\u683C", "preference"] },
  { code: "F10", category: "agent-mismatch", label: "\u76EE\u6807\u52AB\u6301(objective hijacking)", keywords: ["\u52AB\u6301", "\u8DD1\u504F", "\u504F\u9898", "hijack"] },
  // ── verification-missing:验证缺失(Verification & Accountability)────────
  { code: "F11", category: "verification-missing", label: "\u89C6\u754C\u4E92\u61C2\u5931\u8D25(horizon intercomprehension)", keywords: ["\u4E0A\u4E0B\u6587\u4E22\u5931", "\u8DE8\u4F1A\u8BDD", "horizon"] },
  { code: "F12", category: "verification-missing", label: "\u865A\u6784\u884C\u4E3A(confabulation)", keywords: ["\u865A\u6784", "\u7F16\u9020", "confabulation", "\u634F\u9020"] },
  { code: "F13", category: "verification-missing", label: "\u5173\u952E\u53C2\u6570\u65E0\u77E5(critical parameter ignorance)", keywords: ["\u53C2\u6570", "\u914D\u7F6E\u9519", "parameter"] },
  { code: "F14", category: "verification-missing", label: "\u81EA\u76F8\u77DB\u76FE(self-contradiction)", keywords: ["\u77DB\u76FE", "\u524D\u540E\u4E0D\u4E00", "contradiction"] }
];
function clusterKeyOf(signal) {
  const hash = signal.payload.trajectoryHash;
  if (hash !== void 0 && hash.length > 0) return `traj:${hash}`;
  return `sig:${signal.kind}:${normalizeSummary(signal.payload.summary)}`;
}
function normalizeSummary(summary) {
  return summary.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
}
function clusterSignals(signals) {
  const groups = /* @__PURE__ */ new Map();
  for (const signal of signals) {
    const key = clusterKeyOf(signal);
    const bucket = groups.get(key);
    if (bucket === void 0) groups.set(key, [signal]);
    else bucket.push(signal);
  }
  return [...groups.entries()].map(([key, bucket]) => ({
    key,
    signals: [...bucket].sort((a, b) => a.ts - b.ts),
    count: bucket.length,
    kinds: [...new Set(bucket.map((s) => s.kind))],
    firstTs: bucket[0]?.ts ?? 0,
    lastTs: bucket[bucket.length - 1]?.ts ?? 0
  })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
function heuristicLabel(cluster) {
  const text = cluster.signals.map((s) => `${s.payload.summary} ${s.payload.tags.join(" ")}`).join("\n").toLowerCase();
  for (const pattern of MAST_PATTERNS) {
    if (pattern.keywords.some((kw) => text.includes(kw.toLowerCase()))) {
      return { mast: pattern, rationale: `\u542F\u53D1\u5F0F\u6253\u6807:\u547D\u4E2D\u5173\u952E\u8BCD(${pattern.code} ${pattern.label})` };
    }
  }
  const fallback = MAST_PATTERNS.find((p) => p.code === "F1");
  if (fallback === void 0) throw new Error("[evolve] MAST rubric \u7F3A F1(\u5185\u90E8\u9519\u8BEF)");
  return { mast: fallback, rationale: "\u542F\u53D1\u5F0F\u6253\u6807:\u96F6\u5173\u952E\u8BCD\u547D\u4E2D,\u4FDD\u5B88\u5F52 F1 \u89C4\u8303\u542B\u7CCA" };
}
async function reflect(signals, options = {}) {
  const threshold = options.repeatThreshold ?? 2;
  const caller = options.caller;
  const route = resolveRoutes(options.routes).reflector;
  const candidates = [];
  const rejected = [];
  let modelCalls = 0;
  for (const cluster of clusterSignals(signals)) {
    const outcome = caller !== void 0 ? await analyzeWithModel(cluster, caller, route) : heuristicOutcome(cluster);
    modelCalls += outcome.modelCallCount;
    const analysis = outcome.result;
    if (analysis.rootCause === "environment-broken" || analysis.rootCause === "context-drift") {
      rejected.push({ analysis, reason: "no-proposal-env" });
      continue;
    }
    if (cluster.count < threshold) {
      rejected.push({ analysis, reason: "below-repeat-threshold" });
      continue;
    }
    candidates.push({
      analysis,
      suggestKind: suggestKindOf(analysis.rootCause),
      packId: cluster.signals[0]?.packId ?? ""
    });
  }
  return { candidates, rejected, modelCalls };
}
async function analyzeWithModel(cluster, caller, route) {
  try {
    const raw = await caller.call({
      route,
      system: REFLECTOR_SYSTEM_PROMPT,
      json: true,
      messages: [{
        role: "user",
        content: JSON.stringify({
          cluster_key: cluster.key,
          count: cluster.count,
          kinds: cluster.kinds,
          summaries: cluster.signals.map((s) => s.payload.summary),
          tags: cluster.signals.flatMap((s) => [...s.payload.tags])
        })
      }]
    });
    const parsed = parseJsonLoose(raw);
    if (typeof parsed !== "object" || parsed === null) throw new Error("\u6A21\u578B\u8F93\u51FA\u4E0D\u662F JSON \u5BF9\u8C61");
    const row = parsed;
    const mast = MAST_PATTERNS.find((p) => p.code === row["mast"]);
    if (mast === void 0) throw new Error(`\u6A21\u578B\u8F93\u51FA\u7684 mast "${String(row["mast"])}" \u4E0D\u5728 rubric F1-F14`);
    const rootCause = ROOT_CAUSES.find((r) => r === row["root_cause"]);
    if (rootCause === void 0) throw new Error(`\u6A21\u578B\u8F93\u51FA\u7684 root_cause "${String(row["root_cause"])}" \u975E\u6CD5`);
    return {
      modelCallCount: 1,
      result: {
        cluster,
        mast,
        rootCause,
        rationale: typeof row["rationale"] === "string" && row["rationale"].length > 0 ? row["rationale"] : `\u6A21\u578B\u6253\u6807:${mast.code} ${mast.label}`,
        labelSource: "model"
      }
    };
  } catch (cause) {
    const fallback = heuristicOutcome(cluster);
    return {
      modelCallCount: 1,
      result: { ...fallback.result, labelSource: "heuristic", modelError: cause instanceof Error ? cause.message : String(cause) }
    };
  }
}
function heuristicOutcome(cluster) {
  const { mast, rationale } = heuristicLabel(cluster);
  return {
    modelCallCount: 0,
    result: {
      cluster,
      mast,
      rootCause: rootCauseOfCategory(mast.category),
      rationale,
      labelSource: "heuristic"
    }
  };
}
const ROOT_CAUSES = [
  "knowledge-missing",
  "process-wrong",
  "tool-gap",
  "spec-unclear",
  "environment-broken",
  "context-drift"
];
function rootCauseOfCategory(category) {
  switch (category) {
    case "spec-defect":
      return "spec-unclear";
    case "agent-mismatch":
      return "knowledge-missing";
    case "verification-missing":
      return "process-wrong";
  }
}
function suggestKindOf(cause) {
  switch (cause) {
    case "knowledge-missing":
      return "skill";
    case "process-wrong":
      return "skill";
    case "spec-unclear":
      return "rule";
    case "tool-gap":
      return "knowledge";
    case "environment-broken":
      return "skill";
    // 已在上方分流,不会到达
    case "context-drift":
      return "skill";
  }
}
const REFLECTOR_SYSTEM_PROMPT = `\u4F60\u662F agent \u81EA\u8FDB\u5316\u6D41\u6C34\u7EBF\u7684\u53CD\u601D\u5F52\u56E0\u5668(reflector)\u3002
\u8F93\u5165\u662F\u4E00\u4E2A\u5931\u8D25\u4FE1\u53F7\u7C07(JSON)\u3002\u8BF7\u8F93\u51FA\u4E25\u683C JSON:
{ "mast": "F1"\u2026"F14", "root_cause": "knowledge-missing|process-wrong|tool-gap|spec-unclear|environment-broken|context-drift", "rationale": "\u4E00\u53E5\u8BDD\u5F52\u56E0" }
MAST \u4E09\u7C7B 14 \u6A21\u5F0F:
- spec-defect(\u89C4\u8303\u7F3A\u9677): F1 \u89C4\u8303\u542B\u7CCA / F2 \u89C4\u8303\u8FDD\u80CC / F3 \u96C6\u6210\u534F\u8C03\u5931\u6548 / F7 \u4F18\u5148\u7EA7\u8303\u56F4\u5931\u63A7
- agent-mismatch(agent \u95F4\u5931\u914D): F4 \u903B\u8F91\u9519\u8BEF / F5 \u6A21\u578B\u77E5\u8BC6\u7F3A\u53E3 / F6 \u56E0\u679C\u8BEF\u5224 / F8 \u8EAB\u4EFD\u8BEF\u8FF0 / F9 \u504F\u597D\u5931\u914D / F10 \u76EE\u6807\u52AB\u6301
- verification-missing(\u9A8C\u8BC1\u7F3A\u5931): F11 \u89C6\u754C\u4E92\u61C2\u5931\u8D25 / F12 \u865A\u6784\u884C\u4E3A / F13 \u5173\u952E\u53C2\u6570\u65E0\u77E5 / F14 \u81EA\u76F8\u77DB\u76FE
\u5F52\u56E0\u7EAA\u5F8B(\u5148\u5F52\u56E0\u518D\u5199\u5165):\u5931\u8D25\u6E90\u4E8E\u73AF\u5883\u574F/\u4E0A\u4E0B\u6587\u8DD1\u504F\u65F6,root_cause \u5FC5\u987B\u7ED9 environment-broken/context-drift(\u6B63\u786E\u52A8\u4F5C\u662F\u91CD\u542F+\u5168\u91CF\u6307\u4EE4,\u4E0D\u662F\u6C89\u6DC0\u77E5\u8BC6)\u3002`;
export {
  MAST_PATTERNS,
  clusterKeyOf,
  clusterSignals,
  heuristicLabel,
  reflect
};
