class ChannelsCardError extends Error {
  constructor(message) {
    super(`[channels] ${message}`);
  }
}
function approvalUrl(base, token) {
  if (base === void 0) return void 0;
  return `${base.replace(/\/$/, "")}/approval/${token}`;
}
function buildApprovalCard(input) {
  if (input.approvalRequestId.length === 0) throw new ChannelsCardError("approvalRequestId \u4E0D\u80FD\u4E3A\u7A7A");
  const decisions = new Set(input.actions.map((action) => action.decision));
  if (!decisions.has("approve") || !decisions.has("reject")) {
    throw new ChannelsCardError("\u5BA1\u6279\u5361\u7247\u5FC5\u987B\u540C\u65F6\u63D0\u4F9B approve \u4E0E reject \u52A8\u4F5C");
  }
  const tokens = input.actions.map((action) => action.token);
  if (new Set(tokens).size !== tokens.length) throw new ChannelsCardError("\u52A8\u4F5C\u4EE4\u724C\u5FC5\u987B\u552F\u4E00");
  if (tokens.some((token) => token.length === 0)) throw new ChannelsCardError("\u52A8\u4F5C\u4EE4\u724C\u4E0D\u80FD\u4E3A\u7A7A");
  const payload = {
    approvalRequestId: input.approvalRequestId,
    channel: input.channel,
    actions: input.actions.map((action) => {
      const url = approvalUrl(input.approvalBaseUrl, action.token);
      return {
        label: action.label,
        decision: action.decision,
        token: action.token,
        ...url !== void 0 && { url }
      };
    })
  };
  return {
    kind: "approval",
    title: input.title,
    body: input.body,
    approval: payload,
    ...input.metadata !== void 0 && { metadata: input.metadata }
  };
}
function validateOutboundCard(card) {
  if (card.title.length === 0) throw new ChannelsCardError("\u5361\u7247\u6807\u9898\u4E0D\u80FD\u4E3A\u7A7A");
  if (card.kind !== "approval") return;
  const approval = card.approval;
  if (approval === void 0) throw new ChannelsCardError("\u5BA1\u6279\u5361\u7247\u7F3A\u5C11\u5BA1\u6279\u52A8\u4F5C\u8F7D\u8377");
  if (approval.approvalRequestId.length === 0) throw new ChannelsCardError("\u5BA1\u6279\u8F7D\u8377\u7F3A approvalRequestId");
  const decisions = new Set(approval.actions.map((action) => action.decision));
  if (!decisions.has("approve") || !decisions.has("reject")) {
    throw new ChannelsCardError("\u5BA1\u6279\u8F7D\u8377\u5FC5\u987B\u540C\u65F6\u542B approve \u4E0E reject \u52A8\u4F5C");
  }
}
function cardApprovalPayload(card) {
  validateOutboundCard(card);
  return card.approval;
}
function renderFeishuCard(card) {
  validateOutboundCard(card);
  const approval = card.approval;
  const elements = [
    { tag: "div", text: { tag: "lark_md", content: card.body } }
  ];
  if (approval !== void 0) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "action",
      actions: approval.actions.map((action) => ({
        tag: "button",
        text: { tag: "plain_text", content: action.label },
        type: action.decision === "approve" ? "primary" : "danger",
        value: { dshApproval: approval, dshAction: action.decision }
      }))
    });
  }
  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: card.kind === "approval" ? "orange" : "blue",
        title: { tag: "plain_text", content: card.title }
      },
      elements
    }
  };
}
function renderDingTalkCard(card, options) {
  validateOutboundCard(card);
  if (options.approvalBaseUrl.length === 0) throw new ChannelsCardError("approvalBaseUrl \u4E0D\u80FD\u4E3A\u7A7A");
  const approval = card.approval;
  const btns = [];
  if (approval !== void 0) {
    for (const action of approval.actions) {
      const url = action.url ?? approvalUrl(options.approvalBaseUrl, action.token);
      if (url === void 0) throw new ChannelsCardError("\u9489\u9489\u5BA1\u6279\u52A8\u4F5C\u5FC5\u987B\u6709 URL(approvalBaseUrl)");
      btns.push({ title: action.label, actionURL: url });
    }
  }
  if (btns.length === 0) btns.push({ title: "\u67E5\u770B\u8BE6\u60C5", actionURL: options.approvalBaseUrl });
  return {
    msgtype: "actionCard",
    actionCard: {
      title: card.title,
      text: `### ${card.title}

${card.body}`,
      btnOrientation: "0",
      btns
    }
  };
}
function createOfflineCardTransport() {
  const sent = [];
  const transport = (payload, recipient) => {
    sent.push({ payload, recipient });
    return Promise.resolve();
  };
  return Object.assign(transport, { sent });
}
function createFeishuChannelAdapter(options) {
  return {
    id: "feishu/card",
    channelType: "feishu",
    async sendCard(card, recipient) {
      const payload = renderFeishuCard(card);
      await options.transport(payload, recipient);
      return { delivered: true };
    }
  };
}
function createDingTalkChannelAdapter(options) {
  return {
    id: "dingtalk/card",
    channelType: "dingtalk",
    async sendCard(card, recipient) {
      const payload = renderDingTalkCard(card, { approvalBaseUrl: options.approvalBaseUrl });
      await options.transport(payload, recipient);
      return { delivered: true };
    }
  };
}
const REPORT_STATE_LINES = {
  progress: "\u8FDB\u884C\u4E2D:\u5DE5\u4F5C\u5728\u8FDB\u884C",
  waiting: "\u7B49\u5F85\u4E2D:worker \u5728\u7B49\u4E00\u6761\u6D88\u606F",
  ready: "\u5C31\u7EEA:\u7ED3\u679C\u5DF2\u5C31\u7EEA",
  blocked: "\u53D7\u963B:\u9700\u8981\u4EBA\u884C\u52A8\u624D\u80FD\u89E3\u9501",
  failed: "\u5931\u8D25:\u9700\u8981\u4EBA\u884C\u52A8\u624D\u80FD\u6062\u590D",
  dropped: "\u5DF2\u653E\u5F03:\u65E0\u4E8B\u53EF\u505A"
};
function renderReportLines(state, summary) {
  const lines = [REPORT_STATE_LINES[state]];
  if (summary.length > 0) lines.push(`\u6458\u8981:${summary}`);
  return lines.join("\n");
}
class ChannelsDeliveryError extends Error {
  failureKind;
  constructor(message, failureKind) {
    super(`[channels] ${message}`);
    this.failureKind = failureKind;
  }
}
function classifyDeliveryFailure(error) {
  if (error instanceof ChannelsDeliveryError) return error.failureKind;
  return "transient";
}
function buildReplyCard(input) {
  if (input.report !== void 0 && (input.report.state === "progress" || input.report.state === "waiting")) {
    return void 0;
  }
  if (input.purpose === "attention") {
    if (input.approval === void 0) {
      throw new ChannelsCardError("attention \u56DE\u6267\u5FC5\u987B\u643A\u5E26\u5BA1\u6279\u8F7D\u8377\u8F93\u5165(approve/reject \u5404\u4E00\u679A\u4EE4\u724C)");
    }
    const card2 = buildApprovalCard(input.approval);
    validateOutboundCard(card2);
    return card2;
  }
  const body = input.report !== void 0 ? renderReportLines(input.report.state, input.report.summary) : input.body ?? "";
  const card = {
    kind: "delivery",
    title: input.title,
    body,
    ...input.report !== void 0 && { metadata: { reportState: input.report.state } }
  };
  validateOutboundCard(card);
  return card;
}
export {
  ChannelsCardError,
  ChannelsDeliveryError,
  buildApprovalCard,
  buildReplyCard,
  cardApprovalPayload,
  classifyDeliveryFailure,
  createDingTalkChannelAdapter,
  createFeishuChannelAdapter,
  createOfflineCardTransport,
  renderDingTalkCard,
  renderFeishuCard,
  renderReportLines,
  validateOutboundCard
};
