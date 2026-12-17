import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
class DailyFileAuditSink {
  label;
  dir;
  #prefix;
  #dirReady;
  constructor(dir, prefix = "audit-", label = "file-daily") {
    this.dir = dir;
    this.#prefix = prefix;
    this.label = label;
  }
  /** 一条记录应落的文件路径(at 缺席按当前 UTC 日)。 */
  filePathFor(at) {
    const iso = at ?? (/* @__PURE__ */ new Date()).toISOString();
    const day = iso.slice(0, 10).replaceAll("-", "");
    return join(this.dir, `${this.#prefix}${day}.jsonl`);
  }
  async write(record) {
    await this.#ensureDir();
    await appendFile(this.filePathFor(record.at), `${JSON.stringify(record)}
`, "utf8");
  }
  /** flush = 目录屏障(AuditProjector.flush 会调用;appendFile 本身逐条落盘,无缓冲层)。 */
  async flush() {
    await this.#ensureDir();
  }
  #ensureDir() {
    this.#dirReady ??= mkdir(this.dir, { recursive: true }).then(() => void 0);
    return this.#dirReady;
  }
}
export {
  DailyFileAuditSink
};
