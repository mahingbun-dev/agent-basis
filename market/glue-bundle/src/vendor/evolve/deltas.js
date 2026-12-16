import { cloneDoc, pairEntries, scanAnchorSpans, ARCHIVE_HEADING } from "./entry.js";
function applyDeltas(doc, ops) {
  let current = cloneDoc(doc);
  for (const op of ops) {
    const applied = applyDelta(current, op);
    if (!applied.ok) return applied;
    current = applied.doc;
  }
  return { ok: true, doc: current };
}
function applyDelta(doc, op) {
  switch (op.type) {
    case "add_entry":
      return addEntry(doc, op);
    case "update_entry":
      return updateEntry(doc, op);
    case "bump_counter":
      return bumpCounter(doc, op);
    case "deprecate_entry":
      return deprecateEntry(doc, op);
    case "merge_entries":
      return mergeEntries(doc, op);
  }
}
function addEntry(doc, op) {
  if (op.body.trim().length === 0) return { ok: false, error: "add_entry:\u6761\u76EE\u6B63\u6587\u4E0D\u80FD\u4E3A\u7A7A" };
  const metas = metasOf(doc);
  const id = op.id ?? nextId(doc);
  if (metas.some((m) => m.id === id)) {
    return { ok: false, error: `add_entry:\u6761\u76EE id "${id}" \u5DF2\u5B58\u5728(ACE \u6761\u76EE id \u4E0D\u53EF\u590D\u7528)` };
  }
  const spans = scanAnchorSpans(doc.body);
  let insertAt;
  if (op.after !== void 0) {
    const after = spans.find((s) => s.id === op.after);
    if (after === void 0) return { ok: false, error: `add_entry:after \u6761\u76EE "${op.after}" \u4E0D\u5B58\u5728` };
    if (isArchived(doc, op.after)) {
      return { ok: false, error: `add_entry:after \u6761\u76EE "${op.after}" \u5DF2\u5E9F\u5F03,\u65B0\u6761\u76EE\u4E0D\u5F97\u63D2\u5165\u5F52\u6863\u8282` };
    }
    insertAt = after.closeEnd;
  } else {
    const archive = doc.body.indexOf(ARCHIVE_HEADING);
    insertAt = archive >= 0 ? archive : doc.body.length;
  }
  const block = `<!-- E: ${id} -->
${op.body.trimEnd()}
<!-- /E -->
`;
  const sep = insertAt > 0 && doc.body[insertAt - 1] !== "\n" ? "\n" : "";
  const body = doc.body.slice(0, insertAt) + sep + block + doc.body.slice(insertAt);
  const nextMetas = [...metas, {
    id,
    helpful: 0,
    harmful: 0,
    updated: op.date,
    ...op.origin !== void 0 && op.origin.length > 0 ? { origin: op.origin } : {}
  }];
  return finalize(doc, nextMetas, body);
}
function updateEntry(doc, op) {
  if (op.body.trim().length === 0) return { ok: false, error: "update_entry:\u6761\u76EE\u6B63\u6587\u4E0D\u80FD\u4E3A\u7A7A" };
  const existing = doc.entries.find((e) => e.meta.id === op.id);
  if (existing === void 0) return { ok: false, error: `update_entry:\u6761\u76EE "${op.id}" \u4E0D\u5B58\u5728` };
  if (existing.deprecated) {
    return { ok: false, error: `update_entry:\u6761\u76EE "${op.id}" \u5DF2\u5E9F\u5F03,\u4E0D\u518D\u6539\u5199(\u5148\u65B0\u589E\u66FF\u4EE3\u6761\u76EE\u6216\u8D70\u5F52\u6863\u7269\u7406\u79FB\u9664)` };
  }
  const span = spanOf(doc.body, op.id);
  if (span === void 0) return { ok: false, error: `update_entry:\u6761\u76EE "${op.id}" \u951A\u70B9\u5B9A\u4F4D\u5931\u8D25(\u5185\u90E8\u9519\u8BEF)` };
  const body = replaceInner(doc.body, span, op.body.trimEnd());
  const metas = metasOf(doc).map((m) => m.id === op.id ? { ...m, updated: op.date } : m);
  return finalize(doc, metas, body);
}
function bumpCounter(doc, op) {
  const existing = doc.entries.find((e) => e.meta.id === op.id);
  if (existing === void 0) return { ok: false, error: `bump_counter:\u6761\u76EE "${op.id}" \u4E0D\u5B58\u5728` };
  const by = op.by ?? 1;
  const metas = metasOf(doc).map((m) => {
    if (m.id !== op.id) return m;
    return { ...m, [op.counter]: Math.max(0, m[op.counter] + by), updated: op.date };
  });
  return finalize(doc, metas, doc.body);
}
function deprecateEntry(doc, op) {
  const existing = doc.entries.find((e) => e.meta.id === op.id);
  if (existing === void 0) return { ok: false, error: `deprecate_entry:\u6761\u76EE "${op.id}" \u4E0D\u5B58\u5728` };
  if (existing.deprecated) {
    return { ok: false, error: `deprecate_entry:\u6761\u76EE "${op.id}" \u5DF2\u662F\u5E9F\u5F03\u72B6\u6001(\u5E42\u7B49\u62D2\u7EDD,\u907F\u514D\u91CD\u590D\u5F52\u6863)` };
  }
  if (op.supersededBy !== void 0 && !doc.entries.some((e) => e.meta.id === op.supersededBy)) {
    return { ok: false, error: `deprecate_entry:superseded_by \u6761\u76EE "${op.supersededBy}" \u4E0D\u5B58\u5728` };
  }
  const span = spanOf(doc.body, op.id);
  if (span === void 0) return { ok: false, error: `deprecate_entry:\u6761\u76EE "${op.id}" \u951A\u70B9\u5B9A\u4F4D\u5931\u8D25(\u5185\u90E8\u9519\u8BEF)` };
  const cutFrom = lineStartOf(doc.body, span.openStart);
  const block = doc.body.slice(cutFrom, span.closeEnd).trimEnd();
  let body = doc.body.slice(0, cutFrom) + doc.body.slice(span.closeEnd);
  if (body.includes(ARCHIVE_HEADING)) {
    body = `${body.endsWith("\n") || body.length === 0 ? body : `${body}
`}${block}
`;
  } else {
    body = `${body.endsWith("\n") || body.length === 0 ? body : `${body}
`}
${ARCHIVE_HEADING}

${block}
`;
  }
  const metas = metasOf(doc).map((m) => m.id === op.id ? {
    ...m,
    deprecatedAt: op.date,
    ...op.supersededBy !== void 0 ? { supersededBy: op.supersededBy } : {}
  } : m);
  return finalize(doc, metas, body);
}
function mergeEntries(doc, op) {
  if (op.from.length === 0) return { ok: false, error: "merge_entries:from \u4E0D\u80FD\u4E3A\u7A7A" };
  if (op.from.includes(op.into)) return { ok: false, error: `merge_entries:from \u4E0D\u5F97\u5305\u542B\u76EE\u6807\u81EA\u8EAB("${op.into}")` };
  const target = doc.entries.find((e) => e.meta.id === op.into);
  if (target === void 0) return { ok: false, error: `merge_entries:\u76EE\u6807\u6761\u76EE "${op.into}" \u4E0D\u5B58\u5728` };
  for (const id of op.from) {
    if (!doc.entries.some((e) => e.meta.id === id)) {
      return { ok: false, error: `merge_entries:\u6765\u6E90\u6761\u76EE "${id}" \u4E0D\u5B58\u5728` };
    }
  }
  const mergedBody = (op.body ?? [target.body, ...op.from.map((id) => doc.entries.find((e) => e.meta.id === id)?.body ?? "")].filter((b) => b.trim().length > 0).join("\n\n")).trimEnd();
  const spans = op.from.map((id) => spanOf(doc.body, id)).filter((s) => s !== void 0).sort((a, b) => b.openStart - a.openStart);
  let body = doc.body;
  for (const span of spans) {
    const cutFrom = lineStartOf(body, span.openStart);
    body = body.slice(0, cutFrom) + body.slice(span.closeEnd);
  }
  const targetSpan = spanOf(body, op.into);
  if (targetSpan === void 0) return { ok: false, error: `merge_entries:\u76EE\u6807\u6761\u76EE "${op.into}" \u951A\u70B9\u5B9A\u4F4D\u5931\u8D25(\u5185\u90E8\u9519\u8BEF)` };
  body = replaceInner(body, targetSpan, mergedBody);
  const removed = new Set(op.from);
  const sourceMetas = doc.entries.filter((e) => removed.has(e.meta.id)).map((e) => e.meta);
  const helpful = target.meta.helpful + sourceMetas.reduce((acc, m) => acc + m.helpful, 0);
  const harmful = target.meta.harmful + sourceMetas.reduce((acc, m) => acc + m.harmful, 0);
  const origins = [target.meta.origin, ...sourceMetas.map((m) => m.origin)].filter((v) => v !== void 0 && v.length > 0);
  const metas = metasOf(doc).filter((m) => !removed.has(m.id)).map((m) => {
    if (m.id !== op.into) return m;
    return {
      ...m,
      helpful,
      harmful,
      updated: op.date,
      ...origins.length > 0 ? { origin: [...new Set(origins)].join("+") } : {},
      mergedFrom: [.../* @__PURE__ */ new Set([...m.mergedFrom ?? [], ...op.from])]
    };
  });
  return finalize(doc, metas, body);
}
function metasOf(doc) {
  return doc.entries.map((e) => e.meta);
}
function finalize(doc, metas, body) {
  const frontmatter = structuredClone(doc.frontmatter);
  const metadataRaw = frontmatter["metadata"];
  const metadata = typeof metadataRaw === "object" && metadataRaw !== null && !Array.isArray(metadataRaw) ? metadataRaw : {};
  const evoRaw = metadata["evo"];
  const evo = typeof evoRaw === "object" && evoRaw !== null && !Array.isArray(evoRaw) ? evoRaw : {};
  evo["entries"] = metas.map(toRow);
  metadata["evo"] = evo;
  frontmatter["metadata"] = metadata;
  const paired = pairEntries(frontmatter, body);
  if (!paired.ok) return { ok: false, error: paired.error };
  return { ok: true, doc: paired.doc };
}
function toRow(meta) {
  return {
    id: meta.id,
    helpful: meta.helpful,
    harmful: meta.harmful,
    updated: meta.updated,
    ...meta.origin !== void 0 && meta.origin.length > 0 ? { origin: meta.origin } : {},
    ...meta.mergedFrom !== void 0 && meta.mergedFrom.length > 0 ? { merged_from: [...meta.mergedFrom] } : {},
    ...meta.deprecatedAt !== void 0 ? { deprecated_at: meta.deprecatedAt } : {},
    ...meta.supersededBy !== void 0 && meta.supersededBy.length > 0 ? { superseded_by: meta.supersededBy } : {}
  };
}
function spanOf(body, id) {
  return scanAnchorSpans(body).find((s) => s.id === id && s.closed);
}
function replaceInner(body, span, inner) {
  return body.slice(0, span.innerStart) + `${inner.trimEnd()}
` + body.slice(span.innerEnd);
}
function lineStartOf(body, offset) {
  return offset === 0 ? 0 : body.lastIndexOf("\n", offset - 1) + 1;
}
function isArchived(doc, id) {
  return doc.entries.find((e) => e.meta.id === id)?.deprecated ?? false;
}
function nextId(doc) {
  const prefix = `S-${doc.name}-`;
  let max = 0;
  for (const entry of doc.entries) {
    if (!entry.meta.id.startsWith(prefix)) continue;
    const tail = entry.meta.id.slice(prefix.length);
    if (/^0*\d+$/.test(tail)) {
      const n = Number.parseInt(tail, 10);
      if (n > max) max = n;
    }
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}
export {
  applyDelta,
  applyDeltas
};
