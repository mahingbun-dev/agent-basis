import { AcpAdapter } from "./acp.js";
import { ReplayAdapter } from "./replay.js";
const registry = /* @__PURE__ */ new Map();
function registerAdapter(adapter) {
  if (registry.has(adapter.id)) {
    throw new Error(`\u9002\u914D\u5668 id \u91CD\u590D\u6CE8\u518C: ${adapter.id}`);
  }
  registry.set(adapter.id, adapter);
}
function getAdapter(id) {
  const adapter = registry.get(id);
  if (adapter === void 0) {
    throw new Error(`\u672A\u77E5\u9002\u914D\u5668: ${id}(\u53EF\u7528: ${[...registry.keys()].join(", ")})`);
  }
  return adapter;
}
function adapterIds() {
  return [...registry.keys()];
}
function ensureBuiltinAdapters(options) {
  if (!registry.has("replay")) registerAdapter(new ReplayAdapter());
  if (!registry.has("acp")) registerAdapter(new AcpAdapter(options?.acp));
}
export {
  adapterIds,
  ensureBuiltinAdapters,
  getAdapter,
  registerAdapter
};
