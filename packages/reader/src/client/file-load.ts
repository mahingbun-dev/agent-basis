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
export interface ReadAllResult {
  readonly text: string
  /** 文件新鲜度令牌(stat/read 返回的 version;用于外部变更轮询)。 */
  readonly version?: string
}

/** 读完整文本文件(同时带回新鲜度令牌)。 */
export async function readAllTextDetailed(
  remote: RemoteFace | undefined,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ReadAllResult> {
  const files = remote?.workspaceFiles
  if (files === undefined) throw new Error('文件读取服务未就绪')
  let offset = 1
  const chunks: string[] = []
  let version: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    if (signal?.aborted === true) throw new Error('已取消')
    const result = await files.read(sessionId, path, { offset }, signal)
    if (!result.ok) throw new Error(describeRemoteError(result.error))
    const value: WorkspaceFileTextFace = result.value
    if (version === undefined && typeof value.version === 'string' && value.version !== '') version = value.version
    if (value.lines > 0) chunks.push(value.text)
    if (value.eof) return { text: chunks.join('\n'), ...version === undefined ? {} : { version } }
    if (value.lines <= 0) break
    offset += value.lines
  }
  return { text: chunks.join('\n'), ...version === undefined ? {} : { version } }
}

/** 读完整文本文件(只取文本)。 */
export async function readAllText(
  remote: RemoteFace | undefined,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await readAllTextDetailed(remote, sessionId, path, signal)).text
}

/** 读文件当前 version(轮询外部变更用;服务缺 stat 返回 undefined)。 */
export async function statFileVersion(
  remote: RemoteFace | undefined,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const files = remote?.workspaceFiles
  if (files?.stat === undefined) return undefined
  try {
    const result = await files.stat(sessionId, path, signal)
    return result.ok && typeof result.value.version === 'string' ? result.value.version : undefined
  } catch {
    return undefined
  }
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
