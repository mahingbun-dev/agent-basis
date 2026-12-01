/**
 * 设置分区「主控与执行模型」卡(60 号 WP6/§10)。
 *
 * 为什么与「任务与超级智能体」分区并列而不是嵌进去:那一区是**部署策略**(admin 专属、
 * realm 级),本卡是**账号模型策略**(账号本人可读写、存账号工作区)。权限与真值都不同,
 * 放同一张卡里迟早把 admin 判定带进账号面(§10.1)。
 *
 * 信息架构(§10.2 逐行):七类角色各一行——primary、fallback、推理档(固定/auto)、
 * 角色专属项(reviewer 的「与执行者不同 provider」、code/research 的三档覆盖、
 * image/video 的偏好)。选择器**只列服务端返回的目录**(不手填任意字符串),目录里
 * 按角色期望的模态过滤(媒体角色只列生成模型,文本角色不列生成模型)。
 *
 * 交互纪律(§10.3):脏检查 + 单「保存模型配置」按钮 + 防重复点击;409 → 提示 + 重新
 * 加载;400 → 就地展示服务端能力原因;生效提示固定文案(「下一次 Eval 起生效」)。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  fetchModelPolicy, saveModelPolicy, TasksApiError,
  type EffortKeyedView, type MediaPreferenceView, type ModelCatalogGroupView, type ModelChoiceView,
  type ModelPolicyDocument, type ModelPolicyView, type RolePolicyView,
} from './api.ts'

export const MODEL_POLICY_SECTION_ID = 'eterna-tasks.model-policy'

/** 七类角色(与 tasks MODEL_ROLES 同序;UI 展示名见 locales)。 */
const TEXT_ROLES = ['orchestrator', 'simple', 'code', 'research', 'reviewer'] as const
const MEDIA_ROLES = ['image', 'video'] as const
const ROLE_ORDER = [...TEXT_ROLES, ...MEDIA_ROLES] as const
type RoleId = (typeof ROLE_ORDER)[number]

/** 角色期望的输出模态(选择器过滤面;文本角色=text,媒体角色=image/video)。 */
const ROLE_MODALITY: Readonly<Record<RoleId, 'text' | 'image' | 'video'>> = {
  orchestrator: 'text', simple: 'text', code: 'text', research: 'text', reviewer: 'text',
  image: 'image', video: 'video',
}

type Tone = 'ok' | 'warn' | 'error' | 'muted'
interface Feedback { readonly tone: Tone; readonly text: string }

/** 深度相等(脏检查用;策略文档是小对象,JSON 比较足够且零依赖)。 */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** 该角色可选的目录模型(按模态过滤;空 = 目录里没有可用项)。 */
function modelsFor(groups: readonly ModelCatalogGroupView[], role: RoleId): Array<{ provider: string; model: string; reasoningEfforts?: string[] }> {
  const modality = ROLE_MODALITY[role]
  const out: Array<{ provider: string; model: string; reasoningEfforts?: string[] }> = []
  for (const group of groups) {
    for (const model of group.models) {
      if (model.outputModality !== modality) continue
      out.push({ provider: group.provider, model: model.id,
        ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }) })
    }
  }
  return out
}

const roleKey = (choice: ModelChoiceView | null): string => choice === null ? '' : `${choice.provider}\u0000${choice.model}\u0000${choice.reasoningEffort ?? ''}`
/**
 * 把选择器的 value 还原成 ModelChoice(选择器只选 provider/model;显式推理档位随
 * value 第三段带回,空 = 用模型默认档)。空串 = 未配置。
 */
const parseRoleKey = (key: string): ModelChoiceView | null => {
  if (key === '') return null
  const [provider, model, effort] = key.split('\u0000')
  if (provider === undefined || model === undefined) return null
  return { provider, model, ...(effort === '' || effort === undefined ? {} : { reasoningEffort: effort }) }
}

/** 一个模型选择行(primary 或某条 fallback)。 */
function ChoiceRow({ label, value, options, allowEmpty, onChange, onRemove }: {
  readonly label: string
  readonly value: ModelChoiceView | null
  readonly options: ReturnType<typeof modelsFor>
  readonly allowEmpty: boolean
  readonly onChange: (next: ModelChoiceView | null) => void
  readonly onRemove?: (() => void) | undefined
}): ReactElement {
  const key = roleKey(value)
  return (
    <div className="ett-row">
      <select className="ett-select" aria-label={label} value={key}
        onChange={(event) => { onChange(parseRoleKey(event.target.value)) }}>
        {allowEmpty && <option value="">未配置</option>}
        {options.map((option, index) => (
          <option key={`${option.provider}/${option.model}/${index}`}
            value={`${option.provider}\u0000${option.model}\u0000`}>
            {`${option.provider} · ${option.model}`}
          </option>
        ))}
        {/* 已配置但目录里没有(下架/未开通):保留可见,不静默清空 */}
        {value !== null && !options.some(option => option.provider === value.provider && option.model === value.model) && (
          <option value={key}>{`${value.provider} · ${value.model}（不在当前目录）`}</option>
        )}
      </select>
      {value !== null && value.reasoningEffort !== undefined && (
        <span className="ett-chip">{value.reasoningEffort}</span>
      )}
      {onRemove !== undefined && (
        <button type="button" className="ett-btn ett-btn-quiet" onClick={onRemove}>{label}</button>
      )}
    </div>
  )
}

/** 单角色的策略编辑器(primary + fallbacks + 档位)。 */
function RoleEditor({ role, name, policy, groups, onChange }: {
  readonly role: RoleId
  readonly name: string
  readonly policy: RolePolicyView
  readonly groups: readonly ModelCatalogGroupView[]
  readonly onChange: (next: RolePolicyView) => void
}): ReactElement {
  const options = modelsFor(groups, role)
  return (
    <div className="ett-rule">
      <div className="ett-card-h"><h4 className="ett-role-name">{name}</h4></div>
      <label className="ett-field"><span>主模型</span>
        <ChoiceRow label="清除主模型" value={policy.primary} options={options} allowEmpty
          onChange={(next) => { onChange({ ...policy, primary: next }) }} />
      </label>
      {policy.fallbacks.map((fallback, index) => (
        <label key={`${role}-fb-${index}`} className="ett-field"><span>{`备选 ${index + 1}`}</span>
          <ChoiceRow label="移除" value={fallback} options={options} allowEmpty={false}
            onChange={(next) => {
              if (next === null) return
              const fallbacks = [...policy.fallbacks]
              fallbacks[index] = next
              onChange({ ...policy, fallbacks })
            }}
            onRemove={() => { onChange({ ...policy, fallbacks: policy.fallbacks.filter((_, at) => at !== index) }) }} />
        </label>
      ))}
      <div className="ett-row">
        <button type="button" className="ett-btn" onClick={() => {
          const first = options[0]
          if (first === undefined) return
          onChange({ ...policy, fallbacks: [...policy.fallbacks, { provider: first.provider, model: first.model }] })
        }}>添加备选</button>
      </div>
      {options.length === 0 && <p className="ett-sub">当前目录里没有可用于该角色的模型（请先在模型设置里添加）。</p>}
    </div>
  )
}

/** 三档覆盖编辑器(code/research)。 */
function EffortOverrides({ role, name, policy, groups, onChange }: {
  readonly role: 'code' | 'research'
  readonly name: string
  readonly policy: EffortKeyedView
  readonly groups: readonly ModelCatalogGroupView[]
  readonly onChange: (next: EffortKeyedView) => void
}): ReactElement {
  const tiers = ['simple', 'compare', 'complex'] as const
  const options = modelsFor(groups, role)
  return (
    <details className="ett-rule">
      <summary className="ett-sub">{`${name} · 分档覆盖（留空 = 使用上面的默认策略）`}</summary>
      {tiers.map((tier) => {
        const tierPolicy = policy.byEffort[tier]
        return (
          <label key={tier} className="ett-field"><span>{tier}</span>
            <div className="ett-row">
              <select className="ett-select" aria-label={`${name} ${tier}`}
                value={roleKey(tierPolicy?.primary ?? null)}
                onChange={(event) => {
                  const parsed = parseRoleKey(event.target.value)
                  const next = { ...policy.byEffort }
                  if (parsed === null) delete next[tier]
                  else next[tier] = { primary: parsed, fallbacks: tierPolicy?.fallbacks ?? [] }
                  onChange({ ...policy, byEffort: next })
                }}>
                <option value="">跟随默认</option>
                {options.map((option, index) => (
                  <option key={`${tier}-${option.provider}/${option.model}/${index}`}
                    value={`${option.provider}\u0000${option.model}\u0000`}>
                    {`${option.provider} · ${option.model}`}
                  </option>
                ))}
              </select>
            </div>
          </label>
        )
      })}
    </details>
  )
}

/** 「主控与执行模型」卡(setting.section occupant 内的自足组件)。 */
export function ModelPolicyCard({ t }: { readonly t: (key: string) => string }): ReactElement {
  const [view, setView] = useState<ModelPolicyView | undefined>(undefined)
  const [form, setForm] = useState<ModelPolicyDocument | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading')
  const [feedback, setFeedback] = useState<Feedback>({ tone: 'muted', text: '' })
  const [saving, setSaving] = useState(false)
  const [warnings, setWarnings] = useState<string[]>([])

  const load = useCallback(async (): Promise<void> => {
    setPhase('loading')
    try {
      const next = await fetchModelPolicy()
      setView(next)
      setForm(next.document)
      setWarnings([])
      setFeedback({ tone: 'muted', text: '' })
      setPhase('ready')
    } catch (error) {
      const status = error instanceof TasksApiError ? error.status : 0
      if (status === 503) {
        setPhase('unavailable')
        setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '' })
      } else {
        setPhase('error')
        setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  /** 表单补丁(角色参数只为调用点可读性;实际变更由 producer 决定)。 */
  const patch = useCallback((_role: RoleId, producer: (previous: ModelPolicyDocument) => ModelPolicyDocument): void => {
    setForm(previous => previous === undefined ? previous : producer(previous))
  }, [])

  const dirtyRoles = (): RoleId[] => {
    if (view === undefined || form === undefined) return []
    return ROLE_ORDER.filter(role => !sameJson(view.document[role], form[role]))
  }

  const onSave = useCallback(async (): Promise<void> => {
    if (saving || view === undefined || form === undefined) return
    const roles = ROLE_ORDER.filter(role => !sameJson(view.document[role], form[role]))
    if (roles.length === 0) return
    setSaving(true)
    setFeedback({ tone: 'muted', text: t('mp.saving') })
    try {
      const changes: Record<string, unknown> = {}
      for (const role of roles) changes[role] = form[role]
      const result = await saveModelPolicy(view.revision, changes)
      setView({ ...view, revision: result.revision, document: result.document })
      setForm(result.document)
      setWarnings(result.warnings)
      setFeedback({ tone: 'ok', text: t('mp.saved') })
    } catch (error) {
      if (error instanceof TasksApiError && error.status === 409) {
        setFeedback({ tone: 'warn', text: t('mp.conflict') })
        await load()
      } else {
        setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      setSaving(false)
    }
  }, [saving, view, form, t, load])

  const header = (
    <div className="ett-card-h"><Icon name="flow" size={16} /><h3>{t('mp.title')}</h3></div>
  )
  if (phase === 'loading') {
    return <section className="ett-model-policy" data-eterna-tasks-model-policy aria-label={t('mp.title')}>{header}<p className="ett-note">{t('save.loading')}</p></section>
  }
  if (phase === 'unavailable' || phase === 'error' || form === undefined || view === undefined) {
    return (
      <section className="ett-model-policy" data-eterna-tasks-model-policy aria-label={t('mp.title')}>{header}
        <p className="ett-note">{feedback.text !== '' ? feedback.text : t('mp.unavailable')}</p>
        <div className="ett-row"><button type="button" className="ett-btn" onClick={() => { void load() }}>{t('save.reload')}</button></div>
      </section>
    )
  }

  const roles = dirtyRoles()
  return (
    <section className="ett-model-policy" data-eterna-tasks-model-policy aria-label={t('mp.title')}>
      {header}
      <p className="ett-note">{t('mp.hint')}</p>
      {ROLE_ORDER.map(role => {
        const key = role
        const policy = form[role]
        const name = t(`mp.role.${key}`)
        if (key === 'code' || key === 'research') {
          const keyed = form[key]
          return (
            <div key={key} className="ett-rule">
              <div className="ett-card-h"><h4 className="ett-role-name">{name}</h4></div>
              <RoleEditor role={key} name={name} policy={keyed} groups={view.catalog}
                onChange={(next) => { patch(key, previous => ({ ...previous, [key]: { ...keyed, ...next } })) }} />
              <EffortOverrides role={key} name={name} policy={keyed} groups={view.catalog}
                onChange={(next) => { patch(key, previous => ({ ...previous, [key]: { ...next } })) }} />
            </div>
          )
        }
        if (key === 'reviewer') {
          const reviewer = form.reviewer
          return (
            <div key={key} className="ett-rule">
              <div className="ett-card-h"><h4 className="ett-role-name">{name}</h4></div>
              <RoleEditor role={key} name={name} policy={reviewer} groups={view.catalog}
                onChange={(next) => { patch(key, previous => ({ ...previous, reviewer: { ...reviewer, ...next } })) }} />
              <label className="ett-check">
                <input type="checkbox" checked={reviewer.requireDifferentProvider}
                  onChange={event => { patch(key, previous => ({
                    ...previous, reviewer: { ...reviewer, requireDifferentProvider: event.target.checked } })) }} />
                {t('mp.reviewer.differentProvider')}
              </label>
            </div>
          )
        }
        if (key === 'image' || key === 'video') {
          const media = form[key]
          return (
            <div key={key} className="ett-rule">
              <div className="ett-card-h"><h4 className="ett-role-name">{name}</h4></div>
              <RoleEditor role={key} name={name} policy={media} groups={view.catalog}
                onChange={(next) => { patch(key, previous => ({ ...previous, [key]: { ...media, ...next } })) }} />
              <label className="ett-field"><span>{t('mp.media.preference')}</span>
                <select className="ett-select" value={media.preference}
                  onChange={(event) => {
                    const preference = event.target.value as MediaPreferenceView
                    patch(key, previous => ({ ...previous, [key]: { ...media, preference } }))
                  }}>
                  <option value="quality">{t('mp.pref.quality')}</option>
                  <option value="balanced">{t('mp.pref.balanced')}</option>
                  <option value="speed">{t('mp.pref.speed')}</option>
                  <option value="cost">{t('mp.pref.cost')}</option>
                </select>
              </label>
            </div>
          )
        }
        return (
          <div key={key} className="ett-rule">
            <div className="ett-card-h"><h4 className="ett-role-name">{name}</h4></div>
            <RoleEditor role={key} name={name} policy={policy} groups={view.catalog}
              onChange={(next) => { patch(key, previous => ({ ...previous, [key]: next })) }} />
          </div>
        )
      })}
      {warnings.length > 0 && (
        <ul className="ett-warnings">
          {warnings.slice(0, 5).map(warning => <li key={warning} className="ett-feedback" data-eterna-tasks-tone="warn">{warning}</li>)}
        </ul>
      )}
      <div className="ett-row ett-model-policy-footer">
        <p className="ett-feedback" aria-live="polite"
          data-eterna-tasks-tone={feedback.tone === 'muted' ? undefined : feedback.tone}>
          {feedback.text !== '' ? feedback.text : roles.length > 0 ? t('mp.dirty') : t('mp.clean')}
        </p>
        <button type="button" className="ett-btn ett-btn-primary" disabled={saving || roles.length === 0}
          onClick={() => { void onSave() }}>
          {saving ? t('mp.saving') : t('mp.save')}
        </button>
      </div>
      <p className="ett-note">{t('mp.effect')}</p>
    </section>
  )
}
