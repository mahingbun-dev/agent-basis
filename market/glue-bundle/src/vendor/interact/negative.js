const DEFAULT_BUFFER_LIMIT = 1e3;
class ApprovalSignalBus {
  now;
  bufferLimit;
  listeners = /* @__PURE__ */ new Set();
  buffer = [];
  constructor(options = {}) {
    this.now = options.now ?? Date.now;
    this.bufferLimit = options.bufferLimit ?? DEFAULT_BUFFER_LIMIT;
  }
  /** 发布一条负信号:写环形缓冲并同步扇出给全部监听器(监听器抛错被隔离)。 */
  publish(kind, meta) {
    const signal = {
      kind,
      toolName: meta.toolName,
      grade: meta.grade,
      ...meta.ruleId !== void 0 && { ruleId: meta.ruleId },
      ...meta.turnId !== void 0 && { turnId: meta.turnId },
      ...meta.agentId !== void 0 && { agentId: meta.agentId },
      ...meta.reason !== void 0 && { reason: meta.reason },
      time: meta.time ?? this.now()
    };
    this.buffer.push(signal);
    if (this.buffer.length > this.bufferLimit) {
      this.buffer = this.buffer.slice(this.buffer.length - this.bufferLimit);
    }
    for (const listener of this.listeners) {
      try {
        listener(signal);
      } catch {
      }
    }
    return signal;
  }
  /**
   * 把 DSH approval 结局翻译为负信号:仅 'rejected' 发布;
   * 'allowed-once'/'cancelled'/'unavailable' 不是用户否定,返回 undefined 不发布。
   */
  recordOutcome(outcome, meta) {
    if (outcome !== "rejected") return void 0;
    return this.publish("rejected", meta);
  }
  /** R2 动作产出被用户改写(隐含差评):发布 'modified'。 */
  recordModification(meta) {
    return this.publish("modified", meta);
  }
  /** 订阅;返回退订函数。 */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** 最近信号快照(新的在后;limit 截尾)。 */
  recent(limit) {
    return limit === void 0 ? [...this.buffer] : this.buffer.slice(Math.max(0, this.buffer.length - limit));
  }
  /** 已缓冲信号数。 */
  get count() {
    return this.buffer.length;
  }
  /** 清空缓冲快照(已发布的信号对各订阅者的即时投递不回收);dispose 时释放实例态。 */
  clear() {
    this.buffer = [];
  }
}
export {
  ApprovalSignalBus
};
