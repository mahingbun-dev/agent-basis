/**
 * 模型目录能力标签富化与按预设过滤(2026-11-13 起;2026-11-30 扩展多模态能力标签与预设过滤):
 * - 上游 sessionController.modelCatalog 的 serialized 模型自带 badge
 *   {text: LocalizedText, tone}(dsh session-controller types.ts ModelCatalogModel)。
 *   本部署 llm-pi-ai 承载行不自带 badge,由本模块提取「视觉」索引补缺;
 *   多模态适配器 `opendesign-media` 自带「图片生成」/「视频生成」badge,同时本模块
 *   也提供同源常量与模型能力分类(`image-gen` / `video-gen` / `chat`),确保即使在
 *   不带 badge 的纯目录或客户端过滤中口径一致。
 * - 按预设过滤规则(用户需求 2026-11-30):
 *   1) 文生图预设(`eterna-image-gen`):仅保留带「图片生成」能力的模型,过滤非多模态模型;
 *   2) 视频生成预设(`eterna-video-gen`):仅保留带「视频生成」能力的模型,过滤非多模态模型;
 *   3) 其它普通对话预设:隐藏纯生成模型(「图片生成」/「视频生成」),保留对话与视觉模型。
 * - 消费方:
 *   - 服务端:tenant.ts `/api/session/modelCatalog` 专路(支持按 sessionId/agentPreset 过滤)
 *     与 `/api/session/selectModel` 校验(防绕过 UI 误选不兼容模型);
 *   - 客户端:model-menu.tsx 按会话当前预设过滤并呈现「图片生成」/「视频生成」/「视觉」标签。
 */

/** llm-pi-ai 承载行 id(llm-doctor PI_AI_ENTRY_ID 同值;access 不依赖该包,防漂移注释)。 */
const PI_AI_ENTRY_ID = 'llm-pi-ai'

/** 多模态生成预设与适配器路由常量(与 @eterna/imagegen 同源的人工副本;access 不依赖 @eterna/imagegen)。 */
export const IMAGE_GEN_PRESET_ID = 'eterna-image-gen'
export const VIDEO_GEN_PRESET_ID = 'eterna-video-gen'
export const MEDIA_PROVIDER_ID = 'opendesign-media'

/**
 * OpenDesign 网关图片生成模型 id 集合(2026-12-10 GET /v1/models 实测 11 项;
 * 与 @eterna/imagegen 种子表同源的人工副本)。
 *
 * ⚠ 目录已可在「设置 → 多模态生成」配置(条目可增删、可改可用性),本集合只是
 * **无 badge 目录的兜底分类**;正常路径走 badge 文案优先(`classifyModelCapability`),
 * 适配器自带「图片生成」/「视频生成」标签,所以用户新增的模型无需改这里也能正确
 * 过滤/守卫。新增内置种子模型时请同步本集合,保持无 badge 路径一致。
 */
export const IMAGE_GEN_MODEL_IDS: ReadonlySet<string> = new Set([
  'nano-banana-2',
  'nano-banana-2-lite',
  'nano-banana-3',
  'nano-banana-3-lite',
  'seedream-5.5',
  'seedream-5.0-pro',
  'seedream-5.0-flash',
  'seedream-5.0',
  'gpt-image-2',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst',
])

/** OpenDesign 网关视频生成模型 id 集合(2026-12-10 GET /v1/models 实测 6 项;同源副本,口径同上)。 */
export const VIDEO_GEN_MODEL_IDS: ReadonlySet<string> = new Set([
  'doubao-seedance-2-5-260628',
  'doubao-seedance-2-5-flash-261115',
  'happywan',
  'happywan-lite',
  'magi-2',
  'wan-2.7',
])

/** 上游 LlmModelBadge 同构(text 键对齐内置 locale 'zh'|'en',locale-settings.ts LOCALE_IDS)。 */
export interface CatalogBadge {
  readonly text: string | { readonly en: string; readonly [locale: string]: string }
  readonly tone: 'neutral' | 'info' | 'success' | 'warning'
}

/** 视觉 badge 常量(neutral=ZCode 参考图的灰 chip 语义)。 */
export const VISION_BADGE: CatalogBadge = { text: { en: 'Vision', zh: '视觉' }, tone: 'neutral' }

/** 图片生成 badge 常量(info=强调色 chip 语义)。 */
export const IMAGE_GEN_BADGE: CatalogBadge = { text: { en: 'Image Gen', zh: '图片生成' }, tone: 'info' }

/** 视频生成 badge 常量(warning=高亮警示色 chip 语义,与「图片生成」区分)。 */
export const VIDEO_GEN_BADGE: CatalogBadge = { text: { en: 'Video Gen', zh: '视频生成' }, tone: 'warning' }

/** 模型能力类别(对话 / 图片生成 / 视频生成)。 */
export type ModelCapabilityKind = 'chat' | 'image-gen' | 'video-gen'

/** catalog 值形状(tenant 富化面的结构子集;字段均 defensive 可选)。 */
export interface CatalogModelShape {
  readonly id?: unknown
  readonly badge?: unknown
}
export interface CatalogGroupShape {
  readonly id?: unknown
  readonly models?: unknown
}
export interface CatalogValueShape {
  readonly groups?: unknown
}

/**
 * 读宿主模型目录值(rc.2,2026-12-16):
 * - rc.2 把模型目录从 `sessionController.modelCatalog` 迁到 `settings-controller`
 *   的 `modelController.catalog()`(namespace `models`;返回 `{groups:[{id,models,...}]}`),
 *   `api-session-controller` 已无 `modelCatalog` 方法;
 * - 先取旧 `sessionController.modelCatalog`(rc.5 兼容/单测桩),缺席或非函数时回退
 *   `modelController.catalog()`;两者都缺席/调用失败返回 undefined(调用方按空目录处理)。
 */
export async function readHostModelCatalog(
  reflect: { get(name: string, strict?: boolean): unknown } | undefined,
  signal?: AbortSignal,
): Promise<CatalogValueShape | undefined> {
  const sc = reflect?.get('sessionController', false) as
    | { modelCatalog?: (args: unknown, signal?: AbortSignal) => Promise<unknown> }
    | undefined
  if (sc !== undefined && typeof sc.modelCatalog === 'function') {
    try {
      return await sc.modelCatalog({}, signal) as CatalogValueShape
    } catch {
      return undefined
    }
  }
  const mc = reflect?.get('modelController', false) as
    | { catalog?: (signal?: AbortSignal) => Promise<unknown> }
    | undefined
  if (mc !== undefined && typeof mc.catalog === 'function') {
    try {
      return await mc.catalog(signal) as CatalogValueShape
    } catch {
      return undefined
    }
  }
  return undefined
}

/** configEditor 行形状(readRows 同款防御:数组或 {entries},行={entry,override})。 */
interface ConfigEditorRowShape {
  readonly entry?: { readonly options?: { readonly id?: unknown } }
  readonly override?: unknown
}

/** pi-ai 路由配置能力面形状(结构子集)。 */
interface PiAiRouteShape {
  readonly models?: unknown
  readonly modelOverrides?: unknown
  readonly defaultInput?: unknown
}

/** 行清单防御展开(llm-doctor readRows 同款;只取本模块需要的字段)。 */
function readConfigurationRows(configuration: unknown): readonly ConfigEditorRowShape[] {
  const list = Array.isArray(configuration)
    ? configuration
    : (configuration as { entries?: unknown } | null | undefined)?.entries
  if (!Array.isArray(list)) return []
  return list as readonly unknown[] as readonly ConfigEditorRowShape[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 提取 badge 文本中的 zh/en 字面用于分类识别。 */
function badgeTextCandidates(badge: unknown): string[] {
  if (!isRecord(badge)) return []
  const text = badge.text
  if (typeof text === 'string') return [text]
  if (!isRecord(text)) return []
  return Object.values(text).filter((v): v is string => typeof v === 'string')
}

/**
 * 判定单个模型的能力类别:
 * 优先认 badge 文案(支持外部适配器自定义多模态模型),次认已知多模态模型 id 集合。
 */
export function classifyModelCapability(model: { readonly id?: unknown; readonly badge?: unknown }): ModelCapabilityKind {
  const texts = badgeTextCandidates(model.badge)
  if (texts.some(t => t === '图片生成' || t.toLowerCase() === 'image gen')) return 'image-gen'
  if (texts.some(t => t === '视频生成' || t.toLowerCase() === 'video gen')) return 'video-gen'
  if (typeof model.id === 'string') {
    if (IMAGE_GEN_MODEL_IDS.has(model.id)) return 'image-gen'
    if (VIDEO_GEN_MODEL_IDS.has(model.id)) return 'video-gen'
  }
  return 'chat'
}

/**
 * 从 `sessionController.projections` 的返回值里读会话预设 id。
 *
 * 上游真形状(2026-11-30 读 dsh-api-session-controller lib/index.js:1924 与
 * types.d.ts SessionProjectionsValue 实证)是:
 * - 活会话/冷会话: `{ kind: 'sequenced', asOfSeq, values: { agentPreset?: string | null } }`
 * - 需迁移:       `{ kind: 'migration-required', values: {...} }`
 * - 会话不存在:   `null`
 * 预设**在 `values` 下面**,不是 `projections` 下面。本仓库原先把返回面误写成
 * `{ projections: { agentPreset } }`(上下游都没有这一层),于是恒读不到 →
 * 文生图/视频生成预设下选任何生成模型都被按「普通对话」拒绝(红字提示);
 * 测试夹具照抄了同一个错形状,所以单测没兜住。
 */
export function presetFromProjections(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const values = isRecord(value.values) ? value.values : undefined
  const raw = values?.['agentPreset']
  return typeof raw === 'string' && raw !== '' ? raw : undefined
}

/** 判定某预设要求的模型能力类别(文生图→image-gen;视频生成→video-gen;其它→chat)。 */
export function requiredCapabilityForPreset(agentPreset: string | null | undefined): ModelCapabilityKind {
  if (agentPreset === IMAGE_GEN_PRESET_ID) return 'image-gen'
  if (agentPreset === VIDEO_GEN_PRESET_ID) return 'video-gen'
  return 'chat'
}

/**
 * 判断某(provider, model, badge?)在指定预设下是否允许选用。
 */
export function isModelAllowedForPreset(
  agentPreset: string | null | undefined,
  model: { readonly provider?: string; readonly id?: string; readonly badge?: unknown },
): boolean {
  const required = requiredCapabilityForPreset(agentPreset)
  const actual = classifyModelCapability(model)
  return actual === required
}

/**
 * 按预设过滤模型目录(不可变):
 * - 文生图预设只保留「图片生成」模型并剔除空供应商分组;
 * - 视频生成预设只保留「视频生成」模型并剔除空供应商分组;
 * - 普通对话预设隐藏纯生成模型(「图片生成」/「视频生成」),保留对话/视觉模型。
 */
export function filterModelCatalogForPreset<T extends CatalogValueShape>(
  catalog: T,
  agentPreset: string | null | undefined,
): T {
  if (!Array.isArray(catalog.groups)) return catalog
  const required = requiredCapabilityForPreset(agentPreset)
  const sourceGroups = catalog.groups as readonly unknown[]
  const nextGroups: unknown[] = []
  let changed = false
  for (const group of sourceGroups) {
    if (!isRecord(group) || !Array.isArray(group.models)) {
      nextGroups.push(group)
      continue
    }
    const sourceModels = group.models as readonly unknown[]
    const filteredModels = sourceModels.filter((model) => {
      if (!isRecord(model)) return false
      return classifyModelCapability(model) === required
    })
    if (filteredModels.length === 0) {
      changed = true
      continue
    }
    if (filteredModels.length !== sourceModels.length) {
      changed = true
      nextGroups.push({ ...group, models: filteredModels })
    } else {
      nextGroups.push(group)
    }
  }
  return changed ? { ...catalog, groups: nextGroups } : catalog
}

/**
 * 单个 input 声明的视觉判定:`['…','image',…]` → true;非空数组无 image → false
 * (显式声明了能力,就是不能看);空数组/缺席/畸形 → undefined(未知=「继承目录」
 * 语义,access 读不到 pi-ai 内置目录,不打标不编造)。
 */
function modalityVision(input: unknown): boolean | undefined {
  if (!Array.isArray(input) || input.length === 0) return undefined
  return input.includes('image')
}

function visionIdsOfRoute(route: PiAiRouteShape): Set<string> {
  const defaultVision = modalityVision(route.defaultInput)
  const ids = new Set<string>()
  // modelOverrides 先、models 行后:同 id 双声明时 models 行(整目录替换面)胜出。
  if (isRecord(route.modelOverrides)) {
    for (const [id, override] of Object.entries(route.modelOverrides)) {
      if (modalityVision(isRecord(override) ? override.input : undefined) ?? defaultVision) ids.add(id)
    }
  }
  if (Array.isArray(route.models)) {
    for (const model of route.models) {
      if (!isRecord(model) || typeof model.id !== 'string') continue
      if (modalityVision(model.input) ?? defaultVision) ids.add(model.id)
    }
  }
  return ids
}

/**
 * 从 configEditor `configuration()` 行清单提取「视觉」模型索引。
 * @returns Map<pi-ai 路由 key, Set<视觉模型 id>>;无声明/无承载行时为空 Map。
 */
export function visionIndexFromConfigEditor(configuration: unknown): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>()
  for (const row of readConfigurationRows(configuration)) {
    const options = row.entry?.options
    if (!isRecord(options) || options.id !== PI_AI_ENTRY_ID) continue
    const override = row.override
    if (!isRecord(override) || !isRecord(override.providers)) continue
    for (const [routeKey, route] of Object.entries(override.providers)) {
      if (!isRecord(route)) continue
      const ids = visionIdsOfRoute(route)
      if (ids.size > 0) index.set(routeKey, ids)
    }
  }
  return index
}

/**
 * 不可变富化:
 * 1) 对已知图片/视频生成模型且原无 badge 时补「图片生成」/「视频生成」badge;
 * 2) 对命中 visionIndex 且原无 badge 的对话模型附加「视觉」badge。
 * 只浅拷贝被触路径(failures/default/routableProviders 与未触组引用原样),
 * 输入对象永不变异;catalog 缺 groups 原引用返回=纯透传。
 */
export function enrichModelCatalog<T extends CatalogValueShape>(
  catalog: T,
  visionIndex: ReadonlyMap<string, ReadonlySet<string>>,
): T {
  if (!Array.isArray(catalog.groups)) return catalog
  const sourceGroups = catalog.groups as readonly unknown[]
  const nextGroups = sourceGroups.map((group) => {
    if (!isRecord(group) || typeof group.id !== 'string' || !Array.isArray(group.models)) return group
    const visionIds = visionIndex.get(group.id)
    const sourceModels = group.models as readonly unknown[]
    const nextModels = sourceModels.map((model) => {
      if (!isRecord(model) || typeof model.id !== 'string' || model.badge !== undefined) return model
      if (IMAGE_GEN_MODEL_IDS.has(model.id)) return { ...model, badge: IMAGE_GEN_BADGE }
      if (VIDEO_GEN_MODEL_IDS.has(model.id)) return { ...model, badge: VIDEO_GEN_BADGE }
      if (visionIds !== undefined && visionIds.has(model.id)) return { ...model, badge: VISION_BADGE }
      return model
    })
    const groupTouched = nextModels.some((model, at) => model !== sourceModels[at])
    return groupTouched ? { ...group, models: nextModels } : group
  })
  const touched = nextGroups.some((group, at) => group !== sourceGroups[at])
  return touched ? { ...catalog, groups: nextGroups } : catalog
}
