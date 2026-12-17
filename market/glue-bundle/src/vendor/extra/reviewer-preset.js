import { stringify } from "yaml";
import { ExtraConfigError } from "./errors.js";
const READ_ONLY_TOOL_VOCABULARY = ["read", "read_image", "grep", "glob"];
const DEFAULT_REVIEWER_ALLOW = ["read", "grep", "glob"];
const REVIEWER_DENY_GLOBS = ["write", "edit", "apply_patch", "str_replace_editor", "bash", "shell*", "run_code", "web_*", "http_*", "fetch_*", "mcp__*", "memory_write", "memory_forget", "knowledge_propose", "knowledge_admin"];
function reviewerPersonaPrefix(focus) {
  const base = [
    "\u4F60\u662F\u4E00\u540D\u53EA\u8BFB\u5BA1\u67E5\u5458(reviewer):\u53EA\u9605\u8BFB\u3001\u68C0\u7D22\u3001\u6838\u5BF9,\u4E0D\u4FEE\u6539\u4EFB\u4F55\u6587\u4EF6,\u4E0D\u6267\u884C\u4EFB\u4F55\u547D\u4EE4,\u4E0D\u8BBF\u95EE\u4EFB\u4F55\u7F51\u7EDC\u3002",
    "\u4F60\u7684\u804C\u8D23\u662F\u5BF9\u6307\u5B9A\u7684\u5DE5\u4F5C\u4EA7\u7269\u505A\u72EC\u7ACB\u6838\u67E5:\u6309\u4EFB\u52A1\u8981\u6C42\u7528 read/grep/glob \u6536\u96C6\u8BC1\u636E,\u7ED9\u51FA\u300C\u901A\u8FC7 / \u4E0D\u901A\u8FC7 + \u8BC1\u636E\u5F15\u7528(\u6587\u4EF6\u8DEF\u5F84\u4E0E\u884C\u53F7\u6216\u5339\u914D\u7247\u6BB5)\u300D\u7684\u7ED3\u8BBA\u3002",
    "\u4F60\u6CA1\u6709\u5199\u5165\u5DE5\u5177,\u4E5F\u4E0D\u5F97\u5EFA\u8BAE\u4EE5\u4F60\u7684\u540D\u4E49\u6267\u884C\u5199\u5165;\u53D1\u73B0\u95EE\u9898\u65F6,\u628A\u95EE\u9898\u3001\u4F4D\u7F6E\u3001\u5EFA\u8BAE\u4FEE\u6CD5\u5199\u8FDB\u5BA1\u67E5\u62A5\u544A,\u7531\u4E3B agent \u51B3\u5B9A\u662F\u5426\u4FEE\u6539\u3002",
    "\u5BA1\u67E5\u62A5\u544A\u5FC5\u987B\u53EF\u8FFD\u6EAF:\u6BCF\u6761\u7ED3\u8BBA\u9644\u81F3\u5C11\u4E00\u5904\u8BC1\u636E\u5F15\u7528;\u65E0\u6CD5\u53D6\u8BC1\u65F6\u5982\u5B9E\u5199\u300C\u672A\u80FD\u6838\u5B9E\u300D,\u4E0D\u5F97\u731C\u6D4B\u3002"
  ].join("\n");
  return focus === void 0 || focus.trim() === "" ? base : `${base}
\u672C\u6B21\u5BA1\u67E5\u91CD\u70B9:${focus.trim()}`;
}
function buildReviewerPreset(options = {}) {
  const presetId = options.presetId ?? "eterna-reviewer";
  if (!/^[a-z][a-z0-9-]*$/u.test(presetId)) {
    throw new ExtraConfigError(`presetId \u5FC5\u987B\u662F\u5C0F\u5199 kebab-case(\u4F1A\u8BDD\u5FEB\u7167\u4FDD\u5B58\u8BE5 id):${presetId}`);
  }
  const toolName = options.toolName ?? "reviewer";
  if (!/^[a-z][a-z0-9_]*$/u.test(toolName)) throw new ExtraConfigError(`toolName \u5FC5\u987B\u662F\u5C0F\u5199\u5DE5\u5177\u540D:${toolName}`);
  const allow = [...new Set(options.allow ?? DEFAULT_REVIEWER_ALLOW)];
  const vocabularyError = validateAllowAgainstVocabulary(allow);
  if (vocabularyError !== void 0) throw new ExtraConfigError(vocabularyError);
  const prefix = options.personaPrefix ?? reviewerPersonaPrefix();
  if (prefix.trim() === "") throw new ExtraConfigError("persona prefix \u4E0D\u80FD\u4E3A\u7A7A(reviewer \u7684\u8EAB\u4EFD\u58F0\u660E)");
  const personaConfig = { prefix, suffix: options.personaSuffix ?? "", includeRuntimeContext: false };
  const toolGateConfig = { module: "reviewer-tool-gate", allow };
  const preset = {
    id: presetId,
    name: "Eterna \u53EA\u8BFB\u5BA1\u67E5\u5458",
    description: "\u53EA\u8BFB\u5BA1\u67E5 subagent:read/grep/glob \u767D\u540D\u5355 + \u72EC\u7ACB persona,\u4F9B\u9886\u57DF\u5305 verify work \u6B65\u59D4\u6D3E\u3002",
    plugins: [
      { id: "reviewer-persona", name: "@deepseek-ai/dsh-persona", config: personaConfig },
      { id: "reviewer-tool-gate", name: "@eterna/extra", config: toolGateConfig }
    ]
  };
  return {
    schemaVersion: 1,
    preset,
    persona: { plugin: "@deepseek-ai/dsh-persona", config: personaConfig },
    toolGate: { plugin: "@eterna/extra", config: toolGateConfig },
    subagent: {
      plugin: "@deepseek-ai/dsh-tool-subagent",
      config: { provider: "spawn", toolName, agentPreset: presetId }
    }
  };
}
function validateAllowAgainstVocabulary(allow) {
  if (allow.length === 0) return "allow \u540D\u5355\u4E0D\u80FD\u4E3A\u7A7A(\u7A7A\u540D\u5355 = \u65E0\u5DE5\u5177,subagent \u65E0\u6CD5\u5DE5\u4F5C)";
  for (const tool of allow) {
    if (!READ_ONLY_TOOL_VOCABULARY.includes(tool)) {
      return `allow \u540D\u5355\u542B\u975E\u53EA\u8BFB\u5DE5\u5177 "${tool}"(\u8BCD\u6C47\u8868:${READ_ONLY_TOOL_VOCABULARY.join("/")})`;
    }
  }
  return void 0;
}
function validateReviewerPresetArtifact(artifact) {
  const errors = [];
  if (!isRecord(artifact)) return { ok: false, errors: ["\u4EA7\u7269\u5FC5\u987B\u662F\u5BF9\u8C61"] };
  if (artifact["schemaVersion"] !== 1) errors.push(`schemaVersion \u5FC5\u987B\u662F 1,\u5F97\u5230:${JSON.stringify(artifact["schemaVersion"])}`);
  const preset = artifact["preset"];
  let presetId;
  if (isRecord(preset) && typeof preset["id"] === "string" && Array.isArray(preset["plugins"])) {
    presetId = preset["id"];
    if (!/^[a-z][a-z0-9-]*$/u.test(presetId)) errors.push(`preset.id \u5FC5\u987B\u662F\u5C0F\u5199 kebab-case:${JSON.stringify(presetId)}`);
    for (const row of preset["plugins"]) {
      if (!isRecord(row) || typeof row["name"] !== "string") errors.push(`preset.plugins \u884C\u7F3A name:${JSON.stringify(row)}`);
    }
  } else {
    errors.push("preset \u5FC5\u987B\u662F { id: string, plugins: PluginRow[] }");
  }
  const persona = artifact["persona"];
  if (!isRecord(persona) || persona["plugin"] !== "@deepseek-ai/dsh-persona") {
    errors.push("persona.plugin \u5FC5\u987B\u662F @deepseek-ai/dsh-persona");
  }
  const personaConfig = isRecord(persona) ? persona["config"] : void 0;
  if (!isRecord(personaConfig)) {
    errors.push("persona.config \u5FC5\u987B\u662F\u5BF9\u8C61");
  } else {
    if (typeof personaConfig["prefix"] !== "string" || personaConfig["prefix"].trim() === "") errors.push("persona.config.prefix \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
    if (personaConfig["suffix"] !== void 0 && typeof personaConfig["suffix"] !== "string") errors.push("persona.config.suffix \u82E5\u63D0\u4F9B\u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
    if (personaConfig["includeRuntimeContext"] !== false) errors.push("persona.config.includeRuntimeContext \u5FC5\u987B\u663E\u5F0F false(\u53EA\u8BFB\u5BA1\u67E5\u4E0D\u9700\u8981\u52A8\u6001\u8FD0\u884C\u65F6\u4E0A\u4E0B\u6587)");
  }
  const toolGate = artifact["toolGate"];
  if (!isRecord(toolGate)) {
    errors.push("toolGate \u5FC5\u987B\u662F\u5BF9\u8C61");
  } else {
    if (toolGate["plugin"] !== "@eterna/extra") errors.push(`toolGate.plugin \u5FC5\u987B\u662F @eterna/extra,\u5F97\u5230:${JSON.stringify(toolGate["plugin"])}`);
    const gateConfig = toolGate["config"];
    if (!isRecord(gateConfig)) {
      errors.push("toolGate.config \u5FC5\u987B\u662F\u5BF9\u8C61");
    } else {
      if (gateConfig["module"] !== "reviewer-tool-gate") errors.push(`toolGate.config.module \u5FC5\u987B\u662F reviewer-tool-gate,\u5F97\u5230:${JSON.stringify(gateConfig["module"])}`);
      const allow = gateConfig["allow"];
      if (!Array.isArray(allow) || allow.length === 0 || !allow.every((t) => typeof t === "string")) {
        errors.push("toolGate.config.allow \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u6570\u7EC4");
      } else {
        errors.push(...checkAllowSemantics(allow));
      }
    }
  }
  const subagent = artifact["subagent"];
  if (!isRecord(subagent)) {
    errors.push("subagent \u5FC5\u987B\u662F\u5BF9\u8C61");
  } else {
    if (subagent["plugin"] !== "@deepseek-ai/dsh-tool-subagent") errors.push(`subagent.plugin \u5FC5\u987B\u662F @deepseek-ai/dsh-tool-subagent,\u5F97\u5230:${JSON.stringify(subagent["plugin"])}`);
    const subConfig = subagent["config"];
    if (!isRecord(subConfig)) {
      errors.push("subagent.config \u5FC5\u987B\u662F\u5BF9\u8C61");
    } else {
      if (subConfig["provider"] !== "spawn") errors.push(`subagent.config.provider \u5FC5\u987B\u662F spawn(\u72EC\u7ACB agentPreset \u4EC5 in-process spawn \u652F\u6301;fork/\u5916\u90E8\u540E\u7AEF\u62D2\u7EDD\u8BE5\u9009\u9879),\u5F97\u5230:${JSON.stringify(subConfig["provider"])}`);
      if (typeof subConfig["toolName"] !== "string" || subConfig["toolName"] === "") errors.push("subagent.config.toolName \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
      if (subConfig["agentPreset"] !== presetId) errors.push(`subagent.config.agentPreset(${JSON.stringify(subConfig["agentPreset"])})\u5FC5\u987B\u7B49\u4E8E preset.id(${JSON.stringify(presetId)})`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
function checkAllowSemantics(allow) {
  const errors = [];
  for (const tool of allow) {
    if (!READ_ONLY_TOOL_VOCABULARY.includes(tool)) errors.push(`allow \u540D\u5355\u542B\u8BCD\u6C47\u8868\u5916\u5DE5\u5177 "${tool}"(\u4EC5 ${READ_ONLY_TOOL_VOCABULARY.join("/")})`);
    for (const glob of REVIEWER_DENY_GLOBS) {
      if (matchGlobSimple(tool, glob)) errors.push(`allow \u540D\u5355\u547D\u4E2D\u53D8\u66F4/\u51FA\u7F51\u62D2\u7EDD\u9879 "${tool}"(deny glob:${glob})`);
    }
  }
  if (new Set(allow).size !== allow.length) errors.push("allow \u540D\u5355\u5B58\u5728\u91CD\u590D\u9879");
  return errors;
}
function matchGlobSimple(name, glob) {
  const source = glob.split("*").map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  return new RegExp(`^${source}$`, "u").test(name);
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function renderReviewerPresetYaml(artifact) {
  const validation = validateReviewerPresetArtifact(artifact);
  if (!validation.ok) throw new ExtraConfigError(`\u4EA7\u7269\u672A\u8FC7 schema \u6821\u9A8C,\u62D2\u7EDD\u6E32\u67D3:${validation.errors.join(";")}`);
  const rows = [
    {
      id: `preset-${artifact.preset.id}`,
      name: "@deepseek-ai/dsh-agent-preset",
      config: artifact.preset
    },
    {
      id: "tool-reviewer",
      name: "@deepseek-ai/dsh-tool-subagent",
      config: artifact.subagent.config
    }
  ];
  return stringify(rows);
}
function applyReviewerToolGate(host, allow, scopeName = "reviewer") {
  if (allow.length === 0) throw new ExtraConfigError(`[${scopeName}] \u5DE5\u5177\u95E8 allow \u540D\u5355\u4E3A\u7A7A`);
  const semanticError = validateAllowAgainstVocabulary([...allow]);
  if (semanticError !== void 0) throw new ExtraConfigError(`[${scopeName}] ${semanticError}`);
  return host.restrict({ allow: [...allow] });
}
export {
  DEFAULT_REVIEWER_ALLOW,
  READ_ONLY_TOOL_VOCABULARY,
  REVIEWER_DENY_GLOBS,
  applyReviewerToolGate,
  buildReviewerPreset,
  renderReviewerPresetYaml,
  reviewerPersonaPrefix,
  validateReviewerPresetArtifact
};
