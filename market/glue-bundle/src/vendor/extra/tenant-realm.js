import { parse as parseYaml, stringify } from "yaml";
import { ExtraConfigError } from "./errors.js";
const INDUSTRY_PREFIX = "ind";
const CUSTOMER_PREFIX = "cust";
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/u;
const ISOLATED_TENANT_SERVICES = ["memory", "knowledge", "storage"];
function assertSlug(value, field) {
  if (!SLUG_PATTERN.test(value)) {
    throw new ExtraConfigError(`tenant realm ${field} \u975E\u6CD5(\u987B\u5339\u914D ${SLUG_PATTERN.source}):${JSON.stringify(value)}`);
  }
}
function formatRealm(realm) {
  assertSlug(realm.industry, "industry");
  if (realm.level === "industry") return `${INDUSTRY_PREFIX}:${realm.industry}`;
  assertSlug(realm.customer, "customer");
  return `${INDUSTRY_PREFIX}:${realm.industry}:${CUSTOMER_PREFIX}:${realm.customer}`;
}
function parseRealm(key) {
  const parts = key.split(":");
  if (parts.length === 2 && parts[0] === INDUSTRY_PREFIX) {
    return { level: "industry", industry: checkedSlug(parts[1] ?? "", "industry") };
  }
  if (parts.length === 4 && parts[0] === INDUSTRY_PREFIX && parts[2] === CUSTOMER_PREFIX) {
    return {
      level: "customer",
      industry: checkedSlug(parts[1] ?? "", "industry"),
      customer: checkedSlug(parts[3] ?? "", "customer")
    };
  }
  throw new ExtraConfigError(`tenant realm key \u8BED\u6CD5\u975E\u6CD5(\u5E94\u4E3A ind:<slug> \u6216 ind:<slug>:cust:<slug>):${JSON.stringify(key)}`);
}
function checkedSlug(value, field) {
  assertSlug(value, field);
  return value;
}
function tenantRealmLabel(realm) {
  return /* @__PURE__ */ Symbol.for(`eterna:tenant-realm:${formatRealm(realm)}`);
}
function loadTenantRealmConfig(text) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ExtraConfigError(`tenant realm \u914D\u7F6E YAML \u89E3\u6790\u5931\u8D25:${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["industries"]) || parsed["industries"].length === 0) {
    throw new ExtraConfigError("tenant realm \u914D\u7F6E\u5FC5\u987B\u662F\u542B\u975E\u7A7A industries \u5217\u8868\u7684\u5BF9\u8C61");
  }
  const industries = [];
  const seenIndustries = /* @__PURE__ */ new Set();
  for (const raw of parsed["industries"]) {
    if (!isRecord(raw) || typeof raw["slug"] !== "string" || !Array.isArray(raw["customers"])) {
      throw new ExtraConfigError(`\u884C\u4E1A\u6761\u76EE\u5FC5\u987B\u662F { slug: string, customers: string[] }:${JSON.stringify(raw)}`);
    }
    const unknownKeys = Object.keys(raw).filter((key) => key !== "slug" && key !== "customers");
    if (unknownKeys.length > 0) throw new ExtraConfigError(`\u884C\u4E1A\u6761\u76EE\u542B\u672A\u77E5\u5B57\u6BB5 ${unknownKeys.join(",")}(\u4EC5 slug/customers)`);
    const slug = checkedSlug(raw["slug"], "slug");
    if (seenIndustries.has(slug)) throw new ExtraConfigError(`\u884C\u4E1A\u91CD\u590D:${slug}`);
    seenIndustries.add(slug);
    const customers = [];
    const seenCustomers = /* @__PURE__ */ new Set();
    for (const customer of raw["customers"]) {
      if (typeof customer !== "string") throw new ExtraConfigError(`\u5BA2\u6237\u540D\u5FC5\u987B\u662F\u5B57\u7B26\u4E32:${JSON.stringify(customer)}`);
      const checked = checkedSlug(customer, `\u884C\u4E1A ${slug} \u7684 customer`);
      if (seenCustomers.has(checked)) throw new ExtraConfigError(`\u884C\u4E1A ${slug} \u5185\u5BA2\u6237\u91CD\u590D:${checked}`);
      seenCustomers.add(checked);
      customers.push(checked);
    }
    industries.push({ slug, customers });
  }
  return { industries };
}
function buildTenantGroupRows(doc, customerPluginRows = () => []) {
  return doc.industries.map((industry) => ({
    id: `${INDUSTRY_PREFIX}-${industry.slug}`,
    name: "cordis:group",
    group: true,
    config: industry.customers.map((customer) => ({
      id: `${CUSTOMER_PREFIX}-${customer}`,
      name: "cordis:group",
      group: true,
      config: customerPluginRows({ level: "customer", industry: industry.slug, customer })
    }))
  }));
}
function renderTenantGroupYaml(rows) {
  return stringify(rows);
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export {
  CUSTOMER_PREFIX,
  INDUSTRY_PREFIX,
  ISOLATED_TENANT_SERVICES,
  SLUG_PATTERN,
  buildTenantGroupRows,
  formatRealm,
  loadTenantRealmConfig,
  parseRealm,
  renderTenantGroupYaml,
  tenantRealmLabel
};
