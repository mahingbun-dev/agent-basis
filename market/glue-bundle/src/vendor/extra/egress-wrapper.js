import { matchAnyGlob } from "../governance/index.js";
const DEFAULT_URL_ARG_KEYS = ["url", "endpoint", "base_url", "baseurl", "host"];
class EgressToolWrapper {
  #options;
  constructor(options) {
    this.#options = {
      ...options,
      urlArgKeys: options.urlArgKeys ?? DEFAULT_URL_ARG_KEYS,
      unknownDestination: options.unknownDestination ?? "deny",
      injectProxyEnv: options.injectProxyEnv ?? true
    };
  }
  /** 执行前预检:豁免工具/ local 工具原样放行;出网工具逐 URL 判域名。不触碰底层工具。 */
  preflight(toolName, args) {
    if (this.#options.exemptToolGlobs !== void 0 && matchAnyGlob(toolName, this.#options.exemptToolGlobs)) {
      return { kind: "local" };
    }
    const classification = this.#options.egress.classify(toolName);
    if (classification === "local") return { kind: "local" };
    if (classification === "outbound-denied") {
      return {
        kind: "denied",
        value: {
          egress: "denied",
          tool: toolName,
          reason: `\u51FA\u7F51\u5DE5\u5177 ${toolName} \u4E0D\u5728\u5DE5\u5177\u7EA7 egress \u767D\u540D\u5355`,
          layer: "tool"
        }
      };
    }
    const destinations = collectDestinations(args, this.#options.urlArgKeys);
    if (destinations.length === 0) {
      if (this.#options.unknownDestination === "allow") {
        return { kind: "allowed", decision: { allowed: true, reason: "\u672A\u53D1\u73B0\u76EE\u7684\u5730\u53C2\u6570,\u6309 unknownDestination=allow \u4EC5\u5DE5\u5177\u7EA7\u767D\u540D\u5355\u515C\u5E95" }, args };
      }
      return {
        kind: "denied",
        value: {
          egress: "denied",
          tool: toolName,
          reason: `\u51FA\u7F51\u5DE5\u5177 ${toolName} \u7684\u53C2\u6570\u4E2D\u672A\u53D1\u73B0\u53EF\u5224\u5B9A\u7684\u76EE\u7684\u5730(${this.#options.urlArgKeys.join(",")}),fail-closed \u62D2\u7EDD`,
          layer: "no-destination"
        }
      };
    }
    let lastDecision = { allowed: true, reason: "" };
    for (const { key, raw } of destinations) {
      const decision = this.#options.domains.check(raw);
      if (!decision.allowed) {
        return {
          kind: "denied",
          value: { egress: "denied", tool: toolName, reason: `\u53C2\u6570 ${key} \u7684\u76EE\u7684\u5730\u88AB\u62D2:${decision.reason}`, layer: "domain" }
        };
      }
      lastDecision = decision;
    }
    const finalArgs = this.#options.injectProxyEnv ? this.#options.egress.withProxyEnv(args) : args;
    return {
      kind: "allowed",
      decision: destinations.length === 1 ? lastDecision : { allowed: true, reason: `${destinations.length} \u4E2A\u76EE\u7684\u5730\u5168\u90E8\u547D\u4E2D\u767D\u540D\u5355` },
      args: finalArgs
    };
  }
  /**
   * 包装一个 dsh ToolDefinition:
   * - name/description/parameters 原样保留(模型面不变);
   * - execute 先 preflight:denied → 结构化拒绝值;local/allowed → 调底层
   *   execute(allowed 时传代理强注后的 args);
   * - output schema 扩为 anyOf(原 schema ∪ 拒绝值);render 对拒绝值输出
   *   文本块,其余委托原 render。
   */
  wrap(tool) {
    const preflight = (name, args) => this.preflight(name, args);
    const denialSchema = {
      type: "object",
      properties: {
        egress: { type: "string", const: "denied" },
        tool: { type: "string" },
        reason: { type: "string" },
        layer: { type: "string", enum: ["tool", "domain", "no-destination"] }
      },
      required: ["egress", "tool", "reason", "layer"]
    };
    return {
      ...tool,
      output: {
        ...tool.output,
        // dsh JsonSchemaNode 子集用 oneOf(≥2 分支):原值 ∪ 拒绝值。
        schema: { oneOf: [tool.output.schema, denialSchema] },
        render(args, value) {
          if (isEgressDeniedValue(value)) return renderDenied(value);
          return tool.output.render(args, value);
        }
      },
      async execute(args, exec) {
        const record = isRecord(args) ? args : {};
        const pre = preflight(tool.name, record);
        if (pre.kind === "denied") return pre.value;
        return tool.execute(pre.kind === "allowed" ? pre.args : record, exec);
      }
    };
  }
}
function renderDenied(value) {
  return [{ type: "text", text: `[egress] \u5DF2\u62D2\u7EDD\u8C03\u7528:${value.reason}` }];
}
function isEgressDeniedValue(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  return record["egress"] === "denied" && typeof record["tool"] === "string" && typeof record["reason"] === "string" && (record["layer"] === "tool" || record["layer"] === "domain" || record["layer"] === "no-destination");
}
function collectDestinations(args, keys) {
  const keySet = new Set(keys);
  const found = [];
  for (const [key, value] of Object.entries(args)) {
    if (!keySet.has(key.toLowerCase())) continue;
    if (typeof value === "string" && value.trim() !== "") found.push({ key, raw: value });
  }
  return found;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function createEgressWrapper(egress, domains, overrides = {}) {
  return new EgressToolWrapper({ egress, domains, ...overrides });
}
export {
  DEFAULT_URL_ARG_KEYS,
  EgressToolWrapper,
  createEgressWrapper,
  isEgressDeniedValue
};
