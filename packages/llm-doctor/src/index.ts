/**
 * @eterna/llm-doctor Host 半边:LLM 承载行(llm-pi-ai)的体检哨兵——
 * ①协议↔baseURL 自动适配:监听 `loader/volatile-update`,对每条 provider 路由
 *   做端点路径探测(GET,404=不存在/其余=存在,零凭据零模型调用,src/doctor.ts),
 *   当前路径 404 且候选路径存在时经官方 configEditor 改写 baseURL 并写回 patch
 *   (Loader 热生效,设置页经 settings/document-updated 推送自动刷新显示修正值);
 * ②逐模型连通性测试:SRC 端点 llmDoctor/probe 按协议真发一次极小补全(与 agent
 *   会话同 wire 路径),返回延迟与回复预览/错误原文。
 * ③逐能力路径探活(36 号 K4.2;29 §3 doctor 行):SRC 端点 llmDoctor/probe-capability
 *   对矩阵路径发最小验证请求(generic=MIMO/deepseek/glm/Tavily 各形态见
 *   src/capability-probe.ts 头注),borrow 路径探活出借方=整条借用链(29 §2.4);
 *   结论结构化输出供 toolkit 矩阵 UI 消费(29 §6);不自动触发(触发时机=O-11 未拍板)。
 *
 * 触发时机:boot 后延迟首检(不拖启动)+ 每次 volatile-update 防抖复检;改写本身
 * 触发的后续 volatile-update 复检时当前路径已存在 → 无动作,天然幂等(另有
 * in-flight 守卫)。
 *
 * 装载形态:@eterna/panel 同款——package.json 声明 dsh.client(platform: web),
 * 同一 Loader 行两面(Host 半边 exports '.',浏览器半边 './client');挂载行
 * `- id: eterna-llm-doctor, name: '@eterna/llm-doctor'`(insert 语义)。
 *
 * 网关纪律(对齐 packages/prompt-studio/src/index.ts 文件头):TypertRemoteService
 * 基类构造即向 ctx 注册服务(SRC 扫描 reflect.props 里带 typertRemote 绑定的服务,
 * 无需显式 provide);SRC 参数绑定按运行时形参名,端点方法一律单参数 `input`;
 * 类状态全公开(#private 在网关 receiver shadow 上读取即抛)。
 */
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
// 仅在类型层引入 Loader 的 `loader/volatile-update` 事件增强(cordis 4.1.0 起 Events 键强类型化)。
import type {} from '@deepseek-ai/cordis-plugin-loader'
import {
  normalizeConfig, pingModel,
  type AutoFixRecord, type FetchLike, type PingResult, type ProviderRouteConfig, type RouteHealth,
} from './doctor.ts'
import { probeCapability } from './capability-probe.ts'
import type {
  CapabilityProbeInput, CapabilityProbePath, CapabilityProbeResult,
} from './capability-probe.ts'

// K4.2 纯判定层重导出(toolkit 矩阵 UI / 部署脚本消费面;36 号 §4 K4.2)。
export { probeCapability, joinEndpoint } from './capability-probe.ts'
export type {
  CapabilityProbeDeps, CapabilityProbeInput, CapabilityProbePath,
  CapabilityProbeRequestShape, CapabilityProbeResult, CapabilityProbeVerdict, GlmStreamBackflowFinding,
} from './capability-probe.ts'

/** Typert 服务名(RPC namespace)。 */
export const LLM_DOCTOR_SERVICE_ID = 'llmDoctor'

/** 看护的承载行 id(pi-ai 命名空间,客户端 layoutOf 按 entry id 匹配)。 */
export const PI_AI_ENTRY_ID = 'llm-pi-ai'

/** 全部端点字符串(客户端照此调用)。 */
export const ENDPOINTS = {
  health: `${LLM_DOCTOR_SERVICE_ID}/health`,
  probe: `${LLM_DOCTOR_SERVICE_ID}/probe`,
  probeCapability: `${LLM_DOCTOR_SERVICE_ID}/probe-capability`,
} as const

/** configEditor 消费面(结构子集;测试注入同构假体)。 */
export interface ConfigEditorFace {
  entries(): { options: { id: string } }[]
  configuration(): unknown
  edit(
    entry: { options: { id: string } },
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

/** 插件上下文消费面(cordis 4.1.0 起 `on` 按 Events 键强类型化,结构子集直接取自 Context)。 */
export type DoctorContextLike = Pick<Context, 'get' | 'on'>

/** 单路由快照(health 返回;含模型目录供 UI 渲染测试行)。 */
export interface DoctorRouteSnapshot {
  readonly provider: string
  readonly displayName: string | undefined
  readonly api: string | undefined
  readonly baseURL: string | undefined
  readonly models: readonly string[]
}

/** health 端点返回(全公开字段,网关 shadow 纪律)。 */
export interface DoctorHealthReport {
  readonly watchedEntryId: string
  readonly checkedAt: string
  readonly health: readonly RouteHealth[]
  /** 承载行路由快照(provider→模型目录),供 UI 渲染逐模型测试行。 */
  readonly routes: readonly DoctorRouteSnapshot[]
  /** 本进程内已发生的自动适配(最近一次写回)。 */
  readonly lastAutoFix: readonly AutoFixRecord[]
  /** 最近一次体检/写回的错误(如有)。 */
  readonly lastError: string | undefined
}

/** probe 端点入参。 */
export interface ProbeInput {
  /** provider 路由 key(config.providers 的键,如 deepseek/mimo/glm)。 */
  readonly provider?: string
  /** 模型 id(wire model id)。 */
  readonly model?: string
}

/** probe-capability 端点入参(K4.2 逐能力探活;path=toolkit 矩阵路径,结构子集直传)。 */
export interface ProbeCapabilityEndpointInput {
  /** 矩阵路径(toolkit RouteDecision 的结构子集;capability-probe.ts CapabilityProbePath)。 */
  readonly path?: CapabilityProbePath
  /** generic 兜底承载路由键(缺省 'generic')。 */
  readonly genericRouteKey?: string
  /** Tavily 兜底配置(兜底路径验证其配置;29 §3)。 */
  readonly tavily?: { readonly apiKeyEnv?: string }
}

/** 手工施加 @Remote 装饰器(对齐 packages/prompt-studio/src/index.ts 同款函数)。 */
function applyRemoteMarker(prototype: object, method: string, name: string): void {
  const initializers: Array<() => void> = []
  const context = {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    access: { has: () => true, get: (target: object) => Reflect.get(target, method) as unknown },
    addInitializer: (fn: () => void) => { initializers.push(fn) },
  }
  const decorator = Remote(name) as (method: unknown, context: unknown) => void
  decorator(Reflect.get(prototype, method) as unknown, context)
  const receiver = Object.create(prototype) as object
  for (const initialize of initializers) initialize.call(receiver)
}

/** 读取 configuration() 的行清单(防御形状:数组或 {entries})。 */
function readRows(configEditor: ConfigEditorFace): { entry: { options: { id: string } }; override: Record<string, unknown> }[] {
  const raw: unknown = configEditor.configuration()
  const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown[] } | null)?.entries ?? []
  const out: { entry: { options: { id: string } }; override: Record<string, unknown> }[] = []
  for (const item of list) {
    const row = item as { entry?: { options?: { id?: string } }; override?: Record<string, unknown> }
    const id = row.entry?.options?.id
    if (typeof id === 'string') out.push({ entry: { options: { id } }, override: row.override ?? {} })
  }
  return out
}

/** 从承载行 override 提取 provider→模型目录快照(health 与复检共用)。 */
function routesFromOverride(override: Record<string, unknown>): DoctorRouteSnapshot[] {
  const providers = (override as { providers?: Record<string, ProviderRouteConfig> }).providers ?? {}
  return Object.entries(providers).map(([provider, route]) => ({
    provider,
    displayName: route.displayName,
    api: route.api,
    baseURL: route.baseURL,
    models: (route.models ?? []).map(entry => entry.id),
  }))
}

/**
 * 按当前配置同步重建路由目录快照;承载行缺席返回空表,配置不可读返回 undefined。
 * health 端点每次都调用它:设置页保存模型清单后 volatile-update 复检有 400ms
 * 防抖,而浏览器展开「测试」面板时读到的必须是刚保存的模型清单。
 */
function snapshotRoutes(configEditor: ConfigEditorFace): DoctorRouteSnapshot[] | undefined {
  try {
    const row = readRows(configEditor).find(candidate => candidate.entry.options.id === PI_AI_ENTRY_ID)
    return row === undefined ? [] : routesFromOverride(row.override)
  } catch {
    return undefined
  }
}

/** 凭据服务消费面(结构子集:credentials.resolve(ref)→{value};测试注入同构假体)。 */
export interface CredentialsFace {
  resolve(ref: string): Promise<{ readonly value?: unknown } | undefined>
}

/** 安全解析 credentials 服务(缺席/未就绪时 undefined,不炸宿主)。 */
function resolveCredentials(ctx: DoctorContextLike): CredentialsFace | undefined {
  try {
    const service = ctx.get('credentials') as CredentialsFace | undefined
    if (service !== undefined && typeof service.resolve === 'function') return service
    return undefined
  } catch {
    return undefined
  }
}

/** 安全解析 configEditor 服务(缺席/未就绪时 undefined,不炸宿主)。 */
function resolveConfigEditor(ctx: DoctorContextLike): ConfigEditorFace | undefined {
  try {
    const service = ctx.get('configEditor') as ConfigEditorFace | undefined
    if (service !== undefined && typeof service.edit === 'function') return service
    return undefined
  } catch {
    return undefined
  }
}

/** LlmDoctor 网关(SRC 端点宿主)。状态全公开:见文件头网关纪律。 */
export class LlmDoctorGateway extends TypertRemoteService {
  readonly watchedEntryId = PI_AI_ENTRY_ID
  checkedAt: string = ''
  health: readonly RouteHealth[] = []
  routes: readonly DoctorRouteSnapshot[] = []
  lastAutoFix: readonly AutoFixRecord[] = []
  lastError: string | undefined
  /** 测试注入口:生产为全局 fetch。 */
  fetchImpl: FetchLike = globalThis.fetch
  /** 测试注入口:apiKey 解析(生产按 apiKeyEnv 读 process.env;credentials 服务优先,见 {@link apiKeyFor})。 */
  resolveApiKey: (apiKeyEnv: string | undefined) => string | undefined = env =>
    (env === undefined || env === '' ? undefined : process.env[env])

  // SRC shadow 纪律(对齐 prompt-studio 头注):状态全公开——#private 在网关
  // receiver shadow 上读取即抛 "Cannot read private member"(probeModel 实测踩中)。
  readonly doctorCtx: DoctorContextLike
  checking: boolean = false
  /** 进行中的体检轮次:health 端点/防抖复检/首检同时触发时复用同一轮。 */
  inflightCheck: Promise<DoctorHealthReport> | undefined
  debounceTimer: ReturnType<typeof setTimeout> | undefined

  constructor(ctx: DoctorContextLike) {
    super(ctx as never, LLM_DOCTOR_SERVICE_ID)
    this.doctorCtx = ctx
  }

  /**
   * WP3.1 管理面放行判定(与 memory/compaction/panel 同口径):
   * - principal 缺失(owner/本地流/内部直调)或非 eterna-user → 放行;
   * - eterna-user principal(HTTP 守卫路由合成 / mux 换血流)→ 查 access store 必须是 admin。
   * 双形态:rc.2/rc.5 网关身份在 invocation.peer.principal;旧形态 principal 直挂兜底。
   */
  private adminAllowed(): boolean {
    const invocation = (this.ctx as {
      invocation?: { principal?: { kind?: string; userId?: number }; peer?: { principal?: { kind?: string; userId?: number } } }
    } | undefined)?.invocation
    const principal = invocation?.peer?.principal ?? invocation?.principal
    if (principal === undefined || principal.kind !== 'eterna-user' || typeof principal.userId !== 'number') return true
    const reflect = this.ctx as unknown as { reflect?: { get(name: string, strict?: boolean): unknown } }
    const store = reflect.reflect?.get('eternaAccessStore', false) as { getUserById(id: number): { role?: string } | undefined } | undefined
    return store?.getUserById(principal.userId)?.role === 'admin'
  }

  /**
   * 一条路由 apiKeyEnv 的实际密钥(2026-11-18「新供应商测试恒 401」根因修复)。
   *
   * 旧实现只读 process.env,而设置页新增供应商时密钥落在 credentials 仓储
   * (.credentials.yaml)而非容器 env——探针拿到 undefined 就裸发请求,网关回
   * 401「Missing API key」,用户以为供应商不可用(实测 baidu tokenplan)。
   * 口径:credentials 服务优先(与 llm-pi-ai 适配器同源),查不到回退 env
   * (部署 env 注入的四家仍走原路径);解析异常一律静默回退,不炸诊断面。
   */
  async apiKeyFor(apiKeyEnv: string | undefined): Promise<string | undefined> {
    if (apiKeyEnv === undefined || apiKeyEnv === '') return undefined
    const credentials = resolveCredentials(this.doctorCtx)
    if (credentials !== undefined) {
      try {
        const record = await credentials.resolve(apiKeyEnv)
        const value = record?.value
        if (typeof value === 'string' && value.length > 0) return value
      } catch { /* 服务未就绪:回退 env */ }
    }
    return this.resolveApiKey(apiKeyEnv)
  }

  /** 体检 + 必要时自动适配写回。幂等:路径已存在时无动作;并发调用复用同一轮。 */
  async checkNow(): Promise<DoctorHealthReport> {
    if (this.inflightCheck !== undefined) return this.inflightCheck
    this.checking = true
    const run = this.performCheck()
    this.inflightCheck = run
    try {
      return await run
    } finally {
      if (this.inflightCheck === run) this.inflightCheck = undefined
      this.checking = false
    }
  }

  /** 单轮体检执行体(由 {@link checkNow} 加并发守卫后调用)。 */
  async performCheck(): Promise<DoctorHealthReport> {
    this.checkedAt = new Date().toISOString()
    const editor = resolveConfigEditor(this.doctorCtx)
    if (editor === undefined) {
      this.lastError = 'configEditor 服务缺席——只体检不写回'
      this.health = []
      return this.buildReport()
    }
    try {
      const rows = readRows(editor)
      const row = rows.find(candidate => candidate.entry.options.id === this.watchedEntryId)
      if (row === undefined) {
        this.health = []
        this.routes = []
        this.lastError = undefined
        return this.buildReport()
      }
      const providers = (row.override as { providers?: Record<string, ProviderRouteConfig> }).providers ?? {}
      this.routes = routesFromOverride(row.override)
      const outcome = await normalizeConfig({ providers }, this.fetchImpl)
      this.health = outcome.health
      if (outcome.next !== null) {
        // edit 必须用 entries() 的活引用——configuration() 返回分离包装,直接传
        // 即抛 "Configuration entry is no longer available"(2026-11-09 实测)。
        const liveEntry = editor.entries().find(candidate => candidate.options.id === this.watchedEntryId)
        if (liveEntry === undefined) throw new Error(`承载行 ${this.watchedEntryId} 已不在活跃条目中,放弃写回`)
        const nextConfig = () => ({ ...row.override, providers: outcome.next?.providers })
        // HMR 事务退避:settings 保存的编辑事务未关时(edit 内部 hmr.runExclusive)
        // 立即写回会抛 "HMR transactions cannot be nested"(协议切换触发 pi-ai
        // 整行重载,事务超防抖窗)——600ms 退避重试,至多 3 次(2026-11-09 实测)。
        let lastWriteError: Error | undefined
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await editor.edit(liveEntry, nextConfig)
            lastWriteError = undefined
            break
          } catch (error) {
            if (!(error instanceof Error)) throw error
            lastWriteError = error
            if (!error.message.includes('nested') && !error.message.includes('no longer available')) throw error
            await new Promise(resolve => setTimeout(resolve, 600))
          }
        }
        if (lastWriteError !== undefined) throw lastWriteError
        this.lastAutoFix = outcome.fixes
        for (const fix of outcome.fixes) {
          console.log(`llm-doctor: 自动适配 ${fix.provider}(${fix.api})baseURL ${fix.from} → ${fix.to}`)
        }
      }
      this.lastError = undefined
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      console.error(`llm-doctor: 体检失败 — ${this.lastError}`)
    }
    return this.buildReport()
  }

  /** 防抖复检(volatile-update 监听入口)。 */
  scheduleCheck(): void {
    if (this.checking) return
    console.log('llm-doctor: volatile-update → 防抖复检')
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      void this.runChecked(this.checkNow())
    }, 400)
  }

  /** in-flight 守卫的执行壳(公开:shadow 纪律)。 */
  async runChecked(run: Promise<unknown>): Promise<void> {
    this.checking = true
    try { await run } finally { this.checking = false }
  }

  /** 当前体检快照(同步读,不发起探测;路由目录按当前配置刷新)。 */
  buildReport(): DoctorHealthReport {
    // 路由目录每次按当前配置同步刷新(纯读):点开「测试」面板必须看到刚保存的
    // 模型清单,而不是挂载时或上一轮防抖复检的旧快照。
    const editor = resolveConfigEditor(this.doctorCtx)
    if (editor !== undefined) {
      const fresh = snapshotRoutes(editor)
      if (fresh !== undefined) this.routes = fresh
    }
    return {
      watchedEntryId: this.watchedEntryId,
      checkedAt: this.checkedAt,
      health: this.health,
      routes: this.routes,
      lastAutoFix: this.lastAutoFix,
      lastError: this.lastError,
    }
  }

  /**
   * SRC 端点:llmDoctor/health——逐路由体检报告(每次展开面板先按当前配置复检)。
   *
   * 旧实现只返回 boot / volatile-update 时算好的缓存:启动期一次瞬时网络失败会让
   * 「网关不可达」永久留在面板上(2026-12-15 用户反馈 OpenDesign 单模测试成功但
   * 路径体检恒显示不可达)。复检幂等(路径已存在无动作;path-missing 才写回),
   * 并发调用由 {@link checkNow} 复用同一轮。
   */
  async report(): Promise<DoctorHealthReport> {
    if (!this.adminAllowed()) throw new Error('需要管理员权限')
    return this.checkNow()
  }

  /** SRC 端点:llmDoctor/probe——逐模型连通性测试(真发极小补全)。 */
  async probeModel(input?: ProbeInput): Promise<PingResult> {
    if (!this.adminAllowed()) return { ok: false, latencyMs: 0, error: '需要管理员权限' }
    const provider = typeof input?.provider === 'string' ? input.provider : ''
    const model = typeof input?.model === 'string' ? input.model : ''
    if (provider === '' || model === '') {
      return { ok: false, latencyMs: 0, error: 'probe 需要 input.provider 与 input.model' }
    }
    const editor = resolveConfigEditor(this.doctorCtx)
    if (editor === undefined) return { ok: false, latencyMs: 0, error: 'configEditor 服务缺席' }
    const rows = readRows(editor)
    const row = rows.find(candidate => candidate.entry.options.id === this.watchedEntryId)
    if (row === undefined) return { ok: false, latencyMs: 0, error: `未找到承载行 ${this.watchedEntryId}` }
    const providers = (row.override['providers'] as Record<string, ProviderRouteConfig> | undefined) ?? {}
    const route = providers[provider]
    if (route === undefined) return { ok: false, latencyMs: 0, error: `未找到路由 ${provider}` }
    if (route.models !== undefined && !route.models.some(entry => entry.id === model)) {
      return { ok: false, latencyMs: 0, error: `模型 ${model} 不在路由 ${provider} 目录内` }
    }
    return pingModel(route, model, await this.apiKeyFor(route.apiKeyEnv), this.fetchImpl)
  }

  /**
   * SRC 端点:llmDoctor/probe-capability——逐能力路径探活(36 号 K4.2;29 §3 doctor 行)。
   * wire 路由取自承载行 config(与 probeModel 同源);path 由调用方(toolkit 矩阵 UI)传入;
   * borrow 路径探活出借方路由=整条借用链(29 §2.4)。探活真调消耗配额(触发时机=O-11 未拍板,
   * 本端点只被动响应调用,不自动触发)。
   */
  async probeCapabilityPath(input?: ProbeCapabilityEndpointInput): Promise<CapabilityProbeResult> {
    if (!this.adminAllowed()) {
      return {
        capability: '', route: 'unavailable', adapter: 'none', verdict: 'unprobed', latencyMs: 0,
        detail: '需要管理员权限',
      }
    }
    const path = input?.path
    if (path === undefined || typeof path.capability !== 'string' || path.capability === '') {
      return {
        capability: '', route: 'unavailable', adapter: 'none', verdict: 'unprobed', latencyMs: 0,
        detail: 'probe-capability 需要 input.path(矩阵路径,toolkit RouteDecision 结构子集)',
      }
    }
    const editor = resolveConfigEditor(this.doctorCtx)
    if (editor === undefined) {
      return { capability: path.capability, route: path.route, adapter: path.adapter, verdict: 'unprobed', latencyMs: 0, detail: 'configEditor 服务缺席' }
    }
    const rows = readRows(editor)
    const row = rows.find(candidate => candidate.entry.options.id === this.watchedEntryId)
    if (row === undefined) {
      return { capability: path.capability, route: path.route, adapter: path.adapter, verdict: 'unprobed', latencyMs: 0, detail: `未找到承载行 ${this.watchedEntryId}` }
    }
    const routes = (row.override['providers'] as Record<string, ProviderRouteConfig> | undefined) ?? {}
    const probeInput: CapabilityProbeInput = {
      path,
      routes,
      ...(input?.genericRouteKey !== undefined ? { genericRouteKey: input.genericRouteKey } : {}),
      ...(input?.tavily !== undefined ? { tavily: input.tavily } : {}),
    }
    // 探活 deps 的 resolveApiKey 是同步面(纯判定层 signature):这里把本行全部
    // 路由 + Tavily 兜底的 apiKeyEnv 先按 credentials→env 口径预解析成快照,
    // 探针按 ref 查表——避免把 async 渗透进 capability-probe 的纯函数签名。
    const refs = new Set<string>()
    for (const route of Object.values(routes)) {
      if (typeof route.apiKeyEnv === 'string' && route.apiKeyEnv !== '') refs.add(route.apiKeyEnv)
    }
    if (typeof input?.tavily?.apiKeyEnv === 'string' && input.tavily.apiKeyEnv !== '') refs.add(input.tavily.apiKeyEnv)
    const keys = new Map<string, string | undefined>()
    for (const ref of refs) keys.set(ref, await this.apiKeyFor(ref))
    return probeCapability(probeInput, {
      fetchImpl: this.fetchImpl,
      resolveApiKey: ref => (ref === undefined || ref === '' ? undefined : keys.get(ref) ?? this.resolveApiKey(ref)),
    })
  }
}

// 手工施加 @Remote(端点名 = kebab-case;方法名保持驼峰)
applyRemoteMarker(LlmDoctorGateway.prototype, 'report', 'health')
applyRemoteMarker(LlmDoctorGateway.prototype, 'probeModel', 'probe')
applyRemoteMarker(LlmDoctorGateway.prototype, 'probeCapabilityPath', 'probe-capability')

export interface LlmDoctorPluginConfig {
  /** boot 后首检延迟(毫秒;默认 2000,不拖启动)。 */
  readonly initialCheckDelayMs?: number
}

/**
 * 插件工厂(bundle loader 取 default export 实例;apply 返回总 disposer)。
 * configEditor 经 cordis get 解析(缺席不炸宿主,只体检不写回)。
 */
export function defineLlmDoctorPlugin(config: LlmDoctorPluginConfig = {}) {
  return {
    name: 'eterna-llm-doctor',
    apply(ctx: DoctorContextLike): () => void {
      const gateway = new LlmDoctorGateway(ctx)
      // global 监听:volatile-update 由 loader 定向 emit 在「被改条目自己的 fiber
      // ctx」上(装品 loader lib/index.js:553 fiber.ctx.emit(self,...)),cordis
      // 分发按发射方 scope 过滤非 global 监听——兄弟插件(本插件)必须 global 才
      // 能收到别人条目的变更(2026-11-09 实测:非 global 注册静默收不到)。
      const disposeListener = ctx.on('loader/volatile-update', () => { gateway.scheduleCheck() }, { global: true })
      const initial = setTimeout(() => { void gateway.checkNow() }, config.initialCheckDelayMs ?? 2000)
      return () => {
        clearTimeout(initial)
        disposeListener()
      }
    },
  }
}

/** DSH bundle loader 取 default export 插件实例(对齐 panel/glue 插件形态)。 */
export default defineLlmDoctorPlugin()
