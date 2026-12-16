import { parse as parseYaml } from "yaml";
import { ExtraConfigError } from "./errors.js";
function labelPattern(label) {
  if (label === "*") return "[^.]+";
  let source = "";
  for (const ch of label) {
    if (ch === "*") source += "[^.]*";
    else source += /[a-z0-9-]/u.test(ch) ? ch : escapeHostChar(ch);
  }
  return source;
}
function escapeHostChar(ch) {
  return /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch;
}
function normalizeRuleHost(host) {
  const lowered = host.trim().toLowerCase();
  if (lowered === "") throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219 host \u4E0D\u80FD\u4E3A\u7A7A:${host}`);
  if (lowered.endsWith(".")) throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219 host \u4E0D\u5141\u8BB8\u5C3E\u70B9(FQDN \u70B9):${host}`);
  if (lowered.startsWith("[")) {
    if (!/^\[[0-9a-f:]+(?:%[a-z0-9]+)?\]$/u.test(lowered)) {
      throw new ExtraConfigError(`IPv6 \u57DF\u540D\u89C4\u5219\u53EA\u5141\u8BB8\u5B57\u9762\u91CF(\u4E0D\u652F\u6301\u901A\u914D):${host}`);
    }
    return lowered;
  }
  const labels = lowered.split(".");
  for (const label of labels) {
    if (label === "") throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219 host \u6709\u7A7A\u6807\u7B7E(\u8FDE\u7EED\u70B9):${host}`);
    if (!/^[a-z0-9-*]+(-[a-z0-9-*]+)*$/u.test(label)) {
      throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219\u6807\u7B7E\u542B\u975E\u6CD5\u5B57\u7B26(\u4EC5 a-z 0-9 - \u4E0E *):${host}`);
    }
  }
  return lowered;
}
function compileRule(rule) {
  const host = normalizeRuleHost(rule.host);
  let leadingWildcardSuffix;
  let regex;
  if (host === "**") {
    regex = /^.+$/u;
    return { rule: { ...rule, host }, leadingWildcardSuffix, regex, portSet: void 0 };
  }
  if (host.startsWith("*.")) {
    leadingWildcardSuffix = host.slice(1);
  } else {
    const pattern = host.split(".").map(labelPattern).join("\\.");
    regex = new RegExp(`^${pattern}$`, "u");
  }
  let portSet;
  if (rule.ports !== void 0) {
    if (rule.ports.length === 0) throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219 ports \u4E3A\u7A7A\u5217\u8868(\u7B49\u4EF7\u5168\u62D2,\u8BF7\u663E\u5F0F\u5199\u660E\u610F\u56FE):${rule.host}`);
    const ports = [...rule.ports];
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ExtraConfigError(`\u57DF\u540D\u89C4\u5219\u7AEF\u53E3\u8D8A\u754C(1-65535):${rule.host} \u2192 ${port}`);
      }
    }
    portSet = new Set(ports);
  }
  return { rule: { ...rule, host }, leadingWildcardSuffix, regex, portSet };
}
const ALLOWED_SCHEME_DEFAULT_PORTS = { http: 80, https: 443 };
function parseDestination(url) {
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return void 0;
  }
  const scheme = parsed.protocol.replace(/:$/u, "").toLowerCase();
  const defaultPort = ALLOWED_SCHEME_DEFAULT_PORTS[scheme];
  if (defaultPort === void 0) return void 0;
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/u, "");
  if (rawHost === "") return void 0;
  const port = parsed.port === "" ? defaultPort : Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
  const host = rawHost.startsWith("[") ? rawHost : rawHost.includes(":") ? `[${rawHost}]` : rawHost;
  return { host, port };
}
class DomainWhitelist {
  #rules;
  constructor(rules) {
    if (rules.length === 0) throw new ExtraConfigError("\u57DF\u540D\u767D\u540D\u5355\u4E0D\u80FD\u4E3A\u7A7A\u5217\u8868(\u7A7A\u8868 = \u5168\u62D2,\u5E94\u663E\u5F0F\u9009\u62E9 fail-closed \u5305\u88C5\u5668\u7B56\u7565\u800C\u975E\u7A7A\u8868)");
    this.#rules = rules.map((rule) => compileRule(rule));
  }
  /** 只读规则表(已规范化)。 */
  get rules() {
    return this.#rules.map((compiled) => compiled.rule);
  }
  /** 判定一个 (host, port) 目的地(跳过 URL 解析的低层入口;host 语法同规则)。 */
  checkDestination(host, port) {
    let normalized;
    try {
      normalized = normalizeRuleHost(host);
    } catch (error) {
      return { allowed: false, reason: `\u76EE\u6807 host \u5F62\u6001\u975E\u6CD5,\u62D2\u7EDD\u51FA\u7F51:${host}(${error instanceof Error ? error.message : String(error)})` };
    }
    for (const compiled of this.#rules) {
      const hostMatches = compiled.leadingWildcardSuffix !== void 0 ? normalized.endsWith(compiled.leadingWildcardSuffix) && normalized.length > compiled.leadingWildcardSuffix.length : compiled.regex?.test(normalized) === true;
      if (!hostMatches) continue;
      if (compiled.portSet !== void 0 && !compiled.portSet.has(port)) continue;
      const portNote = compiled.portSet === void 0 ? "\u4EFB\u610F\u7AEF\u53E3" : `\u7AEF\u53E3 ${[...compiled.portSet].sort((a, b) => a - b).join("/")}`;
      return {
        allowed: true,
        matchedRule: compiled.rule,
        reason: `\u547D\u4E2D\u767D\u540D\u5355\u89C4\u5219 ${compiled.rule.host}(${portNote})`
      };
    }
    return {
      allowed: false,
      reason: `\u76EE\u6807 ${normalized}:${port} \u4E0D\u5728\u51FA\u7F51\u57DF\u540D\u767D\u540D\u5355(${this.#rules.length} \u6761\u89C4\u5219)`
    };
  }
  /** 判定一个 URL 文本:解析 → 协议校验 → 域名+端口判定。 */
  check(url) {
    const destination = parseDestination(url);
    if (destination === void 0) {
      return {
        allowed: false,
        reason: `URL \u65E0\u6CD5\u89E3\u6790\u6216\u534F\u8BAE\u4E0D\u5728 http/https \u51FA\u7F51\u8303\u56F4:${url}`
      };
    }
    return this.checkDestination(destination.host, destination.port);
  }
}
function parseDomainWhitelistYaml(text) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ExtraConfigError(`\u57DF\u540D\u767D\u540D\u5355 YAML \u89E3\u6790\u5931\u8D25:${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = Array.isArray(parsed) ? parsed : readWhitelistField(parsed);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ExtraConfigError("\u57DF\u540D\u767D\u540D\u5355 YAML \u5FC5\u987B\u662F\u975E\u7A7A\u5217\u8868(\u6216\u542B\u975E\u7A7A whitelist \u5217\u8868\u7684\u5BF9\u8C61)");
  }
  const rules = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      rules.push({ host: entry });
    } else if (isHostEntry(entry)) {
      rules.push(entry.ports === void 0 ? { host: entry.host } : { host: entry.host, ports: [...entry.ports] });
    } else {
      throw new ExtraConfigError(`\u57DF\u540D\u767D\u540D\u5355\u6761\u76EE\u5F62\u6001\u975E\u6CD5(\u5E94\u4E3A "host" \u5B57\u7B26\u4E32\u6216 {host, ports}):${JSON.stringify(entry)}`);
    }
  }
  return new DomainWhitelist(rules);
}
function readWhitelistField(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const whitelist = value["whitelist"];
  return Array.isArray(whitelist) ? whitelist : void 0;
}
function isHostEntry(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  if (typeof record["host"] !== "string") return false;
  if (record["ports"] === void 0) return true;
  return Array.isArray(record["ports"]) && record["ports"].every((p) => typeof p === "number");
}
export {
  DomainWhitelist,
  normalizeRuleHost,
  parseDestination,
  parseDomainWhitelistYaml
};
