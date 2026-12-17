import * as path from "node:path";
import { summarize } from "../events.js";
const WORKSPACE_RECORD_TYPE = "plugin:eterna-evals/workspace";
function parseLine(line, file, lineNo) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`${file}:${lineNo}: \u4E0D\u662F\u5408\u6CD5 JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file}:${lineNo}: \u5E94\u4E3A\u5BF9\u8C61,\u5B9E\u9645 ${JSON.stringify(parsed)}`);
  }
  const record = parsed;
  const type = typeof record.type === "string" ? record.type : void 0;
  const seq = typeof record.seq === "number" ? record.seq : void 0;
  const time = typeof record.time === "number" ? record.time : void 0;
  if (type === void 0 || seq === void 0 || time === void 0) {
    throw new Error(`${file}:${lineNo}: \u7F3A\u5C11 type/seq/time \u5B57\u6BB5(DSH SessionEvent \u5F62\u6001)`);
  }
  if (type.startsWith("plugin:")) {
    return { type, seq, time, data: record.data };
  }
  const base = { type, seq, time, data: record.data };
  return record.ignorable === true ? { ...base, ignorable: true } : base;
}
function workspaceFilesOf(records, file) {
  const files = /* @__PURE__ */ new Map();
  for (const record of records) {
    if (record.type !== WORKSPACE_RECORD_TYPE) continue;
    const data = record.data;
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new Error(`${file}: ${WORKSPACE_RECORD_TYPE} \u8BB0\u5F55\u7684 data \u5E94\u4E3A { files: {...} }`);
    }
    const filesField = data.files;
    if (typeof filesField !== "object" || filesField === null || Array.isArray(filesField)) {
      throw new Error(`${file}: ${WORKSPACE_RECORD_TYPE} \u8BB0\u5F55\u7F3A\u5C11 files \u6620\u5C04`);
    }
    for (const [rel, content] of Object.entries(filesField)) {
      if (typeof content !== "string") {
        throw new Error(`${file}: ${WORKSPACE_RECORD_TYPE}.files[${rel}] \u5E94\u4E3A\u5B57\u7B26\u4E32\u5185\u5BB9`);
      }
      files.set(rel, content);
    }
  }
  return files;
}
class ReplayAdapter {
  id = "replay";
  async run(input) {
    const fixtureRel = input.caseData.replay?.fixture ?? `fixtures/${input.caseData.id}.jsonl`;
    const fixture = path.isAbsolute(fixtureRel) ? fixtureRel : path.join(input.packDir, fixtureRel);
    let text;
    try {
      text = await readFile(fixture);
    } catch (cause) {
      throw new Error(`replay: fixture \u4E0D\u53EF\u8BFB(${fixture}): ${String(cause)}`);
    }
    const events = [];
    const pluginRecords = [];
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = parseLine(trimmed, fixture, index + 1);
      if (parsed.type.startsWith("plugin:")) pluginRecords.push(parsed);
      else events.push(parsed);
    }
    if (events.length === 0) {
      throw new Error(`replay: fixture \u65E0\u4F1A\u8BDD\u4E8B\u4EF6(${fixture})`);
    }
    const workspaceFiles = workspaceFilesOf(pluginRecords, fixture);
    await materializeWorkspace(input.workspaceDir, workspaceFiles);
    const summary = summarize(events);
    return {
      sessionRef: fixture,
      events,
      finalAnswerText: summary.finalAnswerText,
      notes: workspaceFiles.size === 0 ? [] : [`\u7269\u5316\u7EC8\u6001\u6587\u4EF6 ${workspaceFiles.size} \u4E2A(\u6765\u81EA ${WORKSPACE_RECORD_TYPE} \u8BB0\u5F55)`]
    };
  }
}
async function materializeWorkspace(workspaceDir, files) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  for (const [rel, content] of files) {
    const target = path.resolve(workspaceDir, rel);
    const root = path.resolve(workspaceDir);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`replay: \u7EC8\u6001\u6587\u4EF6\u8DEF\u5F84\u9003\u9038\u5DE5\u4F5C\u533A: ${rel}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}
async function readFile(file) {
  const { readFile: readFile2 } = await import("node:fs/promises");
  return readFile2(file, "utf8");
}
export {
  ReplayAdapter,
  WORKSPACE_RECORD_TYPE
};
