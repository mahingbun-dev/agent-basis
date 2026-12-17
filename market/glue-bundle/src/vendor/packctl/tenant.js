import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { error, hasErrors } from "./types.js";
const ROUTE_API_PATTERN = /webServer\.register|registerFallback|registerUpgrade|\.fetch\.register|\.rpc\.(handle|intercept)/;
const WORKSPACE_REGISTRY_WRITE = /workspace\.json/;
const ABSOLUTE_PERSIST_PATTERN = /['"`]\/(?:data|root|home|tmp)\//;
const MEMORY_PATH_LINE = /dbpath|portrait|memory\.sqlite3/i;
const MEMORY_PATH_DERIVES = /join\(|resolve\(|memory\.sqlite3|portrait\.md|tmpdir\(\)/;
const MEMORY_PATH_TMPDIR = /tmpdir\(\)/;
const MEMORY_PATH_ABSOLUTE = /['"`]\/[\w.-]+(?:\/[\w.-]+)*['"`]/;
const MEMORY_PATH_ESCAPE = /['"`]\.\.(?:\/|\\|['"`])|\/\.\.(?:\/|['"`])/;
const MODULE_SPECIFIER_LINE = /^\s*(?:import|export)\b/;
const GATEKEEPER_PACKAGE = "access";
const PUBLIC_SURFACE_ROUTES = [
  {
    pkg: "brand",
    path: "/manifest.webmanifest"
    // PWA 清单:上游 fallback 静态面按通用文件路径原样返回(serveStatic 对
    // 非 index 文件无任何 transform 钩子),故只能以同路径 exact 路由接替做
    // 品牌化改写。内容为站点名/图标引用,不含任何用户或租户数据。
  }
];
const BOARD_PERSIST_ANCHORS = [
  {
    pkg: "board",
    file: "src/store/paths.ts",
    requires: [
      "join(workspaceDir, '.eterna', 'board.sqlite3')",
      // 个人库派生自账号工作区
      "join(process.cwd(), '.eterna', 'board-shared.sqlite3')",
      // 共享池 cwd 基(DSH_HOME 语义)
      "export function assertAccountName"
      // 路径段断言在场
    ]
  },
  {
    pkg: "board",
    file: "src/service.ts",
    requires: [
      "member.state !== 'active'",
      // 共享池 ACL:非 active 成员一律拒
      "new BoardFailure('denied'"
      // 拒绝路径类型化(审计可查)
    ]
  }
];
function callBlock(lines, start) {
  const first = lines[start] ?? "";
  const opened = (first.match(/\{/g) ?? []).length;
  const closedOnFirst = (first.match(/\}/g) ?? []).length;
  if (opened <= closedOnFirst) return first;
  const parts = [first];
  let depth = opened - closedOnFirst;
  for (let index = start + 1; index < lines.length && index < start + 12 && depth > 0; index++) {
    const line = lines[index] ?? "";
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    parts.push(line);
  }
  return parts.join("\n");
}
function isRegisteredPublicSurface(pkg, block) {
  return PUBLIC_SURFACE_ROUTES.some((route) => route.pkg === pkg && block.includes(".register(") && block.includes("kind: 'exact'") && block.includes(`path: '${route.path}'`));
}
const MEMORY_PERSIST_ANCHORS = [
  {
    pkg: "glue",
    file: "src/plugins/memory-plugin.ts",
    requires: [
      "join(cwd, '.eterna/memory.sqlite3')",
      // dbPath 默认 = cwd 基 .eterna/(配置注入的隔离目录走 config.dbPath,不在静态面)
      "dirname(dbPath)",
      // portrait 缓存与库同目录(19 §3-T4)
      "PORTRAIT_CACHE_FILENAME = 'portrait.md'",
      // 多租户路由面(23 号 M-T1/M-T2):per-account 路由与账号服务面在场——
      // 全局库仅作本地单用户/legacy 形态,多用户部署必须走 workspaces/<账号> 分库
      "'eterna-memory-accounts'",
      "MemoryAccountRouter"
    ]
  },
  {
    pkg: "memory",
    file: "scripts/gen-portrait.mjs",
    requires: [
      "join(process.cwd(), '.eterna/memory.sqlite3')",
      // 手动生成器同款 cwd 基默认
      "join(dirname(dbPath), 'portrait.md')"
      // 输出恒为与库同目录的 portrait.md
    ]
  }
];
const KNOWLEDGE_PERSIST_ANCHORS = [
  {
    pkg: "knowledge-admin",
    file: "src/paths.ts",
    requires: [
      "export const ACCOUNT_WIKI_DIRNAME = 'knowledge.wiki'",
      // 账号知识 wiki 落账号目录
      "export const ACCOUNT_DB_RELPATH = join('.eterna', 'knowledge.sqlite3')",
      // 账号索引落账号目录 .eterna/
      "const home = join(resolveTenantRoot(config), account)",
      // 账号目录派生自租户根(workspaces/<账号> 语义)
      "wikiDir: config.wikiDir ?? join(cwd, ACCOUNT_WIKI_DIRNAME)",
      // 全局库默认(admin/本地模式)= cwd 基
      "dbPath: config.dbPath ?? join(cwd, ACCOUNT_DB_RELPATH)"
    ]
  },
  {
    pkg: "knowledge-admin",
    file: "src/routing.ts",
    requires: [
      "access.sessionOwner(sessionId)",
      // 会话 → 账号归属(Agent 工具面分库路由在场)
      "user.role === 'admin'"
      // admin → 全局库的路由口径(与面板 admin 看全局一致)
    ]
  },
  {
    pkg: "knowledge-admin",
    file: "src/service.ts",
    requires: ["this.#pool = new BackendPool({"]
    // 单池按路径分库;第二池 = 跨账号泄漏面
  },
  {
    pkg: "knowledge-admin",
    file: "src/types.ts",
    requires: ["ETERNA_KNOWLEDGE_ACCOUNTS_SERVICE_ID = 'eterna-knowledge-accounts'"]
    // 账号状态面契约 id
  },
  {
    pkg: "knowledge-admin",
    file: "src/index.ts",
    requires: ["provide?.(ETERNA_KNOWLEDGE_ACCOUNTS_SERVICE_ID, service.accounts)"]
    // 账号状态面 provide(panel 非 admin 视图的唯一读入口)
  }
];
function listSources(root, rel, out) {
  const full = join(root, rel);
  const entries = readdirSync(full);
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "lib" || entry.startsWith(".")) continue;
    const relPath = join(rel, entry);
    if (statSync(join(root, relPath)).isDirectory()) {
      listSources(root, relPath, out);
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".mjs") || entry.endsWith(".js")) {
      out.push({ pkg: rel.split("/")[0] ?? rel, rel: relPath, text: readFileSync(join(root, relPath), "utf8") });
    }
  }
}
function tenantScan(repoRoot) {
  const packagesDir = join(repoRoot, "packages");
  const findings = [];
  for (const pkg of readdirSync(packagesDir)) {
    const pkgDir = join(packagesDir, pkg);
    if (!statSync(pkgDir).isDirectory()) continue;
    const sources = [];
    try {
      listSources(packagesDir, pkg, sources);
    } catch {
      continue;
    }
    for (const source of sources) {
      const lines = source.text.split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const clean = line.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");
        const path = `${source.pkg}/${source.rel}:${index + 1}`;
        if (ROUTE_API_PATTERN.test(clean) && source.pkg !== GATEKEEPER_PACKAGE && !source.rel.includes("tests/") && !isRegisteredPublicSurface(source.pkg, callBlock(lines, index))) {
          findings.push(error("tenant/route-escapes-gate", path, "\u63D2\u4EF6\u4E0D\u5F97\u81EA\u884C\u6CE8\u518C Web \u8DEF\u7531/fetch \u8DEF\u7531/rpc \u901A\u9053\u2014\u2014\u6570\u636E\u7AEF\u70B9\u5FC5\u987B\u7ECF eterna-access \u79DF\u6237\u5B88\u536B(\u94C1\u5F8B T2);\u786E\u5C5E\u516C\u5171\u9762\u8BF7\u767B\u8BB0\u6620\u5C04\u6587\u6863\u5E76\u5728 PR \u8BF4\u660E"));
        }
        if (WORKSPACE_REGISTRY_WRITE.test(clean) && source.pkg !== GATEKEEPER_PACKAGE && !source.rel.includes("tests/")) {
          findings.push(error("tenant/workspace-registry-write", path, "\u7981\u6B62\u76F4\u8BFB\u5199 storages/workspace.json\u2014\u2014workspace \u589E\u5220\u5FC5\u987B\u7ECF workspaceController(\u94C1\u5F8B T3)"));
        }
        if (ABSOLUTE_PERSIST_PATTERN.test(clean) && !source.rel.includes("tests/")) {
          findings.push(error("tenant/hardcoded-persist-path", path, "\u6301\u4E45\u5316\u8DEF\u5F84\u7981\u6B62\u786C\u7F16\u7801\u5BB9\u5668\u7EDD\u5BF9\u8DEF\u5F84\u2014\u2014\u4F7F\u7528 $DSH_HOME/cwd \u76F8\u5BF9\u57FA\u8DEF\u5F84(\u94C1\u5F8B T1;\u90E8\u7F72\u5951\u7EA6 working_dir=home)"));
        }
        if (MEMORY_PATH_LINE.test(clean) && MEMORY_PATH_DERIVES.test(clean) && !source.rel.includes("tests/") && !MODULE_SPECIFIER_LINE.test(clean)) {
          const escapeKind = MEMORY_PATH_TMPDIR.test(clean) ? "os.tmpdir() \u57FA" : MEMORY_PATH_ABSOLUTE.test(clean) ? "\u7EDD\u5BF9\u8DEF\u5F84\u5B57\u9762\u91CF" : MEMORY_PATH_ESCAPE.test(clean) ? "`..` \u9003\u9038\u6BB5" : "";
          if (escapeKind !== "") {
            findings.push(error(
              "tenant/memory-persist-escape",
              path,
              `memory \u6301\u4E45\u5316\u8DEF\u5F84(dbPath/portrait)\u6D3E\u751F\u6DF7\u5165${escapeKind}\u2014\u2014\u5FC5\u987B\u843D\u5728 workspace \u6D3E\u751F\u76EE\u5F55:cwd \u57FA join \u76F8\u5BF9\u5B50\u8DEF\u5F84(\u94C1\u5F8B T4,18 \xA79.1;\u6D4B\u8BD5\u9694\u79BB\u76EE\u5F55\u8D70 config \u6CE8\u5165,\u4E0D\u5728\u9759\u6001\u9762)`
            ));
          }
        }
      }
    }
    for (const anchor of MEMORY_PERSIST_ANCHORS) {
      if (anchor.pkg !== pkg) continue;
      let text;
      try {
        text = readFileSync(join(pkgDir, anchor.file), "utf8");
      } catch {
        findings.push(error(
          "tenant/memory-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          "memory \u6301\u4E45\u5316\u6D3E\u751F\u951A\u6587\u4EF6\u7F3A\u5931\u6216\u4E0D\u53EF\u8BFB\u2014\u2014T4 \u5931\u951A\u5373\u7EA2:\u6062\u590D workspace \u6D3E\u751F\u9ED8\u8BA4(cwd \u57FA .eterna/memory.sqlite3 + \u4E0E\u5E93\u540C\u76EE\u5F55 portrait.md),\u6216\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts MEMORY_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1 \u518D\u5BF9\u8D26"
        ));
        continue;
      }
      const missing = anchor.requires.filter((piece) => !text.includes(piece));
      if (missing.length > 0) {
        findings.push(error(
          "tenant/memory-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          `memory \u6301\u4E45\u5316\u9ED8\u8BA4\u6D3E\u751F\u951A\u7F3A\u5931(${missing.join(";")})\u2014\u2014dbPath/portrait \u5FC5\u987B\u843D\u5728 workspace \u6D3E\u751F\u76EE\u5F55(\u94C1\u5F8B T4,18 \xA79.1);\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts MEMORY_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1 \u518D\u5BF9\u8D26`
        ));
      }
    }
    for (const anchor of KNOWLEDGE_PERSIST_ANCHORS) {
      if (anchor.pkg !== pkg) continue;
      let text;
      try {
        text = readFileSync(join(pkgDir, anchor.file), "utf8");
      } catch {
        findings.push(error(
          "tenant/knowledge-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          "knowledge \u5206\u5E93\u6D3E\u751F\u951A\u6587\u4EF6\u7F3A\u5931\u6216\u4E0D\u53EF\u8BFB\u2014\u2014\u666E\u901A\u8D26\u53F7\u77E5\u8BC6\u5E93\u5FC5\u987B\u843D <tenantRoot>/<\u8D26\u53F7>/(\u94C1\u5F8B T4 \u540C\u6E90);\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts KNOWLEDGE_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1 \u518D\u5BF9\u8D26"
        ));
        continue;
      }
      const missing = anchor.requires.filter((piece) => !text.includes(piece));
      if (missing.length > 0) {
        findings.push(error(
          "tenant/knowledge-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          `knowledge \u8D26\u53F7\u5206\u5E93\u6D3E\u751F\u951A\u7F3A\u5931(${missing.join(";")})\u2014\u2014\u666E\u901A\u8D26\u53F7\u77E5\u8BC6\u5E93\u5FC5\u987B\u843D <tenantRoot>/<\u8D26\u53F7>/(wiki + .eterna/knowledge.sqlite3),admin \u8DEF\u7531\u5168\u5C40\u5E93,\u8D26\u53F7\u72B6\u6001\u9762\u4E0E\u5206\u5E93\u8DEF\u7531\u4E0D\u5F97\u79FB\u9664;\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts KNOWLEDGE_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1 \u518D\u5BF9\u8D26`
        ));
      }
    }
    for (const anchor of BOARD_PERSIST_ANCHORS) {
      if (anchor.pkg !== pkg) continue;
      let text;
      try {
        text = readFileSync(join(pkgDir, anchor.file), "utf8");
      } catch {
        findings.push(error(
          "tenant/board-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          "board \u6301\u4E45\u5316\u6D3E\u751F\u951A\u6587\u4EF6\u7F3A\u5931\u6216\u4E0D\u53EF\u8BFB\u2014\u2014\u4E2A\u4EBA\u5E93\u5FC5\u987B\u843D <workspace>/.eterna/board.sqlite3,\u5171\u4EAB\u6C60\u5FC5\u987B cwd \u57FA\u4E14\u5E26 ACL;\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts BOARD_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1-8 \u518D\u5BF9\u8D26"
        ));
        continue;
      }
      const missing = anchor.requires.filter((piece) => !text.includes(piece));
      if (missing.length > 0) {
        findings.push(error(
          "tenant/board-persist-anchor-missing",
          `${pkg}/${anchor.file}`,
          `board \u6301\u4E45\u5316\u6D3E\u751F\u951A\u7F3A\u5931(${missing.join(";")})\u2014\u2014\u4E2A\u4EBA\u5E93\u843D workspace\u3001\u5171\u4EAB\u6C60 cwd \u57FA\u3001ACL \u4E0E assertAccountName \u4E0D\u5F97\u79FB\u9664;\u786E\u5C5E\u6539\u9053\u5219\u540C\u6B65 tenant.ts BOARD_PERSIST_ANCHORS \u4E0E docs/PLUGIN-AUTHORING.md \xA71.1-8 \u518D\u5BF9\u8D26`
        ));
      }
    }
  }
  return findings;
}
function tenantScanHasErrors(findings) {
  return hasErrors(findings);
}
export {
  tenantScan,
  tenantScanHasErrors
};
