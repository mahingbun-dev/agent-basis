import { cardApprovalPayload, validateOutboundCard } from "./cards.js";
const WECHAT_PATHS = [
  "wechat/tencent-official",
  "wechat/wecom-smart-bot",
  "wechat/wechat-cs"
];
function renderWeChatText(card, options) {
  validateOutboundCard(card);
  const approval = cardApprovalPayload(card);
  const lines = [card.title, "", card.body];
  if (approval !== void 0) {
    lines.push("", "\u2014\u2014 \u5BA1\u6279\u64CD\u4F5C(\u94FE\u63A5\u5355\u6B21\u6709\u6548)\u2014\u2014");
    for (const action of approval.actions) {
      const url = action.url ?? `${options.approvalBaseUrl.replace(/\/$/, "")}/approval/${action.token}`;
      lines.push(`${action.label}: ${url}`);
    }
  }
  return lines.join("\n");
}
function createWeChatAdapter(config) {
  return {
    id: config.path,
    channelType: "wechat",
    path: config.path,
    capabilities: config.capabilities,
    async sendCard(card, recipient) {
      await config.sendText(recipient, renderWeChatText(card, { approvalBaseUrl: config.approvalBaseUrl }));
      return { delivered: true };
    }
  };
}
function createTencentOfficialAdapter(options) {
  const adapter = createWeChatAdapter({
    path: "wechat/tencent-official",
    capabilities: {
      login: "qr",
      directMessage: true,
      media: options.transport.sendMedia !== void 0,
      freeContact: false,
      compliance: "personal-experimental"
    },
    sendText: options.transport.sendText.bind(options.transport),
    approvalBaseUrl: options.approvalBaseUrl
  });
  return {
    ...adapter,
    login: () => options.transport.qrLogin()
  };
}
function createWeComSmartBotAdapter(options) {
  const adapter = createWeChatAdapter({
    path: "wechat/wecom-smart-bot",
    capabilities: {
      login: "corp",
      directMessage: true,
      media: false,
      freeContact: false,
      compliance: "official"
    },
    sendText: options.transport.sendText.bind(options.transport),
    approvalBaseUrl: options.approvalBaseUrl
  });
  return {
    ...adapter,
    verifyCallback: (rawBody, msgSignature, timestamp, nonce) => options.transport.verifyCallback(rawBody, msgSignature, timestamp, nonce)
  };
}
function createWeChatCsAdapter(options) {
  const adapter = createWeChatAdapter({
    path: "wechat/wechat-cs",
    capabilities: {
      login: "service-account",
      directMessage: true,
      media: false,
      freeContact: true,
      compliance: "official-production"
    },
    sendText: options.transport.sendText.bind(options.transport),
    approvalBaseUrl: options.approvalBaseUrl
  });
  return {
    ...adapter,
    syncMessages: (cursor) => options.transport.syncMessages(cursor)
  };
}
function createWeChatAdapterRegistry() {
  const factories = /* @__PURE__ */ new Map();
  return {
    register(path, factory) {
      factories.set(path, factory);
    },
    create(path, deps) {
      const factory = factories.get(path);
      if (factory === void 0) {
        throw new Error(`[channels] \u672A\u77E5\u5FAE\u4FE1\u8DEF\u5F84: ${path}(\u5DF2\u77E5: ${[...factories.keys()].join(", ")})`);
      }
      return factory(deps);
    },
    knownPaths() {
      return [...factories.keys()];
    }
  };
}
function createDefaultWeChatRegistry(options) {
  const registry = createWeChatAdapterRegistry();
  if (options.tencentOfficial !== void 0) {
    const transport = options.tencentOfficial.transport;
    registry.register("wechat/tencent-official", ({ approvalBaseUrl }) => createTencentOfficialAdapter({ transport, approvalBaseUrl }));
  }
  if (options.wecomSmartBot !== void 0) {
    const transport = options.wecomSmartBot.transport;
    registry.register("wechat/wecom-smart-bot", ({ approvalBaseUrl }) => createWeComSmartBotAdapter({ transport, approvalBaseUrl }));
  }
  if (options.wechatCs !== void 0) {
    const transport = options.wechatCs.transport;
    registry.register("wechat/wechat-cs", ({ approvalBaseUrl }) => createWeChatCsAdapter({ transport, approvalBaseUrl }));
  }
  return registry;
}
export {
  WECHAT_PATHS,
  createDefaultWeChatRegistry,
  createTencentOfficialAdapter,
  createWeChatAdapterRegistry,
  createWeChatCsAdapter,
  createWeComSmartBotAdapter,
  renderWeChatText
};
