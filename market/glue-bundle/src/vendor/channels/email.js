import { cardApprovalPayload, validateOutboundCard } from "./cards.js";
function createEmailChannelAdapter(options) {
  const adapter = {
    id: "email/imap-smtp",
    channelType: "email",
    async pollInbound() {
      const unseen = await options.imap.fetchUnseen();
      const messages = [];
      for (const mail of unseen) {
        messages.push({
          channelType: "email",
          channelUserId: mail.from,
          text: mail.subject.length > 0 ? `${mail.subject}
${mail.textBody}` : mail.textBody,
          messageId: mail.messageId,
          occurredAt: mail.receivedAt
        });
        await options.imap.markSeen(mail.messageId);
      }
      return messages;
    },
    async smtpSend(mail) {
      const result = await options.smtp.sendMail(mail);
      return { delivered: true, ...result.messageId !== void 0 && { messageId: result.messageId } };
    },
    async sendCard(card, recipient) {
      const mail = buildCardEmail(card, { from: options.fromAddress, to: recipient });
      return adapter.smtpSend(mail);
    }
  };
  return adapter;
}
function approvalLink(baseUrl, token) {
  return `${baseUrl.replace(/\/$/, "")}/approval/${token}`;
}
function buildApprovalEmail(card, options) {
  validateOutboundCard(card);
  const approval = cardApprovalPayload(card);
  if (approval === void 0) throw new Error("[channels] \u975E\u5BA1\u6279\u5361\u7247\u8D70 buildApprovalEmail");
  const lines = [card.body, "", "\u2014\u2014 \u5BA1\u6279\u64CD\u4F5C(\u94FE\u63A5\u5355\u6B21\u6709\u6548,\u8FC7\u671F\u4F5C\u5E9F)\u2014\u2014"];
  const htmlParts = [`<p>${escapeHtml(card.body)}</p>`, "<hr>", "<p>\u5BA1\u6279\u64CD\u4F5C(\u94FE\u63A5\u5355\u6B21\u6709\u6548,\u8FC7\u671F\u4F5C\u5E9F):</p><ul>"];
  for (const action of approval.actions) {
    const url = action.url ?? approvalLink(options.approvalBaseUrl, action.token);
    lines.push(`- ${action.label}: ${url}`);
    htmlParts.push(`<li><a href="${url}">${escapeHtml(action.label)}</a></li>`);
  }
  htmlParts.push("</ul>");
  return {
    from: options.from,
    to: options.to,
    subject: `[\u5BA1\u6279] ${card.title}`,
    text: lines.join("\n"),
    html: htmlParts.join("")
  };
}
function buildCardEmail(card, route) {
  validateOutboundCard(card);
  const approval = cardApprovalPayload(card);
  if (approval === void 0) {
    return { from: route.from, to: route.to, subject: card.title, text: card.body };
  }
  const lines = [card.body];
  for (const action of approval.actions) {
    const url = action.url;
    lines.push(`- ${action.label}${url === void 0 ? "" : `: ${url}`}`);
  }
  return { from: route.from, to: route.to, subject: `[${card.kind}] ${card.title}`, text: lines.join("\n") };
}
const APPROVAL_LINK_PATTERN = /\/approval\/([A-Za-z0-9_-]{16,})/g;
function parseEmailApproval(mail) {
  const haystacks = [mail.textBody, mail.htmlBody ?? ""];
  for (const haystack of haystacks) {
    for (const match of haystack.matchAll(APPROVAL_LINK_PATTERN)) {
      const token = match[1];
      if (token !== void 0) return { kind: "token", token };
    }
  }
  return { kind: "none" };
}
const FREE_TEXT_CONSENT_PATTERN = /(同意|批准|approv(e|ed)|allow)/i;
function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
export {
  FREE_TEXT_CONSENT_PATTERN,
  approvalLink,
  buildApprovalEmail,
  createEmailChannelAdapter,
  parseEmailApproval
};
