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
): Promise<{ readonly sessionId: string; readonly modify: boolean; readonly workspaceRoot?: string }> {
  const result = await call<{ sessionId?: string; modify?: boolean; workspaceRoot?: string }>('/access/api/reader/open', { parent, path })
  if (typeof result.sessionId !== 'string' || result.sessionId === '') {
    throw new ReaderApiError(500, '共读会话创建失败')
  }
  return {
    sessionId: result.sessionId,
    modify: result.modify === true,
    ...typeof result.workspaceRoot === 'string' && result.workspaceRoot !== '' ? { workspaceRoot: result.workspaceRoot } : {},
  }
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


// ── 模型切换(2026-12-23 增补;同参谋模型面)────────────────────────────────

/** 共读模型选择(与 host 侧 ReaderModelSelection 同形)。 */
export interface ReaderModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 模型目录的思考档位。 */
export interface ReaderReasoningEffort {
  readonly id: string
  readonly name: string
}

/** 模型目录的一行模型。 */
export interface ReaderCatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly efforts: readonly ReaderReasoningEffort[]
    readonly defaultEffort?: string
  }
}

/** 模型目录的一个供应商。 */
export interface ReaderCatalogProvider {
  readonly id: string
  readonly name?: string
  readonly models?: readonly ReaderCatalogModel[]
}

/** 读共读当前模型(未知返回 null)。 */
export async function readReaderModel(parent: string, child: string): Promise<ReaderModelSelection | null> {
  const result = await call<{ selection?: ReaderModelSelection | null }>('/access/api/reader/model/read', { parent, child })
  return result.selection ?? null
}

/** 切共读模型(只影响共读子会话)。 */
export async function setReaderModel(
  parent: string,
  child: string,
  selection: ReaderModelSelection,
): Promise<ReaderModelSelection> {
  const result = await call<{ selection?: ReaderModelSelection }>('/access/api/reader/model', {
    parent, child, ...selection,
  })
  return result.selection ?? selection
}

/** 读全局模型目录(宿主 typert 端点;与主会话模型菜单同一份数据)。 */
export async function fetchReaderModelCatalog(): Promise<readonly ReaderCatalogProvider[]> {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: globalThis.crypto.randomUUID(),
    method: 'modelCatalog',
    payload: { args: {} },
  })
  const response = await fetch('/api/session/modelCatalog', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body,
  })
  const parsed = await response.json().catch(() => null) as {
    result?: { ok?: boolean; value?: { groups?: readonly ReaderCatalogProvider[] }; error?: { message?: string } }
  } | null
  if (parsed?.result?.ok !== true) {
    throw new ReaderApiError(response.status, parsed?.result?.error?.message ?? '模型目录不可用')
  }
  return parsed.result.value?.groups ?? []
}

// ── 自动备份与撤销(2026-12-23 增补)─────────────────────────────────────────

/** 一份自动备份。 */
export interface ReaderBackupInfo {
  readonly id: string
  readonly fileName: string
  readonly createdAt: number
  readonly bytes: number
  readonly reason: string
}

/** 列出共读会话的自动备份(按时间倒序)。 */
export async function listReaderBackups(parent: string, child: string): Promise<readonly ReaderBackupInfo[]> {
  const result = await call<{ backups?: readonly ReaderBackupInfo[] }>('/access/api/reader/backups', { parent, child })
  return result.backups ?? []
}

/** 恢复某份自动备份到原文件。 */
export async function restoreReaderBackup(parent: string, child: string, backupId: string): Promise<{ fileName: string }> {
  const result = await call<{ fileName?: string }>('/access/api/reader/restore', { parent, child, backupId })
  return { fileName: typeof result.fileName === 'string' ? result.fileName : '' }
}
