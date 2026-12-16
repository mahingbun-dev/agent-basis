import { spawn } from "node:child_process";
import * as http from "node:http";
import * as path from "node:path";
function recordedRequestOf(call) {
  let parsed;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return void 0;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const record = parsed;
  const url = typeof record.url === "string" ? record.url : typeof record.href === "string" ? record.href : void 0;
  if (url === void 0) return void 0;
  const method = typeof record.method === "string" ? record.method : "GET";
  const body = typeof record.body === "string" ? record.body : void 0;
  return { method: method.toUpperCase(), url, ...body === void 0 ? {} : { body } };
}
async function runFileAssert(spec, workspaceDir) {
  const problems = [];
  const target = safeJoin(workspaceDir, spec.path);
  if (target === void 0) return [`file_assert: \u975E\u6CD5\u8DEF\u5F84 ${spec.path}`];
  let content;
  try {
    content = await readFile(target);
  } catch {
    content = void 0;
  }
  const shouldExist = spec.exists ?? true;
  if (content === void 0) {
    if (shouldExist) problems.push(`file_assert: \u6587\u4EF6\u4E0D\u5B58\u5728 ${spec.path}`);
    return problems;
  }
  if (!shouldExist) {
    problems.push(`file_assert: \u6587\u4EF6\u4E0D\u5E94\u5B58\u5728 ${spec.path}`);
    return problems;
  }
  if (spec.contains !== void 0 && !content.includes(spec.contains)) {
    problems.push(`file_assert: ${spec.path} \u672A\u5305\u542B\u671F\u671B\u6587\u672C ${JSON.stringify(spec.contains)}`);
  }
  if (spec.not_contains !== void 0 && content.includes(spec.not_contains)) {
    problems.push(`file_assert: ${spec.path} \u4E0D\u5E94\u5305\u542B\u6587\u672C ${JSON.stringify(spec.not_contains)}`);
  }
  return problems;
}
function safeJoin(workspaceDir, relative) {
  const resolved = path.resolve(workspaceDir, relative);
  const root = path.resolve(workspaceDir);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return void 0;
  return resolved;
}
async function startMock(respond) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(respond.status, { "content-type": "text/plain; charset=utf-8" });
      res.end(respond.body);
    });
  });
  await listen(server, "127.0.0.1", 0);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock \u670D\u52A1\u5668\u672A\u62FF\u5230\u7AEF\u53E3");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server)
  };
}
function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      resolve();
    });
  });
}
function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === void 0) resolve();
      else reject(error);
    });
  });
}
function rewriteToLocal(url, origin) {
  const queryIndex = url.indexOf("?");
  const rawPath = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : url.slice(queryIndex);
  const pathOnly = rawPath.includes("://") ? `/${rawPath.split("/").slice(3).join("/")}` : rawPath;
  return `${origin}${pathOnly === "" ? "/" : pathOnly}${query}`;
}
async function runHttpAssert(spec, summary) {
  const problems = [];
  const toolName = spec.request.tool ?? "http_request";
  const expectMethod = spec.request.method === void 0 ? void 0 : spec.request.method.toUpperCase();
  const candidates = summary.toolCalls.filter((call) => call.name === toolName).map((call) => ({ call, request: recordedRequestOf(call) })).filter((item) => item.request !== void 0);
  const matched = candidates.filter(({ request }) => {
    if (expectMethod !== void 0 && request.method !== expectMethod) return false;
    if (spec.request.path !== void 0 && !request.url.includes(spec.request.path)) return false;
    if (spec.request.body_contains !== void 0 && !(request.body ?? "").includes(spec.request.body_contains)) return false;
    return true;
  });
  if (matched.length === 0) {
    const seen = candidates.map(({ request }) => `${request.method} ${request.url}`).join("; ") || "\u65E0";
    problems.push(`http_assert: \u4F1A\u8BDD\u4E2D\u627E\u4E0D\u5230\u5339\u914D\u7684 ${toolName} \u8C03\u7528(${expectMethod ?? "\u4EFB\u610F\u65B9\u6CD5"}${spec.request.path === void 0 ? "" : ` \u542B ${spec.request.path}`}),\u5DF2\u89C1: ${seen}`);
    return problems;
  }
  const respond = { status: spec.respond?.status ?? 200, body: spec.respond?.body ?? "" };
  const mock = await startMock(respond);
  try {
    const record = matched[0];
    if (record === void 0) return ["http_assert: \u5185\u90E8\u9519\u8BEF\u2014\u2014\u5339\u914D\u5217\u8868\u4E3A\u7A7A"];
    const localUrl = rewriteToLocal(record.request.url, mock.origin);
    const response = await fetch(localUrl, {
      method: record.request.method,
      ...record.request.body === void 0 ? {} : { body: record.request.body }
    });
    const text = await response.text();
    const expectStatus = spec.assert?.status ?? respond.status;
    if (response.status !== expectStatus) {
      problems.push(`http_assert: mock \u54CD\u5E94 status ${response.status} != \u671F\u671B ${expectStatus}`);
    }
    const expectBody = spec.assert?.body_contains;
    if (expectBody !== void 0 && !text.includes(expectBody)) {
      problems.push(`http_assert: mock \u54CD\u5E94\u4F53\u672A\u5305\u542B ${JSON.stringify(expectBody)},\u5B9E\u9645: ${text.slice(0, 120)}`);
    }
  } finally {
    await mock.close();
  }
  return problems;
}
function runScriptAssert(spec, workspaceDir, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", spec.command], { cwd: workspaceDir });
    let stdout = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        child.kill("SIGKILL");
        settled = true;
        resolve([`script: \u547D\u4EE4\u8D85\u65F6(>${timeoutMs}ms): ${spec.command}`]);
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve([`script: \u65E0\u6CD5\u6267\u884C(${String(error)}): ${spec.command}`]);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const problems = [];
      if (code !== 0) problems.push(`script: \u9000\u51FA\u7801 ${code} != 0: ${spec.command}`);
      if (spec.stdout_contains !== void 0 && !stdout.includes(spec.stdout_contains)) {
        problems.push(`script: stdout \u672A\u5305\u542B ${JSON.stringify(spec.stdout_contains)}`);
      }
      resolve(problems);
    });
  });
}
const SCRIPT_TIMEOUT_MS = 3e4;
async function assertFinalState(spec, summary, workspaceDir) {
  const problems = [];
  for (const item of spec) {
    if ("file_assert" in item) {
      problems.push(...await runFileAssert(item.file_assert, workspaceDir));
    } else if ("http_assert" in item) {
      problems.push(...await runHttpAssert(item.http_assert, summary));
    } else {
      problems.push(...await runScriptAssert(item.script, workspaceDir, SCRIPT_TIMEOUT_MS));
    }
  }
  return problems.map((message) => ({ category: "final_state", message }));
}
async function readFile(target) {
  const { readFile: readFile2 } = await import("node:fs/promises");
  return readFile2(target, "utf8");
}
export {
  assertFinalState
};
