import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_OUTBOUND_TOOL_GLOBS, EgressLite, matchAnyGlob } from "../vendor/governance/index.js";
import {
  createEgressWrapper,
  defaultEgressWhitelist,
  parseDomainWhitelistYaml
} from "../vendor/extra/index.js";
import { reportToAudit } from "../audit-bridge.js";
const ETERNA_EGRESS_PLUGIN_NAME = "eterna-egress";
const DEFAULT_EGRESS_EXEMPT_TOOL_GLOBS = ["mcp__browser__*"];
const DEFAULT_ALLOWED_OUTBOUND_TOOLS = ["web_search", "web_fetch", "mcp__*"];
function buildToolLevelEgress(config) {
  const allowedOutboundTools = config.allowedOutboundTools ?? DEFAULT_ALLOWED_OUTBOUND_TOOLS;
  if (config.proxyUrl !== void 0) {
    return new EgressLite({
      proxyUrl: config.proxyUrl,
      allowedOutboundTools,
      ...config.outboundToolGlobs !== void 0 ? { outboundToolGlobs: config.outboundToolGlobs } : {},
      ...config.noProxy !== void 0 ? { noProxy: config.noProxy } : {}
    });
  }
  const globs = config.outboundToolGlobs ?? DEFAULT_OUTBOUND_TOOL_GLOBS;
  return {
    classify: (tool) => {
      if (!matchAnyGlob(tool, globs)) return "local";
      return matchAnyGlob(tool, allowedOutboundTools) ? "outbound-allowed" : "outbound-denied";
    },
    withProxyEnv: () => {
      throw new Error("[glue-egress] \u672A\u914D\u7F6E proxyUrl,\u4EE3\u7406\u5F3A\u6CE8\u5C42\u4E0D\u53EF\u7528(injectProxyEnv \u5DF2\u5173)");
    }
  };
}
function loadDomainWhitelist(config) {
  const whitelistPath = config.whitelistPath ?? join(process.cwd(), ".eterna/egress-whitelist.yml");
  if (!existsSync(whitelistPath)) return defaultEgressWhitelist();
  return parseDomainWhitelistYaml(readFileSync(whitelistPath, "utf8"));
}
function asArgsRecord(arguments_) {
  return typeof arguments_ === "object" && arguments_ !== null && !Array.isArray(arguments_) ? arguments_ : {};
}
function defineEgressPlugin(config = {}) {
  return {
    name: ETERNA_EGRESS_PLUGIN_NAME,
    apply(ctx) {
      const wrapper = createEgressWrapper(buildToolLevelEgress(config), loadDomainWhitelist(config), {
        injectProxyEnv: config.proxyUrl !== void 0,
        // 插件层缺省 'allow'(头注 fail-closed 段;wrapper 自身缺省是 'deny',必须显式覆盖)。
        unknownDestination: config.unknownDestination ?? "allow",
        // companion 浏览器执行面豁免(语义见 DEFAULT_EGRESS_EXEMPT_TOOL_GLOBS 段)。
        exemptToolGlobs: config.exemptToolGlobs ?? DEFAULT_EGRESS_EXEMPT_TOOL_GLOBS
      });
      const actor = { pluginId: ETERNA_EGRESS_PLUGIN_NAME, source: "decision" };
      const offGate = ctx.on("tools/pre-execute", async (exec, next) => {
        const pre = wrapper.preflight(exec.name, asArgsRecord(exec.arguments));
        if (pre.kind !== "denied") return next();
        const value = pre.value;
        reportToAudit(ctx, {
          source: "glue-egress",
          event: "tools/pre-execute",
          tool: exec.name,
          decision: "deny",
          reason: value.reason,
          denied: { egress: value.egress, tool: value.tool, layer: value.layer, reason: value.reason },
          actor
        });
        return { kind: "deny", reason: `[egress] ${value.reason}` };
      });
      return () => {
        offGate();
      };
    }
  };
}
var egress_plugin_default = defineEgressPlugin();
export {
  DEFAULT_ALLOWED_OUTBOUND_TOOLS,
  DEFAULT_EGRESS_EXEMPT_TOOL_GLOBS,
  ETERNA_EGRESS_PLUGIN_NAME,
  egress_plugin_default as default,
  defineEgressPlugin
};
