/**
 * tasks↔access 归属桥(A2,2026-11-19;隔离② 2026-12-30 多账号路由):把
 * orchestrator 主会话的归属登记进 access 账本——删归属行后新 boot 自动登记,幂等。
 *
 * 缝(裁决:组合层胜出——realm→账号归属是部署决策,Tier2 tasks 不裁决账号身份,
 * tasks plugin.ts「masterId 等部署决策照旧归 glue」先例;access 保持租户无关;
 * tasks 侧不写 access 账本、access 侧不反读 tasks,时序也不允许):
 * - 读 ctx.tasks(reflect 键 'tasks',tasks 装配 provide 的服务):
 *   - 固定 realm 单账号形态(realm 为账号名、masterId 为已引导主会话):保持兼容;
 *   - 多账号路由形态(realm='*',带 masterIdFor/realms):按账号枚举,每账号
 *     realm=account → masterIdFor(account) → recordSession(masterId, userId, null);
 *     启动全量登记 + 周期轮询发现新账号。**主会话 id 只认 tasks 面**:masterIdFor
 *     返回 undefined/空串 = 未知账号/未就绪,fail-closed 跳过、不落回约定派生;仅当
 *     tasks 面没有 masterIdFor 函数(旧结构面)才用约定 `orchestrator-<realm>`;
 *   - 新账号登记归属后调 `tasks.warmAccount(realm)`(按需装配,可选面)——新开通
 *     账号不必等进程重启才有任务内核(设置/角色接口的冷账号兜底在 access 路由
 *     的 ensure,本桥的预热让主会话与后台工单恢复提前发生);
 * - 读/写 access 账本(reflect 键 'eternaAccessStore'):userIdByAccount(account)
 *   映射登录账号 id,recordSession 落归属行(upsert 幂等),sessionOwner 判已登记
 *   即跳过;账号目录经 reflect 键 'eternaAccounts' 的 list()(多账号枚举优先面),
 *   缺席时退回 tasks.realms()(已登记账号 ∪ 已装载 runtime)。两者都缺 = 不登记。

 * 装配纪律(cordis):静态 inject ['tasks']=全部注入服务就绪才 apply——tasks 服务
 * 就绪即 tasks 插件 bootTasks 已完成、masterId 引导已定;宿主服务读取一律
 * reflect.get(name, false)(cordis 过滤上下文直读抛 cannot get property without
 * inject,sessionHostFromContext 同款)。
 *
 * fail-closed 口径(只记 log,绝不炸 boot、不猜身份):账本面缺
 * recordSession/userIdByAccount 任一键(旧 access 包或 access 未挂)→不登记;
 * 单账号 masterId 未引导→不猜;账号名不符合 canonical 白名单(2-32 位,字母/数字开头,
 * 仅字母/数字/_.-,见 access ACCOUNT_PATTERN)→不登记不预热、显式日志含账号与原因;
 * 账号不在用户表→跳过、显式可见(同一账号只报一次,
 * 避免轮询刷屏;`console.error` 仅对真正异常,删账号后跳过不报错)。归属行持久:
 * 本插件配逆不撤销登记行(撤销=主会话失去归属,/api/session/prompt 即被守卫拒;
 * 卸载语义=不再补登记,行保留)。
 */
import type { Context } from '@deepseek-ai/cordis'

export const ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME = 'eterna-tasks-access-bridge'

/** access 账本面的结构子集(access plugin.ts eternaAccessStore provide 的消费面;
 *  写面仅归属登记 upsert 一键——账本写权限收口在 access 包内,本桥只传参)。
 *  账号枚举**不在**这个面上:access 账本不暴露 listUsers 给本桥(多账号枚举走
 *  eternaAccounts.list / tasks.realms)。 */
export interface AccessStoreBridgeFace {
  sessionOwner(sessionId: string): number | undefined
  recordSession(sessionId: string, ownerId: number, workspaceId: string | null): void
  userIdByAccount(account: string): number | undefined
}

/** ctx.tasks 服务的结构子集(不 import @eterna/tasks——结构端口,tasks 不被 Tier2 之外裁决)。 */
export interface TasksBridgeFace {
  readonly id: string
  /** 本栈绑定的租户 realm(=部署账号名)或多账号聚合哨兵 '*'。 */
  readonly realm: string
  /** orchestrator 主会话 id(单账号形态;undefined=未引导,不猜主会话)。 */
  readonly masterId?: string | undefined
  /**
   * 多账号形态:该账号的主会话 id。返回 undefined/空串 = 未知账号或未就绪,本桥
   * fail-closed 跳过该账号(不登记、不落回约定派生)。仅当本函数缺席(旧结构面)
   * 时才用约定 `orchestrator-<realm>`。
   */
  readonly masterIdFor?: (realm: string) => string | undefined
  /** 多账号形态:当前已知 realm(账号目录 ∪ 已装载 runtime)。 */
  readonly realms?: () => readonly string[]
  /** 多账号形态:按需装载某账号 runtime(新账号登记归属后调用;未知账号 reject)。 */
  readonly warmAccount?: (realm: string) => Promise<unknown>
}

/** access 账号目录服务(结构子集;只在多账号形态下用于枚举账号)。 */
interface AccountsDirectoryBridgeFace {
  list(): readonly { readonly realm?: unknown }[]
}

export interface TasksAccessBridgeOptions {
  /** 多账号形态下发现新账号的轮询间隔(ms;缺省 2000;<=0 关闭轮询,只做启动全量登记)。 */
  readonly pollIntervalMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 2000

function masterIdConvention(realm: string): string {
  return `orchestrator-${realm}`
}

/**
 * 账号名权威白名单(与 access `ACCOUNT_PATTERN` 同口径):2-32 位,以字母/数字开头,
 * 余下仅字母/数字/`.`/`_`/`-`。桥不 import access(Tier1 边界),以同式校验挡住
 * `..`、`_x`、`.x`、`-x`、含路径分隔符/空白/NUL 等非法形状:一律不登记、不预热
 * (fail-closed),非法 realm 即使出现在枚举结果里也不会经本桥落任何归属行。
 */
const BRIDGE_ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/

function realmRejectReason(realm: string): string | undefined {
  if (realm.trim() !== realm) return '首尾含空白'
  if (realm === '.' || realm === '..') return '点路径'
  if (/[\\/]/.test(realm)) return '含路径分隔符'
  if (realm.includes('\0')) return '含 NUL'
  if (!BRIDGE_ACCOUNT_PATTERN.test(realm)) return '不符合账号名白名单(2-32 位,字母/数字开头,仅字母/数字/._-)'
  return undefined
}

export function defineTasksAccessBridgePlugin(options: TasksAccessBridgeOptions = {}) {
  return {
    name: ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME,
    // 静态 inject:tasks 服务就绪才 apply(cordis 语义,「服务 provide 后自动激活」)——
    // 届时 bootTasks 已完成、masterId 引导已定(tasks defineTasksPlugin 注纪律同款)。
    inject: ['tasks'],
    apply(ctx: Context): () => void {
      // 宿主 logger 机会读取(结构面,缺席静默——channels/memory 插件同款口径)。
      const logger = (ctx as unknown as { readonly logger?: { readonly info?: (...args: unknown[]) => void } }).logger
      const reflect = (ctx as unknown as { readonly reflect?: { get(name: string, strict?: boolean): unknown } }).reflect
      // ── ① access 账本面:结构校验 fail-closed(缺任一键=旧 access 包/access 未挂→不登记)──
      const store = (reflect?.get('eternaAccessStore', false) ?? undefined) as AccessStoreBridgeFace | undefined
      if (store === undefined || typeof store.recordSession !== 'function'
        || typeof store.userIdByAccount !== 'function' || typeof store.sessionOwner !== 'function') {
        console.error('[eterna-tasks-access-bridge] eternaAccessStore 缺席或缺 recordSession/userIdByAccount 面,跳过主会话归属登记')
        return () => {}
      }
      // ── ② tasks 服务面:inject 已声明就绪,反射读取兜底(结构子集,不 import 实例)──
      const runtime = (reflect?.get('tasks', false) ?? undefined) as TasksBridgeFace | undefined
      const realm = runtime?.realm
      if (typeof realm !== 'string' || realm === '') {
        console.error('[eterna-tasks-access-bridge] ctx.tasks.realm 缺席,无法映射登录账号,跳过主会话归属登记')
        return () => {}
      }
      // ── ③ 多账号路由形态:按账号枚举登记(orchestrator-<realm> 约定与 worker preset 一致)──
      if (realm === '*' || typeof runtime?.masterIdFor === 'function') {
        return applyMultiAccount(runtime as TasksBridgeFace, store, reflect, logger, options)
      }
      // ── ④ 固定 realm 单账号形态(兼容单租户 / ETERNA_TASKS_REALM 回退)──
      // masterId:未引导(裸宿主且无 config/KV)→ 不猜主会话,不登记
      const masterId = runtime?.masterId
      if (typeof masterId !== 'string' || masterId === '') {
        console.error('[eterna-tasks-access-bridge] ctx.tasks.masterId 未引导,不猜主会话,跳过主会话归属登记')
        return () => {}
      }
      // realm→登录账号:账号不在用户表 = 部署不对齐,显式可见、不猜 id
      const userId = store.userIdByAccount(realm)
      if (userId === undefined) {
        console.error(`[eterna-tasks-access-bridge] realm「${realm}」不在 access 用户表(realm 与登录账号名不对齐?),跳过主会话归属登记`)
        return () => {}
      }
      // 幂等:行已在且归属正确 → 不写(recordSession 是覆写语义 upsert,重复写
      // 无害,但按 A2 验收口径归属正确时不落写)
      if (store.sessionOwner(masterId) === userId) {
        logger?.info?.(`[eterna-tasks-access-bridge] 主会话 ${masterId} 已归属账号「${realm}」(id=${userId}),跳过登记`)
        return () => {}
      }
      // 登记归属(workspaceId=null:/api/session/prompt 守卫只查 sessions 行;
      // 无 workspaceId 的请求不进 workspaceOwner 分支)
      store.recordSession(masterId, userId, null)
      logger?.info?.(`[eterna-tasks-access-bridge] 主会话 ${masterId} 已登记归属账号「${realm}」(id=${userId})`)
      return () => {}
    },
  }
}

/**
 * 多账号形态:启动全量登记 + 轮询账号目录发现新账号。
 *
 * 删除账号后目录不再列出该账号(跳过,不报错;归属行由隔离③清理面处理);
 * 仍列出但不在用户表 → 视为部署不对齐,只报一次 console.error;枚举调用失败 →
 * 首次报一次、恢复成功后清零(轮询不刷屏);查询失败与登记失败各自独立去重
 * (查询恢复后若登记再失败仍会打日志);新账号登记后按需预热其任务 runtime。
 */
function applyMultiAccount(
  runtime: TasksBridgeFace,
  store: AccessStoreBridgeFace,
  reflect: { get(name: string, strict?: boolean): unknown } | undefined,
  logger: { readonly info?: (...args: unknown[]) => void } | undefined,
  options: TasksAccessBridgeOptions,
): () => void {
  let stopped = false
  let missingSourceReported = false
  // 枚举失败去重:首次失败报一次,恢复成功后清零(下次再失败可再报一次)——轮询不刷屏。
  let enumerateFailureReported = false
  const reportedMissing = new Set<string>()
  /** `userIdByAccount` 查询失败去重(与登记失败分开,各自成功时清除)。 */
  const reportedLookupFailure = new Set<string>()
  /** `sessionOwner/recordSession` 登记失败去重(与查询失败分开,各自成功时清除)。 */
  const reportedRegisterFailure = new Set<string>()
  const reportedUnresolved = new Set<string>()
  const reportedWarmFailure = new Set<string>()
  const reportedUnsafe = new Set<string>()
  /** 本桥实例已见过的账号(首次见到 = 新账号,触发一次按需预热)。 */
  const seen = new Set<string>()

  /** 本轮枚举结果:readonly string[] = 账号列表;undefined = 枚举面缺席;null = 枚举失败(本轮跳过)。 */
  const enumerateRealms = (): readonly string[] | undefined | null => {
    const directory = reflect?.get('eternaAccounts', false)
    const source = typeof directory === 'object' && directory !== null
      && typeof (directory as AccountsDirectoryBridgeFace).list === 'function' ? 'eternaAccounts.list' : undefined
    if (source !== undefined) {
      try {
        const entries = (directory as AccountsDirectoryBridgeFace).list()
        const out = new Set<string>()
        for (const entry of entries) {
          if (typeof entry.realm === 'string' && entry.realm !== '') out.add(entry.realm)
        }
        enumerateFailureReported = false
        return [...out].sort()
      } catch (error) {
        if (!enumerateFailureReported) {
          enumerateFailureReported = true
          console.error(`[eterna-tasks-access-bridge] ${source} 调用失败,跳过主会话归属登记(恢复前不再重复报)`, error)
        }
        return null
      }
    }
    if (typeof runtime.realms === 'function') {
      try {
        const out = new Set<string>()
        for (const entry of runtime.realms()) {
          if (typeof entry === 'string' && entry !== '') out.add(entry)
        }
        enumerateFailureReported = false
        return [...out].sort()
      } catch (error) {
        if (!enumerateFailureReported) {
          enumerateFailureReported = true
          console.error('[eterna-tasks-access-bridge] ctx.tasks.realms 调用失败,跳过主会话归属登记(恢复前不再重复报)', error)
        }
        return null
      }
    }
    return undefined
  }

  /**
   * 登记一个账号的归属行。返回是否**本轮新落了归属行**(新账号/被清行的账号)。
   *
   * 主会话 id 只认 tasks 面:`masterIdFor` 在场却返回 undefined/空串 = 未知账号或
   * 未就绪 → fail-closed 跳过(不登记、不猜 `orchestrator-<realm>`);只有 tasks 面
   * 没有 `masterIdFor` 函数(旧结构面)才按约定派生。
   */
  const registerRealm = (realm: string): { readonly registered: boolean } => {
    let userId: number | undefined
    try {
      userId = store.userIdByAccount(realm)
      reportedLookupFailure.delete(realm)
    } catch (error) {
      if (!reportedLookupFailure.has(realm)) {
        reportedLookupFailure.add(realm)
        console.error(`[eterna-tasks-access-bridge] 账号「${realm}」userIdByAccount 查询失败,跳过主会话归属登记`, error)
      }
      return { registered: false }
    }
    if (userId === undefined) {
      if (!reportedMissing.has(realm)) {
        reportedMissing.add(realm)
        console.error(`[eterna-tasks-access-bridge] realm「${realm}」不在 access 用户表(realm 与登录账号名不对齐?),跳过该账号主会话归属登记`)
      }
      return { registered: false }
    }
    reportedMissing.delete(realm)
    let masterId: string
    if (typeof runtime.masterIdFor === 'function') {
      let resolved: string | undefined
      try {
        resolved = runtime.masterIdFor(realm)
      } catch (error) {
        if (!reportedUnresolved.has(realm)) {
          reportedUnresolved.add(realm)
          console.error(`[eterna-tasks-access-bridge] 账号「${realm}」主会话 id 解析失败(fail-closed),跳过主会话归属登记`, error)
        }
        return { registered: false }
      }
      if (typeof resolved !== 'string' || resolved === '') {
        if (!reportedUnresolved.has(realm)) {
          reportedUnresolved.add(realm)
          console.error(`[eterna-tasks-access-bridge] 账号「${realm}」主会话 id 未就绪(masterIdFor 返回空,fail-closed),跳过主会话归属登记;不落回约定派生`)
        }
        return { registered: false }
      }
      reportedUnresolved.delete(realm)
      masterId = resolved
    } else {
      // 旧结构面(无 masterIdFor):约定派生(orchestrator-<realm>,与 worker preset 一致)。
      masterId = masterIdConvention(realm)
    }
    try {
      // 幂等:行已在且归属正确 → 不写。
      if (store.sessionOwner(masterId) === userId) {
        reportedRegisterFailure.delete(realm)
        return { registered: false }
      }
      store.recordSession(masterId, userId, null)
      reportedRegisterFailure.delete(realm)
      logger?.info?.(`[eterna-tasks-access-bridge] 主会话 ${masterId} 已登记归属账号「${realm}」(id=${userId})`)
      return { registered: true }
    } catch (error) {
      if (!reportedRegisterFailure.has(realm)) {
        reportedRegisterFailure.add(realm)
        console.error(`[eterna-tasks-access-bridge] 账号「${realm}」主会话归属登记失败`, error)
      }
      return { registered: false }
    }
  }

  /**
   * 新账号按需预热:首次见到、或本轮新落归属行的账号调 `tasks.warmAccount(realm)`
   * (可选面,缺席静默)。同一账号的失败只报一次,成功后清零;不在此处无限重试——
   * 设置/角色接口的冷账号兜底在 access 路由的按需 ensure(每次请求都可重试)。
   */
  const warmIfNew = (realm: string, registered: boolean): void => {
    const firstSeen = !seen.has(realm)
    seen.add(realm)
    if (!firstSeen && !registered) return
    const warm = typeof runtime.warmAccount === 'function' ? runtime.warmAccount : undefined
    if (warm === undefined) return
    try {
      void Promise.resolve(warm.call(runtime, realm)).then(
        () => { reportedWarmFailure.delete(realm) },
        (error: unknown) => {
          if (reportedWarmFailure.has(realm)) return
          reportedWarmFailure.add(realm)
          console.error(`[eterna-tasks-access-bridge] 账号「${realm}」任务内核按需预热失败(设置页打开时会再按需装配)`, error)
        },
      )
    } catch (error) {
      if (!reportedWarmFailure.has(realm)) {
        reportedWarmFailure.add(realm)
        console.error(`[eterna-tasks-access-bridge] 账号「${realm}」任务内核按需预热失败(设置页打开时会再按需装配)`, error)
      }
    }
  }

  const tick = (): void => {
    if (stopped) return
    const realms = enumerateRealms()
    if (realms === undefined) {
      if (!missingSourceReported) {
        missingSourceReported = true
        console.error('[eterna-tasks-access-bridge] 多账号 tasks 服务缺少账号枚举面(eternaAccounts.list / tasks.realms),跳过主会话归属登记')
      }
      return
    }
    missingSourceReported = false
    if (realms === null) return
    for (const realm of realms) {
      const rejectReason = realmRejectReason(realm)
      if (rejectReason !== undefined) {
        if (!reportedUnsafe.has(realm)) {
          reportedUnsafe.add(realm)
          console.error(
            `[eterna-tasks-access-bridge] 忽略非法账号 realm(fail-closed,不登记不预热): realm=${JSON.stringify(realm)} reason=${rejectReason}`,
          )
        }
        continue
      }
      const { registered } = registerRealm(realm)
      warmIfNew(realm, registered)
    }
  }

  tick()
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  let timer: ReturnType<typeof setInterval> | undefined
  if (Number.isFinite(intervalMs) && intervalMs > 0) {
    timer = setInterval(tick, intervalMs)
    ;(timer as { unref?: () => void }).unref?.()
  }
  return (): void => {
    stopped = true
    if (timer !== undefined) clearInterval(timer)
  }
}

// DSH bundle loader 取 default export 插件实例(对齐 interact-plugin.ts:81 形态;
// super 模板挂载行 name '@eterna/glue/tasks-access-bridge-plugin' 即解析到本模块)
export default defineTasksAccessBridgePlugin()
