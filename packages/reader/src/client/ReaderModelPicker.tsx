/**
 * 共读模型控件(聊天窗内):显示当前共读子会话的模型,点开内联面板切换。
 *
 * 语义与参谋模型菜单一致(AdviserModelBar):
 * - 只影响共读子会话,不影响主会话;
 * - 内联面板(不用浮层):聊天窗有 overflow:hidden,浮层会被裁剪;
 * - 带思考档位的模型选中后在行下方展开档位,再点一次落档;其余即选即收;
 * - 读面失败不阻塞写面(显示「未知」仍可打开面板选择)。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  ReaderApiError,
  fetchReaderModelCatalog,
  readReaderModel,
  setReaderModel,
  type ReaderCatalogProvider,
  type ReaderModelSelection,
} from './api.ts'

export interface ReaderModelPickerProps {
  readonly parent: string
  readonly child: string
}

interface LocatedModel {
  readonly provider: ReaderCatalogProvider
  readonly model: NonNullable<ReaderCatalogProvider['models']>[number]
}

/** 在目录里定位一个选择(纯函数,便于单测)。 */
export function locateReaderModel(
  groups: readonly ReaderCatalogProvider[] | null,
  selection: ReaderModelSelection | null,
): LocatedModel | undefined {
  if (groups === null || selection === null) return undefined
  for (const provider of groups) {
    if (provider.id !== selection.provider) continue
    for (const model of provider.models ?? []) {
      if (model.id === selection.model) return { provider, model }
    }
  }
  return undefined
}

/** 模型显示名(目录命中用 name,否则 provider/model)。 */
export function readerModelDisplayName(
  groups: readonly ReaderCatalogProvider[] | null,
  selection: ReaderModelSelection | null,
): string | undefined {
  if (selection === null) return undefined
  return locateReaderModel(groups, selection)?.model.name ?? `${selection.provider}/${selection.model}`
}

/** 显式档位显示名(未选档返回 undefined)。 */
export function readerEffortDisplayName(
  groups: readonly ReaderCatalogProvider[] | null,
  selection: ReaderModelSelection | null,
): string | undefined {
  const effort = selection?.reasoningEffort
  if (effort === undefined) return undefined
  const efforts = locateReaderModel(groups, selection)?.model.reasoning?.efforts ?? []
  return efforts.find(row => row.id === effort)?.name ?? effort
}

function modelErrorMessage(error: unknown): string {
  if (error instanceof ReaderApiError) {
    if (error.status === 401) return '登录已失效,请重新登录后再试。'
    if (error.status === 429) return '请求过于频繁,请稍后再试。'
    if (error.status === 400 && error.message !== '') return error.message
    if (error.status === 503) return '共读服务当前不可用(内核未就绪),请稍后重试。'
  }
  return '切换失败,请稍后重试。'
}

/** 共读模型条 + 内联选择面板。 */
export function ReaderModelPicker(props: ReaderModelPickerProps): ReactElement {
  const { parent, child } = props
  const [groups, setGroups] = useState<readonly ReaderCatalogProvider[] | null>(null)
  const [current, setCurrent] = useState<ReaderModelSelection | null>(null)
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let alive = true
    setReadState('loading')
    setCurrent(null)
    readReaderModel(parent, child)
      .then((selection) => {
        if (!alive) return
        setCurrent(selection)
        setReadState('ready')
      })
      .catch(() => { if (alive) setReadState('error') })
    fetchReaderModelCatalog()
      .then((rows) => { if (alive) setGroups(rows) })
      .catch(() => { if (alive) setGroups([]) })
    return () => { alive = false }
  }, [parent, child])

  const commit = useCallback((selection: ReaderModelSelection, closeAfter: boolean): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    setReaderModel(parent, child, selection)
      .then((confirmed) => {
        if (!mounted.current) return
        setCurrent(confirmed)
        setBusy(false)
        if (closeAfter) setOpen(false)
      })
      .catch((failure: unknown) => {
        if (!mounted.current) return
        setBusy(false)
        setError(modelErrorMessage(failure))
      })
  }, [busy, parent, child])

  const modelName = current === null
    ? readState === 'loading' ? '读取中…' : '未知'
    : readerModelDisplayName(groups, current) ?? '未知'
  const effortName = readerEffortDisplayName(groups, current)
  const chipText = effortName === undefined ? modelName : `${modelName} · ${effortName}`

  return (
    <div className="et-reader-modelbar">
      <span className="et-reader-model-label">模型</span>
      <button
        type="button"
        className="et-reader-model-chip"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`选择共读模型:${chipText}`}
        disabled={busy}
        onClick={() => { setError(null); setOpen(value => !value) }}
      >
        <span className="et-reader-model-chip-text">{chipText}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      {open && (
        <div className="et-reader-model-panel" role="group" aria-label="共读模型">
          <p className="et-reader-model-hint">只影响共读,不影响主会话。</p>
          {error === null ? null : <p className="et-reader-model-error" role="alert">{error}</p>}
          {busy ? <p className="et-reader-model-hint" role="status">正在切换…</p> : null}
          {groups === null ? (
            <p className="et-reader-model-hint">正在读取模型目录…</p>
          ) : groups.length === 0 ? (
            <p className="et-reader-model-hint">模型目录暂不可用,请稍后再试。</p>
          ) : groups.map(group => (
            <div key={group.id} className="et-reader-model-group" role="group" aria-label={group.name ?? group.id}>
              <p className="et-reader-model-group-title">{group.name ?? group.id}</p>
              {(group.models ?? []).map((model) => {
                const active = current !== null && current.provider === group.id && current.model === model.id
                const efforts = model.reasoning?.efforts ?? []
                return (
                  <div key={model.id}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className="et-reader-model-row"
                      disabled={busy}
                      onClick={() => { commit({ provider: group.id, model: model.id }, efforts.length === 0) }}
                    >
                      <span className="et-reader-model-row-name">{model.name}</span>
                      {active ? <Icon name="check" size={14} /> : null}
                    </button>
                    {active && efforts.length > 0 ? (
                      <div className="et-reader-model-efforts" role="group" aria-label="思考强度">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={current?.reasoningEffort === undefined}
                          className="et-reader-model-effort"
                          disabled={busy}
                          onClick={() => { commit({ provider: group.id, model: model.id }, true) }}
                        >
                          <span>默认</span>
                          {current?.reasoningEffort === undefined ? <Icon name="check" size={12} /> : null}
                        </button>
                        {efforts.map(effort => (
                          <button
                            key={effort.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={current?.reasoningEffort === effort.id}
                            className="et-reader-model-effort"
                            disabled={busy}
                            onClick={() => { commit({ provider: group.id, model: model.id, reasoningEffort: effort.id }, true) }}
                          >
                            <span>{effort.name}</span>
                            {current?.reasoningEffort === effort.id ? <Icon name="check" size={12} /> : null}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
