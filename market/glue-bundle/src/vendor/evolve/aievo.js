function buildAievoCommand(config, gate) {
  const task = config.tasks[gate].name;
  const args = ["run", "task", task, "--wait"];
  if (config.baseUrl !== void 0 && config.baseUrl.length > 0) args.push("--base-url", config.baseUrl);
  const timeout = config.timeoutMin ?? 120;
  args.push("--timeout-min", String(timeout));
  return args;
}
async function runAievoGates(config) {
  const runner = config.runner ?? spawnRunner;
  const cli = config.cli ?? "aievo";
  const connected = config.baseUrl !== void 0 && config.baseUrl.length > 0;
  const gates = ["release", "admission", "heldout"];
  const tasks = [];
  for (const gate of gates) {
    const taskConfig = config.tasks[gate];
    if (!connected || taskConfig.disabled === true) {
      tasks.push({
        gate,
        task: taskConfig.name,
        status: "skipped",
        detail: !connected ? "\u672A\u914D\u7F6E baseUrl(\u5E73\u53F0\u672A\u63A5\u5165,\u964D\u7EA7\u8DF3\u8FC7;\u90E8\u7F72\u65F6\u586B ai-evo \u8BBF\u95EE\u5165\u53E3\u540E\u81EA\u52A8\u751F\u6548)" : `\u4EFB\u52A1 ${taskConfig.name} \u663E\u5F0F\u7981\u7528`
      });
      continue;
    }
    const args = buildAievoCommand(config, gate);
    try {
      const run = await runner(cli, args);
      const exit = run.code;
      const status = exit === 0 ? "pass" : exit === 1 ? "fail-threshold" : "error";
      tasks.push({
        gate,
        task: taskConfig.name,
        status,
        exitCode: exit,
        detail: summarizeOutput(status, run)
      });
    } catch (cause) {
      tasks.push({
        gate,
        task: taskConfig.name,
        status: "error",
        detail: `CLI \u6267\u884C\u5931\u8D25:${cause instanceof Error ? cause.message : String(cause)}`
      });
    }
  }
  const allSkipped = tasks.every((t) => t.status === "skipped");
  const anyHardFail = tasks.some((t) => t.status === "fail-threshold" || t.status === "error");
  return {
    tasks,
    // 语义:全部 skipped = 未接入(degraded);任一 exit≠0 = fail(fail-closed);
    // 显式 disabled 的任务是配置豁免,不参与 fail 判定(其余任务全 pass 即 pass)。
    verdict: allSkipped ? "degraded" : anyHardFail ? "fail" : "pass"
  };
}
function summarizeOutput(status, run) {
  const tail = (text) => text.trim().split("\n").slice(-3).join(" \u23CE ").slice(0, 300);
  const base = `exit=${run.code}`;
  if (status === "pass") return `${base}${run.stdout.trim().length > 0 ? `:${tail(run.stdout)}` : ""}`;
  return `${base}:${tail(run.stderr) || tail(run.stdout) || (status === "fail-threshold" ? "\u95E8\u7981\u6307\u6807\u4E0D\u8FBE\u6807" : "\u5E73\u53F0\u9519\u8BEF")}`;
}
function spawnRunner(file, args) {
  return new Promise((resolve, reject) => {
    import("node:child_process").then(({ spawn }) => {
      const child = spawn(file, [...args], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code: code ?? -1, stdout, stderr });
      });
    }).catch(reject);
  });
}
export {
  buildAievoCommand,
  runAievoGates
};
