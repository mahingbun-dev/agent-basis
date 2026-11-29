/**
 * 个人/共享 UI 插件的浏览器宿主(2026-11-30)。
 *
 * 机制的既定先例:上游 @deepseek-ai/dsh-cordis-client-runner 的动态包运行器
 * 就是这么把"运行期来源的客户端半"接进页面的——`modules.invalidate(id)` 清缓存,
 * 执行自注册脚本(`window.__ModuleLoader__.load({id, factory})`),再
 * `loader.create({name:id})` 建 cordis 条目。个人插件不在 boot graph 里,所以
 * 不能用 graph/SSE 那套(会被 client-hmr 的全量 graph 覆盖),但可以不进图:
 * 模块系统 import 的 fallback 分支认"已注册工厂",loader 条目由本模块自管。
 *
 * 生命周期:
 * - access 客户端 apply 时经 `ctx.inject(['loader','modules'])` 启动(静态 inject
 *   不加这两项:服务缺席会整插件等待激活,旧壳/HMR 时序下反而拖垮设置页);
 * - 页面加载拉一次清单;装/启停/转内置等操作成功后由调用方 `refreshTenantUi()`;
 * - rev 变化=重载,清单移除=卸载(cordis fiber + 模块表一起回收);
 * - 单插件失败只记状态+console,不影响页面与其余插件(诚实可见)。
 */

/** 服务端清单条目(`GET /access/api/my-plugins/ui`)。 */
export interface TenantUiItem {
  readonly pluginId: string
  readonly moduleId: string
  readonly label: string
  readonly rev: string
  readonly url: string
  readonly shared: boolean
}

/** 宿主端口的窄面(单测可全量换假件)。 */
export interface TenantUiPorts {
  /** 当前用户可见的 UI 插件清单;401/网络失败按空表(未登录页不报错)。 */
  list(): Promise<readonly TenantUiItem[]>
  /** 执行一个自注册 bundle 脚本(同源 script 标签)。 */
  loadScript(url: string): Promise<void>
  /** 建 cordis 条目,返回条目 id。 */
  create(name: string): Promise<string>
  /** 删 cordis 条目(disposer 级联槽位/effect)。 */
  remove(entryId: string): void
  /** 清模块表里该 id 的工厂与缓存(重载前必做,否则重复注册直接抛)。 */
  invalidate(moduleId: string): void
  log?(level: 'warn' | 'error', message: string, error?: unknown): void
}

export interface TenantUiStatus {
  readonly pluginId: string
  readonly state: 'loaded' | 'error'
  readonly message?: string
}

export interface TenantUiHost {
  refresh(): Promise<void>
  dispose(): void
  status(): readonly TenantUiStatus[]
}

interface LoadedEntry {
  readonly moduleId: string
  readonly rev: string
  readonly entryId: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 建立宿主(纯逻辑;DOM/fetch/cordis 全部经端口注入,便于单测)。
 * @param ports - 端口实现。
 */
export function createTenantUiHost(ports: TenantUiPorts): TenantUiHost {
  const loaded = new Map<string, LoadedEntry>()
  const failures = new Map<string, string>()
  let queue: Promise<void> = Promise.resolve()
  // 对象形态 + 函数读:跨 await 的读取不会被 CFA 折叠成常量(false),也能被 dispose 改写。
  const state: { disposed: boolean } = { disposed: false }
  const stopped = (): boolean => state.disposed

  const unload = (pluginId: string): void => {
    const entry = loaded.get(pluginId)
    if (entry === undefined) return
    loaded.delete(pluginId)
    try {
      ports.remove(entry.entryId)
    } catch (error) {
      ports.log?.('warn', `tenant-ui: 卸载 ${pluginId} 失败`, error)
    }
    ports.invalidate(entry.moduleId)
  }

  const reconcile = async (): Promise<void> => {
    if (stopped()) return
    let items: readonly TenantUiItem[]
    try {
      items = await ports.list()
    } catch (error) {
      ports.log?.('warn', 'tenant-ui: 清单读取失败(保持现状)', error)
      return
    }
    if (stopped()) return
    const wanted = new Map(items.map(item => [item.pluginId, item] as const))
    // 清单外或版本变化 → 先整体卸载(重载走同一条装载路径)。
    for (const [pluginId, entry] of [...loaded]) {
      const next = wanted.get(pluginId)
      if (next === undefined || next.rev !== entry.rev) unload(pluginId)
    }
    for (const item of items) {
      if (loaded.has(item.pluginId)) {
        failures.delete(item.pluginId)
        continue
      }
      try {
        // invalidate 先于脚本执行:重复注册同 id 会被模块系统直接拒绝。
        ports.invalidate(item.moduleId)
        await ports.loadScript(item.url)
        const entryId = await ports.create(item.moduleId)
        loaded.set(item.pluginId, { moduleId: item.moduleId, rev: item.rev, entryId })
        failures.delete(item.pluginId)
      } catch (error) {
        failures.set(item.pluginId, messageOf(error))
        ports.log?.('error', `tenant-ui: 界面加载失败 ${item.pluginId}`, error)
      }
    }
  }

  return {
    refresh(): Promise<void> {
      const run = queue.then(reconcile)
      // 队列吞掉单次失败:下一次刷新照常尝试(错误已经进 failures/console)。
      queue = run.catch(() => undefined)
      return run
    },
    dispose(): void {
      state.disposed = true
      for (const pluginId of [...loaded.keys()]) unload(pluginId)
    },
    status(): readonly TenantUiStatus[] {
      const rows: TenantUiStatus[] = []
      for (const pluginId of loaded.keys()) rows.push({ pluginId, state: 'loaded' })
      for (const [pluginId, message] of failures) {
        if (!loaded.has(pluginId)) rows.push({ pluginId, state: 'error', message })
      }
      return rows
    },
  }
}

// ── 接线版:浏览器 ctx/dom 适配。以下符号只在真实页面里被调用,单测走上面工厂。 ──

interface ClientLoaderFace {
  create(options: { name: string }): Promise<string>
  remove(entryId: string): void
}

interface ClientModulesFace {
  invalidate(id: string): void
}

/** 接线面(客户端 cordis 上下文的结构子集;测试与 index.tsx 共用)。 */
export interface TenantUiContext {
  /** cordis `ctx.inject(deps, callback)` 返回 Fiber(不是 disposer);子插件随父 fiber 回收。 */
  inject?(services: readonly string[], callback: (inner: TenantUiContext) => unknown): unknown
  effect?(callback: () => () => void): unknown
  readonly loader?: ClientLoaderFace
  readonly modules?: ClientModulesFace
}

let active: TenantUiHost | undefined

/** 读清单(同源 cookie;未登录/功能缺席按空表)。 */
async function fetchTenantUiList(): Promise<readonly TenantUiItem[]> {
  const response = await fetch('/access/api/my-plugins/ui', { method: 'GET', credentials: 'same-origin' })
  if (!response.ok) return []
  const payload = await response.json().catch(() => null) as { items?: unknown } | null
  if (!Array.isArray(payload?.items)) return []
  return payload.items.filter((item): item is TenantUiItem => {
    if (typeof item !== 'object' || item === null) return false
    const row = item as Record<string, unknown>
    return typeof row.pluginId === 'string' && typeof row.moduleId === 'string'
      && typeof row.rev === 'string' && typeof row.url === 'string'
  })
}

/** 同源经典脚本装载(与上游 defaultLoadBundle 同形:async、load 后移除)。 */
function loadScriptElement(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // lib.dom 把 document 声明为恒在;Node 测试环境没有,按可选读取。
    const doc = (globalThis as { document?: Document }).document
    if (doc === undefined) {
      reject(new Error('tenant-ui: 无 document(非浏览器环境)'))
      return
    }
    const element = doc.createElement('script')
    element.async = true
    element.src = url
    element.addEventListener('load', () => { element.remove(); resolve() }, { once: true })
    element.addEventListener('error', () => {
      element.remove()
      reject(new Error(`tenant-ui: 脚本加载失败 ${url}`))
    }, { once: true })
    doc.head.append(element)
  })
}

function makePorts(ctx: TenantUiContext): TenantUiPorts | undefined {
  const loader = ctx.loader
  const modules = ctx.modules
  if (loader === undefined || modules === undefined) return undefined
  return {
    list: fetchTenantUiList,
    loadScript: loadScriptElement,
    create: name => loader.create({ name }),
    remove: (entryId) => { loader.remove(entryId) },
    invalidate: (moduleId) => { modules.invalidate(moduleId) },
    log: (level, message, error) => {
      if (level === 'warn') console.warn(message, error)
      else console.error(message, error)
    },
  }
}

/**
 * 在 access 客户端 apply 里启动宿主。
 * @param ctx - 客户端 cordis 上下文(结构面;缺席 inject/服务时安全降级)。
 * @returns 卸载函数(只在强制清理时调用;正常由 ctx.effect 收管)。
 */
export function startTenantUi(ctx: TenantUiContext): () => void {
  if (typeof ctx.inject !== 'function') return () => undefined
  let host: TenantUiHost | undefined
  // ctx.inject 返回 Fiber(thenable,不是 disposer):不能调用,子插件随父 fiber 回收。
  // 宿主侧的 loader 条目是根级条目,必须自己用 effect 收管(HMR 重载不泄漏)。
  ctx.inject(['loader', 'modules'], (inner) => {
    const ports = makePorts(inner)
    if (ports === undefined) return undefined
    host = createTenantUiHost(ports)
    active = host
    void host.refresh()
    const stop = (): void => {
      host?.dispose()
      if (active === host) active = undefined
    }
    if (typeof inner.effect === 'function') {
      inner.effect(() => stop)
      return undefined
    }
    return stop
  })
  return () => {
    host?.dispose()
    if (active === host) active = undefined
  }
}

/** 装/启停/转内置成功后调用;页面加载/分区打开时也调用(幂等)。 */
export function refreshTenantUi(): void {
  if (active === undefined) return
  void active.refresh()
}

/** 「我的插件」行内徽标用:当前页面的界面加载状态(未知=未加载/非 UI 插件)。 */
export function tenantUiStatus(): readonly TenantUiStatus[] {
  return active?.status() ?? []
}
