/**
 * 会话文件地址编码(本地实现,不引跨包依赖)。
 *
 * 与 `@deepseek-ai/dsh-util-workspace-path` 的 `fileAddressFor` / `sessionFileAddress`
 * 逐字等价:右栏的 text 兜底类型用 `parseFileAddress` 反向解码,只要编码规则一致
 * 就能被认领。这里手写十行而不是 import——本仓库客户端半边守零外部依赖纪律
 * (见 client-types.ts 头注),而 util 包并未出现在 build-client 的 externals 里,
 * import 会把整包内联进 bundle。
 */

/** 单个地址段的编码:整体 component-encode,但保留 `:`(盘符要按原样读)。 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 构造某个会话下、某个绝对路径的文件地址。
 *
 * 与上游 `fileAddressFor(sessionId, cwd, absolutePath)` 在「路径在 cwd 之外」时的
 * 结果一致:段落里保留绝对路径(前导 `/` 成为空的首段),`parseFileAddress` 会把它
 * 还原成 `/data/...` 的绝对路径。
 * @param sessionId - 会话标识。
 * @param absolutePath - 宿主绝对路径(POSIX 或 Windows 均可)。
 * @returns `dsh-resource://file/session/<sid>/<path>`。
 */
export function sessionFileAddress(sessionId: string, absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encoded = normalized.split('/').map(encodeSegment).join('/')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encoded}`
}

/** 单文件全量读取上限(与上游 workspaceFiles 的 maxFileBytes 默认值一致)。 */
export const PREVIEW_MAX_BYTES = 32 * 1024 * 1024

/**
 * 人类可读的字节数(用于超限提示)。
 * @param bytes - 字节数。
 * @returns 形如 `27.9 MB`。
 */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}
