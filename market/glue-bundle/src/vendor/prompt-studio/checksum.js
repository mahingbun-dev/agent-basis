import { createHash } from "node:crypto";
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}
export {
  byteLength,
  sha256Hex
};
