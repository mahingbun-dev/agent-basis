import { parseJsonLoose, resolveRoutes } from "./models.js";
async function curateSkillDelta(candidate, options) {
  const route = resolveRoutes(options.routes).curator;
  const signalIds = candidate.analysis.cluster.signals.map((s) => String(s.id));
  const origin = signalIds.join("+");
  const fallback = draftTemplate(candidate, origin, options.date);
  if (options.caller === void 0) {
    return { ...fallback, skillPath: options.skillPath, signalIds, mastLabel: candidate.analysis.mast.code };
  }
  try {
    const raw = await options.caller.call({
      route,
      system: CURATOR_SYSTEM_PROMPT,
      json: true,
      messages: [{
        role: "user",
        content: JSON.stringify({
          skill: options.doc.name,
          rationale: candidate.analysis.rationale,
          mast: candidate.analysis.mast.code,
          root_cause: candidate.analysis.rootCause,
          failure_summaries: candidate.analysis.cluster.signals.map((s) => s.payload.summary),
          existing_entries: options.doc.entries.map((e) => ({ id: e.meta.id, body: e.body.slice(0, 400), deprecated: e.deprecated }))
        })
      }]
    });
    const parsed = parseJsonLoose(raw);
    if (typeof parsed !== "object" || parsed === null) throw new Error("\u6A21\u578B\u8F93\u51FA\u4E0D\u662F JSON \u5BF9\u8C61");
    const row = parsed;
    const action = row["action"];
    if (action === "add_entry") {
      const body = typeof row["body"] === "string" ? row["body"] : "";
      if (body.trim().length === 0) throw new Error("add_entry \u7F3A body");
      return {
        packId: candidate.packId,
        skillPath: options.skillPath,
        deltas: [{ type: "add_entry", body, origin, date: options.date }],
        rationale: typeof row["rationale"] === "string" && row["rationale"].length > 0 ? row["rationale"] : candidate.analysis.rationale,
        signalIds,
        mastLabel: candidate.analysis.mast.code,
        draftSource: "model"
      };
    }
    if (action === "update_entry" || action === "bump_counter") {
      const id = typeof row["id"] === "string" ? row["id"] : "";
      const existing = options.doc.entries.find((e) => e.meta.id === id && !e.deprecated);
      if (existing === void 0) throw new Error(`${action} \u7684 id "${id}" \u4E0D\u662F\u672C skill \u7684\u6D3B\u8DC3\u6761\u76EE`);
      if (action === "bump_counter") {
        return {
          packId: candidate.packId,
          skillPath: options.skillPath,
          deltas: [{ type: "bump_counter", id, counter: "helpful", date: options.date }],
          rationale: `\u6761\u76EE ${id} \u518D\u6B21\u547D\u4E2D\u540C\u7C7B\u573A\u666F,helpful+1`,
          signalIds,
          mastLabel: candidate.analysis.mast.code,
          draftSource: "model"
        };
      }
      const body = typeof row["body"] === "string" ? row["body"] : "";
      if (body.trim().length === 0) throw new Error("update_entry \u7F3A body");
      return {
        packId: candidate.packId,
        skillPath: options.skillPath,
        deltas: [{ type: "update_entry", id, body, date: options.date }],
        rationale: typeof row["rationale"] === "string" && row["rationale"].length > 0 ? row["rationale"] : candidate.analysis.rationale,
        signalIds,
        mastLabel: candidate.analysis.mast.code,
        draftSource: "model"
      };
    }
    throw new Error(`\u6A21\u578B\u8F93\u51FA\u7684 action "${String(action)}" \u975E\u6CD5(add_entry|update_entry|bump_counter)`);
  } catch (cause) {
    return {
      ...fallback,
      skillPath: options.skillPath,
      signalIds,
      mastLabel: candidate.analysis.mast.code,
      modelError: cause instanceof Error ? cause.message : String(cause)
    };
  }
}
function draftTemplate(candidate, origin, date) {
  const first = candidate.analysis.cluster.signals[0]?.payload.summary ?? "";
  return {
    packId: candidate.packId,
    deltas: [{
      type: "add_entry",
      body: [
        `- ${candidate.analysis.mast.label}:${first}`,
        `- \u5904\u7F6E\u53E3\u5F84(${candidate.analysis.rootCause}):\u6309 ${candidate.analysis.mast.code} \u5F52\u56E0\u5904\u7F6E;\u540C\u7C7B\u573A\u666F\u5148\u6838\u5BF9\u672C\u6761\u518D\u6267\u884C\u3002`,
        "- (\u6A21\u677F\u8D77\u8349:\u672C\u6761\u6B63\u6587\u7531 curator \u6A21\u578B\u6539\u5199\u540E\u8FC7 G0/G1/G2 \u95E8\u7981\u4E0E\u4EBA\u5BA1\u5408\u5E76\u3002)"
      ].join("\n"),
      origin,
      date
    }],
    rationale: `\u6A21\u677F\u8D77\u8349:${candidate.analysis.mast.code} ${candidate.analysis.mast.label},\u6765\u6E90 ${origin}`,
    draftSource: "template"
  };
}
const CURATOR_SYSTEM_PROMPT = `\u4F60\u662F agent \u81EA\u8FDB\u5316\u6D41\u6C34\u7EBF\u7684\u63D0\u6848\u8D77\u8349\u5668(curator)\u3002
\u8F93\u5165\u662F\u4E00\u4E2A\u5931\u8D25\u7C07\u7684\u5F52\u56E0\u7ED3\u8BBA(JSON)\u3002\u8BF7\u8F93\u51FA\u4E25\u683C JSON \u4E4B\u4E00:
{ "action": "add_entry", "body": "\u65B0\u6761\u76EE\u6B63\u6587(\u53EF\u6267\u884C\u7684\u884C\u4E3A\u6307\u4EE4,2-5 \u884C)", "rationale": "\u4E00\u53E5\u8BDD\u52A8\u673A" }
{ "action": "update_entry", "id": "S-xxx-nnn", "body": "\u6539\u5199\u540E\u7684\u5B8C\u6574\u6B63\u6587", "rationale": "..." }
{ "action": "bump_counter", "id": "S-xxx-nnn" }
\u8D77\u8349\u7EAA\u5F8B:
- \u53EA\u8BB8\u589E\u91CF delta,\u7981\u6B62\u91CD\u5199\u6574\u4E2A skill(\u5355\u4F53\u91CD\u5199\u4F1A context collapse);
- \u6B63\u6587\u662F\u7ED9\u672A\u6765 agent \u8BFB\u7684\u884C\u4E3A\u6307\u4EE4:\u7ED3\u8BBA\u5148\u884C\u3001\u53EF\u6267\u884C\u3001\u4E0D\u590D\u8FF0\u5931\u8D25\u6545\u4E8B;
- \u5DF2\u6709\u9AD8\u5EA6\u76F8\u5173\u6D3B\u8DC3\u6761\u76EE\u65F6\u4F18\u5148 update/bump,\u4E0D\u91CD\u590D add(\u8BED\u4E49\u53BB\u91CD)\u3002`;
export {
  curateSkillDelta
};
