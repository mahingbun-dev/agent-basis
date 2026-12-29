/**
 * multipart 流式解析器单测(78 号 §4.2 I27 + I20/I21/I23 的解析层覆盖):
 * boundary/头解析、CRLF 边界、引号转义文件名、filename* UTF-8、字段限长、文件上限、总上限、
 * 字段乱序、多文件 part、缺 boundary/非 multipart、abort 清理临时文件。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  decodeRfc5987, parseContentDisposition, parseMultipartContentType, parsePartHeaders,
  parseMultipartRequest, preferredFilename, MULTIPART_FIELD_MAX_BYTES, MULTIPART_DRAIN_MAX_BYTES,
} from '../src/multipart.ts'

function multipartBody(boundary: string, parts: Array<{ headers: string; payload: Buffer | string }>, close = true): Buffer {
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n${part.headers}\r\n\r\n`, 'utf8'))
    chunks.push(Buffer.isBuffer(part.payload) ? part.payload : Buffer.from(part.payload, 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  if (close) chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

function reqOf(body: Buffer, chunkSize?: number): PassThrough {
  const stream = new PassThrough()
  if (chunkSize === undefined) {
    stream.end(body)
  } else {
    let offset = 0
    const pushNext = (): void => {
      if (offset >= body.length) {
        stream.end()
        return
      }
      const next = body.subarray(offset, offset + chunkSize)
      offset += chunkSize
      if (!stream.write(next)) stream.once('drain', pushNext)
      else setImmediate(pushNext)
    }
    setImmediate(pushNext)
  }
  return stream
}

describe('multipart 纯函数解析', () => {
  it('parseMultipartContentType: boundary 引号/大小写/缺省', () => {
    expect(parseMultipartContentType('multipart/form-data; boundary=abc123')).toEqual({ boundary: 'abc123' })
    expect(parseMultipartContentType('Multipart/Form-Data; charset=utf-8; BOUNDARY="a b"')).toEqual({ boundary: 'a b' })
    expect(parseMultipartContentType('multipart/form-data')).toBeUndefined()
    expect(parseMultipartContentType('application/json; boundary=x')).toBeUndefined()
    expect(parseMultipartContentType('multipart/form-data; boundary=')).toBeUndefined()
    expect(parseMultipartContentType(undefined)).toBeUndefined()
  })

  it('parseContentDisposition: 引号转义/参数大小写/filename*', () => {
    expect(parseContentDisposition('form-data; name="file"; filename="a.txt"')).toEqual({
      disposition: 'form-data', name: 'file', filename: 'a.txt',
    })
    expect(parseContentDisposition('FORM-DATA; NAME=file; FILENAME="a \\"b\\".txt"')).toEqual({
      disposition: 'form-data', name: 'file', filename: 'a "b".txt',
    })
    expect(parseContentDisposition("form-data; name=\"file\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md")).toEqual({
      disposition: 'form-data', name: 'file', filenameStar: "UTF-8''%E6%8A%A5%E5%91%8A.md",
    })
    expect(parseContentDisposition('')).toBeUndefined()
  })

  it('decodeRfc5987 / preferredFilename', () => {
    expect(decodeRfc5987("UTF-8''%E6%8A%A5%E5%91%8A.md")).toBe('报告.md')
    expect(decodeRfc5987("utf-8'zh'%E4%B8%AD.txt")).toBe('中.txt')
    expect(decodeRfc5987("ISO-8859-1''%E9.txt")).toBe('é.txt')
    expect(decodeRfc5987("UTF-8''%E6%8A")).toBeUndefined()
    expect(decodeRfc5987('bad')).toBeUndefined()
    expect(preferredFilename({ filename: 'fallback.txt', filenameStar: "UTF-8''%E6%8A%A5.txt" })).toBe('报.txt')
    expect(preferredFilename({ filename: 'fallback.txt' })).toBe('fallback.txt')
    expect(preferredFilename({ filename: 'fallback.txt', filenameStar: 'garbage' })).toBe('fallback.txt')
  })

  it('parsePartHeaders: part 头大小写与缺失 Content-Disposition', () => {
    expect(parsePartHeaders('content-disposition: form-data; name="sessionId"\r\ncontent-type: text/plain')).toEqual({
      disposition: 'form-data', name: 'sessionId',
    })
    expect(parsePartHeaders('Content-Type: text/plain')).toBeUndefined()
    expect(parsePartHeaders('Content-Disposition: attachment; name="x"')).toBeUndefined()
    expect(parsePartHeaders('bad header line')).toBeUndefined()
  })
})

describe('parseMultipartRequest', () => {
  let dir: string

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eterna-multipart-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('正常顺序与字段乱序(file 先行)均解析成功', async () => {
    const boundary = '----xyz123'
    const body = multipartBody(boundary, [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-1' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain', payload: 'hello world' },
    ])
    const res = await parseMultipartRequest(reqOf(body) as unknown as import('node:http').IncomingMessage,
      `multipart/form-data; boundary=${boundary}`, { maxFileBytes: 1024, tempDir: dir })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.multipart.fields.get('sessionId')).toBe('s-1')
    expect(res.multipart.fields.get('targetDir')).toBe('docs')
    expect(res.multipart.file?.filename).toBe('a.txt')
    expect(res.multipart.file?.bytes).toBe(11)
    expect(readFileSync(res.multipart.file!.tempPath, 'utf8')).toBe('hello world')
    rmSync(res.multipart.file!.tempPath, { force: true })

    const shuffled = multipartBody(boundary, [
      { headers: 'Content-Disposition: form-data; name="file"; filename="b.bin"', payload: 'xyz' },
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-2' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: '' },
    ])
    const res2 = await parseMultipartRequest(reqOf(shuffled) as unknown as import('node:http').IncomingMessage,
      `multipart/form-data; boundary=${boundary}`, { maxFileBytes: 1024, tempDir: dir })
    expect(res2.ok).toBe(true)
    if (!res2.ok) return
    expect(res2.multipart.fields.get('sessionId')).toBe('s-2')
    expect(res2.multipart.fields.get('targetDir')).toBe('')
    expect(readFileSync(res2.multipart.file!.tempPath, 'utf8')).toBe('xyz')
    rmSync(res2.multipart.file!.tempPath, { force: true })
  })

  it('分片流式输入(chunkSize=3)+ CRLF 内嵌内容', async () => {
    const boundary = 'b'
    const payload = Buffer.from('line1\r\n--notboundary\r\nline3')
    const body = multipartBody(boundary, [
      { headers: 'Content-Disposition: form-data; name="file"; filename="x.txt"', payload },
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's' },
    ])
    const res = await parseMultipartRequest(reqOf(body, 3) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b', { maxFileBytes: 1024, tempDir: dir })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(readFileSync(res.multipart.file!.tempPath)).toEqual(payload)
    // 临时文件权限 0o600
    const { statSync } = await import('node:fs')
    expect(statSync(res.multipart.file!.tempPath).mode & 0o777).toBe(0o600)
    rmSync(res.multipart.file!.tempPath, { force: true })
  })

  it('filename* UTF-8 中文名保留', async () => {
    const body = multipartBody('bb', [
      { headers: "Content-Disposition: form-data; name=\"file\"; filename=\"fallback.txt\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md", payload: 'x' },
    ])
    const res = await parseMultipartRequest(reqOf(body) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=bb', { maxFileBytes: 1024, tempDir: dir })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(preferredFilename(res.multipart.file!)).toBe('报告.md')
    rmSync(res.multipart.file!.tempPath, { force: true })
  })

  it('缺 boundary / 非 multipart / 无 file part / 两个 file part / 截断体', async () => {
    const req = (): import('node:http').IncomingMessage => reqOf(Buffer.from('x')) as unknown as import('node:http').IncomingMessage
    expect(await parseMultipartRequest(req(), 'application/json', { maxFileBytes: 10, tempDir: dir })).toMatchObject({ ok: false, code: 'bad-request' })
    expect(await parseMultipartRequest(req(), 'multipart/form-data', { maxFileBytes: 10, tempDir: dir })).toMatchObject({ ok: false, code: 'bad-request' })

    const noFile = multipartBody('b1', [{ headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's' }])
    const noFileRes = await parseMultipartRequest(reqOf(noFile) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b1', { maxFileBytes: 10, tempDir: dir })
    expect(noFileRes.ok).toBe(true)
    if (noFileRes.ok) expect(noFileRes.multipart.file).toBeUndefined()

    const twoFiles = multipartBody('b2', [
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="b.txt"', payload: 'b' },
    ])
    const twoRes = await parseMultipartRequest(reqOf(twoFiles) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b2', { maxFileBytes: 10, tempDir: dir })
    expect(twoRes).toMatchObject({ ok: false, code: 'bad-request' })
    expect(readdirSync(dir)).toEqual([])

    const truncated = multipartBody('b3', [
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'abcdef' },
    ], false)
    const truncRes = await parseMultipartRequest(reqOf(truncated) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b3', { maxFileBytes: 100, tempDir: dir })
    expect(truncRes).toMatchObject({ ok: false, code: 'bad-request' })
    expect(readdirSync(dir)).toEqual([])
  })

  it('超长字段 → bad-request;文件超限 → too-large;总上限 → too-large;均清理临时文件', async () => {
    const bigField = multipartBody('b4', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 'x'.repeat(MULTIPART_FIELD_MAX_BYTES + 1) },
    ])
    const fieldRes = await parseMultipartRequest(reqOf(bigField) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b4', { maxFileBytes: 1024, tempDir: dir })
    expect(fieldRes).toMatchObject({ ok: false, code: 'bad-request' })

    const overFile = multipartBody('b5', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="big.bin"', payload: Buffer.alloc(2048, 1) },
    ])
    const fileRes = await parseMultipartRequest(reqOf(overFile) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b5', { maxFileBytes: 1024, tempDir: dir })
    expect(fileRes).toMatchObject({ ok: false, code: 'too-large' })
    expect(readdirSync(dir)).toEqual([])

    const overTotal = multipartBody('b6', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.bin"', payload: Buffer.alloc(1000, 1) },
    ])
    const totalRes = await parseMultipartRequest(reqOf(overTotal) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=b6', { maxFileBytes: 1000, maxTotalBytes: 1100, tempDir: dir })
    expect(totalRes).toMatchObject({ ok: false, code: 'too-large' })
    expect(readdirSync(dir)).toEqual([])
  })

  it('重复 sessionId / targetDir 字段 → bad-request 且清理临时文件;其它字段仍 last-wins', async () => {
    const dupSession = multipartBody('bd1', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-1' },
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-2' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    const r1 = await parseMultipartRequest(reqOf(dupSession) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=bd1', { maxFileBytes: 1024, tempDir: dir })
    expect(r1).toMatchObject({ ok: false, code: 'bad-request' })
    expect(readdirSync(dir)).toEqual([])

    const dupTarget = multipartBody('bd2', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-1' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'a' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'b' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    const r2 = await parseMultipartRequest(reqOf(dupTarget) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=bd2', { maxFileBytes: 1024, tempDir: dir })
    expect(r2).toMatchObject({ ok: false, code: 'bad-request' })

    const otherDup = multipartBody('bd3', [
      { headers: 'Content-Disposition: form-data; name="sessionId"', payload: 's-1' },
      { headers: 'Content-Disposition: form-data; name="targetDir"', payload: 'docs' },
      { headers: 'Content-Disposition: form-data; name="extra"', payload: '1' },
      { headers: 'Content-Disposition: form-data; name="extra"', payload: '2' },
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', payload: 'a' },
    ])
    const r3 = await parseMultipartRequest(reqOf(otherDup) as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=bd3', { maxFileBytes: 1024, tempDir: dir })
    expect(r3.ok).toBe(true)
    if (r3.ok) {
      expect(r3.multipart.fields.get('extra')).toBe('2')
      rmSync(r3.multipart.file!.tempPath, { force: true })
    }
  })

  it('M1 提前失败(超限/畸形)仍 drain 剩余字节直到请求结束再返回失败', async () => {
    const boundary = 'bm1'
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\ns-1\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n\r\n`,
      'utf8',
    )
    const stream = new PassThrough()
    let ended = false
    const pending = parseMultipartRequest(stream as unknown as import('node:http').IncomingMessage,
      `multipart/form-data; boundary=${boundary}`, { maxFileBytes: 100, tempDir: dir })
    void pending.then(() => { ended = true })
    stream.write(head)
    stream.write(Buffer.alloc(200, 1)) // 超限 → 判定失败 early
    await new Promise(r => setTimeout(r, 20))
    expect(ended).toBe(false) // 未提前返回
    stream.write(Buffer.alloc(50_000, 2)) // 继续发送,仍在阈值内被丢弃
    await new Promise(r => setTimeout(r, 20))
    expect(ended).toBe(false)
    stream.end()
    const res = await pending
    expect(res).toMatchObject({ ok: false, code: 'too-large' })
    expect(ended).toBe(true)
    expect(readdirSync(dir)).toEqual([])

    // 畸形边界同样 drain
    const badStream = new PassThrough()
    const badPending = parseMultipartRequest(badStream as unknown as import('node:http').IncomingMessage,
      'multipart/form-data; boundary=bad', { maxFileBytes: 100, tempDir: dir })
    badStream.write(Buffer.from('--bad\r\nContent-Disposition: form-data; name="x"\r\n\r\nabc\r\n--bad!!'))
    badStream.write(Buffer.alloc(10_000, 3))
    badStream.end()
    expect(await badPending).toMatchObject({ ok: false, code: 'bad-request' })
  })

  it('M1 失败后丢弃量超过阈值才主动关闭连接并返回原失败', async () => {
    expect(MULTIPART_DRAIN_MAX_BYTES).toBe(8 * 1024 * 1024)
    const boundary = 'bm2'
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n\r\n`,
      'utf8',
    )
    const stream = new PassThrough()
    const pending = parseMultipartRequest(stream as unknown as import('node:http').IncomingMessage,
      `multipart/form-data; boundary=${boundary}`, { maxFileBytes: 10, tempDir: dir, drainMaxBytes: 1000 })
    stream.write(head)
    stream.write(Buffer.alloc(50, 1))
    await new Promise(r => setTimeout(r, 10))
    stream.write(Buffer.alloc(2000, 2))
    expect(await pending).toMatchObject({ ok: false, code: 'too-large' })
    expect(stream.destroyed).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  it('abort/中途断开 → aborted 且清理临时文件', async () => {
    const boundary = 'bab'
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\n` + 'x'.repeat(500),
      'utf8',
    )
    const stream = new PassThrough()
    const pending = parseMultipartRequest(stream as unknown as import('node:http').IncomingMessage,
      `multipart/form-data; boundary=${boundary}`, { maxFileBytes: 1024, tempDir: dir })
    stream.write(head)
    await new Promise(r => setTimeout(r, 10))
    expect(readdirSync(dir).length).toBe(1)
    stream.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
    const res = await pending
    expect(res).toMatchObject({ ok: false, code: 'aborted' })
    expect(readdirSync(dir)).toEqual([])
    expect(existsSync(dir)).toBe(true)
  })
})
