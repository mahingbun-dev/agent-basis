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
 * 模型目录真值取 `GET /v1/models` 里 output_modalities 含 image 的 9 个;
 * 实测 seedream-5.0 回 400 provider_error(同名族里只有 flash/pro/5.5 可用),
 * 故模型表标注 available 而保留目录条目,避免用户选了才发现不可用。
 */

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

/** 目录中的一个图片模型。 */
export interface ImageModelEntry {
  readonly id: string
  readonly name: string
  /** 实测是否真能出图(false = 目录列出但当前网关拒绝)。 */
  readonly available: boolean
  /** 不可用时的实测原因,供 UI 直接展示。 */
  readonly note?: string
}

/**
 * 图片模型表(2026-11-30 逐个 POST 实测:8/9 返回 data[0].url)。
 * 顺序按能力从高到低,第一个作默认。
 */
export const IMAGE_MODELS: readonly ImageModelEntry[] = [
  { id: 'nano-banana-2', name: 'Nano Banana 2', available: true },
  { id: 'nano-banana-2-lite', name: 'Nano Banana 2 Lite', available: true },
  { id: 'seedream-5.5', name: 'Seedream 5.5', available: true },
  { id: 'seedream-5.0-pro', name: 'Seedream 5.0 Pro', available: true },
  { id: 'seedream-5.0-flash', name: 'Seedream 5.0 Flash', available: true },
  {
    id: 'seedream-5.0',
    name: 'Seedream 5.0',
    available: false,
    note: '网关实测回 400 provider_error(同族的 flash/pro/5.5 可用)',
  },
  { id: 'gpt-image-2', name: 'GPT Image 2', available: true },
  { id: 'gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', available: true },
  { id: 'gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', available: true },
]

/** 默认模型 = 第一个可用项(表内恒有可用项,故取不到时退回表首)。 */
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS.find(m => m.available)?.id ?? IMAGE_MODELS[0]?.id ?? ''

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

/** 校验并规范化入参(纯函数;UI 与工具共用)。 */
export function normalizeInput(input: GenerateImageInput): GenerateImageInput {
  const prompt = input.prompt.trim()
  if (prompt === '') throw new ImageGenError('prompt 不能为空', 'INVALID_INPUT')
  const model = input.model === undefined || input.model === '' ? DEFAULT_IMAGE_MODEL : input.model
  const known = IMAGE_MODELS.find(m => m.id === model)
  if (known === undefined) {
    throw new ImageGenError(
      `未知图片模型 "${model}";可用:${IMAGE_MODELS.filter(m => m.available).map(m => m.id).join(', ')}`,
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
