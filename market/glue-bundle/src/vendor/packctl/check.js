import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isRecord, parseYaml, splitFrontmatter } from "./util.js";
import { readPackPackageJson, readYamlFile, scanSkills } from "./pack.js";
import { error, warning } from "./types.js";
function checkPack(packRoot) {
  const findings = [];
  let skippedSpecifiers = 0;
  const manifest = readPackPackageJson(packRoot);
  const patchDecl = manifest?.dsh?.bundle.patch;
  const patchFiles = typeof patchDecl === "string" ? [patchDecl] : patchDecl;
  if (patchDecl === void 0) {
    findings.push(error("CHK001", "package.json", "\u7F3A\u5C11 dsh.bundle.patch \u58F0\u660E,\u65E0\u4ECE\u6838\u5BF9 bundle \u5F15\u7528"));
  } else if (patchFiles !== void 0) {
    for (const rel of patchFiles) {
      if (!existsSync(join(packRoot, rel))) {
        findings.push(error("CHK001", rel, "dsh.bundle.patch \u58F0\u660E\u7684\u6587\u4EF6\u4E0D\u5B58\u5728"));
      }
    }
  }
  if (patchFiles !== void 0) {
    for (const rel of patchFiles) {
      const abs = join(packRoot, rel);
      if (!existsSync(abs)) continue;
      const parsed = parseYaml(readTextOr(abs));
      if (!parsed.ok || !Array.isArray(parsed.value)) {
        findings.push(error("CHK002", rel, `cordis patch \u89E3\u6790\u5931\u8D25\u6216\u9876\u5C42\u4E0D\u662F\u64CD\u4F5C\u5217\u8868: ${parsed.ok ? "\u9876\u5C42\u5E94\u4E3A - insert/\u2026 \u5217\u8868" : parsed.error ?? ""}`));
        continue;
      }
      for (const ref of collectRelativePaths(parsed.value, rel)) {
        if (!existsSync(join(packRoot, ref.value))) {
          findings.push(error("CHK002", rel, `patch \u5F15\u7528\u7684\u76F8\u5BF9\u8DEF\u5F84 ${ref.value} \u4E0D\u5B58\u5728(\u51FA\u5904 ${ref.where})`));
        }
      }
    }
  }
  const profileAbs = join(packRoot, "profile.yml");
  if (existsSync(profileAbs)) {
    const profile = readYamlFile(packRoot, "profile.yml");
    const bundles = profile.parsed.ok && isRecord(profile.parsed.value) ? profile.parsed.value.bundles : void 0;
    if (Array.isArray(bundles)) {
      for (const item of bundles) {
        if (typeof item !== "string") continue;
        const entry = item;
        if (entry.startsWith("./") || entry.startsWith("../")) {
          if (!existsSync(join(packRoot, entry))) {
            findings.push(error("CHK003", "profile.yml", `bundles \u8DEF\u5F84\u5F0F\u5F15\u7528 ${entry} \u4E0D\u5B58\u5728`));
          }
        } else {
          skippedSpecifiers++;
        }
      }
    }
  }
  for (const skill of scanSkills(packRoot).skills) {
    const fm = splitFrontmatter(skill.text);
    for (const target of collectMarkdownLinks(fm.body)) {
      const cleaned = target.split("#")[0] ?? target;
      if (cleaned.length === 0) continue;
      const abs = join(dirname(skill.absPath), cleaned);
      const packAbs = resolve(packRoot);
      if (!resolve(abs).startsWith(packAbs + sep)) {
        findings.push(error("CHK004", skill.relPath, `\u6B63\u6587\u94FE\u63A5 ${target} \u8D8A\u51FA\u9886\u57DF\u5305\u6839\u76EE\u5F55(\u76F8\u5BF9\u8DEF\u5F84\u5199\u9519\u5C42\u7EA7,\u5982\u591A\u4E86 ../;\u5E94\u4F4D\u4E8E ${packAbs} \u4E4B\u5185)`));
        continue;
      }
      if (!existsSync(abs)) {
        findings.push(error("CHK004", skill.relPath, `\u6B63\u6587\u94FE\u63A5\u5F15\u7528\u7684\u6587\u4EF6 ${target} \u4E0D\u5B58\u5728(\u76F8\u5BF9 ${dirname(skill.relPath)}/)`));
      }
    }
  }
  findings.push(warning(
    "CHK900",
    "<pack>",
    "\u771F\u5B9E\u5B89\u88C5/\u5378\u8F7D\u5192\u70DF\u672A\u6267\u884C(\u9700 DSH \u8FD0\u884C\u65F6:dsh plugin \u88C5\u5378 + profile \u542F\u52A8 + \u5378\u8F7D\u65E0\u6B8B\u7559\u9A8C\u8BC1)\u2014\u2014\u5217\u5165 blockers"
  ));
  findings.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code));
  return { packRoot, findings, skippedSpecifiers };
}
function collectRelativePaths(node, where) {
  const out = [];
  const walk = (value, at) => {
    if (typeof value === "string") {
      if (value.startsWith("./") || value.startsWith("../")) {
        out.push({ value, where: `${where}${at}` });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        walk(item, `${at}[${String(i)}]`);
      });
      return;
    }
    if (isRecord(value)) {
      for (const key of Object.keys(value)) {
        walk(value[key], `${at}.${key}`);
      }
    }
  };
  walk(node, "");
  return out;
}
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
function collectMarkdownLinks(body) {
  const out = [];
  for (const match of body.matchAll(MD_LINK_RE)) {
    const target = match[1] ?? "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    if (target.startsWith("/")) continue;
    out.push(target);
  }
  return out;
}
function readTextOr(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
export {
  checkPack
};
