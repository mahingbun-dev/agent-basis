import { existsSync } from "node:fs";
import { join } from "node:path";
import { asStringArray, isRecord } from "./util.js";
import { readPackPackageJson, readYamlFile } from "./pack.js";
import { error } from "./types.js";
const REQUIRED_FILES = [
  "cordis.patch.yml",
  "profile.yml",
  "persona.md",
  "hitl.yaml",
  "evals/threshold.yml"
];
const REQUIRED_DIRS = [
  "skills",
  "tools",
  "knowledge",
  "policies",
  "evals/validators",
  "evals/trajectories"
];
function lintStructure(packRoot) {
  const findings = [];
  const manifest = readPackPackageJson(packRoot);
  if (manifest === void 0) {
    findings.push(error("PACK001", "<pack>", "package.json \u7F3A\u5931\u3001\u4E0D\u53EF\u89E3\u6790\u6216\u7F3A\u5C11\u5B57\u7B26\u4E32 name"));
    return { findings, context: {} };
  }
  const patch = manifest.dsh?.bundle.patch;
  if (patch === void 0) {
    findings.push(error("PACK002", "package.json", "\u7F3A\u5C11 dsh.bundle.patch \u58F0\u660E(\u987B\u6307\u5411 cordis.patch.yml)"));
  } else {
    const patches = Array.isArray(patch) ? patch : [patch];
    if (patches.length !== 1 || patches[0] !== "./cordis.patch.yml") {
      findings.push(error("PACK002", "package.json", `dsh.bundle.patch \u5E94\u4E3A './cordis.patch.yml'(06 \u53F7\u6A21\u677F\u5355 patch \u7EA6\u5B9A),\u5B9E\u9645: ${JSON.stringify(patch)}`));
    }
  }
  const scopeMatch = /^@([a-z0-9][a-z0-9-.]*)\//.exec(manifest.name);
  if (scopeMatch === null) {
    findings.push(error("PACK003", "package.json", `\u5305\u540D "${manifest.name}" \u5FC5\u987B\u662F @<industry>/pack \u5F62\u6001\u7684 scoped \u540D(Cordis \u7EAA\u5F8B:@<industry>/* \u547D\u540D\u7A7A\u95F4)`));
  }
  for (const rel of REQUIRED_FILES) {
    if (!existsSync(join(packRoot, rel))) {
      findings.push(error("PACK004", rel, "\u5FC5\u9700\u6587\u4EF6\u7F3A\u5931(06 \u53F7 SOP \u9886\u57DF\u5305\u6A21\u677F)"));
    }
  }
  for (const rel of REQUIRED_DIRS) {
    if (!existsSync(join(packRoot, rel))) {
      findings.push(error("PACK005", `${rel}/`, "\u5FC5\u9700\u76EE\u5F55\u7F3A\u5931(06 \u53F7 SOP \u9886\u57DF\u5305\u6A21\u677F)"));
    }
  }
  const hitlPath = join(packRoot, "hitl.yaml");
  if (existsSync(hitlPath)) {
    const hitl = readYamlFile(packRoot, "hitl.yaml");
    if (!hitl.parsed.ok || !isRecord(hitl.parsed.value)) {
      findings.push(error("PACK006", "hitl.yaml", `YAML \u89E3\u6790\u5931\u8D25\u6216\u9876\u5C42\u4E0D\u662F\u6620\u5C04: ${hitl.parsed.ok ? "\u9876\u5C42\u4E0D\u662F\u6620\u5C04" : hitl.parsed.error ?? ""}`));
    }
  }
  const thresholdPath = join(packRoot, "evals/threshold.yml");
  if (existsSync(thresholdPath)) {
    const threshold = readYamlFile(packRoot, "evals/threshold.yml");
    if (!threshold.parsed.ok || !isRecord(threshold.parsed.value)) {
      findings.push(error("PACK006", "evals/threshold.yml", `YAML \u89E3\u6790\u5931\u8D25\u6216\u9876\u5C42\u4E0D\u662F\u6620\u5C04: ${threshold.parsed.ok ? "\u9876\u5C42\u4E0D\u662F\u6620\u5C04" : threshold.parsed.error ?? ""}`));
    } else if (!isRecord(threshold.parsed.value.release)) {
      findings.push(error("PACK007", "evals/threshold.yml", "\u7F3A\u5C11 release \u95E8\u7981\u9608\u503C\u6620\u5C04(S4 \u5168\u91CF\u95E8\u7981\u7684\u6700\u5C0F\u9608\u503C\u96C6)"));
    }
  }
  return {
    findings,
    context: { manifest, ...scopeMatch?.[1] !== void 0 ? { scope: scopeMatch[1] } : {} }
  };
}
function lintProfile(packRoot, manifest) {
  const findings = [];
  const profile = readYamlFile(packRoot, "profile.yml");
  if (!profile.parsed.ok || !isRecord(profile.parsed.value)) {
    return [error("PACK010", "profile.yml", `YAML \u89E3\u6790\u5931\u8D25\u6216\u9876\u5C42\u4E0D\u662F\u6620\u5C04: ${profile.parsed.ok ? "\u9876\u5C42\u4E0D\u662F\u6620\u5C04" : profile.parsed.error ?? ""}`)];
  }
  const value = profile.parsed.value;
  const extendsList = asStringArray(value.extends);
  if (extendsList === void 0 || !extendsList.includes("dsh-base")) {
    findings.push(error("PACK010", "profile.yml", "extends \u5FC5\u987B\u662F\u6570\u7EC4\u4E14\u5305\u542B dsh-base(L0 \u5185\u6838\u57FA\u5EA7)"));
  }
  const bundles = asStringArray(value.bundles);
  if (bundles === void 0 || !bundles.includes(manifest.name)) {
    findings.push(error("PACK010", "profile.yml", `bundles \u5FC5\u987B\u662F\u6570\u7EC4\u4E14\u5305\u542B\u672C\u5305 "${manifest.name}"(profile \u53E0\u52A0 bundle)`));
  }
  if (typeof value.name !== "string" || value.name.length === 0) {
    findings.push(error("PACK010", "profile.yml", "name \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32"));
  }
  return findings;
}
export {
  REQUIRED_DIRS,
  REQUIRED_FILES,
  lintProfile,
  lintStructure
};
