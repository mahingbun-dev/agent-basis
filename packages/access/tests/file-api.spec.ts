import { afterEach, expect, it, vi } from 'vitest'
import { changeFile } from '../src/client/file-api.ts'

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
it('上传保留原文件，使用浏览器生成的 multipart 边界', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ ok: true, path: 'b/a' }))
  vi.stubGlobal('fetch', send)
  const file = new File(['ab'], 'a')
  await changeFile('s', { op: 'upload', file, targetDir: 'b' }, signal)
  const init = send.mock.calls[0]?.[1] as RequestInit
  expect(init.headers).toBeUndefined()
  expect(Object.fromEntries((init.body as FormData).entries())).toEqual({ sessionId: 's', targetDir: 'b', file })
})
it.each([[409, '同名'], [403, '权限'], [413, '大小'], [404, '不存在']] as const)('错误 %i 不自动重试或覆盖', async (status, hint) => {
  const send = vi.fn().mockResolvedValue(Response.json({ error: 'unknown', message: 'internal' }, { status }))
  vi.stubGlobal('fetch', send)
  await expect(changeFile('s', { op: 'copy', path: 'a', targetDir: 'b' }, signal)).rejects.toThrow(hint)
  expect(send).toHaveBeenCalledTimes(1)
})
