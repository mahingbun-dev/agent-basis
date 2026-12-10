/**
 * 设置分区的目录草稿纯逻辑(零 React,测试可直连)。
 *
 * 分区组件只做渲染与事件;「端点返回 → 草稿」「草稿 → 提交载荷」「脏检查」
 * 「删除/置不可用后校正默认模型」这些规则都在这里,避免 UI 与校验两处漂移
 * (提交载荷必须与宿主 catalog.ts 的 normalizeCatalogConfig 同形)。
 */
import type { MediaCatalogEntry } from '../catalog.ts'

/** 端点的目录视图(结构面;字段防御可选)。 */
export interface CatalogStateView {
  readonly catalog?: {
    readonly image: readonly MediaCatalogEntry[]
    readonly video: readonly MediaCatalogEntry[]
    readonly defaultImageModel: string
    readonly defaultVideoModel: string
  } | null
  readonly config?: { readonly videoEndpoint?: string } | null
}

/** 一条草稿条目(编辑用;kind 由所在列决定,不放进表单)。 */
export interface DraftEntry {
  readonly id: string
  readonly name: string
  readonly available: boolean
  readonly note: string
}

/** 整份草稿(全部分区字段一份,单按钮保存)。 */
export interface CatalogDraft {
  readonly image: readonly DraftEntry[]
  readonly video: readonly DraftEntry[]
  readonly defaultImageModel: string
  readonly defaultVideoModel: string
  readonly videoEndpoint: string
}

/** 端点视图 → 草稿。 */
export function draftFromState(state: CatalogStateView): CatalogDraft {
  const toDraft = (entry: MediaCatalogEntry): DraftEntry => ({
    id: entry.id,
    name: entry.name,
    available: entry.available,
    note: entry.note ?? '',
  })
  return {
    image: state.catalog?.image.map(toDraft) ?? [],
    video: state.catalog?.video.map(toDraft) ?? [],
    defaultImageModel: state.catalog?.defaultImageModel ?? '',
    defaultVideoModel: state.catalog?.defaultVideoModel ?? '',
    videoEndpoint: state.config?.videoEndpoint ?? '',
  }
}

/** 草稿 → 提交载荷(与 catalog.ts normalizeCatalogConfig 同形)。 */
export function payloadOf(draft: CatalogDraft): Record<string, unknown> {
  const models = [
    ...draft.image.map(entry => ({
      id: entry.id, name: entry.name, kind: 'image', available: entry.available,
      ...entry.note.trim() === '' ? {} : { note: entry.note.trim() },
    })),
    ...draft.video.map(entry => ({
      id: entry.id, name: entry.name, kind: 'video', available: entry.available,
      ...entry.note.trim() === '' ? {} : { note: entry.note.trim() },
    })),
  ]
  return {
    models,
    defaultImageModel: draft.defaultImageModel,
    defaultVideoModel: draft.defaultVideoModel,
    videoEndpoint: draft.videoEndpoint.trim(),
  }
}

/** 脏检查(字段级比较;整份草稿一份保存)。 */
export function isDraftDirty(current: CatalogDraft, saved: CatalogDraft): boolean {
  return JSON.stringify(payloadOf(current)) !== JSON.stringify(payloadOf(saved))
}

/** 就地把默认模型校正到可用条目(删除/置不可用后不留下悬空默认)。 */
export function healDefault(draft: CatalogDraft): CatalogDraft {
  const pick = (entries: readonly DraftEntry[], current: string): string => {
    if (entries.some(entry => entry.id === current && entry.available)) return current
    return entries.find(entry => entry.available)?.id ?? entries[0]?.id ?? ''
  }
  return {
    ...draft,
    defaultImageModel: pick(draft.image, draft.defaultImageModel),
    defaultVideoModel: pick(draft.video, draft.defaultVideoModel),
  }
}

/**
 * 就地校验(与宿主 normalizeCatalogConfig 同一组规则;返回中文原因,空串=通过)。
 * 前端先挡是为了「保存」按钮可即时禁用与就地提示,服务端仍是最终裁决。
 */
export function draftError(draft: CatalogDraft): string {
  const ids = new Set<string>()
  for (const entry of [...draft.image, ...draft.video]) {
    if (entry.id.trim() === '') return '模型 id 不能为空'
    if (ids.has(entry.id)) return `模型 id 重复:${entry.id}`
    ids.add(entry.id)
    if (!entry.available && entry.note.trim() === '') return `模型 ${entry.id} 标记为不可用时必须填写原因`
  }
  const imageDefault = draft.image.find(entry => entry.id === draft.defaultImageModel)
  if (imageDefault !== undefined && !imageDefault.available) return '默认图片模型不能是不可用条目'
  const videoDefault = draft.video.find(entry => entry.id === draft.defaultVideoModel)
  if (videoDefault !== undefined && !videoDefault.available) return '默认视频模型不能是不可用条目'
  const endpoint = draft.videoEndpoint.trim()
  if (endpoint !== '' && !/^https?:\/\//i.test(endpoint)) return '视频端点必须是以 http:// 或 https:// 开头的完整地址'
  return ''
}
