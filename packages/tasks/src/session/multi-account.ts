/**
 * 多账号装配面——把单账号的 `TasksOptions` 按 `AccountContext` 派生出该账号的装配选项
 * (60 号 §5.2 约束 1/2/5,WP1-b 的装配半边)。
 *
 * ## 为什么需要这一层
 * `createTasks()` 是「一个账号的完整装配」,账号之间只有少数输入不同(realm、工作区目录、
 * 模型策略、执行模型解析器、会话主人)。把这些差异收敛成一个纯函数后:
 * - hub 工厂只需 `account => createTasks(perAccountOptions(base, account))`,不需要知道
 *   access 的任何事实(依赖方向纪律);
 * - 「哪些字段必须按账号覆盖、哪些必须显式丢弃」可以被单测钉住——这是多账号隔离最容易
 *   出错的地方:漏掉一个 `masterId` 就会让所有账号共用同一个主会话(§5.3 反面)。
 *
 * ## 必须丢弃的输入(不是「覆盖」,是「禁止继承」)
 * - `masterId`:单账号部署的显式注入;多账号下每个账号的 master 由 `masterSessionId(realm)`
 *   确定性派生,继承它会让 B 账号指向 A 的主会话;
 * - `realm` / `dirOf` / `tenantRoot`:账号自己的值来自 AccountContext.workspaceRoot
 *   (access 已校验存在),不再走部署指名的 realm 派生;
 * - `modelPolicy` / `resolveExecutionModel`:策略真值在**账号工作区**
 *   (`.eterna/model-policy.json`),由装配面按账号给(见下两个可选端口)。
 */
import { existsSync } from 'node:fs'
import type { AccountContext } from './account.ts'
import type { AccountModelPolicy } from './model-policy-store.ts'
import { accountModelWiring } from './model-wiring.ts'
import type { ModelCatalogPort } from './model-policy.ts'
import type { TasksOptions } from '../plugin.ts'
import type { ActorRef } from '../core/index.ts'

/**
 * 多账号接线(装配面注入;缺席 = 单账号旧形态,行为与改造前完全一致)。
 *
 * 只放**账号差异**;共享端口(sessionHost/channels/compaction/scope 的其余部分)仍在
 * 基础 `TasksOptions` 里,由 hub 原样透传给每个账号的装配。
 */
export interface MultiAccountOptions {
  /**
   * 哪些账号在启动时就要恢复(§5.2 约束 5:有开放 Assignment 或未结算 Effects 的账号
   * 不能等用户打开页面)。装配面从持久台账给出;本层不猜。
   */
  accounts?: () => readonly AccountContext[]
  /**
   * 该账号是否仍有活动工作(open Assignment/未结算 Effects/活跃 SSE)的附加判据;
   * 闲置回收与容量(LRU)回收跳过它(进程关闭为全量回收)。装配面另有按 runtime 自身
   * 状态的生产判据(开放工单/占用槽位/未结算 effect),本端口是其补充。
   */
  readonly pinned?: (account: AccountContext, runtime: { readonly masterId: string | undefined }) => boolean
  /** 该账号的模型策略快照(真值在 `<账号工作区>/.eterna/model-policy.json`)。 */
  readonly modelPolicyFor?: (account: AccountContext) => AccountModelPolicy
  /** 该账号的执行模型解析器(accept 时冻结 Execution.model;§8.2)。 */
  readonly resolveExecutionModelFor?: (account: AccountContext) => TasksOptions['resolveExecutionModel']
  /**
   * 模型目录端口现取面(§7.3 能力校验与 §8.2 解析共用)。
   *
   * 在位时**自动**为每个账号装配 `AccountModelPolicy` + `executionModelResolver`
   * (session/model-wiring.ts),此时 `modelPolicyFor`/`resolveExecutionModelFor` 不必再给
   * ——它们是逃生口(自定义真值位置/自定义解析)。两者都给时显式端口优先。
   */
  readonly modelCatalog?: () => ModelCatalogPort
  /**
   * 该账号 webchat 消息的发送者(缺省 `{ source: 'webchat', id: account.realm }`——
   * 单账号时代「主会话的主人是部署账号」的多账号对应)。
   */
  readonly actorFor?: (account: AccountContext) => ActorRef
}

/** 按账号派生的装配输入(runtime 工厂的入参;纯函数,可单测)。 */
export interface AccountTasksOptions {
  readonly realm: string
  readonly workspaceRoot: string
  readonly options: TasksOptions
}

/**
 * 基础装配选项 → 某账号的装配选项(见文件头「必须丢弃的输入」)。
 *
 * `dirOf` 返回该账号的工作区根:任务库落在 `<workspaceRoot>/.eterna/`,与 access 登录
 * 开通的布局一致(store.ts 引导自建库目录)。**工作区根本身必须已存在**——不存在即返回
 * undefined,`createTasks` 按 fail-closed 抛错不开库(60 号 §5.1:目录不存在是结构化
 * 失败,不得把 cwd 或共享目录当工作区)。
 */
export function perAccountOptions(
  base: TasksOptions,
  account: AccountContext,
  multi: MultiAccountOptions = {},
): AccountTasksOptions {
  // 显式列出被丢弃/覆盖的键:意图写在这里,而不是散落在一次展开里。
  const {
    realm: _realm, dirOf: _dirOf, tenantRoot: _tenantRoot, masterId: _masterId,
    modelPolicy: _modelPolicy, resolveExecutionModel: _resolveExecutionModel, ...shared
  } = base
  const modelPolicy = multi.modelPolicyFor?.(account)
  const resolveExecutionModel = multi.resolveExecutionModelFor?.(account)
  // 端口未显式给但目录现取面在位:自动装配(策略真值在账号工作区,解析器与设置面
  // 共享同一快照——§10.3「不得保留第二套模型真值」)。
  const derived = modelPolicy === undefined && resolveExecutionModel === undefined && multi.modelCatalog !== undefined
    ? accountModelWiring(account.workspaceRoot, multi.modelCatalog)
    : undefined
  const effectivePolicy = modelPolicy ?? derived?.policy
  const effectiveResolver = resolveExecutionModel ?? derived?.resolveExecutionModel
  const actor = multi.actorFor?.(account)
  return {
    realm: account.realm,
    workspaceRoot: account.workspaceRoot,
    options: {
      ...shared,
      // 账号工作区即租户库目录;目录不存在 = 未开通/被移除(60 号 §5.1 fail-closed)。
      dirOf: (): string | undefined => (existsSync(account.workspaceRoot) ? account.workspaceRoot : undefined),
      // 账号显式分离:主会话恒由 masterSessionId(realm) 确定性派生(§5.3),不继承部署注入。
      ...(actor === undefined ? {} : { sessionOwner: (): ActorRef => actor }),
      ...(effectivePolicy === undefined ? {} : { modelPolicy: effectivePolicy }),
      ...(effectiveResolver === undefined ? {} : { resolveExecutionModel: effectiveResolver }),
    },
  }
}
