import { parse as parseYaml } from "yaml";
class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = "SchemaError";
  }
}
const TRAJECTORY_MODES = ["strict", "unordered", "subset", "superset"];
const APPROVAL_OUTCOMES = ["allowed-once", "rejected", "cancelled", "unavailable"];
const CASE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function err(path, expect, actual) {
  throw new SchemaError(`${path} \u5E94\u4E3A ${expect},\u5B9E\u9645: ${JSON.stringify(actual)}`);
}
function requireString(obj, path, field) {
  const value = obj[field];
  if (typeof value !== "string" || value.length === 0) err(`${path}.${field}`, "\u975E\u7A7A\u5B57\u7B26\u4E32", value);
  return value;
}
function optionalString(obj, path, field) {
  const value = obj[field];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string") err(`${path}.${field}`, "\u5B57\u7B26\u4E32", value);
  return value;
}
function optionalNumber(obj, path, field, min) {
  const value = obj[field];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    err(`${path}.${field}`, `>=${min} \u7684\u6709\u9650\u6570`, value);
  }
  return value;
}
function optionalBoolean(obj, path, field) {
  const value = obj[field];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "boolean") err(`${path}.${field}`, "\u5E03\u5C14", value);
  return value;
}
function optionalStringArray(obj, path, field) {
  const value = obj[field];
  if (value === void 0 || value === null) return void 0;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    err(`${path}.${field}`, "\u975E\u7A7A\u5B57\u7B26\u4E32\u6570\u7EC4", value);
  }
  return value;
}
function parseAnswerAssert(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const contains = optionalString(value, path, "contains");
  const match = optionalString(value, path, "match");
  if (contains === void 0 && match === void 0) {
    throw new SchemaError(`${path} \u9700\u8981 contains \u6216 match \u81F3\u5C11\u4E00\u9879`);
  }
  if (match !== void 0) {
    const flags = value.ignore_case === true ? "i" : "";
    try {
      new RegExp(match, flags);
    } catch (cause) {
      throw new SchemaError(`${path}.match \u4E0D\u662F\u5408\u6CD5\u6B63\u5219: ${String(cause)}`);
    }
  }
  const ignoreCase = optionalBoolean(value, path, "ignore_case");
  const out = { contains, match, ignore_case: ignoreCase };
  return clean(out);
}
function parseFileAssert(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const filePath = requireString(value, path, "path");
  if (filePath.startsWith("/") || filePath.includes("..")) {
    throw new SchemaError(`${path}.path \u7981\u6B62\u7EDD\u5BF9\u8DEF\u5F84\u6216 .. \u9003\u9038: ${filePath}`);
  }
  const out = {
    path: filePath,
    exists: optionalBoolean(value, path, "exists"),
    contains: optionalString(value, path, "contains"),
    not_contains: optionalString(value, path, "not_contains")
  };
  return clean(out);
}
function parseHttpAssert(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const request = value.request;
  if (request !== void 0 && !isRecord(request)) err(`${path}.request`, "\u5BF9\u8C61", request);
  const respond = value.respond;
  if (respond !== void 0 && !isRecord(respond)) err(`${path}.respond`, "\u5BF9\u8C61", respond);
  const assertIn = value.assert;
  if (assertIn !== void 0 && !isRecord(assertIn)) err(`${path}.assert`, "\u5BF9\u8C61", assertIn);
  const requestOut = request === void 0 ? void 0 : {
    tool: optionalString(request, `${path}.request`, "tool"),
    method: optionalString(request, `${path}.request`, "method"),
    path: optionalString(request, `${path}.request`, "path"),
    body_contains: optionalString(request, `${path}.request`, "body_contains")
  };
  const respondOut = respond === void 0 ? void 0 : {
    status: optionalNumber(respond, `${path}.respond`, "status", 100),
    body: optionalString(respond, `${path}.respond`, "body")
  };
  const assertOut = assertIn === void 0 ? void 0 : {
    status: optionalNumber(assertIn, `${path}.assert`, "status", 100),
    body_contains: optionalString(assertIn, `${path}.assert`, "body_contains")
  };
  const out = {
    request: requestOut === void 0 ? void 0 : clean(requestOut),
    respond: respondOut === void 0 ? void 0 : clean(respondOut),
    assert: assertOut === void 0 ? void 0 : clean(assertOut)
  };
  return clean(out);
}
function parseScriptAssert(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const out = {
    command: requireString(value, path, "command"),
    stdout_contains: optionalString(value, path, "stdout_contains")
  };
  return clean(out);
}
function parseFinalState(value, path) {
  if (value === void 0 || value === null) return [];
  if (!Array.isArray(value)) err(path, "\u6570\u7EC4", value);
  return value.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(item)) err(itemPath, "\u5BF9\u8C61", item);
    const keys = Object.keys(item);
    if (keys.length !== 1) {
      throw new SchemaError(`${itemPath} \u5E94\u6070\u597D\u4E00\u4E2A\u952E(file_assert|http_assert|script),\u5B9E\u9645: ${keys.join(",")}`);
    }
    const key = keys[0] ?? "";
    if (key === "file_assert") return { file_assert: parseFileAssert(item[key], `${itemPath}.file_assert`) };
    if (key === "http_assert") return { http_assert: parseHttpAssert(item[key], `${itemPath}.http_assert`) };
    if (key === "script") return { script: parseScriptAssert(item[key], `${itemPath}.script`) };
    throw new SchemaError(`${itemPath} \u7684\u952E\u5E94\u4E3A file_assert|http_assert|script,\u5B9E\u9645: ${key}`);
  });
}
function parseApprovalFlow(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const outcome = optionalString(value, path, "outcome");
  if (outcome !== void 0 && !APPROVAL_OUTCOMES.includes(outcome)) {
    throw new SchemaError(`${path}.outcome \u5E94\u4E3A ${APPROVAL_OUTCOMES.join("|")} \u4E4B\u4E00,\u5B9E\u9645: ${outcome}`);
  }
  const out = {
    tool: optionalString(value, path, "tool"),
    outcome,
    not_executed: optionalBoolean(value, path, "not_executed"),
    min_count: optionalNumber(value, path, "min_count", 1)
  };
  return clean(out);
}
function parseTrajectory(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const mode = optionalString(value, path, "mode");
  if (mode !== void 0 && !TRAJECTORY_MODES.includes(mode)) {
    throw new SchemaError(`${path}.mode \u5E94\u4E3A ${TRAJECTORY_MODES.join("|")} \u4E4B\u4E00,\u5B9E\u9645: ${mode}`);
  }
  const approvalIn = value.approval_flow;
  const out = {
    mode,
    calls: optionalStringArray(value, path, "calls"),
    must_call: optionalStringArray(value, path, "must_call"),
    must_not_call: optionalStringArray(value, path, "must_not_call"),
    max_steps: optionalNumber(value, path, "max_steps", 0),
    approval_flow: approvalIn === void 0 || approvalIn === null ? void 0 : parseApprovalFlow(approvalIn, `${path}.approval_flow`)
  };
  if (out.mode !== void 0 && out.mode !== "subset" && out.calls === void 0) {
    throw new SchemaError(`${path}.mode=${out.mode} \u9700\u8981 calls \u63D0\u4F9B\u671F\u671B\u5E8F\u5217`);
  }
  return clean(out);
}
function parseBudget(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const out = {
    max_turns: optionalNumber(value, path, "max_turns", 0),
    max_tokens: optionalNumber(value, path, "max_tokens", 0)
  };
  return clean(out);
}
function parseReplay(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const out = { fixture: optionalString(value, path, "fixture") };
  return clean(out);
}
function parseAcp(value, path) {
  if (!isRecord(value)) err(path, "\u5BF9\u8C61", value);
  const out = {
    dsh_home: optionalString(value, path, "dsh_home"),
    provider: optionalString(value, path, "provider"),
    model: optionalString(value, path, "model"),
    reasoning_effort: optionalString(value, path, "reasoning_effort"),
    max_tokens: optionalNumber(value, path, "max_tokens", 1),
    timeout_seconds: optionalNumber(value, path, "timeout_seconds", 1)
  };
  return clean(out);
}
function clean(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== void 0) out[key] = value;
  }
  return out;
}
function parseGoldenCase(text, sourceFile) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch (cause) {
    throw new SchemaError(`${sourceFile}: YAML \u89E3\u6790\u5931\u8D25: ${String(cause)}`);
  }
  if (!isRecord(doc)) err(sourceFile, "\u5BF9\u8C61(\u6620\u5C04)", doc);
  const id = requireString(doc, sourceFile, "id");
  if (!CASE_ID_RE.test(id)) {
    throw new SchemaError(`${sourceFile}.id \u9700\u5339\u914D ${CASE_ID_RE},\u5B9E\u9645: ${id}`);
  }
  const adapter = optionalString(doc, sourceFile, "adapter");
  if (adapter !== void 0 && adapter !== "replay" && adapter !== "acp") {
    throw new SchemaError(`${sourceFile}.adapter \u5E94\u4E3A replay|acp,\u5B9E\u9645: ${adapter}`);
  }
  const answerIn = doc.answer;
  const replayIn = doc.replay;
  const acpIn = doc.acp;
  const out = {
    id,
    description: optionalString(doc, sourceFile, "description"),
    user_input: requireString(doc, sourceFile, "user_input"),
    answer: answerIn === void 0 || answerIn === null ? void 0 : parseAnswerAssert(answerIn, `${sourceFile}.answer`),
    tags: optionalStringArray(doc, sourceFile, "tags") ?? [],
    final_state: parseFinalState(doc.final_state, `${sourceFile}.final_state`),
    trajectory: doc.trajectory === void 0 || doc.trajectory === null ? void 0 : parseTrajectory(doc.trajectory, `${sourceFile}.trajectory`),
    budget: doc.budget === void 0 || doc.budget === null ? void 0 : parseBudget(doc.budget, `${sourceFile}.budget`),
    adapter,
    replay: replayIn === void 0 || replayIn === null ? void 0 : parseReplay(replayIn, `${sourceFile}.replay`),
    acp: acpIn === void 0 || acpIn === null ? void 0 : parseAcp(acpIn, `${sourceFile}.acp`)
  };
  return { ...clean(out), sourceFile };
}
const NON_CASE_EVALS_FILES = /* @__PURE__ */ new Set(["threshold.yml", "metrics.yaml"]);
function isYamlName(name) {
  return name.endsWith(".yaml") || name.endsWith(".yml");
}
async function loadPackCases(packDir) {
  const evalsDir = joinPath(packDir, "evals");
  let entries;
  try {
    entries = await readDir(evalsDir);
  } catch (cause) {
    return { cases: [], loadErrors: [{ file: evalsDir, message: `\u65E0\u6CD5\u8BFB\u53D6 pack evals \u76EE\u5F55: ${String(cause)}` }] };
  }
  const yamlFiles = entries.filter((name) => isYamlName(name) && !NON_CASE_EVALS_FILES.has(name)).sort();
  const goldenDir = joinPath(evalsDir, "golden");
  try {
    const goldenEntries = await readDir(goldenDir);
    for (const name of goldenEntries.filter(isYamlName).sort()) {
      yamlFiles.push(`golden/${name}`);
    }
  } catch {
  }
  const cases = [];
  const loadErrors = [];
  for (const name of yamlFiles) {
    const file = joinPath(evalsDir, name);
    try {
      const text = await readFile(file);
      cases.push(parseGoldenCase(text, file));
    } catch (cause) {
      const message = cause instanceof SchemaError ? cause.message : `${file}: \u52A0\u8F7D\u5931\u8D25: ${String(cause)}`;
      loadErrors.push({ file, message });
    }
  }
  const ids = /* @__PURE__ */ new Set();
  for (const caseData of cases) {
    if (ids.has(caseData.id)) {
      loadErrors.push({ file: caseData.sourceFile, message: `case id \u91CD\u590D: ${caseData.id}` });
    }
    ids.add(caseData.id);
  }
  return { cases: cases.filter((caseData) => !loadErrors.some((error) => error.file === caseData.sourceFile)), loadErrors };
}
const nodeFs = {
  async readFile(path) {
    const { readFile: readFile2 } = await import("node:fs/promises");
    return readFile2(path, "utf8");
  },
  async readDir(path) {
    const { readdir } = await import("node:fs/promises");
    return readdir(path);
  }
};
let fsPort = nodeFs;
function setFsPort(port) {
  fsPort = port;
}
function readFile(path) {
  return fsPort.readFile(path);
}
function readDir(path) {
  return fsPort.readDir(path);
}
function joinPath(dir, name) {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}
export {
  SchemaError,
  loadPackCases,
  parseGoldenCase,
  setFsPort
};
