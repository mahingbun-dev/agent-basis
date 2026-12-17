import { parseDocument } from "yaml";
function parseYaml(text) {
  const doc = parseDocument(text, { strict: false });
  const first = doc.errors[0];
  if (first !== void 0) {
    const line = first.linePos?.[0].line;
    const pos = line !== void 0 ? `:${String(line)}` : "";
    return { ok: false, value: void 0, error: `${first.message}${pos}` };
  }
  return { ok: true, value: doc.toJS() };
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asStringArray(value) {
  if (!Array.isArray(value)) return void 0;
  return value.every((v) => typeof v === "string") ? value : void 0;
}
function splitFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { ok: false, body: text, error: "\u9996\u884C\u4E0D\u662F --- frontmatter \u56F4\u680F" };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) {
    return { ok: false, body: text, error: "frontmatter \u56F4\u680F\u672A\u95ED\u5408(\u7F3A\u5C11\u7ED3\u675F ---)" };
  }
  const frontmatter = normalized.slice(4, end);
  const body = normalized.slice(end + "\n---\n".length);
  return { ok: true, frontmatter, body };
}
const ENTRY_OPEN_RE = /<!--\s*E:\s*([^\s>]+?)\s*-->/g;
const ENTRY_CLOSE = "<!-- /E -->";
function parseEntryAnchors(body) {
  const anchors = [];
  for (const match of body.matchAll(ENTRY_OPEN_RE)) {
    const index = match.index;
    const closeIndex = body.indexOf(ENTRY_CLOSE, index);
    const nextOpen = body.slice(index + match[0].length).search(ENTRY_OPEN_RE);
    const nextOpenAbs = nextOpen < 0 ? body.length : index + match[0].length + nextOpen;
    anchors.push({
      id: match[1] ?? "",
      index,
      closed: closeIndex >= 0 && closeIndex < nextOpenAbs
    });
  }
  return anchors;
}
function stripCommentsLineByLine(source) {
  const out = [];
  let inBlockComment = false;
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    let text = "";
    let j = 0;
    let quote;
    while (j < raw.length) {
      const ch = raw[j] ?? "";
      const next = raw[j + 1] ?? "";
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j += 2;
        } else {
          j++;
        }
        continue;
      }
      if (quote !== void 0) {
        text += ch;
        if (ch === "\\") {
          text += next;
          j += 2;
          continue;
        }
        if (ch === quote) quote = void 0;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        text += ch;
        j++;
      } else if (ch === "/" && next === "/") {
        break;
      } else if (ch === "/" && next === "*") {
        inBlockComment = true;
        j += 2;
      } else {
        text += ch;
        j++;
      }
    }
    out.push({ line: i + 1, text });
  }
  return out;
}
function isKebabCase(value) {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value);
}
function isEntryId(value) {
  return /^S-[a-z0-9]+(-[a-z0-9]+)*$/.test(value);
}
export {
  ENTRY_CLOSE,
  ENTRY_OPEN_RE,
  asStringArray,
  isEntryId,
  isKebabCase,
  isRecord,
  parseEntryAnchors,
  parseYaml,
  splitFrontmatter,
  stripCommentsLineByLine
};
