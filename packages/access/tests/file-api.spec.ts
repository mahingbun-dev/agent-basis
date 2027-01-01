import { afterEach, expect, it, vi } from 'vitest'
import { changeFile, destinationPath } from '../src/client/file-api.ts'

afterEach(() => { vi.unstubAllGlobals() })

const signal = new AbortController().signal
it('移动使用当前会话和相对目录，空字符串代表根', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ ok: true, path: 'a' }))
  vi.stubGlobal('fetch', send)
  await changeFile('s', { op: 'move', path: 'b/a', targetDir: '' }, signal)
  expect(send).toHaveBeenCalledWith('/access/api/workspace-files/move', expect.objectContaining({
    method: 'POST', credentials: 'same-origin', signal, body: JSON.stringify({ sessionId: 's', path: 'b/a', targetDir: '' }),
  }))
})
it.each([
  ['copy', { op: 'copy', path: 'a', targetDir: 'b' }, { sessionId: 'session-a', path: 'a', targetDir: 'b' }],
  ['delete', { op: 'delete', path: 'a' }, { sessionId: 'session-a', path: 'a' }],
] as const)('%s 请求体携带当前 sessionId', async (op, change, expected) => {
  const send = vi.fn().mockResolvedValue(Response.json({ ok: true, path: 'a' }))
  vi.stubGlobal('fetch', send)
  await changeFile('session-a', change, signal)
  const init = send.mock.calls[0]?.[1] as RequestInit
  expect(send.mock.calls[0]?.[0]).toBe('/access/api/workspace-files/' + op)
  expect(JSON.parse(init.body as string)).toEqual(expected)
})
it('上传保留原文件，使用浏览器生成的 multipart 边界', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ ok: true, path: 'b/a' }))
  vi.stubGlobal('fetch', send)
  const file = new File(['ab'], 'a')
  await changeFile('s', { op: 'upload', file, targetDir: 'b' }, signal)
  const init = send.mock.calls[0]?.[1] as RequestInit
  expect(init.headers).toBeUndefined()
  expect(Object.fromEntries((init.body as FormData).entries())).toEqual({ sessionId: 's', targetDir: 'b', file })
})
it.each([[409, '同名'], [403, '权限'], [413, '文件超过上传大小限制，或目录条目数/深度超过上限'], [404, '不存在']] as const)('错误 %i 不自动重试或覆盖', async (status, hint) => {
  const send = vi.fn().mockResolvedValue(Response.json({ error: 'unknown', message: 'internal' }, { status }))
  vi.stubGlobal('fetch', send)
  await expect(changeFile('s', { op: 'copy', path: 'a', targetDir: 'b' }, signal)).rejects.toThrow(hint)
  expect(send).toHaveBeenCalledTimes(1)
})
it.each([
  ['invalid-path', 400, '路径不合法'],
  ['invalid-target', 400, '无法移动到自身或其子目录'],
  ['invalid-name', 400, '文件名不合法'],
  ['too-large', 413, '文件超过上传大小限制，或目录条目数/深度超过上限'],
  ['bad-request', 400, '请求参数有误'],
  ['method-not-allowed', 405, '请求方法不支持'],
  ['unauthorized', 401, '登录已失效，请重新登录'],
  ['rate-limited', 429, '操作过于频繁，请稍后再试'],
  ['io-error', 500, '服务器保存失败，请稍后重试'],
  ['internal', 500, '服务器保存失败，请稍后重试'],
] as const)('错误码 %s 映射为用户可读提示', async (code, status, hint) => {
  const send = vi.fn().mockResolvedValue(Response.json({ error: 'workspace-files/' + code }, { status }))
  vi.stubGlobal('fetch', send)
  await expect(changeFile('s', { op: 'copy', path: 'a', targetDir: 'b' }, signal)).rejects.toThrow(hint)
  expect(send).toHaveBeenCalledTimes(1)
})
it.each([
  [400, '请求参数有误'],
  [413, '文件超过上传大小限制，或目录条目数/深度超过上限'],
  [405, '请求方法不支持'],
  [429, '操作过于频繁，请稍后再试'],
  [500, '服务器保存失败，请稍后重试'],
] as const)('状态 %i 无机器码时使用中文兜底', async (status, hint) => {
  const send = vi.fn().mockResolvedValue(new Response('non-json', { status }))
  vi.stubGlobal('fetch', send)
  await expect(changeFile('s', { op: 'copy', path: 'a', targetDir: 'b' }, signal)).rejects.toThrow(hint)
  expect(send).toHaveBeenCalledTimes(1)
})
it('401 登录失效时跳转 /login 并提示', async () => {
  const location = { href: '' }
  vi.stubGlobal('window', { location })
  const send = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }))
  vi.stubGlobal('fetch', send)
  await expect(changeFile('s', { op: 'copy', path: 'a', targetDir: 'b' }, signal)).rejects.toThrow('登录已失效，请重新登录')
  expect(location.href).toBe('/login')
  expect(send).toHaveBeenCalledTimes(1)
})

it('预判冲突按目标目录和原始文件名匹配，删除不参与', () => {
  const file = new File(['内容'], ' 资料#.txt')
  expect(destinationPath({ op: 'upload', targetDir: '', file })).toBe(' 资料#.txt')
  expect(destinationPath({ op: 'upload', targetDir: 'a', file })).toBe('a/ 资料#.txt')
  expect(destinationPath({ op: 'copy', path: 'b/c', targetDir: 'a' })).toBe('a/c')
  expect(destinationPath({ op: 'move', path: 'b/c', targetDir: '' })).toBe('c')
  expect(destinationPath({ op: 'delete', path: 'b/c' })).toBeUndefined()
})
