/**
 * rc.2 索引页登录门禁:webserver/request 中间件 + connection.admit。
 * 覆盖匿名索引→302 /login(no-store)、已认证/403/503/异常放行、`/?token=` 交官方兑换、
 * 非索引/非 GET-HEAD 不介入、dispose 摘监听、宿主结构缺失降级。
 */
import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  installLoginGate, LOGIN_GATE_LOCATION,
  type LoginGateAdmission, type LoginGateListener,
} from '../src/login-gate.ts'

interface MockRes {
  destroyed: boolean
  headersSent: boolean
  writeHead: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
}

function makeRes(): MockRes {
  return { destroyed: false, headersSent: false, writeHead: vi.fn(), end: vi.fn() }
}

function makeReq(overrides: Record<string, unknown> = {}): IncomingMessage {
  return {
    method: 'GET',
    url: '/',
    headers: {},
    socket: { destroyed: false },
    ...overrides,
  } as unknown as IncomingMessage
}

class FakeHost {
  readonly listeners: LoginGateListener[] = []
  readonly admit = vi.fn<(request: IncomingMessage) => LoginGateAdmission>(() => ({ peer: { id: 'official' } }))
  hasProductSession?: (request: IncomingMessage) => boolean
  disposed = 0

  onRequest(listener: LoginGateListener): () => void {
    this.listeners.push(listener)
    return () => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
      this.disposed += 1
    }
  }

  /** 模拟 webserver 瀑布:监听拿到 next(默认只记录是否下放)。 */
  async dispatch(req: IncomingMessage, res: MockRes): Promise<{ nextCalls: number }> {
    let nextCalls = 0
    const next = async (): Promise<void> => { nextCalls += 1 }
    const listener = this.listeners[0]
    if (listener !== undefined) await listener(req, res as unknown as ServerResponse, next)
    else await next()
    return { nextCalls }
  }
}

describe('installLoginGate(rc.2 webserver/request)', () => {
  it('匿名索引请求(401):302 /login + no-store,不调用 next', async () => {
    const host = new FakeHost()
    host.admit.mockReturnValue({ rejection: 401 })
    const dispose = installLoginGate(host)
    expect(dispose).toBeTypeOf('function')

    for (const url of ['/', '/index.html', '/?foo=1', '/index.html?x=1']) {
      for (const method of ['GET', 'HEAD']) {
        const res = makeRes()
        const result = await host.dispatch(makeReq({ url, method }), res)
        expect(result.nextCalls).toBe(0)
        expect(res.writeHead).toHaveBeenCalledWith(302, {
          location: LOGIN_GATE_LOCATION,
          'cache-control': 'no-store',
        })
        expect(res.end).toHaveBeenCalledTimes(1)
      }
    }
    expect(host.admit).toHaveBeenCalledTimes(8)
  })

  it('已认证(peer):放行 next,零改写', async () => {
    const host = new FakeHost()
    const res = makeRes()
    const result = await host.dispatch(makeReq(), res)
    expect(result.nextCalls).toBe(1)
    expect(res.writeHead).not.toHaveBeenCalled()
    expect(res.end).not.toHaveBeenCalled()
  })

  it('WP3.1 官方 peer 但无产品会话 → 302 /login(登出残留 dsh-auth cookie 不进产品壳);有产品会话放行', async () => {
    const host = new FakeHost()
    host.hasProductSession = vi.fn(() => false)
    installLoginGate(host)
    const res = makeRes()
    const result = await host.dispatch(makeReq(), res)
    expect(result.nextCalls).toBe(0)
    expect(res.writeHead).toHaveBeenCalledWith(302, {
      location: LOGIN_GATE_LOCATION,
      'cache-control': 'no-store',
    })
    expect(host.hasProductSession).toHaveBeenCalled()

    const okHost = new FakeHost()
    okHost.hasProductSession = () => true
    installLoginGate(okHost)
    const okRes = makeRes()
    expect((await okHost.dispatch(makeReq(), okRes)).nextCalls).toBe(1)
    expect(okRes.writeHead).not.toHaveBeenCalled()

    // 产品会话校验异常 fail-closed → 302 /login
    const throwingHost = new FakeHost()
    throwingHost.hasProductSession = () => { throw new Error('store exploded') }
    installLoginGate(throwingHost)
    const throwRes = makeRes()
    expect((await throwingHost.dispatch(makeReq(), throwRes)).nextCalls).toBe(0)
    expect(throwRes.writeHead).toHaveBeenCalledWith(302, expect.objectContaining({ location: LOGIN_GATE_LOCATION }))
  })

  it('`/?token=` 交官方 token 兑换监听:不调用 admit、不拦截', async () => {
    const host = new FakeHost()
    const res = makeRes()
    const result = await host.dispatch(makeReq({ url: '/?token=launch-token' }), res)
    expect(result.nextCalls).toBe(1)
    expect(host.admit).not.toHaveBeenCalled()
    expect(res.writeHead).not.toHaveBeenCalled()
  })

  it('`/index.html?token=` 不是官方兑换入口:仍走门禁(401 → /login)', async () => {
    const host = new FakeHost()
    host.admit.mockReturnValue({ rejection: 401 })
    installLoginGate(host)
    const res = makeRes()
    const result = await host.dispatch(makeReq({ url: '/index.html?token=launch-token' }), res)
    expect(result.nextCalls).toBe(0)
    expect(host.admit).toHaveBeenCalledTimes(1)
    expect(res.writeHead).toHaveBeenCalledWith(302, expect.objectContaining({ location: LOGIN_GATE_LOCATION }))
  })

  it('403/503 与 admit 异常:保留上游语义,不伪装成登录跳转', async () => {
    for (const admission of [{ rejection: 403 }, { rejection: 503 }] as LoginGateAdmission[]) {
      const host = new FakeHost()
      host.admit.mockReturnValue(admission)
      installLoginGate(host)
      const res = makeRes()
      const result = await host.dispatch(makeReq(), res)
      expect(result.nextCalls).toBe(1)
      expect(res.writeHead).not.toHaveBeenCalled()
    }
    const throwing = new FakeHost()
    throwing.admit.mockImplementation(() => { throw new Error('admit exploded') })
    installLoginGate(throwing)
    const res = makeRes()
    const result = await throwing.dispatch(makeReq(), res)
    expect(result.nextCalls).toBe(1)
    expect(res.writeHead).not.toHaveBeenCalled()
  })

  it('非索引路径/非 GET-HEAD/非法 URL:不调用 admit,直接 next', async () => {
    const host = new FakeHost()
    host.admit.mockReturnValue({ rejection: 401 })
    installLoginGate(host)
    for (const req of [
      makeReq({ url: '/assets/app.js' }),
      makeReq({ url: '/manifest.webmanifest' }),
      makeReq({ url: '/login' }),
      makeReq({ url: '/access/api/me' }),
      makeReq({ method: 'POST', url: '/' }),
      makeReq({ url: 'http://[bad' }),
    ]) {
      const res = makeRes()
      const result = await host.dispatch(req, res)
      expect(result.nextCalls).toBe(1)
      expect(res.writeHead).not.toHaveBeenCalled()
    }
    expect(host.admit).not.toHaveBeenCalled()
  })

  it('连接已断/响应已开始:不写响应也不再 next', async () => {
    const host = new FakeHost()
    host.admit.mockReturnValue({ rejection: 401 })
    installLoginGate(host)
    for (const [req, res] of [
      [makeReq({ socket: { destroyed: true } }), makeRes()],
      [makeReq(), { ...makeRes(), headersSent: true }],
      [makeReq(), { ...makeRes(), destroyed: true }],
    ] as [IncomingMessage, MockRes][]) {
      const result = await host.dispatch(req, res)
      expect(result.nextCalls).toBe(0)
      expect(res.writeHead).not.toHaveBeenCalled()
    }
    expect(host.admit).not.toHaveBeenCalled()
  })

  it('dispose 摘除监听(行为回退为直接 next);重复 dispose 安全', async () => {
    const host = new FakeHost()
    host.admit.mockReturnValue({ rejection: 401 })
    const dispose = installLoginGate(host)
    dispose?.()
    dispose?.()
    expect(host.listeners).toHaveLength(0)
    expect(host.disposed).toBe(1)
    const res = makeRes()
    const result = await host.dispatch(makeReq(), res)
    expect(result.nextCalls).toBe(1)
    expect(res.writeHead).not.toHaveBeenCalled()
  })

  it('宿主结构缺失(版本漂移):不装、不抛', () => {
    expect(installLoginGate(undefined)).toBeUndefined()
    expect(installLoginGate({} as never)).toBeUndefined()
    expect(installLoginGate({ onRequest: () => undefined, admit: () => ({ peer: {} }) })).toBeUndefined()
    expect(installLoginGate({
      onRequest: () => { throw new Error('events unavailable') },
      admit: () => ({ peer: {} }),
    })).toBeUndefined()
  })
})
