/**
 * OpenDesign 多模态自定义 LlmAdapter(`opendesign-media`):
 * - 向宿主 `ctx.llm` 注册目录里的图片生成模型(打「图片生成」标签)与视频生成模型
 *   (打「视频生成」标签),使模型选择器原生呈现这些多模态模型并在文生图/视频生成预设
 *   下可直接选用与执行。**目录来自可配置快照**(`deps.catalog()`),保存后下一次
 *   listModels/resolveModel 即生效;`available=false` 的条目不进模型选择器。
 * - `stream()` 将用户最后一条消息文本作为提示词,分别委派到图片生成(`/v1/images/generations`)
 *   或视频生成(目录配置/`ETERNA_VIDEO_GEN_URL`),落盘到工作区 `.eterna/images`
 *   / `.eterna/videos`,并按 DSH StreamChunk 协议(`block-start` → `text-delta` →
 *   `block-end` → `usage` → `finish`)返回清晰中文结果(含产物路径与来源 URL)。
 * - 注意:不使用 TypeScript 参数属性(`constructor(private readonly ...)`),严格遵循
 *   DSH strip-only TS 加载规则。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { resolveCatalog, type MediaCatalog, type MediaCatalogEntry } from './catalog.ts'
import {
  ImageGenError,
  generateImages,
  normalizeInput,
  type DownloadLike,
  type FetchLike,
  type GeneratedImage,
} from './generate.ts'
import {
  IMAGE_GEN_BADGE,
  MEDIA_PROVIDER_ID,
  MEDIA_PROVIDER_NAME,
  VIDEO_GEN_BADGE,
  generateVideo,
  normalizeVideoInput,
  type GeneratedVideo,
} from './media.ts'
import { mediaDirectoryFailureMessage, type MediaDirectoryResolution } from './artifact-dir.ts'

/** 适配器依赖面(与工具层共用;测试可注入纯假体)。 */
export interface MediaAdapterDeps {
  readonly baseURL: string
  readonly apiKey: () => string | undefined
  readonly videoEndpoint: () => string | undefined
  readonly fetch: FetchLike
  readonly download: DownloadLike
  /** 生效目录快照(设置分区保存后热读;缺省=种子表)。 */
  readonly catalog?: () => MediaCatalog
  /** 图片落盘目录解析(60 号 WP3:返回解析结果而非裸 string——无法确定目录时必须失败并
   * 让调用方拒绝生成,不得回落到共享进程 cwd)。异步:真实会话投影本身是异步读取面。 */
  readonly resolveImageDir: (sessionId?: string) => Promise<MediaDirectoryResolution>
  /** 视频落盘目录解析(同上)。 */
  readonly resolveVideoDir: (sessionId?: string) => Promise<MediaDirectoryResolution>
}

/** 扩展名推导(图片)。 */
export function imageExtensionOf(contentType: string): string {
  const lower = contentType.toLowerCase()
  if (lower.includes('png')) return 'png'
  if (lower.includes('webp')) return 'webp'
  if (lower.includes('gif')) return 'gif'
  return 'jpg'
}

/** 扩展名推导(视频)。 */
export function videoExtensionOf(contentType: string): string {
  const lower = contentType.toLowerCase()
  if (lower.includes('webm')) return 'webm'
  if (lower.includes('quicktime') || lower.includes('mov')) return 'mov'
  return 'mp4'
}

/** UTC 时间戳前缀(保证文件名稳定有序)。 */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
}

/** 落盘图片产物,返回绝对路径列表。 */
export function persistImages(images: readonly GeneratedImage[], outputRoot: string): string[] {
  mkdirSync(outputRoot, { recursive: true })
  const base = stamp()
  return images.map((image, index) => {
    const file = join(outputRoot, `${base}-${index + 1}.${imageExtensionOf(image.contentType)}`)
    writeFileSync(file, image.bytes)
    return file
  })
}

/** 落盘视频产物,返回绝对路径。 */
export function persistVideo(video: GeneratedVideo, outputRoot: string): string {
  mkdirSync(outputRoot, { recursive: true })
  const file = join(outputRoot, `${stamp()}-1.${videoExtensionOf(video.contentType)}`)
  writeFileSync(file, video.bytes)
  return file
}

/**
 * 把产物绝对路径写成 markdown 链接(2026-12-01)。
 *
 * 上游 `AssistantMarkdown` 只把 **markdown 链接目标**当文件引用渲染
 * (`renderer` 里的 `file` 分支),裸反引号路径只是不可点的行内代码。写成
 * `[文件名](绝对路径)` 后,新生成的回复由上游原生 `openFile` 直达右侧栏,
 * 不依赖本包的点击委托(委托只兜历史消息,见 src/client/artifact-links.ts)。
 * @param path - 产物绝对路径。
 * @returns markdown 链接文本。
 */
export function artifactLink(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  return `[${name}](${normalized})`
}

/** 从会话消息列表提取最新一条用户消息的纯文本(用于多模态直出)。 */
export function extractLatestUserPrompt(messages: readonly RequestMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === undefined || message.role !== 'user') continue
    const content: unknown = message.content
    if (typeof content === 'string') {
      const trimmed = content.trim()
      if (trimmed !== '') return trimmed
      continue
    }
    if (Array.isArray(content)) {
      const parts: string[] = []
      for (const block of content as readonly unknown[]) {
        if (typeof block !== 'object' || block === null) continue
        const rec = block as { readonly type?: unknown; readonly text?: unknown }
        if (rec.type === 'text' && typeof rec.text === 'string') {
          const text = rec.text.trim()
          if (text !== '') parts.push(text)
        }
      }
      if (parts.length > 0) return parts.join('\n')
    }
  }
  return ''
}

/** 从提示词里提取显式宽高比标记(如 `16:9` / `9:16` / `1:1` / `4:3` / `3:4`)。 */
function extractAspectRatioHint(prompt: string): string | undefined {
  const match = /\b(16:9|9:16|1:1|4:3|3:4|21:9)\b/.exec(prompt)
  return match?.[1]
}

/**
 * 构造所有注册到 `opendesign-media` 的模型列表。
 * @param provider - 供应商路由 id。
 * @param catalog - 目录快照(缺省=种子表)。`available=false` 的条目不进选择器
 *   (打「不可用」标签的模型仍会出现在宿主目录里却永远报错,体验更差)。
 */
export function buildMediaModelInfos(provider = MEDIA_PROVIDER_ID, catalog: MediaCatalog = resolveCatalog(undefined)): LlmModelInfo[] {
  const toInfo = (entry: MediaCatalogEntry, badge: NonNullable<LlmModelInfo['badge']>, fallback: string): LlmModelInfo => ({
    provider,
    id: entry.id,
    name: entry.name,
    description: entry.note ?? fallback,
    inputModalities: ['text', 'image'],
    badge,
  })
  const imageInfos = catalog.image.filter(entry => entry.available)
    .map(entry => toInfo(entry, IMAGE_GEN_BADGE, 'OpenDesign 图片生成模型'))
  const videoInfos = catalog.video.filter(entry => entry.available)
    .map(entry => toInfo(entry, VIDEO_GEN_BADGE, 'OpenDesign 视频生成模型'))
  return [...imageInfos, ...videoInfos]
}

/**
 * 判断模型 id 归属哪类多模态生成能力。
 * @param modelId - 模型 id。
 * @param catalog - 目录快照(缺省=种子表)。
 */
export function mediaKindOfModel(modelId: string, catalog: MediaCatalog = resolveCatalog(undefined)): 'image' | 'video' | undefined {
  if (catalog.image.some(m => m.id === modelId)) return 'image'
  if (catalog.video.some(m => m.id === modelId)) return 'video'
  return undefined
}

/**
 * OpenDesign 多模态模型适配器。
 */
export class OpenDesignMediaAdapter extends LlmAdapter {
  private readonly deps: MediaAdapterDeps

  constructor(deps: MediaAdapterDeps) {
    super()
    this.deps = deps
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: MEDIA_PROVIDER_NAME }
  }

  /** 生效目录快照(缺省=种子表)。 */
  private catalogSnapshot(): MediaCatalog {
    return this.deps.catalog?.() ?? resolveCatalog(undefined)
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(buildMediaModelInfos(provider, this.catalogSnapshot()))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const info = buildMediaModelInfos(provider, this.catalogSnapshot()).find(item => item.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: info?.name ?? model,
      ...info?.description === undefined ? {} : { description: info.description },
      inputModalities: ['text', 'image'],
      context: { contextWindow: 32768 },
      defaultMaxTokens: 4096,
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = extractLatestUserPrompt(options.messages)
    const catalog = this.catalogSnapshot()
    const kind = mediaKindOfModel(options.model, catalog)
    let text: string

    if (prompt === '') {
      text = '请提供需要生成的画面或视频描述（提示词不能为空）。'
    } else if (kind === 'image') {
      try {
        const aspectRatio = extractAspectRatioHint(prompt)
        const normalized = normalizeInput({
          prompt,
          model: options.model,
          ...aspectRatio === undefined ? {} : { aspectRatio },
        }, catalog)
        const images = await generateImages(normalized, {
          fetch: this.deps.fetch,
          apiKey: this.deps.apiKey,
          baseURL: this.deps.baseURL,
          download: this.deps.download,
        })
        // ★60 号 WP3:先解析目录再落盘——归属不明即抛错并走下方 catch 的可见失败文案,
        // 绝不写共享 /data 后再报成功。
        const resolved = await this.deps.resolveImageDir(options.sessionId)
        if (!resolved.ok) throw new ImageGenError(mediaDirectoryFailureMessage(resolved.reason), 'artifact_dir_unresolved')
        const files = persistImages(images, resolved.directory)
        const lines = files.map((file, index) => `${index + 1}. ${artifactLink(file)}\n   来源：${images[index]?.url ?? ''}`)
        text = `已使用 **${normalized.model}** 生成 ${files.length} 张图片并保存到工作区：\n${lines.join('\n')}`
      } catch (error) {
        text = error instanceof ImageGenError
          ? `图片生成失败（${error.code}）：${error.message}`
          : `图片生成失败：${error instanceof Error ? error.message : String(error)}`
      }
    } else if (kind === 'video') {
      try {
        const aspectRatio = extractAspectRatioHint(prompt)
        const normalized = normalizeVideoInput({
          prompt,
          model: options.model,
          ...aspectRatio === undefined ? {} : { aspectRatio },
        }, catalog)
        const video = await generateVideo(normalized, {
          fetch: this.deps.fetch,
          apiKey: this.deps.apiKey,
          videoEndpoint: this.deps.videoEndpoint,
          download: this.deps.download,
        })
        // ★60 号 WP3:同图片路径——目录无法确定即拒绝落盘并报可见失败。
        const resolved = await this.deps.resolveVideoDir(options.sessionId)
        if (!resolved.ok) throw new ImageGenError(mediaDirectoryFailureMessage(resolved.reason), 'artifact_dir_unresolved')
        const file = persistVideo(video, resolved.directory)
        text = `已使用 **${normalized.model}** 生成视频并保存到工作区：\n1. ${artifactLink(file)}\n   来源：${video.url}`
      } catch (error) {
        text = error instanceof ImageGenError
          ? `视频生成失败（${error.code}）：${error.message}`
          : `视频生成失败：${error instanceof Error ? error.message : String(error)}`
      }
    } else {
      text = `未知多模态模型「${options.model}」，请在模型选择器中切换为图片生成或视频生成模型。`
    }

    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: Math.max(1, Math.ceil(prompt.length / 4)), outputTokens: Math.max(1, Math.ceil(text.length / 4)) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
