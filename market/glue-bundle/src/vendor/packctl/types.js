function error(code, path, message) {
  return { code, severity: "error", path, message };
}
function warning(code, path, message) {
  return { code, severity: "warning", path, message };
}
function hasErrors(findings) {
  return findings.some((f) => f.severity === "error");
}
function scopeOf(packName) {
  const match = /^@([a-z0-9][a-z0-9-.]*)\/[a-z0-9][a-z0-9-.]*$/.exec(packName);
  return match?.[1];
}
export {
  error,
  hasErrors,
  scopeOf,
  warning
};
