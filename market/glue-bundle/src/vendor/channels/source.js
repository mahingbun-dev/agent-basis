import { isoTime, key } from "./trigger.js";
function threadRefFromKey(stored, fallbackSource) {
  const separator = stored.indexOf(":");
  if (separator <= 0 || separator === stored.length - 1) return { source: fallbackSource, id: stored };
  return { source: stored.slice(0, separator), id: stored.slice(separator + 1) };
}
function applyLifecycleForwards(forwards, sink) {
  for (const forward of forwards) {
    if (forward.type === "bindThread") sink.bindThread(forward.ticketId, forward.threadKey, forward.own);
    else sink.threadClosed(forward.threadKey, forward.outcome, forward.at);
  }
}
const webhookSourceKind = {
  id: "webhook",
  channelType: "webhook",
  normalizeMessage(message, binding) {
    const source = message.channelType;
    const threadRef = binding?.threadKey !== void 0 ? threadRefFromKey(binding.threadKey, source) : { source, id: message.channelUserId };
    return {
      id: key("channels/webhook", source, message.channelUserId, message.messageId ?? "", message.text),
      source,
      threads: [threadRef],
      actor: { source, id: message.channelUserId },
      human: true,
      at: isoTime(message.occurredAt ?? (/* @__PURE__ */ new Date()).toISOString()),
      text: message.text,
      ...binding?.threadKey !== void 0 && {
        channel: { source, thread: binding.threadKey, address: { channelUserId: message.channelUserId } }
      },
      meta: {
        ...message.messageId !== void 0 && { messageId: message.messageId },
        ...message.occurredAt !== void 0 && { occurredAt: message.occurredAt }
      }
    };
  }
};
const asString = (value) => typeof value === "string" && value.length > 0 ? value : void 0;
const asNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
const asBoolean = (value) => typeof value === "boolean" ? value : void 0;
const githubPrSourceKind = {
  id: "github-pr",
  channelType: "webhook",
  lifecycleEvents(event) {
    const action = asString(event.action);
    const pullRequest = event.pull_request;
    const number = typeof pullRequest === "object" && pullRequest !== null ? asNumber(pullRequest.number) : void 0;
    if (number === void 0) return [];
    const threadKey = `github:pr-${number}`;
    if (action === "opened") {
      const ticketId = asString(event.ticket_id);
      if (ticketId === void 0) return [];
      return [{ type: "bindThread", ticketId, threadKey, own: true }];
    }
    if (action === "closed") {
      const detail = typeof pullRequest === "object" && pullRequest !== null ? pullRequest : {};
      const merged = asBoolean(detail.merged) ?? false;
      return [{
        type: "threadClosed",
        threadKey,
        outcome: merged ? "merged" : "closed",
        at: (merged ? asString(detail.merged_at) : asString(detail.closed_at)) ?? (/* @__PURE__ */ new Date()).toISOString()
      }];
    }
    return [];
  },
  normalizeMessage() {
    throw new Error("[channels] github-pr \u6E90\u4E0D\u627F\u8F7D message \u5F52\u4E00\u5316(\u4EC5\u751F\u547D\u5468\u671F\u94A9\u5B50)");
  }
};
function createSourceRegistry(initialKinds = []) {
  const kinds = /* @__PURE__ */ new Map();
  for (const kind of initialKinds) register(kind);
  function register(kind) {
    if (kind.id.length === 0) throw new Error("[channels] source kind id \u4E0D\u80FD\u4E3A\u7A7A");
    const existing = kinds.get(kind.id);
    if (existing !== void 0 && existing !== kind) {
      throw new Error(`[channels] Source kind ID \u51B2\u7A81: ${kind.id}`);
    }
    kinds.set(kind.id, kind);
  }
  return {
    register,
    get(id) {
      return kinds.get(id);
    },
    list() {
      return [...kinds.values()].map((kind) => ({ id: kind.id, channelType: kind.channelType }));
    },
    deliverMessage(kindId, message, binding, sink) {
      const kind = kinds.get(kindId);
      if (kind === void 0) throw new Error(`[channels] \u672A\u6CE8\u518C\u7684 Source kind: ${kindId}`);
      const trigger = kind.normalizeMessage(message, binding);
      return sink.receive(trigger);
    },
    deliverLifecycle(kindId, event, sink) {
      const kind = kinds.get(kindId);
      if (kind === void 0) throw new Error(`[channels] \u672A\u6CE8\u518C\u7684 Source kind: ${kindId}`);
      const forwards = kind.lifecycleEvents?.(event) ?? [];
      applyLifecycleForwards(forwards, sink);
      return forwards;
    }
  };
}
export {
  applyLifecycleForwards,
  createSourceRegistry,
  githubPrSourceKind,
  threadRefFromKey,
  webhookSourceKind
};
