/**
 * 会话协作端点的护栏测试。
 *
 * ## 为什么这些断言必须存在
 * 端点面是本功能**唯一**能被"外部"触达的入口(浏览器面板)。它的四类错误后果都是
 * 不可逆的:
 * - 归属校验漏判 = 别人能看到你的会话花名册(还是跨账号);
 * - 服务面缺席时回 200 = 面板显示空花名册,用户以为"没人协作",而不是"功能没起来";
 * - 参数校验缺位 = 空主题声明落库、空正文投递;
 * - 授权拒绝被吞成 500 = 用户看到"服务异常"而不是"你不能给参谋发消息"。
 *
 * 测试用假 deps 直接驱动 handler(不起 HTTP 服务)。这是访问控制类改动最划算的
 * 验证方式:它绕过网络,但保留全部判定路径。
 */
import { describe, expect, it } from 'vitest'
import { handlePresenceRequest, PRESENCE_ROUTE_PREFIX, type PresenceFace } from '../src/presence-routes.ts'
import type { AccessDeps } from '../src/routes.ts'
import type { AccessRequest } from '../src/http.ts'

const T0 = 1_760_000_000_000

/**
 * 造请求。
 *
 * body 必须是 **Uint8Array**:`AccessRequest.body` 的真实类型就是它(plugin 的
 * 适配层用 Buffer.concat 填充)。曾经这里传字符串,于是测试全绿、真容器里每个
 * 端点都读到空 body 恒 404——单测的 body 形状必须与适配层一致,否则测不到这条缝。
 */
function request(pathname: string, body?: Record<string, unknown>): AccessRequest {
  return {
    method: 'POST',
    pathname: `${PRESENCE_ROUTE_PREFIX}${pathname}`,
    query: '',
    cookie: 'eterna_session=tok',
    origin: 'https://app.example.com',
    host: 'app.example.com',
    xff: '10.0.0.1',
    contentType: 'application/json',
    body: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
  }
}

/** 假服务面(只实现被调用的方法;断言看调用参数)。 */
function fakeFace(overrides: Partial<PresenceFace> = {}): { readonly face: PresenceFace; readonly calls: string[] } {
  const calls: string[] = []
  const base = {
    configFor: (sessionId: string) => {
      calls.push(`configFor:${sessionId}`)
      return {
        enabled: true,
        defaultMode: 'queue' as const,
        allowSubToForeignMain: false,
        claimTtlMs: 30 * 60_000,
        messageTtlMs: 24 * 3_600_000,
        overlapThreshold: 0.5,
        topicWeight: 0.6,
      }
    },
    saveConfigFor: (sessionId: string, patch: Record<string, unknown>) => {
      calls.push(`saveConfigFor:${sessionId}:${Object.keys(patch).sort().join(',')}`)
      return {
        enabled: true,
        defaultMode: 'steer' as const,
        allowSubToForeignMain: false,
        claimTtlMs: 30 * 60_000,
        messageTtlMs: 24 * 3_600_000,
        overlapThreshold: 0.5,
        topicWeight: 0.6,
      }
    },
    roster: (sessionId: string) => {
      calls.push(`roster:${sessionId}`)
      return { me: sessionId, entries: [], inbox: [], overlaps: [], generatedAt: T0 }
    },
    declare: (sessionId: string, input: { readonly topic: string }) => {
      calls.push(`declare:${sessionId}:${input.topic}`)
      return { claim: { id: 'c-1', sessionId, topic: input.topic, paths: [], status: 'active' }, report: { warnings: [], comparedAgainst: 0 } }
    },
    endClaim: (sessionId: string) => {
      calls.push(`endClaim:${sessionId}`)
      return 1
    },
    inbox: (sessionId: string) => {
      calls.push(`inbox:${sessionId}`)
      return []
    },
    sendMessage: async (sessionId: string, input: { readonly to: string }) => {
      calls.push(`send:${sessionId}:${input.to}`)
      return { message: { id: 'm-1', state: 'delivered' }, channel: 'live-agent', delivered: true }
    },
    reply: async (sessionId: string, input: { readonly to: string; readonly replyTo: string }) => {
      calls.push(`reply:${sessionId}:${input.to}:${input.replyTo}`)
      return { message: { id: 'm-2' }, channel: 'live-agent', delivered: true }
    },
    ack: (sessionId: string, messageId: string) => {
      calls.push(`ack:${sessionId}:${messageId}`)
      return true
    },
    // 全局视角候选(侧栏页无会话绑定时用;默认给一个,`overview` 用例可覆盖)。
    sessionsFor: (account: string) => {
      calls.push(`sessionsFor:${account}`)
      return ['s-viewer']
    },
  }
  return { face: { ...base, ...overrides }, calls }
}

/** 假 deps(登录身份 + 归属 + 服务面)。 */
function deps(options: {
  readonly face?: PresenceFace | undefined
  readonly userId?: number
  readonly ownerOf?: (sessionId: string) => number | undefined
  readonly tokenValid?: boolean
  readonly audits?: Array<{ readonly kind: string; readonly ok?: boolean }>
}): AccessDeps {
  const tokenValid = options.tokenValid !== false
  return {
    session: {
      secure: true,
      resolveUser: (cookieHeader: string | undefined) => {
        if (!tokenValid || cookieHeader === undefined) return undefined
        return { userId: options.userId ?? 1, passwordVersion: 'v1' }
      },
    },
    store: {
      getPasswordVersion: () => 'v1',
      getUserById: (id: number) => ({ id, account: 'alice', role: 'member' }),
      sessionOwner: (sessionId: string) => (options.ownerOf ?? (() => 1))(sessionId),
    },
    loginWindow: { hit: () => true },
    globalWindow: { hit: () => true },
    audit: (event: { readonly kind: string; readonly ok?: boolean }) => { options.audits?.push(event) },
    publicOrigin: 'https://app.example.com',
    presence: () => options.face,
  } as unknown as AccessDeps
}

describe('会话协作端点:身份与归属', () => {
  it('未登录 → 401(不泄漏任何会话信息)', async () => {
    const { face } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face, tokenValid: false }), request('snapshot', { session: 's-1' }))
    expect(reply.status).toBe(401)
  })

  it('会话不属于本人 → 404(不区分"不存在"与"别人的",不泄漏存在性)', async () => {
    const { face } = fakeFace()
    const reply = await handlePresenceRequest(
      deps({ face, ownerOf: () => 2 }),
      request('snapshot', { session: 's-1' }),
    )
    expect(reply.status).toBe(404)
  })

  it('缺 session 参数 → 404(不能"不带会话就看全部")', async () => {
    const { face } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('snapshot', {}))
    expect(reply.status).toBe(404)
  })

  it('服务面缺席 → 503 且文案指向插件管理(不是空数组 200:用户要知道功能没起来)', async () => {
    const reply = await handlePresenceRequest(deps({ face: undefined }), request('snapshot', { session: 's-1' }))
    expect(reply.status).toBe(503)
    // 缺席与内部异常是两类 503,文案必须可区分(2026-12-02 方法名漂移把 TypeError
    // 显示成「内核未就绪」,把排查方向带偏到"插件没装")。
    expect(String(reply.body)).toContain('插件未装载')
  })

  it('查询命中后才调服务面(归属在前)', async () => {
    const { face, calls } = fakeFace()
    await handlePresenceRequest(deps({ face }), request('snapshot', { session: 's-1' }))
    expect(calls).toEqual(['roster:s-1'])
  })
})

describe('会话协作端点:方法与非 POST', () => {
  it('GET → 405(method not allowed)', async () => {
    const { face } = fakeFace()
    const req = { ...request('snapshot'), method: 'GET' }
    const reply = await handlePresenceRequest(deps({ face }), req)
    expect(reply.status).toBe(405)
  })

  it('Uint8Array body 被正确解码(snapshot 拿到会话 id)——真适配层形状', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('snapshot', { session: 's-9' }))
    expect(reply.status).toBe(200)
    // 若 body 解码失败会走成空 session → 404;这条断言把「字节 → 对象」钉住。
    expect(calls).toEqual(['roster:s-9'])
  })

  it('空 body → 404(缺 session 参数,而不是 400/500)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('snapshot'))
    expect(reply.status).toBe(404)
    expect(calls).toEqual([])
  })

  it('跨源 Origin → 403', async () => {
    const { face } = fakeFace()
    const req = { ...request('snapshot', { session: 's-1' }), origin: 'https://evil.example.com' }
    const reply = await handlePresenceRequest(deps({ face }), req)
    expect(reply.status).toBe(403)
  })
})

describe('会话协作端点:参数与动作', () => {
  it('declare 空主题 → 400(不落空声明)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('declare', { session: 's-1', topic: '   ' }))
    expect(reply.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('declare 正常 → 走服务面并记审计', async () => {
    const audits: Array<{ readonly kind: string }> = []
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(
      deps({ face, audits }),
      request('declare', { session: 's-1', topic: '重构投递层', paths: ['packages/presence/src'] }),
    )
    expect(reply.status).toBe(200)
    expect(calls).toEqual(['declare:s-1:重构投递层'])
    expect(audits.some(event => event.kind === 'access.presence.declare')).toBe(true)
  })

  it('send 缺目标或正文 → 400', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('send', { session: 's-1', to: '', text: 'hi' }))
    expect(reply.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('reply 缺 replyTo → 400(不能当成新消息静默发出去)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(
      deps({ face }),
      request('reply', { session: 's-1', to: 's-2', text: '收到' }),
    )
    expect(reply.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('ack 正常 → 走服务面', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('ack', { session: 's-1', messageId: 'm-1' }))
    expect(reply.status).toBe(200)
    expect(calls).toEqual(['ack:s-1:m-1'])
  })

  it('settings 不带 session → 回部署基线配置(页面首屏可读)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('settings', {}))
    expect(reply.status).toBe(200)
    const parsed = JSON.parse(String(reply.body)) as { readonly defaultMode: string }
    expect(parsed.defaultMode).toBe('queue')
    expect(calls).toEqual(['configFor:'])
  })

  it('settings 带会话 → 按归属校验后取该账号生效配置', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('settings', { session: 's-1' }))
    expect(reply.status).toBe(200)
    expect(calls).toEqual(['configFor:s-1'])
  })

  it('settings 带别人的会话 → 404(不泄漏别人配置)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(
      deps({ face, ownerOf: () => 2 }),
      request('settings', { session: 's-other' }),
    )
    expect(reply.status).toBe(404)
    expect(calls).toEqual([])
  })

  it('save-settings → 只透传三项白名单(授权边界字段被挡住)', async () => {
    const audits: Array<{ readonly kind: string }> = []
    const { face, calls } = fakeFace()
    // 请求里故意塞 enabled / allowSubToForeignMain / overlapThreshold:
    // 它们不该到达服务面(白名单在路由层就剥掉)。
    const reply = await handlePresenceRequest(
      deps({ face, audits }),
      request('save-settings', {
        session: 's-1',
        defaultMode: 'steer',
        claimTtlMs: 900_000,
        enabled: false,
        allowSubToForeignMain: true,
        overlapThreshold: 0.01,
      }),
    )
    expect(reply.status).toBe(200)
    expect(calls).toEqual(['saveConfigFor:s-1:claimTtlMs,defaultMode'])
    expect(audits.some(event => event.kind === 'access.presence.settings')).toBe(true)
  })

  it('save-settings 缺 session → 400(没有归属校验就等于任人改别人配置)', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('save-settings', { defaultMode: 'steer' }))
    expect(reply.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('save-settings 写别人的会话 → 404', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(
      deps({ face, ownerOf: () => 2 }),
      request('save-settings', { session: 's-other', defaultMode: 'steer' }),
    )
    expect(reply.status).toBe(404)
    expect(calls).toEqual([])
  })

  it('未知动作 → 404', async () => {
    const { face } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('nope', {}))
    expect(reply.status).toBe(404)
  })

  it('overview → 服务端自选视角(侧栏全局页没有会话绑定)', async () => {
    // 这条用例钉住「页面不需要会话 id」这一契约:上游 main keyed 槽不给会话绑定,
    // 所以 overview 必须能凭登录身份自己挑视角并把它回报给页面。
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('overview', {}))
    expect(reply.status).toBe(200)
    const parsed = JSON.parse(String(reply.body)) as { readonly viewer?: string; readonly me?: string }
    expect(parsed.viewer).toBe('s-viewer')
    // 视角被真的用于花名册(而不是只回一个 id 不拉数据)。
    expect(calls).toContain('roster:s-viewer')
  })

  it('overview 在该账号一个会话都没有时 → 404 且文案说清怎么办', async () => {
    const { face } = fakeFace({ sessionsFor: () => [] })
    const reply = await handlePresenceRequest(deps({ face }), request('overview', {}))
    expect(reply.status).toBe(404)
    expect(String(reply.body)).toContain('新建')
  })

  it('overview 不需要 session 参数(缺参数不该被判成"会话不存在")', async () => {
    const { face, calls } = fakeFace()
    const reply = await handlePresenceRequest(deps({ face }), request('overview'))
    expect(reply.status).toBe(200)
    expect(calls).toContain('sessionsFor:alice')
  })
})

describe('会话协作端点:服务面异常映射', () => {
  it('授权拒绝(cross-tenant)→ 403 且记 denied 审计', async () => {
    const audits: Array<{ readonly kind: string; readonly ok?: boolean }> = []
    const { face } = fakeFace({
      sendMessage: async () => {
        const error = new Error('目标会话属于其它账号,不允许跨租户投递')
        ;(error as unknown as { code: string }).code = 'cross-tenant'
        throw error
      },
    })
    const reply = await handlePresenceRequest(
      deps({ face, audits }),
      request('send', { session: 's-1', to: 'b-1', text: 'hi' }),
    )
    expect(reply.status).toBe(403)
    expect(audits.some(event => event.kind === 'access.presence.denied')).toBe(true)
  })

  it('参谋拒绝(adviser-reserved)→ 403(文案指向真实原因,不吞成 500)', async () => {
    const { face } = fakeFace({
      sendMessage: async () => {
        const error = new Error('参谋等私人旁注会话不参与会话协作')
        ;(error as unknown as { code: string }).code = 'adviser-reserved'
        throw error
      },
    })
    const reply = await handlePresenceRequest(
      deps({ face }),
      request('send', { session: 's-1', to: 's-1--adviser-1', text: 'hi' }),
    )
    expect(reply.status).toBe(403)
    expect(String(reply.body)).toContain('参谋')
  })

  it('服务面内部异常 → 503(不把内部细节吐给客户端)', async () => {
    const { face } = fakeFace({
      sendMessage: async () => {
        throw new Error('SQLite 磁盘满了')
      },
    })
    const reply = await handlePresenceRequest(deps({ face }), request('send', { session: 's-1', to: 's-2', text: 'hi' }))
    expect(reply.status).toBe(503)
    expect(String(reply.body)).not.toContain('SQLite')
  })
})
