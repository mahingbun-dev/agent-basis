/**
 * 账号隔离内核——AccountContext 与 MasterRegistry(60 号 WP1 的可独立验证切片)。
 *
 * 设计依据:60 号 §3.1(核心对象)、§3.2(不变量)、§5.1(AccountContext)、§5.3(MasterRegistry)。
 *
 * 为什么先做这一层:60 号 §5.2 的 AccountRuntimeManager 需要重写 plugin.ts 的装配骨架
 * (单 realm → 账号为键的多实例),而「账号解析的唯一真值」与「每账号唯一主会话」这两条
 * 不变量不依赖 runtime 生命周期,是它们的前置。本文件把它们做成纯逻辑 + 显式存储端口,
 * 使多账号正确性可以在没有任何宿主服务的情况下被单测钉住。
 *
 * 三条铁律(对应 60 号 §3.2 的 #1/#2/#3):
 * - 一切 tasks 请求先由 principal 得到 AccountContext,禁止直接传 realm 绕过;
 * - realm 是稳定账号标识(不是可改显示名),解析失败一律 fail-closed,不用默认账号兜底;
 * - 每账号至多一个 master,只能内部 `ensure`,公网创建路径一律拒。
 */

/** 一个已认证主体解析出的账号上下文(60 号 §5.1)。 */
export interface AccountContext {
  /** access 稳定账号键:realm 的唯一真值来源(不可用显示名代替)。 */
  readonly realm: string
  /** access 账号数值 id(归属台账主键;与 realm 一一对应)。 */
  readonly ownerId: number
  /** 已由 access 开通并校验存在的账号工作区绝对路径。 */
  readonly workspaceRoot: string
}

/**
 * 账号解析失败的结构化原因(60 号 §5.1:匿名、归属行缺失、工作区不匹配、目录不存在
 * 一律返回结构化错误;不得使用默认账号、固定 Mr.Ma 或进程 cwd 兜底)。
 */
export type AccountResolutionFailure =
  /** 匿名/未认证请求。 */
  | { readonly code: 'anonymous' }
  /** 认证了但查不到账号归属行。 */
  | { readonly code: 'unknownAccount'; readonly principal: string }
  /** 账号存在但其工作区目录缺失(未开通或已被移除)。 */
  | { readonly code: 'missingWorkspace'; readonly realm: string; readonly expected: string }
  /** 账号工作区与台账记录不一致(可能是篡改或迁移半途)。 */
  | { readonly code: 'workspaceMismatch'; readonly realm: string; readonly expected: string; readonly actual: string }

export type AccountResolution =
  | { readonly ok: true; readonly account: AccountContext }
  | { readonly ok: false; readonly failure: AccountResolutionFailure }

/** 解析账号所需的 access 侧事实(端口形状;本包不 import access)。 */
export interface AccountDirectory {
  /**
   * principal → 账号归属行。`undefined` 表示未认证(匿名)。
   * 归属行缺失返回 `null`(与匿名区分:前者是数据问题,后者是权限问题)。
   */
  lookup(principal: string | undefined): { realm: string; ownerId: number; workspaceRoot: string } | null | undefined
  /** 目录是否真实存在且是目录(access 登录开通时创建;本层只消费不创建)。 */
  workspaceExists(path: string): boolean
}

/**
 * 把 principal 解析成 AccountContext(60 号 §5.1 的唯一收敛实现)。
 *
 * 所有入口(HTTP/RPC/SSE 的 principal、agent 工具的 agent.session、渠道 binding)都必须
 * 经它得到账号;任何一处自行拼 realm 都是越权面。
 */
export function resolveAccount(principal: string | undefined, directory: AccountDirectory): AccountResolution {
  if (principal === undefined || principal === '') return { ok: false, failure: { code: 'anonymous' } }
  const row = directory.lookup(principal)
  // lookup 的三态语义:undefined = 未认证已在上方拦下;null = 有主体但无归属行。
  if (row === undefined || row === null) return { ok: false, failure: { code: 'unknownAccount', principal } }
  if (!row.workspaceRoot) return { ok: false, failure: { code: 'missingWorkspace', realm: row.realm, expected: '' } }
  if (!directory.workspaceExists(row.workspaceRoot)) {
    return { ok: false, failure: { code: 'missingWorkspace', realm: row.realm, expected: row.workspaceRoot } }
  }
  return { ok: true, account: { realm: row.realm, ownerId: row.ownerId, workspaceRoot: row.workspaceRoot } }
}

/** 账号解析失败的中文可行动提示(UI/工具面直接展示;不泄露其他账号信息)。 */
export function accountFailureMessage(failure: AccountResolutionFailure): string {
  switch (failure.code) {
    case 'anonymous': return '请先登录后再使用任务功能'
    case 'unknownAccount': return '当前登录身份没有对应的账号归属,请联系管理员核查账号配置'
    case 'missingWorkspace': return `账号 ${failure.realm} 的工作区尚未开通或已被移除,请联系管理员`
    case 'workspaceMismatch': return `账号 ${failure.realm} 的工作区记录与实际不一致,请联系管理员核查`
  }
}

/**
 * master 归属记录(60 号 §5.3):`realm → session → owner` 的唯一映射。
 * 实现放在 access 账本(不在普通 sessions 表加 owner 唯一约束——会话表是宿主资产)。
 */
export interface MasterRecord {
  readonly realm: string
  readonly sessionId: string
  readonly ownerId: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** MasterRegistry 的持久化端口(同步契约:与 tasks 内核的单写者语义一致)。 */
export interface MasterLedger {
  /** 按 realm 取归属行;没有返回 undefined。 */
  byRealm(realm: string): MasterRecord | undefined
  /** 按 session id 反查归属行(用于「这个会话是不是某账号的 master」的判定)。 */
  bySession(sessionId: string): MasterRecord | undefined
  /** 写入(insert or replace;调用方保证幂等)。 */
  save(record: MasterRecord): void
  /** 删除某 realm 的归属行(账号移除/运维重置;不存在即无操作)。 */
  remove(realm: string): void
  /** 列出全部归属行(启动恢复时按账号逐个恢复;观测面同用)。 */
  list(): MasterRecord[]
}

/**
 * 内存实现(单测、以及尚未接 access 账本的部署)。同步语义与 SQLite 实现一致;
 * 进程重启即清空——生产必须换持久实现(60 号 §5.3 要求重启后仍收敛到同一 master)。
 */
export class MemoryMasterLedger implements MasterLedger {
  readonly #rows = new Map<string, MasterRecord>()
  byRealm(realm: string): MasterRecord | undefined { return this.#rows.get(realm) }
  bySession(sessionId: string): MasterRecord | undefined {
    for (const row of this.#rows.values()) if (row.sessionId === sessionId) return row
    return undefined
  }
  save(record: MasterRecord): void {
    // 同 session 不得指向两个 realm:先清掉旧持有者,使 UNIQUE 语义在内存实现里同样成立。
    for (const [realm, row] of this.#rows) if (row.sessionId === record.sessionId && realm !== record.realm) this.#rows.delete(realm)
    this.#rows.set(record.realm, record)
  }
  remove(realm: string): void { this.#rows.delete(realm) }
  list(): MasterRecord[] { return [...this.#rows.values()] }
}

/** 一次 ensure 的结果:`created` 区分首次建立与幂等复用(观测与审计用)。 */
export type EnsureMasterResult =
  | { readonly ok: true; readonly record: MasterRecord; readonly created: boolean }
  /** 该账号已有一条指向**别的** session 的归属行,且调用方不是内部 ensure(fail-closed)。 */
  | { readonly ok: false; readonly reason: 'foreignMaster'; readonly existing: MasterRecord }

/**
 * 每账号唯一主会话的归属台账(60 号 §5.3)。
 *
 * 语义:
 * - `ensure` 幂等:同 realm 反复调用返回同一条记录,`created` 只在首次为 true;
 * - session id 由 `masterSessionId(realm)` 确定性派生,所以多标签页、并发首进、重启都收敛
 *   到同一会话;
 * - 删除后再次 ensure 可重建同 id(历史 Ticket 不因此改主——Ticket 记的是自己的
 *   master 来源,不依赖台账回指);
 * - **不接受**外部指定 session id:公网创建路径无法把任意会话伪装成 master。
 */
export class MasterRegistry {
  readonly #ledger: MasterLedger
  readonly #now: () => string
  readonly #idOf: (realm: string) => string

  constructor(options: {
    ledger: MasterLedger
    /** master session id 的派生函数(缺省 `orchestrator-<realm>`;测试或部署可覆盖)。 */
    idOf?: (realm: string) => string
    now?: () => string
  }) {
    this.#ledger = options.ledger
    this.#idOf = options.idOf ?? ((realm: string): string => `orchestrator-${realm}`)
    this.#now = options.now ?? ((): string => new Date().toISOString())
  }

  /** 该 realm 的确定性 master session id(不落库也能算,用于分面谓词与日志)。 */
  sessionIdOf(realm: string): string { return this.#idOf(realm) }

  /** 读取该账号的 master 归属行(不存在返回 undefined)。 */
  get(realm: string): MasterRecord | undefined { return this.#ledger.byRealm(realm) }

  /** 某个会话是否是某账号的 master;是则返回其归属行。 */
  ownerOf(sessionId: string): MasterRecord | undefined { return this.#ledger.bySession(sessionId) }

  /** 全部归属行(启动恢复面;按 realm 稳定序)。 */
  all(): MasterRecord[] { return [...this.#ledger.list()].sort((a, b) => a.realm.localeCompare(b.realm)) }

  /**
   * 确保该账号有且仅有一条 master 归属(幂等)。
   *
   * @param account 已解析的账号上下文(resolveAccount 的产物;这里再校验一次一致性)
   * @throws 当 account.realm 为空或 ownerId 非正数时(调用方绕过了 resolveAccount)
   */
  ensure(account: AccountContext): EnsureMasterResult {
    if (!account.realm) throw new Error('MasterRegistry.ensure 需要非空 realm(resolveAccount 的产物)')
    if (!Number.isInteger(account.ownerId) || account.ownerId <= 0) {
      throw new Error(`MasterRegistry.ensure 需要正数 ownerId,收到 ${String(account.ownerId)}`)
    }
    const sessionId = this.sessionIdOf(account.realm)
    const existing = this.#ledger.byRealm(account.realm)
    if (existing !== undefined) {
      // 台账里已有该 realm 的记录:同一 session 即幂等复用;不同 session 说明归属被外部
      // 改动过,不静默覆写(60 号 §5.3「删除后再次进入可重建同 ID」走的是显式 delete 路径)。
      if (existing.sessionId === sessionId) {
        if (existing.ownerId !== account.ownerId) {
          // owner 变更(账号重建/迁移):更新归属但保留 session id,createdAt 不动。
          const updated: MasterRecord = { ...existing, ownerId: account.ownerId, updatedAt: this.#now() }
          this.#ledger.save(updated)
          return { ok: true, record: updated, created: false }
        }
        return { ok: true, record: existing, created: false }
      }
      return { ok: false, reason: 'foreignMaster', existing }
    }
    const at = this.#now()
    const record: MasterRecord = { realm: account.realm, sessionId, ownerId: account.ownerId, createdAt: at, updatedAt: at }
    this.#ledger.save(record)
    return { ok: true, record, created: true }
  }

  /**
   * 删除某账号的 master 归属(账号删除、或运维显式重置)。历史 Ticket 不改主:
   * 它们记的是接受时的来源,不依赖台账回指。
   * @returns 是否确实删除了一条记录
   */
  forget(realm: string): boolean {
    if (this.#ledger.byRealm(realm) === undefined) return false
    this.#ledger.remove(realm)
    return true
  }
}

/**
 * 公网创建接口的守卫:普通 `session/create` 不得伪造 orchestrator 主会话
 * (60 号 §3.2-#3 / §5.3「公网 session/create 对 agentPreset=eterna-tasks-orchestrator
 * 一律拒绝;该 preset 标记为系统 preset」)。
 *
 * @param request 创建请求里可用于识别的字段(agentPreset 与显式 sessionId)
 * @param registry 归属台账(用于识别「伪造 orchestrator-* 形态的 id」)
 * @param orchestratorPresetId 系统 preset id(缺省 `eterna-tasks-orchestrator`)
 */
export function guardSessionCreate(
  request: { readonly agentPreset?: string | undefined; readonly sessionId?: string | undefined },
  registry: Pick<MasterRegistry, 'ownerOf' | 'sessionIdOf'>,
  orchestratorPresetId = 'eterna-tasks-orchestrator',
): { readonly allowed: true } | { readonly allowed: false; readonly reason: 'systemPreset' | 'masterSessionId' } {
  if (request.agentPreset === orchestratorPresetId) return { allowed: false, reason: 'systemPreset' }
  const id = request.sessionId
  // 形态判据:`orchestrator-<realm>` 是确定性派生,任何前缀命中的创建尝试都不是普通会话。
  if (id !== undefined && (registry.ownerOf(id) !== undefined || /^orchestrator-/.test(id))) {
    return { allowed: false, reason: 'masterSessionId' }
  }
  return { allowed: true }
}
