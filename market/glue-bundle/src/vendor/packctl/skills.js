import { isEntryId, isKebabCase, isRecord, parseEntryAnchors, parseYaml, splitFrontmatter } from "./util.js";
import { error, warning } from "./types.js";
function lintSkillFile(skill) {
  const issues = [];
  const rel = skill.relPath;
  const fm = splitFrontmatter(skill.text);
  if (!fm.ok || fm.frontmatter === void 0) {
    return [error("SKILL001", rel, `frontmatter \u89E3\u6790\u5931\u8D25: ${fm.error ?? "\u65E0 frontmatter"}`)];
  }
  const parsed = parseYaml(fm.frontmatter ?? "");
  if (!parsed.ok || !isRecord(parsed.value)) {
    return [error("SKILL001", rel, `frontmatter YAML \u89E3\u6790\u5931\u8D25: ${parsed.ok ? "\u9876\u5C42\u4E0D\u662F\u6620\u5C04" : parsed.error ?? ""}`)];
  }
  const fmValue = parsed.value;
  const name = fmValue.name;
  if (typeof name !== "string" || !isKebabCase(name)) {
    issues.push(error("SKILL002", rel, "frontmatter.name \u5FC5\u987B\u662F kebab-case \u5B57\u7B26\u4E32(dsh-skill-filesystem \u7684\u53D1\u73B0\u7EA6\u5B9A)"));
  } else if (skill.dirName !== void 0 && name !== skill.dirName) {
    issues.push(error("SKILL002", rel, `frontmatter.name "${name}" \u4E0E\u76EE\u5F55\u540D "${skill.dirName}" \u4E0D\u4E00\u81F4`));
  }
  if (typeof fmValue.description !== "string" || fmValue.description.trim().length === 0) {
    issues.push(error("SKILL001", rel, "frontmatter.description \u5FC5\u586B\u4E14\u975E\u7A7A(\u89E6\u53D1\u8BCD\u7EF4\u62A4\u91CD\u70B9)"));
  }
  const anchors = parseEntryAnchors(fm.body);
  const entries = readEvoEntries(fmValue.metadata, rel, issues);
  const anchorIds = anchors.map((a) => a.id);
  const dupAnchor = firstDuplicate(anchorIds);
  if (dupAnchor !== void 0) {
    issues.push(error("SKILL006", rel, `\u951A\u70B9 id "${dupAnchor}" \u5728\u6B63\u6587\u4E2D\u51FA\u73B0\u591A\u6B21`));
  }
  const dupEntry = firstDuplicate(entries.map((e) => e.id));
  if (dupEntry !== void 0) {
    issues.push(error("SKILL006", rel, `metadata.evo.entries \u4E2D id "${dupEntry}" \u91CD\u590D`));
  }
  for (const anchor of anchors) {
    if (!anchor.closed) {
      issues.push(error("SKILL003", rel, `\u951A\u70B9 <!-- E: ${anchor.id} --> \u7F3A\u5C11\u95ED\u5408 <!-- /E -->`));
    }
    if (!entries.some((e) => e.id === anchor.id)) {
      issues.push(error("SKILL005", rel, `\u6B63\u6587\u951A\u70B9 "${anchor.id}" \u5728 metadata.evo.entries \u4E2D\u6CA1\u6709\u5BF9\u5E94\u6761\u76EE`));
    }
  }
  for (const entry of entries) {
    if (!anchors.some((a) => a.id === entry.id)) {
      issues.push(error("SKILL004", rel, `metadata.evo.entries \u6761\u76EE "${entry.id}" \u5728\u6B63\u6587\u4E2D\u6CA1\u6709 <!-- E: \u2026 --> \u951A\u70B9`));
    }
  }
  return issues;
}
function readEvoEntries(metadata, rel, issues) {
  if (metadata === void 0) return [];
  if (!isRecord(metadata)) {
    issues.push(error("SKILL001", rel, "metadata \u5FC5\u987B\u662F\u6620\u5C04(DSH \u539F\u751F\u81EA\u7531\u5B57\u6BB5)"));
    return [];
  }
  const evo = metadata.evo;
  if (evo === void 0) return [];
  if (!isRecord(evo)) {
    issues.push(error("SKILL001", rel, "metadata.evo \u5FC5\u987B\u662F\u6620\u5C04"));
    return [];
  }
  const rawEntries = evo.entries;
  if (rawEntries === void 0) return [];
  if (!Array.isArray(rawEntries)) {
    issues.push(error("SKILL001", rel, "metadata.evo.entries \u5FC5\u987B\u662F\u6570\u7EC4"));
    return [];
  }
  const out = [];
  for (const item of rawEntries) {
    if (!isRecord(item) || typeof item.id !== "string") {
      issues.push(error("SKILL001", rel, "metadata.evo.entries \u6BCF\u6761\u5FC5\u987B\u6709\u5B57\u7B26\u4E32 id"));
      continue;
    }
    if (!isEntryId(item.id)) {
      issues.push(warning("SKILL007", rel, `\u6761\u76EE id "${item.id}" \u4E0D\u7B26\u5408 S-<kebab> \u7EA6\u5B9A(\u5982 S-contract-review-001)`));
    }
    for (const counter of ["helpful", "harmful"]) {
      const v = item[counter];
      if (v !== void 0 && (typeof v !== "number" || v < 0)) {
        issues.push(error("SKILL001", rel, `\u6761\u76EE "${item.id}" \u7684 ${counter} \u8BA1\u6570\u5668\u5FC5\u987B\u662F\u975E\u8D1F\u6570`));
      }
    }
    const entry = {
      id: item.id,
      ...typeof item.helpful === "number" ? { helpful: item.helpful } : {},
      ...typeof item.harmful === "number" ? { harmful: item.harmful } : {},
      ...typeof item.updated === "string" ? { updated: item.updated } : {},
      ...typeof item.origin === "string" ? { origin: item.origin } : {}
    };
    out.push(entry);
  }
  return out;
}
function firstDuplicate(values) {
  const seen = /* @__PURE__ */ new Set();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return void 0;
}
function lintSkillLayout(scan) {
  const issues = [];
  if (scan.skills.length === 0) {
    issues.push(error("SKILL010", "skills/", "skills/ \u4E0B\u6CA1\u6709\u4EFB\u4F55\u6839\u7EA7 skill(<name>/SKILL.md \u6216 <name>.md)\u2014\u2014\u9886\u57DF\u5305\u7684 SOP \u7F16\u7801\u8F7D\u4F53\u4E0D\u80FD\u4E3A\u7A7A"));
  }
  for (const nested of scan.nested) {
    issues.push(error(
      "SKILL011",
      nested,
      "\u5D4C\u5957 SKILL.md \u4E0D\u4F1A\u88AB dsh-skill-filesystem \u53D1\u73B0(\u53EA\u53D1\u73B0\u6839\u7EA7 <name>/SKILL.md \u6216 <name>.md)\u2014\u2014\u8BF7\u79FB\u5230 skills/ \u6839\u7EA7"
    ));
  }
  return issues;
}
export {
  lintSkillFile,
  lintSkillLayout
};
