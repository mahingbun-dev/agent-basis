/**
 * account → Store 的 LRU 池(与 tasks/src/store/realm.ts、memory/src/account-router.ts 同构)。
 *
 * ## 为什么池化而不是每次 new
 * 每个 Store 是一次 `DatabaseSync` 打开 + WAL 初始化。收件箱扫描、花名册刷新是
 * 秒级频率的热路径,每次开库会把文件句柄和 WAL 抖动放大成可见的延迟。
 *
 * ## 为什么 fail-closed 不开库
 * `dirOf(account)` 返回 undefined 表示"解析不出这个账号的工作区"——可能是未登录
 * 解析失败、可能是账号不存在。此时**不能隐式建目录**:建出来的目录会落在
 * 错误的租户根下(甚至是错误的账号目录),而错误的分库比不工作更危险
 * (23 号 §3.1 铁律:宁可拒一次,不可跨租户写)。目录由 access 登录开通时创建。
 */
import { dirname } from 'node:path'
import { PresenceStore } from './store.ts'

/** 池构造选项。 */
export interface PresenceRealmRouterOptions {
  /** account → 工作区目录绝对路径;undefined = 解析失败(fail-closed 不开库)。 */
  readonly dirOf: (account: string) => string | undefined
  /** 实例工厂(缺省按 dir 派生 tenantRoot)。 */
  readonly create?: (dir: string, account: string) => PresenceStore
  /** 池上限(缺省 8,与 tasks 一致)。 */
  readonly maxInstances?: number
  /** 闲置关库时长 ms(缺省 10 分钟)。 */
  readonly idleMs?: number
  readonly now?: () => number
}

/** account → Store 的 LRU 池。 */
export class PresenceRealmRouter {
  readonly #dirOf: (account: string) => string | undefined
  readonly #create: (dir: string, account: string) => PresenceStore
  readonly #maxInstances: number
  readonly #idleMs: number
  readonly #now: () => number
  readonly #pool = new Map<string, { store: PresenceStore; lastUsedAt: number }>()
  #disposed = false

  constructor(options: PresenceRealmRouterOptions) {
    this.#dirOf = options.dirOf
    this.#create = options.create ?? ((dir, account) => new PresenceStore(account, { workspaceDir: dir, tenantRoot: dirname(dir) }))
    this.#maxInstances = options.maxInstances ?? 8
    this.#idleMs = options.idleMs ?? 600_000
    this.#now = options.now ?? ((): number => Date.now())
  }

  /**
  * account → Store(池内复用或新建)。
   * @param account - 账号目录名。
   * @returns 可用 Store;目录解析失败或已 dispose 时 undefined。
   */
  get(account: string): PresenceStore | undefined {
    if (this.#disposed) return undefined
    const now = this.#now()
    this.#sweepIdle(now)
    const existing = this.#pool.get(account)
    if (existing !== undefined) {
      existing.lastUsedAt = now
      // LRU 语义:重插到队尾(Map 的插入序即淘汰序)。
      this.#pool.delete(account)
      this.#pool.set(account, existing)
      return existing.store
    }
    const dir = this.#dirOf(account)
    if (dir === undefined) return undefined
    const store = this.#create(dir, account)
    if (this.#pool.size >= this.#maxInstances) {
      const oldest = this.#pool.keys().next()
      if (oldest.done !== true) this.#evict(oldest.value)
    }
    this.#pool.set(account, { store, lastUsedAt: now })
    return store
  }

  /** 已打开的库数量(观测用)。 */
  get size(): number {
    return this.#pool.size
  }

  /** 全关(插件配逆)。 */
  dispose(): void {
    this.#disposed = true
    for (const key of [...this.#pool.keys()]) this.#evict(key)
  }

  /** 逐出一个账号的库。 */
  #evict(account: string): void {
    const entry = this.#pool.get(account)
    if (entry === undefined) return
    this.#pool.delete(account)
    try {
      entry.store.close()
    } catch {
      // 已关闭/句柄失主:逐出语义是"不再复用",不是"必须关成功"。
    }
  }

  /** 回收闲置库。 */
  #sweepIdle(now: number): void {
    for (const [account, entry] of [...this.#pool.entries()]) {
      if (now - entry.lastUsedAt >= this.#idleMs) this.#evict(account)
    }
  }
}
