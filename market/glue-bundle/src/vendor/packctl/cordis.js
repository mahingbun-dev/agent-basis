import { basename } from "node:path";
import { stripCommentsLineByLine } from "./util.js";
import { error } from "./types.js";
const BANNED_GLOBALS = [
  { pattern: /\bglobalThis\b/, reason: "\u65C1\u8DEF\u5168\u5C40\u5BF9\u8C61:\u4E00\u5207\u80FD\u529B\u987B\u7ECF ctx \u6CE8\u5165(coeffect \u5168\u58F0\u660E)" },
  { pattern: /\bprocess\.env\b/, reason: "\u65C1\u8DEF\u73AF\u5883\u53D8\u91CF:\u914D\u7F6E\u8D70\u63D2\u4EF6 Config \u58F0\u660E,\u4E0D\u8BFB\u88F8 env" },
  { pattern: /(?<!\.)\bsetTimeout\s*\(/, reason: "\u88F8\u5B9A\u65F6\u5668\u9003\u9038 Cordis \u56DE\u6536:\u8BF7\u7528 ctx.setTimeout(\u81EA\u52A8 dispose,effect \u914D\u9006)" },
  { pattern: /(?<!\.)\bsetInterval\s*\(/, reason: "\u88F8\u5B9A\u65F6\u5668\u9003\u9038 Cordis \u56DE\u6536:\u8BF7\u7528 ctx.setInterval(\u81EA\u52A8 dispose,effect \u914D\u9006)" },
  { pattern: /(?<!\.)\bsetImmediate\s*\(/, reason: "\u88F8\u5373\u65F6\u4EFB\u52A1\u9003\u9038 Cordis \u56DE\u6536:\u8BF7\u8D70 ctx \u8C03\u5EA6" }
];
const SERVICE_ID_CONST_RE = /export\s+const\s+([A-Z][A-Z0-9_]*)_SERVICE_ID\s*=\s*['"]([^'"\s]+)['"]/;
const SERVICE_ID_IFACE_RE = /readonly\s+id:\s*typeof\s+([A-Z][A-Z0-9_]*)_SERVICE_ID/;
function lintToolModule(source, expectedScope) {
  const findings = [];
  const rel = source.relPath;
  const stripped = stripCommentsLineByLine(source.text);
  const code = stripped.map((l) => l.text).join("\n");
  for (const { pattern, reason } of BANNED_GLOBALS) {
    for (const line of stripped) {
      const match = pattern.exec(line.text);
      if (match) {
        findings.push(error("CORD001", `${rel}:${String(line.line)}`, `${match[0]}:${reason}`));
      }
    }
  }
  if (basename(rel) === "index.ts") {
    return { findings, serviceIds: [] };
  }
  const serviceIds = [];
  const constMatches = [...code.matchAll(new RegExp(SERVICE_ID_CONST_RE.source, "g"))];
  if (constMatches.length === 0) {
    findings.push(error(
      "CORD002",
      rel,
      `\u672A\u5BFC\u51FA <NAME>_SERVICE_ID \u552F\u4E00 ID \u5E38\u91CF(provide \u53EF\u4EA4\u6362\u63A5\u53E3\u8981\u6C42\u6CE8\u518C\u8868 + \u552F\u4E00 ID \u5F62\u6001,\u5982 export const ${toScreamingSnake(rel)}_SERVICE_ID = '@scope/name')`
    ));
  }
  for (const match of constMatches) {
    const constName = match[1] ?? "";
    const value = match[2] ?? "";
    serviceIds.push({ module: rel, constName, value });
    if (!SERVICE_ID_IFACE_RE.test(code) || !code.includes(`readonly id: typeof ${constName}_SERVICE_ID`)) {
      findings.push(error(
        "CORD003",
        rel,
        `\u5BFC\u51FA\u4E86 ${constName}_SERVICE_ID \u4F46\u7F3A\u5C11\u542B readonly id: typeof ${constName}_SERVICE_ID \u7684\u5BFC\u51FA\u63A5\u53E3(\u53EF\u4EA4\u6362\u63A5\u53E3\u5F62\u6001)`
      ));
    }
    if (expectedScope !== void 0 && !value.startsWith(`@${expectedScope}/`)) {
      findings.push(error(
        "CORD004",
        rel,
        `SERVICE_ID "${value}" \u4E0D\u5728\u5305\u547D\u540D\u7A7A\u95F4 @${expectedScope}/ \u4E0B(\u63A5\u53E3 ID \u5FC5\u987B\u7528 @<industry>/* \u4F5C\u7528\u57DF,peer range \u4FDD\u5B88)`
      ));
    }
  }
  return { findings, serviceIds };
}
function lintServiceIdRegistry(all) {
  const seen = /* @__PURE__ */ new Map();
  const findings = [];
  for (const item of all) {
    const dupOf = seen.get(item.value);
    if (dupOf !== void 0) {
      findings.push(error("CORD005", item.module, `SERVICE_ID "${item.value}" \u4E0E ${dupOf} \u91CD\u590D(\u6CE8\u518C\u8868\u552F\u4E00 ID)`));
    } else {
      seen.set(item.value, item.module);
    }
  }
  return findings;
}
function toScreamingSnake(relPath) {
  const stem = relPath.split("/").pop()?.replace(/\.ts$/, "") ?? "TOOL";
  const parts = stem.split(/[-_.]/).filter((p) => p.length > 0);
  return (parts.length > 0 ? parts : ["TOOL"]).map((p) => p.toUpperCase()).join("_");
}
export {
  lintServiceIdRegistry,
  lintToolModule
};
