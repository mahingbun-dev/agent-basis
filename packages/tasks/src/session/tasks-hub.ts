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
  /** 关停(账号显式回收或进程关闭时由管理器和 hub 调用;可异步,管理器和 hub 串行 await)。 */
  dispose(): void | Promise<void>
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
  /** 该账号是否仍有活动工作(open Assignment/未结算 Effects/活跃 SSE);闲置/容量回收跳过它。 */
  readonly pinned?: (account: AccountContext, runtime: Runtime) => boolean
  /**
   * 实例建好并登记后回调(装配面在此挂每账号的事件订阅/健康项;异常不外溢装配)。
   * 返回 disposer 时在实例被回收时调用(退订监听器)。
   */
  readonly onCreate?: (account: AccountContext, runtime: Runtime) => void | (() => void)
  /** 实例被回收时的观测回调(健康/审计;不外溢异常)。 */
  readonly onDispose?: (realm: string) => void
  /** runtime 池上限(缺省 8;正整数;超出按 LRU 回收非 pinned 实例)。 */
  readonly maxRealms?: number
  /** 闲置回收时长 ms(缺省 600_000;惰性回收触发在 forAccount/forSession)。 */
  readonly idleMs?: number
  /** 时钟注入(闲置/LRU 判定;缺省 Date.now)。 */
  readonly now?: () => number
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
 * - 账号显式回收 `disposeAccount(realm)`(注销/运维重置,串行 await dispose 完成),之后可重建;
 * - 闲置/容量回收(`idleMs`/`maxRealms`,LRU)跳过 pinned(活动账号,§5.2 约束 3),
 *   逐个串行 await dispose(先停新活,再等写入排空,最后关库);
 * - 进程关闭 `dispose()`:按创建逆序**全量**回收(含活动账号——串行 await 每个
 *   runtime 的 dispose,关停必须关库,与单账号形态一致;「活动期间禁止逐出」约束的是
 *   闲置/容量回收)。
 */
export class TasksHub<Runtime extends AccountRuntimePort> {
  readonly #manager: AccountRuntimeManager<Runtime>
  readonly #router: AccountRouter<Runtime>

  constructor(options: TasksHubOptions<Runtime>) {
    this.#manager = new AccountRuntimeManager<Runtime>({
      create: options.create,
      ...(options.pinned === undefined ? {} : { pinned: options.pinned }),
      ...(options.onCreate === undefined ? {} : { onCreate: options.onCreate }),
      ...(options.onDispose === undefined ? {} : { onDispose: options.onDispose }),
      ...(options.maxRealms === undefined ? {} : { maxRealms: options.maxRealms }),
      ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.#router = new AccountRouter<Runtime>({ manager: this.#manager, directory: options.directory })
  }

  /** 该会话所属账号(不装配 runtime;分面谓词用,同步)。 */
  accountOf(sessionId: string): AccountContext | undefined { return this.#router.accountOf(sessionId) }

  /** 取/建该会话所属账号的 runtime(fail-closed:解析失败不回落默认账号)。 */
  async forSession(sessionId: string): Promise<AccountRoute<Runtime>> {
    const route = await this.#router.route(sessionId)
    return route
  }

  /** 按账号取 runtime(启动恢复/运维面;仍走同一惰性与 in-flight 语义)。 */
  async forAccount(account: AccountContext): Promise<Runtime> {
    return this.#manager.forAccount(account)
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

  /** 显式回收一个账号(注销/运维重置;之后再进入可重建);返回是否回收了在册/装配中实例。 */
  disposeAccount(realm: string): Promise<boolean> { return this.#manager.disposeAccount(realm) }

  /**
   * 进程关闭:逆序**全量**回收(含活动账号)。返回被回收的 realm;`pinned` 恒为空
   * (保留字段只为兼容旧调用方形状)。
   */
  dispose(): Promise<{ readonly disposed: readonly string[]; readonly pinned: readonly string[] }> {
    return this.#manager.disposeAll({ includePinned: true })
  }

  /** 聚合观测面(健康/日志键必须带 realm:每账号一项,不认领同名全局健康项)。 */
  view(): TasksHubView {
    const stats: AccountRuntimeStats = this.#manager.stats()
    const masters: Record<string, string | undefined> = {}
    for (const realm of stats.realms) masters[realm] = this.#manager.get(realm)?.masterId
    return { realms: stats.realms, building: stats.building, masters }
  }
}
