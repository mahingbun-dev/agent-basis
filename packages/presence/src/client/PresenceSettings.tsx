/**
 * 设置弹窗分区「会话间协作」。
 *
 * ## 形态纪律(frontend-style §6 + AGENTS.md 铁律 4/5)
 * - 原生扩展点 = `settings.section` 分区,**不自建独立页面**;
 * - 资料类字段**合并保存**(脏检查 + 单个保存按钮),不是改一项发一次请求;
 * - 无破坏性操作、无 confirm/alert;文案全中文;数值带单位与区间说明;
 * - 令牌 `--et-*` / `--dsw-alias-*`,零字面色值。
 *
 * ## 为什么只有三项可改
 * 下面三块信息要分开看:
 * 1. **可改**(三项,安全无关):默认投递方式、工作声明有效期、离线消息补投时限。
 *    调错了最多是打扰自己或漏看己方消息,不越权。
 * 2. **只读·授权边界**(总开关、子会话→外部主):谁能给谁发消息只能在部署层定。
 *    设置弹窗若能改,任何用户都能重写投递授权面——与 authorize.ts 的单点判定冲突。
 * 3. **只读·告警参数**(重叠阈值、主题权重):它们同时影响**给别人**的告警,
 *    一个人调低就让全团队告警泛滥(泛滥 → 一律无视,比不告警更糟)。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  PresenceApiError,
  fetchConfig,
  fetchOverview,
  saveConfig,
  type PresenceConfigView,
} from './api.ts'

/** 毫秒 → 中文时长(取最大整数单位,不显示小数)。 */
function durationText(ms: number): string {
  if (ms <= 0) return '不超时'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.round(ms / 3_600_000)} 小时`
}

/**
 * 错误文案。
 *
 * 503 不再写死一句「内核未就绪」:**服务端已经把两类 503 分开**
 * (插件未装载 / 服务内部错误),这里直接透传它的 error 文案。
 * 2026-12-02 的方法名漂移把一次 TypeError 显示成「插件未装载」,
 * 让人白查了一轮插件管理——文案必须跟着服务端的口径走。
 */
function errorMessageOf(error: unknown): string {
  if (error instanceof PresenceApiError) {
    if (error.status === 401) return '登录状态已失效，请重新登录后刷新。'
    if (error.status === 503) return error.message
    if (error.status === 403) return `无权修改：${error.message}`
    return `操作失败（HTTP ${error.status}）：${error.message}`
  }
  return '无法连接服务端，检查网络后重试。'
}

/** 草稿(用户改了但还没保存的值)。 */
interface Draft {
  readonly defaultMode?: PresenceConfigView['defaultMode']
  readonly claimTtlMs?: number
  readonly messageTtlMs?: number
}

/** 分钟 ↔ 毫秒(输入框用分钟,存库用毫秒)。 */
const MINUTE = 60_000

/** 把毫秒取成整分钟(不足 1 分钟按 1)。 */
function toMinutes(ms: number): number {
  return Math.max(1, Math.round(ms / MINUTE))
}

/**
 * 「会话间协作」设置分区。
 *
 * @param props.sessionId - 当前视角会话(写入落该账号的库);缺席时只读。
 * @returns 分区元素。
 */
export function PresenceSettingsSection(props: { readonly sessionId?: string } = {}): ReactElement {
  const [config, setConfig] = useState<PresenceConfigView | undefined>(undefined)
  const [viewer, setViewer] = useState<string | undefined>(props.sessionId)
  const [draft, setDraft] = useState<Draft>({})
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    // 设置分区与侧栏页同款:宿主不给会话绑定,视角由服务端挑(overview 同时
    // 回报 viewer)。这里只用它的 viewer,不消费花名册数据。
    const resolveViewer = props.sessionId !== undefined && props.sessionId !== ''
      ? Promise.resolve(props.sessionId)
      : fetchOverview(controller.signal).then(snapshot => snapshot.viewer)
    void resolveViewer
      .then((resolved) => {
        if (cancelled) return undefined
        if (typeof resolved === 'string' && resolved !== '') setViewer(resolved)
        return fetchConfig(resolved, controller.signal)
      })
      .then((next) => {
        if (!cancelled && next !== undefined) setConfig(next)
      })
      .catch((error_: unknown) => {
        if (!cancelled) setError(errorMessageOf(error_))
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [props.sessionId])

  /** 脏检查:草稿与生效值不同的字段。 */
  const dirty = useMemo(() => {
    if (config === undefined) return [] as (keyof Draft)[]
    const keys: (keyof Draft)[] = []
    if (draft.defaultMode !== undefined && draft.defaultMode !== config.defaultMode) keys.push('defaultMode')
    if (draft.claimTtlMs !== undefined && Math.round(draft.claimTtlMs) !== Math.round(config.claimTtlMs)) keys.push('claimTtlMs')
    if (draft.messageTtlMs !== undefined && Math.round(draft.messageTtlMs) !== Math.round(config.messageTtlMs)) keys.push('messageTtlMs')
    return keys
  }, [config, draft])

  const canSave = viewer !== undefined && viewer !== '' && dirty.length > 0 && !saving

  async function onSave(): Promise<void> {
    if (!canSave || viewer === undefined) return
    setSaving(true)
    setError('')
    try {
      const patch: Record<string, unknown> = {}
      for (const key of dirty) {
        const value = draft[key]
        // 深拷贝到可赋值的局部再挂:避免 exactOptionalPropertyTypes 之类的窄化告警。
        if (key === 'defaultMode' && value !== undefined) patch.defaultMode = value
        else if (value !== undefined) patch[key] = value
      }
      const saved = await saveConfig(viewer, patch as never)
      setConfig(saved)
      setDraft({})
    } catch (error_: unknown) {
      setError(errorMessageOf(error_))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div data-eterna-presence="settings">
      {error === '' ? null : <div data-settings-error role="alert"><Icon name="bell" size={16} />{error}</div>}
      {config === undefined
        ? error === '' ? <p data-settings-note>正在读取当前生效配置…</p> : null
        : (
          <>
            <div data-settings-grid>
              <label data-settings-field>
                <span>默认投递方式</span>
                <select
                  data-settings-input="defaultMode"
                  value={draft.defaultMode ?? config.defaultMode}
                  disabled={saving || viewer === undefined}
                  onChange={(event) => {
                    setDraft(prev => ({ ...prev, defaultMode: event.target.value as PresenceConfigView['defaultMode'] }))
                  }}
                >
                  <option value="queue">排队唤醒（推荐）</option>
                  <option value="steer">下一步插入（急事）</option>
                  <option value="inject">只挂上下文不唤醒</option>
                </select>
                <small>你发消息时的默认档；单条消息仍可单独指定。</small>
              </label>

              <label data-settings-field>
                <span>工作声明有效期（分钟）</span>
                <input
                  data-settings-input="claimTtl"
                  type="number"
                  min={1}
                  step={1}
                  value={toMinutes(draft.claimTtlMs ?? config.claimTtlMs)}
                  disabled={saving || viewer === undefined}
                  onChange={(event) => {
                    const minutes = Number(event.target.value)
                    if (Number.isFinite(minutes) && minutes > 0) {
                      setDraft(prev => ({ ...prev, claimTtlMs: Math.round(minutes * MINUTE) }))
                    }
                  }}
                />
                <small>超过后你的声明不再参与别人的查重（当前 {durationText(config.claimTtlMs)}）。</small>
              </label>

              <label data-settings-field>
                <span>离线消息补投时限（分钟）</span>
                <input
                  data-settings-input="messageTtl"
                  type="number"
                  min={1}
                  step={1}
                  value={toMinutes(draft.messageTtlMs ?? config.messageTtlMs)}
                  disabled={saving || viewer === undefined}
                  onChange={(event) => {
                    const minutes = Number(event.target.value)
                    if (Number.isFinite(minutes) && minutes > 0) {
                      setDraft(prev => ({ ...prev, messageTtlMs: Math.round(minutes * MINUTE) }))
                    }
                  }}
                />
                <small>发给你但一直没送达的消息，超过此时限转为已过期（当前 {durationText(config.messageTtlMs)}）。</small>
              </label>
            </div>

            <div data-settings-actions>
              <button
                type="button"
                data-settings-save
                disabled={!canSave}
                onClick={() => { void onSave() }}
              >
                {saving ? '保存中…' : dirty.length === 0 ? '保存' : `保存（${dirty.length} 项）`}
              </button>
              {dirty.length === 0
                ? null
                : (
                  <button
                    type="button"
                    data-settings-reset
                    disabled={saving}
                    onClick={() => { setDraft({}); setError('') }}
                  >
                    放弃修改
                  </button>
                )}
            </div>

            <dl data-settings-list>
              <div>
                <dt>是否启用</dt>
                <dd>{config.enabled ? '已启用' : '已停用（花名册与投递都不可用）'} · 由管理员设定</dd>
              </div>
              <div>
                <dt>子会话可直接联系其它主会话</dt>
                <dd>
                  {config.allowSubToForeignMain
                    ? '已放开（子会话仍应先回给父会话）'
                    : '未放开（子会话对外唯一声音是它的父会话）'}
                  {' '}· 由管理员设定
                </dd>
              </div>
              <div>
                <dt>重叠告警阈值</dt>
                <dd>
                  {Math.round(config.overlapThreshold * 100)}%
                  （主题权重 {Math.round(config.topicWeight * 100)}%、路径权重{' '}
                  {Math.round((1 - config.topicWeight) * 100)}%）· 由管理员设定
                </dd>
              </div>
            </dl>

            <p data-settings-note>
              上面三项只是<strong>你自己的偏好</strong>，只影响你发出的消息与你自己的有效期。
              总开关、子会话投递范围、重叠灵敏度是<strong>部署级</strong>设置——它们决定谁能给谁
              发消息、以及会不会给全团队制造告警噪音，只能由管理员在部署配置里改。
              {viewer === undefined ? '（当前没有会话上下文，暂只能查看。）' : ''}
            </p>
          </>
        )}
    </div>
  )
}
