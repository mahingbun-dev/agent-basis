import { DomainWhitelist } from "./domain-whitelist.js";
const DEFAULT_EGRESS_DOMAIN_RULES = [
  { host: "192.168.31.*" },
  // 内网网段 192.168.31.0/24(尾标签通配编码,见头注)
  { host: "localhost" },
  // 本机回环名
  { host: "manas" }
  // NAS 主机名(判定大小写不敏感:URL host 小写化后精确匹配;WeKnora 等内网服务走 http://MaNas:PORT)
];
function defaultEgressWhitelist() {
  return new DomainWhitelist(DEFAULT_EGRESS_DOMAIN_RULES);
}
export {
  DEFAULT_EGRESS_DOMAIN_RULES,
  defaultEgressWhitelist
};
