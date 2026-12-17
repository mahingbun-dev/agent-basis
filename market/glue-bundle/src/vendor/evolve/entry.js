import { parse as parseYamlLib, stringify } from "yaml";
const ARCHIVE_HEADING = "## \u5DF2\u5E9F\u5F03(Evo Archive)";
const OPEN_RE = /<!--\s*E:\s*([^\s>]+?)\s*-->/;
const CLOSE_MARKER = "<!-- /E -->";
function scanAnchorSpans(body) {
  const spans = [];
  const openRe = new RegExp(OPEN_RE.source, "g");
  for (const match of body.matchAll(openRe)) {
    const openStart = match.index;
    const openLineEnd = body.indexOf("\n", openStart);
    if (openLineEnd < 0) {
      spans.push({ id: match[1] ?? "", closed: false, openStart, closeEnd: body.length, innerStart: body.length, innerEnd: body.length });
      continue;
    }
    const closeIndex = body.indexOf(CLOSE_MARKER, openLineEnd);
    const nextOpen = body.slice(openLineEnd).search(new RegExp(OPEN_RE.source));
    const nextOpenAbs = nextOpen < 0 ? body.length : openLineEnd + nextOpen;
    if (closeIndex < 0 || closeIndex >= nextOpenAbs) {
      spans.push({ id: match[1] ?? "", closed: false, openStart, closeEnd: body.length, innerStart: body.length, innerEnd: body.length });
      continue;
    }
    let closeEnd = closeIndex + CLOSE_MARKER.length;
    if (body[closeEnd] === "\n") closeEnd += 1;
    spans.push({ id: match[1] ?? "", closed: true, openStart, closeEnd, innerStart: openLineEnd + 1, innerEnd: closeIndex });
  }
  return spans;
}
function parseSkillDoc(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { ok: false, error: "\u9996\u884C\u4E0D\u662F --- frontmatter \u56F4\u680F" };
  const fenceEnd = normalized.indexOf("\n---\n", 4);
  if (fenceEnd < 0) return { ok: false, error: "frontmatter \u56F4\u680F\u672A\u95ED\u5408(\u7F3A\u5C11\u7ED3\u675F ---)" };
  const fmText = normalized.slice(4, fenceEnd);
  const body = normalized.slice(fenceEnd + "\n---\n".length);
  let fm;
  try {
    fm = parseYamlLib(fmText);
  } catch (cause) {
    return { ok: false, error: `frontmatter YAML \u89E3\u6790\u5931\u8D25: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  if (typeof fm !== "object" || fm === null || Array.isArray(fm)) {
    return { ok: false, error: "frontmatter \u9876\u5C42\u4E0D\u662F\u6620\u5C04" };
  }
  return pairEntries(fm, body);
}
function pairEntries(frontmatter, body) {
  const name = frontmatter["name"];
  if (typeof name !== "string" || name.length === 0) return { ok: false, error: "frontmatter.name \u7F3A\u5931" };
  const description = frontmatter["description"];
  if (typeof description !== "string" || description.trim().length === 0) {
    return { ok: false, error: "frontmatter.description \u7F3A\u5931\u6216\u4E3A\u7A7A(\u89E6\u53D1\u8BCD\u7EF4\u62A4\u91CD\u70B9)" };
  }
  const metas = readEntryMetas(frontmatter);
  for (const issue of metas.issues) return { ok: false, error: issue };
  const anchors = scanAnchorSpans(body);
  const seen = /* @__PURE__ */ new Set();
  for (const id of anchors.map((a) => a.id)) {
    if (seen.has(id)) return { ok: false, error: `\u951A\u70B9 id "${id}" \u5728\u6B63\u6587\u4E2D\u51FA\u73B0\u591A\u6B21` };
    seen.add(id);
  }
  for (const anchor of anchors) {
    if (!anchor.closed) return { ok: false, error: `\u951A\u70B9 <!-- E: ${anchor.id} --> \u7F3A\u5C11\u95ED\u5408 ${CLOSE_MARKER}` };
    if (!metas.entries.some((m) => m.id === anchor.id)) {
      return { ok: false, error: `\u6B63\u6587\u951A\u70B9 "${anchor.id}" \u5728 metadata.evo.entries \u4E2D\u6CA1\u6709\u5BF9\u5E94\u6761\u76EE` };
    }
  }
  for (const meta of metas.entries) {
    if (!anchors.some((a) => a.id === meta.id)) {
      return { ok: false, error: `metadata.evo.entries \u6761\u76EE "${meta.id}" \u5728\u6B63\u6587\u4E2D\u6CA1\u6709 <!-- E: \u2026 --> \u951A\u70B9` };
    }
  }
  const archiveStart = body.indexOf(ARCHIVE_HEADING);
  const entries = anchors.map((anchor) => {
    const meta = metas.entries.find((m) => m.id === anchor.id);
    return toEntry(meta, anchor, body, archiveStart);
  });
  return {
    ok: true,
    doc: { name, description, frontmatter, body, entries }
  };
}
function activeEntries(doc) {
  return doc.entries.filter((e) => !e.deprecated);
}
function archivedEntries(doc) {
  return doc.entries.filter((e) => e.deprecated);
}
function renderSkillDoc(doc) {
  const fmYaml = stringify(doc.frontmatter, { lineWidth: 0 });
  return `---
${fmYaml}---
${doc.body}`;
}
function nextEntryId(doc) {
  const prefix = `S-${doc.name}`;
  let max = 0;
  for (const entry of doc.entries) {
    if (!entry.meta.id.startsWith(`${prefix}-`)) continue;
    const tail = entry.meta.id.slice(prefix.length + 1);
    const n = /^0*\d+$/.test(tail) ? Number.parseInt(tail, 10) : Number.NaN;
    if (!Number.isNaN(n) && n > max) max = n;
  }
  return `${prefix}-${String(max + 1).padStart(3, "0")}`;
}
function cloneDoc(doc) {
  const frontmatter = structuredClone(doc.frontmatter);
  return { ...doc, frontmatter, entries: doc.entries.map((e) => ({ ...e, meta: { ...e.meta } })) };
}
function toEntry(meta, anchor, source, archiveStart) {
  const deprecated = meta.deprecatedAt !== void 0 || archiveStart >= 0 && anchor.openStart > archiveStart;
  return {
    meta,
    // 条目正文 = 锚点内文本,去尾换行(写入时 replaceInner 会补回闭合标记前的换行)。
    body: anchor.closed ? source.slice(anchor.innerStart, anchor.innerEnd).trimEnd() : "",
    deprecated,
    start: anchor.openStart,
    end: anchor.closeEnd
  };
}
function readEntryMetas(frontmatter) {
  const metadata = frontmatter["metadata"];
  if (metadata === void 0) return { entries: [], issues: [] };
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { entries: [], issues: ["metadata \u5FC5\u987B\u662F\u6620\u5C04(EternaAgent \u539F\u751F\u81EA\u7531\u5B57\u6BB5)"] };
  }
  const evo = metadata["evo"];
  if (evo === void 0) return { entries: [], issues: [] };
  if (typeof evo !== "object" || evo === null || Array.isArray(evo)) {
    return { entries: [], issues: ["metadata.evo \u5FC5\u987B\u662F\u6620\u5C04"] };
  }
  const rawEntries = evo["entries"];
  if (rawEntries === void 0) return { entries: [], issues: [] };
  if (!Array.isArray(rawEntries)) return { entries: [], issues: ["metadata.evo.entries \u5FC5\u987B\u662F\u6570\u7EC4"] };
  const entries = [];
  for (const item of rawEntries) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { entries: [], issues: ["metadata.evo.entries \u6BCF\u6761\u5FC5\u987B\u662F\u6620\u5C04"] };
    }
    const row = item;
    const id = row["id"];
    if (typeof id !== "string" || id.length === 0) return { entries: [], issues: ["metadata.evo.entries \u6BCF\u6761\u5FC5\u987B\u6709\u975E\u7A7A\u5B57\u7B26\u4E32 id"] };
    const helpful = row["helpful"] ?? 0;
    const harmful = row["harmful"] ?? 0;
    if (typeof helpful !== "number" || helpful < 0 || typeof harmful !== "number" || harmful < 0) {
      return { entries: [], issues: [`\u6761\u76EE "${id}" \u7684 helpful/harmful \u8BA1\u6570\u5668\u5FC5\u987B\u662F\u975E\u8D1F\u6570`] };
    }
    const updated = row["updated"];
    if (updated !== void 0 && typeof updated !== "string") {
      return { entries: [], issues: [`\u6761\u76EE "${id}" \u7684 updated \u5FC5\u987B\u662F\u5B57\u7B26\u4E32(YYYY-MM-DD)`] };
    }
    const mergedFrom = row["merged_from"];
    if (mergedFrom !== void 0 && (!Array.isArray(mergedFrom) || mergedFrom.some((v) => typeof v !== "string"))) {
      return { entries: [], issues: [`\u6761\u76EE "${id}" \u7684 merged_from \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4`] };
    }
    entries.push({
      id,
      helpful,
      harmful,
      updated: typeof updated === "string" ? updated : "1970-01-01",
      ...typeof row["origin"] === "string" ? { origin: row["origin"] } : {},
      ...Array.isArray(mergedFrom) ? { mergedFrom: [...mergedFrom] } : {},
      ...typeof row["deprecated_at"] === "string" ? { deprecatedAt: row["deprecated_at"] } : {},
      ...typeof row["superseded_by"] === "string" ? { supersededBy: row["superseded_by"] } : {}
    });
  }
  return { entries, issues: [] };
}
export {
  ARCHIVE_HEADING,
  activeEntries,
  archivedEntries,
  cloneDoc,
  nextEntryId,
  pairEntries,
  parseSkillDoc,
  renderSkillDoc,
  scanAnchorSpans
};
