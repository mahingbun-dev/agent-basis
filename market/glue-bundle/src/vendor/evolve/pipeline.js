import { readFileSync } from "node:fs";
import { join } from "node:path";
import { curateSkillDelta } from "./curator.js";
import { applyDeltas } from "./deltas.js";
import { parseSkillDoc, renderSkillDoc } from "./entry.js";
import { runGates } from "./gates.js";
import { LedgerStore } from "./ledger.js";
import { reflect } from "./reflector.js";
async function runEvolutionCycle(options) {
  const reflection = await reflect(options.signals, {
    ...options.repeatThreshold !== void 0 ? { repeatThreshold: options.repeatThreshold } : {},
    ...options.caller !== void 0 ? { caller: options.caller } : {},
    ...options.routes !== void 0 ? { routes: options.routes } : {}
  });
  const doc = readSkillDoc(options.packDir, options.skillPath);
  const outcomes = [];
  for (const candidate of reflection.candidates) {
    const proposal = await curateSkillDelta(candidate, {
      ...options.caller !== void 0 ? { caller: options.caller } : {},
      ...options.routes !== void 0 ? { routes: options.routes } : {},
      date: options.date,
      doc,
      skillPath: options.skillPath
    });
    outcomes.push(await processProposal(proposal, doc, options));
  }
  return { reflector: reflection, outcomes };
}
async function processProposal(proposal, doc, options) {
  const ledger = options.ledger ?? new LedgerStore(":memory:");
  const record = ledger.propose({
    pack: proposal.packId,
    kind: "skill",
    signalIds: proposal.signalIds,
    mastLabel: proposal.mastLabel,
    proposalRef: `${proposal.skillPath}:${JSON.stringify(proposal.deltas)} \u2014\u2014 ${proposal.rationale}`
  });
  const gates = await runGates({
    packDir: options.packDir,
    outDir: options.gateOutDir,
    ...options.aievo !== void 0 ? { aievo: options.aievo } : {}
  });
  if (gates.verdict !== "pass") {
    return { proposal, gates, appliedText: void 0, ledgerId: record.id, ledgerStatus: record.status };
  }
  const applied = applyDeltas(doc, proposal.deltas);
  if (!applied.ok) {
    return {
      proposal,
      gates,
      appliedText: void 0,
      ledgerId: record.id,
      ledgerStatus: record.status,
      applyError: applied.error
    };
  }
  ledger.markVerified(record.id, gates.verification);
  return {
    proposal,
    gates,
    appliedText: renderSkillDoc(applied.doc),
    ledgerId: record.id,
    ledgerStatus: ledger.get(record.id)?.status ?? "verified"
  };
}
function approveAndRelease(ledger, ledgerId, release) {
  ledger.markApproved(ledgerId);
  return ledger.markReleased(ledgerId, release);
}
function effectOf(ledger, ledgerId, effect) {
  return ledger.recordEffect(ledgerId, effect);
}
function readSkillDoc(packDir, skillPath) {
  const text = readFileSync(join(packDir, skillPath), "utf8");
  const parsed = parseSkillDoc(text);
  if (!parsed.ok) throw new Error(`[evolve] ${skillPath} \u89E3\u6790\u5931\u8D25:${parsed.error}`);
  return parsed.doc;
}
export {
  approveAndRelease,
  effectOf,
  processProposal,
  runEvolutionCycle
};
