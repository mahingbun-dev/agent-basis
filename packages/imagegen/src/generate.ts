/**
 * 图片生成的纯逻辑层(零 cordis 依赖,测试可直连)。
 *
 * 网关契约(2026-11-30 逐个实测,OpenDesign 同一 key):
 *   POST {baseURL}/v1/images/generations
 *   Bearer 鉴权(注意:/v1/models 只认 Bearer,x-api-key 在该端点 401;
 *   /v1/messages 两种都收;图片端点沿用 Bearer)。
 *   请求 { model, prompt, n?, size?, aspect_ratio? } → 200 { data: [{ url, index }] }
 *   错误 { error: { code, message } },HTTP 非 200(404=model_not_found,
 *   400=provider_error,429 级=upstream_rate_limited)。
 *
 * 模型目录真值取 `GET /v1/models` 里 output_modalities 含 image 的条目;目录本身
 * 已**改为可配置**(catalog.ts / catalog-bridge.ts),本文件只从调用方传入的
 * 目录快照做入参校验——`IMAGE_MODELS` / `DEFAULT_IMAGE_MODEL` 仅作为种子表展示
 * (旧调用点兼容),生成路径不再读它们。实测 seedream-5.0 回 400 provider_error
 * (同名族里只有 flash/pro/5.5 可用),种子表标注 available:false 保留目录条目,
 * 避免用户选了才发现不可用;设置分区可随时改回可用。
 */
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_CATALOG,
  resolveCatalog,
  type MediaCatalog,
  type MediaCatalogEntry,
} from './catalog.ts'

/** 网关封装的错误(MISSING_KEY / MODEL_NOT_FOUND / UPSTREAM 等)。 */
export class ImageGenError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
    this.name = 'ImageGenError'
  }
}

/** HTTP 取用面(测试注入同构假体)。 */
export type FetchLike = (input: string, init: {
  method: 'POST'
  headers: Record<string, string>
  body: string
  signal?: AbortSignal
}) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

/** 目录中的一个图片模型(结构同 MediaCatalogEntry,保留旧名兼容)。 */
export type ImageModelEntry = MediaCatalogEntry

/** 种子图片模型表(旧公开面;运行时真值=可配置目录,见 catalog.ts)。 */
export const IMAGE_MODELS: readonly ImageModelEntry[] = DEFAULT_CATALOG.image

/** 种子默认模型(旧公开面;运行时真值=resolveCatalog().defaultImageModel)。 */
export const DEFAULT_IMAGE_MODEL: string = DEFAULT_CATALOG.defaultImageModel

/** 默认目录快照(未注入配置时的回落;与种子表同源)。 */
const SEED_CATALOG: MediaCatalog = resolveCatalog(undefined)

/** 一次生成请求。 */
export interface GenerateImageInput {
  readonly prompt: string
  readonly model?: string
  /** 图片张数;网关实测 n>1 易触发 upstream_rate_limited,故上限 4。 */
  readonly n?: number
  readonly size?: string
  readonly aspectRatio?: string
}

/** 一次生成结果(已下载的字节 + 网关原始 URL)。 */
export interface GeneratedImage {
  readonly url: string
  readonly bytes: Uint8Array
  readonly contentType: string
}

/** 端点与凭据解析面。 */
export interface GenerateDeps {
  readonly fetch: FetchLike
  /** 取网关 key;缺省时返回 undefined(调用方报 MISSING_KEY)。 */
  readonly apiKey: () => string | undefined
  readonly baseURL: string
  /** 下载产物的 fetch(GET);与生成用同一个注入以便测试。 */
  readonly download?: DownloadLike
}

/** 产物下载取用面(结构子集;测试注入同构假体)。 */
export type DownloadLike = (url: string) => Promise<{
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
  headers: { get(name: string): string | null }
}>

/**
 * 校验并规范化入参(纯函数;UI 与工具共用)。
 * @param input - 原始入参。
 * @param catalog - 生效目录快照(缺省=内置种子表;宿主侧传实时目录)。
 */
export function normalizeInput(input: GenerateImageInput, catalog: MediaCatalog = SEED_CATALOG): GenerateImageInput {
  const prompt = input.prompt.trim()
  if (prompt === '') throw new ImageGenError('prompt 不能为空', 'INVALID_INPUT')
  const available = catalog.image.filter(m => m.available)
  const model = input.model === undefined || input.model === '' ? catalog.defaultImageModel : input.model
  const known = catalog.image.find(m => m.id === model)
  if (known === undefined) {
    throw new ImageGenError(
      `未知图片模型 "${model}";可用:${available.map(m => m.id).join(', ') || '(目录为空,请在设置→多模态生成中添加)'}`,
      'UNKNOWN_MODEL',
    )
  }
  if (!known.available) {
    throw new ImageGenError(`模型 "${model}" 当前不可用:${known.note ?? '网关拒绝'}`, 'MODEL_UNAVAILABLE')
  }
  const n = input.n === undefined ? 1 : input.n
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    throw new ImageGenError('n 必须是 1..4 的整数', 'INVALID_INPUT')
  }
  return {
    prompt,
    model,
    n,
    ...input.size === undefined || input.size === '' ? {} : { size: input.size },
    ...input.aspectRatio === undefined || input.aspectRatio === '' ? {} : { aspectRatio: input.aspectRatio },
  }
}

/** 组装请求体(纯函数;字段缺省不发,避免上游把空串当非法值)。 */
export function buildRequestBody(input: GenerateImageInput): Record<string, unknown> {
  return {
    model: input.model,
    prompt: input.prompt,
    n: input.n,
    ...input.size === undefined ? {} : { size: input.size },
    ...input.aspectRatio === undefined ? {} : { aspect_ratio: input.aspectRatio },
  }
}

/** 从网关响应里取图片 URL 列表;形状不符即抛带原文的错误。 */
export function extractUrls(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new ImageGenError('网关响应不是对象', 'BAD_RESPONSE')
  }
  const record = payload as Record<string, unknown>
  if (record['error'] !== undefined) {
    const error = record['error'] as Record<string, unknown> | undefined
    const code = typeof error?.['code'] === 'string' ? error['code'] : 'UPSTREAM'
    const message = typeof error?.['message'] === 'string' ? error['message'] : JSON.stringify(error)
    throw new ImageGenError(message, code)
  }
  const data = record['data']
  if (!Array.isArray(data)) throw new ImageGenError('网关响应缺 data 数组', 'BAD_RESPONSE')
  const urls = data.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const url = (item as Record<string, unknown>)['url']
    return typeof url === 'string' && url !== '' ? [url] : []
  })
  if (urls.length === 0) throw new ImageGenError('网关未返回任何图片 URL', 'NO_IMAGE')
  return urls
}

/**
 * 生成并下载图片。
 * @param input - 已校验入参。
 * @param deps - 端点、凭据、取用面。
 * @returns 每张图的字节与来源 URL(顺序与网关 data 一致)。
 */
export async function generateImages(
  input: GenerateImageInput,
  deps: GenerateDeps,
): Promise<GeneratedImage[]> {
  const key = deps.apiKey()
  if (key === undefined || key === '') {
    throw new ImageGenError('缺少 OPENDESIGN_API_KEY(图片生成沿用该 key)', 'MISSING_KEY')
  }
  const url = `${deps.baseURL.replace(/\/+$/, '')}/v1/images/generations`
  const response = await deps.fetch(url, {
    method: 'POST',
    headers: {
      // rc.2 LlmAdapter 契约:每个 provider HTTP 请求必须携带 attributionHeaders()(产品归属 UA)。
      ...attributionHeaders(),
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildRequestBody(input)),
  })
  const text = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ImageGenError(`网关返回非 JSON(HTTP ${response.status}):${text.slice(0, 200)}`, 'BAD_RESPONSE')
  }
  if (!response.ok) {
    // 错误帧与成功帧同形状,但 HTTP 也非 2xx;优先按 error 体报,缺则带状态码。
    try {
      extractUrls(payload)
    } catch (error) {
      if (error instanceof ImageGenError) throw error
    }
    throw new ImageGenError(`网关 HTTP ${response.status}`, 'UPSTREAM')
  }
  const urls = extractUrls(payload)
  if (deps.download === undefined) {
    throw new ImageGenError('缺少下载取用面', 'MISSING_DOWNLOAD')
  }
  const images: GeneratedImage[] = []
  for (const remote of urls) {
    const downloaded = await deps.download(remote)
    if (!downloaded.ok) {
      throw new ImageGenError(`下载产物失败(HTTP ${downloaded.status}):${remote}`, 'DOWNLOAD_FAILED')
    }
    const bytes = new Uint8Array(await downloaded.arrayBuffer())
    images.push({
      url: remote,
      bytes,
      contentType: downloaded.headers.get('content-type') ?? 'image/jpeg',
    })
  }
  return images
}
