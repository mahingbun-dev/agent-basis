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
 *     realm=account → masterIdFor(account)(缺省约定派生 orchestrator-<realm>)
 *     → recordSession(masterId, userId, null);启动全量登记 + 周期轮询发现新账号;
 * - 读/写 access 账本(reflect 键 'eternaAccessStore'):userIdByAccount(account)
 *   映射登录账号 id,recordSession 落归属行(upsert 幂等),sessionOwner 判已登记
 *   即跳过;账号目录经 reflect 键 'eternaAccounts' 的 list()(多账号枚举优先面),
 *   缺席时退回 tasks.realms()/access 账本可选的 listUsers()。
 *
 * 装配纪律(cordis):静态 inject ['tasks']=全部注入服务就绪才 apply——tasks 服务
 * 就绪即 tasks 插件 bootTasks 已完成、masterId 引导已定;宿主服务读取一律
 * reflect.get(name, false)(cordis 过滤上下文直读抛 cannot get property without
 * inject,sessionHostFromContext 同款)。
 *
 * fail-closed 口径(只记 log,绝不炸 boot、不猜身份):账本面缺
 * recordSession/userIdByAccount 任一键(旧 access 包或 access 未挂)→不登记;
 * 单账号 masterId 未引导→不猜;账号不在用户表→跳过、显式可见(同一账号只报一次,
 * 避免轮询刷屏;`console.error` 仅对真正异常,删账号后跳过不报错)。归属行持久:
 * 本插件配逆不撤销登记行(撤销=主会话失去归属,/api/session/prompt 即被守卫拒;
 * 卸载语义=不再补登记,行保留)。
 */
import type { Context } from '@deepseek-ai/cordis'

export const ETERNA_TASKS_ACCESS_BRIDGE_PLUGIN_NAME = 'eterna-tasks-access-bridge'

/** access 账本面的结构子集(access plugin.ts eternaAccessStore provide 的消费面;
 *  写面仅归属登记 upsert 一键——账本写权限收口在 access 包内,本桥只传参)。 */
export interface AccessStoreBridgeFace {
  sessionOwner(sessionId: string): number | undefined
  recordSession(sessionId: string, ownerId: number, workspaceId: string | null): void
  userIdByAccount(account: string): number | undefined
  /** 可选账号枚举面(旧/当前 access 账本未暴露;多账号枚举优先走 eternaAccounts.list)。 */
  listUsers?(): readonly AccessUserBridgeEntry[]
}

export interface AccessUserBridgeEntry {
  readonly id: number
  readonly account: string
}

/** ctx.tasks 服务的结构子集(不 import @eterna/tasks——结构端口,tasks 不被 Tier2 之外裁决)。 */
export interface TasksBridgeFace {
  readonly id: string
  /** 本栈绑定的租户 realm(=部署账号名)或多账号聚合哨兵 '*'。 */
  readonly realm: string
  /** orchestrator 主会话 id(单账号形态;undefined=未引导,不猜主会话)。 */
  readonly masterId?: string | undefined
  /** 多账号形态:该账号的主会话 id(未装载时约定派生 orchestrator-<realm>)。 */
  readonly masterIdFor?: (realm: string) => string | undefined
  /** 多账号形态:当前已知 realm(账号目录 ∪ 已装载 runtime)。 */
  readonly realms?: () => readonly string[]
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
 * 仍列出但不在用户表 → 视为部署不对齐,只报一次 console.error。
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
  const reportedMissing = new Set<string>()
  const reportedFailure = new Set<string>()

  const enumerateRealms = (): readonly string[] | undefined => {
    const directory = reflect?.get('eternaAccounts', false)
    if (typeof directory === 'object' && directory !== null
      && typeof (directory as AccountsDirectoryBridgeFace).list === 'function') {
      try {
        const entries = (directory as AccountsDirectoryBridgeFace).list()
        const out = new Set<string>()
        for (const entry of entries) {
          if (typeof entry.realm === 'string' && entry.realm !== '') out.add(entry.realm)
        }
        return [...out].sort()
      } catch (error) {
        console.error('[eterna-tasks-access-bridge] eternaAccounts.list 调用失败,本轮跳过主会话归属登记', error)
        return []
      }
    }
    if (typeof runtime.realms === 'function') {
      try {
        const out = new Set<string>()
        for (const entry of runtime.realms()) {
          if (typeof entry === 'string' && entry !== '') out.add(entry)
        }
        return [...out].sort()
      } catch (error) {
        console.error('[eterna-tasks-access-bridge] ctx.tasks.realms 调用失败,本轮跳过主会话归属登记', error)
        return []
      }
    }
    if (typeof store.listUsers === 'function') {
      try {
        const out = new Set<string>()
        for (const entry of store.listUsers()) {
          if (typeof entry.account === 'string' && entry.account !== '') out.add(entry.account)
        }
        return [...out].sort()
      } catch (error) {
        console.error('[eterna-tasks-access-bridge] eternaAccessStore.listUsers 调用失败,本轮跳过主会话归属登记', error)
        return []
      }
    }
    return undefined
  }

  const registerRealm = (realm: string): void => {
    let userId: number | undefined
    try {
      userId = store.userIdByAccount(realm)
    } catch (error) {
      if (!reportedFailure.has(realm)) {
        reportedFailure.add(realm)
        console.error(`[eterna-tasks-access-bridge] 账号「${realm}」userIdByAccount 查询失败,跳过主会话归属登记`, error)
      }
      return
    }
    if (userId === undefined) {
      if (!reportedMissing.has(realm)) {
        reportedMissing.add(realm)
        console.error(`[eterna-tasks-access-bridge] realm「${realm}」不在 access 用户表(realm 与登录账号名不对齐?),跳过该账号主会话归属登记`)
      }
      return
    }
    reportedMissing.delete(realm)
    const resolved = runtime.masterIdFor?.(realm)
    const masterId = typeof resolved === 'string' && resolved !== '' ? resolved : masterIdConvention(realm)
    try {
      // 幂等:行已在且归属正确 → 不写。
      if (store.sessionOwner(masterId) === userId) {
        reportedFailure.delete(realm)
        return
      }
      store.recordSession(masterId, userId, null)
      reportedFailure.delete(realm)
      logger?.info?.(`[eterna-tasks-access-bridge] 主会话 ${masterId} 已登记归属账号「${realm}」(id=${userId})`)
    } catch (error) {
      if (!reportedFailure.has(realm)) {
        reportedFailure.add(realm)
        console.error(`[eterna-tasks-access-bridge] 账号「${realm}」主会话归属登记失败`, error)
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
    for (const realm of realms) registerRealm(realm)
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
