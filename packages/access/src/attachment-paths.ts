/**
 * 会话附件 → 宿主文件路径解析(2026-12-01)。
 *
 * ## 为什么需要这一跳
 * 用户上传的附件落在内容寻址存储 `DSH_HOME/attachments/v1/files/<sha2>/<sha>/<name>`,
 * **不在会话工作区**。会话历史里的 `FileAttachmentRef` 只有
 * `{attachmentId, name, bytes}`(草案见 dsh-attachment/src/types.ts:39-46),
 * 不含路径;客户端因此无法自行拼出可被右栏 `dsh-resource://file/…` 认领的地址。
 * 本模块就是那唯一一跳:按 (sessionId, attachmentId|name) 在**服务端**解析出
 * `attachments.fileHostPath(ref)` 给出的绝对路径。
 *
 * ## 安全口径(与 tenant.ts 同一身份面)
 * 1. cookie → pwv → 用户(未登录 401);
 * 2. `store.sessionOwner(sessionId) === userId`(他人会话 403;子代理父链上溯由
 *    store 自己处理);
 * 3. 附件必须**真的出现在该会话历史里**——扫 `sessionQuery.readSession` 的
 *    events,只认日志里的 `type:'file'` 块。客户端传来的 name/bytes **不采信**:
 *    命中后一律用日志里的 ref 去取路径。这条把"知道 sha 就能读任意附件"堵死。
 *
 * ## 为什么扫 events 而不是信客户端
 * `attachmentId` 是内容哈希,可被任何见过该文件的人重放。会话归属校验只证明
 * "这个会话是你的",不证明"这个附件进过这个会话"。上游 rc.3 起
 * `session/attachment` 甚至不做历史校验(见 dsh/docs/upgrade-guide/v0.2.1-rc.3),
 * 因此这里做更强语义:归属 × 历史双重门。
 *
 * 载体字段清单抄 dsh-session-log-export/src/archive.ts:231-283(declared
 * first-party content 字段 + assistant 完成块),不认识的 event 一律不看。
 */

/** 守卫消费的 connection.fetch 注册面(直接复用 tenant.ts 的契约,避免两处漂移)。 */
type FetchRegistry = import('./tenant.ts').TenantFetchRegistry

/** 反射取到的宿主服务面:成员类型未知,调用前逐个 typeof 校验。 */
interface ServiceFace {
  [member: string]: unknown
}

/** 本模块消费的最小依赖面(由 plugin.ts 注入;服务一律反射取,缺席 fail-closed)。 */
export interface AttachmentPathDeps {
  /** 会话 → 归属用户(直接行优先 + 子代理父链上溯)。 */
  sessionOwner(sessionId: string): number | undefined
  /** cookie → 用户 id;未登录/密码版本失配返回 undefined。 */
  resolveUser(cookie: string | undefined): { readonly userId: number; readonly passwordVersion: number } | undefined
  /** 账号密码版本(会话吊销)。 */
  passwordVersion(userId: number): number | undefined
  /** 反射取宿主服务;strict=false 语义,缺席返回 undefined。 */
  service(key: string): ServiceFace | undefined
  /** 租户审计。 */
  audit(action: string, detail: Record<string, unknown>): void
}

/** 把反射面收窄成可调用的样子(调用前已 typeof 校验)。 */
function callableOf(face: ServiceFace, member: string): (...args: unknown[]) => unknown {
  return face[member] as (...args: unknown[]) => unknown
}

/** 解析结果:宿主绝对路径 + 日志里的权威元数据。 */
export interface ResolvedAttachment {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

/** 路由路径(与 tenant 守卫同一 `/api` 面;不在 mux 的 5 类特殊前缀内)。 */
export const ATTACHMENT_PATH_ENDPOINT = '/api/eterna/attachmentPath'

/** 事件 data 里可能承载 file 块的字段(照抄 session-log-export 的 declared 清单)。 */
interface EventCarrierData {
  readonly content?: unknown
  readonly message?: { readonly content?: unknown }
  readonly inserted?: unknown
  readonly summary?: unknown
  readonly rawOutput?: unknown
  readonly stream?: readonly { readonly type?: unknown; readonly chunk?: { readonly type?: unknown; readonly block?: unknown } }[]
}

/** 一条会话事件的形状(只声明本模块读的字段;其余保持 unknown 不触碰)。 */
interface EventCarrier {
  readonly type?: unknown
  readonly data?: unknown
}

/** 日志里一个 file 块携带的裸值(逐字段校验前一律 unknown)。 */
interface RawRef {
  readonly attachmentId?: unknown
  readonly name?: unknown
  readonly bytes?: unknown
}

/** 命中回调。 */
type RefVisitor = (ref: RawRef) => void

/**
 * 从一个 content 数组里挑出 file 块(只认 `type==='file'` 且 attachment 为对象)。
 * @param content - 事件或消息的 content 数组。
 * @param visit - 命中回调,按出现顺序收到 ref。
 */
function eachFileBlock(content: unknown, visit: RefVisitor): void {
  if (!Array.isArray(content)) return
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { readonly type?: unknown; readonly attachment?: unknown }
    if (block.type !== 'file' || typeof block.attachment !== 'object' || block.attachment === null) continue
    visit(block.attachment)
  }
}

/**
 * 按 session-log-export 的 declared 载体清单遍历一个事件的 file 块。
 *
 * 只在白名单事件类型上看白名单字段;`assistant/attempt` 只走 `stream[].chunk.block`
 * (block-end 才是完整块),其余事件类型直接跳过。
 * @param event - 一条会话事件。
 * @param visit - 命中回调。
 */
function eachEventFileBlock(event: unknown, visit: RefVisitor): void {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return
  const row = event as EventCarrier
  const raw = row.data
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const data = raw as EventCarrierData
  switch (row.type) {
    case 'user/message':
    case 'tool/ptc-dispatch':
      eachFileBlock(data.content, visit)
      return
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
    case 'team/message/queued':
      eachFileBlock(data.message?.content, visit)
      return
    case 'agent/inbox/spliced': {
      const messages = data.inserted
      if (!Array.isArray(messages)) return
      for (const message of messages) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        eachFileBlock((message as { readonly content?: unknown }).content, visit)
      }
      return
    }
    case 'compaction/summary':
      eachFileBlock(data.summary, visit)
      eachFileBlock(data.rawOutput, visit)
      return
    case 'assistant/message':
      eachFileBlock(data.message?.content, visit)
      break
    case 'assistant/attempt':
      break
    default:
      return
  }
  if (data.stream === undefined) return
  for (const record of data.stream) {
    if (record.type === 'chunk' && record.chunk?.type === 'block-end') eachFileBlock([record.chunk.block], visit)
  }
}

/** 客户端可提交的两种寻址方式。 */
export interface AttachmentQuery {
  readonly sessionId: string
  readonly attachmentId?: string
  readonly name?: string
}

/**
 * 在会话事件流里找目标附件。
 *
 * 规则:`attachmentId` 给了就精确匹配;否则按 `name` 取**最后一条**出现(用户重名
 * 上传多次时,后传的那份才是他刚看到的那张)。两者都没给返回 undefined。
 * @param events - `sessionQuery.readSession().events`。
 * @param query - 客户端寻址。
 * @returns 日志里的权威 ref(含 attachmentId/name/bytes),或 undefined。
 */
export function findAttachmentRef(
  events: readonly unknown[],
  query: AttachmentQuery,
): { readonly attachmentId: string; readonly name: string; readonly bytes: number } | undefined {
  const wantId = typeof query.attachmentId === 'string' && query.attachmentId !== '' ? query.attachmentId : undefined
  const wantName = typeof query.name === 'string' && query.name !== '' ? query.name : undefined
  if (wantId === undefined && wantName === undefined) return undefined
  let found: { attachmentId: string; name: string; bytes: number } | undefined
  for (const event of events) {
    eachEventFileBlock(event, (ref) => {
      const attachmentId = typeof ref.attachmentId === 'string' ? ref.attachmentId : undefined
      const name = typeof ref.name === 'string' ? ref.name : undefined
      const bytes = typeof ref.bytes === 'number' ? ref.bytes : undefined
      if (attachmentId === undefined || name === undefined || bytes === undefined) return
      if (wantId !== undefined) {
        if (attachmentId === wantId) found = { attachmentId, name, bytes }
        return
      }
      // 仅按名寻址:后出现的覆盖先出现的(重名取最新那份)。
      if (name === wantName) found = { attachmentId, name, bytes }
    })
  }
  return found
}

/** 帧构造(与 tenant.ts 同构;客户端 rpcErrorSchema 要求 details 必在)。 */
function frame(rpcId: string, result: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function okFrame(rpcId: string, value: unknown): Response {
  return frame(rpcId, { ok: true, value })
}

function deniedFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'tenant/denied', message, details: {} } })
}

function notFoundFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'attachment/not-found', message, details: {} } })
}

function unavailableFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'attachment/unavailable', message, details: {} } })
}

function unauthenticatedFrame(rpcId: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'tenant/unauthenticated', message: '未登录', details: {} } })
}

function badRequestFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'attachment/bad-request', message, details: {} } })
}

function failureFrame(rpcId: string, error: unknown): Response {
  return frame(rpcId, {
    ok: false,
    error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error), details: {} },
  })
}

interface Envelope { readonly rpcId: string; readonly args: Record<string, unknown> }

/** 解包客户端信封(与 tenant.ts 的 unpack 同一格式;裸 body 返 undefined)。 */
function unpack(body: unknown): Envelope | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const envelope = body as Record<string, unknown>
  if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string') return undefined
  const payload = envelope.payload as Record<string, unknown> | undefined
  const args = payload?.args
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  return { rpcId: envelope.rpcId, args: args as Record<string, unknown> }
}

/** 从 args 读寻址参数(容忍 `{request:{...}}` 与平铺两种形态)。 */
function readQuery(args: Record<string, unknown>): AttachmentQuery | undefined {
  const nested = args.request
  const source = typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : args
  const sessionId = typeof source.sessionId === 'string' ? source.sessionId : undefined
  if (sessionId === undefined || sessionId === '') return undefined
  const attachmentId = typeof source.attachmentId === 'string' && source.attachmentId !== '' ? source.attachmentId : undefined
  const name = typeof source.name === 'string' && source.name !== '' ? source.name : undefined
  if (attachmentId === undefined && name === undefined) return undefined
  return { sessionId, ...(attachmentId === undefined ? {} : { attachmentId }), ...(name === undefined ? {} : { name }) }
}

/**
 * 解析一个会话附件到宿主路径(纯逻辑,不涉及 HTTP)。
 *
 * @param deps - 归属/服务面。
 * @param query - 会话 + 附件寻址。
 * @param signal - 请求生命周期。
 * @returns 成功时的路径与元数据;失败时给出可区分的错误码。
 */
export async function resolveAttachmentPath(
  deps: AttachmentPathDeps,
  query: AttachmentQuery,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly value: ResolvedAttachment }
  | { readonly ok: false; readonly code: 'denied' | 'not-found' | 'unavailable' | 'internal'; readonly message: string }
> {
  const owner = deps.sessionOwner(query.sessionId)
  if (owner === undefined) return { ok: false, code: 'denied', message: '会话不存在或不属于你' }

  const queryService = deps.service('sessionQuery')
  const store = deps.service('attachments')
  if (queryService === undefined || store === undefined) {
    return { ok: false, code: 'unavailable', message: '附件服务未就绪,请稍后重试' }
  }
  // 反射取到的是鸭子对象:方法必须 on-instance 调用,不能先摘成局部函数
  // (宿主服务内部普遍用 this);运行期逐个 typeof 校验,再取可调用面。
  if (typeof queryService.readSession !== 'function' || typeof store.fileHostPath !== 'function') {
    return { ok: false, code: 'unavailable', message: '附件服务形态不匹配' }
  }
  const readSession = callableOf(queryService, 'readSession')
  const fileHostPath = callableOf(store, 'fileHostPath')

  let events: readonly unknown[]
  try {
    const snapshot: unknown = await readSession.call(queryService, query.sessionId)
    const raw = typeof snapshot === 'object' && snapshot !== null ? (snapshot as { readonly events?: unknown }).events : undefined
    events = Array.isArray(raw) ? raw : []
  } catch (error) {
    return { ok: false, code: 'internal', message: error instanceof Error ? error.message : '读取会话历史失败' }
  }
  signal.throwIfAborted()

  const ref = findAttachmentRef(events, query)
  if (ref === undefined) return { ok: false, code: 'not-found', message: '该会话中没有这个附件' }

  const hostPath: unknown = fileHostPath.call(store, ref)
  if (typeof hostPath !== 'string' || hostPath === '') {
    return { ok: false, code: 'unavailable', message: '附件存储不支持宿主路径' }
  }

  // 存在性校验:附件被保留策略清理过时,给 404 而不是让右栏报一个晦涩的读失败。
  const fs = deps.service('fs')
  if (fs !== undefined) {
    if (typeof fs.resolve === 'function' && typeof fs.stat === 'function') {
      const resolvePath = callableOf(fs, 'resolve')
      const statPath = callableOf(fs, 'stat')
      try {
        const target: unknown = await resolvePath.call(fs, hostPath, { signal })
        const raw: unknown = await statPath.call(fs, target, signal)
        const info = typeof raw === 'object' && raw !== null ? raw as { readonly type?: unknown } : undefined
        if (info === undefined || info.type !== 'file') {
          return { ok: false, code: 'not-found', message: '附件文件已不在存储中' }
        }
      } catch (error) {
        if (signal.aborted) throw error
        return { ok: false, code: 'not-found', message: '附件文件已不在存储中' }
      }
    }
  }

  return { ok: true, value: { path: hostPath, name: ref.name, bytes: ref.bytes } }
}

/**
 * 注册附件路径解析路由。
 *
 * 路由是 POST + buffered 的守卫信封(与 tenant.ts 的 register 同构),**不是**二进制
 * 下载:返回的是一个路径 + 元数据,真正读字节仍走上游 `workspaceFiles.readBytes`
 * (右栏 documentpreview 的既有读取面)。
 *
 * @param deps - 归属与服务面。
 * @param registry - connection.fetch 注册面。
 * @returns 组合 disposer。
 */
export function registerAttachmentPathRoute(deps: AttachmentPathDeps, registry: FetchRegistry): () => void {
  const dispose = registry.register({
    path: ATTACHMENT_PATH_ENDPOINT,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const text = await request.text()
      let body: unknown
      try {
        body = text === '' ? undefined : JSON.parse(text)
      } catch {
        return new Response('invalid json', { status: 400 })
      }
      const envelope = unpack(body)
      if (envelope === undefined) return new Response('invalid client-request message', { status: 400 })

      const claims = deps.resolveUser(request.headers.get('cookie') ?? undefined)
      if (claims === undefined) return unauthenticatedFrame(envelope.rpcId)
      if (deps.passwordVersion(claims.userId) !== claims.passwordVersion) return unauthenticatedFrame(envelope.rpcId)

      const query = readQuery(envelope.args)
      if (query === undefined) return badRequestFrame(envelope.rpcId, '缺少会话或附件标识')

      if (deps.sessionOwner(query.sessionId) !== claims.userId) {
        deps.audit('attachment.path.denied', { sessionId: query.sessionId, reason: 'owner' })
        return deniedFrame(envelope.rpcId, '会话不存在或不属于你')
      }

      try {
        const resolved = await resolveAttachmentPath(deps, query, request.signal)
        if (resolved.ok) {
          deps.audit('attachment.path', {
            sessionId: query.sessionId,
            attachmentId: query.attachmentId ?? null,
            name: query.name ?? null,
            bytes: resolved.value.bytes,
          })
          return okFrame(envelope.rpcId, resolved.value)
        }
        deps.audit('attachment.path.denied', { sessionId: query.sessionId, reason: resolved.code })
        if (resolved.code === 'denied') return deniedFrame(envelope.rpcId, resolved.message)
        if (resolved.code === 'not-found') return notFoundFrame(envelope.rpcId, resolved.message)
        if (resolved.code === 'unavailable') return unavailableFrame(envelope.rpcId, resolved.message)
        return failureFrame(envelope.rpcId, new Error(resolved.message))
      } catch (error) {
        return failureFrame(envelope.rpcId, error)
      }
    },
  })
  return () => { void dispose() }
}
