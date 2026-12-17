/**
 * @eterna/imagegen Host 半边:OpenDesign 多模态生成插件(文生图 + 视频生成)。
 *
 * 五件事:
 * 1. 向宿主 `ctx.llm` 注册自定义多模态适配器 `opendesign-media`(目录里的图片模型打
 *    「图片生成」标签 + 视频模型打「视频生成」标签),使模型选择器原生可见并
 *    可在文生图/视频生成预设下直接调用;**目录可配置**——真值在
 *    `$DSH_HOME/.eterna/imagegen.catalog.json`(catalog-bridge.ts),设置分区
 *    「多模态生成」可增删改条目与默认模型,保存即生效(适配器每次 listModels 读实时快照,
 *    保存后由本插件主动句柄 `.replace()` 广播 `llm/adapters-updated`);
 * 2. 注册 `image_generate` 与 `video_generate` 两个工具,供普通对话会话或其它预设
 *    按需调用(密钥只经 env `OPENDESIGN_API_KEY` 读取,不落盘/不回传/不打日志;
 *    工具 description 按当前目录生成,变更后重注册);
 * 3. 监听 `agent/created` 与 `agent-preset/selected`:会话处于 `eterna-image-gen` /
 *    `eterna-video-gen` 预设且当前模型不匹配对应多模态能力时,自动切换到默认图片/
 *    视频模型(覆盖用户新建/切换预设以及 SuperAgent worker 委派子代理全路径);
 * 4. 产物落盘到 `<会话真实 cwd>/.eterna/{images,videos}/<时间戳>-<n>.<ext>`——会话 cwd
 *    取自会话持久化 header 的不可变 `cwd`(60 号 WP3);**解析不到就拒绝生成并报错**,
 *    不再回落到进程 cwd(旧行为在多账号部署下会把产物写到所有人共享的 /data)。
 * 5. 经 `ctx.provide('eternaImageGen', ...)` 暴露管理面(目录读写 + 网关发现),
 *    由 access 的守卫路由(`/api/imagegen/state|updateConfig|discover`)调用
 *    ——路由面独占仍归 access(多租户铁律;本包不注册任何 HTTP 路由)。
 */
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  mediaDirectoryFailureMessage,
  resolveMediaDirectory,
  type MediaDirectoryResolution,
  type MediaKind,
  type SessionDirectoryPort,
} from './artifact-dir.ts'
import {
  readCatalogConfig,
  readEffectiveCatalog,
  writeCatalogConfig,
} from './catalog-bridge.ts'
import {
  catalogConfigOf,
  discoverMediaModels,
  mergeDiscoveredCatalog,
  resolveCatalog,
  type MediaCatalog,
  type MediaCatalogConfig,
  type MediaCatalogEntry,
} from './catalog.ts'
import {
  ImageGenError,
  generateImages,
  normalizeInput,
  type DownloadLike,
  type FetchLike,
  type GenerateImageInput,
} from './generate.ts'
import {
  IMAGE_GEN_PRESET_ID,
  MEDIA_PROVIDER_ID,
  VIDEO_GEN_PRESET_ID,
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
  CATALOG_FILE,
  catalogPath,
  readCatalogConfig,
  readEffectiveCatalog,
  resetCatalogCache,
  writeCatalogConfig,
} from './catalog-bridge.ts'
export {
  DEFAULT_CATALOG,
  CatalogError,
  availableEntries,
  catalogConfigOf,
  catalogKindOf,
  discoverMediaModels,
  findCatalogEntry,
  mergeDiscoveredCatalog,
  normalizeCatalogConfig,
  normalizeCatalogEntry,
  resolveCatalog,
  type DiscoveredMediaModel,
  type MediaCatalog,
  type MediaCatalogConfig,
  type MediaCatalogEntry,
  type MediaModelKind,
} from './catalog.ts'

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
  registerAdapter(providers: string[], adapter: LlmAdapter): {
    (): void
    /** 句柄替换:重注册同一路由并广播 `llm/adapters-updated`(配置保存后让目录即时刷新)。 */
    replace?(providers: string[]): void
  }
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

/** 进程内服务只读面 + 管理面(access 守卫路由调用;诊断/可观测亦读这里)。 */
export interface EternaImageGenService {
  readonly providerId: string
  readonly imagePresetId: string
  readonly videoPresetId: string
  readonly defaultImageModel: string
  readonly defaultVideoModel: string
  readonly imageModels: readonly MediaCatalogEntry[]
  readonly videoModels: readonly MediaCatalogEntry[]
  /** 当前生效目录(热读文件桥)。 */
  catalog(): MediaCatalog
  /** 用户配置(文件内容;缺席=未配置)。 */
  catalogConfig(): MediaCatalogConfig | undefined
  /** 整份保存目录(校验+原子落盘+重注册工具与适配器句柄)。 */
  saveCatalog(input: unknown): { readonly ok: true; readonly catalog: MediaCatalog } | { readonly ok: false; readonly message: string }
  /**
   * 从网关拉取目录并入当前配置(新增缺失模型、纠正 kind;保留用户对已有条目的
   * available/name/note 编辑)。`commit=false` 只返回合并预览。
   */
  discoverFromGateway(options?: { readonly commit?: boolean }): Promise<
    | { readonly ok: true; readonly discovered: readonly MediaCatalogEntry[]; readonly catalog: MediaCatalog; readonly committed: boolean }
    | { readonly ok: false; readonly message: string }
  >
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
  /** 生效目录快照(工具 description 与入参校验共用;缺省=种子表)。 */
  readonly catalog?: () => MediaCatalog
  /**
   * ★60 号 WP3:产物目录按**本次调用的会话**解析(60 号 §9.2「直接工具 execute 必须接
   * 当前 ToolRunContext/agent」)。返回解析结果,解析失败即拒绝落盘并回可见错误。
   * 旧形态是固定 `outputRoot`(部署根/process.cwd),多账号下所有产物落同一处。
   */
  readonly resolveOutputDir: (sessionId: string | undefined) => Promise<MediaDirectoryResolution>
}

/** 视频工具依赖面。 */
export interface VideoGenToolDeps {
  readonly apiKey: () => string | undefined
  readonly videoEndpoint: () => string | undefined
  readonly fetch: FetchLike
  readonly download: DownloadLike
  /** 生效目录快照(同 {@link ImageGenToolDeps.catalog})。 */
  readonly catalog?: () => MediaCatalog
  /** 同 {@link ImageGenToolDeps.resolveOutputDir}。 */
  readonly resolveOutputDir: (sessionId: string | undefined) => Promise<MediaDirectoryResolution>
}

/**
 * 从工具的调用上下文里取会话 id(60 号 §9.2「直接工具 execute 必须接当前
 * ToolRunContext/agent」)。宿主形状:`context.agent.session.id` 或 `context.agent.id`;
 * 结构面读取 + 缺席返回 undefined(随后由目录解析拒绝生成,不猜)。
 */
export function toolRunSessionId(context: unknown): string | undefined {
  const root = (context as { readonly agent?: unknown } | null | undefined)?.agent
  const agent = (typeof root === 'object' && root !== null ? root : context) as
    { readonly id?: unknown; readonly session?: { readonly id?: unknown } } | null | undefined
  const viaSession = agent?.session?.id
  if (typeof viaSession === 'string' && viaSession !== '') return viaSession
  return typeof agent?.id === 'string' && agent.id !== '' ? agent.id : undefined
}

/** 会话持久化面的结构子集:只认 `stat`(60 号 §9.2 的会话真实投影)。 */
interface SessionPersistenceFace {
  stat(id: string): Promise<{ readonly header?: { readonly cwd?: string } } | undefined>
}

/**
 * 从会话持久化 header 取会话的不可变 cwd(60 号 §9.2 首选的真相源)。
 *
 * 为什么是它:会话 header 的 `cwd` 是宿主在创建会话时记账的不可变事实,不受 agent 形状
 * 或运行期投影差异影响,重启后仍可读;`agent.options.cwd` 只是内存里的非契约字段。
 *
 * 服务缺席、id 非法或读取失败一律返回 undefined(调用方 fail-closed,不回退 cwd)。
 */
async function sessionDirectoryFromPersistence(ctx: unknown, sessionId: string): Promise<string | undefined> {
  try {
    const service = (ctx as { get?(id: string): unknown } | null | undefined)?.get?.('sessionPersistence')
    const candidate = (typeof service === 'object' && service !== null ? service : undefined) as SessionPersistenceFace | undefined
    if (candidate === undefined || typeof candidate.stat !== 'function') return undefined
    // 必须经 receiver 调用:把方法提取到局部变量再裸调会丢 this(this 含宿主私有状态)。
    const snapshot = await candidate.stat(sessionId)
    const cwd = snapshot?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  } catch {
    return undefined
  }
}

/**
 * 构造 `image_generate` 工具定义。
 * @param deps - 端点、凭据、取用面、产物目录解析。
 */
export function defineImageGenerateTool(deps: ImageGenToolDeps): ToolDefinition {
  const catalog = deps.catalog?.() ?? resolveCatalog(undefined)
  const available = catalog.image.filter(m => m.available)
  return {
    name: IMAGE_GENERATE_TOOL_NAME,
    description:
      '生成图片(文生图/图生图提示词),产物落工作区 .eterna/images 目录。'
      + `可用模型:${available.map(m => `${m.id}(${m.name})`).join('、')};缺省 ${catalog.defaultImageModel}。`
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
    async execute(args, context) {
      const request = args as Record<string, unknown>
      const input: GenerateImageInput = {
        prompt: typeof request['prompt'] === 'string' ? request['prompt'] : '',
        ...typeof request['model'] === 'string' ? { model: request['model'] } : {},
        ...typeof request['n'] === 'number' ? { n: request['n'] } : {},
        ...typeof request['aspectRatio'] === 'string' ? { aspectRatio: request['aspectRatio'] } : {},
      }
      try {
        const normalized = normalizeInput(input, deps.catalog?.() ?? resolveCatalog(undefined))
        // ★60 号 WP3:先定目录再生成——归属不明即拒绝(不写共享目录后再报成功)。
        const resolved = await deps.resolveOutputDir(toolRunSessionId(context))
        if (!resolved.ok) return `图片生成失败(artifact_dir_unresolved):${mediaDirectoryFailureMessage(resolved.reason)}`
        const images = await generateImages(normalized, {
          fetch: deps.fetch,
          apiKey: deps.apiKey,
          baseURL: deps.baseURL,
          download: deps.download,
        })
        const files = persistImages(images, resolved.directory)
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
  const catalog = deps.catalog?.() ?? resolveCatalog(undefined)
  const entries = catalog.video
  return {
    name: VIDEO_GENERATE_TOOL_NAME,
    description:
      '生成短视频(文生视频提示词),产物落工作区 .eterna/videos 目录。'
      + `目录模型:${entries.map(m => `${m.id}(${m.name})`).join('、')};缺省 ${catalog.defaultVideoModel}。`
      + '视频生成端点可在「设置 → 多模态生成」配置(或环境变量 ETERNA_VIDEO_GEN_URL);未配置时会返回明确说明。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频描述:主体、动作、场景、镜头运动、风格' },
        model: { type: 'string', description: `视频模型 id;可选:${entries.map(m => m.id).join(', ')}` },
        duration: { type: 'integer', description: '期望时长(秒),1..30' },
        aspectRatio: { type: 'string', description: '画幅比例,如 16:9 / 9:16 / 1:1' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args, context) {
      const request = args as Record<string, unknown>
      const input: GenerateVideoInput = {
        prompt: typeof request['prompt'] === 'string' ? request['prompt'] : '',
        ...typeof request['model'] === 'string' ? { model: request['model'] } : {},
        ...typeof request['duration'] === 'number' ? { duration: request['duration'] } : {},
        ...typeof request['aspectRatio'] === 'string' ? { aspectRatio: request['aspectRatio'] } : {},
      }
      try {
        const normalized = normalizeVideoInput(input, deps.catalog?.() ?? resolveCatalog(undefined))
        // ★60 号 WP3:先定目录再生成(视频尤甚:生成耗时数分钟,归属不明必须先拒)。
        const resolved = await deps.resolveOutputDir(toolRunSessionId(context))
        if (!resolved.ok) return `视频生成失败(artifact_dir_unresolved):${mediaDirectoryFailureMessage(resolved.reason)}`
        const video = await generateVideo(normalized, {
          fetch: deps.fetch,
          apiKey: deps.apiKey,
          videoEndpoint: deps.videoEndpoint,
          download: deps.download,
        })
        const file = persistVideo(video, resolved.directory)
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

/**
 * 判断某预设是否要求特定多模态模型,并给出需自动对齐的默认路由。
 * @param presetId - 当前预设 id。
 * @param current - 当前模型路由。
 * @param catalog - 生效目录快照(缺省=种子表;默认模型与 kind 判定都从这里取)。
 */
export function requiredMediaRouteForPreset(
  presetId: string | undefined,
  current: { readonly provider?: string; readonly model?: string } | undefined,
  catalog: MediaCatalog = resolveCatalog(undefined),
): { readonly provider: string; readonly model: string } | undefined {
  if (presetId === IMAGE_GEN_PRESET_ID) {
    const alreadyImage = current?.provider === MEDIA_PROVIDER_ID
      && typeof current.model === 'string'
      && mediaKindOfModel(current.model, catalog) === 'image'
    return alreadyImage ? undefined : { provider: MEDIA_PROVIDER_ID, model: catalog.defaultImageModel }
  }
  if (presetId === VIDEO_GEN_PRESET_ID) {
    const alreadyVideo = current?.provider === MEDIA_PROVIDER_ID
      && typeof current.model === 'string'
      && mediaKindOfModel(current.model, catalog) === 'video'
    return alreadyVideo ? undefined : { provider: MEDIA_PROVIDER_ID, model: catalog.defaultVideoModel }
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
      // ★60 号 WP3:不再有 `process.cwd()` 兜底根。显式配置的根只是「无会话工具/独立媒体
      // 会话」的合法来源,且必须是绝对路径;有会话时一律以会话真实目录为准。
      const configuredImageRoot = config.outputRoot
      const configuredVideoRoot = config.videoOutputRoot

      /**
       * 生效目录快照(每次现读文件桥 → 设置保存后无需重启即热生效)。
       * 读失败/文件损坏在 bridge 内回退种子表,这里永不抛。
       */
      const catalogNow = (): MediaCatalog => readEffectiveCatalog()

      /** 视频端点:目录配置优先(设置分区可填),其次插件配置,最后 env。 */
      const videoEndpointNow = (): string | undefined => {
        const configured = readCatalogConfig()?.videoEndpoint
        if (configured !== undefined && configured !== '') return configured
        return videoEndpoint()
      }

      const agentsBySession = new Map<string, AgentFace>()
      /**
       * 会话 → 工作目录(60 号 §9.2 的真相源,按可靠性降序):
       * 1. 会话持久化 header 的不可变 `cwd`——宿主自己记账的创建事实,重启后仍可读;
       * 2. agent/created 时捕获的 live agent 形状(仅内存,且字段非契约);
       * 3. 都没有 → undefined,由 resolveMediaDirectory 拒绝生成。
       *
       * 此前这里(以及旧 resolveSessionDir)在第 3 步回落到 `process.cwd()`——多账号部署下
       * 就是「A 的图落到所有人可读的 /data/.eterna/images」;现已改为 fail-closed。
       */
      const directoryOfSession = async (sessionId: string): Promise<string | undefined> => {
        const persisted = await sessionDirectoryFromPersistence(ctx, sessionId)
        if (persisted !== undefined) return persisted
        const cwd = agentsBySession.get(sessionId)?.options?.cwd
        return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
      }
      const ports: SessionDirectoryPort = { directoryOf: directoryOfSession }
      const resolveMedia = async (sessionId: string | undefined, kind: MediaKind): Promise<MediaDirectoryResolution> =>
        resolveMediaDirectory({ sessionId, kind, ports,
          ...(kind === 'images' ? { configuredRoot: configuredImageRoot } : { configuredRoot: configuredVideoRoot }) })

      // 1. 提供进程内服务(元数据 + 管理面:access 守卫路由调用本面的 catalog 三方法)
      let refreshRuntime = (): void => {}
      const service: EternaImageGenService = {
        providerId: MEDIA_PROVIDER_ID,
        imagePresetId: IMAGE_GEN_PRESET_ID,
        videoPresetId: VIDEO_GEN_PRESET_ID,
        get defaultImageModel() { return catalogNow().defaultImageModel },
        get defaultVideoModel() { return catalogNow().defaultVideoModel },
        get imageModels() { return catalogNow().image },
        get videoModels() { return catalogNow().video },
        catalog: catalogNow,
        catalogConfig: readCatalogConfig,
        saveCatalog(input: unknown) {
          try {
            const catalog = writeCatalogConfig(input)
            refreshRuntime()
            return { ok: true as const, catalog }
          } catch (error) {
            return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
          }
        },
        async discoverFromGateway(options) {
          const key = apiKey()
          if (key === undefined || key === '') {
            return { ok: false as const, message: '缺少 OPENDESIGN_API_KEY,无法读取网关模型目录' }
          }
          try {
            // /v1/models 只认 Bearer GET(2026-11-30 实测);FetchLike 是 POST-only 结构面,
            // 故发现动作直用全局 fetch(与生成路径共用同一个网关 key)。
            const response = await globalThis.fetch(`${baseURL.replace(/\/+$/, '')}/v1/models`, {
              headers: { ...attributionHeaders(), Authorization: `Bearer ${key}` },
            })
            if (!response.ok) return { ok: false as const, message: `网关模型目录 HTTP ${response.status}` }
            const payload: unknown = await response.json()
            const discovered = discoverMediaModels(payload)
            if (discovered.length === 0) return { ok: false as const, message: '网关目录中没有图片/视频生成模型' }
            const current = catalogNow()
            const known = new Set([...current.image, ...current.video].map(entry => entry.id))
            const addedEntries: MediaCatalogEntry[] = []
            for (const item of discovered) {
              if (known.has(item.id)) continue
              addedEntries.push({ id: item.id, name: item.id, kind: item.kind, available: true })
            }
            const merged = mergeDiscoveredCatalog(current, discovered)
            if (options?.commit === true) {
              const existingEndpoint = readCatalogConfig()?.videoEndpoint
              const saved = writeCatalogConfig(catalogConfigOf(merged,
                existingEndpoint === undefined ? {} : { videoEndpoint: existingEndpoint }))
              refreshRuntime()
              return { ok: true as const, discovered: addedEntries, catalog: saved, committed: true }
            }
            return { ok: true as const, discovered: addedEntries, catalog: merged, committed: false }
          } catch (error) {
            return { ok: false as const, message: `读取网关模型目录失败:${error instanceof Error ? error.message : String(error)}` }
          }
        },
      }
      if (typeof ctx.provide === 'function') {
        try {
          const dispose = ctx.provide('eternaImageGen', service)
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          ctx.logger?.warn('eterna-imagegen: 服务注册失败', error)
        }
      }

      // 2. 注册多模态 LlmAdapter(opendesign-media:目录里的图片/视频模型)
      let adapterHandle: { replace?(providers: string[]): void } | undefined
      if (ctx.llm !== undefined && typeof ctx.llm.registerAdapter === 'function') {
        const adapter = new OpenDesignMediaAdapter({
          baseURL,
          apiKey,
          videoEndpoint: videoEndpointNow,
          fetch: fetchImpl,
          download: downloadImpl,
          catalog: catalogNow,
          resolveImageDir: sessionId => resolveMedia(sessionId, 'images'),
          resolveVideoDir: sessionId => resolveMedia(sessionId, 'videos'),
        })
        try {
          const handle = ctx.llm.registerAdapter([MEDIA_PROVIDER_ID], adapter)
          adapterHandle = handle
          disposers.push(() => { handle() })
        } catch (error) {
          ctx.logger?.warn('eterna-imagegen: 多模态 LlmAdapter 注册失败', error)
        }
      } else {
        ctx.logger?.warn('eterna-imagegen: 宿主无 llm 服务,多模态模型适配器未注册')
      }

      // 2.5 不在「设置 → 模型」登记可配置供应商:该页对未知命名空间只渲染提示且
      //     禁用 Apply(ProviderEditor layout='unknown'),且它写入的凭据引用是
      //     `OPENDESIGN_MEDIA_API_KEY`,与本插件实际读取的 env OPENDESIGN_API_KEY
      //     不一致——登记会制造「填了 key 却不生效」的假象。目录编辑的唯一入口是
      //     「设置 → 多模态生成」分区,这里不设假入口。

      // 3. 注册工具面(image_generate + video_generate)。description 按当前目录生成:
      //    保存目录后重注册(旧定义 dispose 后再 register),模型清单不陈旧。
      let disposeTools: (() => void)[] = []
      const mountTools = (): void => {
        for (const dispose of disposeTools) {
          try { dispose() } catch { /* 尽力而为 */ }
        }
        disposeTools = []
        if (ctx.tools === undefined || typeof ctx.tools.register !== 'function') return
        disposeTools.push(ctx.tools.register(defineImageGenerateTool({
          baseURL,
          apiKey,
          fetch: fetchImpl,
          download: downloadImpl,
          catalog: catalogNow,
          resolveOutputDir: sessionId => resolveMedia(sessionId, 'images'),
        })))
        disposeTools.push(ctx.tools.register(defineVideoGenerateTool({
          apiKey,
          videoEndpoint: videoEndpointNow,
          fetch: fetchImpl,
          download: downloadImpl,
          catalog: catalogNow,
          resolveOutputDir: sessionId => resolveMedia(sessionId, 'videos'),
        })))
      }
      if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
        mountTools()
      } else {
        ctx.logger?.warn('eterna-imagegen: 宿主无 tools 服务,生成工具未注册')
      }

      // 保存目录后的运行态刷新:重挂工具 + 适配器句柄 replace(广播 llm/adapters-updated,
      // 模型选择器与目录缓存即时跟随;没有 replace 的宿主(旧版/测试假体)静默跳过)。
      refreshRuntime = (): void => {
        mountTools()
        try { adapterHandle?.replace?.([MEDIA_PROVIDER_ID]) } catch { /* 广播失败不阻断保存 */ }
      }

      // 4. 预设自动对齐模型:进入文生图/视频生成预设时自动切到匹配的默认多模态模型
      //    (必须经 queueMicrotask 调度,避免在 session commit 回调内嵌套 append)。
      const alignModel = (agent: AgentFace, presetId: string | undefined): void => {
        if (typeof agent.model?.select !== 'function') return
        const current = typeof agent.model.current === 'function' ? agent.model.current() : undefined
        const target = requiredMediaRouteForPreset(presetId, current, catalogNow())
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
        for (const dispose of disposeTools.reverse()) {
          try {
            dispose()
          } catch { /* 卸载尽力而为 */ }
        }
        disposeTools = []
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
