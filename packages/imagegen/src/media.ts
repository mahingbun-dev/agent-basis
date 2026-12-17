/**
 * 多模态生成契约与视频模型目录(零 cordis 依赖,测试可直连)。
 *
 * 事实依据(2026-12-10 实测 OpenDesign 网关 GET /v1/models):
 * - 11 个图片生成模型(`output_modalities: ["image"]`),种子表在 catalog.ts;
 * - 6 个视频生成模型(`output_modalities: ["video"]`):
 *   `doubao-seedance-2-5-260628`、`doubao-seedance-2-5-flash-261115`、`happywan`、
 *   `happywan-lite`、`magi-2`、`wan-2.7`;
 * - 网关目前未暴露公开视频生成 HTTP 路由(实测 45+ 常见路径均 404),但允许通过
 *   `ETERNA_VIDEO_GEN_URL` 或插件配置 `videoEndpoint`(设置分区亦可填)接入兼容端点
 *   (OpenAI/Seedance JSON 契约:POST { model, prompt, duration?, aspect_ratio? }
 *   → { data: [{ url }] } 或 { url })。
 *
 * 目录本身**可配置**(catalog.ts / catalog-bridge.ts),本文件的 `VIDEO_MODELS` /
 * `DEFAULT_VIDEO_MODEL` 仅为种子表兼容导出;生成路径从调用方传入的目录快照校验。
 *
 * 预设常量同源导出,供 adapter / plugin / access 保持一致:
 * - `IMAGE_GEN_PRESET_ID = 'eterna-image-gen'`(文生图预设)
 * - `VIDEO_GEN_PRESET_ID = 'eterna-video-gen'`(视频生成预设)
 * - `MEDIA_PROVIDER_ID = 'opendesign-media'`(自定义 LlmAdapter 供应商 id)
 */
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { DEFAULT_CATALOG, resolveCatalog, type MediaCatalog, type MediaCatalogEntry } from './catalog.ts'
import { ImageGenError, type DownloadLike, type FetchLike } from './generate.ts'

/** 多模态自定义 LlmAdapter 的供应商路由 id。 */
export const MEDIA_PROVIDER_ID = 'opendesign-media'

/** 多模态供应商在模型选择器里的展示名。 */
export const MEDIA_PROVIDER_NAME = 'OpenDesign 多模态'

/** 文生图专用 Agent 预设 id。 */
export const IMAGE_GEN_PRESET_ID = 'eterna-image-gen'

/** 视频生成专用 Agent 预设 id。 */
export const VIDEO_GEN_PRESET_ID = 'eterna-video-gen'

/** 图片生成能力标签(与 access model-catalog.ts 保持同源)。 */
export const IMAGE_GEN_BADGE = {
  text: { en: 'Image Gen', zh: '图片生成' },
  tone: 'info',
} as const

/** 视频生成能力标签(与 access model-catalog.ts 保持同源)。 */
export const VIDEO_GEN_BADGE = {
  text: { en: 'Video Gen', zh: '视频生成' },
  tone: 'warning',
} as const

/** 目录中的一个视频模型(结构同 MediaCatalogEntry,保留旧名兼容)。 */
export type VideoModelEntry = MediaCatalogEntry

/** 种子视频模型表(旧公开面;运行时真值=可配置目录,见 catalog.ts)。 */
export const VIDEO_MODELS: readonly VideoModelEntry[] = DEFAULT_CATALOG.video

/** 种子默认视频模型(旧公开面;运行时真值=resolveCatalog().defaultVideoModel)。 */
export const DEFAULT_VIDEO_MODEL: string = DEFAULT_CATALOG.defaultVideoModel

/** 默认目录快照(未注入配置时的回落;与种子表同源)。 */
const SEED_CATALOG: MediaCatalog = resolveCatalog(undefined)

/** 一次视频生成请求。 */
export interface GenerateVideoInput {
  readonly prompt: string
  readonly model?: string
  /** 视频时长(秒),常见 4..12。 */
  readonly duration?: number
  /** 画幅,如 16:9 / 9:16 / 1:1。 */
  readonly aspectRatio?: string
}

/** 一次视频生成结果。 */
export interface GeneratedVideo {
  readonly url: string
  readonly bytes: Uint8Array
  readonly contentType: string
}

/** 视频生成依赖面。 */
export interface GenerateVideoDeps {
  readonly fetch: FetchLike
  readonly apiKey: () => string | undefined
  /** 完整视频生成端点 URL(如 https://.../v1/videos/generations);缺省说明未配置。 */
  readonly videoEndpoint: () => string | undefined
  readonly download?: DownloadLike
}

/**
 * 校验并规范化视频生成入参。
 * @param input - 原始入参。
 * @param catalog - 生效目录快照(缺省=内置种子表;宿主侧传实时目录)。
 */
export function normalizeVideoInput(input: GenerateVideoInput, catalog: MediaCatalog = SEED_CATALOG): GenerateVideoInput {
  const prompt = input.prompt.trim()
  if (prompt === '') throw new ImageGenError('prompt 不能为空', 'INVALID_INPUT')
  const model = input.model === undefined || input.model === '' ? catalog.defaultVideoModel : input.model
  const known = catalog.video.find(m => m.id === model)
  if (known === undefined) {
    throw new ImageGenError(
      `未知视频模型 "${model}";可用:${catalog.video.map(m => m.id).join(', ') || '(目录为空,请在设置→多模态生成中添加)'}`,
      'UNKNOWN_MODEL',
    )
  }
  if (!known.available) {
    throw new ImageGenError(`模型 "${model}" 当前不可用:${known.note ?? '网关拒绝'}`, 'MODEL_UNAVAILABLE')
  }
  const duration = input.duration
  if (duration !== undefined && (!Number.isInteger(duration) || duration < 1 || duration > 30)) {
    throw new ImageGenError('duration 必须是 1..30 的整数(秒)', 'INVALID_INPUT')
  }
  return {
    prompt,
    model,
    ...duration === undefined ? {} : { duration },
    ...input.aspectRatio === undefined || input.aspectRatio === '' ? {} : { aspectRatio: input.aspectRatio },
  }
}

/** 组装视频生成请求体。 */
export function buildVideoRequestBody(input: GenerateVideoInput): Record<string, unknown> {
  return {
    model: input.model,
    prompt: input.prompt,
    ...input.duration === undefined ? {} : { duration: input.duration },
    ...input.aspectRatio === undefined ? {} : { aspect_ratio: input.aspectRatio },
  }
}

/** 从视频端点响应中提取视频 URL(兼容 { data: [{ url }] } / { url } / { video_url })。 */
export function extractVideoUrl(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) {
    throw new ImageGenError('视频端点响应不是对象', 'BAD_RESPONSE')
  }
  const record = payload as Record<string, unknown>
  if (record['error'] !== undefined) {
    const error = record['error'] as Record<string, unknown> | undefined
    const code = typeof error?.['code'] === 'string' ? error['code'] : 'UPSTREAM'
    const message = typeof error?.['message'] === 'string' ? error['message'] : JSON.stringify(error)
    throw new ImageGenError(message, code)
  }
  const direct = record['url'] ?? record['video_url']
  if (typeof direct === 'string' && direct !== '') return direct
  const data = record['data']
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item !== 'object' || item === null) continue
      const itemRecord = item as Record<string, unknown>
      const candidate = itemRecord['url'] ?? itemRecord['video_url']
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
  }
  throw new ImageGenError('视频端点未返回任何视频 URL', 'NO_VIDEO')
}

/**
 * 调用已配置的视频生成端点并下载产物。
 * 未配置 `videoEndpoint` 时返回明确中文诊断(不盲打 404)。
 */
export async function generateVideo(
  input: GenerateVideoInput,
  deps: GenerateVideoDeps,
): Promise<GeneratedVideo> {
  const endpoint = deps.videoEndpoint()?.trim()
  if (endpoint === undefined || endpoint === '') {
    throw new ImageGenError(
      `当前 OpenDesign 网关尚未公开视频生成 HTTP 端点(模型 ${input.model ?? DEFAULT_VIDEO_MODEL} 已就绪);`
      + '请在「设置 → 多模态生成」填写视频端点地址,或设置环境变量 ETERNA_VIDEO_GEN_URL 后再重试。',
      'VIDEO_ENDPOINT_UNCONFIGURED',
    )
  }
  const key = deps.apiKey()
  if (key === undefined || key === '') {
    throw new ImageGenError('缺少 OPENDESIGN_API_KEY(视频生成沿用该 key)', 'MISSING_KEY')
  }
  const response = await deps.fetch(endpoint, {
    method: 'POST',
    headers: {
      // rc.2 LlmAdapter 契约:每个 provider HTTP 请求必须携带 attributionHeaders()(产品归属 UA)。
      ...attributionHeaders(),
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildVideoRequestBody(input)),
  })
  const text = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ImageGenError(`视频端点返回非 JSON(HTTP ${response.status}):${text.slice(0, 200)}`, 'BAD_RESPONSE')
  }
  if (!response.ok) {
    try {
      extractVideoUrl(payload)
    } catch (error) {
      if (error instanceof ImageGenError) throw error
    }
    throw new ImageGenError(`视频端点 HTTP ${response.status}`, 'UPSTREAM')
  }
  const remote = extractVideoUrl(payload)
  if (deps.download === undefined) {
    throw new ImageGenError('缺少下载取用面', 'MISSING_DOWNLOAD')
  }
  const downloaded = await deps.download(remote)
  if (!downloaded.ok) {
    throw new ImageGenError(`下载视频产物失败(HTTP ${downloaded.status}):${remote}`, 'DOWNLOAD_FAILED')
  }
  const bytes = new Uint8Array(await downloaded.arrayBuffer())
  return {
    url: remote,
    bytes,
    contentType: downloaded.headers.get('content-type') ?? 'video/mp4',
  }
}
