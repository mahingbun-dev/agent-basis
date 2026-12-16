import { copyFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { byteLength } from "./checksum.js";
const PRESET_ROW_ID = "preset-standard";
const nodePersonaPatchIo = {
  readFile: (path) => readFile(path, "utf8"),
  atomicWrite: async (path, data) => {
    const tmp = join(dirname(path), `.${Math.random().toString(36).slice(2, 10)}.tmp`);
    try {
      const handle = await open(tmp, "wx", 384);
      try {
        await handle.writeFile(data, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  },
  copyFile: (from, to) => copyFile(from, to),
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  rm: (path) => rm(path, { force: true }),
  mtimeMs: async (path) => {
    try {
      return (await stat(path)).mtimeMs;
    } catch {
      return null;
    }
  }
};
function yamlDoubleQuoted(text) {
  const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return `"${escaped}"`;
}
function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const body = trimmed.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i += 1) {
      const char = body[i];
      if (char !== "\\") {
        out += char;
        continue;
      }
      const next = body[i + 1];
      i += 1;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "	";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "x": {
          const hex = body.slice(i + 1, i + 3);
          if (hex.length !== 2) return void 0;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
          break;
        }
        case "u": {
          const hex = body.slice(i + 1, i + 5);
          if (hex.length !== 4) return void 0;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          return void 0;
      }
    }
    return out;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[|>][-+]?[0-9]*$/.test(trimmed)) return void 0;
  return trimmed === "" ? "" : trimmed;
}
function locatePrefixLine(lines) {
  const rowStart = lines.findIndex((line) => /^- id: preset-standard\s*$/.test(line));
  if (rowStart < 0) {
    throw new Error(`patch \u5C42\u65E0 ${PRESET_ROW_ID} \u884C(Web \u7EC4\u5408 persona \u843D\u70B9\u7F3A\u5931;SDK \u6863\u65E0\u6B64\u884C,\u4E0D\u9002\u7528\u672C\u5199\u56DE\u8DEF\u5F84)`);
  }
  let rowEnd = lines.length;
  for (let i = rowStart + 1; i < lines.length; i += 1) {
    if (/^- id: \S/.test(lines[i])) {
      rowEnd = i;
      break;
    }
  }
  const matches = [];
  for (let i = rowStart; i < rowEnd; i += 1) {
    const line = lines[i];
    const match = /^(\s*)prefix: (.*)$/.exec(line);
    if (match !== null) {
      matches.push({ index: i, indent: match[1] ?? "", value: match[2] ?? "" });
    }
  }
  if (matches.length !== 1) {
    throw new Error(`preset-standard \u884C\u5185 prefix: \u884C\u6570\u671F\u671B 1,\u5B9E\u9645 ${matches.length}(fail-closed,\u62D2\u7EDD\u6539\u5199)`);
  }
  return matches[0];
}
function buildNextPatchText(original, persona) {
  const lines = original.split("\n");
  const prefix = locatePrefixLine(lines);
  const next = [...lines];
  next[prefix.index] = `${prefix.indent}prefix: ${yamlDoubleQuoted(persona)}`;
  return next.join("\n");
}
function selfCheckNextPatchText(original, next, persona) {
  const originalLines = original.split("\n");
  const nextLines = next.split("\n");
  if (nextLines.length !== originalLines.length) {
    throw new Error(`patch \u81EA\u68C0\u5931\u8D25:\u884C\u6570\u53D8\u4E86(\u671F\u671B ${originalLines.length},\u5B9E\u9645 ${nextLines.length})`);
  }
  const prefix = locatePrefixLine(nextLines);
  const unquoted = unquoteYamlScalar(prefix.value);
  if (unquoted !== persona) {
    throw new Error("patch \u81EA\u68C0\u5931\u8D25:\u65B0 prefix \u884C\u53CD\u5F15\u7ED3\u679C\u4E0E\u76EE\u6807 persona \u4E0D\u4E00\u81F4(YAML \u8F6C\u4E49\u6709\u635F)");
  }
  const before = locatePrefixLine(originalLines);
  const changed = [];
  for (let i = 0; i < nextLines.length; i += 1) {
    if (nextLines[i] !== originalLines[i]) changed.push(i);
  }
  if (changed.length !== 1 || changed[0] !== prefix.index || before.index !== prefix.index) {
    throw new Error(`patch \u81EA\u68C0\u5931\u8D25:\u53D8\u66F4\u884C\u6570\u671F\u671B 1(prefix \u884C),\u5B9E\u9645 ${changed.length}`);
  }
}
class PersonaPatchFile {
  #path;
  #io;
  /** 单写者链(patch 是整文件语义,并发写必须串行)。 */
  #chain = Promise.resolve();
  constructor(path, options = {}) {
    this.#path = path;
    this.#io = options.io ?? nodePersonaPatchIo;
  }
  /** patch 文件绝对路径。 */
  get path() {
    return this.#path;
  }
  /** 读当前 persona 态(容错:任何失败都变成 available=false + error,不抛)。 */
  async read() {
    const mtime = await this.#io.mtimeMs(this.#path);
    const updatedAt = mtime !== null ? new Date(mtime).toISOString() : null;
    let original;
    try {
      original = await this.#io.readFile(this.#path);
    } catch (error) {
      return {
        available: false,
        text: "",
        bytes: 0,
        patchPath: this.#path,
        updatedAt,
        error: `patch \u5C42\u4E0D\u53EF\u8BFB:${error instanceof Error ? error.message : String(error)}`
      };
    }
    try {
      const prefix = locatePrefixLine(original.split("\n"));
      const text = unquoteYamlScalar(prefix.value);
      if (text === void 0) {
        return {
          available: false,
          text: "",
          bytes: 0,
          patchPath: this.#path,
          updatedAt,
          error: "prefix: \u884C\u662F\u5757\u6807\u91CF\u6216\u4E0D\u53EF\u89E3\u6790\u6807\u91CF(\u672C\u5199\u56DE\u8DEF\u5F84\u4E0D\u652F\u6301)"
        };
      }
      return { available: true, text, bytes: byteLength(text), patchPath: this.#path, updatedAt, error: null };
    } catch (error) {
      return {
        available: false,
        text: "",
        bytes: 0,
        patchPath: this.#path,
        updatedAt,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
  /**
   * 原子替换 persona:备份 → 临时文件+rename → verify → 失败自动还原。
   * verify(如宿主 dump-config 干跑)在 rename 之后跑;抛错即还原原始字节并上抛,
   * 调用方不需要(也不应该)自己清理。写后无任何 .tmp/.bak 残留(单测钉住)。
   */
  writeNext(persona, options = {}) {
    const run = this.#chain.then(async () => {
      const original = await this.#io.readFile(this.#path);
      const prefix = locatePrefixLine(original.split("\n"));
      const current = unquoteYamlScalar(prefix.value);
      if (current === persona) {
        return { replaced: true, bytes: byteLength(persona) };
      }
      const next = buildNextPatchText(original, persona);
      if (next === original) {
        return { replaced: true, bytes: byteLength(persona) };
      }
      selfCheckNextPatchText(original, next, persona);
      const dir = dirname(this.#path);
      const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[-:.TZ]/g, "");
      const backupPath = join(dir, `.prompt-studio.${stamp}.${Math.random().toString(36).slice(2, 6)}.bak`);
      await this.#io.mkdir(dir);
      await this.#io.copyFile(this.#path, backupPath);
      try {
        await this.#io.atomicWrite(this.#path, next);
        try {
          await options.verify?.();
        } catch (error) {
          await this.#io.atomicWrite(this.#path, original);
          throw error;
        }
        return { replaced: true, bytes: byteLength(persona) };
      } finally {
        await this.#io.rm(backupPath).catch(() => void 0);
      }
    });
    this.#chain = run.catch(() => void 0);
    return run;
  }
}
export {
  PRESET_ROW_ID,
  PersonaPatchFile,
  buildNextPatchText,
  locatePrefixLine,
  nodePersonaPatchIo,
  selfCheckNextPatchText,
  unquoteYamlScalar,
  yamlDoubleQuoted
};
