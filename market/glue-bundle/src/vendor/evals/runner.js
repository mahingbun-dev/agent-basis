import * as path from "node:path";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { scoreReplayEvents } from "../session-eval/replay.js";
import { loadPackCases } from "./schema.js";
import { summarize } from "./events.js";
import { assertAnswer, assertBudget } from "./budget.js";
import { assertFinalState } from "./finalState.js";
import { assertTrajectory } from "./trajectory.js";
import { renderReport } from "./report.js";
import { sessionsLines } from "./sessions.js";
import { ensureBuiltinAdapters, getAdapter } from "./adapters/registry.js";
async function runPack(options) {
  ensureBuiltinAdapters(options.acpOptions === void 0 ? void 0 : { acp: options.acpOptions });
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const { cases, loadErrors } = await loadPackCases(options.packDir);
  const selected = cases.filter((caseData) => {
    if (options.caseId !== void 0) return caseData.id === options.caseId;
    if (options.subset !== void 0) return caseData.tags.includes(options.subset);
    return true;
  });
  const results = [];
  for (const caseData of selected) {
    results.push(await runCase(caseData, options));
  }
  const packResult = {
    packDir: path.resolve(options.packDir),
    adapterId: options.adapterId ?? "auto",
    ...options.subset === void 0 ? {} : { subset: options.subset },
    startedAt,
    durationMs: Date.now() - startedMs,
    results,
    loadErrors
  };
  await writeArtifacts(packResult, options.outDir);
  return packResult;
}
async function runCase(caseData, options) {
  const adapterId = options.adapterId ?? caseData.adapter ?? "replay";
  const workspaceDir = path.join(options.outDir, "workspaces", caseData.id);
  const startMs = Date.now();
  await resetDir(workspaceDir);
  let sessionRef = "";
  let finalAnswerText = "";
  let notes = [];
  let failures = [];
  let metrics = { turns: 0, steps: 0, toolCalls: [], totalTokens: 0, approvalAsks: 0, eventCount: 0 };
  let events = [];
  try {
    const adapter = getAdapter(adapterId);
    const run = await adapter.run({ caseData, packDir: options.packDir, workspaceDir });
    sessionRef = run.sessionRef;
    finalAnswerText = run.finalAnswerText;
    notes = run.notes ?? [];
    events = run.events;
    const summary = summarize(run.events);
    metrics = {
      turns: summary.turns,
      steps: summary.steps,
      toolCalls: summary.toolCalls.map((call) => call.name),
      totalTokens: summary.totalTokens,
      approvalAsks: summary.approvalsAsked.length,
      eventCount: summary.eventCount
    };
    failures = [
      ...assertAnswer(caseData.answer, finalAnswerText),
      ...assertTrajectory(caseData.trajectory, summary),
      ...assertBudget(caseData.budget, summary),
      ...await assertFinalState(caseData.final_state, summary, workspaceDir)
    ];
  } catch (cause) {
    failures = [{ category: "harness", message: cause instanceof Error ? cause.message : String(cause) }];
  }
  let sessionEval;
  let sessionEvalError;
  if (options.sessionEval !== void 0) {
    if (events.length === 0) {
      sessionEvalError = "\u6CA1\u6709\u4F1A\u8BDD\u4E8B\u4EF6\u53EF\u8BC4\u3002";
    } else {
      const reply = scoreReplayEvents({
        sessionId: caseData.id,
        events,
        ...options.sessionEval.metricsYaml === void 0 ? {} : { metricsYaml: options.sessionEval.metricsYaml }
      });
      if (reply.ok) sessionEval = reply.score;
      else sessionEvalError = reply.error;
    }
  }
  return {
    caseData,
    adapterId,
    status: failures.length === 0 ? "pass" : "fail",
    failures,
    sessionRef,
    metrics,
    events,
    finalAnswerText,
    durationMs: Date.now() - startMs,
    notes,
    ...sessionEval === void 0 ? {} : { sessionEval },
    ...sessionEvalError === void 0 ? {} : { sessionEvalError }
  };
}
async function resetDir(dir) {
  const { mkdir, rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}
async function writeArtifacts(result, outDir) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "report.md"), renderReport(result), "utf8");
  await writeFile(path.join(outDir, "sessions.jsonl"), `${sessionsLines(result).join("\n")}
`, "utf8");
  await writeFile(path.join(outDir, "run.json"), `${JSON.stringify({
    packDir: result.packDir,
    adapterId: result.adapterId,
    ...result.subset === void 0 ? {} : { subset: result.subset },
    startedAt: result.startedAt,
    fingerprint: packFingerprint(result.packDir, result.adapterId, result.subset)
  }, null, 2)}
`, "utf8");
  const eventsDir = path.join(outDir, "events");
  await mkdir(eventsDir, { recursive: true });
  for (const item of result.results) {
    const body = item.events.map((event) => JSON.stringify(event)).join("\n");
    await writeFile(path.join(eventsDir, `${item.caseData.id}.jsonl`), `${body}
`, "utf8");
  }
}
function packFingerprint(packDir, adapterId, subset) {
  const hash = createHash("sha256");
  hash.update(`adapter=${adapterId}
`);
  hash.update(`subset=${subset ?? ""}
`);
  let files = [];
  try {
    const walk = (dir, prefix) => {
      const entries = [];
      for (const name of readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
        if (statSync(full).isDirectory()) entries.push(...walk(full, rel));
        else entries.push(rel);
      }
      return entries;
    };
    files = walk(packDir, "");
  } catch {
    hash.update("pack-unreadable\n");
    return hash.digest("hex");
  }
  for (const rel of files) {
    hash.update(`${rel}
`);
    hash.update(readFileSync(path.join(packDir, rel)));
    hash.update("\n");
  }
  return hash.digest("hex");
}
export {
  runPack
};
