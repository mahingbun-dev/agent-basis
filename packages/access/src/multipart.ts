/**
 * 最小流式 multipart/form-data 解析器(77 号 §4.6/§7.3,78 号 S3)。
 *
 * 设计约束:
 * - 不依赖 part 顺序:字段与文件 part 任意顺序均可;
 * - 文件 part 流式写入 os.tmpdir() 下 `eterna-upload-<rand>`(0o600),不依赖内存缓冲;
 * - 其它字段(如 sessionId/targetDir)收集上限 4 KiB,超限 → bad-request;
 * - 单文件上限 / 总请求体上限(默认文件上限 + 64 KiB),超限 → too-large 并清理临时文件;
 * - 客户端中途断开(aborted/close)→ 清理临时文件并返回 aborted;
 * - 仅解析,不落目标目录(鉴权/归属/targetDir 校验由路由层完成,避免鉴权前写用户目录)。
 */
import { randomBytes } from 'node:crypto'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 普通表单字段单字段上限(§4.6)。 */
export const MULTIPART_FIELD_MAX_BYTES = 4096
/** 总请求体相对文件上限的余量(sessionId/targetDir/multipart 头尾,§5.5)。 */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024
/** part 头块上限(防恶意超长头)。 */
export const MULTIPART_HEADER_MAX_BYTES = 16 * 1024
/** os.tmpdir() 临时文件前缀(与目标目录内 `.eterna-upload-` 区分)。 */
export const MULTIPART_TEMP_PREFIX = 'eterna-upload-'
/**
 * 提前失败(超限/格式错误)后仍继续 drain 丢弃请求体的上限:失败判定后再收到超过 8 MiB 才主动关闭连接
 * (PR #250 M1:让慢速客户端能读完响应拿到 413/400,避免浏览器 fetch 连接重置)。
 */
export const MULTIPART_DRAIN_MAX_BYTES = 8 * 1024 * 1024
/** 出现重复时视为非法请求的必填字段(PR #250 建议项)。 */
const DUPLICATE_REJECT_FIELDS: ReadonlySet<string> = new Set(['sessionId', 'targetDir'])

export interface MultipartLimits {
  readonly maxFileBytes: number
  readonly maxTotalBytes?: number | undefined
  readonly maxFieldBytes?: number | undefined
  readonly tempDir?: string | undefined
  /** 失败判定后继续 drain 的最大字节数(默认 MULTIPART_DRAIN_MAX_BYTES)。 */
  readonly drainMaxBytes?: number | undefined
}

export interface ParsedMultipartFile {
  readonly field: string
  readonly filename?: string | undefined
  readonly filenameStar?: string | undefined
  readonly tempPath: string
  readonly bytes: number
}

export interface ParsedMultipart {
  readonly fields: ReadonlyMap<string, string>
  readonly file?: ParsedMultipartFile | undefined
}

export type MultipartErrorCode = 'bad-request' | 'too-large' | 'aborted' | 'io-error'

export type MultipartParseResult =
  | { readonly ok: true; readonly multipart: ParsedMultipart }
  | { readonly ok: false; readonly code: MultipartErrorCode; readonly message?: string | undefined }

// ── 头解析(纯函数,可单测) ─────────────────────────────────────────────────

/** 按 `;` 切分头参数,尊重引号与反斜杠转义。 */
function splitParams(value: string): string[] {
  const parts: string[] = []
  let current = ''
  let inQuote = false
  let escaped = false
  for (const ch of value) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inQuote && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuote = !inQuote
      current += ch
      continue
    }
    if (ch === ';' && !inQuote) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

/** 去掉引号与反斜杠转义(非引号值原样 trim)。 */
function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  let out = ''
  let escaped = false
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i] ?? ''
    if (escaped) {
      out += ch
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else {
      out += ch
    }
  }
  if (escaped) out += '\\'
  return out
}

/** 解析 `Content-Type: multipart/form-data; boundary=...`;非 multipart 或缺 boundary 返回 undefined。 */
export function parseMultipartContentType(contentType: string | undefined): { readonly boundary: string } | undefined {
  if (typeof contentType !== 'string' || contentType.trim() === '') return undefined
  const parts = splitParams(contentType)
  const mediaType = (parts[0] ?? '').trim().toLowerCase()
  if (mediaType !== 'multipart/form-data') return undefined
  let boundary: string | undefined
  for (const raw of parts.slice(1)) {
    const eq = raw.indexOf('=')
    if (eq < 0) continue
    const name = raw.slice(0, eq).trim().toLowerCase()
    if (name !== 'boundary') continue
    boundary = unquote(raw.slice(eq + 1))
  }
  if (boundary === undefined || boundary === '' || boundary.length > 70) return undefined
  // boundary 不得含控制字符(否则可作为注入/无法匹配)
  if (/[\u0000-\u001f\u007f]/.test(boundary)) return undefined
  return { boundary }
}

export interface ParsedContentDisposition {
  readonly disposition: string
  readonly name?: string | undefined
  readonly filename?: string | undefined
  readonly filenameStar?: string | undefined
}

/** 解析 `Content-Disposition`(参数名大小写不敏感,支持引号转义)。 */
export function parseContentDisposition(value: string | undefined): ParsedContentDisposition | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parts = splitParams(value)
  const disposition = (parts[0] ?? '').trim().toLowerCase()
  let name: string | undefined
  let filename: string | undefined
  let filenameStar: string | undefined
  for (const raw of parts.slice(1)) {
    const eq = raw.indexOf('=')
    if (eq < 0) continue
    const key = raw.slice(0, eq).trim().toLowerCase()
    const val = unquote(raw.slice(eq + 1))
    if (key === 'name') name = val
    else if (key === 'filename') filename = val
    else if (key === 'filename*') filenameStar = val
  }
  return {
    disposition,
    ...(name !== undefined ? { name } : {}),
    ...(filename !== undefined ? { filename } : {}),
    ...(filenameStar !== undefined ? { filenameStar } : {}),
  }
}

/** 解码 RFC 5987 ext-value(`UTF-8''%E6%8A%A5...`);不支持/非法返回 undefined。 */
export function decodeRfc5987(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^([^']*)'([^']*)'(.*)$/u.exec(value)
  if (match === null) return undefined
  const charset = (match[1] ?? '').trim().toLowerCase()
  const encoded = match[3] ?? ''
  try {
    if (charset === 'utf-8' || charset === 'utf8') return decodeURIComponent(encoded)
    if (charset === 'iso-8859-1' || charset === 'latin1') {
      const bytes: number[] = []
      for (let i = 0; i < encoded.length; i += 1) {
        if (encoded[i] === '%' && i + 2 < encoded.length) {
          const hex = encoded.slice(i + 1, i + 3)
          if (!/^[0-9A-Fa-f]{2}$/u.test(hex)) return undefined
          bytes.push(Number.parseInt(hex, 16))
          i += 2
        } else {
          bytes.push(encoded.charCodeAt(i) & 0xff)
        }
      }
      return Buffer.from(bytes).toString('latin1')
    }
  } catch {
    return undefined
  }
  return undefined
}

/** 解析 part 头块(逐行 `Name: value`,大小写不敏感);无 Content-Disposition 返回 undefined。 */
export function parsePartHeaders(headerBlock: string): ParsedContentDisposition | undefined {
  let dispositionHeader: string | undefined
  for (const line of headerBlock.split('\r\n')) {
    if (line === '') continue
    const colon = line.indexOf(':')
    if (colon <= 0) return undefined
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (name === 'content-disposition') dispositionHeader = value
  }
  if (dispositionHeader === undefined) return undefined
  const parsed = parseContentDisposition(dispositionHeader)
  if (parsed === undefined || parsed.disposition !== 'form-data') return undefined
  return parsed
}

/** 取上传文件名原文:filename* (UTF-8 解码成功且非空)优先,否则 filename。 */
export function preferredFilename(
  file: { readonly filename?: string | undefined; readonly filenameStar?: string | undefined },
): string | undefined {
  const star = decodeRfc5987(file.filenameStar)
  if (star !== undefined && star !== '') return star
  return file.filename
}

// ── 流式解析 ────────────────────────────────────────────────────────────────

type FileSink = {
  readonly kind: 'file'
  readonly field: string
  readonly handle: FileHandle
  readonly tempPath: string
  readonly filename?: string | undefined
  readonly filenameStar?: string | undefined
  bytes: number
}

type PartSink =
  | { readonly kind: 'field'; readonly name: string; readonly chunks: Buffer[]; bytes: number }
  | FileSink

function isAbortError(error: unknown, req: IncomingMessage): boolean {
  if (req.destroyed) return true
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
  return code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'aborted'
}

/**
 * 流式解析请求体 multipart。调用方负责在成功/失败后使用或清理 `multipart.file?.tempPath`
 * (本函数失败路径已自行清理临时文件;成功路径临时文件所有权移交调用方)。
 */
export async function parseMultipartRequest(
  req: IncomingMessage,
  contentType: string | undefined,
  limits: MultipartLimits,
): Promise<MultipartParseResult> {
  const ct = parseMultipartContentType(contentType)
  if (ct === undefined) return { ok: false, code: 'bad-request', message: '请求不是合法的 multipart/form-data' }
  const maxFileBytes = limits.maxFileBytes
  const maxFieldBytes = limits.maxFieldBytes ?? MULTIPART_FIELD_MAX_BYTES
  const maxTotalBytes = limits.maxTotalBytes ?? maxFileBytes + MULTIPART_OVERHEAD_BYTES
  const tempDir = limits.tempDir ?? tmpdir()
  const drainMaxBytes = limits.drainMaxBytes ?? MULTIPART_DRAIN_MAX_BYTES
  const boundary = ct.boundary
  const startDelimiter = Buffer.from(`--${boundary}`, 'latin1')
  const bodyDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1')

  let pending: Buffer = Buffer.alloc(0)
  let state: 'start' | 'after-delimiter' | 'headers' | 'body' | 'done' = 'start'
  let sink: PartSink | undefined
  let fileSink: FileSink | undefined
  let fileAssigned = false
  let totalBytes = 0
  const fields = new Map<string, string>()
  const createdTemp: string[] = []

  const closedHandles = new Set<string>()
  const closeHandle = async (candidate: FileSink): Promise<void> => {
    if (closedHandles.has(candidate.tempPath)) return
    closedHandles.add(candidate.tempPath)
    try { await candidate.handle.close() } catch { /* ignore */ }
  }
  const cleanup = async (): Promise<void> => {
    for (const candidate of [sink, fileSink]) {
      if (candidate !== undefined && candidate.kind === 'file') await closeHandle(candidate)
    }
    for (const tempPath of createdTemp) {
      try { await unlink(tempPath) } catch { /* ignore */ }
    }
    sink = undefined
    fileSink = undefined
  }

  const fail = async (code: MultipartErrorCode, message?: string): Promise<MultipartParseResult> => {
    await cleanup()
    return { ok: false, code, ...(message !== undefined ? { message } : {}) }
  }

  /** 把当前 part 的 body 片段写入 sink(返回 false 表示终止解析)。 */
  const deliver = async (chunk: Buffer): Promise<MultipartParseResult | undefined> => {
    if (chunk.length === 0 || sink === undefined) return undefined
    if (sink.kind === 'field') {
      sink.bytes += chunk.length
      if (sink.bytes > maxFieldBytes) return await fail('bad-request', '表单字段过长')
      sink.chunks.push(Buffer.from(chunk))
      return undefined
    }
    if (sink.bytes + chunk.length > maxFileBytes) return await fail('too-large', '文件超过上传大小限制')
    try {
      await sink.handle.write(chunk)
    } catch {
      return await fail('io-error', '临时文件写入失败')
    }
    sink.bytes += chunk.length
    return undefined
  }

  const finishPart = async (): Promise<MultipartParseResult | undefined> => {
    if (sink === undefined) return undefined
    if (sink.kind === 'field') {
      const name = sink.name
      if (DUPLICATE_REJECT_FIELDS.has(name) && fields.has(name)) {
        return await fail('bad-request', '表单字段重复')
      }
      fields.set(name, Buffer.concat(sink.chunks).toString('utf8'))
      sink = undefined
      return undefined
    }
    sink = undefined
    return undefined
  }

  const beginHeaders = async (headerBlock: string): Promise<MultipartParseResult | undefined> => {
    const parsed = parsePartHeaders(headerBlock)
    if (parsed === undefined || parsed.name === undefined || parsed.name === '') {
      return await fail('bad-request', 'multipart 请求头不合法')
    }
    const name = parsed.name
    const hasFilename = parsed.filename !== undefined || parsed.filenameStar !== undefined
    // 严格按是否有 filename 判断文件 part(S8):无 filename 的 name="file" 字段按普通字段处理
    if (hasFilename) {
      if (fileAssigned) return await fail('bad-request', '只允许上传一个文件')
      fileAssigned = true
      let handle: FileHandle
      let tempPath: string
      try {
        tempPath = join(tempDir, `${MULTIPART_TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
        handle = await open(tempPath, 'wx', 0o600)
        createdTemp.push(tempPath)
      } catch {
        return await fail('io-error', '临时文件创建失败')
      }
      const created: FileSink = {
        kind: 'file',
        field: name,
        handle,
        tempPath,
        ...(parsed.filename !== undefined ? { filename: parsed.filename } : {}),
        ...(parsed.filenameStar !== undefined ? { filenameStar: parsed.filenameStar } : {}),
        bytes: 0,
      }
      fileSink = created
      sink = created
      return undefined
    }
    sink = { kind: 'field', name, chunks: [], bytes: 0 }
    return undefined
  }

  /**
   * 处理一块已收到的数据:推进状态机,返回失败结果(若有)。成功返回 undefined。
   * 文件写入为 async,因此整体为异步;由于 `pending` 是线性消费,不会并发。
   */
  const consume = async (): Promise<MultipartParseResult | undefined> => {
    for (;;) {
      if ((state as string) === 'done') {
        pending = Buffer.alloc(0)
        return undefined
      }
      if (state === 'start') {
        const idx = pending.indexOf(startDelimiter)
        if (idx < 0) {
          if (pending.length > startDelimiter.length) pending = pending.subarray(pending.length - (startDelimiter.length - 1))
          return undefined
        }
        pending = pending.subarray(idx + startDelimiter.length)
        state = 'after-delimiter'
        continue
      }
      if (state === 'after-delimiter') {
        if (pending.length < 2) return undefined
        const first = pending.subarray(0, 2).toString('latin1')
        if (first === '--') {
          pending = pending.subarray(2)
          state = 'done'
          return undefined
        }
        if (first === '\r\n') {
          pending = pending.subarray(2)
          state = 'headers'
          continue
        }
        return await fail('bad-request', 'multipart 边界不合法')
      }
      if (state === 'headers') {
        const idx = pending.indexOf('\r\n\r\n')
        if (idx < 0) {
          if (pending.length > MULTIPART_HEADER_MAX_BYTES) return await fail('bad-request', 'multipart 请求头过长')
          return undefined
        }
        if (idx > MULTIPART_HEADER_MAX_BYTES) return await fail('bad-request', 'multipart 请求头过长')
        const headerBlock = pending.subarray(0, idx).toString('utf8')
        pending = pending.subarray(idx + 4)
        const failure = await beginHeaders(headerBlock)
        if (failure !== undefined) return failure
        state = 'body'
        continue
      }
      // state === 'body'
      const idx = pending.indexOf(bodyDelimiter)
      if (idx >= 0) {
        const chunk = pending.subarray(0, idx)
        pending = pending.subarray(idx + bodyDelimiter.length)
        const failure = await deliver(chunk)
        if (failure !== undefined) return failure
        const finishFailure = await finishPart()
        if (finishFailure !== undefined) return finishFailure
        state = 'after-delimiter'
        continue
      }
      const keep = bodyDelimiter.length - 1
      if (pending.length > keep) {
        const ready = pending.subarray(0, pending.length - keep)
        pending = pending.subarray(pending.length - keep)
        const failure = await deliver(ready)
        if (failure !== undefined) return failure
      }
      return undefined
    }
  }

  // 提前失败(M1):不立即 return/close,继续读并丢弃剩余字节,让慢客户端写完请求体后仍能收到 413/400。
  // 仅当失败判定后丢弃量超过 drainMaxBytes 才主动关闭连接,防止恶意无限流占住连接。
  let early: MultipartParseResult | undefined
  let drained = 0
  try {
    for await (const raw of req) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
      totalBytes += chunk.length
      if (early !== undefined) {
        drained += chunk.length
        if (drained > drainMaxBytes) {
          req.destroy()
          return early
        }
        continue
      }
      if (totalBytes > maxTotalBytes) {
        early = await fail('too-large', '请求体超过大小限制')
        pending = Buffer.alloc(0)
        continue
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
      const failure = await consume()
      if (failure !== undefined) {
        early = failure
        pending = Buffer.alloc(0)
      }
    }
  } catch (error) {
    if (early !== undefined) return early
    if (isAbortError(error, req)) return await fail('aborted')
    return await fail('io-error', '请求读取失败')
  }

  if (early !== undefined) return early
  const finalState: string = state
  if (finalState !== 'done') return await fail('bad-request', 'multipart 请求体不完整')
  // 关闭文件句柄并把文件名信息交给成功结果
  let resultFile: ParsedMultipartFile | undefined
  if (fileSink !== undefined) {
    await closeHandle(fileSink)
    resultFile = {
      field: fileSink.field,
      ...(fileSink.filename !== undefined ? { filename: fileSink.filename } : {}),
      ...(fileSink.filenameStar !== undefined ? { filenameStar: fileSink.filenameStar } : {}),
      tempPath: fileSink.tempPath,
      bytes: fileSink.bytes,
    }
  }
  return { ok: true, multipart: { fields, ...(resultFile !== undefined ? { file: resultFile } : {}) } }
}
