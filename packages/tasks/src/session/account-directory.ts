/**
 * 多账号端口自派生——从宿主 ctx 机会读取 access 的账号目录服务(60 号 §5.1/§5.2,WP8 接线)。
 *
 * ## 为什么需要这一层
 * WP1-b 的 `defineMultiAccountTasksPlugin` 是 opt-in 工厂,但**没有任何部署行用它**:
 * super 模板的 `- id: eterna-tasks / name: '@eterna/tasks'` 加载的是包根默认导出
 * (`defineTasksPlugin()`,单账号)。后果与「worker 工具面无消费方」「resolveExecutionModel
 * 无消费方」同类:多账号能力全套齐备却永远跑不到,MA-01…MA-09 静默不成立。
 *
 * ## 设计:自派生而非改模板
 * 沿用本仓既有的 `sessionHostFromContext` / `compactionFromContext` 反射惯例——宿主服务
 * 在位于 `eternaAccounts` 时自动切多账号;缺席且无固定 realm 时 tasks 保持未装配
 * (fail-closed,health 暴露,等待该服务);仅显式配置固定 realm/sessionHost 才走单账号。这样:
 * - 同一份模板/service 行在 base(无 access 账号目录)与 super 双形态通用;
 * - 部署面零改动,不存在「模板改了但清单没同步」的双清单陷阱;
 * - 单账号部署的行为逐字不变(§5.2 约束 1 的「宿主只 apply 一次」由 defineTasksPlugin
 *   的单一 apply 天然满足)。
 *
 * ## 端口契约(access 侧提供,本包只消费结构面)
 * access 在 apply 期 `ctx.provide('eternaAccounts', ...)` 暴露:
 * - `list()`:全部已开通账号(启动预热面,§5.2 约束 5)
 * - `ofSession(sessionId)`:会话 → 账号(realm 路由的唯一真值;内部走 sessions 归属台账,
 *   含子代理父链回退)
 * - `pinned(realm)`:该账号是否仍有活动工作(有则关停时不强杀)
 *
 * 三者缺一即视为「未就绪」返回 undefined:缺 ofSession 会退化成「所有会话解析不出账号」,
 * 缺 list 会让有活动工单的账号等用户打开页面才恢复——都是 60 号点名的静默失效面。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AccountContext } from './account.ts'
import type { AccountSessionDirectory } from './account-router.ts'
import type { MultiAccountOptions } from './multi-account.ts'
import type { ActorRef } from '../core/index.ts'

/** access 账号目录服务(结构端口;本包不 import access)。 */
export interface AccountDirectoryService {
  /** 全部已开通账号(workspaceRoot 已由 access 校验存在)。 */
  list(): readonly AccountContext[]
  /** 会话 → 账号;未登记/孤儿返回 undefined(fail-closed,不退默认账号)。 */
  ofSession(sessionId: string): AccountContext | undefined
  /** 该账号是否仍有活动工作(开放 Assignment / 未结算 Effects / 活跃 SSE)。 */
  pinned?(realm: string): boolean
}

/** access 服务的反射键(与 'tasks'/'eternaTenantArtifacts' 同族命名)。 */
export const ACCOUNTS_SERVICE_ID = 'eternaAccounts'

/**
 * 从宿主 ctx 读取账号目录服务(双路反射惯例:直读 try/catch + reflect.get 兜底)。
 *
 * @param ctx - 宿主插件上下文。
 * @returns 结构面完整的账号目录;缺席或方法不全返回 undefined(调用方无固定 realm 时保持
 *   未装配 fail-closed,仅显式固定 realm/sessionHost 才走单账号)。
 */
export function accountDirectoryFromContext(ctx: Context): AccountDirectoryService | undefined {
  const reflect = (ctx as unknown as { readonly reflect?: { get(name: string, strict?: boolean): unknown } }).reflect
  const ctxAny = ctx as unknown as Record<string, unknown>
  let service: unknown
  try {
    const direct = ctxAny[ACCOUNTS_SERVICE_ID]
    if (typeof direct === 'object' && direct !== null) service = direct
  } catch { /* filtered ctx 直读抛错=未注入,落 reflect 兜底(sessionHostFromContext 同款) */ }
  if (service === undefined) {
    const value = reflect?.get(ACCOUNTS_SERVICE_ID, false)
    if (typeof value === 'object' && value !== null) service = value
  }
  if (service === undefined) return undefined
  const record = service as Record<string, unknown>
  if (typeof record['list'] !== 'function' || typeof record['ofSession'] !== 'function') return undefined
  return service as AccountDirectoryService
}

/**
 * 账号目录 → `defineMultiAccountTasksPlugin` 需要的 `multiAccount` 端口。
 *
 * 只填**账号差异**(§5.2):共享端口仍在基础 `TasksOptions` 里原样透传。刻意不填
 * `modelPolicyFor`/`resolveExecutionModelFor`——那两个由 `perAccountOptions` 按
 * `modelCatalog` 现取面自动装配(策略真值在账号工作区的 `.eterna/model-policy.json`)。
 *
 * @param directory - access 账号目录服务。
 * @param catalogOf - 模型目录现取面(§7.3;由宿主 sessionController.modelCatalog 适配)。
 * @param actorFor - 账号 → webchat 发送者(缺省 `{ source: 'webchat', id: realm }`)。
 */
export function multiAccountOptionsFrom(
  directory: AccountDirectoryService,
  catalogOf: MultiAccountOptions['modelCatalog'],
  actorFor?: (account: AccountContext) => ActorRef,
): MultiAccountOptions & { readonly directory: AccountSessionDirectory } {
  return {
    accounts: () => directory.list(),
    directory: { accountOfSession: (sessionId: string) => directory.ofSession(sessionId) },
    ...(directory.pinned === undefined ? {} : { pinned: (account: AccountContext) => directory.pinned?.(account.realm) === true }),
    ...(catalogOf === undefined ? {} : { modelCatalog: catalogOf }),
    ...(actorFor === undefined ? {} : { actorFor }),
  }
}
