const SIGNAL_KINDS = [
  "feedback_low",
  "approval_modified",
  "approval_rejected",
  "eval_fail",
  "drift",
  "audit_scan"
];
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export {
  SIGNAL_KINDS,
  isRecord
};
