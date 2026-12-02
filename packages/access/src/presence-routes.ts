/**
 * 会话协作端点(2006-11-27 P2;铁律 T2:HTTP 面只在 access 登记)。
 *
 * ## 为什么端点全走「会话 id」而不是 cookie 身份
 * 面板上的每一行是**另一个会话**的花名册/收件箱,而 cookie 只回答"当前是谁登录"。
 * 两者必须分开:登录身份管**能不能看**(归属校验),会话 id 管**看哪一个**。
 * 归属判定 = `store.sessionOwner(sessionId)`(子代理父链回退已内置),判到本人
 * 才继续;跨账号一律 404 不泄漏存在性(与 adviser 同口径)。
 *
 * ## 为什么 POST-only
 * `createNodeHandler` 的 pathname 已剥掉 query,GET 读不到会话 id;POST 顺带吃到
 * 同源闸(CSRF)与全局限速。与 adviser/session-eval 同款。
 *
 * ## 为什么服务面是异步
 * 投递要等冷会话恢复(subagents/sessionController 都是 Promise)。同步入口会把
 * 一次 5 秒的冷恢复变成 5 秒的 HTTP 阻塞——所以走独立的异步入口
 * `handlePresenceRequest`,不动既有同步 `handleAccessRequest`(20+ 处测试直接
 * 取 `.status`)。
 *
 * ## 数据面归 presence(结构面,不 import)
 * access 是 Tier1,不 import @eterna/presence。服务面经 `ctx.reflect.get('eternaPresence')`
 * 现读,形状检查 fail-closed:插件未装载 → 503(不是 500)。
 */
import type { AccessDeps } from './routes.ts'
import type { AccessReply, AccessRequest } from './http.ts'
import { clientIp, parseJsonBody } from './http.ts'

/** 端点前缀(plugin.ts 据此走异步入口;唯一事实源)。 */
export const PRESENCE_ROUTE_PREFIX = '/access/api/presence/'

/**
 * presence 服务面(结构子集;`packages/presence/src/service.ts` 的 PresenceService)。
 *
 * 只声明本层真正用到的成员:多一个成员就多一处随实现漂移的形状检查。
 */
export interface PresenceFace {
  roster(sessionId: string): unknown
  declare(sessionId: string, input: { readonly topic: string; readonly paths?: readonly string[]; readonly check?: boolean }): unknown
  endClaim(sessionId: string, status: 'done' | 'dropped'): number
  inbox(sessionId: string, options?: { readonly includeSettled?: boolean }): unknown
  sendMessage(sessionId: string, input: {
    readonly to: string
    readonly text: string
    readonly mode?: 'queue' | 'steer' | 'inject'
    readonly clientRef?: string
    readonly replyTo?: string
  }): Promise<unknown>
  reply(sessionId: string, input: { readonly to: string; readonly text: string; readonly replyTo: string }): Promise<unknown>
  ack(sessionId: string, messageId: string): boolean
  /**
   * 该账号下可当"视角"的会话 id(花名册页在没有会话上下文时用来挑一个)。
   *
   * **为什么需要它**:`main` keyed 页拿不到会话绑定——上游 ui-layout 的
   * `main` 槽注释写得很明确("The reserved `conversation` key hosts the
   * Conversation; other keys receive no Session binding"),`PanelInfo` 也只有
   * `activePanelId`,没有会话 id。而 presence 页是本账号的**全局**视图(它要看的
   * 恰是别的会话),所以它不需要"当前会话",只需要一个本人会话作视角。
   * 缺这条时页面永远显示"没有可用的会话上下文"(2026-11-29 真容器实证)。
   */
  sessionsFor(account: string): readonly string[]
  /** 某会话所属账号的生效配置(设置分区读面;混入该账号的覆盖)。 */
  configFor(sessionId: string): PresenceConfigView
  /**
   * 保存账号级覆盖(设置分区写面)。
   *
   * 只接受三项**安全无关**字段(默认投递档 / claim TTL / 消息 TTL),`null` 表示
   * 恢复部署默认。`enabled` 与 `allowSubToForeignMain` 是授权边界——由部署者在
   * profile/config 定,永不可经此改写(服务面合并时也会忽略,这里连白名单都不放)。
   *
   * **方法名必须与服务面一致**(`packages/presence/src/service.ts` 的
   * `saveConfigFor`)。P3(#202)两半各自落名,一侧叫 saveSettings、另一侧叫
   * saveConfigFor,调用时抛 TypeError 被兜底成 503,界面上表现为「会话协作内核
   * 未就绪」——排查方向被彻底带偏(插件其实好好的)。跨包契约由
   * `packages/presence/tests/face-contract.test.ts` 静态对账,改名即红。
   *
   * @returns 保存后的生效配置。
   */
  saveConfigFor(sessionId: string, patch: Record<string, unknown>): PresenceConfigView
}

/** 配置视图(读面与写面回同一形状)。 */
export interface PresenceConfigView {
  readonly enabled: boolean
  readonly defaultMode: 'queue' | 'steer' | 'inject'
  readonly allowSubToForeignMain: boolean
  readonly claimTtlMs: number
  readonly messageTtlMs: number
  readonly overlapThreshold: number
  readonly topicWeight: number
}

/** 请求体里取字符串(非字符串 → 空串)。 */
function bodyString(body: Record<string, unknown> | undefined, key: string): string {
  if (body === undefined) return ''
  const value = body[key]
  return typeof value === 'string' ? value : ''
}

/** 请求体里取字符串数组(只保留非空字符串;上限 50 与工具面一致)。 */
function bodyStrings(body: Record<string, unknown> | undefined, key: string): readonly string[] | undefined {
  if (body === undefined) return undefined
  const value = body[key]
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string' && item !== '').slice(0, 50)
}

/** 投递档白名单(非法值 → 缺省 queue,不让一次拼错变成 400 打断面板)。 */
function readMode(value: unknown): 'queue' | 'steer' | 'inject' | undefined {
  return value === 'queue' || value === 'steer' || value === 'inject' ? value : undefined
}

/**
 * 解析 JSON 请求体。
 *
 * **不复用 http.ts 的 `parseJsonBody` 之外再写一份**:这里直接调用它。历史实现
 * 在本文件里自写了一个只吃 `string` 的解析器,而 `AccessRequest.body` 的类型是
 * `Uint8Array`(由 plugin 的 `Buffer.concat` 填充)——于是**每个 presence 端点都读到
 * 空 body**,所有带 `session` 参数的动作恒 404「会话不存在或不属于你」。
 * 这个缺陷在单测里不可见(单测直接传字符串 body),只在真容器里暴露。
 *
 * @param raw - 适配层收集的原始字节。
 * @returns 解析后的对象;非 JSON/空体 → undefined。
 */
function readBody(raw: Uint8Array | undefined): Record<string, unknown> | undefined {
  return parseJsonBody(raw)
}

/**
 * 会话协作异步入口。
 *
 * @param deps - access 依赖面(presence 经 `deps.presence` 现读)。
 * @param req - 已解析请求。
 * @returns 应答(永不 reject;内部异常收口为 503)。
 */
export async function handlePresenceRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return reject(405, 'method not allowed')
  if (!isSameOriginSafe(deps, req)) return reject(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return reject(429, '请求过于频繁，请稍后再试')

  const action = req.pathname.slice(PRESENCE_ROUTE_PREFIX.length)
  const user = requireUserSafe(deps, req)
  if (user === undefined) return reject(401, '未登录')

  const face = deps.presence?.()
  // 服务面缺席(插件未装载/未就绪)与「服务面在场但这次动作出错」是两件事:
  // 前者用户该去看插件管理,后者只该重试。把两种 503 用同一句文案吐出去,
  // 2026-12-02 实测把一次方法名漂移(→ TypeError)显示成了「内核未就绪」,
  // 排查方向被带偏到"插件没装"。故缺席文案里明说"未装载",异常面用另一句
  // (下方 catch 的兜底文案「会话协作暂时不可用」),客户端按 body.error 分流。
  if (face === undefined) return reject(503, '会话协作插件未装载（或仍在启动），请检查插件管理中的启用状态')

  const body = readBody(req.body)

  try {
    if (action === 'snapshot') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      return json(200, face.roster(sessionId))
    }

    /**
     * 全局视角快照(侧栏「会话协作」页用;不需要会话绑定)。
     *
     * 与 `snapshot` 的差别只有一点:会话 id **不由客户端提供**,而是取本人最近的
     * 一个会话当视角。为什么必须这么做:面板是侧栏的**全局**页,上游 `main` keyed
     * 槽不提供 Session binding(`conversation` 之外的 key 一律无会话),页面拿不到
     * 当前会话 id。视图语义不受影响:花名册看的本来就是"本人其它会话",视角只决定
     * `me` 是谁与收件箱读谁——取本人任一主会话都是同一份数据。
     */
    if (action === 'overview') {
      const candidates = face.sessionsFor(user.account)
      if (candidates.length === 0) {
        return reject(404, '你还没有任何会话,先在左侧新建一个会话再回来')
      }
      const viewer = candidates[0] as string
      return json(200, { viewer, ...(face.roster(viewer) as Record<string, unknown>) })
    }

    if (action === 'inbox') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      return json(200, { messages: face.inbox(sessionId, { includeSettled: body?.includeSettled === true }) })
    }

    if (action === 'declare') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      const topic = bodyString(body, 'topic').trim()
      if (topic === '') return reject(400, '主题不能为空')
      const paths = bodyStrings(body, 'paths')
      const result = face.declare(sessionId, {
        topic,
        ...paths === undefined ? {} : { paths },
        check: body?.check !== false,
      })
      deps.audit({ kind: 'access.presence.declare', account: user.account, ip, ok: true, detail: { session: sessionId } })
      return json(200, result)
    }

    if (action === 'end-claim') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      const status = body?.status === 'dropped' ? 'dropped' : 'done'
      const ended = face.endClaim(sessionId, status)
      deps.audit({ kind: 'access.presence.end-claim', account: user.account, ip, ok: true, detail: { session: sessionId, ended } })
      return json(200, { ended })
    }

    if (action === 'send') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      const to = bodyString(body, 'to')
      const text = bodyString(body, 'text').trim()
      if (to === '' || text === '') return reject(400, '参数不合法：目标与正文缺一不可')
      const mode = readMode(body?.mode)
      const outcome = await face.sendMessage(sessionId, {
        to,
        text,
        ...mode === undefined ? {} : { mode },
        ...bodyString(body, 'clientRef') === '' ? {} : { clientRef: bodyString(body, 'clientRef') },
      })
      deps.audit({ kind: 'access.presence.send', account: user.account, ip, ok: true, detail: { session: sessionId, to } })
      return json(200, outcome)
    }

    if (action === 'reply') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      const to = bodyString(body, 'to')
      const text = bodyString(body, 'text').trim()
      const replyTo = bodyString(body, 'replyTo')
      if (to === '' || text === '' || replyTo === '') return reject(400, '参数不合法：目标/正文/被回复消息缺一不可')
      const outcome = await face.reply(sessionId, { to, text, replyTo })
      deps.audit({ kind: 'access.presence.reply', account: user.account, ip, ok: true, detail: { session: sessionId, to, replyTo } })
      return json(200, outcome)
    }

    if (action === 'ack') {
      const sessionId = bodyString(body, 'session')
      const owner = authorizeOwner(deps, user, sessionId)
      if (owner === undefined) return reject(404, '会话不存在或不属于你')
      const messageId = bodyString(body, 'messageId')
      if (messageId === '') return reject(400, '参数不合法：缺少消息 id')
      const acked = face.ack(sessionId, messageId)
      deps.audit({ kind: 'access.presence.ack', account: user.account, ip, ok: true, detail: { session: sessionId, messageId, acked } })
      return json(200, { acked })
    }

    if (action === 'settings') {
      // 设置读面(设置分区「会话间协作」):按会话所属账号解析覆盖后返回生效值。
      // 不带 session → 回部署基线(页面首屏在还没有视角时也能显示"当前生效值")。
      const sessionId = bodyString(body, 'session')
      if (sessionId === '') return json(200, face.configFor(''))
      const owner = deps.store.sessionOwner(sessionId)
      if (owner === undefined || owner !== user.id) return reject(404, '会话不存在或不属于你')
      return json(200, face.configFor(sessionId))
    }

    if (action === 'save-settings') {
      // 设置写面:只接受三项安全无关字段(白名单在服务面,这里先做形状校验)。
      // **必须带 session**:写入落该账号的库,没有归属校验就等于任人改别人配置。
      const sessionId = bodyString(body, 'session')
      if (sessionId === '') return reject(400, '参数不合法：缺少会话')
      const owner = deps.store.sessionOwner(sessionId)
      if (owner === undefined || owner !== user.id) return reject(404, '会话不存在或不属于你')
      const patch = body === undefined ? {} : body
      const saved = face.saveConfigFor(sessionId, {
        ...'defaultMode' in patch ? { defaultMode: patch.defaultMode } : {},
        ...'claimTtlMs' in patch ? { claimTtlMs: patch.claimTtlMs } : {},
        ...'messageTtlMs' in patch ? { messageTtlMs: patch.messageTtlMs } : {},
      })
      // 审计只记"改了哪几项",不记部署级边界(那两项根本进不来)。
      deps.audit({
        kind: 'access.presence.settings',
        account: user.account,
        ip,
        ok: true,
        detail: {
          session: sessionId,
          fields: ['defaultMode', 'claimTtlMs', 'messageTtlMs'].filter(key => key in patch),
        },
      })
      return json(200, saved)
    }

    return reject(404, 'not found')
  } catch (error) {
    // 服务面的类型化失败(授权拒绝/参数不合法/库不可用)→ HTTP 映射;
    // 其它异常一律 503(不让 access 面把内部细节吐给客户端)。
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { readonly code: unknown }).code)
      : ''
    const message = error instanceof Error ? error.message : '会话协作处理失败'
    if (code === 'invalid') return reject(400, message)
    if (code === 'not-found') return reject(404, message)
    if (code.startsWith('cross-tenant') || code === 'adviser-reserved' || code === 'self'
      || code === 'unsupported-target' || code === 'sub-to-foreign-main-disabled' || code === 'target-unknown') {
      deps.audit({ kind: 'access.presence.denied', account: user.account, ip, ok: false, detail: { code, action } })
      return reject(403, message)
    }
    // 服务面在场但这次动作失败(库不可用/内部缺陷)。与「插件未装载」的 503
    // 文案必须不同:前者重试或看日志,后者去看插件管理。客户端按文案分流。
    return reject(503, '会话协作暂时不可用（服务内部错误，请稍后重试）')
  }
}

// ── 小工具(避免 import routes.ts 的私有函数;本文件自足)────────────────

/** 用户行(结构面;set 里 access 的 UserRow 子集)。 */
interface PresenceUser {
  readonly id: number
  readonly account: string
}

/**
 * 登录用户(与 routes.ts 的 currentUser 同口径:resolveUser + 密码版本校验)。
 *
 * 为什么不用 `session.verify(cookie)`:verify 收的是**裸 token**,而 cookie 头里是
 * `name=token; name2=token2`。直接传 cookie 头会让 verify 拿整串当 token → 恒 undefined,
 * 表现为「登录了但端点 401」。故必须走 resolveUser 那层拆分。
 */
function requireUserSafe(deps: AccessDeps, req: AccessRequest): PresenceUser | undefined {
  const claims = deps.session.resolveUser(req.cookie)
  if (claims === undefined) return undefined
  const passwordVersion = deps.store.getPasswordVersion(claims.userId)
  if (passwordVersion === undefined || passwordVersion !== claims.passwordVersion) return undefined
  const user = deps.store.getUserById(claims.userId)
  return user === undefined ? undefined : { id: user.id, account: user.account }
}

/** 会话归属校验(判到本人才继续;跨账号/不存在一律 undefined → 404)。 */
function authorizeOwner(deps: AccessDeps, user: PresenceUser, sessionId: string): number | undefined {
  if (sessionId === '') return undefined
  try {
    return deps.store.sessionOwner(sessionId) === user.id ? user.id : undefined
  } catch {
    return undefined
  }
}

/** 同源闸(与 routes.ts 的 isSameOrigin 同口径:Origin 的 host 必须等于期望 host)。 */
function isSameOriginSafe(deps: AccessDeps, req: AccessRequest): boolean {
  const secure = deps.session.secure
  const publicOrigin = deps.publicOrigin
  const origin = req.origin
  if (origin === undefined || origin === '') return true // 无 Origin 头 = 非浏览器直连(如 verify 探针)
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (!secure && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  const expectedHost = publicOrigin === undefined ? req.host : new URL(publicOrigin).host
  return parsed.host === expectedHost
}

/** 统一错误应答。 */
function reject(status: number, error: string): AccessReply {
  return {
    status,
    headers: [['content-type', 'application/json; charset=utf-8'], ['cache-control', 'no-store']],
    body: JSON.stringify({ error }),
  }
}

/** 统一成功应答(一律 no-store:花名册与收件箱都是实时状态,缓存即显示过期)。 */
function json(status: number, value: unknown): AccessReply {
  return {
    status,
    headers: [['content-type', 'application/json; charset=utf-8'], ['cache-control', 'no-store']],
    body: JSON.stringify(value ?? null),
  }
}
