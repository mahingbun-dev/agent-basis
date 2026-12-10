/**
 * 「多模态生成」设置分区:图片/视频模型目录的查看与编辑(2026-12-10)。
 *
 * 数据面 = access 守卫路由(`/api/imagegen/state|updateConfig|discover`),目录真值在
 * imagegen 宿主侧 `$DSH_HOME/.eterna/imagegen.catalog.json`(文件桥,保存即生效)。
 * 为什么不在本分区内走 profile patch / configEditor:插件行是 insert 行,保存会追加
 * 根级配置行并在部署模板重渲染时被 transplant 丢弃(实测),故走文件桥。
 *
 * 交互纪律(AGENTS.md §4):
 * - 资料类字段合并保存:全部分区改动(条目增删改、默认模型、视频端点)一份草稿,
 *   脏检查后单按钮保存,防重复点击;
 * - 破坏性操作两击确认:删除模型/条目为两击(首击进入 armed,再击执行),不用原生
 *   confirm/alert;
 * - 校验就地 aria-live 反馈(默认模型必须可用、不可用条目必须写原因)。
 *
 * 权限:state 全员可读(只读浏览),updateConfig/discover 管理员专属——非 admin
 * 直接渲染只读视图,不显示编辑控件(越权写在服务端仍会被 403 挡下)。
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  draftError,
  draftFromState,
  healDefault,
  isDraftDirty,
  payloadOf,
  type CatalogDraft,
  type CatalogStateView,
  type DraftEntry,
} from './catalog-draft.ts'
import { installImageGenStyles } from './styles.ts'
import type { MediaCatalogEntry } from '../catalog.ts'

/** access 守卫路由的 endpoint 段。 */
export const STATE_ENDPOINT = 'imagegen/state'
export const UPDATE_ENDPOINT = 'imagegen/updateConfig'
export const DISCOVER_ENDPOINT = 'imagegen/discover'

/** 依赖服务:slots + connection(rpc 调用)。 */
export const inject = ['slots', 'connection']

/** 目录视图(端点返回形态的结构面)。 */
interface ImageGenState extends CatalogStateView {
  readonly ok: boolean
  readonly admin?: boolean
  readonly code?: string
  readonly message?: string
}

/** 单个模型清单的编辑器(图片/视频共用)。 */
function ModelList(props: {
  readonly title: string
  readonly kindLabel: string
  readonly entries: readonly DraftEntry[]
  readonly disabled: boolean
  readonly onChange: (next: readonly DraftEntry[]) => void
  readonly labelPrefix: string
}): ReactElement {
  const { title, kindLabel, entries, disabled, onChange, labelPrefix } = props
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const [duplicate, setDuplicate] = useState('')
  const [armed, setArmed] = useState<number | null>(null)

  const update = (index: number, patch: Partial<DraftEntry>): void => {
    setArmed(null)
    onChange(entries.map((entry, at) => at === index ? { ...entry, ...patch } : entry))
  }
  const remove = (index: number): void => {
    if (armed !== index) {
      setArmed(index)
      return
    }
    setArmed(null)
    onChange(entries.filter((_, at) => at !== index))
  }
  const add = (): void => {
    setArmed(null)
    const id = draftId.trim()
    if (id === '') return
    if (entries.some(entry => entry.id === id)) {
      setDuplicate(id)
      return
    }
    setDuplicate('')
    onChange([...entries, { id, name: draftName.trim() === '' ? id : draftName.trim(), available: true, note: '' }])
    setDraftId('')
    setDraftName('')
  }

  return (
    <section data-eig-card="" aria-labelledby={`${labelPrefix}-label`}>
      <span data-eig-label="" id={`${labelPrefix}-label`}>{title}</span>
      <ul data-eig-list="">
        {entries.map((entry, index) => (
          <li data-eig-item="" key={entry.id} data-available={entry.available ? 'true' : 'false'}>
            <span data-eig-idline="">
              <code>{entry.id}</code>
              <input
                data-eig-input=""
                aria-label={`${entry.id} 的展示名`}
                value={entry.name}
                disabled={disabled}
                onChange={event => { update(index, { name: event.target.value }) }}
              />
            </span>
            <span data-eig-row="">
              <label data-eig-toggle="">
                <input
                  type="checkbox"
                  checked={entry.available}
                  disabled={disabled}
                  aria-label={`${entry.id} 是否可用`}
                  onChange={event => { update(index, { available: event.target.checked }) }}
                />
                <span>{entry.available ? kindLabel : '不可用'}</span>
              </label>
              <button
                type="button"
                data-eig-btn="danger"
                data-armed={armed === index ? 'true' : undefined}
                disabled={disabled}
                aria-label={armed === index ? `确认删除 ${entry.id}` : `删除 ${entry.id}`}
                onClick={() => { remove(index) }}
              >
                <Icon name="trash" size={14} />{armed === index ? '再点确认' : '删除'}
              </button>
            </span>
            {!entry.available && (
              <input
                data-eig-input=""
                aria-label={`${entry.id} 的不可用原因`}
                placeholder="不可用原因(必填,展示给用户)"
                value={entry.note}
                disabled={disabled}
                onChange={event => { update(index, { note: event.target.value }) }}
              />
            )}
            {armed === index && <p data-eig-note="">再点击一次「再点确认」删除该模型;点其它位置不会执行。</p>}
          </li>
        ))}
      </ul>
      {!disabled && (
        <div data-eig-add="">
          <input data-eig-input="" aria-label="新模型 id" placeholder="模型 id(网关里的 model 名)" value={draftId}
            onChange={event => { setDraftId(event.target.value); setDuplicate('') }} />
          <input data-eig-input="" aria-label="新模型展示名" placeholder="展示名(可选)" value={draftName}
            onChange={event => { setDraftName(event.target.value) }} />
          <button type="button" data-eig-btn="primary" onClick={add} disabled={draftId.trim() === ''}>
            <Icon name="plus" size={14} />添加
          </button>
        </div>
      )}
      {duplicate !== '' && <p data-eig-note="" data-tone="danger" role="alert">模型 id「{duplicate}」已存在</p>}
    </section>
  )
}

/** rpc 结果(connection.rpc.call 的回执结构面)。 */
interface RpcResult {
  readonly ok?: boolean
  readonly value?: unknown
  readonly error?: { readonly message?: string }
}

interface ConnectionRpc {
  readonly rpc: {
    call(scope: string, endpoint: string, payload: { args: Record<string, unknown> }): Promise<RpcResult>
  }
}

interface ImageGenSectionProps {
  readonly connection?: ConnectionRpc
}

/** 分区组件。 */
export function ImageGenSection(props: ImageGenSectionProps): ReactElement {
  installImageGenStyles()
  const connection = props.connection
  const [state, setState] = useState<ImageGenState | null>(null)
  const [loadError, setLoadError] = useState('')
  const [saved, setSaved] = useState<CatalogDraft | null>(null)
  const [draft, setDraft] = useState<CatalogDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean | null; text: string }>({ ok: null, text: '' })

  const load = (): void => {
    if (connection === undefined) {
      setLoadError('连接服务不可用')
      return
    }
    connection.rpc.call('/api', STATE_ENDPOINT, { args: {} }).then((result) => {
      const value = result.value as ImageGenState | undefined
      if (result.ok === true && value !== undefined && value.ok) {
        setState(value)
        const next = draftFromState(value)
        setSaved(next)
        setDraft(next)
        setLoadError('')
      } else {
        setLoadError(value?.message ?? result.error?.message ?? '读取失败')
      }
    }).catch((error: unknown) => {
      setLoadError(error instanceof Error ? error.message : '读取失败')
    })
  }

  useEffect(load, [connection])

  const dirty = useMemo(() => draft !== null && saved !== null && isDraftDirty(draft, saved), [draft, saved])
  const admin = state?.admin === true
  const editable = admin && draft !== null

  // 就地校验(规则与宿主同一套;见 catalog-draft.ts draftError)。
  const localError = useMemo(() => draft === null ? '' : draftError(draft), [draft])

  const save = async (): Promise<void> => {
    if (!dirty || saving || localError !== '' || draft === null || connection === undefined) return
    setSaving(true)
    setFeedback({ ok: null, text: '' })
    try {
      const result = await connection.rpc.call('/api', UPDATE_ENDPOINT, { args: { input: payloadOf(draft) } })
      const value = result.value as { ok?: boolean; message?: string; catalog?: { image: readonly MediaCatalogEntry[]; video: readonly MediaCatalogEntry[]; defaultImageModel: string; defaultVideoModel: string } } | undefined
      if (result.ok === true && value?.ok === true) {
        setFeedback({ ok: true, text: '已保存,立即生效' })
        load()
      } else {
        setFeedback({ ok: false, text: value?.message ?? result.error?.message ?? '保存失败' })
      }
    } catch (error: unknown) {
      setFeedback({ ok: false, text: error instanceof Error ? error.message : '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  const discover = async (): Promise<void> => {
    if (discovering || connection === undefined) return
    setDiscovering(true)
    setFeedback({ ok: null, text: '' })
    try {
      const result = await connection.rpc.call('/api', DISCOVER_ENDPOINT, { args: { input: { commit: true } } })
      const value = result.value as { ok?: boolean; message?: string; discovered?: readonly MediaCatalogEntry[]; committed?: boolean } | undefined
      if (result.ok === true && value?.ok === true) {
        const added = value.discovered?.length ?? 0
        setFeedback({ ok: true, text: added === 0 ? '已从网关同步:没有新模型' : `已从网关同步:新增 ${added} 个模型` })
        load()
      } else {
        setFeedback({ ok: false, text: value?.message ?? result.error?.message ?? '同步失败' })
      }
    } catch (error: unknown) {
      setFeedback({ ok: false, text: error instanceof Error ? error.message : '同步失败' })
    } finally {
      setDiscovering(false)
    }
  }

  if (loadError !== '') {
    return <div data-eig-root=""><p data-eig-intro="">{loadError}</p></div>
  }
  if (state === null || draft === null) {
    return <div data-eig-root=""><p data-eig-intro="">读取中…</p></div>
  }

  const patch = (next: Partial<CatalogDraft>): void => {
    setDraft(current => current === null ? current : healDefault({ ...current, ...next }))
  }

  return (
    <div data-eig-root="">
      <p data-eig-intro="">
        本分区维护「文生图」与「视频生成」两个预设可见的多模态模型目录。保存后立即生效:
        模型选择器、image_generate / video_generate 工具与预设自动选模都会跟随新目录。
        模型 id 必须是 OpenDesign 网关里的 model 名;可用「从网关同步」自动发现新模型。
      </p>

      {admin
        ? (
          <div data-eig-toolbar="">
            <button type="button" data-eig-btn="primary" disabled={discovering} onClick={() => { void discover() }}>
              <Icon name="replay" size={14} />{discovering ? '同步中…' : '从网关同步'}
            </button>
            <span data-eig-note="">读取网关 /v1/models,补入缺失的图片/视频模型(保留你对已有条目的修改)</span>
          </div>
        )
        : <p data-eig-hint="">目录编辑仅管理员可用;以下为当前生效目录,只读。</p>}

      <section data-eig-card="" aria-labelledby="eig-default-label">
        <span data-eig-label="" id="eig-default-label">默认模型与视频端点</span>
        <label data-eig-label="" htmlFor="eig-default-image">默认图片模型</label>
        <select
          data-eig-select=""
          id="eig-default-image"
          value={draft.defaultImageModel}
          disabled={!editable}
          onChange={event => { patch({ defaultImageModel: event.target.value }) }}
        >
          {draft.image.filter(entry => entry.available).map(entry => (
            <option key={entry.id} value={entry.id}>{entry.name}({entry.id})</option>
          ))}
        </select>

        <label data-eig-label="" htmlFor="eig-default-video">默认视频模型</label>
        <select
          data-eig-select=""
          id="eig-default-video"
          value={draft.defaultVideoModel}
          disabled={!editable}
          onChange={event => { patch({ defaultVideoModel: event.target.value }) }}
        >
          {draft.video.filter(entry => entry.available).map(entry => (
            <option key={entry.id} value={entry.id}>{entry.name}({entry.id})</option>
          ))}
        </select>

        <label data-eig-label="" htmlFor="eig-video-endpoint">视频生成端点(可选)</label>
        <input
          data-eig-input=""
          id="eig-video-endpoint"
          placeholder="https://…/v1/videos/generations(兼容 Seedance/OpenAI 契约)"
          value={draft.videoEndpoint}
          disabled={!editable}
          onChange={event => { patch({ videoEndpoint: event.target.value }) }}
        />
        <p data-eig-hint="">
          OpenDesign 网关当前未开放视频生成 HTTP 路由;填写兼容端点后 video_generate 工具与
          「视频生成」预设即可直出。留空时回退环境变量 ETERNA_VIDEO_GEN_URL。
        </p>
      </section>

      <ModelList
        title="图片生成模型(「文生图」预设可见)"
        kindLabel="图片生成"
        labelPrefix="eig-image"
        entries={draft.image}
        disabled={!editable}
        onChange={next => { patch({ image: next }) }}
      />
      <ModelList
        title="视频生成模型(「视频生成」预设可见)"
        kindLabel="视频生成"
        labelPrefix="eig-video"
        entries={draft.video}
        disabled={!editable}
        onChange={next => { patch({ video: next }) }}
      />

      {editable && (
        <div data-eig-actions="">
          <button type="button" data-eig-btn="primary" disabled={!dirty || saving || localError !== ''} onClick={() => { void save() }}>
            <Icon name="check" size={14} />{saving ? '保存中…' : '保存目录'}
          </button>
          <span data-eig-note="" role="status" aria-live="polite" data-tone={feedback.ok === null ? undefined : String(feedback.ok)}>
            {localError !== '' ? localError : feedback.text !== '' ? feedback.text : !dirty ? '目录未改动' : ''}
          </span>
        </div>
      )}
    </div>
  )
}
