import { existsSync } from "node:fs";
import { join } from "node:path";
import { scanSkills } from "../packctl/index.js";
import { parseSkillDoc } from "./entry.js";
function promptAudit(packRoot, options = {}) {
  const harmfulThreshold = options.harmfulThreshold ?? 3;
  const staleDays = options.staleDays ?? 90;
  const similarityThreshold = options.similarityThreshold ?? 0.9;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const scan = scanSkills(packRoot);
  const docs = [];
  for (const skill of scan.skills) {
    const parsed = parseSkillDoc(skill.text);
    if (parsed.ok) {
      docs.push({ relPath: skill.relPath, absDir: join(packRoot, dirnameOf(skill.relPath)), doc: parsed.doc });
    }
  }
  const findings = [];
  const proposals = [];
  for (const ref of docs) {
    const skillName = ref.doc.name;
    for (const entry of ref.doc.entries) {
      if (entry.deprecated) continue;
      for (const rel of referencedFiles(entry.body)) {
        if (isExternalOrAnchor(rel)) continue;
        const target = join(ref.absDir, rel);
        if (!existsSync(target)) {
          const finding = {
            kind: "missing-ref",
            skill: skillName,
            entryIds: [entry.meta.id],
            detail: `\u6761\u76EE\u5F15\u7528\u7684\u6587\u4EF6 "${rel}" \u4E0D\u5B58\u5728(${target})`
          };
          findings.push(finding);
          proposals.push(deprecateProposal(ref, skillName, finding, entry, now));
        }
      }
      const harmfulHit = entry.meta.harmful >= harmfulThreshold;
      const staleHit = entry.meta.helpful === 0 && entry.meta.harmful === 0 && daysSince(entry.meta.updated, now) >= staleDays;
      if (harmfulHit || staleHit) {
        const finding = {
          kind: "low-signal",
          skill: skillName,
          entryIds: [entry.meta.id],
          detail: harmfulHit ? `harmful=${entry.meta.harmful} \u2265 ${harmfulThreshold}(helpful/harmful \u6301\u7EED\u8D70\u4F4E,\u81EA\u52A8\u8F6C deprecate \u63D0\u6848)` : `\u96F6 helpful \u4E14 ${daysSince(entry.meta.updated, now)} \u5929\u672A\u66F4\u65B0(\u2265 ${staleDays} \u5929\u9648\u65E7\u6761\u76EE)`
        };
        findings.push(finding);
        proposals.push(deprecateProposal(ref, skillName, finding, entry, now));
      }
    }
    const active = ref.doc.entries.filter((e) => !e.deprecated);
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i];
        const b = active[j];
        if (a === void 0 || b === void 0) continue;
        const similarity = diceSimilarity(a.body, b.body);
        if (similarity > similarityThreshold) {
          const into = idLessThan(a.meta.id, b.meta.id) ? a : b;
          const from = into === a ? b : a;
          const finding = {
            kind: "high-similarity",
            skill: skillName,
            entryIds: [into.meta.id, from.meta.id],
            detail: `\u6761\u76EE "${into.meta.id}" \u4E0E "${from.meta.id}" \u76F8\u4F3C\u5EA6 ${similarity.toFixed(2)} > ${similarityThreshold}(\u5EFA\u8BAE\u5408\u5E76\u53BB\u91CD)`
          };
          findings.push(finding);
          proposals.push({
            skill: skillName,
            skillPath: ref.relPath,
            finding,
            delta: { type: "merge_entries", into: into.meta.id, from: [from.meta.id], date: isoDate(now) }
          });
        }
      }
    }
  }
  const signalDrafts = findings.map((finding) => ({
    kind: "audit_scan",
    ref: `audit:${finding.skill}:${finding.entryIds.join("+")}:${finding.kind}`,
    payload: {
      summary: `prompt-audit ${finding.kind}:${finding.detail}`,
      tags: ["prompt-audit", finding.kind, finding.skill]
    }
  }));
  return { packRoot, findings, proposals, signalDrafts };
}
function referencedFiles(body) {
  const out = /* @__PURE__ */ new Set();
  for (const match of body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (match[1] !== void 0) out.add(match[1]);
  }
  for (const match of body.matchAll(/`([./][^`\s]+)`/g)) {
    if (match[1] !== void 0) out.add(match[1]);
  }
  return [...out];
}
function isExternalOrAnchor(rel) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rel)) return true;
  if (rel.startsWith("#") || rel.startsWith("mailto:")) return true;
  return false;
}
function tokenize(text) {
  const normalized = text.toLowerCase();
  const tokens = [];
  for (const wordPart of normalized.split(/[^\p{L}\p{N}]+/u)) {
    if (/^[\p{Script=Han}]+$/u.test(wordPart)) {
      for (const ch of wordPart) tokens.push(ch);
    } else if (wordPart.length > 0) {
      tokens.push(wordPart);
    }
  }
  return tokens;
}
function diceSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = /* @__PURE__ */ new Map();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let intersection = 0;
  for (const t of tb) {
    const left = counts.get(t) ?? 0;
    if (left > 0) {
      intersection += 1;
      counts.set(t, left - 1);
    }
  }
  return 2 * intersection / (ta.length + tb.length);
}
function deprecateProposal(ref, skillName, finding, entry, now) {
  return {
    skill: skillName,
    skillPath: ref.relPath,
    finding,
    delta: {
      type: "deprecate_entry",
      id: entry.meta.id,
      date: isoDate(now),
      reason: finding.detail
    }
  };
}
function idLessThan(a, b) {
  return a.localeCompare(b, void 0, { numeric: true }) < 0;
}
function dirnameOf(relPath) {
  const idx = relPath.lastIndexOf("/");
  return idx <= 0 ? "." : relPath.slice(0, idx);
}
function daysSince(date, now) {
  const then = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(then)) return Number.MAX_SAFE_INTEGER;
  return Math.floor((now.getTime() - then) / 864e5);
}
function isoDate(now) {
  return now.toISOString().slice(0, 10);
}
export {
  diceSimilarity,
  promptAudit,
  referencedFiles
};
