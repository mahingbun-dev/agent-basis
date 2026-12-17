import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PROMPT_REGISTRY_ENTRIES, PROMPT_TEMPLATE_REGISTRATIONS } from "../prompt-studio/registry.js";
import { error, warning } from "./types.js";
import { stripCommentsLineByLine } from "./util.js";
const PROMPT_SCAN_WHITELIST = [
  {
    path: "packages/prompt-studio/src/registry.ts",
    reason: "\u63D0\u793A\u8BCD\u6CE8\u518C\u8868\u672C\u4F53:anchors \u542B\u6CE8\u5165\u8C03\u7528\u6837\u4F8B\u5B57\u9762\u91CF(\u5982 :403 \u7684 ctx.systemPrompt.section(section)),\u7BA1\u7406\u9762\u975E\u6CE8\u5165\u65B9(T1.3 \u767B\u8BB0\u5236);\u7CBE\u786E\u5230\u8BE5\u6587\u4EF6,\u5305\u5185\u5176\u5B83\u6E90\u7801\u7684\u6CE8\u5165\u8C03\u7528\u7167\u5E38\u626B\u63CF"
  },
  {
    path: "market/pack-bundle/cordis.patch.yml",
    reason: "\u5E02\u573A\u81EA\u5305\u542B\u6784\u5EFA\u4EA7\u7269(scripts/build-market.mjs \u751F\u6210,\u52FF\u624B\u6539):\u955C\u50CF packs/event-planning,\u63D0\u793A\u8BCD\u771F\u503C\u7531\u6E90\u5305\u6761\u76EE\u767B\u8BB0"
  },
  {
    path: "profiles/eterna-web/cordis.patch.yml",
    reason: "\u5F00\u53D1\u6863 patch \u662F\u5BB9\u5668\u6A21\u677F docker/profile/cordis.patch.yml.template \u7684\u672C\u5730\u955C\u50CF/\u88C1\u5207\u57FA\u5EA7,\u975E\u6CE8\u5165\u771F\u503C\u6E90:B13 \u540E\u6CE8\u518C\u8868 yaml \u771F\u503C\u7EDF\u4E00\u951A\u5B9A docker/profile/*.template(\u8FD0\u884C\u65F6 registryReadFile/resolveWritePath \u628A WEB_PATCH \u6620\u5C04\u5230 live patch),preset persona/plan-mode \u7B49\u540C\u540D\u63D0\u793A\u8BCD\u5757\u5DF2\u7531\u6A21\u677F\u6761\u76EE\u767B\u8BB0;\u5F00\u53D1\u6863\u968F\u6A21\u677F\u9010\u7248\u91CD\u653E(rc.5 \u884C\u96C6\u5BF9\u9F50),\u6B64\u5904\u8C41\u514D\u4EE5\u514D\u540C\u4E00\u63D0\u793A\u8BCD\u6309\u5F00\u53D1\u6863\u8DEF\u5F84\u91CD\u590D\u767B\u8BB0\u6210\u53CC\u6761\u76EE"
  },
  {
    path: "profiles/eterna-super/cordis.patch.yml",
    reason: "super \u53CC\u5F62\u6001\u6863(40 \u53F7 S-5)\u7684 patch \u662F base \u6863(eterna-web)\u540C\u540D\u63D0\u793A\u8BCD\u5757\u7684\u8D85\u96C6\u955C\u50CF:persona prefix \u4E0E planning/plan-mode section \u5728 preset-cordis/preset-standard \u4E24\u884C\u540C\u6587\u590D\u5236;B13 \u540E\u767B\u8BB0\u771F\u503C\u7EDF\u4E00\u951A\u5B9A docker/profile/cordis.super.patch.yml.template(web \u540C\u6E90\u5757\u5BF9\u5E94 docker/profile/cordis.patch.yml.template \u7684\u6CE8\u518C\u8868\u6761\u76EE),super \u4FA7\u4E0D\u53E6\u7ACB\u6761\u76EE\u4EE5\u514D\u540C\u4E00\u63D0\u793A\u8BCD\u5728\u6CE8\u518C\u8868\u51FA\u73B0\u53CC\u6761\u76EE,\u4E24\u6A21\u677F\u6210\u5BF9\u6F02\u79FB\u7531\u53CC\u5F62\u6001\u540C\u6B65\u7EAA\u5F8B(40 \u53F7 S-5)\u4E0E form-check FORM001 \u6302\u8F7D\u9762\u770B\u62A4"
  },
  {
    path: "packages/domain-expert/cordis.patch.yml",
    reason: "\u5305\u5185 bundle patch \u662F\u56DB\u4E2A profile patch \u88C5\u914D\u884C\u7684\u540C\u6E90\u526F\u672C(\u672C\u90E8\u7F72\u4E0D\u4ECE dsh.profile.bundles \u52A0\u8F7D @eterna \u5305):persona \u771F\u503C\u767B\u8BB0 preset.domain-expert-builder.persona(\u951A\u5B9A docker/profile/cordis.patch.yml.template + packages/domain-expert/persona.md),\u6B64\u5904\u4E0D\u91CD\u590D\u767B\u8BB0"
  }
];
const PATCH_SCAN_ROOTS = ["profiles", "packs", "packages", "market", "docker/profile"];
function isPatchScanTarget(root, name) {
  if (name === "cordis.patch.yml") return true;
  return root === "docker/profile" && /^cordis(\.[\w-]+)?\.patch\.yml\.template$/.test(name);
}
const CONTEXT_FREE_PROMPT_KEYS = /* @__PURE__ */ new Set(["personaPrefix"]);
const KEY_OWNING_CONTEXT = {
  prefix: "persona",
  section: "plan-mode"
};
const SECTION_CALL_RE = /systemPrompt\.section\(/;
const SECTION_INJECT_RE = /systemPrompt:\s*true/;
function walkFiles(root, rel, accept, out) {
  let entries;
  try {
    entries = readdirSync(join(root, rel));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "lib" || entry.startsWith(".")) continue;
    const relPath = rel === "" ? entry : `${rel}/${entry}`;
    let isDir = false;
    try {
      isDir = statSync(join(root, relPath)).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      walkFiles(root, relPath, accept, out);
      continue;
    }
    if (accept(entry)) out.push(relPath);
  }
}
function enumeratePatchKeyUsages(file, text) {
  const usages = [];
  const lines = text.split("\n");
  let rowId;
  let stack = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const itemMatch = /^(\s*)- id: (\S+)\s*$/.exec(line);
    if (itemMatch !== null) {
      const indent2 = (itemMatch[1] ?? "").length;
      const id = itemMatch[2] ?? "";
      if (indent2 === 0) {
        rowId = id;
        stack = [];
        continue;
      }
      if (rowId === void 0) continue;
      while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? -1) >= indent2) stack.pop();
      stack.push({ id, indent: indent2 });
      continue;
    }
    if (rowId === void 0) continue;
    const keyMatch = /^(\s*)([\w.-]+): /.exec(line);
    if (keyMatch === null) continue;
    const indent = (keyMatch[1] ?? "").length;
    const key = keyMatch[2] ?? "";
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? -1) > indent) stack.pop();
    const contextId = stack.length > 0 ? stack[stack.length - 1]?.id ?? rowId : rowId;
    const isPromptKey = CONTEXT_FREE_PROMPT_KEYS.has(key) || KEY_OWNING_CONTEXT[key] === contextId;
    if (!isPromptKey) continue;
    usages.push({ file, rowId, pluginPath: stack.map((item) => item.id), configKey: key, line: i + 1 });
  }
  return usages;
}
function coveringEntryForUsage(usage, registry, templateRegistrations) {
  const pluginPath = usage.pluginPath.join("/");
  const matches = (locator) => locator.file === usage.file && locator.rowId === usage.rowId && (locator.pluginPath ?? []).join("/") === pluginPath && locator.configKey === usage.configKey;
  return registry.find((entry) => entry.yaml !== void 0 && matches(entry.yaml)) ?? templateRegistrations.find((registration) => matches(registration.yaml));
}
function entryAnchoringFile(file, registry) {
  return registry.find((entry) => entry.anchors.some((anchor) => anchor.file === file));
}
function promptScan(repoRoot, options = {}) {
  const registry = options.registry ?? PROMPT_REGISTRY_ENTRIES;
  const templateRegistrations = options.templateRegistrations ?? PROMPT_TEMPLATE_REGISTRATIONS;
  const whitelist = options.whitelist ?? PROMPT_SCAN_WHITELIST;
  const findings = [];
  const whitelisted = (path) => whitelist.some((entry) => path === entry.path);
  for (const entry of whitelist) {
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      findings.push(warning(
        "prompt/whitelist-without-reason",
        entry.path,
        "\u767D\u540D\u5355\u8C41\u514D\u7F3A\u6807\u6CE8(reason)\u2014\u2014\u6BCF\u6761\u8C41\u514D\u5FC5\u987B\u5199\u660E\u539F\u56E0\u4F9B PR \u5BA1\u67E5(\u8BA1\u5212\u4E66 \xA77 \u98CE\u9669\u5BF9\u7B56:\u626B\u63CF\u89C4\u5219\u5E26\u767D\u540D\u5355\u4E0E\u8C41\u514D\u6807\u6CE8)"
      ));
    }
  }
  const patchFiles = [];
  for (const root of PATCH_SCAN_ROOTS) {
    walkFiles(repoRoot, root, (name) => isPatchScanTarget(root, name), patchFiles);
  }
  for (const file of patchFiles) {
    if (whitelisted(file)) continue;
    let text;
    try {
      text = readFileSync(join(repoRoot, file), "utf8");
    } catch {
      continue;
    }
    for (const usage of enumeratePatchKeyUsages(file, text)) {
      if (coveringEntryForUsage(usage, registry, templateRegistrations) !== void 0) continue;
      const located = usage.pluginPath.length > 0 ? `, path=${usage.pluginPath.join("/")}` : "";
      findings.push(error(
        "prompt/unregistered-prompt-key",
        `${file}:${usage.line}`,
        `patch \u5C42 prompt \u578B config \u952E ${usage.configKey}(row=${usage.rowId}${located})\u672A\u5728\u63D0\u793A\u8BCD\u6CE8\u518C\u8868\u767B\u8BB0\u2014\u2014\u5728 packages/prompt-studio/src/registry.ts \u589E\u52A0\u6761\u76EE(\u5BB9\u5668\u6A21\u677F\u9010 key \u767B\u8BB0 PROMPT_TEMPLATE_REGISTRATIONS)\u5E76\u5BF9\u8D26 docs/dev/ps-v2-registry-ledger.md;docker/profile \u6A21\u677F\u4E0D\u8BBE\u6574\u6587\u4EF6\u8C41\u514D`
      ));
    }
  }
  const packsDir = join(repoRoot, "packs");
  if (existsSync(packsDir)) {
    for (const pack of readdirSync(packsDir)) {
      const rel = `packs/${pack}/persona.md`;
      if (!existsSync(join(repoRoot, rel)) || whitelisted(rel)) continue;
      if (entryAnchoringFile(rel, registry) !== void 0) continue;
      findings.push(error(
        "prompt/unregistered-pack-persona",
        `${rel}:1`,
        "packs persona(persona.md)\u672A\u5728\u63D0\u793A\u8BCD\u6CE8\u518C\u8868\u767B\u8BB0\u2014\u2014\u9886\u57DF\u5C42 persona \u5168\u6587\u5FC5\u987B\u767B\u8BB0(\u5BF9\u8D26\u771F\u503C docs/dev/ps-v2-registry-ledger.md)"
      ));
    }
  }
  const packagesDir = join(repoRoot, "packages");
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      if (!statSync(join(packagesDir, pkg), { throwIfNoEntry: false })?.isDirectory()) continue;
      const sources = [];
      walkFiles(packagesDir, pkg, (name) => /\.(ts|mjs|js)$/.test(name), sources);
      for (const walked of sources) {
        const rel = `packages/${walked}`;
        if (rel.includes("/tests/") || whitelisted(rel)) continue;
        let text;
        try {
          text = readFileSync(join(packagesDir, walked), "utf8");
        } catch {
          continue;
        }
        for (const line of stripCommentsLineByLine(text)) {
          if (!SECTION_CALL_RE.test(line.text) && !SECTION_INJECT_RE.test(line.text)) continue;
          if (entryAnchoringFile(rel, registry) === void 0) {
            findings.push(error(
              "prompt/unregistered-section-usage",
              `${rel}:${line.line}`,
              "\u6E90\u7801\u4F7F\u7528 ctx.systemPrompt.section / systemPrompt \u6CE8\u5165\u58F0\u660E\u4F46\u672A\u5728\u63D0\u793A\u8BCD\u6CE8\u518C\u8868\u767B\u8BB0\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u6761\u76EE\u2014\u2014\u767B\u8BB0\u540E\u518D\u63D0\u4EA4(T2.6 \u81EA\u7BA1\u6539\u9020:section \u6587\u672C\u4ECE\u6CE8\u518C\u8868\u8BFB)"
            ));
          }
          break;
        }
      }
    }
  }
  return findings;
}
export {
  PROMPT_SCAN_WHITELIST,
  promptScan
};
