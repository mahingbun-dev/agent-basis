import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord, matchAnyGlob } from "../governance/index.js";
const KINDS = ["turn-end", "tool-call", "usage", "governance"];
function isAuditFileName(name, prefix) {
  return name.startsWith(prefix) && name.endsWith(".jsonl") && /^\d{8}$/.test(name.slice(prefix.length, -".jsonl".length));
}
function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}
function decodeCursor(raw, filePrefix) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new RangeError("[eterna/audit] \u65E0\u6548\u6E38\u6807:\u4E0D\u662F\u5408\u6CD5\u7684 base64url JSON");
  }
  if (!isRecord(parsed)) throw new RangeError("[eterna/audit] \u65E0\u6548\u6E38\u6807:\u8F7D\u8377\u4E0D\u662F\u5BF9\u8C61");
  const f = parsed["f"];
  const l = parsed["l"];
  if (typeof f !== "string" || !isAuditFileName(f, filePrefix)) {
    throw new RangeError(`[eterna/audit] \u65E0\u6548\u6E38\u6807:\u6587\u4EF6\u540D\u4E0D\u5728 ${filePrefix}YYYYMMDD.jsonl \u5F62\u6001\u5185`);
  }
  if (typeof l !== "number" || !Number.isInteger(l) || l < 0) {
    throw new RangeError("[eterna/audit] \u65E0\u6548\u6E38\u6807:\u884C\u53F7\u5FC5\u987B\u662F \u22650 \u7684\u6574\u6570");
  }
  return { f, l };
}
function matches(record, filter) {
  if (filter.kinds !== void 0 && !filter.kinds.includes(record.kind)) return false;
  if (filter.isError !== void 0 && record.isError !== filter.isError) return false;
  if (filter.tool !== void 0 && (record.tool === void 0 || !matchAnyGlob(record.tool, filter.tool))) return false;
  if (filter.since !== void 0 && (record.at === void 0 || record.at < filter.since)) return false;
  if (filter.until !== void 0 && (record.at === void 0 || record.at > filter.until)) return false;
  return true;
}
function asAuditRecord(value) {
  if (!isRecord(value)) return void 0;
  const kind = value["kind"];
  if (typeof kind !== "string" || !KINDS.includes(kind)) return void 0;
  return value;
}
async function queryAuditRecords(options) {
  const { dir, filePrefix, filter } = options;
  const limit = filter.limit;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("[eterna/audit] limit \u5FC5\u987B\u662F \u22651 \u7684\u6574\u6570");
  const start = filter.cursor !== void 0 ? decodeCursor(filter.cursor, filePrefix) : void 0;
  const dirEntries = await readdir(dir).catch(() => []);
  const files = dirEntries.filter((name) => isAuditFileName(name, filePrefix)).sort().filter((name) => start === void 0 || name >= start.f);
  const records = [];
  let lastHit;
  let moreHitsAhead = false;
  for (const name of files) {
    const fromLine = start !== void 0 && name === start.f ? start.l + 1 : 0;
    const stream = createReadStream(join(dir, name), "utf8");
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      let lineNo = 0;
      for await (const line of lines) {
        const index = lineNo;
        lineNo += 1;
        if (index < fromLine) continue;
        const text = line.trim();
        if (text === "") continue;
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          continue;
        }
        const record = asAuditRecord(parsed);
        if (record === void 0) continue;
        if (!matches(record, filter)) continue;
        if (records.length < limit) {
          records.push(record);
          lastHit = { f: name, l: index };
        } else {
          moreHitsAhead = true;
          break;
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    if (moreHitsAhead) break;
  }
  if (moreHitsAhead && lastHit !== void 0) {
    return { records, nextCursor: encodeCursor(lastHit) };
  }
  return { records };
}
export {
  queryAuditRecords
};
