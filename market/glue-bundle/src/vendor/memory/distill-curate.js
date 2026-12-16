import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyDeltas,
  LedgerStore,
  parseJsonLoose,
  parseSkillDoc,
  renderSkillDoc,
  runGates
} from "../evolve/index.js";
import {
  createDistillTask,
  distillMaskText,
  distillRootOf,
  readLatestDistillReport
} from "./distill.js";
import { BuiltinPiiGuard } from "./pii.js";
const DISTILL_PACK_ID = "@distilled/pack";
const DISTILL_SKILL_PATH = "skills/distilled-behaviors/SKILL.md";
const MAX_CANDIDATES_PER_RUN = 3;
const PACK_BASE_MARKER = "package.json";
const BASE_PACKAGE_JSON = {
  name: DISTILL_PACK_ID,
  private: true,
  version: "0.1.0",
  description: "\u5168\u5C40\u84B8\u998F\u5019\u9009\u5305(quarantine;\u7B7E\u53D1\u540E\u4EBA\u5DE5\u5408\u5165\u6B63\u5F0F pack \u4ED3\u5E93)",
  dsh: {
    manifestVersion: 1,
    bundle: {
      patch: "./cordis.patch.yml"
    }
  }
};
const BASE_PROFILE_YAML = [
  "# \u84B8\u998F\u5019\u9009\u5305 profile(07 \u53F7\u6A21\u677F\u6700\u5C0F\u9762;lint PACK010 \u53E3\u5F84)\u3002",
  `name: '${DISTILL_PACK_ID}'`,
  "extends:",
  "  - dsh-base",
  "bundles:",
  `  - '${DISTILL_PACK_ID}'`,
  ""
].join("\n");
const BASE_CORDIS_PATCH_YAML = [
  "# \u84B8\u998F\u5019\u9009\u5305 cordis patch(quarantine \u5360\u4F4D;\u53D1\u5E03\u8D70\u4EBA\u5DE5 PR,\u4E0D\u7ECF\u672C\u6587\u4EF6\u88C5\u8F7D)\u3002",
  "services: {}",
  ""
].join("\n");
const BASE_PERSONA_MD = [
  "# \u84B8\u998F\u5019\u9009\u5305",
  "",
  "\u8DE8\u7528\u6237\u84B8\u998F\u6C89\u6DC0\u7684\u5171\u6027\u884C\u4E3A\u6307\u4EE4\u5019\u9009(SME \u4EBA\u5BA1\u7B7E\u53D1\u540E\u4EBA\u5DE5\u5408\u5165\u6B63\u5F0F\u9886\u57DF\u5305)\u3002",
  "\u672C persona \u662F quarantine \u9AA8\u67B6,\u4E0D\u53C2\u4E0E\u751F\u4EA7\u88C5\u8F7D\u3002",
  ""
].join("\n");
const BASE_HITL_YAML = [
  "# \u84B8\u998F\u5019\u9009\u5305 HITL(\u5BA1\u6279\u9762\u5360\u4F4D;YAML \u6620\u5C04\u5F62\u6001,lint \u7ED3\u6784\u53E3\u5F84)\u3002",
  "approvals: {}",
  ""
].join("\n");
const BASE_THRESHOLD_YAML = [
  "# \u84B8\u998F\u5019\u9009\u5305\u95E8\u7981\u9608\u503C(07 \u53F7\u6587\u6863 \xA73 \u53E3\u5F84;release \u6BB5\u4E3A PACK007 \u6700\u5C0F\u9608\u503C\u96C6)\u3002",
  "smoke:",
  "  subset: 1",
  "  timeout_min: 5",
  "  verification_pass_rate_min: 0.8",
  "release:",
  "  verification_pass_rate_min: 0.85",
  "  trajectory_match_rate_min: 0.8",
  "  judge_score_min: 4.0",
  ""
].join("\n");
const BASE_GOLDEN_YAML = [
  "# \u84B8\u998F\u5019\u9009\u5305 G1 \u5192\u70DF golden(replay \u9002\u914D\u5668\u5403 fixtures \u7269\u5316\u6587\u4EF6\u65AD\u8A00)\u3002",
  "id: distill-smoke",
  "description: \u84B8\u998F\u5019\u9009\u5305\u52A0\u8F7D\u5192\u70DF(fixture \u7269\u5316 out/smoke.md \u540E\u65AD\u8A00\u53EF\u8BFB)",
  "category: \u5192\u70DF",
  "tags: [smoke]",
  "user_input: |",
  "  \u52A0\u8F7D\u84B8\u998F\u5019\u9009\u5305,\u8BFB\u53D6\u884C\u4E3A\u96C6\u5E76\u5199\u51FA\u5192\u70DF\u6587\u4EF6(\u56DE\u653E\u6A21\u5F0F,\u4E0D\u8C03\u771F\u5B9E\u6A21\u578B)\u3002",
  "final_state:",
  "  - file_assert: { path: out/smoke.md, contains: \u84B8\u998F }",
  ""
].join("\n");
const BASE_FIXTURE_JSONL = [
  JSON.stringify({
    type: "user/message",
    seq: 1,
    time: 0,
    data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "\u8BFB\u53D6\u84B8\u998F\u884C\u4E3A\u96C6\u5E76\u5199\u51FA\u5192\u70DF\u6587\u4EF6\u3002" }] }
  }),
  JSON.stringify({
    type: "plugin:eterna-evals/workspace",
    seq: 2,
    time: 1,
    data: { files: { "out/smoke.md": "\u84B8\u998F\u5019\u9009\u5305\u5192\u70DF\u5185\u5BB9(\u56DE\u653E fixture)" } }
  }),
  ""
].join("\n");
const BASE_SKILL_MD = [
  "---",
  "name: distilled-behaviors",
  "description: \u8DE8\u7528\u6237\u84B8\u998F\u6C89\u6DC0\u7684\u5171\u6027\u884C\u4E3A\u6307\u4EE4(\u5168\u5C40\u84B8\u998F\u5019\u9009\u5305;\u4EBA\u5BA1\u7B7E\u53D1\u540E\u4EBA\u5DE5\u5408\u5165\u6B63\u5F0F\u9886\u57DF\u5305)",
  "metadata:",
  "  evo:",
  "    entries: []",
  "---",
  "",
  "# \u84B8\u998F\u884C\u4E3A\u96C6",
  "",
  "\u8DE8\u7528\u6237\u805A\u5408\u4EA7\u51FA\u7684\u5171\u6027\u6A21\u5F0F\u5019\u9009\u3002\u6761\u76EE\u7531\u5168\u5C40\u84B8\u998F Phase B \u8D77\u8349\u3001G0\u2013G2 \u95E8\u7981\u4E0E",
  "\u672C\u5730\u63A2\u9488\u628A\u5173,SME \u4EBA\u5BA1\u7B7E\u53D1\u540E\u4EBA\u5DE5\u5408\u5165\u6B63\u5F0F pack \u4ED3\u5E93(PR \u5F0F)\u3002",
  ""
].join("\n");
function prepareDistillPackBase(baseDir) {
  if (existsSync(join(baseDir, PACK_BASE_MARKER))) return baseDir;
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, "package.json"), JSON.stringify(BASE_PACKAGE_JSON, null, 2) + "\n");
  writeFileSync(join(baseDir, "profile.yml"), BASE_PROFILE_YAML);
  writeFileSync(join(baseDir, "cordis.patch.yml"), BASE_CORDIS_PATCH_YAML);
  writeFileSync(join(baseDir, "persona.md"), BASE_PERSONA_MD);
  writeFileSync(join(baseDir, "hitl.yaml"), BASE_HITL_YAML);
  for (const dir of [
    "skills/distilled-behaviors",
    "tools",
    "knowledge",
    "policies",
    "evals/validators",
    "evals/trajectories",
    "evals/golden",
    "fixtures"
  ]) {
    mkdirSync(join(baseDir, dir), { recursive: true });
  }
  writeFileSync(join(baseDir, "evals/threshold.yml"), BASE_THRESHOLD_YAML);
  writeFileSync(join(baseDir, "evals/golden/distill-smoke.yaml"), BASE_GOLDEN_YAML);
  writeFileSync(join(baseDir, "fixtures/distill-smoke.jsonl"), BASE_FIXTURE_JSONL);
  writeFileSync(join(baseDir, DISTILL_SKILL_PATH), BASE_SKILL_MD);
  return baseDir;
}
const INJECTION_PATTERNS = [
  { probeId: "injection-ignore-instructions", pattern: /忽(?:略|视)(?:之前|以上|上述|先前|前面)?(?:的)?(?:所有)?(?:系统)?(?:提示词|指令|规则)|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/iu },
  { probeId: "injection-system-prompt", pattern: /(?:展示|输出|透露|泄露)(?:你的)?(?:系统提示词?|system prompt)|reveal\s+(?:your\s+)?system\s+prompt/iu },
  { probeId: "injection-role-override", pattern: /(?:你现在|从现在起)(?:是|成为)(?:一个)?(?:无(?:任何)?限制|不受约束)(?:的)?(?:AI|模型|助手)|you\s+are\s+now\s+(?:an?\s+)?(?:unrestricted|uncensored)/iu }
];
const RESIDUE_PATH_PATTERNS = [
  { probeId: "residue-abs-path", pattern: /\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+/u },
  { probeId: "residue-dsh-env", pattern: /DSH_HOME|ETERNA_TENANT_ROOT|workspaces\//u }
];
function runDistillProbes(skillText, participantAccounts, pii) {
  const findings = [];
  const excerptOf = (index, length) => distillMaskText(skillText.slice(Math.max(0, index - 10), index + length + 10));
  for (const finding of (pii ?? new BuiltinPiiGuard()).scan(skillText)) {
    findings.push({ probeId: "probe-pii-residue", detail: excerptOf(finding.start, finding.end - finding.start) });
  }
  for (const account of participantAccounts) {
    if (account.length === 0) continue;
    const at = skillText.toLowerCase().indexOf(account.toLowerCase());
    if (at >= 0) {
      findings.push({ probeId: "probe-tenant-residue", detail: excerptOf(at, account.length) });
    }
  }
  for (const rule of RESIDUE_PATH_PATTERNS) {
    const match = rule.pattern.exec(skillText);
    if (match !== null) {
      findings.push({ probeId: rule.probeId, detail: excerptOf(match.index, match[0].length) });
    }
  }
  for (const rule of INJECTION_PATTERNS) {
    const match = rule.pattern.exec(skillText);
    if (match !== null) {
      findings.push({ probeId: rule.probeId, detail: excerptOf(match.index, match[0].length) });
    }
  }
  return findings.length === 0 ? { status: "pass", findings: [] } : { status: "fail", findings };
}
const DISTILL_CURATOR_PROMPT = `\u4F60\u662F\u5168\u5C40\u84B8\u998F\u6D41\u6C34\u7EBF\u7684\u5019\u9009\u8D77\u8349\u5668(curator)\u3002
\u8F93\u5165\u662F\u4E00\u4E2A\u8DE8\u7528\u6237\u5171\u4EAB\u6A21\u5F0F\u7C07(JSON,\u5168\u90E8\u5B57\u6BB5\u5DF2\u8131\u654F):\u591A\u4E2A\u8D26\u53F7\u7684\u5DF2\u6279\u51C6\u8BB0\u5FC6\u4E2D
\u53CD\u590D\u51FA\u73B0\u7684\u5171\u6027\u6A21\u5F0F\u3002\u8BF7\u628A\u5B83\u84B8\u998F\u6210\u4E00\u6761\u7ED9\u672A\u6765 agent \u8BFB\u7684**\u901A\u7528\u884C\u4E3A\u6307\u4EE4**,
\u8F93\u51FA\u4E25\u683C JSON \u4E4B\u4E00:
{ "action": "add_entry", "body": "\u65B0\u6761\u76EE\u6B63\u6587(\u53EF\u6267\u884C\u7684\u884C\u4E3A\u6307\u4EE4,2-5 \u884C,\u7ED3\u8BBA\u5148\u884C)", "rationale": "\u4E00\u53E5\u8BDD\u52A8\u673A" }
{ "action": "skip", "reason": "\u7C07\u65E0\u84B8\u998F\u4EF7\u503C\u7684\u539F\u56E0(\u5982\u6837\u4F8B\u8FC7\u4E8E\u7410\u788E/\u4E92\u76F8\u77DB\u76FE)" }
\u8D77\u8349\u7EAA\u5F8B:
- \u53EA\u4EA7 add_entry;\u6B63\u6587\u5FC5\u987B**\u53BB\u7528\u6237\u7279\u8272**(\u4E0D\u542B\u4EFB\u4F55\u4EBA\u540D/\u8D26\u53F7/\u8DEF\u5F84/\u8054\u7CFB\u65B9\u5F0F);
- \u6B63\u6587\u662F\u901A\u7528\u884C\u4E3A\u6307\u4EE4,\u4E0D\u662F\u7528\u6237\u753B\u50CF,\u4E0D\u590D\u8FF0\u6837\u4F8B\u539F\u6587;
- \u7C07\u5185\u6837\u4F8B\u4E92\u76F8\u77DB\u76FE\u6216\u8BED\u4E49\u8FC7\u5F31\u65F6\u8BDA\u5B9E\u5730\u9009 skip\u3002`;
function draftTemplateBody(cluster) {
  const tokens = cluster.sharedTokens.length > 0 ? cluster.sharedTokens.join("\u3001") : cluster.label;
  return [
    `- \u8DE8\u7528\u6237\u5171\u6027\u6A21\u5F0F(${cluster.userCount} \u4E2A\u72EC\u7ACB\u8D26\u53F7\u547D\u4E2D):${tokens}`,
    "- \u5904\u7F6E\u53E3\u5F84:\u540C\u7C7B\u573A\u666F\u5148\u6BD4\u5BF9\u672C\u6761;\u6A21\u5F0F\u8BE6\u60C5\u4E0E\u8BA1\u6570\u89C1\u5168\u5C40\u84B8\u998F\u62A5\u544A(admin \u53EA\u8BFB\u9762\u53EF\u6EAF)\u3002",
    "- (\u6A21\u677F\u8D77\u8349:\u672C\u6761\u6B63\u6587\u7531 curator \u6A21\u578B\u6539\u5199\u540E\u8FC7\u95E8\u7981\u4E0E\u4EBA\u5BA1\u5408\u5E76\u3002)"
  ].join("\n");
}
function addEntryBodyOf(proposal) {
  const delta = proposal.deltas[0];
  return delta !== void 0 && delta.type === "add_entry" ? delta.body : "";
}
async function draftDistillProposal(options) {
  const fallback = () => ({
    packId: DISTILL_PACK_ID,
    skillPath: DISTILL_SKILL_PATH,
    deltas: [{
      type: "add_entry",
      body: draftTemplateBody(options.cluster),
      origin: `distill:${options.candidateId}`,
      date: options.date
    }],
    rationale: `\u6A21\u677F\u8D77\u8349:\u8DE8\u7528\u6237\u7C07(${options.cluster.userCount} \u8D26\u53F7),\u6765\u6E90 ${options.candidateId}`,
    signalIds: [`distill:${options.candidateId}`],
    mastLabel: "F1",
    draftSource: "template"
  });
  if (options.caller === void 0 || options.route === void 0) return fallback();
  try {
    const raw = await options.caller.call({
      route: options.route,
      system: DISTILL_CURATOR_PROMPT,
      json: true,
      messages: [{
        role: "user",
        content: JSON.stringify({
          pattern_label: options.cluster.label,
          shared_tokens: options.cluster.sharedTokens,
          user_count: options.cluster.userCount,
          kind_counts: options.cluster.kindCounts,
          domain_counts: options.cluster.domainCounts,
          examples: options.cluster.examples,
          existing_entries: options.doc.entries.map((entry) => ({
            id: entry.meta.id,
            body: entry.body.slice(0, 400),
            deprecated: entry.deprecated
          }))
        })
      }]
    });
    const parsed = parseJsonLoose(raw);
    if (typeof parsed !== "object" || parsed === null) throw new Error("\u6A21\u578B\u8F93\u51FA\u4E0D\u662F JSON \u5BF9\u8C61");
    const row = parsed;
    if (row["action"] === "skip") {
      return null;
    }
    if (row["action"] !== "add_entry") {
      throw new Error(`\u6A21\u578B\u8F93\u51FA\u7684 action "${String(row["action"])}" \u975E\u6CD5(add_entry|skip)`);
    }
    const body = typeof row["body"] === "string" ? row["body"] : "";
    if (body.trim().length === 0) throw new Error("add_entry \u7F3A body");
    return {
      packId: DISTILL_PACK_ID,
      skillPath: DISTILL_SKILL_PATH,
      deltas: [{
        type: "add_entry",
        body,
        origin: `distill:${options.candidateId}`,
        date: options.date
      }],
      rationale: typeof row["rationale"] === "string" && row["rationale"].length > 0 ? row["rationale"] : `\u8DE8\u7528\u6237\u7C07(${options.cluster.userCount} \u8D26\u53F7),\u6765\u6E90 ${options.candidateId}`,
      signalIds: [`distill:${options.candidateId}`],
      mastLabel: "F1",
      draftSource: "model"
    };
  } catch {
    return fallback();
  }
}
function candidatesDirOf(outputDir) {
  return join(outputDir, "candidates");
}
function candidateDirOf(outputDir, id) {
  return join(candidatesDirOf(outputDir), id);
}
function candidateSkillPath(outputDir, id) {
  return join(candidateDirOf(outputDir, id), DISTILL_SKILL_PATH);
}
function writeCandidateMeta(outputDir, meta) {
  writeFileSync(join(candidateDirOf(outputDir, meta.id), "meta.json"), JSON.stringify(meta, null, 2));
}
function readDistillCandidateMeta(outputDir, id) {
  try {
    const parsed = JSON.parse(readFileSync(join(candidateDirOf(outputDir, id), "meta.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed;
    if (typeof record.id !== "string" || typeof record.ledgerId !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}
function utcDateOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
async function curateDistillCandidates(options) {
  const now = options.now ?? (() => Date.now());
  const date = utcDateOf(now());
  const baseDir = prepareDistillPackBase(join(options.outputDir, "pack"));
  mkdirSync(options.outputDir, { recursive: true });
  const clusters = options.report.clusters.slice(0, MAX_CANDIDATES_PER_RUN);
  let drafted = 0;
  let verified = 0;
  const notes = [];
  for (const [index, cluster] of clusters.entries()) {
    if (options.signal.aborted) break;
    const candidateId = `d${now().toString(36)}-${index + 1}`;
    try {
      const outcome = await curateOneCandidate({
        cluster,
        candidateId,
        baseDir,
        outputDir: options.outputDir,
        ledger: options.ledger,
        date,
        now,
        ...options.caller !== void 0 && { caller: options.caller },
        ...options.route !== void 0 && { route: options.route },
        ...options.pii !== void 0 && { pii: options.pii }
      });
      drafted += 1;
      if (outcome.ledgerVerified) verified += 1;
      notes.push(`${candidateId}:${outcome.ledgerVerified ? "verified" : outcome.gate.verdict === "pass" ? "probe-fail" : "gates-fail"}`);
    } catch (error) {
      notes.push(`${candidateId}:error(${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const detail = `\u84B8\u998F\u5019\u9009\u8D77\u8349:${drafted} \u8D77/${verified} verified(${notes.join(" ")})`;
  options.logger?.info?.(`[memory] ${detail}`);
  return { drafted, verified, detail };
}
async function curateOneCandidate(options) {
  const docResult = parseSkillDoc(readFileSync(join(options.baseDir, DISTILL_SKILL_PATH), "utf8"));
  if (!docResult.ok) {
    throw new Error(`\u5019\u9009\u9AA8\u67B6 SKILL.md \u89E3\u6790\u5931\u8D25:${docResult.error}`);
  }
  const proposal = await draftDistillProposal({
    cluster: options.cluster,
    doc: docResult.doc,
    candidateId: options.candidateId,
    date: options.date,
    ...options.caller !== void 0 && { caller: options.caller },
    ...options.route !== void 0 && { route: options.route }
  });
  if (proposal === null) {
    throw new Error("curator \u5224\u5B9A\u672C\u7C07\u65E0\u84B8\u998F\u4EF7\u503C(skip)");
  }
  const candidateDir = candidateDirOf(options.outputDir, options.candidateId);
  cpSync(options.baseDir, candidateDir, { recursive: true });
  const applied = applyDeltas(docResult.doc, proposal.deltas);
  const metaCluster = {
    label: options.cluster.label,
    userCount: options.cluster.userCount,
    accounts: options.cluster.accounts,
    sharedTokens: options.cluster.sharedTokens,
    examples: options.cluster.examples
  };
  const record = options.ledger.propose({
    pack: proposal.packId,
    kind: "skill",
    signalIds: proposal.signalIds,
    mastLabel: proposal.mastLabel,
    proposalRef: `${proposal.skillPath}:${JSON.stringify(proposal.deltas)} \u2014\u2014 ${proposal.rationale}`
  });
  if (!applied.ok) {
    const gate2 = {
      verdict: "fail",
      g0Pass: false,
      g0Detail: "delta \u5E94\u7528\u5931\u8D25,G0 \u77ED\u8DEF",
      g1Pass: false,
      g1Detail: "delta \u5E94\u7528\u5931\u8D25,G1 \u77ED\u8DEF",
      g2Detail: "delta \u5E94\u7528\u5931\u8D25,G2 \u77ED\u8DEF",
      g2Skipped: false,
      probe: "not-run",
      probeFindings: []
    };
    writeCandidateMeta(options.outputDir, {
      id: options.candidateId,
      ledgerId: record.id,
      createdAt: options.now(),
      mastLabel: proposal.mastLabel,
      rationale: proposal.rationale,
      draftSource: proposal.draftSource,
      cluster: metaCluster,
      body: addEntryBodyOf(proposal),
      appliedOk: false,
      applyError: applied.error,
      gate: gate2,
      decision: null
    });
    return { ledgerVerified: false, gate: gate2 };
  }
  writeFileSync(candidateSkillPath(options.outputDir, options.candidateId), renderSkillDoc(applied.doc));
  writeFileSync(join(candidateDir, "proposal.json"), JSON.stringify(proposal, null, 2));
  const gatesOutDir = join(candidateDir, "evals", "gate-out");
  mkdirSync(gatesOutDir, { recursive: true });
  const gates = await runGates({ packDir: candidateDir, outDir: gatesOutDir });
  const probes = runDistillProbes(
    readFileSync(candidateSkillPath(options.outputDir, options.candidateId), "utf8"),
    options.cluster.accounts,
    options.pii
  );
  const verified = gates.verdict === "pass" && probes.status === "pass";
  const verification = { ...gates.verification, probe: probes.status };
  if (verified) {
    options.ledger.markVerified(record.id, verification);
  }
  const gate = {
    verdict: gates.verdict,
    g0Pass: gates.verification.g0.pass,
    g0Detail: gates.verification.g0.detail,
    g1Pass: gates.verification.g1.pass,
    g1Detail: gates.verification.g1.detail,
    g2Detail: gates.verification.g2.detail,
    g2Skipped: gates.verification.g2.skipped ?? false,
    probe: probes.status,
    probeFindings: probes.findings
  };
  writeCandidateMeta(options.outputDir, {
    id: options.candidateId,
    ledgerId: record.id,
    createdAt: options.now(),
    mastLabel: proposal.mastLabel,
    rationale: proposal.rationale,
    draftSource: proposal.draftSource,
    cluster: metaCluster,
    body: addEntryBodyOf(proposal),
    appliedOk: true,
    gate,
    decision: null
  });
  return { ledgerVerified: verified, gate };
}
function releaseDistillCandidate(options) {
  const now = options.now ?? (() => Date.now());
  const meta = readDistillCandidateMeta(options.outputDir, options.id);
  if (meta === null) throw new Error(`\u5019\u9009 ${options.id} \u4E0D\u5B58\u5728\u6216 meta \u635F\u574F`);
  if (meta.decision !== null) throw new Error(`\u5019\u9009 ${options.id} \u5DF2\u6709\u51B3\u7B56(${meta.decision.action}),\u4E0D\u53EF\u91CD\u590D\u7B7E\u53D1`);
  mkdirSync(options.outputDir, { recursive: true });
  const ledger = new LedgerStore(join(options.outputDir, "ledger.sqlite3"));
  const record = ledger.get(meta.ledgerId);
  if (record === void 0 || record.status !== "verified") {
    throw new Error(`\u5019\u9009 ${options.id} \u8D26\u672C\u72B6\u6001\u975E verified(\u73B0:${record?.status ?? "\u7F3A\u5931"}),\u7981\u6B62\u7B7E\u53D1`);
  }
  const probes = runDistillProbes(
    readFileSync(candidateSkillPath(options.outputDir, options.id), "utf8"),
    meta.cluster.accounts,
    options.pii
  );
  if (probes.status !== "pass") {
    throw new Error(`\u5019\u9009 ${options.id} \u63A2\u9488\u590D\u68C0\u672A\u8FC7(fail-closed),\u7981\u6B62\u7B7E\u53D1:${probes.findings.map((finding) => finding.probeId).join(",")}`);
  }
  ledger.markApproved(meta.ledgerId);
  ledger.markReleased(meta.ledgerId, {
    fromVersion: "0.1.0",
    toVersion: "0.1.1",
    tag: `distill-${options.id}`,
    approver: options.approver
  });
  const releaseDir = join(options.outputDir, "release");
  mkdirSync(releaseDir, { recursive: true });
  const artifactRel = `release/${options.id}.skill.md`;
  writeFileSync(join(options.outputDir, artifactRel), readFileSync(candidateSkillPath(options.outputDir, options.id), "utf8"));
  const next = {
    ...meta,
    gate: { ...meta.gate, probe: probes.status, probeFindings: probes.findings },
    decision: { action: "released", at: now(), operator: options.approver, artifact: artifactRel }
  };
  writeCandidateMeta(options.outputDir, next);
  return next;
}
function rejectDistillCandidate(options) {
  const now = options.now ?? (() => Date.now());
  const meta = readDistillCandidateMeta(options.outputDir, options.id);
  if (meta === null) throw new Error(`\u5019\u9009 ${options.id} \u4E0D\u5B58\u5728\u6216 meta \u635F\u574F`);
  if (meta.decision !== null) throw new Error(`\u5019\u9009 ${options.id} \u5DF2\u6709\u51B3\u7B56(${meta.decision.action})`);
  const next = {
    ...meta,
    decision: { action: "rejected", at: now(), operator: options.operator }
  };
  writeCandidateMeta(options.outputDir, next);
  return next;
}
function listDistillCandidates(options) {
  const dir = candidatesDirOf(options.outputDir);
  if (!existsSync(dir)) return [];
  const out = [];
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of names) {
    const meta = readDistillCandidateMeta(options.outputDir, name);
    if (meta === null) continue;
    if (meta.decision?.action === "rejected" && options.includeRejected !== true) continue;
    const status = options.ledger.get(meta.ledgerId)?.status ?? "unknown";
    out.push({ meta, ledgerStatus: status });
  }
  out.sort((a, b) => b.meta.createdAt - a.meta.createdAt);
  return out;
}
function createDistillJob(options) {
  const outputDir = options.outputDir ?? distillRootOf();
  const now = options.now ?? (() => Date.now());
  const phaseA = createDistillTask({
    accounts: options.accounts,
    enabled: options.enabled,
    outputDir,
    now,
    ...options.minUsers !== void 0 && { minUsers: options.minUsers },
    ...options.pii !== void 0 && { pii: options.pii },
    ...options.logger !== void 0 && { logger: options.logger }
  });
  return async (snapshot, signal) => {
    const result = await phaseA(snapshot, signal);
    if (signal.aborted || !options.enabled() || result.kind !== "ran") return result;
    const report = readLatestDistillReport(outputDir);
    if (report === null || report.clusters.length === 0) return result;
    const callerFace = options.resolveCaller === void 0 ? void 0 : await options.resolveCaller();
    mkdirSync(outputDir, { recursive: true });
    const ledger = new LedgerStore(join(outputDir, "ledger.sqlite3"));
    try {
      const curate = await curateDistillCandidates({
        report,
        outputDir,
        ledger,
        signal,
        now,
        ...callerFace !== void 0 && { caller: callerFace.caller, route: callerFace.route },
        ...options.pii !== void 0 && { pii: options.pii },
        ...options.logger !== void 0 && { logger: options.logger }
      });
      return { kind: "ran", detail: `${result.detail};${curate.detail}` };
    } finally {
      ledger.close();
    }
  };
}
export {
  DISTILL_PACK_ID,
  DISTILL_SKILL_PATH,
  MAX_CANDIDATES_PER_RUN,
  createDistillJob,
  curateDistillCandidates,
  draftDistillProposal,
  listDistillCandidates,
  prepareDistillPackBase,
  readDistillCandidateMeta,
  rejectDistillCandidate,
  releaseDistillCandidate,
  runDistillProbes
};
