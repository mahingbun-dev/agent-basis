/**
 * 共读客户端 API 面:同源 fetch 封装(/access/api/reader/*)。
 *
 * 三条端点全部 POST + JSON body(access 侧 createNodeHandler 的 pathname 已剥掉
 * query;POST 吃到同源闸与全局限速)。身份靠 eterna_session cookie 自动携带。
 */

/** 带 HTTP 状态的服务端失败(UI 据此选文案)。 */
export class ReaderApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ReaderApiError'
    this.status = status
  }
}

async function call<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new ReaderApiError(res.status, '服务返回了无法解析的内容')
  }
  if (!res.ok) {
    const message = (parsed as { error?: unknown }).error
    throw new ReaderApiError(res.status, typeof message === 'string' ? message : '请求失败')
  }
  return parsed as T
}

/** 打开(或恢复)某个「主会话 + 文件」的共读会话。 */
export async function openReader(
  parent: string,
  path: string,
): Promise<{ readonly sessionId: string; readonly modify: boolean }> {
  const result = await call<{ sessionId?: string; modify?: boolean }>('/access/api/reader/open', { parent, path })
  if (typeof result.sessionId !== 'string' || result.sessionId === '') {
    throw new ReaderApiError(500, '共读会话创建失败')
  }
  return { sessionId: result.sessionId, modify: result.modify === true }
}

/** 读修改开关。 */
export async function readReaderModify(
  parent: string,
  child: string,
): Promise<boolean> {
  const result = await call<{ modify?: boolean }>('/access/api/reader/status', { parent, child })
  return result.modify === true
}

/** 设置修改开关。 */
export async function setReaderModify(
  parent: string,
  child: string,
  modify: boolean,
): Promise<boolean> {
  const result = await call<{ modify?: boolean }>('/access/api/reader/modify', { parent, child, modify })
  return result.modify === true
}

/** 服务端错误转中文提示。 */
export function describeReaderError(error: unknown): string {
  if (error instanceof ReaderApiError) {
    if (error.status === 401) return '登录已失效,请重新登录后再试。'
    if (error.status === 503) return '共读服务当前不可用(内核未就绪),请稍后重试。'
    if (error.status === 429) return '请求过于频繁,请稍后再试。'
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}
