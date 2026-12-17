import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const MEMORY_OVERRIDES_FILENAME = "memory.config.json";
function memoryOverridesDirForDb(dbPath) {
  return dirname(dbPath);
}
function memoryOverridesPathForDb(dbPath) {
  return join(memoryOverridesDirForDb(dbPath), MEMORY_OVERRIDES_FILENAME);
}
function memoryOverridesDir(workspaceRoot = process.cwd()) {
  return join(workspaceRoot, ".eterna");
}
function memoryOverridesPath(workspaceRoot = process.cwd()) {
  return join(memoryOverridesDir(workspaceRoot), MEMORY_OVERRIDES_FILENAME);
}
const MEMORY_WRITE_POLICIES = ["explicit-only", "auto-review", "full-auto"];
const DEFAULT_MEMORY_WRITE_POLICY = "auto-review";
function parseMemoryOverrides(raw) {
  if (typeof raw !== "object" || raw === null) return { error: "\u914D\u7F6E\u5FC5\u987B\u662F\u5BF9\u8C61" };
  const input = raw;
  const out = {};
  if (input.portraitEnabled !== void 0) {
    if (typeof input.portraitEnabled !== "boolean") return { error: "portraitEnabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    out.portraitEnabled = input.portraitEnabled;
  }
  if (input.domainEnabled !== void 0) {
    if (typeof input.domainEnabled !== "boolean") return { error: "domainEnabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    out.domainEnabled = input.domainEnabled;
  }
  if (input.writePolicy !== void 0) {
    if (typeof input.writePolicy !== "string" || !MEMORY_WRITE_POLICIES.includes(input.writePolicy)) {
      return { error: `writePolicy \u53EA\u5141\u8BB8 ${MEMORY_WRITE_POLICIES.join(" / ")}` };
    }
    out.writePolicy = input.writePolicy;
  }
  if (input.distillEnabled !== void 0) {
    if (typeof input.distillEnabled !== "boolean") return { error: "distillEnabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    out.distillEnabled = input.distillEnabled;
  }
  if (input.distillParticipate !== void 0) {
    if (typeof input.distillParticipate !== "boolean") return { error: "distillParticipate \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    out.distillParticipate = input.distillParticipate;
  }
  if (input.distillMinUsers !== void 0) {
    if (typeof input.distillMinUsers !== "number" || !Number.isFinite(input.distillMinUsers) || input.distillMinUsers < 1) {
      return { error: "distillMinUsers \u5FC5\u987B\u662F \u22651 \u7684\u6570\u5B57" };
    }
    out.distillMinUsers = input.distillMinUsers;
  }
  return out;
}
function parsedOverridesOf(result) {
  return "error" in result ? void 0 : result;
}
function resolveEffectiveFlags(overrides) {
  return {
    portraitEnabled: overrides.portraitEnabled ?? true,
    domainEnabled: overrides.domainEnabled ?? true,
    writePolicy: overrides.writePolicy ?? DEFAULT_MEMORY_WRITE_POLICY
  };
}
function readMemoryOverridesFile(path = memoryOverridesPath()) {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsedOverridesOf(parseMemoryOverrides(parsed)) ?? {};
  } catch {
    return {};
  }
}
export {
  DEFAULT_MEMORY_WRITE_POLICY,
  MEMORY_OVERRIDES_FILENAME,
  MEMORY_WRITE_POLICIES,
  memoryOverridesDir,
  memoryOverridesDirForDb,
  memoryOverridesPath,
  memoryOverridesPathForDb,
  parseMemoryOverrides,
  parsedOverridesOf,
  readMemoryOverridesFile,
  resolveEffectiveFlags
};
