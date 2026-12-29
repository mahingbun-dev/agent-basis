/**
 * workspace-files upload 精确路由集成测试(78 号 §4.2 I01–I05/I16–I26):
 * 真实 HTTP 服务 + createWorkspaceFileUploadHandler;覆盖正常/字段乱序/filename* UTF-8/fakepath/
 * 400/413/409/abort/越界/>2 MiB 文件/独立限流/审计 bytes。
 */
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import type { AccessDeps } from '../src/routes.ts'
import { createWorkspaceFileUploadHandler, DEFAULT_UPLOAD_RATE_PER_MINUTE } from '../src/workspace-files-routes.ts'

interface UploadPart {
  headers: string
  payload: Buffer | string
}

function multipartBody(boundary: string, parts: UploadPart[]): Buffer {
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n${part.headers}\r\n\r\n`, 'utf8'))
    chunks.push(Buffer.isBuffer(part.payload) ? part.payload : Buffer.from(part.payload, 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

describe('workspace-files upload 精确路由', () => {
  let base: string
  let store: UserStore
  let session: SessionService
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let aliceCookie: string
  let aliceId: number
  let accountRoot: string
  let server: ReturnType<typeof createServer>
  let port: number

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'eterna-wsf-upload-'))
    store = new UserStore(join(base, 'users.db'))
    session = new SessionService(Buffer.from('wsf-upload-test-secret-000000'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    aliceId = alice.user.id
    accountRoot = join(base, 'tenant', 'alice')
    mkdirSync(accountRoot, { recursive: true })
    store.recordSession('s-alice', alice.user.id, null)
    auditEvents = []
    deps = {
      store,
      session,
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(30, 60_000),
      audit: event => auditEvents.push(event),
      bridgeHome: origin => origin,
      dataDir: base,
      provisionWorkspace: async () => {},
      tenantRoot: join(base, 'tenant'),
      uploadWindow: new SlidingWindow(60, 60_000),
      workspaceFilesUploadMaxBytes: 1024 * 1024,
    }
    aliceCookie = `eterna_session=${session.issue({ userId: alice.user.id, passwordVersion: alice.user.passwordVersion })}`
    server = createServer((req, res) => { void createWorkspaceFileUploadHandler(deps)(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    store.close()
    rmSync(base, { recursive: true, force: true })
  })

  async function postRaw(body: Buffer, headers: Record<string, string> = {}, method = 'POST'): Promise<{ status: number; headers: Record<string, string>; body: Record<string, unknown> }> {
    const response = await fetch(`http://127.0.0.1:${port}/access/api/workspace-files/upload`, {
      method,
      headers: {
        origin: `http://127.0.0.1:${port}`,
        cookie: aliceCookie,
        'content-type': 'multipart/form-data; boundary=testboundary',
        ...headers,
      },
      ...(method === 'GET' ? {} : { body: new Uint8Array(body) }),
    })
    const hdrs: Record<string, string> = {}
    response.headers.forEach((value, name) => { hdrs[name] = value })
    const parsed = await response.json().catch(() => ({})) as Record<string, unknown>
    return { status: response.status, headers: hdrs, body: parsed }
  }

  function standardParts(overrides: { parts?: UploadPart[]; file?: Buffer | string; filename?: string } = {}): Buffer {
    return multipartBody('testboundary', overrides.parts ?? [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: `Content-Disposition: form-data; name="file"; filename="${overrides.filename ?? 'a.txt'}"`, payload: overrides.file ?? 'hello' },
    ])
  }

  it('I01 非 POST → 405 method-not-allowed', async () => {
    const res = await postRaw(Buffer.alloc(0), {}, 'GET')
    expect(res.status).toBe(405)
    expect(res.body['error']).toBe('workspace-files/method-not-allowed')
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('I02/I03 跨源与 Origin:null → 403 forbidden', async () => {
    for (const origin of ['http://evil.example', 'null']) {
      const res = await postRaw(standardParts(), { origin })
      expect(res.status).toBe(403)
      expect(res.body['error']).toBe('workspace-files/forbidden')
    }
  })

  it('I04/I05 未登录/过期 → 401 unauthorized', async () => {
    const noCookie = await postRaw(standardParts(), { cookie: '' })
    expect(noCookie.status).toBe(401)
    expect(noCookie.body['error']).toBe('workspace-files/unauthorized')
    const stale = `eterna_session=${session.issue({ userId: aliceId, passwordVersion: 999 })}`
    const staleRes = await postRaw(standardParts(), { cookie: stale })
    expect(staleRes.status).toBe(401)
  })

  it('I16 upload 正常(sessionId,targetDir,file 顺序):200、落盘、审计 bytes', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const res = await postRaw(standardParts())
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, path: 'docs/a.txt' })
    expect(res.headers['cache-control']).toBe('no-store')
    expect(readFileSync(join(accountRoot, 'docs/a.txt'), 'utf8')).toBe('hello')
    expect(statSync(join(accountRoot, 'docs/a.txt')).mode & 0o777).toBe(0o644)
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.upload')
    expect(event).toMatchObject({ account: 'alice', ok: true })
    expect(event?.detail).toMatchObject({ sessionId: 's-alice', op: 'upload', targetDir: 'docs', dest: 'docs/a.txt', bytes: 5 })
  })

  it('I17 字段乱序(file 先行)仍成功', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const body = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="file"; filename="b.txt"', payload: 'bbb' },
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
    ])
    const res = await postRaw(body)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, path: 'docs/b.txt' })
    expect(readFileSync(join(accountRoot, 'docs/b.txt'), 'utf8')).toBe('bbb')
  })

  it('I18 filename* UTF-8 中文名(NFC 原样落盘)', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const name = '报告-é.md'
    const body = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: `Content-Disposition: form-data; name="file"; filename="fallback.txt"; filename*=UTF-8''${encodeURIComponent(name)}`, payload: 'zh' },
    ])
    const res = await postRaw(body)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, path: `docs/${name}` })
    expect(existsSync(join(accountRoot, 'docs', name))).toBe(true)
  })

  it('I19 filename C:\\fakepath\\a.txt → 落盘 a.txt', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const body = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="C:\\\\fakepath\\\\a.txt"', payload: 'fp' },
    ])
    const res = await postRaw(body)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, path: 'docs/a.txt' })
    expect(readFileSync(join(accountRoot, 'docs/a.txt'), 'utf8')).toBe('fp')
  })

  it('I20 无 file part / 两个 file part / 无 boundary / 非 multipart → 400 bad-request', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const noFile = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
    ])
    expect((await postRaw(noFile)).status).toBe(400)
    const twoFiles = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="b.txt"', payload: 'b' },
    ])
    const twoRes = await postRaw(twoFiles)
    expect(twoRes.status).toBe(400)
    expect(twoRes.body['error']).toBe('workspace-files/bad-request')
    const noBoundary = await postRaw(standardParts(), { 'content-type': 'multipart/form-data' })
    expect(noBoundary.status).toBe(400)
    const nonMultipart = await postRaw(standardParts(), { 'content-type': 'application/json' })
    expect(nonMultipart.status).toBe(400)
    expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
  })

  it('I21 超上限(注入小上限)→ 413 too-large,不落目标、无临时残留', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    deps = { ...deps, workspaceFilesUploadMaxBytes: 10 }
    const before = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-')))
    const res = await postRaw(standardParts({ file: 'x'.repeat(100) }))
    expect(res.status).toBe(413)
    expect(res.body['error']).toBe('workspace-files/too-large')
    expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
    await new Promise(r => setTimeout(r, 20))
    const after = readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-') && !before.has(n))
    expect(after).toEqual([])
  })

  it('I22 目标已存在 → 409 already-exists,原文件未覆盖(请求体读完)', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    writeFileSync(join(accountRoot, 'docs/a.txt'), 'old')
    const res = await postRaw(standardParts({ file: 'new-content' }))
    expect(res.status).toBe(409)
    expect(res.body['error']).toBe('workspace-files/already-exists')
    expect(readFileSync(join(accountRoot, 'docs/a.txt'), 'utf8')).toBe('old')
    const event = auditEvents.find(e => e.kind === 'access.workspace-files.upload')
    expect(event?.ok).toBe(false)
    expect(event?.detail?.['code']).toBe('already-exists')
  })

  it('I23 客户端中途断开 → 无目标文件、临时文件清理、无未捕获异常', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const boundary = 'abortboundary'
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\ns-alice\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="targetDir"\r\n\r\ndocs\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.txt"\r\n\r\n` +
      'x'.repeat(4000),
    )
    const before = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-')))
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        host: '127.0.0.1', port, method: 'POST', path: '/access/api/workspace-files/upload',
        headers: {
          origin: `http://127.0.0.1:${port}`,
          cookie: aliceCookie,
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(head.length + 100000),
        },
      })
      req.on('error', () => { resolve() })
      req.write(head, () => {
        setTimeout(() => { req.destroy(); resolve() }, 30)
      })
    })
    await new Promise(r => setTimeout(r, 80))
    expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
    const leftovers = readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-') && !before.has(n))
    expect(leftovers).toEqual([])
  })

  it('I24 targetDir 非目录 / 不存在 / 越界 / 保护目录 / 非法文件名', async () => {
    writeFileSync(join(accountRoot, 'afile.txt'), 'f')
    mkdirSync(join(accountRoot, 'docs'))
    const send = async (targetDir: string, filename = 'a.txt'): Promise<{ status: number; body: Record<string, unknown> }> =>
      postRaw(multipartBody('testboundary', [
        { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
        { headers: 'Content-Disposition: form-data; name="targetDir"', payload: targetDir },
        { headers: `Content-Disposition: form-data; name="file"; filename="${filename}"`, payload: 'x' },
      ]))
    expect((await send('afile.txt')).status).toBe(400)
    expect((await send('afile.txt')).body['error']).toBe('workspace-files/not-directory')
    expect((await send('nodir')).status).toBe(404)
    expect((await send('nodir')).body['error']).toBe('workspace-files/not-found')
    writeFileSync(join(base, 'outside.txt'), 'o')
    mkdirSync(join(base, 'outside-dir'))
    symlinkSync(join(base, 'outside-dir'), join(accountRoot, 'escape'))
    const escape = await send('escape')
    expect(escape.status).toBe(403)
    expect(escape.body['error']).toBe('workspace-files/outside-workspace')
    const badPath = await send('..')
    expect(badPath.status).toBe(400)
    expect(badPath.body['error']).toBe('workspace-files/invalid-path')
    // 契约决策 #2:targetDir 在 .eterna 下 → 403 forbidden
    const protectedDir = await send('.eterna')
    expect(protectedDir.status).toBe(403)
    expect(protectedDir.body['error']).toBe('workspace-files/forbidden')
    const protectedSub = await send('.eterna/sub')
    expect(protectedSub.status).toBe(403)
    expect(protectedSub.body['error']).toBe('workspace-files/forbidden')
    // 上传文件名 .eterna / .eterna-upload-* → 400 invalid-name(系统保留名)
    for (const reserved of ['.eterna', '.eterna-upload-x']) {
      const reservedRes = await send('docs', reserved)
      expect(reservedRes.status).toBe(400)
      expect(reservedRes.body['error']).toBe('workspace-files/invalid-name')
    }
    const badName = await send('docs', 'CON')
    expect(badName.status).toBe(400)
    expect(badName.body['error']).toBe('workspace-files/invalid-name')
    // 会话不属于本人 → 404
    mkdirSync(join(accountRoot, 'x'))
  })

  it('I25 >2 MiB 文件(3 MiB)upload 成功、磁盘字节一致', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    deps = { ...deps, workspaceFilesUploadMaxBytes: 8 * 1024 * 1024 }
    const server2 = createServer((req, res) => { void createWorkspaceFileUploadHandler(deps)(req, res) })
    await new Promise<void>((resolve) => { server2.listen(0, '127.0.0.1', resolve) })
    const port2 = (server2.address() as AddressInfo).port
    try {
      const payload = Buffer.alloc(3 * 1024 * 1024, 0xab)
      const body = standardParts({ file: payload })
      const response = await fetch(`http://127.0.0.1:${port2}/access/api/workspace-files/upload`, {
        method: 'POST',
        headers: {
          origin: `http://127.0.0.1:${port2}`,
          cookie: aliceCookie,
          'content-type': 'multipart/form-data; boundary=testboundary',
        },
        body: new Uint8Array(body),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true, path: 'docs/a.txt' })
      expect(statSync(join(accountRoot, 'docs/a.txt')).size).toBe(payload.length)
    } finally {
      server2.closeAllConnections()
      await new Promise<void>((resolve) => { server2.close(() => { resolve() }) })
    }
  })

  it('I26 独立限流窗口:第 61 次 → 429(默认 60/min/IP 常量)', async () => {
    expect(DEFAULT_UPLOAD_RATE_PER_MINUTE).toBe(60)
    mkdirSync(join(accountRoot, 'docs'))
    deps = { ...deps, uploadWindow: new SlidingWindow(2, 60_000) }
    const localServer = createServer((req, res) => { void createWorkspaceFileUploadHandler(deps)(req, res) })
    await new Promise<void>((resolve) => { localServer.listen(0, '127.0.0.1', resolve) })
    const localPort = (localServer.address() as AddressInfo).port
    try {
      const send = async (): Promise<number> => {
        const response = await fetch(`http://127.0.0.1:${localPort}/access/api/workspace-files/upload`, {
          method: 'POST',
          headers: {
            origin: `http://127.0.0.1:${localPort}`,
            cookie: aliceCookie,
            'content-type': 'multipart/form-data; boundary=testboundary',
          },
          body: new Uint8Array(standardParts({ filename: `f-${Math.random().toString(36).slice(2)}.txt` })),
        })
        await response.text()
        return response.status
      }
      expect(await send()).toBe(200)
      expect(await send()).toBe(200)
      expect(await send()).toBe(429)
    } finally {
      localServer.closeAllConnections()
      await new Promise<void>((resolve) => { localServer.close(() => { resolve() }) })
    }
  })

  it('M1 慢速分块超限上传仍收到 413(无 EPIPE/连接重置)', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    deps = { ...deps, workspaceFilesUploadMaxBytes: 4096 }
    const localServer = createServer((req, res) => { void createWorkspaceFileUploadHandler(deps)(req, res) })
    await new Promise<void>((resolve) => { localServer.listen(0, '127.0.0.1', resolve) })
    const localPort = (localServer.address() as AddressInfo).port
    try {
      const boundary = 'slowboundary'
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\ns-alice\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="targetDir"\r\n\r\ndocs\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.bin"\r\n\r\n`,
        'utf8',
      )
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
      const oversized = Buffer.alloc(200 * 1024, 0x61)
      const result = await new Promise<{ status: number; body: Record<string, unknown>; error?: string }>((resolve) => {
        const req = httpRequest({
          host: '127.0.0.1', port: localPort, method: 'POST', path: '/access/api/workspace-files/upload',
          headers: {
            origin: `http://127.0.0.1:${localPort}`,
            cookie: aliceCookie,
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'transfer-encoding': 'chunked',
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => { chunks.push(c) })
          res.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
            resolve({ status: res.statusCode ?? 0, body: parsed })
          })
        })
        req.on('error', (error: Error & { code?: string }) => { resolve({ status: -1, body: {}, error: error.code ?? error.message }) })
        // 慢速分块写入,必须在判定超限后继续排空而不被服务端提前关闭导致 EPIPE
        const payload = Buffer.concat([head, oversized, tail])
        let offset = 0
        const writeNext = (): void => {
          if (offset >= payload.length) {
            req.end()
            return
          }
          const next = payload.subarray(offset, offset + 8192)
          offset += 8192
          req.write(next, () => { setTimeout(writeNext, 2) })
        }
        req.on('socket', () => { writeNext() })
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(413)
      expect(result.body['error']).toBe('workspace-files/too-large')
      expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
      // M2:解析阶段 413 也写审计(已通过登录)
      const event = auditEvents.find(e => e.kind === 'access.workspace-files.upload')
      expect(event).toMatchObject({ account: 'alice', ok: false })
      expect(event?.detail?.['code']).toBe('too-large')
    } finally {
      localServer.closeAllConnections()
      await new Promise<void>((resolve) => { localServer.close(() => { resolve() }) })
    }
  })

  it('M1b 回归:超限失败后剩余请求体 >8 MiB → 服务端主动断连(客户端见 ECONNRESET/EPIPE、无 HTTP 状态),审计仍写 too-large 且无残留', async () => {
    // 架构师裁决:失败判定后最多 drain 8 MiB(让普通客户端读完拿到 413);恶意超长残余流超过 8 MiB 时
    // 服务端 req.destroy() 主动断连,客户端表现为连接重置/EPIPE 且收不到 HTTP 状态码,防止无限流占住连接。
    mkdirSync(join(accountRoot, 'docs'))
    deps = { ...deps, workspaceFilesUploadMaxBytes: 4096 }
    const localServer = createServer((req, res) => { void createWorkspaceFileUploadHandler(deps)(req, res) })
    await new Promise<void>((resolve) => { localServer.listen(0, '127.0.0.1', resolve) })
    const localPort = (localServer.address() as AddressInfo).port
    const before = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-')))
    try {
      const boundary = 'drainoverboundary'
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\ns-alice\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="targetDir"\r\n\r\ndocs\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.bin"\r\n\r\n`,
        'utf8',
      )
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
      // 超过 maxFileBytes(4096) 判定失败后仍需 drain >8 MiB 才触发主动断连
      const payload = Buffer.alloc(9 * 1024 * 1024, 0x62)
      const result = await new Promise<{ status: number; error?: string }>((resolve) => {
        const req = httpRequest({
          host: '127.0.0.1', port: localPort, method: 'POST', path: '/access/api/workspace-files/upload',
          headers: {
            origin: `http://127.0.0.1:${localPort}`,
            cookie: aliceCookie,
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'transfer-encoding': 'chunked',
          },
        }, (res) => {
          res.resume()
          res.on('end', () => { resolve({ status: res.statusCode ?? 0 }) })
          res.on('error', (error: Error & { code?: string }) => { resolve({ status: -1, error: error.code ?? error.message }) })
        })
        req.on('error', (error: Error & { code?: string }) => { resolve({ status: -1, error: error.code ?? error.message }) })
        const chunks = [head, payload, tail]
        let ci = 0
        let offset = 0
        let stopped = false
        const writeNext = (): void => {
          if (stopped) return
          if (ci >= chunks.length) { req.end(); return }
          const current = chunks[ci] as Buffer
          if (offset >= current.length) { ci += 1; offset = 0; writeNext(); return }
          const next = current.subarray(offset, offset + 64 * 1024)
          offset += 64 * 1024
          const onError = (): void => { stopped = true }
          req.once('error', onError)
          req.write(next, () => {
            req.off('error', onError)
            setTimeout(writeNext, 1)
          })
        }
        req.on('socket', () => { writeNext() })
      })
      // 客户端看到连接被重置/EPIPE,没有 HTTP 状态码(>8 MiB 残余流的既定行为)
      expect(result.status).toBe(-1)
      expect(['ECONNRESET', 'EPIPE']).toContain(result.error)
      await new Promise(r => setTimeout(r, 50))
      expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
      const event = auditEvents.find(e => e.kind === 'access.workspace-files.upload')
      expect(event).toMatchObject({ account: 'alice', ok: false })
      expect(event?.detail?.['code']).toBe('too-large')
      const leftovers = readdirSync(tmpdir()).filter(n => n.startsWith('eterna-upload-') && !before.has(n))
      expect(leftovers).toEqual([])
    } finally {
      localServer.closeAllConnections()
      await new Promise<void>((resolve) => { localServer.close(() => { resolve() }) })
    }
  })

  it('回归:.eterna 别名符号链接 upload → 403 forbidden(含子目录)', async () => {
    mkdirSync(join(accountRoot, '.eterna/sub'), { recursive: true })
    writeFileSync(join(accountRoot, '.eterna/state.db'), 'STATE')
    mkdirSync(join(accountRoot, 'docs'))
    symlinkSync(join(accountRoot, '.eterna'), join(accountRoot, 'alias'))
    const aliasRes = await postRaw(multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'alias' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="x.txt"', payload: 'x' },
    ]))
    expect(aliasRes.status).toBe(403)
    expect(aliasRes.body['error']).toBe('workspace-files/forbidden')
    expect(existsSync(join(accountRoot, '.eterna/x.txt'))).toBe(false)
    expect(readFileSync(join(accountRoot, '.eterna/state.db'), 'utf8')).toBe('STATE')
    const aliasSubRes = await postRaw(multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'alias/sub' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="y.txt"', payload: 'y' },
    ]))
    expect(aliasSubRes.status).toBe(403)
    expect(aliasSubRes.body['error']).toBe('workspace-files/forbidden')
    expect(existsSync(join(accountRoot, '.eterna/sub/y.txt'))).toBe(false)
  })

  it('回归:登录后异常仍用入口登录用户写 internal 审计(不重新解析 cookie);临时文件清理', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    auditEvents.length = 0
    let resolveCalls = 0
    const origResolve = session.resolveUser.bind(session)
    const resolveSpy = vi.spyOn(session, 'resolveUser').mockImplementation((cookie: string | undefined) => {
      resolveCalls += 1
      return resolveCalls === 1 ? origResolve(cookie) : undefined
    })
    vi.spyOn(store, 'sessionOwner').mockImplementation(() => { throw new Error('boom') })
    expect(resolveSpy).toBeDefined()
    try {
      const res = await postRaw(standardParts())
      expect(res.status).toBe(500)
      expect(res.body['error']).toBe('workspace-files/internal')
      expect(resolveCalls).toBe(1)
      const event = auditEvents.find(e => e.kind === 'access.workspace-files.upload')
      expect(event).toMatchObject({ account: 'alice', ok: false })
      expect(event?.detail).toMatchObject({ op: 'upload', code: 'internal' })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('M2 登录后失败(解析失败/缺字段/重复字段)均写审计;登录前 405/403/429/401 不写审计', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    auditEvents.length = 0
    // 登录前阶段不写审计
    expect((await postRaw(Buffer.alloc(0), {}, 'GET')).status).toBe(405)
    expect((await postRaw(standardParts(), { origin: 'http://evil.example' })).status).toBe(403)
    expect((await postRaw(standardParts(), { cookie: '' })).status).toBe(401)
    expect(auditEvents).toEqual([])
    // 非 multipart 解析失败 → 401 之后,写审计 bad-request
    expect((await postRaw(standardParts(), { 'content-type': 'application/json' })).status).toBe(400)
    expect(auditEvents.at(-1)).toMatchObject({ kind: 'access.workspace-files.upload', account: 'alice', ok: false })
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // 缺 sessionId
    const missingSession = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    expect((await postRaw(missingSession)).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // 缺 targetDir
    const missingTarget = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    expect((await postRaw(missingTarget)).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // 缺 file part
    const noFile = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
    ])
    expect((await postRaw(noFile)).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // 重复 sessionId
    const dupSession = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    expect((await postRaw(dupSession)).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('bad-request')
    // 空文件名 → invalid-name 审计
    const emptyName = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-alice' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename=""', payload: 'a' },
    ])
    expect((await postRaw(emptyName)).status).toBe(400)
    expect(auditEvents.at(-1)?.detail?.['code']).toBe('invalid-name')
  })

  it('缺 sessionId / targetDir 字段 → 400 bad-request;sessionId 非本人 → 404', async () => {
    mkdirSync(join(accountRoot, 'docs'))
    const missingSession = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    expect((await postRaw(missingSession)).status).toBe(400)
    const otherSession = multipartBody('testboundary', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-other' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    const res = await postRaw(otherSession)
    expect(res.status).toBe(404)
    expect(res.body['error']).toBe('workspace-files/not-found')
    expect(readdirSync(join(accountRoot, 'docs'))).toEqual([])
  })
})
