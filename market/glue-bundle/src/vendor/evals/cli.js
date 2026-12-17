import * as path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { validateReplayMetrics } from "../session-eval/replay.js";
import { runPack } from "./runner.js";
async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed === void 0) {
    printUsage();
    return 2;
  }
  if (parsed.command !== "run") {
    process.stderr.write(`\u672A\u77E5\u547D\u4EE4: ${parsed.command}
`);
    printUsage();
    return 2;
  }
  if (parsed.packDir === void 0) {
    process.stderr.write("--pack \u4E3A\u5FC5\u586B\n");
    printUsage();
    return 2;
  }
  if (parsed.adapter !== void 0 && parsed.adapter !== "replay" && parsed.adapter !== "acp") {
    process.stderr.write("--adapter \u5E94\u4E3A replay|acp\n");
    return 2;
  }
  const scoring = resolveSessionEval(parsed);
  if (scoring.error !== void 0) {
    process.stderr.write(`${scoring.error}
`);
    return 2;
  }
  const outDir = parsed.outDir === void 0 ? path.join(process.cwd(), "dsh-evals-out", `${parsed.adapter ?? "auto"}-${timestampDir()}`) : path.resolve(parsed.outDir);
  const defaults = {};
  if (parsed.dshHome !== void 0) defaults.dsh_home = parsed.dshHome;
  if (parsed.provider !== void 0) defaults.provider = parsed.provider;
  if (parsed.model !== void 0) defaults.model = parsed.model;
  const result = await runPack({
    packDir: parsed.packDir,
    ...parsed.adapter === void 0 ? {} : { adapterId: parsed.adapter },
    ...parsed.subset === void 0 ? {} : { subset: parsed.subset },
    ...parsed.caseId === void 0 ? {} : { caseId: parsed.caseId },
    outDir,
    ...scoring.options === void 0 ? {} : { sessionEval: scoring.options },
    acpOptions: {
      ...parsed.python === void 0 ? {} : { pythonBin: parsed.python },
      ...parsed.driver === void 0 ? {} : { driverPath: parsed.driver },
      defaults
    }
  });
  const total = result.results.length;
  const pass = result.results.filter((item) => item.status === "pass").length;
  const loadFailed = result.loadErrors.length;
  process.stdout.write(`pack=${result.packDir} adapter=${result.adapterId} total=${total} pass=${pass} fail=${total - pass}
`);
  if (scoring.options !== void 0) {
    const scored = result.results.filter((item) => item.sessionEval !== void 0).length;
    process.stdout.write(`session-eval: scored=${scored}/${total}${scored === total ? "" : `\uFF08\u672A\u8BC4\u5206 ${total - scored}\uFF09`}
`);
  }
  for (const item of result.results) {
    const head = item.status === "pass" ? "PASS" : "FAIL";
    const first = item.failures[0]?.message ?? "";
    process.stdout.write(`  [${head}] ${item.caseData.id} ${first === "" ? "" : `\u2014 ${first}`}
`);
  }
  for (const error of result.loadErrors) {
    process.stdout.write(`  [SCHEMA-FAIL] ${error.file}: ${error.message}
`);
  }
  process.stdout.write(`report: ${path.join(outDir, "report.md")}
`);
  process.stdout.write(`sessions: ${path.join(outDir, "sessions.jsonl")}
`);
  if (loadFailed > 0 && total === 0) return 2;
  if (total === 0) {
    process.stderr.write("\u6CA1\u6709\u5339\u914D\u7684 case(subset/case \u8FC7\u6EE4\u540E\u4E3A\u7A7A)\n");
    return 2;
  }
  return pass === total ? 0 : 1;
}
function timestampDir() {
  return (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
}
function parseArgs(argv) {
  const flags = /* @__PURE__ */ new Map();
  let command;
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === void 0) return void 0;
    if (!token.startsWith("--")) {
      if (command !== void 0) return void 0;
      command = token;
      index += 1;
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key2 = token.slice(2, eq);
      const value2 = token.slice(eq + 1);
      if (value2.length === 0) return void 0;
      flags.set(key2, value2);
      index += 1;
      continue;
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    if (key === "session-eval" && (value === void 0 || value.startsWith("--"))) {
      flags.set(key, "1");
      index += 1;
      continue;
    }
    if (value === void 0 || value.startsWith("--")) return void 0;
    flags.set(key, value);
    index += 2;
  }
  if (command === void 0) return void 0;
  return {
    command,
    packDir: flags.get("pack"),
    subset: flags.get("subset"),
    caseId: flags.get("case"),
    adapter: flags.get("adapter"),
    outDir: flags.get("out"),
    provider: flags.get("provider"),
    model: flags.get("model"),
    dshHome: flags.get("dsh-home"),
    python: flags.get("python"),
    driver: flags.get("driver"),
    sessionEval: flags.has("session-eval") || flags.has("metrics"),
    metrics: flags.get("metrics")
  };
}
function resolveSessionEval(parsed) {
  if (!parsed.sessionEval || parsed.packDir === void 0) return {};
  const target = parsed.metrics ?? path.join(parsed.packDir, "evals", "metrics.yaml");
  if (parsed.metrics === void 0 && !existsSync(target)) return { options: {} };
  let text;
  try {
    text = readFileSync(target, "utf8");
  } catch (cause) {
    return { error: `metrics.yaml \u4E0D\u53EF\u8BFB(${target})\uFF1A${cause instanceof Error ? cause.message : String(cause)}` };
  }
  const validation = validateReplayMetrics(text);
  if (!validation.ok) return { error: `metrics.yaml \u975E\u6CD5\uFF08${target}\uFF09\uFF1A${validation.error}` };
  return { options: { metricsYaml: text } };
}
function printUsage() {
  process.stderr.write([
    "\u7528\u6CD5: dsh-evals run --pack <\u76EE\u5F55> [\u9009\u9879]",
    "",
    "\u9009\u9879:",
    "  --pack <\u76EE\u5F55>       golden pack \u76EE\u5F55(\u542B evals/*.yaml;fixtures/<id>.jsonl \u4E3A\u56DE\u653E\u4F1A\u8BDD)",
    "  --subset <tag>      \u53EA\u8DD1\u5E26\u8BE5 tag \u7684 case(\u5982 smoke)",
    "  --case <id>         \u53EA\u8DD1\u6307\u5B9A id \u7684 case",
    "  --adapter <id>      \u5F3A\u5236\u9002\u914D\u5668 replay|acp(\u7F3A\u7701\u9010 case:golden \u7684 adapter \u5B57\u6BB5)",
    "  --out <\u76EE\u5F55>        \u4EA7\u7269\u76EE\u5F55(\u7F3A\u7701 ./dsh-evals-out/<\u65F6\u95F4\u6233>)",
    "  --provider/--model/--dsh-home   acp \u9002\u914D\u5668\u900F\u4F20 DSH Python SDK \u914D\u7F6E",
    "  --python <\u89E3\u91CA\u5668>   acp driver \u7684\u89E3\u91CA\u5668(\u7F3A\u7701 python3,\u6216 env DSH_EVALS_PYTHON)",
    "  --driver <\u811A\u672C>     acp driver \u8DEF\u5F84(\u7F3A\u7701\u5305\u5185 python/dsh_eval_driver.py)",
    "  --session-eval      \u6BCF\u4E2A case \u518D\u7B97\u4E00\u904D\u4F1A\u8BDD\u8BC4\u6D4B\u89C4\u5219\u5206(\u4E0E\u5728\u7EBF\u300C\u8BC4\u6D4B\u300D\u9762\u677F\u540C\u5957\u7EAF\u51FD\u6570)",
    "  --metrics <\u6587\u4EF6>    \u4E1A\u52A1\u6307\u6807 YAML(\u4E0E\u7EBF\u4E0A metrics.yaml \u540C\u683C\u5F0F;\u7F3A\u7701\u81EA\u52A8\u53D1\u73B0 <pack>/evals/metrics.yaml)",
    "",
    "\u9000\u51FA\u7801: 0 \u5168\u90E8\u901A\u8FC7;1 \u5B58\u5728\u5931\u8D25;2 \u7528\u6CD5\u9519\u8BEF\u6216\u65E0 case \u53EF\u8DD1(schema \u574F\u6587\u4EF6\u4EC5\u6253\u5370 SCHEMA-FAIL)",
    ""
  ].join("\n"));
}
export {
  main
};
