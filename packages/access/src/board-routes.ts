/**
 * 任务看板端点(铁律 T2:HTTP 面只在 access 登记)。
 *
 * ## 为什么用 cookie 身份、而看板与成员由服务面判
 * 登录 cookie 只回答"当前是谁";能不能看/改某个看板是**领域判定**,归
 * `@eterna/board` 的 BoardService(`board_member` 表)。access 只负责登录、
 * 同源闸、限速、审计,不复制任何成员规则——两处判定迟早不一致。
 *
 * ## 为什么 POST-only
 * `createNodeHandler` 的 pathname 已剥掉 query,GET 读不到参数;POST 顺带吃到
 * 同源闸(CSRF)与全局限速。与 adviser / presence / session-eval 同款。
 *
 * ## body 必须走 http.ts 的 parseJsonBody
 * `AccessRequest.body` 是 `Uint8Array`。presence 历史上在本层自写了一个只吃
 * string 的解析器,于是真容器里每个端点都读到空 body、恒 404(单测传字符串
 * body 把缺陷盖住了)。这里直接复用,不另写。
 *
 * ## 数据面归 board(结构面,不 import)
 * access 是 Tier1,不 import @eterna/board。服务面经 `ctx.reflect.get('eternaBoard')`
 * 现读,形状检查 fail-closed:插件未装载 → 503(不是 500)。
 */
import type { AccessDeps } from './routes.ts'
import type { AccessReply, AccessRequest } from './http.ts'
import { clientIp, parseJsonBody } from './http.ts'

/** 端点前缀(plugin.ts 据此走异步入口;唯一事实源)。 */
export const BOARD_ROUTE_PREFIX = '/access/api/board/'

/** 操作者(由登录态铸出;服务面只认这个,不认请求体里的账号)。 */
export interface BoardActor {
  readonly account: string
  readonly userId: number
}

/**
 * board 服务面的结构子集。
 *
 * 只声明本层真正用到的成员:多一个就多一处随实现漂移的形状检查。
 * 返回类型统一 `unknown`(应答原样透传给浏览器,access 不解释业务结构)。
 */
export interface BoardFace {
  snapshot(actor: BoardActor, input: {
    readonly boardId?: string | null
    readonly from?: string | null
    readonly to?: string | null
  }): unknown
  quickAdd(actor: BoardActor, input: { readonly text: string; readonly boardId?: string | null }): unknown
  saveTask(actor: BoardActor, input: {
    readonly id?: string
    readonly boardId?: string | null
    readonly expectedRev?: number
    readonly patch: Record<string, unknown>
  }): unknown
  moveTask(actor: BoardActor, input: {
    readonly id: string
    readonly boardId?: string | null
    readonly status?: 'todo' | 'doing' | 'done'
    readonly scheduledOn?: string | null
    readonly expectedRev?: number
  }): unknown
  deleteTask(actor: BoardActor, input: { readonly id: string; readonly boardId?: string | null }): unknown
  saveEvent(actor: BoardActor, input: {
    readonly id?: string
    readonly boardId?: string | null
    readonly expectedRev?: number
    readonly patch: Record<string, unknown>
  }): unknown
  moveEvent(actor: BoardActor, input: { readonly id: string; readonly boardId?: string | null; readonly startOn: string }): unknown
  deleteEvent(actor: BoardActor, input: { readonly id: string; readonly boardId?: string | null }): unknown
  boards(actor: BoardActor): unknown
  createBoard(actor: BoardActor, input: { readonly name: string }): unknown
  renameBoard(actor: BoardActor, input: { readonly boardId: string; readonly name: string }): unknown
  archiveBoard(actor: BoardActor, input: { readonly boardId: string }): unknown
  inviteByAccount(actor: BoardActor, input: { readonly boardId: string; readonly account: string; readonly role: string }): unknown
  createInviteLink(actor: BoardActor, input: { readonly boardId: string; readonly role: string }): unknown
  joinByToken(actor: BoardActor, input: { readonly token: string }): unknown
  acceptInvite(actor: BoardActor, input: { readonly boardId: string }): unknown
  updateMember(actor: BoardActor, input: { readonly boardId: string; readonly account: string; readonly role: string }): unknown
  removeMember(actor: BoardActor, input: { readonly boardId: string; readonly account: string }): unknown
  activity(actor: BoardActor, input: { readonly boardId: string; readonly limit?: number }): unknown
}

/** 请求体取字符串(非字符串 → 空串)。 */
function bodyString(body: Record<string, unknown> | undefined, key: string): string {
  if (body === undefined) return ''
  const value = body[key]
  return typeof value === 'string' ? value : ''
}

/** 请求体取可选字符串(null/缺失 → undefined)。 */
function bodyOptional(body: Record<string, unknown> | undefined, key: string): string | undefined {
  if (body === undefined) return undefined
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

/** 请求体取看板 id:`null`/空串 = 个人空间。 */
function bodyBoard(body: Record<string, unknown> | undefined): string | null | undefined {
  if (body === undefined) return undefined
  if (!('board' in body)) return undefined
  const value = body.board
  if (value === null || value === '') return null
  return typeof value === 'string' ? value : undefined
}

/** 请求体取对象字段集。 */
function bodyObject(body: Record<string, unknown> | undefined, key: string): Record<string, unknown> {
  if (body === undefined) return {}
  const value = body[key]
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** 请求体取数字(非有限数 → undefined)。 */
function bodyNumber(body: Record<string, unknown> | undefined, key: string): number | undefined {
  if (body === undefined) return undefined
  const value = body[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 任务看板入口(异步:服务面可能懒开库/查库,同步入口会阻塞 handler 链)。
 *
 * @param deps - access 依赖面(board 经 deps.board 现读)。
 * @param req - 已解析请求。
 * @returns 应答(永不 reject;内部异常收口为 503)。
 */
export async function handleBoardRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return reject(405, 'method not allowed')
  if (!isSameOriginSafe(deps, req)) return reject(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return reject(429, '请求过于频繁，请稍后再试')

  const action = req.pathname.slice(BOARD_ROUTE_PREFIX.length)
  const user = requireUserSafe(deps, req)
  if (user === undefined) return reject(401, '未登录')

  const face = deps.board?.()
  if (face === undefined) return reject(503, '任务看板未就绪')

  const actor: BoardActor = { account: user.account, userId: user.id }
  const body = parseJsonBody(req.body)

  try {
    if (action === 'snapshot') {
      const board = bodyBoard(body)
      const from = bodyOptional(body, 'from')
      const to = bodyOptional(body, 'to')
      return json(200, face.snapshot(actor, {
        ...board === undefined ? {} : { boardId: board },
        ...from === undefined ? {} : { from },
        ...to === undefined ? {} : { to },
      }))
    }

    if (action === 'quick-add') {
      const text = bodyString(body, 'text').trim()
      if (text === '') return reject(400, '说一句话再添加')
      const board = bodyBoard(body)
      const result = face.quickAdd(actor, { text, ...board === undefined ? {} : { boardId: board } })
      deps.audit({ kind: 'access.board.quick-add', account: user.account, ip, ok: true })
      return json(200, result)
    }

    if (action === 'task-save') {
      const board = bodyBoard(body)
      const expectedRev = bodyNumber(body, 'expectedRev')
      const result = face.saveTask(actor, {
        ...bodyString(body, 'id') === '' ? {} : { id: bodyString(body, 'id') },
        ...board === undefined ? {} : { boardId: board },
        ...expectedRev === undefined ? {} : { expectedRev },
        patch: bodyObject(body, 'fields'),
      })
      deps.audit({ kind: 'access.board.task-save', account: user.account, ip, ok: true, detail: { id: bodyString(body, 'id') } })
      return json(200, result)
    }

    if (action === 'task-move') {
      const id = bodyString(body, 'id')
      if (id === '') return reject(400, '缺少任务 id')
      const board = bodyBoard(body)
      const status = bodyOptional(body, 'status')
      if (status !== undefined && status !== 'todo' && status !== 'doing' && status !== 'done') {
        return reject(400, '未知状态')
      }
      let scheduledOn: string | null | undefined
      if (body !== undefined && 'scheduledOn' in body) {
        const value = body.scheduledOn
        scheduledOn = value === null ? null : typeof value === 'string' ? value : undefined
      }
      const result = face.moveTask(actor, {
        id,
        ...board === undefined ? {} : { boardId: board },
        ...status === undefined ? {} : { status },
        ...scheduledOn === undefined ? {} : { scheduledOn },
      })
      deps.audit({ kind: 'access.board.task-move', account: user.account, ip, ok: true, detail: { id } })
      return json(200, result)
    }

    if (action === 'task-delete') {
      const id = bodyString(body, 'id')
      if (id === '') return reject(400, '缺少任务 id')
      const board = bodyBoard(body)
      const result = face.deleteTask(actor, { id, ...board === undefined ? {} : { boardId: board } })
      deps.audit({ kind: 'access.board.task-delete', account: user.account, ip, ok: true, detail: { id } })
      return json(200, result)
    }

    if (action === 'event-save') {
      const board = bodyBoard(body)
      const expectedRev = bodyNumber(body, 'expectedRev')
      const result = face.saveEvent(actor, {
        ...bodyString(body, 'id') === '' ? {} : { id: bodyString(body, 'id') },
        ...board === undefined ? {} : { boardId: board },
        ...expectedRev === undefined ? {} : { expectedRev },
        patch: bodyObject(body, 'fields'),
      })
      deps.audit({ kind: 'access.board.event-save', account: user.account, ip, ok: true })
      return json(200, result)
    }

    if (action === 'event-move') {
      const id = bodyString(body, 'id')
      const startOn = bodyString(body, 'startOn')
      if (id === '' || startOn === '') return reject(400, '缺少日程 id 或开始日')
      const board = bodyBoard(body)
      const result = face.moveEvent(actor, { id, startOn, ...board === undefined ? {} : { boardId: board } })
      deps.audit({ kind: 'access.board.event-move', account: user.account, ip, ok: true, detail: { id } })
      return json(200, result)
    }

    if (action === 'event-delete') {
      const id = bodyString(body, 'id')
      if (id === '') return reject(400, '缺少日程 id')
      const board = bodyBoard(body)
      const result = face.deleteEvent(actor, { id, ...board === undefined ? {} : { boardId: board } })
      deps.audit({ kind: 'access.board.event-delete', account: user.account, ip, ok: true, detail: { id } })
      return json(200, result)
    }

    if (action === 'boards') return json(200, face.boards(actor))

    if (action === 'board-create') {
      const name = bodyString(body, 'name').trim()
      if (name === '') return reject(400, '看板名称不能为空')
      const result = face.createBoard(actor, { name })
      deps.audit({ kind: 'access.board.create', account: user.account, ip, ok: true })
      return json(200, result)
    }

    if (action === 'board-rename') {
      const boardId = bodyString(body, 'board')
      const name = bodyString(body, 'name').trim()
      if (boardId === '' || name === '') return reject(400, '缺少看板或名称')
      const result = face.renameBoard(actor, { boardId, name })
      deps.audit({ kind: 'access.board.rename', account: user.account, ip, ok: true, detail: { board: boardId } })
      return json(200, result)
    }

    if (action === 'board-archive') {
      const boardId = bodyString(body, 'board')
      if (boardId === '') return reject(400, '缺少看板')
      face.archiveBoard(actor, { boardId })
      deps.audit({ kind: 'access.board.archive', account: user.account, ip, ok: true, detail: { board: boardId } })
      return json(200, { archived: true })
    }

    if (action === 'board-share') {
      const boardId = bodyString(body, 'board')
      const account = bodyString(body, 'account').trim()
      const role = bodyString(body, 'role') === '' ? 'editor' : bodyString(body, 'role')
      if (boardId === '' || account === '') return reject(400, '缺少看板或账号')
      const result = face.inviteByAccount(actor, { boardId, account, role })
      deps.audit({ kind: 'access.board.share', account: user.account, ip, ok: true, detail: { board: boardId, invitee: account } })
      return json(200, result)
    }

    if (action === 'board-invite-link') {
      const boardId = bodyString(body, 'board')
      if (boardId === '') return reject(400, '缺少看板')
      const role = bodyString(body, 'role') === '' ? 'editor' : bodyString(body, 'role')
      const result = face.createInviteLink(actor, { boardId, role })
      deps.audit({ kind: 'access.board.invite-link', account: user.account, ip, ok: true, detail: { board: boardId } })
      return json(200, result)
    }

    if (action === 'board-join') {
      const token = bodyString(body, 'token').trim()
      if (token === '') return reject(400, '缺少邀请令牌')
      const result = face.joinByToken(actor, { token })
      deps.audit({ kind: 'access.board.join', account: user.account, ip, ok: true })
      return json(200, result)
    }

    if (action === 'board-accept') {
      const boardId = bodyString(body, 'board')
      if (boardId === '') return reject(400, '缺少看板')
      const result = face.acceptInvite(actor, { boardId })
      deps.audit({ kind: 'access.board.accept', account: user.account, ip, ok: true, detail: { board: boardId } })
      return json(200, result)
    }

    if (action === 'board-member-update') {
      const boardId = bodyString(body, 'board')
      const account = bodyString(body, 'account')
      const role = bodyString(body, 'role')
      if (boardId === '' || account === '' || role === '') return reject(400, '缺少看板/账号/角色')
      const result = face.updateMember(actor, { boardId, account, role })
      deps.audit({ kind: 'access.board.member-role', account: user.account, ip, ok: true, detail: { board: boardId, member: account, role } })
      return json(200, result)
    }

    if (action === 'board-member-remove') {
      const boardId = bodyString(body, 'board')
      const account = bodyString(body, 'account')
      if (boardId === '' || account === '') return reject(400, '缺少看板或账号')
      face.removeMember(actor, { boardId, account })
      deps.audit({ kind: 'access.board.member-remove', account: user.account, ip, ok: true, detail: { board: boardId, member: account } })
      return json(200, { removed: true })
    }

    if (action === 'activity') {
      const boardId = bodyString(body, 'board')
      if (boardId === '') return reject(400, '缺少看板')
      const limit = bodyNumber(body, 'limit')
      return json(200, face.activity(actor, { boardId, ...limit === undefined ? {} : { limit } }))
    }

    return reject(404, 'not found')
  } catch (error) {
    // 服务面的类型化失败 → HTTP 映射;其它异常一律 503(不把内部细节吐给客户端)。
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { readonly code: unknown }).code)
      : ''
    const message = error instanceof Error ? error.message : '任务看板处理失败'
    if (code === 'invalid') return reject(400, message)
    if (code === 'not-found') return reject(404, message)
    if (code === 'conflict') return reject(409, message)
    if (code === 'denied') {
      deps.audit({ kind: 'access.board.denied', account: user.account, ip, ok: false, detail: { code, action } })
      return reject(403, message)
    }
    if (code === 'unavailable') return reject(503, message)
    return reject(503, '任务看板暂时不可用')
  }
}

// ── 小工具(自足,不 import routes.ts 的私有函数)──────────────────────────

/** 用户行(结构面)。 */
interface BoardUser {
  readonly id: number
  readonly account: string
}

/**
 * 登录用户(resolveUser + 密码版本校验;与 presence-routes 同口径)。
 *
 * 不用 `session.verify(cookie)`:`verify` 收裸 token,而 cookie 头是
 * `name=token; name2=token2`——直接传会让 verify 恒 undefined(表现为"登录了但 401")。
 */
function requireUserSafe(deps: AccessDeps, req: AccessRequest): BoardUser | undefined {
  const claims = deps.session.resolveUser(req.cookie)
  if (claims === undefined) return undefined
  const passwordVersion = deps.store.getPasswordVersion(claims.userId)
  if (passwordVersion === undefined || passwordVersion !== claims.passwordVersion) return undefined
  const user = deps.store.getUserById(claims.userId)
  return user === undefined ? undefined : { id: user.id, account: user.account }
}

/** 同源闸(与 routes.ts 同口径:Origin 的 host 必须等于期望 host)。 */
function isSameOriginSafe(deps: AccessDeps, req: AccessRequest): boolean {
  const secure = deps.session.secure
  const publicOrigin = deps.publicOrigin
  const origin = req.origin
  if (origin === undefined || origin === '') return true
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

/** 统一成功应答(一律 no-store:任务看板是实时状态,缓存即显示过期)。 */
function json(status: number, value: unknown): AccessReply {
  return {
    status,
    headers: [['content-type', 'application/json; charset=utf-8'], ['cache-control', 'no-store']],
    body: JSON.stringify(value ?? null),
  }
}
