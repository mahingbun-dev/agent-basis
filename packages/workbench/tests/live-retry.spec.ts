import { afterEach, expect, it, vi } from 'vitest'
import { createLiveStreamController } from '../src/client/live-stream.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([401, 403])('流收到 %i 后停止自动重连，允许用户重新尝试', async (status) => {
  vi.useFakeTimers()
  const send = vi.fn().mockImplementation(() => Promise.resolve(new Response(null, { status })))
  vi.stubGlobal('fetch', send)
  const stream = createLiveStreamController()
  await vi.advanceTimersByTimeAsync(5000)
  expect(stream.getSnapshot().status).toBe('error')
  expect(send).toHaveBeenCalledTimes(1)
  stream.retry()
  await vi.advanceTimersByTimeAsync(5000)
  expect(send).toHaveBeenCalledTimes(2)
  stream.stop()
})

it('断网与暂时不可用均重试，卸载清除定时器', async () => {
  vi.useFakeTimers()
  const send = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValue(new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', send)
  const stream = createLiveStreamController()
  await vi.advanceTimersByTimeAsync(2100)
  expect(send).toHaveBeenCalledTimes(3)
  stream.stop()
  await vi.advanceTimersByTimeAsync(3000)
  expect(send).toHaveBeenCalledTimes(3)
})

it('仅在面板订阅期间检查权限，授权恢复后重试，离开时释放流', async () => {
  vi.useFakeTimers()
  const access = vi.fn().mockResolvedValueOnce('无权访问').mockResolvedValue(undefined)
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', send)
  const stream = createLiveStreamController(undefined, access)
  expect(access).not.toHaveBeenCalled()
  const leave = stream.subscribe(() => {})
  await vi.advanceTimersByTimeAsync(3000)
  expect(access).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  stream.retry()
  await vi.advanceTimersByTimeAsync(3000)
  expect(send).toHaveBeenCalledTimes(1)
  leave()
  await vi.advanceTimersByTimeAsync(0)
  expect(stream.getSnapshot().status).toBe('connecting')
  stream.stop()
})
