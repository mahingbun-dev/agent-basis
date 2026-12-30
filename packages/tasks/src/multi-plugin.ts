/**
 * 多账号插件装配——`defineMultiAccountTasksPlugin`(60 号 WP1-b/§5.2 的宿主落点)。
 *
 * ## 与 `defineTasksPlugin` 的关系
 * - `defineTasksPlugin`(单账号)保持**逐字不变**:它仍是 base/单租户部署与测试的形态,
 *   所有既有 boot/工具/健康断言不动;
 * - 本文件的工厂是 opt-in 的多账号形态:同一宿主里只 apply 一次(§5.2 约束 1),
 *   内部用 `TasksHub` 按账号惰性建 `createTasks` 实例,工具/webchat/section 各注册一次
 *   (约束 2),健康与审计键带 realm(约束 3)。
 *
 * ## 开启条件(装配面显式给)
 * `accounts` 端口在位才进入多账号形态:装配面从 access 持久台账给出「启动时需要恢复的
 * 账号」与「会话 → 账号」的解析(dirOf/sessionOwner 的账号化对应)。缺席时本工厂退回
 * 单账号委托(`defineTasksPlugin(config)`),所以同一个 super 模板行不需要区分形态。
 *
 * ## service 面(`ctx.tasks`)
 * 多账号下 `ctx.tasks` 是**聚合服务**:`realm` 恒 `'*'`(不冒充某个账号),`health()`
 * 逐账号聚合(键 = `tasks:<realm>`),`stats()` 只给多账号总览——单账号的 `engine`/
 * `settingsFace` 等域面**不伪造**:消费方必须按账号经本服务的 `hub` 取。这是刻意的:
 * 60 号 §3.2 明确的越权面正是「一个全局 engine 让所有账号共用」。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  assertSupportedScheduleSource, isValidRealmName, resolveMaxRealms, TASKS_PLUGIN_NAME, TASKS_SERVICE_ID, createTasks,
  type TasksOptions, type TasksRuntime,
} from './plugin.ts'
import { TasksHub } from './session/tasks-hub.ts'
import type { AccountContext } from './session/account.ts'
import { perAccountOptions, type MultiAccountOptions } from './session/multi-account.ts'
import type { AccountSessionDirectory } from './session/account-router.ts'
import { masterSessionId } from './session/sessions.ts'
import { createModelPolicyFace, type ModelPolicyFace } from './policy/model-policy-face.ts'
import { TasksRealmFailure, type TasksSettingsFace } from './policy/face.ts'
import { installMultiAccountWebchat, multiAccountActiveTickets, routedOrchestratorTools, toolVisibleOn } from './session/multi-account-wiring.ts'
import type { OrchestratorToolsHost } from './tools/orchestrator.ts'
import { toDshTool } from './tools/tool.ts'
import { createScopedToolRegistry, type ScopedToolRegistry } from './tools/scoped.ts'
import { Prompts } from './session/prompts.ts'
import { webchatMasterScope } from './sources/webchat.ts'
import { ACTIVE_TICKETS_SECTION_NAME } from './session/sections.ts'
import type { Settings } from './policy/settings.ts'
import type { DomainEvent } from './core/index.ts'

/** 多账号插件的配置(基础装配选项 + 账号接线;跨账号差异全部经 ports 表达)。 */
export interface MultiAccountTasksConfig extends TasksOptions {
  /**
   * 账号接线(在位 = 多账号形态;缺席 = 退回单账号 `defineTasksPlugin(config)`)。
   * `accounts` 与 `directory` 必填:前者决定启动恢复面,后者决定会话归属解析。
   */
  readonly multiAccount?: MultiAccountOptions & { readonly directory: AccountSessionDirectory }
}

/** `ctx.tasks` 的多账号聚合面(刻意不含 engine——域面按账号取;设置/模型策略面按 realm 分派)。 */
export interface TasksHubWorld {
  readonly id: typeof TASKS_SERVICE_ID
  /** 恒 `'*'`:聚合服务不冒充任何账号的 realm(单账号域面见 hub.get(realm))。 */
  readonly realm: '*'
  /** 账号 runtime 分派面(工具编排与运维面用)。 */
  readonly hub: TasksHub<TasksRuntime>
  /**
   * ★隔离②:账号 → realm 解析面。无参 = 聚合哨兵 `'*'`;有参 = 已知账号(目录/已装载)
   * 才返回该账号名,未知/无上下文返回 undefined(fail-closed)。
   */
  realmOf(account?: string): string | undefined
  /** ★隔离②:当前已知 realm(已登记账号 ∪ 已装载 runtime;排序去重)。 */
  realms(): readonly string[]
  /**
   * ★隔离②:该账号的主会话 id。未知账号(不在账号目录、realm 非法)返回 undefined——
   * 调用方必须按未知 realm fail-closed 跳过,**不得落回约定派生**。已登记但尚未装载
   * runtime 的账号返回确定性派生 `orchestrator-<realm>`(多账号装配不继承部署注入的
   * masterId,§5.3),与装载后的 `runtime.masterId` 一致。
   */
  masterIdFor(realm: string): string | undefined
  /**
   * ★隔离②:按需装载/预热某账号 runtime,等到装配完成(已装载/装配中共享同一实例);
   * 未知账号与非法 realm 抛 `TasksRealmFailure`,装配失败抛 `AccountRuntimeError`
   * (供归属桥登记后拉起、access 路由的冷账号兜底)。
   */
  warmAccount(realm: string): Promise<TasksRuntime>
  /**
   * ★隔离②:显式逐出某账号 runtime(清订阅 → drain → 关 sqlite → 释放;供隔离③)。
   * 等待在飞装配收敛、不把回收交给 fire-and-forget;返回是否真的回收了在册/装配中实例。
   */
  evict(realm: string): Promise<boolean>
  /**
   * 多账号聚合设置面(realm 恒 `'*'`):每次调用必须显式带账号 realm,分派到该账号
   * runtime 的 settingsFace;realm 缺席/未装载一律抛错(fail-closed,不回落任意账号)。
   */
  readonly settingsFace: TasksSettingsFace
  /** 多账号模型策略面:按调用方传入的账号工作区根分派(已装载账号共享其 runtime 快照)。 */
  readonly modelPolicyFace: ModelPolicyFace
  /** 逐账号健康(键 `tasks:<realm>`;带 realm 是 §5.2 约束 3 的硬要求)。 */
  health(): { readonly state: 'ready' | 'error'; readonly accounts: Readonly<Record<string, unknown>> }
  /** 启动预热结果(账号目录中的账号在 boot 时逐个预建实例;新账号经 warmAccount/设置面 ensure 按需装配)。 */
  readonly warm: { readonly warmed: readonly string[]; readonly failed: readonly { readonly realm: string; readonly detail: string }[] }
  /** 订阅全部账号的领域事件(事件带 realm;返回退订函数)。 */
  subscribe(listener: (event: DomainEvent & { readonly realm: string }) => void): () => void
  /** 进程关闭:逆序**全量**回收(含活动账号——关停必须关库;`pinned` 恒为空)。 */
  dispose(): Promise<{ readonly disposed: readonly string[]; readonly pinned: readonly string[] }>
}

/** 一个账号 runtime 的 orchestrator 工具宿主(与单账号 defineTasksPlugin 同构;scope 按账号)。 */
function hostOfRuntime(runtime: TasksRuntime, options: TasksOptions): OrchestratorToolsHost {
  const masterId = runtime.masterId
  return {
    engine: runtime.engine,
    store: runtime.store,
    settings: (): Settings => runtime.store.settings(),
    assessor: runtime.assessor,
    outbox: runtime.outbox,
    prompts: new Prompts(runtime.store),
    resources: { store: runtime.store },
    scope: options.scope ?? webchatMasterScope((): string | undefined => masterId),
    wiring: runtime.wiring,
    ...(options.syncSource === undefined ? {} : { syncSource: options.syncSource }),
    requestPass: (): void => { runtime.pass() },
    policyChanged: (from, to, effects): void => { runtime.engine.policyChanged(from, to, effects) },
  }
}

/**
 * 多账号 tasks 插件(opt-in)。
 *
 * apply 期动作(全部只做一次):
 * 1. 建 `TasksHub`(工厂 = `createTasks(perAccountOptions(base, account))`);
 * 2. `warm(accounts())`——有活动工作的账号不等用户打开页面(§5.2 约束 5);
 * 3. 注册 14 个路由工具(执行期按会话分派);
 * 4. 装 webchat 入口(逐事件分派);
 * 5. 注册 [active-tickets] section(文本按装配主体);
 * 6. provide `ctx.tasks` 聚合服务;关停逆序:退订 → 聚合 dispose → hub.dispose。
 */
export function defineMultiAccountTasksPlugin(config: MultiAccountTasksConfig = {}) {
  return {
    name: TASKS_PLUGIN_NAME,
    inject: ['sessionController', 'workspaceRegistry', 'permissionPresets',
      'sessionPersistence', 'agents', 'tools', 'systemPrompt'],
    apply(ctx: Context, rowConfig?: Partial<MultiAccountTasksConfig>): () => void | Promise<void> {
      const merged: MultiAccountTasksConfig = { ...config, ...(rowConfig ?? {}) }
      // WP2.9/D9:装配期先验 scheduleSource(多账号形态也 fail-fast,不等首个账号懒建)。
      assertSupportedScheduleSource(merged.scheduleSource)
      const multi = merged.multiAccount
      // 账号接线缺席:单账号形态完全照旧(同一行配置两种部署共用)。
      if (multi === undefined) {
        // 延迟到函数尾部 require 语义:避免本文件顶层与 plugin.ts 形成循环初始化顺序问题。
        // (plugin.ts 已在本文件顶部 import,这里只是把「退回」做成显式分支。)
        const fallback = createTasks(merged)
        const dispose = ctx.provide(TASKS_SERVICE_ID, fallback)
        const logger = (ctx as unknown as { readonly logger?: { readonly info?: (...args: unknown[]) => void } }).logger
        logger?.info?.(`[tasks] multiAccount 未配置,回落单账号 realm=${fallback.realm}`)
        return async (): Promise<void> => { dispose(); await fallback.dispose() }
      }
      const logger = (ctx as unknown as { readonly logger?: { readonly info?: (...args: unknown[]) => void } }).logger
      const at = (): string => new Date((merged.now ?? (() => Date.now()))()).toISOString()
      /** 聚合事件面(每账号事件带 realm;订阅方异常不外溢,同单账号纪律)。 */
      const listeners = new Set<(event: DomainEvent & { readonly realm: string }) => void>()
      /** 预热/按需装配失败明细(health 暴露原因;账号重建成功即清除)。 */
      const warmFailures = new Map<string, string>()
      /** 因账号目录读取失败而记入 warmFailures 的 realm(目录恢复读成功即清除这些暂态失败)。 */
      const directoryWarmFailures = new Set<string>()
      const recordWarmFailure = (realm: string, detail: string): void => {
        warmFailures.set(realm, detail)
        // 失败不得静默吞掉:日志必须带账号 + 原因(便于定位是目录/库/配置哪一层)。
        console.error(`[tasks] 账号 ${realm} runtime 预热失败:${detail}`)
      }
      // 每账号健康项名字:带 realm(§5.2 约束 3「不得让多个 AccountRuntime 认领同名全局健康项」)。
      const healthName = (realm: string): string => `tasks:${realm}`
      // 池上限/闲置回收与单账号 router 同源(env 优先;非法值装配期 fail-closed)。
      const hubMaxRealms = resolveMaxRealms(merged.maxRealms)
      /**
       * 活动工作判定(回收安全的前提):有开放工单、worker 占用槽位或尚有未结算 effect 行的
       * runtime 视为「有活动工作」,闲置回收与容量(LRU)回收一律跳过——只有静止账号才会被
       * 回收,不会把正在跑工单/待投递的账号拆掉(其 dispose 内含 drain:在跑 effect 留行,
       * 下次装配续跑)。access 目录服务的 pinned 缺省恒 false(它不持有任务域),所以生产
       * 判据必须由本包按 runtime 自身状态给出;读取异常时保守视为不可回收。
       */
      const hasActiveWork = (runtime: TasksRuntime): boolean => {
        try {
          const stats = runtime.stats()
          return stats.tickets.open > 0 || stats.executor.usedSlots > 0
            || runtime.query('SELECT 1 FROM effect LIMIT 1').length > 0
        } catch {
          return true
        }
      }
      const hub = new TasksHub<TasksRuntime>({
        create: (account) => {
          // perAccountOptions 刻意把 realm 独立返回(见 wp1b 契约);装配 createTasks 时必须
          // 显式并回,否则每个账号都落到缺省 realm,行级归属与 master 派生都会错位。
          const derived = perAccountOptions(merged, account, multi)
          return createTasks({ ...derived.options, realm: derived.realm })
        },
        directory: multi.directory,
        pinned: (account, runtime) => multi.pinned?.(account, runtime) === true || hasActiveWork(runtime),
        onDispose: (realm) => { logger?.info?.(`[tasks] 账号 runtime 已回收 realm=${realm}`) },
        ...(hubMaxRealms === undefined ? {} : { maxRealms: hubMaxRealms }),
        ...(merged.idleMs === undefined ? {} : { idleMs: merged.idleMs }),
        ...(merged.now === undefined ? {} : { now: merged.now }),
        // 每账号的事件订阅在**实例登记后**挂上一次(仅新建时触发):事件带 realm 转发到
        // 聚合面(§5.2 约束 3);返回退订函数,实例回收时由管理器调用。
        onCreate: (account, runtime) => {
          warmFailures.delete(account.realm)
          let unsubscribe: (() => void) | undefined
          try {
            unsubscribe = runtime.subscribe((event) => {
              for (const listener of listeners) {
                try { listener({ ...event, realm: account.realm }) } catch { /* 订阅方异常不外溢 */ }
              }
            })
          } catch (error) {
            console.error(`[tasks] 账号 ${account.realm} 事件订阅失败:${error instanceof Error ? error.message : String(error)}`)
          }
          logger?.info?.(`[tasks] 账号 ${account.realm} runtime 就绪(master=${runtime.masterId ?? '-'})`)
          return () => { unsubscribe?.() }
        },
      })
      const invalidAccountsReported = new Set<string>()
      const accountsErrorReported = { value: false }
      /** 最近一次账号目录读取失败原因(成功读取即清除;health 暴露,目录故障不误报成 unknown-account)。 */
      let directoryFailure: string | undefined
      type AccountsRead =
        | { readonly ok: true; readonly accounts: readonly AccountContext[] }
        | { readonly ok: false; readonly detail: string }
      const readAccounts = (): AccountsRead => {
        let entries: readonly AccountContext[]
        try {
          entries = multi.accounts?.() ?? []
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          directoryFailure = detail
          if (!accountsErrorReported.value) {
            accountsErrorReported.value = true
            console.error(`[tasks] 账号目录读取失败,本轮跳过多账号路由:${detail}`)
          }
          return { ok: false, detail }
        }
        accountsErrorReported.value = false
        directoryFailure = undefined
        if (directoryWarmFailures.size > 0) {
          for (const realm of directoryWarmFailures) warmFailures.delete(realm)
          directoryWarmFailures.clear()
        }
        const valid: AccountContext[] = []
        // 目录是外部/宿主结构面,按 unknown 逐项防御校验(不信任其类型声明)。
        const rawEntries: readonly unknown[] = entries
        for (const raw of rawEntries) {
          const rawRealm = typeof raw === 'object' && raw !== null && 'realm' in raw
            ? (raw as { readonly realm?: unknown }).realm
            : undefined
          if (typeof rawRealm !== 'string' || !isValidRealmName(rawRealm)) {
            const key = typeof rawRealm === 'string' ? rawRealm : String(rawRealm)
            if (!invalidAccountsReported.has(key)) {
              invalidAccountsReported.add(key)
              console.error(`[tasks] 忽略非法账号 realm「${key}」:必须匹配账号名白名单(fail-closed)`)
            }
            continue
          }
          valid.push(raw as AccountContext)
        }
        return { ok: true, accounts: valid }
      }
      const listAccounts = (): readonly AccountContext[] => {
        const read = readAccounts()
        return read.ok ? read.accounts : []
      }
      const knownRealms = (): string[] => {
        const set = new Set<string>()
        for (const account of listAccounts()) set.add(account.realm)
        for (const realm of hub.view().realms) set.add(realm)
        return [...set].sort()
      }
      const assertRealmArg = (realm: string | undefined): string => {
        if (realm === undefined || realm.trim() === '') {
          throw new TasksRealmFailure('invalid-realm', realm, '多账号任务设置面必须显式提供账号 realm(fail-closed,拒绝跨账号回落)')
        }
        if (!isValidRealmName(realm)) {
          throw new TasksRealmFailure('invalid-realm', realm, `任务设置面 realm「${realm}」非法(fail-closed)`)
        }
        return realm
      }
      /** 同步读面用的 runtime:只认已装载实例(冷账号请先走 ensure/warmAccount)。 */
      const resolveSettingsRuntime = (realm: string | undefined): TasksRuntime => {
        const name = assertRealmArg(realm)
        const runtime = hub.get(name)
        if (runtime === undefined) {
          throw new TasksRealmFailure('not-loaded', name, `任务设置面 realm「${name}」未装载或不存在(fail-closed,拒绝跨账号回落)`)
        }
        return runtime
      }
      /**
       * 账号目录查找:目录读取失败(瞬时/IO 异常)与不在目录(未开通/已移除/存量不合规账号)
       * 严格区分——前者抛 `directory-unavailable`(503 内核未就绪),后者抛 `unknown-account`。
       */
      const accountFor = (realm: string | undefined): AccountContext => {
        const name = assertRealmArg(realm)
        const read = readAccounts()
        if (!read.ok) {
          throw new TasksRealmFailure(
            'directory-unavailable', name,
            `账号目录读取失败,无法解析 realm「${name}」(fail-closed):${read.detail}`,
          )
        }
        const account = read.accounts.find(entry => entry.realm === name)
        if (account === undefined) {
          throw new TasksRealmFailure('unknown-account', name, `任务设置面 realm「${name}」未登记或不存在(fail-closed,拒绝跨账号回落)`)
        }
        return account
      }
      /**
       * 按需装配并等到就绪:已装载立即返回;装配中共享同一次装配;未装载现装。不等待整个
       * 启动预热(预热串行,某个账号装配慢/挂起不应拖住其它账号的设置请求)。失败逐账号
       * 记录(日志带账号与原因,进 health),不缓存失败态——修复后同一账号可重试。
       */
      const ensureRuntime = async (realm: string | undefined): Promise<TasksRuntime> => {
        const name = assertRealmArg(realm)
        // 已装载 runtime 不依赖账号目录可读性:目录瞬时失败时仍可正常读写已开通账号;
        // 目录可读时仍走 forAccount 刷新 lastUsed 并触发闲置/LRU 回收(保持既有语义)。
        const loaded = hub.get(name)
        if (loaded !== undefined) {
          warmFailures.delete(name)
          const read = readAccounts()
          if (read.ok) {
            const account = read.accounts.find(entry => entry.realm === name)
            if (account !== undefined) {
              try {
                return await hub.forAccount(account)
              } catch (error) {
                recordWarmFailure(name, error instanceof Error ? error.message : String(error))
                throw error
              }
            }
          }
          return loaded
        }
        let account: AccountContext
        try {
          account = accountFor(name)
        } catch (error) {
          if (error instanceof TasksRealmFailure && error.code === 'directory-unavailable') {
            directoryWarmFailures.add(name)
            recordWarmFailure(name, error.message)
          }
          throw error
        }
        try {
          const runtime = await hub.forAccount(account)
          warmFailures.delete(account.realm)
          return runtime
        } catch (error) {
          recordWarmFailure(account.realm, error instanceof Error ? error.message : String(error))
          throw error
        }
      }
      const warmState: { readonly warmed: string[]; readonly failed: { readonly realm: string; readonly detail: string }[] } = {
        warmed: [], failed: [],
      }
      const accounts = listAccounts()
      // 启动预热(串行、失败逐账号隔离):结果可观测(health/日志);设置面的按需装配不等待它
      // 整体完成,只等**本账号**的 runtime(见 ensureRuntime)。
      const initialWarm = hub.warm(accounts).then((result) => {
        Object.assign(warmState, result)
        for (const failure of result.failed) recordWarmFailure(failure.realm, failure.detail)
        logger?.info?.(`[tasks] 多账号预热:${result.warmed.join(',') || '-'}${result.failed.length > 0 ? ` 失败:${result.failed.map(entry => `${entry.realm}(${entry.detail})`).join(',')}` : ''}`)
      }).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        console.error(`[tasks] 多账号预热异常:${detail}`)
      })
      // 预热 Promise 自身不外溢未处理拒绝(上面的 catch 已消化;保留引用供探针/测试等待)。
      void initialWarm.catch(() => { /* 已记录,不冒到进程级 */ })
      const settingsFace: TasksSettingsFace = {
        realm: '*',
        read: realm => resolveSettingsRuntime(realm).settingsFace.read(realm),
        roles: realm => resolveSettingsRuntime(realm).settingsFace.roles(realm),
        save: (block, value, revision, realm) => resolveSettingsRuntime(realm).settingsFace.save(block, value, revision, realm),
        // 冷账号按需装配(新开通/被回收/启动预热未覆盖):await 后再读写;未知/非法 realm 抛错。
        ensure: async (realm?: string): Promise<void> => { await ensureRuntime(realm) },
      }
      // 未装载 runtime 时按调用方给的账号工作区根惰性读写(每次调用都传 root;缺 root 一律 fail-closed)。
      const fallbackModelPolicyFace = createModelPolicyFace({ workspaceRoot: '' })
      const runtimeForRoot = (root: string): TasksRuntime | undefined => {
        for (const realm of hub.view().realms) {
          const runtime = hub.get(realm)
          if (runtime !== undefined && runtime.store.workspaceDir === root) return runtime
        }
        return undefined
      }
      const modelPolicyFace: ModelPolicyFace = {
        defaultWorkspaceRoot: '',
        read: (workspaceRoot) => {
          if (workspaceRoot === undefined || workspaceRoot.trim() === '') {
            return { ok: false, code: 'corrupt', message: '多账号模型策略面必须提供账号工作区根(fail-closed)' }
          }
          return (runtimeForRoot(workspaceRoot)?.modelPolicyFace ?? fallbackModelPolicyFace).read(workspaceRoot)
        },
        save: (workspaceRoot, revision, changes, catalog) => {
          if (workspaceRoot === undefined || workspaceRoot.trim() === '') {
            return { ok: false, code: 'corrupt', message: '多账号模型策略面必须提供账号工作区根(fail-closed)' }
          }
          return (runtimeForRoot(workspaceRoot)?.modelPolicyFace ?? fallbackModelPolicyFace).save(workspaceRoot, revision, changes, catalog)
        },
      }
      const world: TasksHubWorld = {
        id: TASKS_SERVICE_ID,
        realm: '*',
        hub,
        realmOf: (account?: string): string | undefined => {
          if (account === undefined) return '*'
          return knownRealms().includes(account) ? account : undefined
        },
        realms: knownRealms,
        masterIdFor: (realm: string): string | undefined => {
          if (!knownRealms().includes(realm)) return undefined
          return hub.masterOf(realm) ?? masterSessionId(realm)
        },
        warmAccount: async (realm: string): Promise<TasksRuntime> => {
          if (!isValidRealmName(realm)) {
            throw new TasksRealmFailure('invalid-realm', realm, `账号「${realm}」realm 非法,无法预热任务内核(fail-closed)`)
          }
          // 已装载时交给 ensureRuntime(刷新 LRU / 回收;目录瞬时故障仍返回已装载实例)。
          if (hub.get(realm) !== undefined) return ensureRuntime(realm)
          const read = readAccounts()
          if (!read.ok) {
            const failure = new TasksRealmFailure(
              'directory-unavailable', realm,
              `账号目录读取失败,无法预热任务内核(fail-closed):${read.detail}`,
            )
            directoryWarmFailures.add(realm)
            recordWarmFailure(realm, failure.message)
            throw failure
          }
          const account = read.accounts.find(entry => entry.realm === realm)
          if (account === undefined) {
            throw new TasksRealmFailure('unknown-account', realm, `账号「${realm}」未登记,无法预热任务内核(fail-closed)`)
          }
          return ensureRuntime(realm)
        },
        evict: (realm: string): Promise<boolean> => hub.disposeAccount(realm),
        settingsFace,
        modelPolicyFace,
        warm: warmState,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        health: () => {
          const accountsMap: Record<string, unknown> = {}
          let state: 'ready' | 'error' = 'ready'
          const realms = new Set<string>([...hub.view().realms, ...warmFailures.keys()])
          if (directoryFailure !== undefined) {
            accountsMap['tasks:directory'] = {
              state: 'error', detail: `账号目录读取失败:${directoryFailure}`, at: at(), components: {},
            }
            state = 'error'
          }
          for (const realm of realms) {
            const failure = warmFailures.get(realm)
            if (failure !== undefined) {
              accountsMap[healthName(realm)] = {
                state: 'error', detail: `账号 runtime 预热失败:${failure}`, at: at(), components: {},
              }
              state = 'error'
              continue
            }
            const runtime = hub.get(realm)
            if (runtime === undefined) continue
            const entry = runtime.health()
            accountsMap[healthName(realm)] = entry
            if (entry.state === 'error') state = 'error'
          }
          return { state, accounts: accountsMap }
        },
        dispose: () => hub.dispose(),
      }
      // ① 启动预热已在 settingsFace 之前启动(失败逐账号进 warmFailures/health;
      //    设置面的按需装配只等本账号 runtime,不等整个预热)。
      // ② 工具面:宿主层单次注册(名字与账号数无关),执行期经 hub 分派。
      let disposeTools: (() => void) | undefined
      try {
        const tools = (ctx as unknown as { readonly tools?: { include?: (registry: ScopedToolRegistry) => () => void } }).tools
        if (tools !== undefined && typeof tools.include === 'function') {
          const routed = routedOrchestratorTools(hub, runtime => hostOfRuntime(runtime, merged))
          const registry = createScopedToolRegistry()
          const disposers: (() => void)[] = []
          for (const definition of routed) {
            const shareRead = definition.name === 'orchestrator_read'
            disposers.push(registry.add(toDshTool(definition), toolVisibleOn(hub, { shareRead })))
          }
          disposers.push(tools.include(registry))
          disposeTools = (): void => { for (const dispose of disposers.splice(0).reverse()) dispose() }
          logger?.info?.(`[tasks] 多账号 orchestrator 工具面已注册(${routed.length},宿主层单次注册)`)
        }
      } catch (error) {
        logger?.info?.(`[tasks] 多账号工具面注册跳过:${String(error)}`)
      }
      // ③ webchat 入口:一次订阅、逐事件分派到该账号 Engine。
      let disposeWebchat: (() => void) | undefined
      try {
        const host = ctx as unknown as { readonly on?: unknown; readonly logger?: unknown }
        if (typeof host.on === 'function') {
          disposeWebchat = installMultiAccountWebchat(ctx, {
            hub,
            ...(merged.now === undefined ? {} : { now: merged.now }),
            onStored: (realm) => {
              logger?.info?.(`[tasks] 账号 ${realm} 收到委派消息`)
              hub.get(realm)?.pass()
            },
            onError: (realm, error) => { logger?.info?.(`[tasks] 账号 ${realm} webchat 入口处理失败:${String(error)}(${at()})`) },
          })
          logger?.info?.('[tasks] 多账号 webchat 委派入口已接线')
        }
      } catch (error) {
        logger?.info?.(`[tasks] 多账号 webchat 入口接线跳过:${String(error)}`)
      }
      // ④ [active-tickets]:宿主一次注册,文本按装配主体解析账号。
      let disposeSection: (() => void) | undefined
      try {
        const systemPrompt = (ctx as unknown as { readonly systemPrompt?: { section(section: unknown): () => void } }).systemPrompt
        if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
          disposeSection = systemPrompt.section(multiAccountActiveTickets(hub))
          logger?.info?.(`[tasks] 多账号 ${ACTIVE_TICKETS_SECTION_NAME} section 已注册`)
        }
      } catch (error) {
        logger?.info?.(`[tasks] 多账号 section 注册跳过:${String(error)}`)
      }
      // ⑤ 领域事件多播(聚合面:每账号的事件在 onCreate 里带 realm 转发;订阅方异常不外溢)。
      const disposeService = ctx.provide(TASKS_SERVICE_ID, world)
      logger?.info?.(`[tasks] 多账号形态装配完成(boot 预热 ${accounts.length} 个账号)`)
      return async (): Promise<void> => {
        disposeWebchat?.()
        disposeSection?.()
        disposeTools?.()
        listeners.clear()
        disposeService()
        try {
          await hub.dispose()
        } catch { /* 关停竞态的错误不阻宿主 */ }
      }
    },
  }
}
