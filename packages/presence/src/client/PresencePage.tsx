/**
 * 会话协作页(`sidebar.panellist` 入口 + 宿主 `main` keyed 页)。
 *
 * ## 形态纪律(frontend-style v4 + 原型评审)
 * - 三块按重要性排:**重叠告警** → **花名册** → **收件箱**。告警在最上面是因为
 *   它是唯一"会让人停手"的信息;花名册是常态阅读面;收件箱是需要动作的待办。
 * - 状态走**色 + 形 + 字**三重:v4 明确禁止只靠颜色表意(色盲不可读)。
 * - 权重/预算:每屏强调色 ≤2 处(主按钮 + 告警主按钮),卡片正文 ≤3 行。
 * - 重叠是**提示不是判定**:文案写"可能重复",动作给"看声明/问一句"而不是"停止"。
 *
 * ## 数据口径
 * 会话 id 从宿主的 standard prop 拿(`sessionId`);快照一次拉全(花名册+收件箱+
 * 重叠),60 秒自动刷新(只读聚合,重复拉取无副作用)。日期不伪造:没有标题就显示
 * 会话 id 尾号,没有声明就写"未声明工作"。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  PresenceApiError,
  ackMessage,
  declareWork,
  fetchOverview,
  fetchSnapshot,
  replyMessage,
  sendMessage,
  type PresenceMessageView,
  type PresenceRosterEntryView,
  type PresenceSnapshotView,
} from './api.ts'

/** 自动刷新间隔(只读聚合;与评测总览同档)。 */
const REFRESH_MS = 60_000

/** 页面 props(宿主标准面:当前会话 id)。 */
export interface PresencePageProps {
  readonly sessionId?: string
}

/** 活跃度中文(色 + 形之外的第三重)。 */
function activityLabel(activity: PresenceRosterEntryView['activity']): string {
  return activity === 'running' ? '运行中' : activity === 'idle' ? '空闲' : '离线'
}

/** 角色中文。 */
function roleLabel(role: PresenceRosterEntryView['role']): string {
  return role === 'main' ? '主会话' : '子会话'
}

/** 消息状态中文。 */
function stateLabel(state: PresenceMessageView['state']): string {
  if (state === 'pending') return '待送达'
  if (state === 'delivered') return '待处理'
  if (state === 'answered') return '已回复'
  if (state === 'acked') return '已确认'
  return '已过期'
}

/** 会话短 id(面板上太长会挤掉标题)。 */
function shortId(sessionId: string): string {
  if (sessionId.length <= 14) return sessionId
  return `${sessionId.slice(0, 6)}…${sessionId.slice(-4)}`
}

/** ISO → 相对时间(中文)。 */
function relativeTime(iso: string | undefined): string {
  if (iso === undefined || iso === '') return ''
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return ''
  const diff = Date.now() - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

/**
 * 错误文案(按 status 分支:四类含义完全不同)。
 *
 * 503 直接透传服务端的 error:服务端已把「插件未装载」与「服务内部错误」
 * 分成两句文案,客户端再统一改写成「内核未就绪」会把后者也指去插件管理
 * (2026-12-02 方法名漂移就是这么被藏住的)。
 */
function errorMessageOf(error: unknown): string {
  if (error instanceof PresenceApiError) {
    if (error.status === 401) return '登录状态已失效，请重新登录后刷新。'
    if (error.status === 404) return '当前会话不属于你的账号，无法查看协作信息。'
    if (error.status === 403) return error.message
    if (error.status === 503) return error.message
    return `请求失败（HTTP ${error.status}）：${error.message}`
  }
  if (error instanceof Error && error.name === 'AbortError') return ''
  return '无法连接服务端，检查网络后重试。'
}

/** 一个会话行。 */
function RosterRow(props: { readonly entry: PresenceRosterEntryView; readonly onMessage: (sessionId: string) => void }): ReactElement {
  const { entry, onMessage } = props
  const title = entry.title !== undefined && entry.title !== '' ? entry.title : shortId(entry.sessionId)
  return (
    <div data-row data-session={entry.sessionId}>
      <span data-dot data-state={entry.activity} role="img" aria-label={activityLabel(entry.activity)}>
        <span data-glyph></span>
      </span>
      <div>
        <div data-row-head>
          <span data-row-title>{title}</span>
          <span data-chip data-kind="role">{roleLabel(entry.role)}</span>
        </div>
        <div data-row-claim>
          {entry.claim === undefined ? '未声明工作' : `正在做：${entry.claim.topic}`}
        </div>
        {entry.claim === undefined || entry.claim.paths.length === 0 ? null : (
          <div data-paths>
            {entry.claim.paths.slice(0, 6).map(path => <span key={path} data-path>{path}</span>)}
          </div>
        )}
        {entry.title === undefined || entry.title === '' ? (
          <div data-row-session>{shortId(entry.sessionId)}</div>
        ) : null}
      </div>
      <div data-row-end>
        <span data-chip data-kind={entry.activity === 'running' ? 'sync' : 'plain'}>
          {activityLabel(entry.activity)}
        </span>
        <button
          type="button"
          data-action="message"
          onClick={() => { onMessage(entry.sessionId) }}
          aria-label={`给 ${title} 发消息`}
        >发消息</button>
      </div>
    </div>
  )
}

/** 一条消息卡。 */
function MessageCard(props: {
  readonly message: PresenceMessageView
  readonly onReply: (message: PresenceMessageView, text: string) => void
  readonly onAck: (message: PresenceMessageView) => void
  readonly busy: boolean
}): ReactElement {
  const { message, onReply, onAck, busy } = props
  const [text, setText] = useState('')
  const settled = message.state === 'answered' || message.state === 'acked' || message.state === 'expired'
  return (
    <div data-msg data-settled={settled}>
      <div data-msg-head>
        <span data-msg-from>{shortId(message.fromSessionId)}</span>
        <span data-chip data-kind={settled ? 'plain' : 'warn'}>{stateLabel(message.state)}</span>
        <span data-msg-when>{relativeTime(message.createdAt)}</span>
      </div>
      <p data-msg-text>{message.text}</p>
      {message.note === undefined ? null : <div data-msg-note>{message.note}</div>}
      {settled ? null : (
        <>
          <div data-reply>
            <input
              data-input
              type="text"
              value={text}
              placeholder="写一句结论…"
              aria-label="回复内容"
              onChange={(event) => { setText(event.target.value) }}
            />
            <button
              type="button"
              data-action="reply"
              disabled={busy || text.trim() === ''}
              onClick={() => {
                onReply(message, text.trim())
                setText('')
              }}
            >回复</button>
          </div>
          <div data-msg-foot>
            <button type="button" data-action="ack" data-ghost="true" disabled={busy} onClick={() => { onAck(message) }}>
              仅确认收到
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * 会话协作页。
 *
 * ## 会话视角从哪来(props 可能为空)
 * `main` keyed 槽**不提供会话绑定**(上游 ui-layout:`conversation` 之外的 key
 * 一律无 Session binding;`PanelInfo` 只有 `activePanelId`)。所以本页不依赖
 * `props.sessionId`:有就用(宿主的会话内嵌场景),没有就走 `overview`——服务端
 * 挑一个本人的主会话当视角,并把它一起返回。面板看的是"本人其它会话",
 * 视角只决定 `me`/排除谁/读谁收件箱,任一主会话都是同一份数据。
 *
 * @param props - 可选会话 id(来自会话内嵌场景;侧栏全局页没有)。
 * @returns 页面元素。
 */
export function PresencePage(props: PresencePageProps): ReactElement {
  const [viewer, setViewer] = useState(props.sessionId ?? '')
  const [snapshot, setSnapshot] = useState<PresenceSnapshotView | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [declaring, setDeclaring] = useState(false)
  const [declareTopic, setDeclareTopic] = useState('')
  const [declarePaths, setDeclarePaths] = useState('')
  const abortRef = useRef<AbortController | undefined>(undefined)

  const load = useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    try {
      // 有会话 id 就按会话拉;没有则走全局视角(服务端挑一个本人主会话)。
      if (props.sessionId !== undefined && props.sessionId !== '') {
        const next = await fetchSnapshot(props.sessionId, controller.signal)
        setViewer(props.sessionId)
        setSnapshot(next)
      } else {
        const next = await fetchOverview(controller.signal)
        if (next.viewer !== undefined && next.viewer !== '') setViewer(next.viewer)
        setSnapshot(next)
      }
      setError('')
    } catch (error_) {
      const message = errorMessageOf(error_)
      if (message !== '') setError(message)
    }
  }, [props.sessionId])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => {
      clearInterval(timer)
      abortRef.current?.abort()
    }
  }, [load])

  /** 统一的动作包装(防重复点击 + 动作后刷新)。 */
  const run = useCallback(async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await load()
    } catch (error_) {
      const message = errorMessageOf(error_)
      if (message !== '') setError(message)
    } finally {
      setBusy(false)
    }
  }, [busy, load])

  if (viewer === '') {
    // 走全局视角时 viewer 由服务端返回;这里为空只可能是「账号下一个会话都没有」。
    return (
      <div data-eterna-presence="page">
        <div data-empty>
          {error === '' ? '还没有可查看的会话' : error}
          <span data-why>
            {error === '' ? '先在左侧新建一个会话,再回到本页查看协作花名册。' : '点右上角刷新重试;持续失败请检查部署。'}
          </span>
        </div>
      </div>
    )
  }

  const entries = snapshot?.entries ?? []
  const messages = snapshot?.inbox ?? []
  const overlaps = snapshot?.overlaps ?? []
  const pending = messages.filter(message => message.state === 'pending' || message.state === 'delivered')

  return (
    <div data-eterna-presence="page">
      <div data-head>
        <div data-titles>
          <h1>会话协作</h1>
          <p data-sub>同一账号下的会话互相看得见在做的事；开工前查重，做完前收信。</p>
        </div>
        <div data-actions>
          <button type="button" data-action="refresh" data-ghost="true" disabled={busy} onClick={() => { void load() }}>
            刷新
          </button>
          <button
            type="button"
            data-action="declare"
            data-primary="true"
            onClick={() => { setDeclaring(value => !value) }}
          >
            {snapshot === undefined ? '声明当前工作' : '声明当前工作'}
          </button>
        </div>
      </div>

      {error === '' ? null : <div data-error role="alert"><Icon name="bell" size={16} />{error}</div>}

      {declaring ? (
        <div data-declare>
          <div data-row-inline>
            <span data-label>在做什么</span>
            <input
              data-input
              type="text"
              value={declareTopic}
              placeholder="一句话说清（如「重构消息台账的状态机」）"
              aria-label="工作主题"
              onChange={(event) => { setDeclareTopic(event.target.value) }}
            />
          </div>
          <div data-row-inline>
            <span data-label>涉及路径</span>
            <input
              data-input
              type="text"
              value={declarePaths}
              placeholder="逗号分隔（如 packages/presence/src/store）"
              aria-label="涉及路径"
              onChange={(event) => { setDeclarePaths(event.target.value) }}
            />
          </div>
          <div data-row-inline>
            <button
              type="button"
              data-action="declare-save"
              data-primary="true"
              disabled={busy || declareTopic.trim() === ''}
              onClick={() => {
                const paths = declarePaths.split(',').map(path => path.trim()).filter(path => path !== '')
                void run(async () => {
                  await declareWork(viewer, {
                    topic: declareTopic.trim(),
                    ...paths.length === 0 ? {} : { paths },
                  })
                  setDeclareTopic('')
                  setDeclarePaths('')
                  setDeclaring(false)
                })
              }}
            >保存声明</button>
            <button type="button" data-action="declare-cancel" data-ghost="true" onClick={() => { setDeclaring(false) }}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {overlaps.length === 0 ? null : (
        <section aria-labelledby="presence-overlap-h">
          <div data-sec-h>
            <h2 id="presence-overlap-h">可能重复的工作</h2>
            <span data-count>{overlaps.length} 处</span>
          </div>
          {overlaps.slice(0, 3).map(overlap => (
            <div data-alert key={`${overlap.withSessionId}:${overlap.withClaimId ?? ''}`}>
              <span data-alert-mark role="img" aria-label="重叠提示"><Icon name="bell" size={16} /></span>
              <div data-alert-body>
                <div data-alert-title>{overlap.summary}</div>
                <div data-alert-detail>
                  与 <em>{shortId(overlap.withSessionId)}</em> 的声明重合度{' '}
                  <em>{Math.round(overlap.score * 100)}%</em>
                  {' '}（{overlap.reasons.includes('topic') ? '主题相近' : ''}
                  {overlap.reasons.includes('topic') && overlap.reasons.includes('path') ? '、' : ''}
                  {overlap.reasons.includes('path') ? '路径重叠' : ''}）
                </div>
              </div>
              <div data-alert-ops>
                <button
                  type="button"
                  data-action="overlap-ask"
                  data-primary="true"
                  disabled={busy}
                  onClick={() => {
                    void run(async () => {
                      await replyOrSend(viewer, overlap.withSessionId)
                    })
                  }}
                >问一句</button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section aria-labelledby="presence-roster-h">
        <div data-sec-h>
          <h2 id="presence-roster-h">现在在做什么</h2>
          <span data-count>{entries.length === 0 ? '暂无其它会话' : `${entries.length} 个会话`}</span>
        </div>
        {entries.length === 0 ? (
          <div data-empty>
            当前没有其它会话
            <span data-why>可能只有你一个会话在工作，或其它会话尚未声明。</span>
          </div>
        ) : (
          <div data-roster>
            {entries.map(entry => (
              <RosterRow
                key={entry.sessionId}
                entry={entry}
                onMessage={(target) => {
                  // 「发消息」按钮把目标会话填进回复框语义:用 send 端点发一句默认询问。
                  void run(async () => { await replyOrSend(viewer, target) })
                }}
              />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="presence-inbox-h">
        <div data-sec-h>
          <h2 id="presence-inbox-h">发给你的消息</h2>
          <span data-count>{pending.length === 0 ? '没有待处理' : `${pending.length} 条待处理`}</span>
        </div>
        {messages.length === 0 ? (
          <div data-empty>
            没有消息
            <span data-why>其它会话给你发消息后会出现在这里。</span>
          </div>
        ) : (
          <div data-inbox>
            {messages.slice(0, 30).map(message => (
              <MessageCard
                key={message.id}
                message={message}
                busy={busy}
                onReply={(target, text) => {
                  void run(async () => {
                    await replyMessage(viewer, { to: target.fromSessionId, text, replyTo: target.id })
                  })
                }}
                onAck={(target) => {
                  void run(async () => { await ackMessage(viewer, target.id) })
                }}
              />
            ))}
          </div>
        )}
      </section>

      <p data-foot-note>
        <strong>怎么读这块：</strong>花名册只列同一账号下的会话；参谋等私人旁注会话不会出现，也不可投递。
        声明每条会话只保留最近一条，超时后不再参与查重。重叠度是<strong>提示不是判定</strong>——
        碰巧改同一模块的不同部分不必沟通。离线会话仍可收消息，但不会因此被唤醒。
      </p>
    </div>
  )
}

/**
 * 「问一句」/「发消息」的共用实现:发一条询问,询问内容写清来意(不写试探性内容)。
 *
 * 为什么不复用 reply:这里没有 `replyTo`(不是回复某条收到的消息,而是新的接触)。
 */
async function replyOrSend(sessionId: string, targetSessionId: string): Promise<void> {
  await sendMessage(sessionId, {
    to: targetSessionId,
    text: '看到你的工作声明与我的可能重叠。想确认一下是不是同一件事（是的话我们分工或一方停手，不是的话我继续）。',
  })
}
