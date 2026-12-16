import { buildApprovalCard as buildOutboundApprovalCard, validateOutboundCard } from "../channels/index.js";
import { cardToQuestionItems } from "./card.js";
import { InteractConfigError } from "./errors.js";
function approvalQuestionId(card) {
  return `approve:${card.matchedRule.ruleId}`;
}
function confirmGate(card, answers, now, issuedAt = now) {
  const mainId = approvalQuestionId(card);
  const mainAnswer = answers[mainId];
  const confirmAnswer = card.r3?.doubleConfirm === true ? answers[`${mainId}:confirm`] : void 0;
  if (mainAnswer === "reject" || confirmAnswer === "reject") return "reject";
  if (mainAnswer !== "approve") return "await-cooling";
  if (card.r3?.doubleConfirm === true && confirmAnswer !== "approve") return "await-cooling";
  const coolingMs = (card.r3?.coolingPeriodSec ?? 0) * 1e3;
  if (now - issuedAt < coolingMs) return "await-cooling";
  return "allow-once";
}
class EscalationRuntime {
  tokens;
  sendCard;
  channel;
  approvalBaseUrl;
  resolveRecipient;
  approveLabel;
  rejectLabel;
  now;
  inFlight = /* @__PURE__ */ new Set();
  records = /* @__PURE__ */ new Map();
  suspendedListeners = /* @__PURE__ */ new Set();
  constructor(options) {
    if (options.channel === "") throw new InteractConfigError("escalation channel(\u9002\u914D\u5668 ID)\u4E0D\u80FD\u4E3A\u7A7A");
    this.tokens = options.tokens;
    this.sendCard = options.sendCard;
    this.channel = options.channel;
    this.approvalBaseUrl = options.approvalBaseUrl;
    this.resolveRecipient = options.resolveRecipient ?? ((target) => target);
    this.approveLabel = options.approveLabel ?? "\u5141\u8BB8\u6267\u884C\u4E00\u6B21";
    this.rejectLabel = options.rejectLabel ?? "\u62D2\u7EDD";
    this.now = options.now ?? Date.now;
  }
  /** 在途升级的 approvalRequestId 快照(升级不并发纪律的观测面)。 */
  get pendingEscalations() {
    return [...this.inFlight];
  }
  /**
   * E4 出站升级:按 card.r3.escalateTo(hitl 解析产物经 card.ts:177 透传)或调用方注入的
   * targets 出站;同一 approvalRequestId 二次调用被去重(升级不并发,恰一条在途出站问询)。
   * 出站卡=channels 审批卡:双令牌载荷强制装配,Attention 单问(只带主问)。
   */
  async escalate(card, targets, context) {
    const { approvalRequestId, sessionId } = context;
    if (approvalRequestId === "" || sessionId === "") {
      throw new InteractConfigError("escalate \u9700\u8981 approvalRequestId \u4E0E sessionId(\u4EE4\u724C\u7ED1\u5B9A)");
    }
    if (this.inFlight.has(approvalRequestId)) {
      return { status: "duplicate", approvalRequestId, recipients: [] };
    }
    const effectiveTargets = targets.length > 0 ? targets : card.r3?.escalateTo ?? [];
    const recipients = [];
    for (const target of effectiveTargets) {
      const recipient = this.resolveRecipient(target);
      if (recipient !== void 0 && recipient !== "" && !recipients.includes(recipient)) {
        recipients.push(recipient);
      }
    }
    if (recipients.length === 0) {
      return { status: "no-recipients", approvalRequestId, recipients: [] };
    }
    const pair = this.tokens.issuePair({ approvalRequestId, sessionId });
    const mainQuestion = cardToQuestionItems(card)[0];
    if (mainQuestion === void 0) {
      throw new InteractConfigError("\u5BA1\u6279\u5361\u7247\u6E32\u67D3\u4E0D\u51FA\u4E3B\u95EE(cardToQuestionItems \u8FD4\u56DE\u7A7A)");
    }
    const outbound = buildOutboundApprovalCard({
      approvalRequestId,
      channel: this.channel,
      title: mainQuestion.question,
      body: card.renderedDetail,
      actions: [
        { label: this.approveLabel, decision: "approve", token: pair.approve.token },
        { label: this.rejectLabel, decision: "reject", token: pair.reject.token }
      ],
      ...this.approvalBaseUrl !== void 0 && { approvalBaseUrl: this.approvalBaseUrl },
      metadata: { ruleId: card.matchedRule.ruleId, grade: card.matchedRule.grade }
    });
    validateOutboundCard(outbound);
    for (const recipient of recipients) {
      await this.sendCard(outbound, recipient);
    }
    this.inFlight.add(approvalRequestId);
    this.records.set(approvalRequestId, { card, issuedAt: pair.approve.issuedAt, answers: /* @__PURE__ */ new Map() });
    return { status: "escalated", approvalRequestId, recipients, card: outbound };
  }
  /**
   * 应答回收(webhook /approval/:token 令牌点击路径的接线半边):兑付令牌→一渠道应答即
   * revokeAll 作废余票(防迟点再点复活已结束的审批,token.ts:169-173)→清理在途登记;
   * 有在途卡时渠道点击记为主问应答并过 E5 复核门(doubleConfirm 卡仍待第二问则 await-cooling)。
   */
  settleWithToken(token) {
    const redemption = this.tokens.redeem(token);
    if (!redemption.ok) return { redemption };
    this.tokens.revokeAll(redemption.approvalRequestId);
    this.inFlight.delete(redemption.approvalRequestId);
    const record = this.records.get(redemption.approvalRequestId);
    if (record === void 0) return { redemption };
    record.answers.set(approvalQuestionId(record.card), redemption.decision);
    return {
      redemption,
      gate: confirmGate(record.card, Object.fromEntries(record.answers), this.now(), record.issuedAt)
    };
  }
  /**
   * E6 on_no_answer 分派:按规则策略(全局缺省两级归一已在 hitl.ts 解析期完成)分派
   * unavailable 终局——suspend 只发 onSuspended 事件(恰一次,无 denied/无负信号);
   * escalate 转 E4 出站(升级行为与去重纪律继承);fail 以 denied 收场(reasons 引用
   * 规则 id,对齐内核 fail-closed 方向;不发布负信号)。
   */
  async dispatchNoAnswer(input) {
    const { rule, approvalRequestId } = input;
    const action = resolveNoAnswerAction(rule, input.outcome);
    if (action === "suspended") {
      this.emitSuspended({
        kind: "on-suspended",
        approvalRequestId,
        ruleId: rule.id,
        grade: rule.grade,
        time: this.now()
      });
      return { action, ruleId: rule.id };
    }
    if (action === "escalated") {
      if (input.card === void 0 || input.sessionId === void 0) {
        throw new InteractConfigError(`\u89C4\u5219 ${rule.id} on_no_answer=escalate \u5206\u6D3E\u9700\u8981 card \u4E0E sessionId`);
      }
      const escalation = await this.escalate(input.card, input.targets ?? [], {
        approvalRequestId,
        sessionId: input.sessionId
      });
      return { action, ruleId: rule.id, escalation };
    }
    return {
      action,
      ruleId: rule.id,
      denied: { reasons: [`on_no_answer=fail(hitl \u89C4\u5219 ${rule.id}):\u65E0\u4EBA\u5E94\u7B54,\u4EE5 denied \u6536\u573A`] }
    };
  }
  /** 订阅 onSuspended 事件(挂起登记归口=tasks/组合层,39 §9-4);返回退订函数。 */
  onSuspended(listener) {
    this.suspendedListeners.add(listener);
    return () => {
      this.suspendedListeners.delete(listener);
    };
  }
  /** 配逆:清在途登记与应答记录(显式清理;不触碰注入的令牌服务,其生命周期归提供方)。 */
  dispose() {
    this.inFlight.clear();
    this.records.clear();
    this.suspendedListeners.clear();
  }
  /** 发布 onSuspended 事件(监听器抛错被隔离,负信号总线同构 negative.ts:96-99)。 */
  emitSuspended(event) {
    for (const listener of this.suspendedListeners) {
      try {
        listener(event);
      } catch {
      }
    }
  }
}
function createEscalationRuntime(options) {
  return new EscalationRuntime(options);
}
function resolveNoAnswerAction(rule, _outcome) {
  return NO_ANSWER_ACTIONS[rule.onNoAnswer];
}
const NO_ANSWER_ACTIONS = {
  suspend: "suspended",
  escalate: "escalated",
  fail: "failed"
};
export {
  EscalationRuntime,
  NO_ANSWER_ACTIONS,
  confirmGate,
  createEscalationRuntime,
  resolveNoAnswerAction
};
