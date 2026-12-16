import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { error, warning } from "./types.js";
import { asStringArray, isRecord, parseYaml, stripCommentsLineByLine } from "./util.js";
const ENFORCE_PAIR_DRIFT = true;
const FORM_PAIRS = [
  { form: "base", template: "docker/profile/cordis.patch.yml.template", list: "profiles/eterna-web/cordis.patch.yml" },
  { form: "super", template: "docker/profile/cordis.super.patch.yml.template", list: "profiles/eterna-super/cordis.patch.yml" }
];
function resolveFormCheckRoot(cwd, moduleDir) {
  return findRootWithTiers(cwd) ?? findRootWithTiers(moduleDir) ?? cwd;
}
function findRootWithTiers(start) {
  let dir = resolve(start);
  for (; ; ) {
    if (existsSync(join(dir, "docs", "tiers.yml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return void 0;
    dir = parent;
  }
}
function loadTiers(repoRoot) {
  const tiersPath = join(repoRoot, "docs", "tiers.yml");
  if (!existsSync(tiersPath)) {
    return { ok: false, usageError: `Tier \u771F\u503C\u6E90\u7F3A\u5931: ${join("docs", "tiers.yml")}(G0-6 \u2460;tier1/tier2 \u5305\u540D\u6E05\u5355,\u65B0\u5305\u843D\u5730\u65F6\u767B\u8BB0)` };
  }
  const parsed = parseYaml(readFileSync(tiersPath, "utf8"));
  if (!parsed.ok) {
    return { ok: false, usageError: `Tier \u771F\u503C\u6E90\u4E0D\u53EF\u89E3\u6790: docs/tiers.yml:${parsed.error ?? "\u672A\u77E5\u9519\u8BEF"}` };
  }
  if (!isRecord(parsed.value)) {
    return { ok: false, usageError: "Tier \u771F\u503C\u6E90\u5F62\u6001\u9519\u8BEF: docs/tiers.yml \u9876\u5C42\u5FC5\u987B\u662F tier1/tier2 \u6620\u5C04" };
  }
  const tier1 = asStringArray(parsed.value.tier1);
  const tier2 = asStringArray(parsed.value.tier2);
  if (tier1 === void 0 || tier2 === void 0) {
    return { ok: false, usageError: "Tier \u771F\u503C\u6E90\u5F62\u6001\u9519\u8BEF: tier1/tier2 \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4" };
  }
  if (tier1.length === 0) {
    return { ok: false, usageError: "Tier \u771F\u503C\u6E90\u5F62\u6001\u9519\u8BEF: tier1 \u4E3A\u7A7A" };
  }
  const overlap = tier1.filter((name) => tier2.includes(name));
  if (overlap.length > 0) {
    return { ok: false, usageError: `Tier \u771F\u503C\u6E90\u81EA\u76F8\u77DB\u76FE: ${overlap.join(", ")} \u540C\u65F6\u767B\u8BB0\u5728 tier1 \u4E0E tier2` };
  }
  for (const name of tier1) {
    if (!isDir(join(repoRoot, "packages", name)) && !isDir(join(repoRoot, "tools", name))) {
      return { ok: false, usageError: `tier1 \u6761\u76EE\u4E0D\u5B9E\u5B58: ${name}(packages/${name} \u4E0E tools/${name} \u90FD\u4E0D\u662F\u76EE\u5F55;tier1 \u5FC5\u987B\u662F\u5DF2\u843D\u5730\u5305\u2014\u2014tier2 \u624D\u5141\u8BB8\u767B\u8BB0\u672A\u843D\u5730\u540D)` };
    }
  }
  return { ok: true, tiers: { tier1, tier2 } };
}
function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
function extractEternaMountRows(text) {
  const rows = [];
  let inInsert = false;
  let pendingId;
  for (const line of text.split("\n")) {
    if (/^-\s+insert:\s*$/.test(line)) {
      inInsert = true;
      pendingId = void 0;
      continue;
    }
    if (/^\S/.test(line)) {
      inInsert = false;
      pendingId = void 0;
      continue;
    }
    if (!inInsert) continue;
    const idMatch = /^\s+- id:\s*(\S+)\s*$/.exec(line);
    if (idMatch !== null) {
      pendingId = idMatch[1];
      continue;
    }
    const nameMatch = /^\s+name:\s*['"]?([^'"\s#]+)['"]?\s*$/.exec(line);
    const rawName = nameMatch?.[1];
    if (rawName !== void 0 && pendingId !== void 0) {
      if (rawName.startsWith("@eterna/")) rows.push({ id: pendingId, name: rawName });
      pendingId = void 0;
    }
  }
  return rows;
}
function rowLabel(row) {
  return `${row.id}(${row.name})`;
}
function describeDrift(templateRows, listRows) {
  const templateOnly = [];
  const listOnly = [];
  const orderConflicts = [];
  const templateKeys = templateRows.map(rowLabel);
  const listKeys = listRows.map(rowLabel);
  for (let i = 0; i < Math.max(templateRows.length, listRows.length); i++) {
    const t = templateKeys[i];
    const l = listKeys[i];
    if (t !== void 0 && l !== void 0 && t !== l) orderConflicts.push(`#${i + 1}: \u6A21\u677F ${t} \u2260 \u6E05\u5355 ${l}`);
    if (t !== void 0 && !listKeys.includes(t)) templateOnly.push(t);
    if (l !== void 0 && !templateKeys.includes(l)) listOnly.push(l);
  }
  const parts = [];
  if (orderConflicts.length > 0) parts.push(`\u987A\u5E8F\u51B2\u7A81 ${orderConflicts.join("; ")}`);
  if (templateOnly.length > 0) parts.push(`\u6A21\u677F\u72EC\u6709 ${templateOnly.join(", ")}`);
  if (listOnly.length > 0) parts.push(`\u6E05\u5355\u72EC\u6709 ${listOnly.join(", ")}`);
  return parts.join(" | ");
}
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts"];
const SKIPPED_DIR_NAMES = /* @__PURE__ */ new Set(["node_modules", "lib", "dist"]);
function importSpecifiersOnLine(line) {
  const specifiers = [];
  if (/^\s*(?:import|export)\b/.test(line) || /^\s*[})\]]*\s*from\s*['"]/.test(line)) {
    for (const match of line.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) specifiers.push(match[1] ?? "");
    for (const match of line.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) specifiers.push(match[1] ?? "");
  }
  for (const match of line.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specifiers.push(match[1] ?? "");
  for (const match of line.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specifiers.push(match[1] ?? "");
  return specifiers;
}
function listSourceFiles(root, rel, out) {
  let entries;
  try {
    entries = readdirSync(join(root, rel));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(".") || SKIPPED_DIR_NAMES.has(entry)) continue;
    const relPath = rel === "" ? entry : `${rel}/${entry}`;
    const full = join(root, relPath);
    if (isDir(full)) {
      listSourceFiles(root, relPath, out);
      continue;
    }
    if (SOURCE_EXTENSIONS.some((ext) => entry.endsWith(ext)) && !entry.endsWith(".d.ts")) out.push(relPath);
  }
}
function resolveTier2Target(repoRoot, fileAbs, specifier, tier2) {
  const bare = /^@eterna\/([^/]+)/.exec(specifier);
  if (bare !== null && tier2.has(bare[1] ?? "")) return bare[1] ?? "";
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const resolved = normalize(join(dirname(fileAbs), specifier));
    for (const rootName of ["packages", "tools"]) {
      const rel = relative(join(repoRoot, rootName), resolved);
      if (rel === "" || rel.startsWith("..")) continue;
      const firstSegment = rel.split("/")[0] ?? "";
      if (tier2.has(firstSegment)) return firstSegment;
    }
  }
  return void 0;
}
function formCheck(repoRoot, opts = {}) {
  const loaded = loadTiers(repoRoot);
  if (!loaded.ok) return { usageError: loaded.usageError, findings: [] };
  const { tier1, tier2 } = loaded.tiers;
  const tier2Set = new Set(tier2);
  const enforce = opts.enforcePairDrift ?? ENFORCE_PAIR_DRIFT;
  const findings = [];
  for (const pkg of tier1) {
    const pkgRoot = isDir(join(repoRoot, "packages", pkg)) ? join(repoRoot, "packages", pkg) : join(repoRoot, "tools", pkg);
    const files = [];
    listSourceFiles(pkgRoot, "", files);
    for (const relPath of files) {
      const full = join(pkgRoot, relPath);
      const stripped = stripCommentsLineByLine(readFileSync(full, "utf8"));
      for (const { line, text } of stripped) {
        for (const specifier of importSpecifiersOnLine(text)) {
          if (specifier === "") continue;
          const target = resolveTier2Target(repoRoot, full, specifier, tier2Set);
          if (target !== void 0) {
            findings.push(error(
              "TIER001",
              `${pkg}/${relPath}:${String(line)}`,
              `Tier1 \u5305 ${pkg} \u4E0D\u5F97 import Tier2 \u5305 ${target}(31 \u53F7 \xA72.2 \u94C1\u5F8B 1\u300CTier1 \u6C38\u4E0D import Tier2\u300D): ${specifier}`
            ));
          }
        }
      }
    }
  }
  const rowsByTemplate = /* @__PURE__ */ new Map();
  for (const pair of FORM_PAIRS) {
    const templatePath = join(repoRoot, pair.template);
    const listPath = join(repoRoot, pair.list);
    if (!existsSync(templatePath)) {
      findings.push(error("FORM001", pair.template, `\u5F62\u6001\u5DE5\u4EF6\u7F3A\u5931: ${pair.template}(G0-6 \u2462 \u8981\u6C42\u4E24\u5F62\u6001\u6A21\u677F\u4E0E\u6302\u8F7D\u6E05\u5355\u9F50\u5907)`));
      continue;
    }
    if (!existsSync(listPath)) {
      findings.push(error("FORM001", pair.list, `\u5F62\u6001\u5DE5\u4EF6\u7F3A\u5931: ${pair.list}(G0-6 \u2462 \u8981\u6C42\u4E24\u5F62\u6001\u6A21\u677F\u4E0E\u6302\u8F7D\u6E05\u5355\u9F50\u5907)`));
      continue;
    }
    const templateRows = extractEternaMountRows(readFileSync(templatePath, "utf8"));
    rowsByTemplate.set(pair.template, templateRows);
    const listRows = extractEternaMountRows(readFileSync(listPath, "utf8"));
    const drift = describeDrift(templateRows, listRows);
    if (drift !== "") {
      const message = `${pair.form} \u5F62\u6001\u6302\u8F7D\u6E05\u5355\u4E0E\u6A21\u677F\u6F02\u79FB(\u6BD4\u5BF9\u53E3\u5F84=insert \u5757\u5185 @eterna \u6302\u8F7D\u884C id+name \u6309\u5E8F,40 \u53F7 \xA79 Q1;\u884C\u5185 config \u7EB3\u5165\u53E3\u5F84\u89C1\u6587\u4EF6\u5934\u6F14\u8FDB\u9879): ${drift}`;
      findings.push(enforce ? error("FORM001", pair.list, message) : warning(
        "FORM001",
        pair.list,
        `${message}\u2014\u2014WARNING \u4E3A\u663E\u5F0F\u767B\u8BB0\u8DEF\u5F84(\u4EC5\u5728\u663E\u5F0F\u4F20 enforcePairDrift:false \u65F6,40 \u53F7 \xA78 \u98CE\u9669 1\u300C\u4E0D\u5F97\u9759\u9ED8\u653E\u7EA2\u300D;\u7F3A\u7701\u5DF2\u7F6E true,\u89C1\u6587\u4EF6\u5934)`
      ));
    }
  }
  const baseTemplate = FORM_PAIRS[0]?.template;
  const superTemplate = FORM_PAIRS[1]?.template;
  const baseRows = baseTemplate !== void 0 ? rowsByTemplate.get(baseTemplate) : void 0;
  const superRows = superTemplate !== void 0 ? rowsByTemplate.get(superTemplate) : void 0;
  if (baseRows !== void 0 && superRows !== void 0) {
    const superKeys = new Set(superRows.map(rowLabel));
    const missing = baseRows.filter((row) => !superKeys.has(rowLabel(row)));
    if (missing.length > 0) {
      findings.push(error(
        "FORM001",
        superTemplate ?? "",
        `\u8D85\u96C6\u65AD\u8A00\u5931\u8D25: base \u6A21\u677F\u6302\u8F7D\u884C\u4E0D\u5728 super \u6A21\u677F\u5185(31 \u53F7 \xA72.1 super=base\u2295\u2026): ${missing.map(rowLabel).join(", ")}`
      ));
    }
  }
  return { findings };
}
export {
  extractEternaMountRows,
  formCheck,
  resolveFormCheckRoot
};
