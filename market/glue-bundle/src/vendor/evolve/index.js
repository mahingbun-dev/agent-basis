import { ARCHIVE_HEADING, activeEntries, archivedEntries, cloneDoc, nextEntryId, pairEntries, parseSkillDoc, renderSkillDoc, scanAnchorSpans } from "./entry.js";
import { applyDelta, applyDeltas } from "./deltas.js";
import { DEFAULT_MODEL_ROUTES, dshLlmModelCaller, parseJsonLoose, resolveRoutes } from "./models.js";
import { clusterKeyOf, clusterSignals, heuristicLabel, MAST_PATTERNS, reflect } from "./reflector.js";
import { curateSkillDelta } from "./curator.js";
import { buildAievoCommand, runAievoGates } from "./aievo.js";
import { runGate0, runGate1, runGates } from "./gates.js";
import { diceSimilarity, promptAudit, referencedFiles } from "./audit.js";
import { approveAndRelease, effectOf, processProposal, runEvolutionCycle } from "./pipeline.js";
import { LedgerStore, LedgerTransitionError } from "./ledger.js";
import { runEvolutionCycle as runEvolutionCycle2 } from "./pipeline.js";
import { promptAudit as promptAudit2 } from "./audit.js";
import { LedgerStore as LedgerStore2 } from "./ledger.js";
const EVOLVE_SERVICE_ID = "@eterna/evolve";
function createEvolution(options) {
  const ledger = new LedgerStore2(options.ledger, { ...options.now !== void 0 && { now: options.now } });
  const id = EVOLVE_SERVICE_ID;
  return {
    id,
    ledger,
    cycle: (cycleOptions) => runEvolutionCycle2({ ...cycleOptions, ledger }),
    audit: (packRoot, auditOptions) => promptAudit2(packRoot, auditOptions),
    dispose: () => {
      ledger.close();
    }
  };
}
export {
  ARCHIVE_HEADING,
  DEFAULT_MODEL_ROUTES,
  EVOLVE_SERVICE_ID,
  LedgerStore,
  LedgerTransitionError,
  MAST_PATTERNS,
  activeEntries,
  applyDelta,
  applyDeltas,
  approveAndRelease,
  archivedEntries,
  buildAievoCommand,
  cloneDoc,
  clusterKeyOf,
  clusterSignals,
  createEvolution,
  curateSkillDelta,
  diceSimilarity,
  dshLlmModelCaller,
  effectOf,
  heuristicLabel,
  nextEntryId,
  pairEntries,
  parseJsonLoose,
  parseSkillDoc,
  processProposal,
  promptAudit,
  referencedFiles,
  reflect,
  renderSkillDoc,
  resolveRoutes,
  runAievoGates,
  runEvolutionCycle,
  runGate0,
  runGate1,
  runGates,
  scanAnchorSpans
};
