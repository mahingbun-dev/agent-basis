import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PiiFilter, RuleEngine, createGovernance } from "../vendor/governance/index.js";
import { reportToAudit } from "../audit-bridge.js";
const GOVERNANCE_SERVICE_ID = "governance";
function emptyRules() {
  return RuleEngine.parse("rules: []", "glue:empty");
}
function knownToolProbe(ctx, name) {
  try {
    const tools = ctx.tools;
    const get = tools?.get?.bind(tools);
    if (typeof get !== "function") return void 0;
    return get(name) !== void 0;
  } catch {
    return void 0;
  }
}
function defineGovernancePlugin(config = {}) {
  return {
    name: "eterna-governance",
    apply(ctx) {
      const rulesPath = config.rulesPath ?? join(process.cwd(), ".eterna/governance.rules.yml");
      const rules = existsSync(rulesPath) ? RuleEngine.parse(readFileSync(rulesPath, "utf8"), rulesPath) : emptyRules();
      const pii = new PiiFilter();
      const gate = createGovernance({ rules, pii });
      const world = { rules, pii, gate };
      const dispose = ctx.provide(GOVERNANCE_SERVICE_ID, world);
      const actor = { pluginId: config.actorId ?? "eterna-governance", source: "decision" };
      const offGate = ctx.on("tools/pre-execute", async (exec, next) => {
        const decision = gate.preExecute(exec);
        if (decision.kind === "deny") {
          reportToAudit(ctx, {
            source: "glue-governance",
            event: "tools/pre-execute",
            tool: exec.name,
            decision: decision.kind,
            reason: decision.reason,
            actor
          });
          return decision;
        }
        if (decision.kind === "ask") {
          if (knownToolProbe(ctx, exec.name) === false) {
            const reason = `[governance] \u672A\u77E5\u5DE5\u5177\u300C${exec.name}\u300D\uFF1A\u5BBF\u4E3B\u672A\u6CE8\u518C\u8BE5\u5DE5\u5177\uFF08\u7591\u4F3C\u6A21\u578B\u8F93\u51FA\u4E86\u7578\u5F62\u5DE5\u5177\u540D\uFF09\uFF0C\u8BF7\u6838\u5BF9\u5DE5\u5177\u6E05\u5355\u540E\u91CD\u8BD5`;
            reportToAudit(ctx, {
              source: "glue-governance",
              event: "tools/pre-execute",
              tool: exec.name,
              decision: "deny",
              reason,
              actor
            });
            return { kind: "deny", reason };
          }
          const downstream = await next();
          if (downstream.kind !== "allow") return downstream;
          reportToAudit(ctx, {
            source: "glue-governance",
            event: "tools/pre-execute",
            tool: exec.name,
            decision: decision.kind,
            ...decision.reason !== void 0 ? { reason: decision.reason } : {},
            actor
          });
          return decision;
        }
        return next();
      });
      return () => {
        offGate();
        dispose();
      };
    }
  };
}
var governance_plugin_default = defineGovernancePlugin();
export {
  GOVERNANCE_SERVICE_ID,
  governance_plugin_default as default,
  defineGovernancePlugin,
  emptyRules
};
