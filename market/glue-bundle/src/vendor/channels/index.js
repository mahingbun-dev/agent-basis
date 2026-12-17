import { DatabaseSync } from "node:sqlite";
import { ChannelBindingStore } from "./binding.js";
import { ApprovalTokenService } from "./token.js";
import { WebhookGateway } from "./webhook.js";
import { createAdapterRegistry } from "./types.js";
import { createSourceRegistry, webhookSourceKind } from "./source.js";
import { ChannelBindingStore as ChannelBindingStore2, bindingKey } from "./binding.js";
import { ApprovalTokenService as ApprovalTokenService2, hashApprovalToken } from "./token.js";
import { WebhookGateway as WebhookGateway2 } from "./webhook.js";
import {
  buildApprovalCard,
  buildReplyCard,
  cardApprovalPayload,
  ChannelsCardError,
  ChannelsDeliveryError,
  classifyDeliveryFailure,
  createDingTalkChannelAdapter,
  createFeishuChannelAdapter,
  createOfflineCardTransport,
  renderDingTalkCard,
  renderFeishuCard,
  renderReportLines,
  validateOutboundCard
} from "./cards.js";
import {
  approvalLink,
  buildApprovalEmail,
  createEmailChannelAdapter,
  FREE_TEXT_CONSENT_PATTERN,
  parseEmailApproval
} from "./email.js";
import {
  createDefaultWeChatRegistry,
  createTencentOfficialAdapter,
  createWeChatAdapterRegistry,
  createWeChatCsAdapter,
  createWeComSmartBotAdapter,
  renderWeChatText,
  WECHAT_PATHS
} from "./wechat.js";
import { createAdapterRegistry as createAdapterRegistry2 } from "./types.js";
import {
  applyLifecycleForwards,
  createSourceRegistry as createSourceRegistry2,
  githubPrSourceKind,
  threadRefFromKey,
  webhookSourceKind as webhookSourceKind2
} from "./source.js";
import { isoTime, key, threadKey } from "./trigger.js";
const CHANNELS_SERVICE_ID = "@eterna/channels";
function createChannelsService(options = {}) {
  const db = new DatabaseSync(options.dbPath ?? ":memory:");
  const now = options.now ?? (() => /* @__PURE__ */ new Date());
  const bindings = new ChannelBindingStore(db, { now });
  const tokens = new ApprovalTokenService(db, {
    ...options.tokenOptions,
    now: options.tokenOptions?.now ?? (() => now().getTime())
  });
  const adapters = createAdapterRegistry();
  for (const adapter of options.adapters ?? []) adapters.register(adapter);
  const sources = createSourceRegistry([webhookSourceKind]);
  return {
    id: CHANNELS_SERVICE_ID,
    bindings,
    tokens,
    adapters,
    sources,
    async startWebhookGateway(gatewayOptions) {
      const gateway = new WebhookGateway({
        bindings,
        tokens,
        sessionPort: gatewayOptions.sessionPort,
        secrets: gatewayOptions.secrets,
        ...gatewayOptions.sink !== void 0 && {
          sources: { registry: sources, sink: gatewayOptions.sink }
        },
        ...gatewayOptions.host !== void 0 && { host: gatewayOptions.host },
        ...gatewayOptions.port !== void 0 && { port: gatewayOptions.port },
        ...gatewayOptions.pathPrefix !== void 0 && { pathPrefix: gatewayOptions.pathPrefix }
      });
      return gateway.start();
    },
    close() {
      db.close();
    }
  };
}
export {
  ApprovalTokenService2 as ApprovalTokenService,
  CHANNELS_SERVICE_ID,
  ChannelBindingStore2 as ChannelBindingStore,
  ChannelsCardError,
  ChannelsDeliveryError,
  FREE_TEXT_CONSENT_PATTERN,
  WECHAT_PATHS,
  WebhookGateway2 as WebhookGateway,
  applyLifecycleForwards,
  approvalLink,
  bindingKey,
  buildApprovalCard,
  buildApprovalEmail,
  buildReplyCard,
  cardApprovalPayload,
  classifyDeliveryFailure,
  createAdapterRegistry2 as createAdapterRegistry,
  createChannelsService,
  createDefaultWeChatRegistry,
  createDingTalkChannelAdapter,
  createEmailChannelAdapter,
  createFeishuChannelAdapter,
  createOfflineCardTransport,
  createSourceRegistry2 as createSourceRegistry,
  createTencentOfficialAdapter,
  createWeChatAdapterRegistry,
  createWeChatCsAdapter,
  createWeComSmartBotAdapter,
  githubPrSourceKind,
  hashApprovalToken,
  isoTime,
  key,
  parseEmailApproval,
  renderDingTalkCard,
  renderFeishuCard,
  renderReportLines,
  renderWeChatText,
  threadKey,
  threadRefFromKey,
  validateOutboundCard,
  webhookSourceKind2 as webhookSourceKind
};
