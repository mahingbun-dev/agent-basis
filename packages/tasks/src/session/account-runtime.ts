/**
 * 账号 runtime 管理器——「单次装配、按账号路由」(60 号 §5.2,WP1-b)。
 *
 * ## 为什么不能按账号重复 apply 插件
 * `defineTasksPlugin` 在宿主中只装配一次:工具注册、健康项、事件监听、service id
 * 都是进程级的。按账号各跑一次 apply 会立刻产生重名(工具表/健康项/service id),
 * 而且 webchat 入口与 SSE 也会被注册多份(§5.2「宿主装配约束」第 1/2 条)。
 *
 * 所以本文件只做**实例管理**:一个 task 工厂(由装配面提供,通常是
 * `createTasks(options)`)按 realm 惰性建实例,同 realm 并发共享同一个 in-flight
 * Promise,并在 dispose 时按逆序回收。工具的「按 agent 解析账号」不在这里做——
 * 那属于路由面(WP2),本文件只保证「问一个 realm 要 runtime」是幂等且唯一的。
 *
 * ## 生命周期口径(§5.2「生命周期约束」)
 * - 首次进入或首个任务时**懒建**;并发 forAccount 共享 in-flight Promise(从不双建);
 * - 工厂失败不缓存失败态(realm 可修复后用同一键重试);
 * - 首版**不做空闲自动回收**(约束 4 明令:空闲逐出须在容量探针后单独开启);
 *   活动判定(open Assignment/未结算 Effects/活跃 SSE)由调用方经 `pinned` 端口提供,
 *   disposeAll 时只跳过 pinned 实例;
 * - 账号显式回收 `disposeAccount(realm)`;进程关闭 `dispose()` 全量逆序。
 */
import type { AccountContext } from './account.ts'

/** 一个账号的 runtime 实例(形状由工厂决定;管理器只当黑盒持有)。 */
export interface AccountRuntimeHandle {
  readonly realm: string
  dispose(): void
}

/** 管理器状态面(观测与探针;不含实例内部)。 */
export interface AccountRuntimeStats {
  /** 已建实例的 realm(按创建序)。 */
  readonly realms: readonly string[]
  /** 正在创建中的 realm(并发首进的 in-flight 窗口)。 */
  readonly building: readonly string[]
}

/** 工厂失败:带 realm 的结构化原因(调用方映射成 503/401,不猜账号)。 */
export class AccountRuntimeError extends Error {
  readonly realm: string
  constructor(realm: string, cause: unknown) {
    super(`账号 runtime 装配失败（${realm}）：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause })
    this.name = 'AccountRuntimeError'
    this.realm = realm
  }
}

export interface AccountRuntimeManagerOptions<Runtime extends AccountRuntimeHandle> {
  /**
   * 按账号上下文建一个 runtime。必须是**只建不路由**的纯工厂(装配面通常包
   * `createTasks`);抛错即该账号装配失败,管理器不缓存失败。
   */
  readonly create: (account: AccountContext) => Runtime | Promise<Runtime>
  /**
   * 该账号是否仍有活动工作(open Assignment/未结算 Effects/活跃 SSE)。
   * disposeAll 只回收未 pinned 的实例;缺席 = 一律可回收(单账号旧部署形态)。
   */
  readonly pinned?: (account: AccountContext, runtime: Runtime) => boolean
  /** 实例被回收时的观测回调(日志/审计;不外溢异常)。 */
  readonly onDispose?: (realm: string) => void
}
/**
 * 账号 runtime 管理器(60 号 §5.2 的可独立验证切片)。
 *
 * @typeParam Runtime - 工厂产出的实例类型;只要求 `realm` 与 `dispose()`。
 */
export class AccountRuntimeManager<Runtime extends AccountRuntimeHandle> {
  readonly #options: AccountRuntimeManagerOptions<Runtime>
  readonly #runtimes = new Map<string, Runtime>()
  readonly #accounts = new Map<string, AccountContext>()
  readonly #inflight = new Map<string, Promise<Runtime>>()
  readonly #order: string[] = []
  #disposed = false

  /** 观测回调(异常吞掉:回收失败不得连带宿主关停失败)。 */
  #notify(realm: string): void {
    try { this.#options.onDispose?.(realm) } catch { /* 观测面异常不外溢 */ }
  }

  constructor(options: AccountRuntimeManagerOptions<Runtime>) {
    this.#options = options
  }

  /**
   * 取该账号的 runtime(懒建;并发共享 in-flight)。
   *
   * @throws AccountRuntimeError 装配失败时(带 realm 与原始原因)。
   * @throws Error 管理器已 dispose 后调用。
   */
  async forAccount(account: AccountContext): Promise<Runtime> {
    if (this.#disposed) throw new Error('账号 runtime 管理器已关闭')
    const existing = this.#runtimes.get(account.realm)
    if (existing !== undefined) return existing
    const building = this.#inflight.get(account.realm)
    if (building !== undefined) return building
    const pending = (async (): Promise<Runtime> => {
      // ★先让出一次微任务再进 try:工厂**同步抛错**时(async 函数体会同步跑到抛点),
      // finally 里的 in-flight 清理会早于下面的 `set` 执行,留下一个永久占位的已拒绝
      // Promise(同 realm 此后永远拿到那次失败)。让出一次后 set 必然先完成。
      await Promise.resolve()
      try {
        const runtime = await this.#options.create(account)
        if (this.#disposed) {
          // 关闭竞态:建出来即关(不把实例留在无人管理的状态)。
          runtime.dispose()
          throw new Error('账号 runtime 管理器已关闭')
        }
        this.#runtimes.set(account.realm, runtime)
        this.#accounts.set(account.realm, account)
        this.#order.push(account.realm)
        return runtime
      } catch (error) {
        throw error instanceof AccountRuntimeError ? error : new AccountRuntimeError(account.realm, error)
      } finally {
        this.#inflight.delete(account.realm)
      }
    })()
    this.#inflight.set(account.realm, pending)
    return pending
  }

  /** 已建实例的只读视图(路由面按会话反查账号时用)。 */
  get(realm: string): Runtime | undefined { return this.#runtimes.get(realm) }
  /** 该实例所属的账号上下文(路由面需要 ownerId/workspaceRoot 时用)。 */
  accountOf(realm: string): AccountContext | undefined { return this.#accounts.get(realm) }
  /** 全部已建实例(启动恢复遍历面)。 */
  realms(): readonly string[] { return [...this.#order] }
  stats(): AccountRuntimeStats {
    return { realms: [...this.#order], building: [...this.#inflight.keys()] }
  }

  /**
   * 显式回收一个账号(账号注销/运维重置)。
   *
   * 先等 in-flight 收敛,再 dispose;不存在即无操作。回收后 `forAccount` 可用同一
   * realm 重建(§5.3「删除后再次进入可重建」)。
   */
  async disposeAccount(realm: string): Promise<void> {
    const building = this.#inflight.get(realm)
    if (building !== undefined) {
      try { await building } catch { /* 装配失败同样进入回收路径 */ }
    }
    const runtime = this.#runtimes.get(realm)
    if (runtime === undefined) return
    this.#runtimes.delete(realm)
    this.#accounts.delete(realm)
    const at = this.#order.indexOf(realm)
    if (at >= 0) this.#order.splice(at, 1)
    runtime.dispose()
    this.#notify(realm)
  }

  /**
   * 进程关闭:按创建逆序回收(与装配顺序对称,§5.2 约束「probe/关停配逆」同款纪律)。
   *
   * 仍在活动(pinned)的账号**跳过并保留在册**——调用方在关停前应先等它们安静
   * (或进程退出时由宿主整体终结);不在这里强杀后台工作。返回被跳过的 realm。
   */
  disposeAll(): Promise<{ readonly disposed: readonly string[]; readonly pinned: readonly string[] }> {
    this.#disposed = true
    const disposed: string[] = []
    const pinned: string[] = []
    for (const realm of [...this.#order].reverse()) {
      const runtime = this.#runtimes.get(realm)
      if (runtime === undefined) continue
      const account = this.#accounts.get(realm)
      if (account !== undefined && this.#options.pinned?.(account, runtime) === true) { pinned.push(realm); continue }
      this.#runtimes.delete(realm)
      this.#accounts.delete(realm)
      runtime.dispose()
      disposed.push(realm)
      this.#notify(realm)
    }
    // 同步实现包装成 Promise:回收本身是同步的(dispose 是同步契约),但调用方(宿主
    // 关停序列)统一按异步处理;保留 Promise 形态以免未来引入异步回收时改签名。
    return Promise.resolve({ disposed, pinned })
  }

  /** 已关闭状态(关停后 forAccount 拒绝;探针可读)。 */
  get disposed(): boolean { return this.#disposed }
}
