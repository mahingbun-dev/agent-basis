/**
 * 读取工作区文件全文:经上游 workspaceFiles Remote 分页读(`read` 按行分页,
 * 上限由 Host 配置),循环到 eof。与预览器读同一份数据、同一套租户门禁。
 */
import type { RemoteFace, WorkspaceFileTextFace } from './client-types.ts'

/** 分页循环的安全上限(防止 Host 返回异常分页导致死循环)。 */
const MAX_PAGES = 500

/**
 * 读完整文本文件。
 * @param remote - ctx.remote(含 workspaceFiles)。
 * @param sessionId - 会话 id(决定工作区根)。
 * @param path - 绝对路径或相对工作区路径。
 * @param signal - 取消信号。
 * @returns 全文(各行以 \n 连接)。
 */
export async function readAllText(
  remote: RemoteFace | undefined,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  const files = remote?.workspaceFiles
  if (files === undefined) throw new Error('文件读取服务未就绪')
  let offset = 1
  const chunks: string[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    if (signal?.aborted === true) throw new Error('已取消')
    const result = await files.read(sessionId, path, { offset }, signal)
    if (!result.ok) throw new Error(describeRemoteError(result.error))
    const value: WorkspaceFileTextFace = result.value
    if (value.lines > 0) chunks.push(value.text)
    if (value.eof) return chunks.join('\n')
    if (value.lines <= 0) break
    offset += value.lines
  }
  return chunks.join('\n')
}

function describeRemoteError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { message?: unknown; code?: unknown }
    if (typeof candidate.message === 'string' && candidate.message !== '') return candidate.message
    if (typeof candidate.code === 'string') return candidate.code
  }
  return '读取文件失败'
}
