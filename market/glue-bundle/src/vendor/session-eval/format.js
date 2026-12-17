function formatInt(value) {
  const rounded = Math.round(value);
  return `${rounded < 0 ? "-" : ""}${Math.abs(rounded).toLocaleString("zh-CN")}`;
}
function formatPercent(percentValue) {
  return `${percentValue.toFixed(1)}%`;
}
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "\u2014";
  if (ms < 6e4) return `${(ms / 1e3).toFixed(1)} \u79D2`;
  const minutes = Math.floor(ms / 6e4);
  const seconds = Math.round(ms % 6e4 / 1e3);
  return `${minutes} \u5206 ${String(seconds).padStart(2, "0")} \u79D2`;
}
function formatCost(usd) {
  if (!Number.isFinite(usd) || usd < 0) return "\u2014";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(6)}`;
}
function formatClock(epochMs) {
  const date = new Date(epochMs);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
export {
  formatClock,
  formatCost,
  formatDuration,
  formatInt,
  formatPercent
};
