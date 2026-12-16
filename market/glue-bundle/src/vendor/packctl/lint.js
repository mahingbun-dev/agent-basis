import { join } from "node:path";
import { lintProfile, lintStructure } from "./structure.js";
import { lintSkillFile, lintSkillLayout } from "./skills.js";
import { lintServiceIdRegistry, lintToolModule } from "./cordis.js";
import { loadGoldenDir } from "./golden.js";
import { listToolSources, scanSkills } from "./pack.js";
import { hasErrors } from "./types.js";
function lintPack(packRoot) {
  const findings = [];
  const { findings: structureFindings, context } = lintStructure(packRoot);
  findings.push(...structureFindings);
  const skillScan = scanSkills(packRoot);
  findings.push(...lintSkillLayout(skillScan));
  for (const skill of skillScan.skills) {
    findings.push(...lintSkillFile(skill));
  }
  const serviceIds = [];
  for (const source of listToolSources(packRoot)) {
    const result = lintToolModule(source, context.scope);
    findings.push(...result.findings);
    serviceIds.push(...result.serviceIds);
  }
  findings.push(...lintServiceIdRegistry(serviceIds));
  findings.push(...loadGoldenDir(join(packRoot, "evals/golden"), "evals/golden").findings);
  if (context.manifest !== void 0) {
    findings.push(...lintProfile(packRoot, context.manifest));
  }
  findings.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code));
  return { packRoot, findings };
}
function lintPacks(packRoots) {
  return packRoots.map((root) => lintPack(root));
}
function anyLintErrors(results) {
  return results.some((r) => hasErrors(r.findings));
}
export {
  anyLintErrors,
  lintPack,
  lintPacks
};
