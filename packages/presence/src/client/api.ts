/**
 * 会话协作客户端 API 面:同源 fetch 封装(/access/api/presence/*)。
 *
 * ## 为什么每条都要带 session id
 * 面板看到的每一行是**另一个会话**,cookie 只回答"当前登录是谁"。故身份分两层:
 * cookie 管能不能看(access 侧归属校验),session id 管看哪一个。缺 session 一律
 * 400/404——面板不能在没有目标会话的情况下"看全部",那会绕过归属校验。
 *
 * ## 错误面
 * access 用 `{error: 中文}` 回错(status 非 2xx)。本层统一抛 {@link PresenceApiError}
 * 并把 status 带出来,让 UI 能区分「未登录 401」「不属于你 404」「内核未就绪 503」
 * 与「授权拒绝 403」——四者的用户可见文案完全不同。
 */

/** 端点前缀(唯一事实源,与 access 的 PRESENCE_ROUTE_PREFIX 对齐)。 */
const API = '/access/api/presence/'

/** 会话角色 / 活跃度(与服务面同形)。 */
export type PresenceRoleView = 'main' | 'sub'
export type PresenceActivityView = 'running' | 'idle' | 'offline'
export type PresenceMessageStateView = 'pending' | 'delivered' | 'answered' | 'acked' | 'expired'

/** 一条工作声明(与服务面 Claim 同形)。 */
export interface PresenceClaimView {
  readonly id: string
  readonly sessionId: string
  readonly topic: string
  readonly paths: readonly string[]
  readonly status: 'active' | 'done' | 'dropped'
  readonly createdAt: string
  readonly updatedAt: string
}

/** 花名册一行。 */
export interface PresenceRosterEntryView {
  readonly sessionId: string
  readonly role: PresenceRoleView
  readonly activity: PresenceActivityView
  readonly title?: string
  readonly parentSessionId?: string
  readonly claim?: PresenceClaimView
  readonly recentAction?: string
  readonly lastActiveAt?: number
}

/** 一条消息。 */
export interface PresenceMessageView {
  readonly id: string
  readonly fromSessionId: string
  readonly toSessionId: string
  readonly text: string
  readonly mode: 'queue' | 'steer' | 'inject'
  readonly state: PresenceMessageStateView
  readonly clientRef?: string
  readonly replyTo?: string
  readonly note?: string
  readonly createdAt: string
  readonly deliveredAt?: string
  readonly settledAt?: string
}

/** 重叠告警一行。 */
export interface PresenceOverlapView {
  readonly withSessionId: string
  readonly withClaimId?: string
  readonly score: number
  readonly reasons: readonly ('topic' | 'path')[]
  readonly summary: string
}

/** 花名册快照(页面的全部数据来源)。 */
export interface PresenceSnapshotView {
  readonly me: string
  readonly entries: readonly PresenceRosterEntryView[]
  readonly inbox: readonly PresenceMessageView[]
  readonly overlaps: readonly PresenceOverlapView[]
  readonly generatedAt: number
}

/** 生效配置(设置分区读面)。 */
export interface PresenceConfigView {
  readonly enabled: boolean
  readonly defaultMode: 'queue' | 'steer' | 'inject'
  readonly allowSubToForeignMain: boolean
  readonly claimTtlMs: number
  readonly messageTtlMs: number
  readonly overlapThreshold: number
  readonly topicWeight: number
}

/** 一次投递的结果。 */
export interface PresenceSendOutcomeView {
  readonly message: PresenceMessageView
  readonly channel: 'subagents' | 'live-agent' | 'cold-resume' | 'unreachable'
  readonly delivered: boolean
  readonly note?: string
}

/** 端点错误(带 status,供 UI 分支文案)。 */
export class PresenceApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'PresenceApiError'
    this.status = status
  }
}

/** 统一的 POST 调用。 */
async function post<T>(action: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${API}${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    ...signal === undefined ? {} : { signal },
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const message = typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? String((parsed as { readonly error: unknown }).error)
      : `请求失败(HTTP ${response.status})`
    throw new PresenceApiError(response.status, message)
  }
  return parsed as T
}

/** 花名册快照(含收件箱与重叠告警;一次拉全)。 */
export function fetchSnapshot(sessionId: string, signal?: AbortSignal): Promise<PresenceSnapshotView> {
  return post<PresenceSnapshotView>('snapshot', { session: sessionId }, signal)
}

/**
 * 全局视角快照(**不需要会话 id**;侧栏页用)。
 *
 * ## 为什么侧栏页必须走这条
 * `main` keyed 页拿不到会话绑定(上游 ui-layout:`conversation` 之外的 key
 * 一律无 Session binding,`PanelInfo` 只有 `activePanelId`)。所以页面无法向
 * `snapshot` 提供会话 id——而它其实也不需要:面板看的是"本人其它会话",
 * 视角取本人任一主会话都是同一份数据。服务端挑一个视角并连同 `viewer`
 * 一起返回,页面据此知道自己"是谁"。
 *
 * @param signal - 取消信号。
 * @returns 快照 + `viewer`(服务端选定的视角会话)。
 */
export function fetchOverview(signal?: AbortSignal): Promise<PresenceSnapshotView & { readonly viewer?: string }> {
  return post<PresenceSnapshotView & { readonly viewer?: string }>('overview', {}, signal)
}

/** 收件箱(可选含已处理历史)。 */
export function fetchInbox(
  sessionId: string,
  includeSettled: boolean,
  signal?: AbortSignal,
): Promise<{ readonly messages: readonly PresenceMessageView[] }> {
  return post('inbox', { session: sessionId, includeSettled }, signal)
}

/** 声明当前工作(返回落库后的声明 + 重叠报告)。 */
export function declareWork(
  sessionId: string,
  input: { readonly topic: string; readonly paths?: readonly string[] },
  signal?: AbortSignal,
): Promise<{
  readonly claim: PresenceClaimView
  readonly report: { readonly warnings: readonly PresenceOverlapView[]; readonly comparedAgainst: number }
}> {
  return post('declare', {
    session: sessionId,
    topic: input.topic,
    ...input.paths === undefined ? {} : { paths: input.paths },
  }, signal)
}

/** 结束当前声明。 */
export function endClaim(sessionId: string, status: 'done' | 'dropped' = 'done', signal?: AbortSignal): Promise<{ readonly ended: number }> {
  return post('end-claim', { session: sessionId, status }, signal)
}

/** 发消息。 */
export function sendMessage(
  sessionId: string,
  input: { readonly to: string; readonly text: string; readonly mode?: 'queue' | 'steer' | 'inject' },
  signal?: AbortSignal,
): Promise<PresenceSendOutcomeView> {
  return post('send', {
    session: sessionId,
    to: input.to,
    text: input.text,
    ...input.mode === undefined ? {} : { mode: input.mode },
  }, signal)
}

/** 回复一条收到的消息。 */
export function replyMessage(
  sessionId: string,
  input: { readonly to: string; readonly text: string; readonly replyTo: string },
  signal?: AbortSignal,
): Promise<PresenceSendOutcomeView> {
  return post('reply', { session: sessionId, ...input }, signal)
}

/** 仅确认收到。 */
export function ackMessage(sessionId: string, messageId: string, signal?: AbortSignal): Promise<{ readonly acked: boolean }> {
  return post('ack', { session: sessionId, messageId }, signal)
}

/** 生效配置(设置分区读面;带 session 则混入该账号的覆盖)。 */
export function fetchConfig(session?: string, signal?: AbortSignal): Promise<PresenceConfigView> {
  return post('settings', session === undefined || session === '' ? {} : { session }, signal)
}

/**
 * 保存账号级覆盖(设置分区写面)。
 *
 * 只接受三项安全无关字段;传 `null` 表示恢复部署默认。授权边界
 * (`enabled` / `allowSubToForeignMain`)与告警参数不可经此改写。
 *
 * @param session - 当前视角会话(写入落该账号的库)。
 * @param patch - 变更项。
 * @returns 保存后的生效配置。
 */
export function saveConfig(
  session: string,
  patch: {
    readonly defaultMode?: 'queue' | 'steer' | 'inject' | null
    readonly claimTtlMs?: number | null
    readonly messageTtlMs?: number | null
  },
  signal?: AbortSignal,
): Promise<PresenceConfigView> {
  return post('save-settings', { session, ...patch }, signal)
}
