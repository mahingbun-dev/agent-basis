class InteractConfigError extends Error {
  /** 逐条列出的问题描述(供日志/审批卡片展示)。 */
  issues;
  constructor(message, issues = []) {
    super(issues.length > 0 ? `${message}(${issues.length} \u5904\u95EE\u9898:${issues.join("; ")})` : message);
    this.name = "InteractConfigError";
    this.issues = issues;
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export {
  InteractConfigError,
  isRecord
};
