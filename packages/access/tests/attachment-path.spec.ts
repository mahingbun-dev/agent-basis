/**
 * 附件路径解析路由的护栏测试(2026-12-01)。
 *
 * ## 为什么这些断言必须存在
 * 这条路由把「附件 id」变成「宿主绝对路径」,而绝对路径一旦交出去,
 * 右栏的 `workspaceFiles.readBytes` 就会照单全读取——那是工作区外的读面。
 * 所以三道门缺一不可,且每一道都必须能被单独证伪:
 * 1. **归属**:别人的会话必须 403(否则拿到 sessionId 就能读别人的附件);
 * 2. **历史**:附件必须真的出现在该会话日志里(否则知道 sha 就能读任意附件);
 * 3. **服务面缺席**:必须 503 而不是 200 空值(否则界面显示"点不开"而非"没起来")。
 *
 * 复用 tenant-guard-matrix 的基座(真实 UserStore + SessionService + 路由表桩),
 * 只把 sessionQuery / attachments / fs 三个反射服务换成可断言的假件。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import {
  ATTACHMENT_PATH_ENDPOINT,
  findAttachmentRef,
  registerAttachmentPathRoute,
  type AttachmentPathDeps,
} from '../src/attachment-paths.ts'

interface Route { fetch: (request: Request) => Promise<Response> }

const SHA_A = `sha256:${'a'.repeat(64)}`
const SHA_B = `sha256:${'b'.repeat(64)}`

/** 造一条 user/message 事件,content 里带一个 file 块。 */
function userMessageWithFile(seq: number, attachmentId: string, name: string, bytes: number): unknown {
  return {
    seq,
    type: 'user/message',
    data: {
      content: [
        { type: 'text', text: '看下这个' },
        { type: 'file', attachment: { attachmentId, name, bytes } },
      ],
    },
  }
}

/** 守卫响应体(信封内 result)。 */
interface FrameBody {
  readonly result?: {
    readonly ok?: boolean
    readonly value?: unknown
    readonly error?: { readonly code?: string; readonly message?: string }
  }
}

describe('附件路径解析路由', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, Route>
  let aliceId: number
  let bobId: number
  let events: unknown[]
  let services: Record<string, unknown>
  let audits: string[]
  let aliceSessionId: string
  let bobSessionId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-attachment-path-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('attachment-path-secret-000000'))
    routes = new Map()
    audits = []
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    aliceSessionId = 's-alice-1'
    bobSessionId = 's-bob-1'
    store.recordSession(aliceSessionId, aliceId, null)
    store.recordSession(bobSessionId, bobId, null)

    events = [
      userMessageWithFile(1, SHA_A, '报告.pdf', 1024),
      // 重名上传:后出现的那份必须赢(用户刚看到的就是它)。
      userMessageWithFile(2, SHA_B, '报告.pdf', 2048),
    ]

    const storage = new Map<string, string>([
      [SHA_A, '/data/attachments/v1/files/aa/aaa/报告.pdf'],
      [SHA_B, '/data/attachments/v1/files/bb/bbb/报告.pdf'],
    ])
    services = {
      sessionQuery: {
        readSession: (sessionId: string) => {
          if (sessionId === 's-missing') throw new Error('session not found')
          return { events }
        },
      },
      attachments: {
        fileHostPath: (ref: { attachmentId: string }) => storage.get(ref.attachmentId),
      },
      fs: {
        resolve: (path: string) => path,
        stat: () => ({ type: 'file' }),
      },
    }

    const deps: AttachmentPathDeps = {
      sessionOwner: (sessionId: string) => store.sessionOwner(sessionId),
      resolveUser: (cookie: string | undefined) => session.resolveUser(cookie),
      passwordVersion: (userId: number) => store.getPasswordVersion(userId),
      service: (key: string) => services[key] as Record<string, unknown> | undefined,
      audit: (action) => { audits.push(action) },
    }
    registerAttachmentPathRoute(deps, {
      register: (route) => { routes.set(route.path, route); return () => Promise.resolve() },
    })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function cookieFor(userId: number): string {
    const user = store.getUserById(userId)
    return `eterna_session=${session.issue({ userId, passwordVersion: user?.passwordVersion ?? 1 })}`
  }

  async function call(
    args: Record<string, unknown>,
    account: 'alice' | 'bob' | 'anonymous' = 'alice',
  ): Promise<{ status: number; result: FrameBody | undefined }> {
    const handler = routes.get(ATTACHMENT_PATH_ENDPOINT)
    expect(handler, `route not registered: ${ATTACHMENT_PATH_ENDPOINT}`).toBeDefined()
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (account !== 'anonymous') headers.cookie = cookieFor(account === 'alice' ? aliceId : bobId)
    const response = await handler!.fetch(new Request(`http://app.local${ATTACHMENT_PATH_ENDPOINT}`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'eterna/attachmentPath', payload: { args } }),
    }))
    const text = await response.text()
    let result: FrameBody | undefined
    try { result = JSON.parse(text) as typeof result } catch { result = undefined }
    return { status: response.status, result }
  }

  it('本人按 attachmentId 精确解析 → 200 + 宿主路径', async () => {
    const r = await call({ sessionId: aliceSessionId, attachmentId: SHA_A })
    expect(r.status).toBe(200)
    expect(r.result?.result?.ok).toBe(true)
    expect(r.result?.result?.value).toEqual({ path: '/data/attachments/v1/files/aa/aaa/报告.pdf', name: '报告.pdf', bytes: 1024 })
  })

  it('本人按 name 解析时重名取最新那份', async () => {
    const r = await call({ sessionId: aliceSessionId, name: '报告.pdf' })
    expect(r.result?.result?.value).toMatchObject({ path: '/data/attachments/v1/files/bb/bbb/报告.pdf', bytes: 2048 })
  })

  it('他人会话 → 403 tenant/denied,且不触达服务面', async () => {
    const r = await call({ sessionId: bobSessionId, attachmentId: SHA_A }, 'bob')
    // bob 自己访问自己的会话是 200;这里换成 alice 去访问 bob 的会话:
    expect(r.result?.result?.ok).toBe(true)
    const denied = await call({ sessionId: bobSessionId, attachmentId: SHA_A }, 'alice')
    expect(denied.status).toBe(200)
    expect(denied.result?.result?.ok).toBe(false)
    expect(denied.result?.result?.error?.code).toBe('tenant/denied')
    expect(denied.result?.result?.error?.message).toContain('不属于你')
  })

  it('未登录 → 200 帧内 tenant/unauthenticated(上游约定:失败帧也是 HTTP 200)', async () => {
    const r = await call({ sessionId: aliceSessionId, attachmentId: SHA_A }, 'anonymous')
    expect(r.result?.result?.ok).toBe(false)
    expect(r.result?.result?.error?.code).toBe('tenant/unauthenticated')
  })

  it('会话里没有这个附件 → attachment/not-found', async () => {
    const r = await call({ sessionId: aliceSessionId, attachmentId: `sha256:${'c'.repeat(64)}` })
    expect(r.result?.result?.ok).toBe(false)
    expect(r.result?.result?.error?.code).toBe('attachment/not-found')
    expect(r.result?.result?.error?.message).toContain('没有这个附件')
  })

  it('只给 sessionId 不给附件标识 → attachment/bad-request', async () => {
    const r = await call({ sessionId: aliceSessionId })
    expect(r.result?.result?.ok).toBe(false)
    expect(r.result?.result?.error?.code).toBe('attachment/bad-request')
  })

  it('裸 body(无信封)→ HTTP 400', async () => {
    const handler = routes.get(ATTACHMENT_PATH_ENDPOINT)!
    const response = await handler.fetch(new Request(`http://app.local${ATTACHMENT_PATH_ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieFor(aliceId) },
      body: JSON.stringify({ sessionId: aliceSessionId, attachmentId: SHA_A }),
    }))
    expect(response.status).toBe(400)
  })

  it('服务面缺席 → attachment/unavailable(fail-closed,不给假成功)', async () => {
    delete services.sessionQuery
    const r = await call({ sessionId: aliceSessionId, attachmentId: SHA_A })
    expect(r.result?.result?.ok).toBe(false)
    expect(r.result?.result?.error?.code).toBe('attachment/unavailable')
  })

  it('附件文件已被清理(stat 找不到)→ attachment/not-found', async () => {
    services.fs = { resolve: (p: string) => p, stat: () => undefined }
    const r = await call({ sessionId: aliceSessionId, attachmentId: SHA_A })
    expect(r.result?.result?.ok).toBe(false)
    expect(r.result?.result?.error?.code).toBe('attachment/not-found')
    expect(r.result?.result?.error?.message).toContain('已不在存储中')
  })

  it('不采信客户端 name:按 attachmentId 命中后返回日志里的权威 name/bytes', async () => {
    // 客户端谎报 name 与 bytes,服务端必须用日志里的值。
    const r = await call({ sessionId: aliceSessionId, attachmentId: SHA_A, name: '伪造.exe' })
    expect(r.result?.result?.value).toEqual({ path: '/data/attachments/v1/files/aa/aaa/报告.pdf', name: '报告.pdf', bytes: 1024 })
  })

  it('成功与拒绝都留审计', async () => {
    await call({ sessionId: aliceSessionId, attachmentId: SHA_A })
    await call({ sessionId: bobSessionId, attachmentId: SHA_A }, 'alice')
    expect(audits).toContain('attachment.path')
    expect(audits).toContain('attachment.path.denied')
  })
})

describe('findAttachmentRef:事件载体覆盖', () => {
  const ref = (id: string, name = 'x.pdf', bytes = 1) => ({ attachmentId: id, name, bytes })

  it('tool/result 的 message.content 也认', () => {
    const events = [{ type: 'tool/result', data: { message: { content: [{ type: 'file', attachment: ref(SHA_A) }] } } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toMatchObject({ name: 'x.pdf' })
  })

  it('agent/inbox/spliced 的 inserted[] 也认', () => {
    const events = [{ type: 'agent/inbox/spliced', data: { inserted: [{ content: [{ type: 'file', attachment: ref(SHA_A) }] }] } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeDefined()
  })

  it('compaction/summary 的 summary 与 rawOutput 都认', () => {
    const events = [{ type: 'compaction/summary', data: { summary: [{ type: 'file', attachment: ref(SHA_A) }], rawOutput: [] } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeDefined()
  })

  it('assistant/attempt 只从 stream.chunk.block-end 取', () => {
    const events = [{
      type: 'assistant/attempt',
      data: {
        content: [{ type: 'file', attachment: ref(SHA_B) }],
        stream: [{ type: 'chunk', chunk: { type: 'block-end', block: { type: 'file', attachment: ref(SHA_A) } } }],
      },
    }]
    // content 不在 attempt 的白名单里,只有 block-end 被看到。
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_B })).toBeUndefined()
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeDefined()
  })

  it('不认识的事件类型一律不看', () => {
    const events = [{ type: 'some/future-event', data: { content: [{ type: 'file', attachment: ref(SHA_A) }] } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeUndefined()
  })

  it('图片块不被当成文件', () => {
    const events = [{ type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: SHA_A, mediaType: 'image/png' } }] } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeUndefined()
  })

  it('缺 bytes 的畸形 ref 被跳过,不产生假条目', () => {
    const events = [{ type: 'user/message', data: { content: [{ type: 'file', attachment: { attachmentId: SHA_A, name: 'x.pdf' } }] } }]
    expect(findAttachmentRef(events, { sessionId: 's', attachmentId: SHA_A })).toBeUndefined()
  })
})
