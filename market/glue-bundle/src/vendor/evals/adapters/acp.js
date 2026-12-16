import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { summarize } from "../events.js";
const DEFAULT_TIMEOUT_SECONDS = 600;
const SENDABLE_APPROVAL_OUTCOMES = ["allowed-once", "rejected", "cancelled"];
function approvalResponseOf(caseData) {
  const expected = caseData.trajectory?.approval_flow?.outcome;
  return expected !== void 0 && SENDABLE_APPROVAL_OUTCOMES.includes(expected) ? expected : "allowed-once";
}
function parseDriverLine(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return void 0;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const record = parsed;
  if (typeof record.kind !== "string") return void 0;
  return record;
}
function asDirectEvent(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const record = value;
  if (typeof record.type !== "string" || typeof record.seq !== "number" || typeof record.time !== "number") return void 0;
  return {
    type: record.type,
    seq: record.seq,
    time: record.time,
    data: record.data,
    ...record.ignorable === true ? { ignorable: true } : {}
  };
}
function coerceEvents(value) {
  const direct = asDirectEvent(value);
  if (direct !== void 0) return [direct];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const record = value;
  if (typeof record.method !== "string") return [];
  const rawParams = record.payload !== void 0 ? record.payload : record.params;
  const params = typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams) ? rawParams : {};
  const events = [];
  const single = asDirectEvent(params.event);
  if (single !== void 0) events.push(single);
  if (Array.isArray(params.sessionEvents)) {
    for (const item of params.sessionEvents) {
      const mapped = asDirectEvent(item);
      if (mapped !== void 0) events.push(mapped);
    }
  }
  if (events.length > 0) return events;
  return [driverNotification(record.method, params)];
}
function driverNotification(method, params) {
  const now = Date.now();
  return { type: "driver/notification", seq: now, time: now, data: { method, params }, ignorable: true };
}
class AcpAdapter {
  id = "acp";
  options;
  constructor(options = {}) {
    this.options = options;
  }
  async run(input) {
    const env = this.options.env ?? process.env;
    const pythonBin = this.options.pythonBin ?? env.DSH_EVALS_PYTHON ?? "python3";
    const driverPath = this.options.driverPath ?? env.DSH_EVALS_DRIVER ?? defaultDriverPath();
    const acp = input.caseData.acp;
    const timeoutSeconds = acp?.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
    const config = {
      session_id: input.caseData.id,
      cwd: input.workspaceDir,
      user_input: input.caseData.user_input,
      dsh_home: acp?.dsh_home ?? this.options.defaults?.dsh_home ?? env.DSH_HOME,
      provider: acp?.provider ?? this.options.defaults?.provider,
      model: acp?.model ?? this.options.defaults?.model,
      reasoning_effort: acp?.reasoning_effort,
      max_tokens: acp?.max_tokens,
      timeout_seconds: timeoutSeconds,
      approval_response: approvalResponseOf(input.caseData),
      skill_dir: path.join(input.packDir, "skills")
    };
    return await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, [driverPath], { stdio: ["pipe", "pipe", "pipe"] });
      const events = [];
      const notes = [];
      let sessionRef = "";
      let finalResponse = "";
      let stderrTail = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`acp: driver \u8D85\u65F6(>${timeoutSeconds}s): ${pythonBin} ${driverPath}`));
      }, timeoutSeconds * 1e3);
      const stdoutLines = new LineSplitter();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        for (const line of stdoutLines.push(chunk)) {
          const consumed = consumeLine(line, events, notes);
          if (consumed === void 0) continue;
          if (consumed.sessionId !== void 0) sessionRef = consumed.sessionId;
          if (consumed.finalResponse !== void 0) finalResponse = consumed.finalResponse;
          if (consumed.error !== void 0) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`acp: driver \u62A5\u9519: ${consumed.error}`));
            }
            return;
          }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrTail = `${stderrTail}${chunk}`.slice(-2e3);
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`acp: \u65E0\u6CD5\u542F\u52A8 driver(${pythonBin} ${driverPath}): ${String(error)}`));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (finalResponse === "" && events.length === 0) {
          reject(new Error(`acp: driver \u9000\u51FA\u7801 ${code},\u65E0\u4EFB\u4F55\u4E8B\u4EF6(\u53EF\u80FD\u7F3A deepseek-harness-sdk / DSH_HOME): ${stderrTail.trim()}`));
          return;
        }
        if (sessionRef === "") sessionRef = `acp:${input.caseData.id}`;
        const summary = summarize(events);
        resolve({
          sessionRef,
          events,
          finalAnswerText: finalResponse !== "" ? finalResponse : summary.finalAnswerText,
          notes
        });
      });
      child.stdin.write(`${JSON.stringify(config)}
`);
      child.stdin.end();
    });
  }
}
function consumeLine(line, events, notes) {
  const parsed = parseDriverLine(line);
  if (parsed === void 0) {
    notes.push(`driver \u8F93\u51FA\u65E0\u6CD5\u89E3\u6790: ${line.slice(0, 120)}`);
    return void 0;
  }
  switch (parsed.kind) {
    case "session": {
      const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : void 0;
      return sessionId === void 0 ? void 0 : { sessionId };
    }
    case "event": {
      for (const event of coerceEvents(parsed.event)) events.push(event);
      return void 0;
    }
    case "done": {
      const finalResponse = typeof parsed.final_response === "string" ? parsed.final_response : "";
      return { finalResponse };
    }
    case "error": {
      const message = typeof parsed.message === "string" ? parsed.message : JSON.stringify(parsed);
      return { error: message };
    }
    default:
      notes.push(`\u672A\u77E5 driver \u6D88\u606F kind=${parsed.kind}`);
      return void 0;
  }
}
function defaultDriverPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../python/dsh_eval_driver.py");
}
class LineSplitter {
  buffer = "";
  push(chunk) {
    this.buffer += chunk;
    const lines = [];
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      if (line.length > 0) lines.push(line);
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf("\n");
    }
    return lines;
  }
}
export {
  AcpAdapter,
  approvalResponseOf,
  coerceEvents,
  defaultDriverPath
};
