import { MEMORY_HALF_LIFE_DAYS, memoryRecallScore } from "./index-builder.js";
const PORTRAIT_MAX_PER_SECTION = 10;
const SECTION_KEYS = ["habits", "preferences", "requirements"];
const SECTION_TITLES = [
  ["habits", "\u5DE5\u4F5C\u4E60\u60EF"],
  ["preferences", "\u98CE\u683C\u504F\u597D"],
  ["requirements", "\u534F\u4F5C\u8981\u6C42"]
];
const REQUIREMENT_KEYWORDS = ["\u8981\u6C42", "\u5FC5\u987B", "\u52A1\u5FC5", "\u7981\u6B62", "\u4E0D\u8981", "\u4E0D\u5E94", "\u907F\u514D", "\u9075\u5B88", "must", "always", "never", "require", "shall"];
const PREFERENCE_KEYWORDS = ["\u98CE\u683C", "\u504F\u597D", "\u559C\u6B22", "\u559C\u597D", "\u503E\u5411", "\u8BED\u6C14", "\u683C\u5F0F", "\u8BED\u8A00", "prefer", "favorite", "style"];
const EMPTY_PLACEHOLDER = "(\u6682\u65E0)";
const SUMMARY_CHAR_CAP = 60;
const WORKSPACE_SECTION_TITLE = "\u5DE5\u4F5C\u533A\u7D22\u5F15";
function buildPortrait(records, options = {}) {
  const version = options.version ?? 1;
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`[memory] version \u5FC5\u987B\u662F \u22651 \u7684\u6574\u6570,\u5F97\u5230:${String(options.version)}`);
  }
  const nowMs = options.now?.() ?? Date.now();
  const halfLifeDays = options.halfLifeDays ?? MEMORY_HALF_LIFE_DAYS;
  const grouped = { habits: [], preferences: [], requirements: [] };
  for (const record of records) {
    if (record.scope !== "user" || record.kind !== "semantic" || record.reviewState !== "approved" || record.invalidAt !== null) {
      continue;
    }
    grouped[resolveSection(record, options.sectionHints)].push(record);
  }
  const includedIds = [];
  const blocks = [];
  for (const [key, title] of SECTION_TITLES) {
    const section = grouped[key].sort((a, b) => compareByRecall(a, b, nowMs, halfLifeDays));
    const included = section.slice(0, PORTRAIT_MAX_PER_SECTION);
    includedIds.push(...included.map((record) => record.id));
    blocks.push(renderSection(title, included.map(memoryLine), section.length - included.length, "\u6761"));
  }
  blocks.push(renderWorkspaceSection(options.domains ?? []));
  const frontmatter = [
    "---",
    `version: ${version}`,
    `generated_at: ${new Date(nowMs).toISOString()}`,
    `source_memory_ids: [${includedIds.sort((a, b) => a - b).join(", ")}]`,
    "---"
  ].join("\n");
  return `${[frontmatter, ...blocks].join("\n\n")}
`;
}
function classifySection(record) {
  const haystack = `${record.key}
${record.summary ?? ""}
${record.content}`.toLowerCase();
  if (REQUIREMENT_KEYWORDS.some((word) => haystack.includes(word))) return "requirements";
  if (PREFERENCE_KEYWORDS.some((word) => haystack.includes(word))) return "preferences";
  return "habits";
}
function resolveSection(record, hints) {
  const hint = hints?.get(record.id);
  return hint !== void 0 && SECTION_KEYS.includes(hint) ? hint : classifySection(record);
}
function compareByRecall(a, b, nowMs, halfLifeDays) {
  const left = memoryRecallScore(a, nowMs, halfLifeDays);
  const right = memoryRecallScore(b, nowMs, halfLifeDays);
  if (left !== right) return right - left;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return b.id - a.id;
}
function memoryLine(record) {
  const source = record.summary ?? record.content;
  const firstClause = source.split(/[。!?\uFF1B;\n]/u)[0]?.trim() ?? "";
  const chars = Array.from(firstClause);
  const summary = chars.length <= SUMMARY_CHAR_CAP ? firstClause : `${chars.slice(0, SUMMARY_CHAR_CAP).join("")}\u2026`;
  return `- ${record.key} \u2014 ${summary}`;
}
function renderSection(title, lines, omitted, unit) {
  const body = lines.length > 0 ? lines.join("\n") : EMPTY_PLACEHOLDER;
  const note = omitted > 0 ? `
(\u53E6\u6709 ${omitted} ${unit}\u6309\u6392\u5E8F\u622A\u65AD,\u672A\u5217\u51FA)` : "";
  return `## ${title}
${body}${note}`;
}
function renderWorkspaceSection(domains) {
  const registered = domains.filter((item) => item.registered !== null).sort((a, b) => {
    const left = a.lastUsedAt ?? a.createdAt;
    const right = b.lastUsedAt ?? b.createdAt;
    if (left !== right) return right - left;
    return a.domainKey < b.domainKey ? -1 : a.domainKey > b.domainKey ? 1 : 0;
  });
  const included = registered.slice(0, PORTRAIT_MAX_PER_SECTION);
  const lines = included.map((item) => `- ${item.label}(${item.domainKey}):\u8BB0\u5FC6 ${item.memoryCount} \u6761`);
  return renderSection(WORKSPACE_SECTION_TITLE, lines, registered.length - included.length, "\u4E2A\u57DF");
}
function parsePortraitDocument(raw) {
  let frontmatter = "";
  const body = raw.replace(/^---\n[\s\S]*?\n---\n?/u, (block) => {
    frontmatter = block;
    return "";
  });
  const versionMatch = frontmatter.match(/^version:\s*(\d+)\s*$/mu);
  const generatedMatch = frontmatter.match(/^generated_at:\s*(\S+)\s*$/mu);
  const sections = [];
  let current = null;
  for (const line of body.split("\n")) {
    const heading = line.match(/^##\s+(.+?)\s*$/u);
    if (heading !== null) {
      current = { title: heading[1] ?? "", lines: [] };
      sections.push(current);
      continue;
    }
    if (current !== null && line.trim().length > 0) {
      current.lines.push(line.replace(/^- /u, "").trim());
    }
  }
  return {
    version: versionMatch === null ? null : Number(versionMatch[1]),
    generatedAt: generatedMatch === null ? null : generatedMatch[1] ?? null,
    sections
  };
}
const PORTRAIT_CLASSIFY_ITEM_MAX_CHARS = 200;
const PORTRAIT_CLASSIFY_MAX_TOKENS = 512;
const PORTRAIT_CLASSIFY_PROMPT = [
  "# \u7528\u6237\u8BB0\u5FC6\u753B\u50CF\u5F52\u7C7B(curator)",
  "",
  "\u4F60\u4F1A\u770B\u5230\u82E5\u5E72\u6761\u7528\u6237\u8BB0\u5FC6(\u7F16\u53F7/\u952E/\u6B63\u6587)\u3002\u628A\u6BCF\u6761\u5F52\u5165\u6070\u597D\u4E00\u4E2A\u753B\u50CF\u5206\u8282:",
  "- habits:\u5DE5\u4F5C\u4E60\u60EF(\u600E\u4E48\u505A\u4E8B\u2014\u2014\u8282\u594F\u3001\u6D41\u7A0B\u3001\u5DE5\u5177\u4F7F\u7528\u4E60\u60EF\u7684\u7A33\u5B9A\u4E8B\u5B9E)",
  "- preferences:\u98CE\u683C\u504F\u597D(\u54C1\u5473\u4E0E\u8868\u8FBE\u503E\u5411\u2014\u2014\u8BED\u8A00\u3001\u683C\u5F0F\u3001\u8BED\u6C14)",
  "- requirements:\u534F\u4F5C\u8981\u6C42(\u6307\u4EE4\u6027\u7EA6\u675F\u2014\u2014\u5FC5\u987B/\u7981\u6B62/\u9075\u5B88\u7C7B\u8981\u6C42)",
  "",
  "\u7EAA\u5F8B:",
  "- \u6307\u4EE4\u6027\u8868\u8FF0\u5148\u5F52 requirements(\u300C\u5FC5\u987B\u7528 X \u98CE\u683C\u300D\u662F\u8981\u6C42,\u4E0D\u662F\u504F\u597D);",
  "- \u53EA\u4F9D\u636E\u8BB0\u5FC6\u6587\u672C\u672C\u8EAB,\u4E0D\u81C6\u6D4B;\u62FF\u4E0D\u51C6\u5F52 habits(\u515C\u5E95\u8282);",
  "- \u6BCF\u6761\u90FD\u5FC5\u987B\u7ED9\u51FA\u5F52\u5C5E,\u4E0D\u5F97\u9057\u6F0F\u3001\u4E0D\u5F97\u591A\u8282;",
  "- \u53EA\u8F93\u51FA JSON,\u4E0D\u8F93\u51FA\u4EFB\u4F55\u5176\u5B83\u6587\u5B57,\u5F62\u6001:",
  '  {"sections":{"<\u7F16\u53F7>":"habits|preferences|requirements"}}'
].join("\n");
function buildPortraitClassifyUserText(records) {
  const lines = records.map((record) => {
    const content = Array.from(record.content).slice(0, PORTRAIT_CLASSIFY_ITEM_MAX_CHARS).join("");
    return `${record.id}. [${record.key}] ${content}`;
  });
  return `\u5F85\u5F52\u7C7B\u8BB0\u5FC6 ${records.length} \u6761:
${lines.join("\n")}`;
}
function parsePortraitClassifyOutput(text, validIds) {
  const hints = /* @__PURE__ */ new Map();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return hints;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return hints;
  }
  const sections = parsed.sections;
  if (typeof sections !== "object" || sections === null) return hints;
  const allowed = new Set(validIds);
  for (const [rawId, rawKey] of Object.entries(sections)) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || !allowed.has(id)) continue;
    if (typeof rawKey === "string" && SECTION_KEYS.includes(rawKey)) {
      hints.set(id, rawKey);
    }
  }
  return hints;
}
export {
  PORTRAIT_CLASSIFY_MAX_TOKENS,
  PORTRAIT_CLASSIFY_PROMPT,
  PORTRAIT_MAX_PER_SECTION,
  buildPortrait,
  buildPortraitClassifyUserText,
  parsePortraitClassifyOutput,
  parsePortraitDocument
};
