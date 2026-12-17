import { initPack } from "./init.js";
import { anyLintErrors, lintPacks } from "./lint.js";
import { checkPack } from "./check.js";
import { formCheck, resolveFormCheckRoot } from "./form.js";
import { discoverPackRoots, isPackDir } from "./pack.js";
import { promptScan } from "./prompt.js";
import { tenantScan } from "./tenant.js";
import { hasErrors } from "./types.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const USAGE = [
  "packctl \u2014\u2014 \u9886\u57DF\u5305\u811A\u624B\u67B6\u4E0E\u95E8\u7981(06 \u53F7 SOP \u6A21\u677F / G0 lint)",
  "\u7528\u6CD5:",
  "  packctl init <industry> [--root <dir>]   \u751F\u6210 packs/<industry>/ \u9AA8\u67B6(\u4E0D\u8986\u76D6\u5DF2\u6709)",
  "  packctl lint [<path>] [--json]           \u7ED3\u6784 + Cordis \u7EAA\u5F8B + \u6761\u76EE\u951A\u70B9 + golden \u5B8C\u6574\u6027",
  "  packctl check [<path>]                   \u9759\u6001\u5192\u70DF:bundle \u58F0\u660E\u5F15\u7528\u7684\u6587\u4EF6\u90FD\u5B58\u5728",
  "  packctl tenant-scan                      packages/* \u9694\u79BB\u94C1\u5F8B\u9759\u6001\u68C0\u67E5(\u8DEF\u7531\u9762/\u767B\u8BB0\u518C/\u6301\u4E45\u5316)",
  "  packctl prompt-scan                      \u63D0\u793A\u8BCD\u767B\u8BB0\u94C1\u5F8B\u9759\u6001\u68C0\u67E5(patch \u952E/section \u4F7F\u7528/packs persona)",
  "  packctl form-check [--enforce-pair-drift] \u53CC\u5F62\u6001\u4F9D\u8D56\u65B9\u5411(TIER001)\u4E0E\u6302\u8F7D\u4E00\u81F4(FORM001)\u9759\u6001\u68C0\u67E5(G0-6;docs/tiers.yml \u771F\u503C\u6E90;\u4ED3\u5E93\u6839=cwd \u5411\u4E0A\u67E5\u627E,\u4E0D\u5728\u4ED3\u5E93\u5185\u65F6\u56DE\u9000 packctl \u6240\u5C5E\u4ED3\u5E93)",
  "<path> \u7F3A\u7701\u4E3A cwd:\u662F pack \u6839\u5219 lint \u5B83;\u542B packs/ \u5219 lint \u5168\u90E8\u9886\u57DF\u5305;\u5426\u5219\u5411\u4E0A\u67E5\u627E\u3002"
].join("\n");
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== void 0 && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] ?? "", positional: positional.slice(1), flags };
}
function runPack(argv, io) {
  if (argv[0] === "--help" || argv[0] === "-h") {
    io.writeLine(USAGE);
    return 0;
  }
  const { command, positional, flags } = parseArgs(argv);
  switch (command) {
    case "init":
      return cmdInit(positional, flags, io);
    case "lint":
      return cmdLint(positional, flags, io);
    case "check":
      return cmdCheck(positional, io);
    case "tenant-scan":
      return cmdTenantScan(io);
    case "form-check":
      return cmdFormCheck(flags, io);
    case "prompt-scan":
      return cmdPromptScan(io);
    case "help":
      io.writeLine(USAGE);
      return 0;
    default:
      io.writeLine(`\u672A\u77E5\u547D\u4EE4: ${command || "(\u7A7A)"}
${USAGE}`);
      return 2;
  }
}
function cmdFormCheck(flags, io) {
  const repoRoot = resolveFormCheckRoot(io.cwd, dirname(fileURLToPath(import.meta.url)));
  const { usageError, findings } = formCheck(
    repoRoot,
    flags["enforce-pair-drift"] === true ? { enforcePairDrift: true } : {}
  );
  if (usageError !== void 0) {
    io.writeLine(`form-check: ${usageError}`);
    return 2;
  }
  for (const finding of findings) {
    io.writeLine(`${finding.severity.toUpperCase()} ${finding.code} ${finding.path}: ${finding.message}`);
  }
  const errorCount = findings.filter((f) => f.severity === "error").length;
  io.writeLine(`form-check: ${String(findings.length)} finding(s)(${String(errorCount)} error)`);
  return errorCount > 0 ? 1 : 0;
}
function cmdTenantScan(io) {
  const findings = tenantScan(io.cwd);
  for (const finding of findings) {
    io.writeLine(`${finding.severity.toUpperCase()} ${finding.code} ${finding.path}: ${finding.message}`);
  }
  io.writeLine(`tenant-scan: ${findings.length} finding(s)`);
  return findings.length > 0 ? 1 : 0;
}
function cmdPromptScan(io) {
  const findings = promptScan(io.cwd);
  for (const finding of findings) {
    io.writeLine(`${finding.severity.toUpperCase()} ${finding.code} ${finding.path}: ${finding.message}`);
  }
  io.writeLine(`prompt-scan: ${findings.length} finding(s)`);
  return findings.length > 0 ? 1 : 0;
}
function cmdInit(positional, flags, io) {
  const industry = positional[0];
  if (industry === void 0) {
    io.writeLine("\u7528\u6CD5: packctl init <industry> [--root <dir>]");
    return 2;
  }
  const rootDir = typeof flags.root === "string" ? flags.root : io.cwd;
  const { result, findings } = initPack(industry, { rootDir });
  for (const f of findings) {
    io.writeLine(formatFinding(f));
  }
  if (result === void 0) return 1;
  io.writeLine(`\u5DF2\u751F\u6210 ${result.packDir}(${String(result.files.length)} \u4E2A\u6587\u4EF6):`);
  for (const rel of result.files) {
    io.writeLine(`  ${rel}`);
  }
  io.writeLine("\u4E0B\u4E00\u6B65:cd \u5230\u5305\u6839\u8DD1 packctl lint(\u9AA8\u67B6\u5E94\u5168\u7EFF),\u518D\u6309 06 \u53F7 SOP S1 \u5206\u8BCA\u66FF\u6362\u5185\u5BB9\u3002");
  return 0;
}
function resolvePackRoots(positional, io) {
  const start = positional[0] !== void 0 && positional[0].length > 0 ? positional[0] : io.cwd;
  if (!isPackDir(start) && positional[0] !== void 0 && positional[0].length > 0) {
    io.writeLine(`\u8DEF\u5F84\u4E0D\u662F\u9886\u57DF\u5305\u6839(\u7F3A package.json + dsh.bundle): ${positional[0]}`);
    return 2;
  }
  const roots = discoverPackRoots(start);
  if (roots.length === 0) {
    io.writeLine(`\u672A\u627E\u5230\u9886\u57DF\u5305(\u9700\u8981 package.json \u5E26 dsh.bundle \u58F0\u660E): ${start}`);
    return 2;
  }
  return roots;
}
function cmdLint(positional, flags, io) {
  const roots = resolvePackRoots(positional, io);
  if (typeof roots === "number") return roots;
  const results = lintPacks(roots);
  const json = flags.json === true;
  if (json) {
    io.writeLine(JSON.stringify(results, null, 2));
  } else {
    for (const result of results) {
      io.writeLine(`pack: ${result.packRoot}`);
      if (result.findings.length === 0) {
        io.writeLine("  \u2713 \u65E0\u53D1\u73B0(lint \u5168\u7EFF)");
      }
      for (const f of result.findings) {
        io.writeLine(`  ${formatFinding(f)}`);
      }
    }
  }
  const errors = anyLintErrors(results);
  const errorCount = results.reduce((n, r) => n + r.findings.filter((f) => f.severity === "error").length, 0);
  const warnCount = results.reduce((n, r) => n + r.findings.filter((f) => f.severity === "warning").length, 0);
  if (!json) {
    io.writeLine(`lint ${errors ? "\u4E0D\u901A\u8FC7" : "\u901A\u8FC7"}: ${String(errorCount)} error / ${String(warnCount)} warning,\u5171 ${String(roots.length)} \u4E2A\u5305`);
  }
  return errors ? 1 : 0;
}
function cmdCheck(positional, io) {
  const roots = resolvePackRoots(positional, io);
  if (typeof roots === "number") return roots;
  let failed = false;
  for (const root of roots) {
    const result = checkPack(root);
    io.writeLine(`pack: ${result.packRoot}`);
    for (const f of result.findings) {
      io.writeLine(`  ${formatFinding(f)}`);
    }
    if (hasErrors(result.findings)) failed = true;
    if (result.skippedSpecifiers > 0) {
      io.writeLine(`  \u6CE8: ${String(result.skippedSpecifiers)} \u4E2A\u5305\u540D\u5F0F bundle \u5F15\u7528\u9700\u5B89\u88C5\u73AF\u5883\u624D\u80FD\u6838\u9A8C(\u9759\u6001\u5192\u70DF\u8DF3\u8FC7)`);
    }
  }
  return failed ? 1 : 0;
}
function formatFinding(f) {
  return `[${f.severity === "error" ? "E" : "W"}][${f.code}] ${f.path}: ${f.message}`;
}
export {
  runPack
};
