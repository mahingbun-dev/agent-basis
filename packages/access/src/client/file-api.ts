export type FileChange =
  | { op: 'copy' | 'move'; path: string; targetDir: string }
  | { op: 'delete'; path: string }
  | { op: 'upload'; targetDir: string; file: File }

/** 保留原始文件名，只按完整相对路径比对，不推断大小写或服务端规范化。 */
export function destinationPath(change: FileChange): string | undefined {
  if (change.op === 'delete') return undefined
  const name = change.op === 'upload' ? change.file.name : change.path.slice(change.path.lastIndexOf('/') + 1)
  return change.targetDir ? change.targetDir + '/' + name : name
}

export class FileConflict extends Error {
  constructor() { super(errors['already-exists']) }
}

const errors = {
  'already-exists': '目标目录已有同名项目，未覆盖',
  'not-found': '源文件或目标目录不存在，请刷新',
  'outside-workspace': '路径超出工作区',
  'invalid-path': '路径不合法',
  'invalid-target': '无法移动到自身或其子目录',
  'invalid-name': '文件名不合法',
  'invalid-delete': '不允许删除此项目',
  'not-directory': '目标不是目录',
  'too-large': '文件超过上传大小限制，或目录条目数/深度超过上限',
  'bad-request': '请求参数有误',
  'method-not-allowed': '请求方法不支持',
  unauthorized: '登录已失效，请重新登录',
  'rate-limited': '操作过于频繁，请稍后再试',
  'io-error': '服务器保存失败，请稍后重试',
  internal: '服务器保存失败，请稍后重试',
  forbidden: '没有操作权限',
}

/** 请求与错误映射集中在此处，绝对路径和宿主内部错误不进入提示。 */
export async function changeFile(sessionId: string, change: FileChange, signal: AbortSignal): Promise<void> {
  const { op, ...payload } = change
  const init: RequestInit = { method: 'POST', credentials: 'same-origin', signal }
  if (change.op === 'upload') {
    const form = new FormData()
    form.append('sessionId', sessionId)
    form.append('targetDir', change.targetDir)
    form.append('file', change.file)
    init.body = form
  } else {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify({ sessionId, ...payload })
  }
  const response = await fetch('/access/api/workspace-files/' + op, init)
  const data = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null
  if (response.ok && data?.ok === true) return
  if (response.status === 401 && typeof window !== 'undefined') {
    window.location.href = '/login'
  }
  const code = typeof data?.error === 'string' ? data.error.split('/').pop() ?? '' : ''
  if (code === 'already-exists' || (response.status === 409 && !Object.hasOwn(errors, code))) {
    throw new FileConflict()
  }
  const fallback: Record<number, string> = {
    400: errors['bad-request'],
    401: errors.unauthorized,
    403: errors.forbidden,
    404: errors['not-found'],
    405: errors['method-not-allowed'],
    413: errors['too-large'],
    429: errors['rate-limited'],
    500: errors.internal,
  }
  throw new Error((Object.hasOwn(errors, code) && errors[code as keyof typeof errors]) || fallback[response.status] || '文件操作失败，请刷新后重试')
}
