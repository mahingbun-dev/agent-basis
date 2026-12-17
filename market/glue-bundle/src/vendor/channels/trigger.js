import { createHash } from "node:crypto";
const threadKey = (ref) => `${ref.source}:${ref.id}`;
function isoTime(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : value;
}
function key(...values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}
export {
  isoTime,
  key,
  threadKey
};
