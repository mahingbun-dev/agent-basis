/**
 * @eterna/imagegen Host 半边:OpenDesign 多模态生成插件(文生图 + 视频生成)。
 *
 * 四件事:
 * 1. 向宿主 `ctx.llm` 注册自定义多模态适配器 `opendesign-media`(9 个图片模型打
 *    「图片生成」标签 + 3 个视频模型打「视频生成」标签),使模型选择器原生可见并
 *    可在文生图/视频生成预设下直接调用;
 * 2. 注册 `image_generate` 与 `video_generate` 两个工具,供普通对话会话或其它预设
 *    按需调用(密钥只经 env `OPENDESIGN_API_KEY` 读取,不落盘/不回传/不打日志);
 * 3. 监听 `agent/created` 与 `agent-preset/selected`:会话处于 `eterna-image-gen` /
 *    `eterna-video-gen` 预设且当前模型不匹配对应多模态能力时,自动切换到默认图片/
 *    视频模型(覆盖用户新建/切换预设以及 SuperAgent worker 委派子代理全路径);
 * 4. 产物落盘到 `<会话 cwd 或进程 cwd>/.eterna/{images,videos}/<时间戳>-<n>.<ext>`,
 *    通过 `ctx.provide('eternaImageGen', ...)` 暴露元数据只读面。
 */
import { join } from 'node:path'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_IMAGE_MODEL,
  IMAGE_MODELS,
  ImageGenError,
  generateImages,
  normalizeInput,
  type DownloadLike,
  type FetchLike,
  type GenerateImageInput,
} from './generate.ts'
import {
  DEFAULT_VIDEO_MODEL,
  IMAGE_GEN_PRESET_ID,
  MEDIA_PROVIDER_ID,
  VIDEO_GEN_PRESET_ID,
  VIDEO_MODELS,
  generateVideo,
  normalizeVideoInput,
  type GenerateVideoInput,
} from './media.ts'
import {
  OpenDesignMediaAdapter,
  artifactLink,
  mediaKindOfModel,
  persistImages,
  persistVideo,
} from './adapter.ts'

export {
  DEFAULT_IMAGE_MODEL,
  IMAGE_MODELS,
  ImageGenError,
  buildRequestBody,
  extractUrls,
  generateImages,
  normalizeInput,
  type DownloadLike,
  type FetchLike,
  type GenerateDeps,
  type GeneratedImage,
  type GenerateImageInput,
  type ImageModelEntry,
} from './generate.ts'
export {
  DEFAULT_VIDEO_MODEL,
  IMAGE_GEN_BADGE,
  IMAGE_GEN_PRESET_ID,
  MEDIA_PROVIDER_ID,
  MEDIA_PROVIDER_NAME,
  VIDEO_GEN_BADGE,
  VIDEO_GEN_PRESET_ID,
  VIDEO_MODELS,
  buildVideoRequestBody,
  extractVideoUrl,
  generateVideo,
  normalizeVideoInput,
  type GenerateVideoDeps,
  type GenerateVideoInput,
  type GeneratedVideo,
  type VideoModelEntry,
} from './media.ts'
export {
  OpenDesignMediaAdapter,
  artifactLink,
  buildMediaModelInfos,
  extractLatestUserPrompt,
  imageExtensionOf,
  mediaKindOfModel,
  persistImages,
  persistVideo,
  videoExtensionOf,
  type MediaAdapterDeps,
} from './adapter.ts'

/** 网关地址(与 llm-pi-ai 承载行 opendesign 路由同一 host)。 */
export const DEFAULT_BASE_URL = 'https://amr-link.open-design.ai'

/** 文生图工具名。 */
export const IMAGE_GENERATE_TOOL_NAME = 'image_generate'

/** 视频生成工具名。 */
export const VIDEO_GENERATE_TOOL_NAME = 'video_generate'

/** 插件配置(全部可选;部署侧经 cordis.patch.yml 覆写)。 */
export interface ImageGenPluginConfig {
  /** 网关根地址(不含 /v1)。 */
  readonly baseURL?: string
  /** 密钥读取面;缺省读 process.env.OPENDESIGN_API_KEY。 */
  readonly apiKey?: () => string | undefined
  /** 兼容视频生成接口地址;缺省读 process.env.ETERNA_VIDEO_GEN_URL。 */
  readonly videoEndpoint?: string | (() => string | undefined)
  /** 取用面注入(测试用);缺省用全局 fetch。 */
  readonly fetch?: FetchLike
  /** 下载取用面注入(测试用);缺省用全局 fetch。 */
  readonly download?: DownloadLike
  /** 图片产物默认根目录;缺省 <cwd>/.eterna/images。 */
  readonly outputRoot?: string
  /** 视频产物默认根目录;缺省 <cwd>/.eterna/videos。 */
  readonly videoOutputRoot?: string
}

interface AgentModelFace {
  current?(): { readonly provider?: string; readonly model?: string } | undefined
  select?(selection: { readonly provider: string; readonly model: string }): unknown
}

interface AgentFace {
  readonly id?: string
  readonly session?: { readonly id?: string }
  readonly options?: { readonly cwd?: string; readonly agentPreset?: string }
  readonly model?: AgentModelFace
  readonly ctx?: unknown
}

interface PresetsFace {
  presetForSession?(session: unknown): string | null
  composedPreset?(ctx: unknown): string | undefined
}

interface LlmFace {
  registerAdapter(providers: string[], adapter: LlmAdapter): () => void
}

/** 宿主上下文结构子集(cordis 4.1.0)。 */
export interface ImageGenContextLike {
  readonly tools?: { register(definition: ToolDefinition): () => void }
  readonly llm?: LlmFace
  readonly agentPresets?: PresetsFace
  readonly logger?: { warn(...args: unknown[]): void; error(...args: unknown[]): void }
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  provide?(name: string, value: unknown): (() => void) | undefined
}

/** 进程内服务只读面(供诊断与可观测读取)。 */
export interface EternaImageGenService {
  readonly providerId: string
  readonly imagePresetId: string
  readonly videoPresetId: string
  readonly defaultImageModel: string
  readonly defaultVideoModel: string
  readonly imageModels: typeof IMAGE_MODELS
  readonly videoModels: typeof VIDEO_MODELS
}

/** 真实取用面(生成用 POST)。 */
function defaultFetch(): FetchLike {
  return (input, init) => globalThis.fetch(input, init)
}

/** 默认下载面。 */
function defaultDownload(url: string) {
  return globalThis.fetch(url)
}

/** 图片工具依赖面。 */
export interface ImageGenToolDeps {
  readonly baseURL: string
  readonly apiKey: () => string | undefined
  readonly fetch: FetchLike
  readonly download: DownloadLike
  readonly outputRoot: string
}

/** 视频工具依赖面。 */
export interface VideoGenToolDeps {
  readonly apiKey: () => string | undefined
  readonly videoEndpoint: () => string | undefined
  readonly fetch: FetchLike
  readonly download: DownloadLike
  readonly outputRoot: string
}

/**
 * 构造 `image_generate` 工具定义。
 * @param deps - 端点、凭据、取用面、产物目录。
 */
export function defineImageGenerateTool(deps: ImageGenToolDeps): ToolDefinition {
  const available = IMAGE_MODELS.filter(m => m.available)
  return {
    name: IMAGE_GENERATE_TOOL_NAME,
    description:
      '生成图片(文生图/图生图提示词),产物落工作区 .eterna/images 目录。'
      + `可用模型:${available.map(m => `${m.id}(${m.name})`).join('、')};缺省 ${DEFAULT_IMAGE_MODEL}。`
      + 'prompt 写清主体、风格、构图、光线;需要特定宽高比时给 aspectRatio(如 16:9)。'
      + 'n 缺省 1(网关对多张并发易限流,最多 4)。密钥沿用 OPENDESIGN_API_KEY,无须在参数里传。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述:主体、风格、构图、光线、色调' },
        model: { type: 'string', description: `图片模型 id;可用:${available.map(m => m.id).join(', ')}` },
        n: { type: 'integer', description: '生成张数,1..4,缺省 1' },
        aspectRatio: { type: 'string', description: '宽高比,如 16:9 / 1:1 / 9:16(网关按上游能力解释)' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args) {
      const request = args as Record<string, unknown>
      const input: GenerateImageInput = {
        prompt: typeof request['prompt'] === 'string' ? request['prompt'] : '',
        ...typeof request['model'] === 'string' ? { model: request['model'] } : {},
        ...typeof request['n'] === 'number' ? { n: request['n'] } : {},
        ...typeof request['aspectRatio'] === 'string' ? { aspectRatio: request['aspectRatio'] } : {},
      }
      try {
        const normalized = normalizeInput(input)
        const images = await generateImages(normalized, {
          fetch: deps.fetch,
          apiKey: deps.apiKey,
          baseURL: deps.baseURL,
          download: deps.download,
        })
        const files = persistImages(images, deps.outputRoot)
        const lines = files.map((file, index) => `${index + 1}. ${artifactLink(file)}\n   来源: ${images[index]?.url ?? ''}`)
        return `已用 ${normalized.model} 生成 ${files.length} 张图片:\n${lines.join('\n')}`
      } catch (error) {
        if (error instanceof ImageGenError) return `图片生成失败(${error.code}):${error.message}`
        return `图片生成失败:${error instanceof Error ? error.message : String(error)}`
      }
    },
  }
}

/**
 * 构造 `video_generate` 工具定义。
 * @param deps - 端点、凭据、取用面、产物目录。
 */
export function defineVideoGenerateTool(deps: VideoGenToolDeps): ToolDefinition {
  return {
    name: VIDEO_GENERATE_TOOL_NAME,
    description:
      '生成短视频(文生视频提示词),产物落工作区 .eterna/videos 目录。'
      + `目录模型:${VIDEO_MODELS.map(m => `${m.id}(${m.name})`).join('、')};缺省 ${DEFAULT_VIDEO_MODEL}。`
      + '需在环境配置 ETERNA_VIDEO_GEN_URL 兼容端点;未配置时会返回明确说明。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频描述:主体、动作、场景、镜头运动、风格' },
        model: { type: 'string', description: `视频模型 id;可选:${VIDEO_MODELS.map(m => m.id).join(', ')}` },
        duration: { type: 'integer', description: '期望时长(秒),1..30' },
        aspectRatio: { type: 'string', description: '画幅比例,如 16:9 / 9:16 / 1:1' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args) {
      const request = args as Record<string, unknown>
      const input: GenerateVideoInput = {
        prompt: typeof request['prompt'] === 'string' ? request['prompt'] : '',
        ...typeof request['model'] === 'string' ? { model: request['model'] } : {},
        ...typeof request['duration'] === 'number' ? { duration: request['duration'] } : {},
        ...typeof request['aspectRatio'] === 'string' ? { aspectRatio: request['aspectRatio'] } : {},
      }
      try {
        const normalized = normalizeVideoInput(input)
        const video = await generateVideo(normalized, {
          fetch: deps.fetch,
          apiKey: deps.apiKey,
          videoEndpoint: deps.videoEndpoint,
          download: deps.download,
        })
        const file = persistVideo(video, deps.outputRoot)
        return `已用 ${normalized.model} 生成视频:\n1. ${artifactLink(file)}\n   来源: ${video.url}`
      } catch (error) {
        if (error instanceof ImageGenError) return `视频生成失败(${error.code}):${error.message}`
        return `视频生成失败:${error instanceof Error ? error.message : String(error)}`
      }
    },
  }
}

/** 识别 agent 当前生效的预设 id(优先实时组合面,回退会话投影与创建选项)。 */
function resolvePresetOfAgent(presets: PresetsFace | undefined, agent: AgentFace): string | undefined {
  if (presets !== undefined) {
    if (agent.ctx !== undefined && typeof presets.composedPreset === 'function') {
      try {
        const composed = presets.composedPreset(agent.ctx)
        if (typeof composed === 'string' && composed !== '') return composed
      } catch { /* ignore */ }
    }
    if (agent.session !== undefined && typeof presets.presetForSession === 'function') {
      try {
        const projected = presets.presetForSession(agent.session)
        if (typeof projected === 'string' && projected !== '') return projected
      } catch { /* ignore */ }
    }
  }
  return typeof agent.options?.agentPreset === 'string' ? agent.options.agentPreset : undefined
}

/** 判断某预设是否要求特定多模态模型,并给出需自动对齐的默认路由。 */
export function requiredMediaRouteForPreset(
  presetId: string | undefined,
  current: { readonly provider?: string; readonly model?: string } | undefined,
): { readonly provider: string; readonly model: string } | undefined {
  if (presetId === IMAGE_GEN_PRESET_ID) {
    const alreadyImage = current?.provider === MEDIA_PROVIDER_ID
      && typeof current.model === 'string'
      && mediaKindOfModel(current.model) === 'image'
    return alreadyImage ? undefined : { provider: MEDIA_PROVIDER_ID, model: DEFAULT_IMAGE_MODEL }
  }
  if (presetId === VIDEO_GEN_PRESET_ID) {
    const alreadyVideo = current?.provider === MEDIA_PROVIDER_ID
      && typeof current.model === 'string'
      && mediaKindOfModel(current.model) === 'video'
    return alreadyVideo ? undefined : { provider: MEDIA_PROVIDER_ID, model: DEFAULT_VIDEO_MODEL }
  }
  return undefined
}

/**
 * 插件工厂(bundle loader 取 default export 实例;apply 返回总 disposer)。
 * @param config - 部署侧覆写;全部可选。
 */
export function defineImageGenPlugin(config: ImageGenPluginConfig = {}) {
  return {
    name: 'eterna-imagegen',
    inject: {
      llm: { required: false },
      tools: { required: false },
      agentPresets: { required: false },
    },
    apply(ctx: ImageGenContextLike): () => void {
      const disposers: (() => void)[] = []
      const baseURL = config.baseURL ?? DEFAULT_BASE_URL
      const apiKey = config.apiKey ?? (() => process.env['OPENDESIGN_API_KEY'])
      const videoEndpoint = typeof config.videoEndpoint === 'function'
        ? config.videoEndpoint
        : typeof config.videoEndpoint === 'string'
          ? () => config.videoEndpoint as string
          : () => process.env['ETERNA_VIDEO_GEN_URL']
      const fetchImpl = config.fetch ?? defaultFetch()
      const downloadImpl: DownloadLike = config.download ?? (url => defaultDownload(url))
      const defaultImageRoot = config.outputRoot ?? join(process.cwd(), '.eterna', 'images')
      const defaultVideoRoot = config.videoOutputRoot ?? join(process.cwd(), '.eterna', 'videos')

      const agentsBySession = new Map<string, AgentFace>()
      const resolveSessionDir = (sessionId: string | undefined, sub: 'images' | 'videos', fallback: string): string => {
        const cwd = sessionId === undefined ? undefined : agentsBySession.get(sessionId)?.options?.cwd
        return typeof cwd === 'string' && cwd !== '' ? join(cwd, '.eterna', sub) : fallback
      }

      // 1. 提供进程内元数据服务
      const service: EternaImageGenService = {
        providerId: MEDIA_PROVIDER_ID,
        imagePresetId: IMAGE_GEN_PRESET_ID,
        videoPresetId: VIDEO_GEN_PRESET_ID,
        defaultImageModel: DEFAULT_IMAGE_MODEL,
        defaultVideoModel: DEFAULT_VIDEO_MODEL,
        imageModels: IMAGE_MODELS,
        videoModels: VIDEO_MODELS,
      }
      if (typeof ctx.provide === 'function') {
        try {
          const dispose = ctx.provide('eternaImageGen', service)
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          ctx.logger?.warn('eterna-imagegen: 服务注册失败', error)
        }
      }

      // 2. 注册多模态 LlmAdapter(opendesign-media:9 图片模型 + 3 视频模型)
      if (ctx.llm !== undefined && typeof ctx.llm.registerAdapter === 'function') {
        const adapter = new OpenDesignMediaAdapter({
          baseURL,
          apiKey,
          videoEndpoint,
          fetch: fetchImpl,
          download: downloadImpl,
          resolveImageDir: sessionId => resolveSessionDir(sessionId, 'images', defaultImageRoot),
          resolveVideoDir: sessionId => resolveSessionDir(sessionId, 'videos', defaultVideoRoot),
        })
        try {
          disposers.push(ctx.llm.registerAdapter([MEDIA_PROVIDER_ID], adapter))
        } catch (error) {
          ctx.logger?.warn('eterna-imagegen: 多模态 LlmAdapter 注册失败', error)
        }
      } else {
        ctx.logger?.warn('eterna-imagegen: 宿主无 llm 服务,多模态模型适配器未注册')
      }

      // 3. 注册工具面(image_generate + video_generate)
      if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
        disposers.push(ctx.tools.register(defineImageGenerateTool({
          baseURL,
          apiKey,
          fetch: fetchImpl,
          download: downloadImpl,
          outputRoot: defaultImageRoot,
        })))
        disposers.push(ctx.tools.register(defineVideoGenerateTool({
          apiKey,
          videoEndpoint,
          fetch: fetchImpl,
          download: downloadImpl,
          outputRoot: defaultVideoRoot,
        })))
      } else {
        ctx.logger?.warn('eterna-imagegen: 宿主无 tools 服务,生成工具未注册')
      }

      // 4. 预设自动对齐模型:进入文生图/视频生成预设时自动切到匹配的默认多模态模型
      //    (必须经 queueMicrotask 调度,避免在 session commit 回调内嵌套 append)。
      const alignModel = (agent: AgentFace, presetId: string | undefined): void => {
        if (typeof agent.model?.select !== 'function') return
        const current = typeof agent.model.current === 'function' ? agent.model.current() : undefined
        const target = requiredMediaRouteForPreset(presetId, current)
        if (target === undefined) return
        queueMicrotask(() => {
          try {
            const result = agent.model?.select?.(target)
            if (result !== null && typeof result === 'object' && 'catch' in result && typeof result.catch === 'function') {
              void (result as Promise<unknown>).catch(() => { /* 对齐失败不阻断会话 */ })
            }
          } catch { /* 对齐失败不阻断会话 */ }
        })
      }

      if (typeof ctx.on === 'function') {
        const offCreated = ctx.on('agent/created', (...args: unknown[]) => {
          const first = args[0]
          if (typeof first !== 'object' || first === null) return
          const wrapped = (first as { readonly agent?: unknown }).agent
          const agent = (typeof wrapped === 'object' && wrapped !== null ? wrapped : first) as AgentFace
          const sessionId = agent.session?.id ?? agent.id
          if (typeof sessionId === 'string' && sessionId !== '') agentsBySession.set(sessionId, agent)
          alignModel(agent, resolvePresetOfAgent(ctx.agentPresets, agent))
        })
        if (typeof offCreated === 'function') disposers.push(offCreated)

        const offSelected = ctx.on('agent-preset/selected', (...args: unknown[]) => {
          const sessionId = typeof args[0] === 'string' ? args[0] : undefined
          const presetId = typeof args[1] === 'string' ? args[1] : undefined
          if (sessionId === undefined || presetId === undefined) return
          const agent = agentsBySession.get(sessionId)
          if (agent !== undefined) alignModel(agent, presetId)
        })
        if (typeof offSelected === 'function') disposers.push(offSelected)
      }

      return () => {
        agentsBySession.clear()
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch { /* 卸载尽力而为 */ }
        }
      }
    },
  }
}

export default defineImageGenPlugin()
