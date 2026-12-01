/**
 * Tasks 多账号 hub——「单次装配、按账号路由」的装配半边(60 号 WP1-b/§5.2)。
 *
 * ## 分工
 * - `createTasks(options)` 仍是**一个账号**的完整装配(store/engine/sessions/executor…),不改;
 * - 本文件把它放进 `AccountRuntimeManager`,按 `AccountContext` 惰性建实例,并以
 *   `AccountRouter` 提供「会话 → 账号 → runtime」的解析面;
 * - 宿主层的工具注册、webchat 入口、SSE/hub 因此只做一次,执行时经本 hub 分派
 *   (§5.2 约束 1/2:不得按账号重复 apply 插件,否则工具表/健康项/事件监听重名)。
 *
 * ## 为什么工厂是「账号 → TasksOptions」而不是直接 createTasks
 * 账号之间只有少数装配输入不同:realm、工作区目录、模型策略(真值在账号工作区)、
 * 名单归属。用端口把差异交给装配面表达,本文件就不需要知道 access 的任何事实
 * (依赖方向纪律:本包不 import access),测试也能用假工厂钉住生命周期语义。
 *
 * ## 启动恢复(§5.2 约束 5)
 * `warm(accounts)` 在 boot 时对**有活动工作的账号**先建实例——不能等用户再打开页面才
 * 恢复后台工单/未结算 Effects。哪些账号算「有活动」由装配面从持久台账给出(本层不猜)。
 */
import type { AccountContext } from './account.ts'
import { AccountRouter, type AccountRoute, type AccountSessionDirectory } from './account-router.ts'
import { AccountRuntimeManager, type AccountRuntimeHandle, type AccountRuntimeStats } from './account-runtime.ts'

/** 一个账号 runtime 必须提供的分派面(生产为 TasksRuntime;测试用桩)。 */
export interface AccountRuntimePort extends AccountRuntimeHandle {
  /** 本账号的 orchestrator 主会话 id(未引导时 undefined;分面谓词与 webchat 分派用)。 */
  readonly masterId: string | undefined
  /** 关停(账号显式回收或进程关闭时由管理器和 hub 调用)。 */
  dispose(): void
}

/**
 * hub 的装配端口。
 *
 * @typeParam Runtime - `createTasks` 产出的 runtime(结构上满足 {@link AccountRuntimePort})。
 */
export interface TasksHubOptions<Runtime extends AccountRuntimePort> {
  /** 账号 → 该账号的装配产物。抛错即该账号不可用(管理器不缓存失败,可重试)。 */
  readonly create: (account: AccountContext) => Runtime | Promise<Runtime>
  /** 会话归属解析(glue 按 access 会话归属注入;fail-closed,查不到返回 undefined)。 */
  readonly directory: AccountSessionDirectory
  /** 该账号是否仍有活动工作(open Assignment/未结算 Effects/活跃 SSE);disposeAll 只跳过它。 */
  readonly pinned?: (account: AccountContext, runtime: Runtime) => boolean
  /** 实例建好并登记后回调(装配面在此挂每账号的事件订阅/健康项;异常不外溢装配)。 */
  readonly onCreate?: (account: AccountContext, runtime: Runtime) => void
  /** 实例被回收时的观测回调(健康/审计;不外溢异常)。 */
  readonly onDispose?: (realm: string) => void
}

/** hub 的聚合观测面(健康项/日志/审计必须带 realm,§5.2 约束 3)。 */
export interface TasksHubView {
  /** 已建实例的 realm(按创建序)。 */
  readonly realms: readonly string[]
  /** 正在装配中的 realm(并发首进的 in-flight 窗口)。 */
  readonly building: readonly string[]
  /** 每账号的 master 会话 id(未引导的账号为 undefined;webchat 分派与探针用)。 */
  readonly masters: Readonly<Record<string, string | undefined>>
}

/**
 * 多账号 hub(§5.2 的装配半边)。
 *
 * ## 生命周期
 * - 懒建:首个工具调用/首条 webchat 消息时按账号建;
 * - 并发共享 in-flight(`AccountRuntimeManager` 语义,绝不双建);
 * - 账号显式回收 `disposeAccount(realm)`(注销/运维重置),之后可重建;
 * - 进程关闭 `dispose()`:按创建逆序回收,跳过 pinned(活动账号)。
 */
export class TasksHub<Runtime extends AccountRuntimePort> {
  readonly #manager: AccountRuntimeManager<Runtime>
  readonly #router: AccountRouter<Runtime>

  constructor(options: TasksHubOptions<Runtime>) {
    const onCreate = options.onCreate
    this.#manager = new AccountRuntimeManager<Runtime>({
      // create 外层包一层 onCreate:实例**登记后**才回调(订阅方能直接用 hub.get 反查),
      // 回调异常不外溢(同 onDispose 纪律:观测面故障不得连带装配失败)。
      create: async (account) => {
        const runtime = await options.create(account)
        return runtime
      },
      ...(options.pinned === undefined ? {} : { pinned: options.pinned }),
      ...(options.onDispose === undefined ? {} : { onDispose: options.onDispose }),
    })
    this.#router = new AccountRouter<Runtime>({ manager: this.#manager, directory: options.directory })
    this.#onCreate = onCreate
  }

  readonly #onCreate: ((account: AccountContext, runtime: Runtime) => void) | undefined

  /** 实例登记后运行 onCreate(供 forAccount 各路径统一调用)。 */
  #announce(account: AccountContext, runtime: Runtime): Runtime {
    try { this.#onCreate?.(account, runtime) } catch { /* 观测面异常不外溢装配 */ }
    return runtime
  }

  /** 该会话所属账号(不装配 runtime;分面谓词用,同步)。 */
  accountOf(sessionId: string): AccountContext | undefined { return this.#router.accountOf(sessionId) }

  /** 取/建该会话所属账号的 runtime(fail-closed:解析失败不回落默认账号)。 */
  async forSession(sessionId: string): Promise<AccountRoute<Runtime>> {
    const route = await this.#router.route(sessionId)
    return route.ok ? { ok: true, account: route.account, runtime: this.#announce(route.account, route.runtime) } : route
  }

  /** 按账号取 runtime(启动恢复/运维面;仍走同一惰性与 in-flight 语义)。 */
  async forAccount(account: AccountContext): Promise<Runtime> {
    return this.#announce(account, await this.#manager.forAccount(account))
  }

  /** 已建实例(路由面按 realm 反查)。 */
  get(realm: string): Runtime | undefined { return this.#manager.get(realm) }

  /** 该账号的 orchestrator 主会话 id(未建实例/未引导时 undefined)。 */
  masterOf(realm: string): string | undefined { return this.#manager.get(realm)?.masterId }

  /**
   * 会话是否某账号的 orchestrator 主会话。
   *
   * 分面谓词用它(§5.2 约束 2「执行时按 agent.session 动态解析」):`masterId` 与
   * `masterSessionId(realm)` 在会话引导后应一致,但引导可能晚于注册——本判定以实例
   * 为准,实例未建时退回确定性派生(`orchestrator-<realm>`),两条路径语义相同。
   */
  isMasterSession(sessionId: string): boolean {
    const account = this.#router.accountOf(sessionId)
    if (account === undefined) return false
    const master = this.#manager.get(account.realm)?.masterId
    return master === undefined ? sessionId === `orchestrator-${account.realm}` : sessionId === master
  }

  /**
   * 启动恢复:为给定账号预建实例(有活动工单/未结算 Effects 的账号必须走过来)。
   *
   * @returns 装配成功的 realm 与失败明细(失败不阻断其他账号,逐个隔离)。
   */
  async warm(accounts: readonly AccountContext[]): Promise<{
    readonly warmed: readonly string[]
    readonly failed: readonly { readonly realm: string; readonly detail: string }[]
  }> {
    const warmed: string[] = []
    const failed: { realm: string; detail: string }[] = []
    // 逐个串行:启动期的失败要能定位到账号,并发只会在日志里互相掩盖;数量是账号级(个位)。
    for (const account of accounts) {
      try {
        await this.forAccount(account)
        warmed.push(account.realm)
      } catch (error) {
        failed.push({ realm: account.realm, detail: error instanceof Error ? error.message : String(error) })
      }
    }
    return { warmed, failed }
  }

  /** 显式回收一个账号(注销/运维重置;之后再进入可重建)。 */
  disposeAccount(realm: string): Promise<void> { return this.#manager.disposeAccount(realm) }

  /** 进程关闭:逆序回收非活动账号(返回被回收与被跳过/realm)。 */
  dispose(): Promise<{ readonly disposed: readonly string[]; readonly pinned: readonly string[] }> {
    return this.#manager.disposeAll()
  }

  /** 聚合观测面(健康/日志键必须带 realm:每账号一项,不认领同名全局健康项)。 */
  view(): TasksHubView {
    const stats: AccountRuntimeStats = this.#manager.stats()
    const masters: Record<string, string | undefined> = {}
    for (const realm of stats.realms) masters[realm] = this.#manager.get(realm)?.masterId
    return { realms: stats.realms, building: stats.building, masters }
  }
}
