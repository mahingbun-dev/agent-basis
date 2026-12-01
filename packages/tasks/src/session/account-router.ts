/**
 * 账号路由器——「工具只注册一次、执行时按会话解析账号 runtime」(60 号 §5.2 约束 2,WP1-b)。
 *
 * ## 为什么要这一层
 * 宿主里 `ctx.tools.register` 是全局命名空间:同名词第二次注册直接抛错(2026-11-23 线上
 * 实证,worker 工具面接线注释有据)。所以多账号**不能**按账号各注册一遍 14 个
 * orchestrator 工具(§5.2 约束 1「不得按账号重复执行插件 apply」)。正确形态是:
 *
 * 1. 宿主层注册一份工具(名字/描述/schema 与账号无关,来自 `orchestratorTools` 的静态文本);
 * 2. 每次 execute 拿到宿主给的 `agent`(会话),经 `accountOfSession` 解析出 AccountContext;
 * 3. `AccountRuntimeManager.forAccount` 取/建该账号的 runtime(并发共享 in-flight);
 * 4. 用该 runtime 的 host 现建内层工具并委派执行。
 *
 * 本文件只做 2–4 的纯逻辑,不碰注册面:注册与 `when` 谓词归装配面(plugin.ts),这样
 * 多账号路由可以在没有宿主的情况下被单测钉住(与 account.ts 同一纪律)。
 *
 * ## fail-closed(60 号 §5.1)
 * 解析不出账号(匿名/无归属/工作区缺失)与工厂失败一律返回结构化失败,由装配面映射成
 * 工具回包或 HTTP 错误;**不得**回落到某个默认账号(尤其不能拿「第一个已建 runtime」凑合——
 * 那正是跨账号越权面)。
 */
import type { AccountContext, AccountResolutionFailure } from './account.ts'
import type { AccountRuntimeHandle, AccountRuntimeManager } from './account-runtime.ts'
import type { Tool } from '../tools/tool.ts'

/** 路由失败的结构化原因:账号解析失败原样透传,装配失败单独一码(可重试,账号可修复)。 */
export type AccountRouteFailure =
  | AccountResolutionFailure
  | { readonly code: 'runtimeUnavailable'; readonly realm: string; readonly detail: string }

export type AccountRoute<Runtime> =
  | { readonly ok: true; readonly account: AccountContext; readonly runtime: Runtime }
  | { readonly ok: false; readonly failure: AccountRouteFailure }

/** 路由失败的中文可行动提示(工具回包/HTTP 错误体直接展示;不泄露其他账号信息)。 */
export function accountRouteFailureMessage(failure: AccountRouteFailure): string {
  if (failure.code === 'runtimeUnavailable') {
    return `账号 ${failure.realm} 的任务内核暂时不可用(${failure.detail});请稍后重试或联系管理员`
  }
  switch (failure.code) {
    case 'anonymous': return '这次调用没有可识别的登录身份,任务功能需要登录后使用'
    case 'unknownAccount': return '当前会话没有对应的账号归属,请联系管理员核查账号配置'
    case 'missingWorkspace': return `账号 ${failure.realm} 的工作区尚未开通或已被移除,请联系管理员`
    case 'workspaceMismatch': return `账号 ${failure.realm} 的工作区记录与实际不一致,请联系管理员核查`
  }
}

/** 会话 → 账号的解析端口(glue 按 access 会话归属注入;本包不 import access,§5.1)。 */
export interface AccountSessionDirectory {
  /**
   * 会话归属解析。`undefined` = 该会话不属于任何账号(匿名/宿主内部会话,如 subagent)。
   * 实现方必须 fail-closed:查不到就返回 undefined,不得用「最近活跃账号」兜底。
   */
  accountOfSession(sessionId: string): AccountContext | undefined
}

/**
 * 账号路由器:agent 会话 id → 账号 → runtime(§5.2 约束 2 的解析半边)。
 *
 * @typeParam Runtime - 账号 runtime 形状(生产为 `TasksRuntime`,测试可为任意桩)。
 */
export class AccountRouter<Runtime extends AccountRuntimeHandle> {
  readonly #manager: Pick<AccountRuntimeManager<Runtime>, 'forAccount'>
  readonly #directory: AccountSessionDirectory

  constructor(options: {
    manager: Pick<AccountRuntimeManager<Runtime>, 'forAccount'>
    directory: AccountSessionDirectory
  }) {
    this.#manager = options.manager
    this.#directory = options.directory
  }

  /** 该会话所属账号(不做 runtime 装配;分面谓词与日志用)。 */
  accountOf(sessionId: string): AccountContext | undefined {
    if (sessionId === '') return undefined
    return this.#directory.accountOfSession(sessionId)
  }

  /**
   * 取该会话所属账号的 runtime(懒建,同账号并发共享 in-flight)。
   *
   * 注意这里**不**接受 realm 直传:所有入口都必须先有会话身份(§3.2-#1「禁止直接传
   * realm 绕过」)。需要 realm 级操作的装配面(启动恢复)直接用 manager.forAccount。
   */
  async route(sessionId: string): Promise<AccountRoute<Runtime>> {
    const account = this.accountOf(sessionId)
    if (account === undefined) return { ok: false, failure: { code: 'anonymous' } }
    try {
      const runtime = await this.#manager.forAccount(account)
      return { ok: true, account, runtime }
    } catch (error) {
      // AccountRuntimeError 带 realm;其余异常同样归入「该账号装配失败」,不冒充解析失败。
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, failure: { code: 'runtimeUnavailable', realm: account.realm, detail } }
    }
  }
}

/** 从宿主 execute 的 `agent` 参数取出会话 id(形状容忍:测试桩与宿主 Agent 同一读法)。 */
export function sessionIdOfAgent(agent: unknown): string | undefined {
  const id = (agent as { readonly id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 把「随账号变化的内层工具」代理成一个宿主层单次注册的工具(§5.2 约束 1/2 的执行半边)。
 *
 * - 名字/描述/schema 取模板:这些文本与账号无关(静态常量),模型面不需要知道账号存在;
 * - execute 每次现解模板(`resolve` 返回该会话对应的同名内层工具),解析失败抛
 *   `AccountRouteToolError`——装配面据此把结构化原因映射成可行动文案,且**不**静默
 *   落到别的账号上;
 * - `agent` 原样透传给内层工具(共享 read 的双模收窄依赖它)。
 */
export function routedTool(template: Tool, resolve: (agent: unknown) => Promise<Tool>): Tool {
  return {
    name: template.name,
    description: template.description,
    schema: template.schema,
    // 参数已由宿主层按同一 schema 解析(装配面投影的 schema 即 template.schema),
    // 内层工具因此不重复 parse;agent 原样透传(共享 read 的双模收窄依赖它)。
    execute: (args, signal, agent) => resolve(agent).then(inner => inner.execute(args, signal, agent)),
  }
}

/** 路由型工具的失败载体:携带结构化原因,供装配面转成回包文案(不携带其他账号数据)。 */
export class AccountRouteToolError extends Error {
  readonly failure: AccountRouteFailure
  constructor(failure: AccountRouteFailure) {
    super(accountRouteFailureMessage(failure))
    this.name = 'AccountRouteToolError'
    this.failure = failure
  }
}

/** 工厂失败(带 realm)转路由失败——与 AccountRouter.route 同一映射,装配面共用。 */
export function routeFailureOf(realm: string, error: unknown): AccountRouteFailure {
  if (error instanceof AccountRouteToolError) return error.failure
  const detail = error instanceof Error ? error.message : String(error)
  return { code: 'runtimeUnavailable', realm, detail }
}
