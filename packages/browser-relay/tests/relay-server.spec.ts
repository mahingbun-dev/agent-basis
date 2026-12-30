// RelayServer 集成测试（E4；2026-12-02 每设备令牌）：HTTP 凭据校验（/api/tools 401/放行）、
// tokensFile v1/v2 双形态、同账号多设备令牌各自接入（核心回归）、同令牌 ws 二接入 409、
// 多连接 status 汇总、按令牌探测的设备视图。
// 起真实 http server（随机端口），ws 用 ws 库客户端。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { RelayServer } from '../src/server.ts'

// 连入并发 hello（扩展真实行为：open 后立刻 hello 才在 relay 注册命名空间）
const withWs = async (url: string): Promise<{ code: number | undefined }> => {
  return await new Promise((resolve) => {
    const ws = new WebSocket(url)
    let settled = false
    const done = (code: number | undefined): void => {
      if (settled) return
      settled = true
      try { ws.close() } catch { /* 已关 */ }
      resolve({ code })
    }
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', proto: 1, ext: 'test', extVersion: '0.1.0', chromeVersion: '157.0.0.0' }))
      setTimeout(() => {
        done(101)
      }, 250)
    })
    ws.on('unexpected-response', (_req, res) => { done(res.statusCode) })
    ws.on('close', (code) => { if (code === 4002) done(409) })
    ws.on('error', () => {})
    setTimeout(() => {
      done(undefined)
    }, 5000)
  })
}

describe('RelayServer（E4 鉴权与多连接）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-server-test-'))
  const tokensFile = join(dir, 'companion-tokens.json')
  let server: RelayServer
  let port = 0
  const logs: string[] = []

  beforeAll(async () => {
    // 混合形态：v2 用户（两台设备，同账号两条令牌）+ v1 遗留用户（单条令牌）——
    // 一次覆盖双形态解析与「同账号多设备并存」。
    writeFileSync(tokensFile, JSON.stringify({
      version: 2,
      users: {
        '7': {
          selected: 'dv-7b',
          devices: [
            { id: 'dv-7a', name: 'macOS', token: 'tok-user-7-a', createdAt: '2026-11-11T00:00:00Z' },
            { id: 'dv-7b', name: 'Windows', token: 'tok-user-7-b', createdAt: '2026-11-12T00:00:00Z' },
          ],
        },
      },
      '8': { token: 'tok-legacy-8', createdAt: '2026-11-11T00:00:00Z' },
    }))
    server = new RelayServer({
      port: 0,
      token: 'tok-primary',
      tokensFile,
      log: (line: string) => { logs.push(line) },
    })
    await server.start()
    // listen(0) 后取实际端口
    const addr = (server as unknown as { httpServer: { address(): { port: number } } }).httpServer.address()
    port = addr.port
  })

  afterAll(() => {
    void server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const base = (): string => `http://127.0.0.1:${String(port)}`

  it('/api/tools 无凭据 → 401（公网裸奔缺口闭合）', async () => {
    const res = await fetch(`${base()}/api/tools`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"browser_snapshot","args":{}}' })
    expect(res.status).toBe(401)
    const body = await res.json() as { error?: { code?: string } }
    expect(body.error?.code).toBe('UNAUTHORIZED')
  })

  it('/api/tools 主 token header 命中 → 执行（无扩展连接返回 NO_EXTENSION 结构化错）', async () => {
    const res = await fetch(`${base()}/api/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-primary' },
      body: '{"name":"browser_snapshot","args":{"url":"https://example.com"}}',
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok?: boolean; error?: { code?: string } }
    expect(body.ok).toBe(false)
    expect(body.error?.code).toBe('NO_EXTENSION')
  })

  it('/api/tools 用户清单 token header 命中 → 放行（v2 与 v1 两形态）', async () => {
    for (const token of ['tok-user-7-a', 'tok-user-7-b', 'tok-legacy-8']) {
      const res = await fetch(`${base()}/api/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-token': token },
        body: '{"name":"browser_snapshot","args":{}}',
      })
      expect(res.status).toBe(200)
    }
  })

  it('/api/tools 非清单 token → 401', async () => {
    const res = await fetch(`${base()}/api/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-not-in-list' },
      body: '{"name":"browser_snapshot","args":{}}',
    })
    expect(res.status).toBe(401)
  })

  type Held = { ws: WebSocket; helloed: Promise<void> }
  const hold = (token: string, deviceName?: string): Promise<Held> => {
    return new Promise((resolve) => {
      const b = `ws://127.0.0.1:${String(port)}`
      const ws = new WebSocket(`${b}/extension?token=${encodeURIComponent(token)}`)
      const helloed = new Promise<void>((res) => {
        ws.on('open', () => {
          ws.send(JSON.stringify({
            t: 'hello', proto: 1, ext: 'test', extVersion: '0.1.0', chromeVersion: '157.0.0.0',
            ...(deviceName !== undefined ? { deviceName } : {}),
          }))
          setTimeout(res, 200)
        })
      })
      ws.on('error', () => {})
      resolve({ ws, helloed })
    })
  }

  /** 关闭并等到 relay 侧确认该命名空间已释放（否则下一用例会撞 409 假红）。 */
  const release = async (token: string, held: Held): Promise<void> => {
    held.ws.close()
    for (let i = 0; i < 50 && server.core.nsConnected(token); i += 1) {
      await new Promise(r => setTimeout(r, 20))
    }
  }

  it('核心回归：同账号两台设备的两条令牌可同时接入（不再抢座）', async () => {
    const a = await hold('tok-user-7-a', 'macOS · Chrome 143')
    const b = await hold('tok-user-7-b', 'Windows · Chrome 143')
    await a.helloed
    await b.helloed
    expect(server.core.nsConnected('tok-user-7-a')).toBe(true)
    expect(server.core.nsConnected('tok-user-7-b')).toBe(true)
    // 设备名按各自连接记在各自命名空间
    expect(server.core.deviceInfo('tok-user-7-a').deviceName).toBe('macOS · Chrome 143')
    expect(server.core.deviceInfo('tok-user-7-b').deviceName).toBe('Windows · Chrome 143')
    await release('tok-user-7-a', a)
    await release('tok-user-7-b', b)
  })

  it('/extension ws：主 token 与用户 token 并行接入，同 token 二接入 409', async () => {
    const c1 = await hold('tok-primary')
    const c2 = await hold('tok-user-7-a')
    await c1.helloed
    await c2.helloed
    expect(server.core.connectedCount).toBe(2)
    // 同 token 第二接入：upgrade 层 409（该设备令牌已有浏览器接入）
    const b = `ws://127.0.0.1:${String(port)}`
    const r3 = await withWs(`${b}/extension?token=tok-user-7-a`)
    expect(r3.code).toBe(409)
    const r4 = await withWs(`${b}/extension?token=tok-not-in-list`)
    expect(r4.code).toBe(401)
    await release('tok-primary', c1)
    await release('tok-user-7-a', c2)
  })

  it('/api/status 多连接汇总（含每连接设备名）', async () => {
    const res = await fetch(`${base()}/api/status`)
    const body = await res.json() as { connectedBrowsers?: number; browsers?: Array<{ deviceName?: string | null }> }
    // 上一个用例的 ws 已随 withWs resolve 关闭（close 已发），状态以最终 close 后为准
    expect(body.browsers).toBeInstanceOf(Array)
    expect(typeof body.connectedBrowsers).toBe('number')
    for (const browser of body.browsers ?? []) {
      expect('deviceName' in browser).toBe(true)
    }
  })

  it('/api/status?token= 按令牌探测自己的扩展在线（tokenConnected + device 视图）', async () => {
    const ws = await hold('tok-user-7-b', 'Windows · Chrome 143')
    await ws.helloed
    try {
      const mine = await fetch(`${base()}/api/status?token=${encodeURIComponent('tok-user-7-b')}`)
      const mineBody = await mine.json() as {
        tokenConnected?: boolean
        device?: { connected: boolean; deviceName: string | null; connectedAt: string | null }
      }
      expect(mineBody.tokenConnected).toBe(true)
      expect(mineBody.device?.connected).toBe(true)
      expect(mineBody.device?.deviceName).toBe('Windows · Chrome 143')
      expect(typeof mineBody.device?.connectedAt).toBe('string')

      // 同账号另一台设备（未连接）探测结果必须是「在线=false」——严格按设备路由的依据
      const sibling = await fetch(`${base()}/api/status?token=${encodeURIComponent('tok-user-7-a')}`)
      const siblingBody = await sibling.json() as { tokenConnected?: boolean; device?: { connected: boolean } }
      expect(siblingBody.tokenConnected).toBe(false)
      expect(siblingBody.device?.connected).toBe(false)

      const other = await fetch(`${base()}/api/status?token=tok-not-connected`)
      const otherBody = await other.json() as { tokenConnected?: boolean }
      expect(otherBody.tokenConnected).toBe(false)
      const bare = await fetch(`${base()}/api/status`)
      const bareBody = await bare.json() as { tokenConnected?: boolean }
      expect('tokenConnected' in bareBody).toBe(false)
      expect('device' in bareBody).toBe(false)
    } finally {
      await release('tok-user-7-b', ws)
    }
  })

  it('token 清单热更新：移除设备令牌后该令牌 401（无需重启 relay）', async () => {
    const before = await fetch(`${base()}/api/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
      body: '{"name":"browser_snapshot","args":{}}',
    })
    expect(before.status).toBe(200)

    // 模拟 access 侧移除设备：改清单后再命中
    writeFileSync(tokensFile, JSON.stringify({
      version: 2,
      users: {
        '7': {
          selected: 'dv-7b',
          devices: [{ id: 'dv-7b', name: 'Windows', token: 'tok-user-7-b', createdAt: '2026-11-12T00:00:00Z' }],
        },
      },
    }))
    try {
      const after = await fetch(`${base()}/api/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
        body: '{"name":"browser_snapshot","args":{}}',
      })
      expect(after.status).toBe(401)
      // 未被移除的设备令牌仍有效
      const kept = await fetch(`${base()}/api/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-b' },
        body: '{"name":"browser_snapshot","args":{}}',
      })
      expect(kept.status).toBe(200)
    } finally {
      writeFileSync(tokensFile, JSON.stringify({
        version: 2,
        users: {
          '7': {
            selected: 'dv-7b',
            devices: [
              { id: 'dv-7a', name: 'macOS', token: 'tok-user-7-a', createdAt: '2026-11-11T00:00:00Z' },
              { id: 'dv-7b', name: 'Windows', token: 'tok-user-7-b', createdAt: '2026-11-12T00:00:00Z' },
            ],
          },
        },
        '8': { token: 'tok-legacy-8', createdAt: '2026-11-11T00:00:00Z' },
      }))
    }
  })

  it('m-4:令牌簿结构损坏(users 字符串/数组/null)与顶层非对象同样 corrupt fail-closed', async () => {
    const validBook = readFileSync(tokensFile, 'utf8')
    const brokenPayloads = [
      JSON.stringify({ version: 2, users: 'oops' }),
      JSON.stringify({ version: 2, users: ['not', 'a', 'map'] }),
      JSON.stringify({ version: 2, users: null }),
      JSON.stringify(['not', 'a', 'book']),
    ]
    try {
      for (const payload of brokenPayloads) {
        logs.length = 0
        writeFileSync(tokensFile, payload)
        const res = await fetch(`${base()}/api/tools`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
          body: '{"name":"browser_snapshot","args":{}}',
        })
        expect(res.status).toBe(401)
        const warnings = logs.filter(line => line.includes('fail-closed'))
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('顶层结构非法')
        // 损坏标记在恢复合法簿后清除
        writeFileSync(tokensFile, validBook)
        const restored = await fetch(`${base()}/api/tools`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
          body: '{"name":"browser_snapshot","args":{}}',
        })
        expect(restored.status).toBe(200)
      }
    } finally {
      writeFileSync(tokensFile, validBook)
    }
  })

  it('m-4:无主 token 时损坏/读取失败/有令牌但无 presented 均 fail-closed(401);缺省空目录才放行', async () => {
    const noPrimaryDir = mkdtempSync(join(tmpdir(), 'relay-no-primary-'))
    const noPrimaryTokens = join(noPrimaryDir, 'companion-tokens.json')
    const localLogs: string[] = []
    const noPrimary = new RelayServer({
      port: 0,
      tokensFile: noPrimaryTokens,
      log: (line: string) => { localLogs.push(line) },
    })
    await noPrimary.start()
    try {
      const addr = (noPrimary as unknown as { httpServer: { address(): { port: number } } }).httpServer.address()
      const url = `http://127.0.0.1:${String(addr.port)}/api/tools`
      const call = (token?: string) => fetch(url, {
        method: 'POST',
        headers: token === undefined ? { 'content-type': 'application/json' } : { 'content-type': 'application/json', 'x-relay-token': token },
        body: '{"name":"browser_snapshot","args":{}}',
      })
      // 文件不存在(ENOENT) + 无主 token + 无 presented = 开发形态放行
      expect((await call()).status).toBe(200)
      // 有主(token)用户但未提供 presented → 拒绝
      writeFileSync(noPrimaryTokens, JSON.stringify({
        version: 2,
        users: { '7': { selected: 'd1', devices: [{ id: 'd1', name: 'Mac', token: 'tok-np-1', createdAt: '2026-01-01T00:00:00Z' }] } },
      }))
      expect((await call()).status).toBe(401)
      // 结构损坏 → 无 presented 也 fail-closed
      writeFileSync(noPrimaryTokens, JSON.stringify({ version: 2, users: ['broken'] }))
      expect((await call()).status).toBe(401)
      // 先恢复合法簿(重置一次性告警标记),再测读取失败(路径成目录 → EISDIR) → fail-closed
      writeFileSync(noPrimaryTokens, JSON.stringify({ version: 2, users: {} }))
      expect((await call('invalid')).status).toBe(401)
      rmSync(noPrimaryTokens)
      mkdirSync(noPrimaryTokens)
      expect((await call()).status).toBe(401)
      const warnings = localLogs.filter(line => line.includes('fail-closed'))
      expect(warnings).toHaveLength(2)
      expect(warnings[0]).toContain('顶层结构非法')
      expect(warnings[1]).toContain('读取失败')
    } finally {
      void noPrimary.stop()
      rmSync(noPrimaryDir, { recursive: true, force: true })
    }
  })

  it('m-4:令牌簿损坏 → 用户令牌 fail-closed(401)且告警一次;恢复后可重新鉴权', async () => {
    const validBook = readFileSync(tokensFile, 'utf8')
    logs.length = 0
    writeFileSync(tokensFile, '{ broken json')
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${base()}/api/tools`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
          body: '{"name":"browser_snapshot","args":{}}',
        })
        expect(res.status).toBe(401)
      }
      // 主 token 仍可用(不依赖令牌簿)
      const primary = await fetch(`${base()}/api/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-primary' },
        body: '{"name":"browser_snapshot","args":{}}',
      })
      expect(primary.status).toBe(200)
      const warnings = logs.filter(line => line.includes('fail-closed'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('JSON 解析失败')
      // 告警不落令牌值
      expect(logs.join('\n')).not.toContain('tok-user-7-a')
    } finally {
      writeFileSync(tokensFile, validBook)
    }
    const restored = await fetch(`${base()}/api/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
      body: '{"name":"browser_snapshot","args":{}}',
    })
    expect(restored.status).toBe(200)
  })

  it('m-4:持续结构异常只告警一次,恢复合法后重置,再次异常重新告警', async () => {
    const validBook = readFileSync(tokensFile, 'utf8')
    const callUser = () => fetch(`${base()}/api/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-token': 'tok-user-7-a' },
      body: '{"name":"browser_snapshot","args":{}}',
    })
    try {
      logs.length = 0
      // v2 users 结构非法（非 null 非数组对象要求）：连续请求持续 fail-closed，告警只打一次
      writeFileSync(tokensFile, JSON.stringify({ version: 2, users: 'oops' }))
      for (let i = 0; i < 3; i += 1) {
        expect((await callUser()).status).toBe(401)
      }
      let warnings = logs.filter(line => line.includes('fail-closed'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('顶层结构非法')

      // 恢复合法簿（完整结构校验成功后重置告警标志）→ 用户令牌恢复可用
      writeFileSync(tokensFile, validBook)
      expect((await callUser()).status).toBe(200)

      // 再次同类结构异常 → 重新告警一次（不是永久静默）
      writeFileSync(tokensFile, JSON.stringify({ version: 2, users: ['broken'] }))
      for (let i = 0; i < 2; i += 1) {
        expect((await callUser()).status).toBe(401)
      }
      warnings = logs.filter(line => line.includes('fail-closed'))
      expect(warnings).toHaveLength(2)
      expect(warnings[1]).toContain('顶层结构非法')
    } finally {
      writeFileSync(tokensFile, validBook)
    }
  })
})
