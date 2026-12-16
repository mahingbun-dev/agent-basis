import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  WebhookGateway,
  buildApprovalCard,
  buildReplyCard,
  classifyDeliveryFailure,
  createChannelsService,
  renderDingTalkCard,
  renderFeishuCard,
  renderReportLines,
  validateOutboundCard
} from "../vendor/channels/index.js";
const ETERNA_CHANNELS_PLUGIN_NAME = "eterna-channels";
const CHANNELS_PLUGIN_SERVICE_ID = "channels";
const CHANNELS_WEBHOOK_PATH_PREFIX = "/channels/api";
function createChannelsCardsFace() {
  return {
    buildApprovalCard,
    buildReplyCard,
    validateOutboundCard,
    renderFeishuCard,
    renderDingTalkCard,
    renderReportLines,
    classifyDeliveryFailure
  };
}
function defineChannelsPlugin(config = {}) {
  return {
    name: ETERNA_CHANNELS_PLUGIN_NAME,
    apply(ctx) {
      const dbPath = config.dbPath ?? join(process.cwd(), ".eterna/channels.sqlite3");
      mkdirSync(dirname(dbPath), { recursive: true });
      const service = createChannelsService({
        dbPath,
        ...config.adapters !== void 0 && { adapters: config.adapters },
        ...config.tokenOptions !== void 0 && { tokenOptions: config.tokenOptions }
      });
      const pathPrefix = config.webhookPathPrefix ?? CHANNELS_WEBHOOK_PATH_PREFIX;
      const gateway = config.sessionPort === void 0 ? void 0 : new WebhookGateway({
        bindings: service.bindings,
        tokens: service.tokens,
        sessionPort: config.sessionPort,
        // secrets 缺省 {} = 全渠道 404 unknown-channel(fail-closed,不发明第三种姿态)
        secrets: config.secrets ?? {},
        // tasks 侧统一接收端口(E3:thread 优先、无 thread 绑定回退 session 投递)
        ...config.sink !== void 0 && { sources: { registry: service.sources, sink: config.sink } },
        pathPrefix
      });
      const world = {
        ...service,
        cards: createChannelsCardsFace(),
        gateway
      };
      const disposeService = ctx.provide(CHANNELS_PLUGIN_SERVICE_ID, world);
      const logger = ctx.logger;
      if (gateway !== void 0) {
        logger?.info?.(`[channels] webhook \u7F51\u5173\u5DF2\u88C5\u914D(\u8DEF\u7531\u9762\u767B\u8BB0\u4E8E access):${pathPrefix}/webhook/:channelType(\u6E20\u9053\u5BC6\u94A5 ${Object.keys(config.secrets ?? {}).length} \u4E2A)`);
      } else {
        logger?.info?.("[channels] sessionPort \u672A\u914D\u7F6E,webhook \u7F51\u5173\u672A\u88C5\u914D(\u7ED1\u5B9A\u5B58\u50A8/\u4EE4\u724C/\u5361\u7247\u6E32\u67D3\u7167\u5E38\u53EF\u7528)");
      }
      return () => {
        service.close();
        disposeService();
      };
    }
  };
}
var channels_plugin_default = defineChannelsPlugin();
export {
  CHANNELS_PLUGIN_SERVICE_ID,
  CHANNELS_WEBHOOK_PATH_PREFIX,
  ETERNA_CHANNELS_PLUGIN_NAME,
  channels_plugin_default as default,
  defineChannelsPlugin
};
