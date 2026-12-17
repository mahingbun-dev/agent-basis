const ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME = "eterna-tasks-access-bridge";
function defineTasksAccessBridgePlugin() {
  return {
    name: ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME,
    // 静态 inject:tasks 服务就绪才 apply(cordis 语义,「服务 provide 后自动激活」)——
    // 届时 bootTasks 已完成、masterId 引导已定(tasks defineTasksPlugin 注纪律同款)。
    inject: ["tasks"],
    apply(ctx) {
      const logger = ctx.logger;
      const reflect = ctx.reflect;
      const store = reflect?.get("eternaAccessStore", false) ?? void 0;
      if (store === void 0 || typeof store.recordSession !== "function" || typeof store.userIdByAccount !== "function" || typeof store.sessionOwner !== "function") {
        console.error("[eterna-tasks-access-bridge] eternaAccessStore \u7F3A\u5E2D\u6216\u7F3A recordSession/userIdByAccount \u9762,\u8DF3\u8FC7\u4E3B\u4F1A\u8BDD\u5F52\u5C5E\u767B\u8BB0");
        return () => {
        };
      }
      const runtime = reflect?.get("tasks", false) ?? void 0;
      const masterId = runtime?.masterId;
      if (typeof masterId !== "string" || masterId === "") {
        console.error("[eterna-tasks-access-bridge] ctx.tasks.masterId \u672A\u5F15\u5BFC,\u4E0D\u731C\u4E3B\u4F1A\u8BDD,\u8DF3\u8FC7\u4E3B\u4F1A\u8BDD\u5F52\u5C5E\u767B\u8BB0");
        return () => {
        };
      }
      const realm = runtime?.realm;
      if (typeof realm !== "string" || realm === "") {
        console.error("[eterna-tasks-access-bridge] ctx.tasks.realm \u7F3A\u5E2D,\u65E0\u6CD5\u6620\u5C04\u767B\u5F55\u8D26\u53F7,\u8DF3\u8FC7\u4E3B\u4F1A\u8BDD\u5F52\u5C5E\u767B\u8BB0");
        return () => {
        };
      }
      const userId = store.userIdByAccount(realm);
      if (userId === void 0) {
        console.error(`[eterna-tasks-access-bridge] realm\u300C${realm}\u300D\u4E0D\u5728 access \u7528\u6237\u8868(realm \u4E0E\u767B\u5F55\u8D26\u53F7\u540D\u4E0D\u5BF9\u9F50?),\u8DF3\u8FC7\u4E3B\u4F1A\u8BDD\u5F52\u5C5E\u767B\u8BB0`);
        return () => {
        };
      }
      if (store.sessionOwner(masterId) === userId) {
        logger?.info?.(`[eterna-tasks-access-bridge] \u4E3B\u4F1A\u8BDD ${masterId} \u5DF2\u5F52\u5C5E\u8D26\u53F7\u300C${realm}\u300D(id=${userId}),\u8DF3\u8FC7\u767B\u8BB0`);
        return () => {
        };
      }
      store.recordSession(masterId, userId, null);
      logger?.info?.(`[eterna-tasks-access-bridge] \u4E3B\u4F1A\u8BDD ${masterId} \u5DF2\u767B\u8BB0\u5F52\u5C5E\u8D26\u53F7\u300C${realm}\u300D(id=${userId})`);
      return () => {
      };
    }
  };
}
var tasks_access_bridge_plugin_default = defineTasksAccessBridgePlugin();
export {
  ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME,
  tasks_access_bridge_plugin_default as default,
  defineTasksAccessBridgePlugin
};
