/**
 * 会话文件地址编码(本地实现,与附件包同一口径,不引跨包依赖)。
 *
 * 右栏的文档预览类型用上游 `parseFileAddress` 反向解码,只要编码规则一致就能
 * 被认领。手写十行而不是 import `@deepseek-ai/dsh-util-workspace-path`——本包
 * 客户端半边守零外部依赖纪律,该包不在 build-client 的 externals 里(见
 * packages/attachments/src/client/file-address.ts 同款理由)。
 */

/** 单个地址段的编码:整体 component-encode,但保留 `:`(盘符要按原样读)。 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 构造某个会话下、某个绝对路径的文件地址。
 * @param sessionId - 会话标识。
 * @param absolutePath - 宿主绝对路径(POSIX 或 Windows 均可)。
 * @returns `dsh-resource://file/session/<sid>/<path>`。
 */
export function sessionFileAddress(sessionId: string, absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encoded = normalized.split('/').map(encodeSegment).join('/')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encoded}`
}
