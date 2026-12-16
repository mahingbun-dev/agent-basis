/**
 * T6 装载器(2026-11-18):个人/共享工具插件的进程内 mount——闭合 user-plugins.ts
 * 头注声明的「一期边界」(P4-T6 只做记账+清单下发,mount 面留后续任务,挂点即本文件)。
 *
 * 装载契约(个人层与共享层统一):
 * - 目录含 package.json,`main`(缺省 `index.js`)指向纯 JS 入口(.js/.mjs);
 * - 入口导出 `apply(ctx)`(命名导出或 default 导出对象上皆可)+ 可选 `inject`
 *   (只允许 `tools` / `http` 子集,越权即拒载);
 * - manifest 可带 `dsh.client`(UI 半边,2026-11-30 起支持;工件契约见
 *   tenant-plugin-client.ts)——装载成功后浏览器经 access 的 UI 宿主热加载;
 * - manifest 带 `dsh.bundle.patch`(bundle)→ 仍拒载:patch/profile 行面不属个人层。
 * - manifest 可选 `dsh.presets[]`(2026-11-30,T6 扩展):个人专家预设,注册为
 *   `user:<userId>:<slug>`,persona/技能行由 pack-presets.ts 归一化;共享层不承载
 *   预设。预设注册失败整体回滚(工具+已注册预设),不留下半装状态。
 *
 * 受限 ctx(非沙箱——tenant-realm.md 既定口径「isolate 是服务作用域,不是沙箱」):
 * 插件代码拿到的合成对象只有 `tools.register` 与 `http.register` 两个包装面,注册时自动:
 * 1. 工具名命名空间 `user_<account>_<原名>`(共享层复用原作者账号段;非法字符转
 *    `_`;撞名拒载不静默——工具目录是全局层,同名注册宿主直接抛错);
 * 2. rc.2 无 `register(tool,{when})`/`executable()`:装载器把本插件的定义收进一个
 *    作用域工具源并经 `tools.include(source)` 注册;`get/getAll(scope)` 按会话归属
 *    过滤(个人=仅 owner 会话;共享=恒可见;拿不到会话 id = 不可见,fail-closed),
 *    execute 再按 `exec.agent` fail-closed 复核;未限定 scope 的目录查询保留全部名称
 *    (宿主 include 冲突检查/allow 名单依赖);definition 按注册缓存保证模型步声明
 *    与派发命中同一对象;
 * 3. disposer 收进装载器账本,unmount 全量回收——启停/移除即时生效,零重启。
 *
 * 生命周期:mount(读 manifest→校验→动态 import(带 ?t= 破 ESM 缓存)→apply)→
 * stateOf 供 list 路由下发 mounted/tools/ui/error;bootScan 读 DB(个人 enabled 行+
 * 共享 enabled 行)重启后自动重挂——持久化在账本,不依赖 profile patch/hmr。
 * 单插件装载失败只记 state+审计,绝不炸 boot(宿主插件装载纪律的租户层对应)。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AccessAuditEvent } from './audit.ts'
import { presetDefinitionOf, readPackPresets, skillNamesOf, type NormalizedPackPreset } from './pack-presets.ts'
import type { UserStore } from './store.ts'
import { resolveClientHalf, type TenantClientHalf } from './tenant-plugin-client.ts'
import { normalizeToolParameters } from './tool-schema.ts'

/** 作用域工具定义(rc.2 ToolDefinition 的最小结构面;字段原样透传)。 */
export type TenantPluginToolDefinition = Record<string, unknown> & {
  readonly name?: unknown
  readonly execute?: unknown
}

/**
 * rc.2 作用域工具源的结构面:`scope` 即宿主观看 Agent(Agent 对象)或 undefined
 * (未限定视图=目录/冲突检查,列出全部定义但不绕过 execute 归属守卫)。
 */
export interface TenantPluginToolRegistry {
  get(name: string, scope?: unknown): TenantPluginToolDefinition | undefined
  getAll(scope?: unknown): readonly TenantPluginToolDefinition[]
}

/** 宿主 tools 服务在装载器触达面的结构子集:registry include 返回注销函数。 */
export interface TenantPluginToolsFace {
  include(registry: TenantPluginToolRegistry): () => void
}

/** 数据面请求(宿主已解析身份与归属;插件不得自行解释 user)。 */
export interface TenantPluginHttpRequest {
  readonly path: string
  readonly args: unknown
  readonly user: { readonly id: number; readonly account: string }
}

/** 数据面处理函数:返回 JSON 可序列化值;抛错由装载器折成 500 文案。 */
export type TenantPluginHttpHandler = (request: TenantPluginHttpRequest) => unknown

/** 插件侧 http 注册面(路径为插件内相对子路径,如 `items` / `items/list`)。 */
export interface TenantPluginHttpFace {
  register(path: string, handler: TenantPluginHttpHandler): () => void
}

/** 数据面派发结果(接入层按 code 映射 HTTP 状态)。 */
export type TenantPluginHttpResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: 'tenant/not-found' | 'tenant/denied' | 'tenant/internal'; readonly message: string }

/** 宿主 agentPresets 服务的结构面(注册返回注销函数;定义由本装载器归一化)。 */
export interface TenantPluginPresetsFace {
  register(definition: Record<string, unknown>): Promise<() => Promise<void>>
}


/** 装载器依赖(结构面;store 取窄子集,测试可换假件)。 */
export interface TenantPluginLoaderDeps {
  readonly store: Pick<UserStore, 'allEnabledUserPlugins' | 'sharedPlugins' | 'getUserById'>
  sessionOwnerOf(sessionId: string): number | undefined
  /** 宿主 tools 服务惰性取用(apply 时点可能未就绪——companion wrap 同款时序;
   * 每次 mount 现取,bootScan 未就绪则跳过,由宿主侧补扫钩子重试)。 */
  readTools(): TenantPluginToolsFace | undefined
  /** 宿主 agentPresets 服务惰性取用(声明了 dsh.presets 的包必需;缺席即拒载)。 */
  readAgentPresets(): TenantPluginPresetsFace | undefined
  audit(event: AccessAuditEvent): void
}

export interface TenantPluginMountResult {
  readonly ok: boolean
  readonly tools?: readonly string[]
  readonly ui?: { readonly rev: string }
  readonly presets?: readonly string[]
  readonly skills?: readonly string[]
  readonly error?: string
}

export interface TenantPluginState {
  readonly mounted: boolean
  readonly tools: readonly string[]
  /** 客户端半边(挂载成功且 manifest 声明 dsh.client 时存在)。 */
  readonly ui?: { readonly rev: string }
  readonly presets?: readonly string[]
  readonly skills?: readonly string[]
  readonly error?: string
}

interface MountRecord {
  readonly names: string[]
  readonly disposers: Array<() => void>
  /** 层与归属(数据面鉴权;共享层 ownerUserId 缺省)。 */
  readonly layer: TenantPluginLayer
  readonly ownerUserId: number | undefined
  /** 客户端半边(路径供 bundle 路由现读;rev 供列表缓存击穿)。 */
  readonly clientHalf: TenantClientHalf | undefined
  readonly http: Map<string, TenantPluginHttpHandler>
  readonly presets: readonly string[]
  readonly skills: readonly string[]
  state: TenantPluginState
}

/** 工具名合法字符(与宿主保留名检查同口径的宽松子集)。 */
const TOOL_NAME_PATTERN = /^[\w][\w.-]{0,63}$/u

/** 数据面子路径(相对插件根;禁止 `..`/空段/前导斜杠)。 */
const HTTP_PATH_PATTERN = /^[\w][\w.-]{0,63}(\/[\w.-]{1,64})*$/u

/** 账号段 → 工具名命名空间段(白名单外字符一律转 `_`)。 */
function namespaceSegment(account: string): string {
  return account.replace(/[^\w]/gu, '_')
}

/** 装载层:个人副本与共享(转内置)副本可同时存在(同一 pluginId 两条独立挂载)。 */
export type TenantPluginLayer = 'personal' | 'shared'

export function createTenantPluginLoader(deps: TenantPluginLoaderDeps): {
  mount(pluginId: string, opts: { readonly dir: string; readonly ownerUserId?: number }): Promise<TenantPluginMountResult>
  unmount(pluginId: string, layer?: TenantPluginLayer): void
  bootScan(): Promise<void>
  stateOf(pluginId: string, layer?: TenantPluginLayer): TenantPluginState
  /** 客户端半边(挂载成功才有;bundle 路由现读文件用)。 */
  uiOf(pluginId: string, layer?: TenantPluginLayer): (TenantClientHalf & { readonly layer: TenantPluginLayer }) | undefined
  /** 数据面派发:个人=仅属主;共享=任意登录用户。 */
  dispatchHttp(
    pluginId: string,
    path: string,
    args: unknown,
    user: { readonly id: number; readonly account: string },
  ): Promise<TenantPluginHttpResult>
  dispose(): void
} {
  // 键 = 层+pluginId:同一插件「个人副本」与「转内置共享副本」互不干扰——
  // 曾只按 pluginId 键控,停用个人行把共享装载一并拆掉(2026-11-18 GUI 实证)。
  const mounts = new Map<string, MountRecord>()
  const takenNames = new Set<string>()
  /** 每键的 mount 串行链(并发 mount 会互相撞名并泄漏 takenNames;见 mount 头注)。 */
  const mountChains = new Map<string, Promise<void>>()
  const mountKey = (pluginId: string, layer: TenantPluginLayer): string => `${layer}:${pluginId}`

  const stateOf = (pluginId: string, layer: TenantPluginLayer = 'personal'): TenantPluginState => {
    return mounts.get(mountKey(pluginId, layer))?.state ?? { mounted: false, tools: [] }
  }

  const auditMount = (action: string, pluginId: string, detail: Record<string, unknown>): void => {
    deps.audit({ kind: 'access.tenant', detail: { action: `plugin.${action}`, pluginId, ...detail } })
  }

  const unmountKey = (key: string): void => {
    const record = mounts.get(key)
    if (record === undefined) return
    for (const name of record.names) takenNames.delete(name)
    for (const dispose of [...record.disposers].reverse()) {
      try {
        dispose()
      } catch {
        // 单个注销失败不阻断其余回收(宿主 disposer 纪律:卸载尽力而为)
      }
    }
    mounts.delete(key)
    auditMount('unmount', key.slice(key.indexOf(':') + 1), { layer: key.slice(0, key.indexOf(':')) })
  }

  const unmount = (pluginId: string, layer: TenantPluginLayer = 'personal'): void => {
    unmountKey(mountKey(pluginId, layer))
  }

  /** 记一条未挂载状态(失败隔离:不炸 boot,原因经 state 下发给 UI/工具)。
   *
   *  覆盖前必须先把旧记录的账还清(2026-11-30):并发 mount 曾让「失败记录」
   *  直接 set 掉「成功记录」,旧记录里的工具名既没被 unregister 也没从
   *  takenNames 释放 —— 名字永久泄漏,后续所有 mount 都撞名,卸载/重装/重启
   *  都救不回来。走 unmountKey 先把旧装载完整回收,再落失败状态。 */
  const failMount = (
    key: string, pluginId: string, dir: string, layer: TenantPluginLayer,
    ownerUserId: number | undefined, reason: string,
  ): void => {
    unmountKey(key)
    mounts.set(key, {
      names: [], disposers: [], layer, ownerUserId, clientHalf: undefined, http: new Map(),
      presets: [], skills: [],
      state: { mounted: false, tools: [], error: reason },
    })
    auditMount('mount.rejected', pluginId, { reason, dir })
  }

  /** 读 manifest 并校验装载契约(返回错误文案;通过时返回解析结果)。 */
  function readContract(
    dir: string,
    ownerUserId: number | undefined,
  ): {
    readonly name: string
    readonly entry: string
    readonly ui: TenantClientHalf | undefined
    readonly presets: readonly NormalizedPackPreset[]
  } | string {
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) return `缺少 package.json:${dir}`
    let manifest: unknown
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      return `package.json 解析失败:${error instanceof Error ? error.message : String(error)}`
    }
    if (typeof manifest !== 'object' || manifest === null) return 'package.json 必须是对象'
    const record = manifest as Record<string, unknown>
    if (typeof record.name !== 'string' || record.name === '') return 'package.json 缺少 name'
    const dsh = typeof record.dsh === 'object' && record.dsh !== null ? (record.dsh as Record<string, unknown>) : undefined
    // bundle(patch/profile 行面)仍非个人层承载面;UI 半边自 2026-11-30 起支持。
    if (dsh?.bundle !== undefined) return 'manifest 带 dsh.bundle(bundle 插件):个人层不承载 bundle;请由管理员走 bundle 安装'
    const ui = resolveClientHalf(dir, record)
    if (typeof ui === 'string') return ui
    const mainField = typeof record.main === 'string' && record.main !== '' ? record.main : 'index.js'
    if (!/\.(js|mjs)$/u.test(mainField)) return `main 必须指向 .js/.mjs 纯 JS 入口(当前:${mainField};TS 请先编译)`
    const entry = join(dir, mainField)
    if (!existsSync(entry)) return `入口文件不存在:${entry}`
    // 个人预设(T6 扩展,2026-11-30):共享(转内置)层不承载预设——转内置后预设归属
    // 会变成原作者,语义混乱;个人包保持个人层即可。
    if (dsh?.presets !== undefined && ownerUserId === undefined) {
      return '共享(转内置)插件不承载个人预设:请保留个人副本使用预设,或把预设拆成产品级 bundle'
    }
    const presets = dsh?.presets === undefined
      ? { presets: [] as readonly NormalizedPackPreset[] }
      : readPackPresets(dir, record)
    if (typeof presets === 'string') return presets
    return { name: record.name, entry, ui, presets: presets.presets }
  }

  /** 装载入口模块并展开 apply/inject(命名导出与 default 导出双兼容)。 */
  async function importHostHalf(entry: string): Promise<{ readonly apply: unknown; readonly inject: unknown } | string> {
    let mod: unknown
    try {
      mod = await import(`${pathToFileURL(entry).href}?t=${Date.now()}`)
    } catch (error) {
      return `入口加载失败:${error instanceof Error ? error.message : String(error)}`
    }
    const direct = mod as Record<string, unknown>
    const candidate = (typeof direct.apply === 'function' ? direct : direct.default) as Record<string, unknown> | undefined
    if (candidate === undefined || typeof candidate.apply !== 'function') {
      return '入口缺少 apply(ctx) 导出(Host 半边契约)'
    }
    return { apply: candidate.apply, inject: candidate.inject }
  }

  async function mount(pluginId: string, opts: { readonly dir: string; readonly ownerUserId?: number }): Promise<TenantPluginMountResult> {
    const layer: TenantPluginLayer = opts.ownerUserId === undefined ? 'shared' : 'personal'
    const key = mountKey(pluginId, layer)
    // 同一键的并发 mount 必须串行(2026-11-30 实测缺陷):bootScan 在
    // agentPresets 就绪时被复位重跑(plugin.ts:782),若上一次 mount 还在
    // `await import(...)` 中途,两次 mount 都会先 unmountKey 清空、再各自
    // register——后完成的那次撞名失败,failMount 又用「失败记录(names 空)」
    // 覆盖先成功的那条,于是 takenNames 里的工具名永久泄漏:此后任何
    // unmountKey 都清不掉,删除重装/重启进程都救不回来(实测)。
    // 串行后第二次 mount 先完整卸载第一次的成果,行为退化为幂等重装。
    const previous = mountChains.get(key) ?? Promise.resolve()
    const current = previous.catch(() => { /* 前序失败不阻断本次 */ })
      .then(() => mountInner(pluginId, opts, key, layer))
    const tail = current.then(() => undefined, () => undefined)
    mountChains.set(key, tail)
    try {
      return await current
    } finally {
      if (mountChains.get(key) === tail) mountChains.delete(key)
    }
  }

  async function mountInner(
    pluginId: string, opts: { readonly dir: string; readonly ownerUserId?: number },
    key: string, layer: TenantPluginLayer,
  ): Promise<TenantPluginMountResult> {
    unmountKey(key)
    const reject = (reason: string): TenantPluginMountResult => {
      failMount(key, pluginId, opts.dir, layer, opts.ownerUserId, reason)
      return { ok: false, error: reason }
    }
    const tools = deps.readTools()
    if (tools === undefined || typeof tools.include !== 'function') {
      return reject('宿主 tools 服务未就绪,装载器惰性')
    }
    const contract = readContract(opts.dir, opts.ownerUserId)
    if (typeof contract === 'string') return reject(contract)
    const half = await importHostHalf(contract.entry)
    if (typeof half === 'string') return reject(half)
    if (half.inject !== undefined && half.inject !== null) {
      const inject = half.inject as unknown
      const allowedKeys = new Set(['tools', 'http'])
      const allowed = Array.isArray(inject)
        && inject.every(item => typeof item === 'string' && allowedKeys.has(item))
        && new Set(inject).size === inject.length
      if (!allowed) {
        return reject(`inject 越权:${JSON.stringify(inject)}(个人层仅允许 ['tools'] / ['http'] / ['tools','http'])`)
      }
    }
    // 命名空间分层:个人=user_<账号>_<原名>;共享=shared_<原名>(无账号归属——
    // 转内置后是全员资产;独立前缀保证同一 pluginId 的个人行与共享行可同时装载
    // 而不撞名,也避免账号恰好叫 shared 时混淆)。
    const prefix = opts.ownerUserId === undefined
      ? 'shared'
      : `user_${namespaceSegment(deps.store.getUserById(opts.ownerUserId)?.account ?? pluginId)}`
    const names: string[] = []
    const disposers: Array<() => void> = []
    const rollback = (reason: string): TenantPluginMountResult => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          // 单步回收失败不阻断其余
        }
      }
      for (const name of names) takenNames.delete(name)
      return reject(reason)
    }
    // rc.2 作用域注册:`get/getAll(scope)` 按观看 Agent 过滤;个人工具仅 owner 会话,
    // 共享工具恒可见。scope=undefined 是未限定目录/冲突检查视图,返回全部定义;
    // 执行守卫始终按 exec.agent 复核(无 agent/非 owner 一律拒绝)。
    interface MountedTool {
      readonly name: string
      readonly definition: TenantPluginToolDefinition
      readonly visible: (agent: unknown) => boolean
    }
    const mountedTools: MountedTool[] = []
    const visibleFor = (owner: number | undefined): ((agent: unknown) => boolean) => {
      if (owner === undefined) return () => true
      return (agent) => {
        try {
          const record = (agent ?? {}) as { readonly id?: unknown; readonly session?: { readonly id?: unknown } }
          const sessionId = record.session?.id ?? record.id
          return typeof sessionId === 'string' && sessionId !== '' && deps.sessionOwnerOf(sessionId) === owner
        } catch {
          return false
        }
      }
    }
    const scopedRegistry: TenantPluginToolRegistry = {
      get(name, scope) {
        const entry = mountedTools.find(candidate => candidate.name === name)
        if (entry === undefined) return undefined
        if (scope !== undefined && !entry.visible(scope)) return undefined
        return entry.definition
      },
      getAll(scope) {
        return scope === undefined
          ? mountedTools.map(entry => entry.definition)
          : mountedTools.filter(entry => entry.visible(scope)).map(entry => entry.definition)
      },
    }
    const guardTool = (
      definition: TenantPluginToolDefinition,
      visible: (agent: unknown) => boolean,
    ): TenantPluginToolDefinition => {
      const originalExecute = definition.execute
      if (typeof originalExecute !== 'function') return definition
      const execute = async (args: unknown, exec: unknown): Promise<unknown> => {
        const agent = exec !== null && typeof exec === 'object'
          ? (exec as { readonly agent?: unknown }).agent
          : undefined
        if (!visible(agent)) throw new Error('工具在当前会话不可用')
        return await (originalExecute as (this: unknown, args: unknown, exec: unknown) => Promise<unknown>).call(definition, args, exec)
      }
      const descriptors = Object.getOwnPropertyDescriptors(definition) as Record<string, PropertyDescriptor>
      descriptors.execute = { value: execute, enumerable: true, configurable: true, writable: false }
      return Object.create(Object.getPrototypeOf(definition) as object | null, descriptors) as TenantPluginToolDefinition
    }
    const register = (definition: Record<string, unknown>): () => void => {
      const original = definition.name
      if (typeof original !== 'string' || !TOOL_NAME_PATTERN.test(original)) {
        throw new Error(`工具名非法:${JSON.stringify(original)}(须匹配 ${TOOL_NAME_PATTERN.source})`)
      }
      const mounted = `${prefix}_${original}`
      if (takenNames.has(mounted)) throw new Error(`工具名撞名:${mounted}(先卸载同名插件或改工具名)`)
      takenNames.add(mounted)
      names.push(mounted)
      const visible = visibleFor(opts.ownerUserId)
      // 参数 schema 归一化(2026-11-19):个人插件作者常写裸 properties 映射,顶层
      // title/description 会被 provider 当 JSON Schema 注解 → 整个会话请求 400
      // (tool-schema.ts 头注;装载面兜底,不再要求插件作者懂 schema 包装)。
      const normalized: TenantPluginToolDefinition = {
        ...definition,
        name: mounted,
        parameters: normalizeToolParameters(definition.parameters),
      }
      const guarded = guardTool(normalized, visible)
      const entry: MountedTool = { name: mounted, definition: guarded, visible }
      mountedTools.push(entry)
      const dispose = (): void => {
        const index = mountedTools.indexOf(entry)
        if (index >= 0) mountedTools.splice(index, 1)
        takenNames.delete(mounted)
      }
      disposers.push(dispose)
      return dispose
    }
    // 受限 ctx:只有 tools.register 与 http.register 两个包装面——插件拿不到
    // webServer/reflect/原始 ctx。数据面路径恒挂在 access 的属主守卫下
    // (/access/api/my-plugins/http),插件不接触原始 HTTP。
    const httpHandlers = new Map<string, TenantPluginHttpHandler>()
    const registerHttp = (path: string, handler: TenantPluginHttpHandler): (() => void) => {
      if (typeof path !== 'string' || !HTTP_PATH_PATTERN.test(path)) {
        throw new Error(`数据面路径非法:${JSON.stringify(path)}(须为插件内相对子路径,字母数字 ._- 与 /,禁 ..)`)
      }
      if (typeof handler !== 'function') throw new Error('数据面 handler 必须是函数')
      if (httpHandlers.has(path)) throw new Error(`数据面路径重复注册:${path}`)
      httpHandlers.set(path, handler)
      return () => { httpHandlers.delete(path) }
    }
    const httpFace: TenantPluginHttpFace = { register: registerHttp }
    const restrictedCtx = { tools: { register }, http: httpFace }
    try {
      ;(half.apply as (ctx: unknown) => unknown)(restrictedCtx)
    } catch (error) {
      return rollback(`apply 执行失败:${error instanceof Error ? error.message : String(error)}`)
    }
    // ── 个人预设(T6 扩展,2026-11-30):声明了 dsh.presets 才注册;失败整体回滚 ──
    const presetIds: string[] = []
    const skillNames: string[] = []
    if (contract.presets.length > 0) {
      const owner = opts.ownerUserId
      if (owner === undefined) return rollback('共享层不承载个人预设')
      const presets = deps.readAgentPresets()
      if (presets === undefined || typeof presets.register !== 'function') {
        return rollback('宿主 agentPresets 服务未就绪,无法注册个人预设')
      }
      for (const preset of contract.presets) {
        let disposePreset: () => Promise<void>
        try {
          disposePreset = await presets.register(presetDefinitionOf(preset, owner))
        } catch (error) {
          return rollback(`预设注册失败(${preset.slug}):${error instanceof Error ? error.message : String(error)}`)
        }
        presetIds.push(`user:${owner}:${preset.slug}`)
        for (const name of skillNamesOf(preset.skillDirs)) {
          if (!skillNames.includes(name)) skillNames.push(name)
        }
        disposers.push(() => {
          void Promise.resolve(disposePreset()).catch(() => { /* 注销尽力而为 */ })
        })
      }
    }
    // 所有工具收集完毕后再把本插件的作用域源 include 进宿主 root(含冲突检查;
    // include 失败整体回滚,不留半装状态)。include 必须早于任何模型步执行:rc.2
    // 在进入 pipeline 前就捕获 root/host。
    try {
      const disposeInclude = tools.include(scopedRegistry)
      disposers.push(disposeInclude)
    } catch (error) {
      return rollback(`宿主工具注册失败:${error instanceof Error ? error.message : String(error)}`)
    }
    const ui = contract.ui === undefined ? undefined : { rev: contract.ui.rev }
    const record: MountRecord = {
      names, disposers, layer, ownerUserId: opts.ownerUserId,
      clientHalf: contract.ui, http: httpHandlers,
      presets: presetIds,
      skills: skillNames,
      state: {
        mounted: true,
        tools: names,
        ...(ui !== undefined ? { ui } : {}),
        ...(presetIds.length === 0 ? {} : { presets: presetIds }),
        ...(skillNames.length === 0 ? {} : { skills: skillNames }),
      },
    }
    mounts.set(key, record)
    auditMount('mount', pluginId, {
      dir: opts.dir, tools: names, presets: presetIds, personal: opts.ownerUserId !== undefined,
      ...(ui !== undefined ? { ui: ui.rev } : {}),
    })
    return {
      ok: true,
      tools: names,
      ...(ui !== undefined ? { ui } : {}),
      ...(presetIds.length === 0 ? {} : { presets: presetIds }),
      ...(skillNames.length === 0 ? {} : { skills: skillNames }),
    }
  }

  const uiOf = (pluginId: string, layer: TenantPluginLayer = 'personal'): (TenantClientHalf & { readonly layer: TenantPluginLayer }) | undefined => {
    const record = mounts.get(mountKey(pluginId, layer))
    if (record === undefined || record.clientHalf === undefined || !record.state.mounted) return undefined
    return { ...record.clientHalf, layer: record.layer }
  }

  /**
   * 数据面派发。归属口径:调用者是个人行属主 → 个人层;否则只有共享(转内置)
   * 装载可用。个人行对非属主按"不存在"回 404(不泄露他人插件存在性)。
   */
  const dispatchHttp = async (
    pluginId: string,
    path: string,
    args: unknown,
    user: { readonly id: number; readonly account: string },
  ): Promise<TenantPluginHttpResult> => {
    const personal = mounts.get(mountKey(pluginId, 'personal'))
    const shared = mounts.get(mountKey(pluginId, 'shared'))
    const personalMine = personal !== undefined && personal.ownerUserId === user.id && personal.state.mounted
    const chosen = personalMine ? personal : (shared !== undefined && shared.state.mounted ? shared : undefined)
    if (chosen === undefined) return { ok: false, code: 'tenant/not-found', message: '插件未装载' }
    if (!personalMine && chosen.layer === 'personal') {
      return { ok: false, code: 'tenant/not-found', message: '插件未装载' }
    }
    const handler = chosen.http.get(path)
    if (handler === undefined) return { ok: false, code: 'tenant/not-found', message: `接口不存在:${path}` }
    try {
      return { ok: true, value: await handler({ path, args, user }) }
    } catch (error) {
      return {
        ok: false,
        code: 'tenant/internal',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 启动期扫描:个人 enabled 行按 owner mount;共享 enabled 行全局 mount。单插件失败只记状态+审计,不炸 boot;
   * tools 未就绪则整体跳过(宿主侧补扫钩子重试)。 */
  async function bootScan(): Promise<void> {
    if (deps.readTools() === undefined) return
    for (const row of deps.store.allEnabledUserPlugins()) {
      const result = await mount(row.pluginId, { dir: row.dir, ownerUserId: row.userId })
      if (!result.ok) {
        auditMount('bootscan.failed', row.pluginId, { reason: result.error ?? 'unknown', dir: row.dir })
      }
    }
    for (const row of deps.store.sharedPlugins()) {
      if (!row.enabled) continue
      const result = await mount(row.pluginId, { dir: row.dir })
      if (!result.ok) {
        auditMount('bootscan.failed', row.pluginId, { reason: result.error ?? 'unknown', dir: row.dir })
      }
    }
  }

  return {
    mount,
    unmount,
    bootScan,
    stateOf,
    uiOf,
    dispatchHttp,
    dispose(): void {
      for (const key of [...mounts.keys()]) unmountKey(key)
    },
  }
}
