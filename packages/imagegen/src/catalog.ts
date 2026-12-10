/**
 * 多模态模型目录(零 cordis 依赖,测试可直连):种子表、持久化形态、编辑动作与
 * 网关发现。**这是目录的唯一真值源**——generate.ts / media.ts 的入参校验、
 * adapter 的 listModels、工具的 description 与预设对齐全部从这里取实时快照,
 * 不再各自持有常量表(2026-12-10 用户反馈「模型列表无法在配置中查看和配置修改」)。
 *
 * 三层形态:
 * 1. `DEFAULT_CATALOG`——内置种子表(网关 2026-12-10 实测:`GET /v1/models` 里
 *    output_modalities 含 image 的 11 个、含 video 的 6 个)。**只作为首次启动的
 *    初值与「删除自定义条目」的回落**,不是运行时唯一事实源;
 * 2. 用户配置——`$DSH_HOME/.eterna/imagegen.catalog.json`(catalog-bridge.ts),
 *    设置分区「多模态生成」编辑并保存的对象;
 * 3. `resolveCatalog(config)`——种子 + 用户配置合成出的生效目录(纯函数)。
 *
 * 为什么不写 profile patch 的 config:`eterna-imagegen` 行是 insert 行,configEditor
 * 给 insert 行保存设置会**追加一条根级行**;部署侧 `transplant-profile.mjs` 按
 * id 只搬 `disabled:` 标记(追加行被丢弃),入口裁剪器也只删 `- id`/`name` 两行
 * (孤立 `config:` 块会被邻居吸收)。两条都是实测过的静默丢配置路径,故走文件桥。
 *
 * 目录条目的 id 是**唯一键**:重名拒绝(前端与桥都会挡),否则模型选择器会出现
 * 同 id 双条目。`available=false` 的条目保留在目录里但拒绝生成(用户可从 UI
 * 里点「置为可用」恢复,不必删了重加)。
 */

/** 模型能力类别(与 access/model-catalog.ts 的 ModelCapabilityKind 同构)。 */
export type MediaModelKind = 'image' | 'video'

/** 目录中的一个模型(图片/视频共用;kind 区分)。 */
export interface MediaCatalogEntry {
  /** 网关模型 id(`POST /v1/images/generations` 的 model 字段)。 */
  readonly id: string
  /** 展示名(模型选择器与设置分区显示)。 */
  readonly name: string
  /** 能力类别。 */
  readonly kind: MediaModelKind
  /** 当前是否可用(false = 目录保留但拒绝生成,附 note 说明原因)。 */
  readonly available: boolean
  /** 不可用原因 / 备注(UI 直接展示)。 */
  readonly note?: string
}

/** 生效目录(图片与视频分列;默认模型各一)。 */
export interface MediaCatalog {
  readonly image: readonly MediaCatalogEntry[]
  readonly video: readonly MediaCatalogEntry[]
  /** 默认图片模型 id(必须存在于 image 且 available)。 */
  readonly defaultImageModel: string
  /** 默认视频模型 id(必须存在于 video 且 available)。 */
  readonly defaultVideoModel: string
}

/** 用户配置(持久化到文件桥的形态;字段全部可选=未配置)。 */
export interface MediaCatalogConfig {
  /** 整份目录(缺席=沿用种子表)。 */
  readonly models?: readonly MediaCatalogEntry[]
  readonly defaultImageModel?: string
  readonly defaultVideoModel?: string
  /** 兼容视频生成端点(替代 env ETERNA_VIDEO_GEN_URL)。 */
  readonly videoEndpoint?: string
}

/** 内置种子目录(2026-12-10 `GET /v1/models` 实测 11 图 + 6 视频)。 */
export const DEFAULT_CATALOG: MediaCatalog = {
  image: [
    { id: 'nano-banana-2', name: 'Nano Banana 2', kind: 'image', available: true },
    { id: 'nano-banana-2-lite', name: 'Nano Banana 2 Lite', kind: 'image', available: true },
    { id: 'nano-banana-3', name: 'Nano Banana 3', kind: 'image', available: true },
    { id: 'nano-banana-3-lite', name: 'Nano Banana 3 Lite', kind: 'image', available: true },
    { id: 'seedream-5.5', name: 'Seedream 5.5', kind: 'image', available: true },
    { id: 'seedream-5.0-pro', name: 'Seedream 5.0 Pro', kind: 'image', available: true },
    { id: 'seedream-5.0-flash', name: 'Seedream 5.0 Flash', kind: 'image', available: true },
    {
      id: 'seedream-5.0',
      name: 'Seedream 5.0',
      kind: 'image',
      available: false,
      note: '网关目录已列出,但 2026-11-30 实测 POST 回 400 provider_error(同族 flash/pro/5.5 可用)',
    },
    { id: 'gpt-image-2', name: 'GPT Image 2', kind: 'image', available: true },
    { id: 'gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', kind: 'image', available: true },
    { id: 'gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', kind: 'image', available: true },
  ],
  video: [
    { id: 'doubao-seedance-2-5-260628', name: 'Doubao Seedance 2.5', kind: 'video', available: true },
    { id: 'doubao-seedance-2-5-flash-261115', name: 'Doubao Seedance 2.5 Flash', kind: 'video', available: true },
    { id: 'happywan', name: 'HappyWan', kind: 'video', available: true },
    { id: 'happywan-lite', name: 'HappyWan Lite', kind: 'video', available: true },
    { id: 'magi-2', name: 'MAGI-2', kind: 'video', available: true },
    { id: 'wan-2.7', name: 'Wan 2.7', kind: 'video', available: true },
  ],
  defaultImageModel: 'nano-banana-2',
  defaultVideoModel: 'doubao-seedance-2-5-260628',
}

/** 目录校验失败(桥与端点共用中文 message)。 */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 规范化单条目录条目(防御外部输入;非法返回 undefined)。 */
export function normalizeCatalogEntry(raw: unknown, fallbackKind?: MediaModelKind): MediaCatalogEntry | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string') return undefined
  const id = raw.id.trim()
  if (id === '') return undefined
  const kindRaw = raw.kind ?? fallbackKind
  if (kindRaw !== 'image' && kindRaw !== 'video') return undefined
  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id
  const available = raw.available !== false
  const note = typeof raw.note === 'string' && raw.note.trim() !== '' ? raw.note.trim() : undefined
  return { id, name, kind: kindRaw, available, ...note === undefined ? {} : { note } }
}

/**
 * 校验并规范化整份用户配置。
 * 规则:id 唯一、默认模型必须指向存在且可用的条目、不可用条目必须有 note
 * (与旧种子表不变量一致——UI 与错误诊断靠 note 告诉用户为什么不能选)。
 * @throws CatalogError 带可直接展示的中文原因。
 */
export function normalizeCatalogConfig(raw: unknown): MediaCatalogConfig {
  if (!isRecord(raw)) throw new CatalogError('目录配置必须是对象')
  const out: { models?: MediaCatalogEntry[]; defaultImageModel?: string; defaultVideoModel?: string; videoEndpoint?: string } = {}
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) throw new CatalogError('models 必须是数组')
    const entries: MediaCatalogEntry[] = []
    const seen = new Set<string>()
    for (const item of raw.models) {
      const entry = normalizeCatalogEntry(item)
      if (entry === undefined) throw new CatalogError(`目录条目非法(需 id 与 kind=image|video):${JSON.stringify(item).slice(0, 120)}`)
      if (seen.has(entry.id)) throw new CatalogError(`模型 id 重复:${entry.id}`)
      seen.add(entry.id)
      if (!entry.available && (entry.note === undefined || entry.note === '')) {
        throw new CatalogError(`模型 ${entry.id} 标记为不可用时必须填写原因`)
      }
      entries.push(entry)
    }
    out.models = entries
  }
  for (const key of ['defaultImageModel', 'defaultVideoModel'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.trim() === '') throw new CatalogError(`${key} 必须是非空字符串`)
    out[key] = value.trim()
  }
  if (raw.videoEndpoint !== undefined) {
    if (typeof raw.videoEndpoint !== 'string') throw new CatalogError('videoEndpoint 必须是字符串')
    const endpoint = raw.videoEndpoint.trim()
    if (endpoint !== '' && !/^https?:\/\//i.test(endpoint)) throw new CatalogError('videoEndpoint 必须是以 http:// 或 https:// 开头的完整地址')
    if (endpoint !== '') out.videoEndpoint = endpoint
  }
  return out
}

/**
 * 合成生效目录:种子表 + 用户配置(整份 models 覆盖)。
 * 默认模型解析顺序:用户指定 → 种子默认(若存在于该类别)→ 首个可用项 → 首个条目 → 空串
 * (目录被清空时回落空串,调用方据此报「目录为空」而不是选中一个不存在的 id)。
 */
export function resolveCatalog(config: MediaCatalogConfig | undefined): MediaCatalog {
  const fallback = DEFAULT_CATALOG
  let image: readonly MediaCatalogEntry[]
  let video: readonly MediaCatalogEntry[]
  if (config?.models === undefined) {
    image = fallback.image
    video = fallback.video
  } else {
    image = config.models.filter(entry => entry.kind === 'image')
    video = config.models.filter(entry => entry.kind === 'video')
  }
  const pickDefault = (
    entries: readonly MediaCatalogEntry[],
    requested: string | undefined,
    seedDefault: string,
  ): string => {
    if (requested !== undefined) {
      const hit = entries.find(entry => entry.id === requested && entry.available)
      if (hit !== undefined) return hit.id
    }
    const seeded = entries.find(entry => entry.id === seedDefault && entry.available)
    if (seeded !== undefined) return seeded.id
    const firstAvailable = entries.find(entry => entry.available)
    if (firstAvailable !== undefined) return firstAvailable.id
    return entries[0]?.id ?? ''
  }
  return {
    image,
    video,
    defaultImageModel: pickDefault(image, config?.defaultImageModel, fallback.defaultImageModel),
    defaultVideoModel: pickDefault(video, config?.defaultVideoModel, fallback.defaultVideoModel),
  }
}

/** 目录中查找条目。 */
export function findCatalogEntry(catalog: MediaCatalog, id: string): MediaCatalogEntry | undefined {
  return catalog.image.find(entry => entry.id === id) ?? catalog.video.find(entry => entry.id === id)
}

/** 判断模型 id 归属哪类多模态生成能力(目录驱动;未收录=undefined)。 */
export function catalogKindOf(catalog: MediaCatalog, modelId: string): MediaModelKind | undefined {
  return findCatalogEntry(catalog, modelId)?.kind
}

/** 可用条目清单(图片/视频分列;工具 description 与 UI 下拉共用)。 */
export function availableEntries(catalog: MediaCatalog, kind: MediaModelKind): readonly MediaCatalogEntry[] {
  return (kind === 'image' ? catalog.image : catalog.video).filter(entry => entry.available)
}

/**
 * 把用户配置与生效目录做一次「整份保存」前的收敛:未给 models 时把当前生效目录
 * 全量落盘(前端每次保存都是整份目录,实时目录来源单一)。
 */
export function catalogConfigOf(
  catalog: MediaCatalog,
  extra: { readonly videoEndpoint?: string } = {},
): MediaCatalogConfig {
  return normalizeCatalogConfig({
    models: [...catalog.image, ...catalog.video],
    defaultImageModel: catalog.defaultImageModel,
    defaultVideoModel: catalog.defaultVideoModel,
    ...extra.videoEndpoint === undefined || extra.videoEndpoint === '' ? {} : { videoEndpoint: extra.videoEndpoint },
  })
}

/** 网关发现结果(一行 = 一个 output_modalities 含 image/video 的模型)。 */
export interface DiscoveredMediaModel {
  readonly id: string
  readonly kind: MediaModelKind
}

/**
 * 解析网关 `GET /v1/models` 响应,挑出图片/视频生成模型(纯函数,测试可直连)。
 * 上游形状:`{ data: [{ id, architecture: { output_modalities: [...] }, enabled }] }`。
 * 只认 output_modalities 里含 'image' / 'video' 的条目;enabled=false 也返回
 * (由调用方决定是新增还是标记不可用)。无法解析 → 空数组,不抛(发现是可选动作)。
 */
export function discoverMediaModels(payload: unknown): DiscoveredMediaModel[] {
  const data = isRecord(payload) ? payload['data'] : undefined
  if (!Array.isArray(data)) return []
  const out: DiscoveredMediaModel[] = []
  const seen = new Set<string>()
  for (const item of data) {
    if (!isRecord(item) || typeof item['id'] !== 'string' || item['id'].trim() === '') continue
    const architecture = isRecord(item['architecture']) ? item['architecture'] : undefined
    const outputs = architecture?.['output_modalities']
    if (!Array.isArray(outputs)) continue
    const kinds: MediaModelKind[] = []
    if (outputs.includes('image')) kinds.push('image')
    if (outputs.includes('video')) kinds.push('video')
    if (kinds.length === 0) continue
    const id = item['id'].trim()
    if (seen.has(id)) continue
    seen.add(id)
    // 同条目同时声明 image 与 video 时按 video 记(视频目录更窄,先留精确的那条)。
    out.push({ id, kind: kinds.includes('video') ? 'video' : 'image' })
  }
  return out
}

/**
 * 把发现结果并入当前目录(纯函数):新 id 追加为可用条目(名=id),已有条目保留
 * 用户的 available/name/note 编辑;kind 变化以发现为准(目录归类错误由网关纠正)。
 */
export function mergeDiscoveredCatalog(
  catalog: MediaCatalog,
  discovered: readonly DiscoveredMediaModel[],
): MediaCatalog {
  const known = new Map<string, MediaCatalogEntry>()
  for (const entry of [...catalog.image, ...catalog.video]) known.set(entry.id, entry)
  const merged: MediaCatalogEntry[] = []
  for (const item of discovered) {
    const existing = known.get(item.id)
    if (existing === undefined) {
      merged.push({ id: item.id, name: item.id, kind: item.kind, available: true })
    } else {
      merged.push({ ...existing, kind: item.kind })
    }
  }
  // 网关已不再列出的条目保留(用户可能仍要留着,或它只是临时下线);顺序跟随发现。
  return resolveCatalog({
    models: merged,
    defaultImageModel: catalog.defaultImageModel,
    defaultVideoModel: catalog.defaultVideoModel,
  })
}
