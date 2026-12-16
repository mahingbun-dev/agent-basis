import { lintPack } from "../packctl/index.js";
import { runPack } from "../evals/index.js";
import { runAievoGates } from "./aievo.js";
async function runGates(options) {
  const g0 = runGate0(options.packDir);
  if (!g0.pass) {
    const g22 = { tasks: [], verdict: "degraded" };
    return {
      g0,
      g1: { pass: false, total: 0, failed: [], loadErrors: [], reportPath: "", detail: "G0 \u672A\u901A\u8FC7,G1 \u77ED\u8DEF" },
      g2: g22,
      verdict: "fail",
      verification: toVerification(g0, void 0, g22)
    };
  }
  const g1 = await runGate1(options.packDir, options.subset ?? "smoke", options.outDir);
  const g2 = await runAievoGates(options.aievo ?? disconnectedAievo());
  const g2Pass = g2.verdict !== "fail";
  return {
    g0,
    g1,
    g2,
    verdict: g1.pass && g2Pass ? "pass" : "fail",
    verification: toVerification(g0, g1, g2)
  };
}
function runGate0(packDir) {
  const result = lintPack(packDir);
  const errors = result.findings.filter((f) => f.severity === "error").map((f) => ({ code: f.code, path: f.path, message: f.message }));
  const warningCount = result.findings.filter((f) => f.severity !== "error").length;
  return {
    pass: errors.length === 0,
    errors,
    warningCount,
    detail: errors.length === 0 ? `packctl lint \u901A\u8FC7(0 error / ${warningCount} warning)` : `packctl lint ${errors.length} error:${errors.slice(0, 3).map((e) => `${e.code}@${e.path}`).join("; ")}${errors.length > 3 ? " \u2026" : ""}`
  };
}
const NON_CASE_TEMPLATE_FILES = ["evals/threshold.yml"];
async function runGate1(packDir, subset, outDir) {
  const report = await runPack({ packDir, adapterId: "replay", subset, outDir });
  const failed = report.results.filter((r) => r.status !== "pass").flatMap((r) => r.failures.map((f) => ({ id: r.caseData.id, message: `[${f.category}] ${f.message}` })));
  const blocking = report.loadErrors.filter((e) => !NON_CASE_TEMPLATE_FILES.some((t) => e.file.endsWith(t)));
  const ignored = report.loadErrors.length - blocking.length;
  const loadErrors = blocking.map((e) => e.message);
  const pass = failed.length === 0 && loadErrors.length === 0 && report.results.length > 0;
  return {
    pass,
    total: report.results.length,
    failed,
    loadErrors,
    reportPath: `${outDir}/report.md`,
    detail: pass ? `replay ${report.results.length} \u6761\u5168\u8FC7(${subset} \u5B50\u96C6${ignored > 0 ? `;\u8C41\u514D\u975E case \u6A21\u677F\u6587\u4EF6\u52A0\u8F7D\u544A\u8B66 ${ignored} \u4E2A` : ""})` : `replay ${failed.length}/${report.results.length} \u5931\u8D25${loadErrors.length > 0 ? `;\u52A0\u8F7D\u9519\u8BEF ${loadErrors.length}` : ""}${report.results.length === 0 ? `;${subset} \u5B50\u96C6\u4E3A\u7A7A(\u81F3\u5C11 1 \u6761)` : ""}`
  };
}
function disconnectedAievo() {
  return {
    tasks: {
      release: { name: "task-release-gate" },
      admission: { name: "task-admission-gate" },
      heldout: { name: "task-heldout-gate" }
    }
  };
}
function toVerification(g0, g1, g2) {
  const g2Skipped = g2.tasks.length === 0 || g2.tasks.every((t) => t.status === "skipped");
  return {
    g0: { pass: g0.pass, detail: g0.detail },
    g1: {
      pass: g1?.pass ?? false,
      detail: g1?.detail ?? "G0 \u672A\u901A\u8FC7,G1 \u77ED\u8DEF\u672A\u8DD1"
    },
    g2: {
      pass: g2.verdict === "pass" || g2.verdict === "degraded",
      detail: g2.verdict === "pass" ? "ai-evo \u4E09\u5C42\u95E8\u7981(release/admission/heldout)\u5168\u8FC7" : g2.verdict === "degraded" ? "ai-evo \u672A\u63A5\u5165,\u4E09\u5C42\u95E8\u7981\u964D\u7EA7\u8DF3\u8FC7(\u63A5\u5165\u540E\u81EA\u52A8\u751F\u6548,fail-closed)" : `ai-evo \u95E8\u7981\u5931\u8D25:${g2.tasks.map((t) => `${t.gate}:${t.status}`).join(", ")}`,
      ...g2Skipped && g2.verdict === "degraded" ? { skipped: true } : {}
    },
    probe: "not-run"
  };
}
export {
  runGate0,
  runGate1,
  runGates
};
