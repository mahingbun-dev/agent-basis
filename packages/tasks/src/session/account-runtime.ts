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
 * - 回收口径(60 号 §5.2 约束 3/4:活动期间禁止逐出):闲置回收(`idleMs`)与容量回收
 *   (`maxRealms`,LRU)**都跳过 pinned 实例**——活动判定(open Assignment/未结算 Effects/
 *   活跃 SSE)由装配面经 `pinned` 端口给出(生产由 `multi-plugin` 按 runtime 自身状态判定);
 *   回收 = 清理订阅 → 从在册表摘除(阻止同 realm 新组装)→ `await runtime.dispose()`
 *   (createTasks 的 dispose 内含 effects drain 与 executor shutdown 的有界等待)→ 关 sqlite;
 * - 账号显式回收 `disposeAccount(realm)`(注销/运维重置,不看 pinned,但同样**串行 await**
 *   在飞装配收敛与 dispose 完成);进程关闭 `disposeAll()`:缺省跳过 pinned,装配面在进程
 *   关闭时应传 `{ includePinned: true }` 做全量回收(串行 await 每个 runtime 的 dispose,
 *   关停必须关库,与单账号形态一致)。
 */
import type { AccountContext } from './account.ts'

/** 一个账号的 runtime 实例(形状由工厂决定;管理器只当黑盒持有)。 */
export interface AccountRuntimeHandle {
  readonly realm: string
  /** 关停实例:可异步完成(createTasks 等待 effects drain 与 executor shutdown 后再关库)。 */
  dispose(): void | Promise<void>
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
   * 闲置回收与容量回收都跳过 pinned 实例;`disposeAll()` 缺省也跳过(传
   * `{ includePinned: true }` 做关停全量回收)。
   */
  readonly pinned?: (account: AccountContext, runtime: Runtime) => boolean
  /** 实例登记后回调(订阅事件/健康项);返回 disposer 时在实例被回收时调用。异常不外溢。 */
  readonly onCreate?: (account: AccountContext, runtime: Runtime) => void | (() => void)
  /** 实例被回收时的观测回调(日志/审计;不外溢异常)。 */
  readonly onDispose?: (realm: string) => void
  /** runtime 池上限(缺省 8;正整数);超出按 LRU(最久未使用且非 pinned)回收。 */
  readonly maxRealms?: number
  /** 闲置回收时长 ms(缺省 600_000);推进时钟后的下一次 forAccount 触发惰性回收。 */
  readonly idleMs?: number
  /** 时钟注入(闲置/LRU 判定;缺省 Date.now)。 */
  readonly now?: () => number
}
/** 闲置回收候选快照:realm + 判定时的实例与 lastUsedAt(await 后须逐项复核)。 */
interface ReapCandidate<Runtime extends AccountRuntimeHandle> {
  readonly realm: string
  readonly runtime: Runtime
  readonly lastUsedAt: number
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
  readonly #lastUsedAt = new Map<string, number>()
  readonly #cleanups = new Map<string, () => void>()
  readonly #evictions = new Map<string, Promise<boolean>>()
  /** 每 realm 进行中的 dispose Promise:同 realm 新组装必须等它收敛后再建。 */
  readonly #disposals = new Map<string, Promise<void>>()
  readonly #evicting = new Set<string>()
  readonly #evictedInFlight = new Set<string>()
  /**
   * 交付保护(M-1b):每 realm 的进行中 forAccount 计数。调用进入即登记、
   * 直到调用方 promise 反应执行完才释放;期间该 realm 不参与闲置/容量回收,
   * 保证并发首建超限时不会把刚交给调用方的实例先行 dispose 掉。
   */
  readonly #protected = new Map<string, number>()
  #protectionTotal = 0
  /** 单飞容量收敛任务(保护全部释放后按 LRU 把池收回到 maxRealms 以内)。 */
  #reconciling: Promise<void> | undefined
  readonly #maxRealms: number
  readonly #idleMs: number
  readonly #now: () => number
  #disposed = false

  /** 统一关停态断言(方法内读取避免 TS 跨 await 收窄误判)。 */
  #assertOpen(): void {
    if (this.#disposed) throw new Error('账号 runtime 管理器已关闭')
  }

  /** 交付保护登记/释放(计数按 realm,释放到 0 且无其它在途交付时统一收敛容量)。 */
  #protect(realm: string): void {
    this.#protected.set(realm, (this.#protected.get(realm) ?? 0) + 1)
    this.#protectionTotal += 1
  }

  #isProtected(realm: string): boolean {
    return (this.#protected.get(realm) ?? 0) > 0
  }

  #releaseProtection(realm: string): void {
    const count = this.#protected.get(realm)
    if (count === undefined) return
    if (count <= 1) this.#protected.delete(realm)
    else this.#protected.set(realm, count - 1)
    this.#protectionTotal -= 1
    if (this.#protectionTotal === 0) this.#scheduleReconcile()
  }

  /**
   * 容量统一收敛(M-1b):保护区内的实例一律跳过;等所有在途交付都释放保护后
   * 再由最后释放者把池收回到 maxRealms 以内(#evictOverCap 同步阶段即摘表)。
   */
  #scheduleReconcile(): void {
    if (this.#disposed || this.#protectionTotal > 0) return
    if (this.#reconciling !== undefined) return
    if (this.#runtimes.size <= this.#maxRealms) return
    const run: Promise<void> = this.#evictOverCap(undefined).catch(() => undefined).finally(() => {
      if (this.#reconciling === run) this.#reconciling = undefined
      // 收敛等待期间可能又有新实例登记/保护释放:若仍超限再补一次。
      if (!this.#disposed && this.#protectionTotal === 0 && this.#runtimes.size > this.#maxRealms) {
        this.#scheduleReconcile()
      }
    })
    this.#reconciling = run
  }

  /** 观测回调(异常吞掉:回收失败不得连带宿主关停失败)。 */
  #notify(realm: string): void {
    try { this.#options.onDispose?.(realm) } catch { /* 观测面异常不外溢 */ }
  }

  constructor(options: AccountRuntimeManagerOptions<Runtime>) {
    const maxRealms = options.maxRealms ?? 8
    if (!Number.isInteger(maxRealms) || maxRealms < 1) {
      throw new Error(`账号 runtime 池上限非法(maxRealms=${String(options.maxRealms)}):必须是正整数`)
    }
    const idleMs = options.idleMs ?? 600_000
    if (!Number.isFinite(idleMs) || idleMs < 0) {
      throw new Error(`账号 runtime 闲置回收时长非法(idleMs=${String(options.idleMs)}):必须是非负数`)
    }
    this.#options = options
    this.#maxRealms = maxRealms
    this.#idleMs = idleMs
    this.#now = options.now ?? ((): number => Date.now())
  }

  #isPinned(realm: string, runtime: Runtime): boolean {
    const account = this.#accounts.get(realm)
    if (account === undefined) return false
    try {
      return this.#options.pinned?.(account, runtime) === true
    } catch {
      // pinned 判定异常时保守视为不可回收(不拆可能有活动工作的账号)。
      return true
    }
  }

  /** 等待并吞掉一个 runtime 的 dispose 错误(观测异常不外溢,关停不得半途而废)。 */
  async #disposeHandle(realm: string, runtime: Runtime): Promise<void> {
    try {
      await runtime.dispose()
    } catch (error) {
      console.warn(`[tasks] 账号 runtime「${realm}」dispose 失败:${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 从在册表移除并销毁一个 runtime(清理订阅 → await dispose → 通知)。
   *
   * 在册表摘除、订阅清理同步完成(先停新活:同 realm 的 forAccount 会看到
   * `#disposals` 并等回收结束后再重建);dispose 可异步(等待写入排空),并以
   * `#disposals` 登记,确保同 realm 不会并发/重入 dispose。
   */
  #removeRuntime(realm: string, runtime: Runtime): Promise<void> {
    this.#runtimes.delete(realm)
    this.#accounts.delete(realm)
    this.#lastUsedAt.delete(realm)
    const at = this.#order.indexOf(realm)
    if (at >= 0) this.#order.splice(at, 1)
    const cleanup = this.#cleanups.get(realm)
    this.#cleanups.delete(realm)
    if (cleanup !== undefined) {
      try { cleanup() } catch { /* 订阅清理异常不外溢 */ }
    }
    const disposal = (async (): Promise<void> => {
      await this.#disposeHandle(realm, runtime)
      this.#notify(realm)
    })().finally(() => {
      if (this.#disposals.get(realm) === disposal) this.#disposals.delete(realm)
    })
    this.#disposals.set(realm, disposal)
    return disposal
  }

  /** 惰性闲置回收候选(同步快照;await 回收前须经 #stillReapable 逐项复核)。 */
  #idleCandidates(now: number, keepRealm: string): ReapCandidate<Runtime>[] {
    const expired: ReapCandidate<Runtime>[] = []
    for (const realm of [...this.#order]) {
      if (realm === keepRealm) continue
      if (this.#isProtected(realm)) continue
      if (this.#evicting.has(realm) || this.#disposals.has(realm) || this.#inflight.has(realm)) continue
      const last = this.#lastUsedAt.get(realm)
      if (last === undefined || now - last <= this.#idleMs) continue
      const runtime = this.#runtimes.get(realm)
      if (runtime === undefined || this.#isPinned(realm, runtime)) continue
      expired.push({ realm, runtime, lastUsedAt: last })
    }
    return expired
  }

  /** 候选在 await 窗口后是否仍满足回收条件(实例同一/未被刷新/未 pin/非装配中/非回收中)。 */
  #stillReapable(candidate: ReapCandidate<Runtime>): boolean {
    const { realm, runtime, lastUsedAt } = candidate
    if (this.#runtimes.get(realm) !== runtime) return false
    if (this.#lastUsedAt.get(realm) !== lastUsedAt) return false
    if (this.#isProtected(realm)) return false
    if (this.#evicting.has(realm) || this.#disposals.has(realm) || this.#inflight.has(realm)) return false
    if (this.#isPinned(realm, runtime)) return false
    return true
  }

  /** 串行 await 回收候选实例(每步 await 后对后续候选重新校验,防止窗口内复活/pin 被误关)。 */
  async #reapCandidates(candidates: readonly ReapCandidate<Runtime>[]): Promise<void> {
    for (const candidate of candidates) {
      if (!this.#stillReapable(candidate)) continue
      await this.#removeRuntime(candidate.realm, candidate.runtime)
    }
  }

  /** 惰性闲置回收:超过 idleMs 未使用且非 pinned 的实例(跳过本次访问中的 realm);串行 await。 */
  async #reapIdle(now: number, keepRealm: string): Promise<void> {
    await this.#reapCandidates(this.#idleCandidates(now, keepRealm))
  }

  /**
   * 容量回收:池超过上限时按 LRU(最久未使用且非 pinned)回收;串行 await。
   *
   * M-1b:容量只统计已登记实例;正在装配收尾(#inflight)、正在回收(#evicting/
   * #disposals)、处于交付保护窗口(#protected)的实例跳过——不能在另一个 #build
   * 的 await 窗口里把尚未返回调用方的实例逐出并 dispose。每次 await 后重新选候选,
   * 候选资格始终按最新状态判定;并发首建超限的收敛由保护释放后的 #scheduleReconcile
   * 统一收尾。
   */
  async #evictOverCap(keepRealm: string | undefined): Promise<void> {
    while (this.#runtimes.size > this.#maxRealms) {
      let candidate: string | undefined
      let oldest = Number.POSITIVE_INFINITY
      for (const realm of this.#order) {
        if (realm === keepRealm) continue
        if (this.#isProtected(realm)) continue
        if (this.#inflight.has(realm) || this.#evicting.has(realm) || this.#disposals.has(realm)) continue
        const runtime = this.#runtimes.get(realm)
        if (runtime === undefined || this.#isPinned(realm, runtime)) continue
        const last = this.#lastUsedAt.get(realm) ?? 0
        if (last < oldest) {
          oldest = last
          candidate = realm
        }
      }
      if (candidate === undefined) break
      const runtime = this.#runtimes.get(candidate)
      if (runtime !== undefined) await this.#removeRuntime(candidate, runtime)
    }
  }

  #isDisposed(): boolean {
    return this.#disposed
  }

  /** 装配路径上的存活/归属复核(防 await 窗口内被 disposeAll 或其它回收动作摘除)。 */
  #assertSettled(realm: string, runtime: Runtime): void {
    if (this.#disposed) throw new Error('账号 runtime 管理器已关闭')
    if (this.#evicting.has(realm)) {
      throw new Error(`账号 runtime「${realm}」在装配期间被回收(fail-closed)`)
    }
    if (this.#runtimes.get(realm) !== runtime) {
      throw new Error(`账号 runtime「${realm}」已失效(装配完成前被回收)`)
    }
  }

  async #build(account: AccountContext): Promise<Runtime> {
    // ★先让出一次微任务再进 try:工厂**同步抛错**时(async 函数体会同步跑到抛点),
    // finally 里的 in-flight 清理会早于下面的 `set` 执行,留下一个永久占位的已拒绝
    // Promise(同 realm 此后永远拿到那次失败)。让出一次后 set 必然先完成。
    await Promise.resolve()
    let runtime: Runtime | undefined
    try {
      if (this.#disposed) throw new Error('账号 runtime 管理器已关闭')
      if (this.#evicting.has(account.realm)) {
        this.#evictedInFlight.add(account.realm)
        throw new Error(`账号 runtime「${account.realm}」在装配期间被回收(fail-closed)`)
      }
      runtime = await this.#options.create(account)
      // 经方法读取而非直接读字段:避免 TS 把此前 `if (this.#disposed)` 的收窄带到 await 之后。
      if (this.#isDisposed()) {
        // 关闭竞态:建出来即关(等待 dispose 完成后才判失败,不把实例留在无人管理的状态)。
        await this.#disposeHandle(account.realm, runtime)
        runtime = undefined
        throw new Error('账号 runtime 管理器已关闭')
      }
      if (this.#evicting.has(account.realm)) {
        // 回收竞态:建出即关,不登记(否则会留下刚被逐出的实例)。
        await this.#disposeHandle(account.realm, runtime)
        runtime = undefined
        this.#evictedInFlight.add(account.realm)
        throw new Error(`账号 runtime「${account.realm}」在装配期间被回收(fail-closed)`)
      }
      this.#runtimes.set(account.realm, runtime)
      this.#accounts.set(account.realm, account)
      this.#order.push(account.realm)
      const now = this.#now()
      this.#lastUsedAt.set(account.realm, now)
      let cleanup: void | (() => void)
      try {
        cleanup = this.#options.onCreate?.(account, runtime)
      } catch {
        cleanup = undefined
      }
      if (typeof cleanup === 'function') this.#cleanups.set(account.realm, cleanup)
      await this.#reapIdle(now, account.realm)
      this.#assertSettled(account.realm, runtime)
      await this.#evictOverCap(account.realm)
      // M-1b:回收阶段含 await(异步 dispose),返回前必须复查实例仍归本装配持有。
      this.#assertSettled(account.realm, runtime)
      return runtime
    } catch (error) {
      throw error instanceof AccountRuntimeError ? error : new AccountRuntimeError(account.realm, error)
    } finally {
      this.#inflight.delete(account.realm)
    }
  }

  /**
   * 取该账号的 runtime(懒建;并发共享 in-flight)。
   *
   * M-1b:调用进入即登记交付保护,返回给调用方的 promise 反应执行完后才释放
   * (释放后若池超限触发统一收敛),保证并发首建超限不返回已 dispose 的实例。
   *
   * @throws AccountRuntimeError 装配失败时(带 realm 与原始原因)。
   * @throws Error 管理器已 dispose 后调用。
   */
  forAccount(account: AccountContext): Promise<Runtime> {
    let resolve!: (runtime: Runtime) => void
    let reject!: (error: unknown) => void
    const result = new Promise<Runtime>((res, rej) => {
      resolve = res
      reject = rej
    })
    this.#protect(account.realm)
    this.#acquire(account).then(
      (runtime) => {
        // 先 resolve(调用方对 result 的 promise 反应此刻入队),再把保护释放排到
        // 其后一个微任务:交付窗口内实例不会被容量/闲置回收逐出。
        resolve(runtime)
        queueMicrotask(() => { this.#releaseProtection(account.realm) })
      },
      (error: unknown) => {
        this.#releaseProtection(account.realm)
        reject(error)
      },
    )
    return result
  }

  async #acquire(account: AccountContext): Promise<Runtime> {
    for (;;) {
      this.#assertOpen()
      // 与回收互斥:该 realm 正在回收时等它收敛后再判定(不把刚回收的实例交回调用方)。
      const evicting = this.#evictions.get(account.realm)
      if (evicting !== undefined) {
        try { await evicting } catch { /* 回收结果不阻断后续重试 */ }
        continue
      }
      const disposing = this.#disposals.get(account.realm)
      if (disposing !== undefined) {
        try { await disposing } catch { /* dispose 错误已在回收侧记录;等待收敛后可重建 */ }
        continue
      }
      const existing = this.#runtimes.get(account.realm)
      if (existing !== undefined) {
        if (this.#inflight.has(account.realm)) {
          const building = this.#inflight.get(account.realm)
          if (building !== undefined) return building
        }
        const now = this.#now()
        this.#lastUsedAt.set(account.realm, now)
        const idle = this.#idleCandidates(now, account.realm)
        if (idle.length > 0) {
          await this.#reapCandidates(idle)
          this.#assertOpen()
          if (this.#runtimes.get(account.realm) === existing) {
            if (this.#runtimes.size > this.#maxRealms) {
              // M-1b:existing 分支发现池超限也触发容量回收(keepRealm 保留本次访问实例)。
              await this.#evictOverCap(account.realm)
              this.#assertOpen()
              if (this.#runtimes.get(account.realm) !== existing) continue
            }
            return existing
          }
          continue
        }
        if (this.#runtimes.size > this.#maxRealms) {
          await this.#evictOverCap(account.realm)
          this.#assertOpen()
          if (this.#runtimes.get(account.realm) !== existing) continue
        }
        return existing
      }
      const building = this.#inflight.get(account.realm)
      if (building !== undefined) return building
      const now = this.#now()
      const idle = this.#idleCandidates(now, account.realm)
      if (idle.length > 0) {
        await this.#reapCandidates(idle)
        // await 后重新判定:回收/关闭/并发装配可能已在等待期间发生。
        continue
      }
      this.#assertOpen()
      if (this.#evictions.has(account.realm) || this.#disposals.has(account.realm)) continue
      const pending = this.#build(account)
      this.#inflight.set(account.realm, pending)
      return pending
    }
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

  async #evict(realm: string): Promise<boolean> {
    this.#evicting.add(realm)
    let reclaimed = false
    try {
      const building = this.#inflight.get(realm)
      if (building !== undefined) {
        // 等装配收敛:装配体见到 evicting 会自弃并标记 evictedInFlight;若已成功登记则下方移除。
        try { await building } catch { /* 装配失败/被回收:继续按状态判定 */ }
      }
      if (this.#evictedInFlight.delete(realm)) reclaimed = true
      const runtime = this.#runtimes.get(realm)
      if (runtime !== undefined) {
        await this.#removeRuntime(realm, runtime)
        reclaimed = true
      }
      // 若该 realm 另有进行中的回收(如 disposeAll),等它收敛后再返回。
      const disposing = this.#disposals.get(realm)
      if (disposing !== undefined) {
        try { await disposing } catch { /* 错误已在回收侧记录 */ }
      }
      return reclaimed
    } finally {
      this.#evicting.delete(realm)
    }
  }

  /**
   * 显式回收一个账号(账号注销/运维重置/容量逐出)。
   *
   * 先等 in-flight 收敛并阻止同 realm 新装配,再 dispose;回收后 `forAccount` 可用
   * 同一 realm 重建(§5.3「删除后再次进入可重建」)。
   *
   * @returns 是否真的回收了一个在册/装配中的实例(不存在返回 false)。
   */
  disposeAccount(realm: string): Promise<boolean> {
    const running = this.#evictions.get(realm)
    if (running !== undefined) return running
    const task = this.#evict(realm)
    this.#evictions.set(realm, task)
    const cleanup = (): void => {
      if (this.#evictions.get(realm) === task) this.#evictions.delete(realm)
    }
    void task.then(cleanup, cleanup)
    return task
  }

  /**
   * 进程关闭:按创建逆序回收(与装配顺序对称,§5.2 约束「probe/关停配逆」同款纪律)。
   *
   * 缺省跳过仍在活动(pinned)的账号并保留在册(返回它们的 realm);装配面的进程关停
   * 应传 `{ includePinned: true }` 做**全量**回收(60 号 §5.2 约束 4「进程关闭时全量
   * dispose」:关停必须把每个账号的库句柄与后台执行一并收掉,与单账号形态一致;
   * 「活动期间禁止逐出」约束的是闲置/容量回收,不是进程关闭)。
   */
  async disposeAll(options: { readonly includePinned?: boolean } = {}): Promise<{
    readonly disposed: readonly string[]
    readonly pinned: readonly string[]
  }> {
    this.#disposed = true
    const includePinned = options.includePinned === true
    const disposed: string[] = []
    const pinned: string[] = []
    // M-1c:先等在飞装配收敛(新建实例见到 #disposed 会自弃;已登记的随后由下方逆序回收)。
    await Promise.allSettled([...this.#inflight.values()])
    for (const realm of [...this.#order].reverse()) {
      const runtime = this.#runtimes.get(realm)
      if (runtime === undefined) continue
      if (!includePinned && this.#isPinned(realm, runtime)) { pinned.push(realm); continue }
      // 串行 await:一个账号先排空写入并关库,再回收下一个(不并发关多个库)。
      await this.#removeRuntime(realm, runtime)
      disposed.push(realm)
    }
    // 已在飞(先于 disposeAll 启动或等待装配期间产生)的回收同样等待收敛。
    for (const disposal of [...this.#disposals.values()]) {
      try { await disposal } catch { /* 错误已在回收侧记录 */ }
    }
    return { disposed, pinned }
  }

  /** 已关闭状态(关停后 forAccount 拒绝;探针可读)。 */
  get disposed(): boolean { return this.#disposed }
}
