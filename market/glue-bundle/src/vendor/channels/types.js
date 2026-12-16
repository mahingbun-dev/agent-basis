function createAdapterRegistry() {
  const adapters = /* @__PURE__ */ new Map();
  return {
    register(adapter) {
      if (adapter.id.length === 0) throw new Error("[channels] adapter id \u4E0D\u80FD\u4E3A\u7A7A");
      const existing = adapters.get(adapter.id);
      if (existing !== void 0 && existing !== adapter) {
        throw new Error(`[channels] \u9002\u914D\u5668 ID \u51B2\u7A81: ${adapter.id}`);
      }
      adapters.set(adapter.id, adapter);
    },
    get(id) {
      return adapters.get(id);
    },
    list() {
      return [...adapters.values()].map((adapter) => ({ id: adapter.id, channelType: adapter.channelType }));
    }
  };
}
export {
  createAdapterRegistry
};
