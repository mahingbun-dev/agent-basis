/**
 * 账号模型策略的装配助手——把「真值文件 + 模型目录」装成 `TasksOptions` 需要的两个端口
 * (60 号 WP4/WP5;§7.1「策略由 access 账号域持有」、§8.2「accept 时冻结快照」)。
 *
 * ## 为什么需要这一层
 * WP5 已经交付了两个零件(`AccountModelPolicy` 与 `executionModelResolver`),但**没有任何
 * 生产装配把它们接上**——`TasksOptions.resolveExecutionModel` 在全仓只有类型与测试消费。
 * 后果与「worker 工具面全仓无消费方」同类:设置面板能存策略,工单却永远按部署默认跑,
 * MP-02/MP-04/MP-05 静默失效。
 *
 * ## 设计约束
 * - 策略快照与设置面**必须共享同一实例**(§10.3「不得在新界面之外保留第二套模型真值」):
 *   本函数返回的 snapshot 同时喂 `TasksOptions.modelPolicy` 与解析器;
 * - 目录是**调用时现取**(目录随供应商/账号权限变化,不能在装配时钉死);
 * - 坏策略文件不得让账号不可用:读盘失败 → 空文档快照 + 一个恒报错的解析器,由工单
 *   层面的 `modelError` 显式暴露(§13「不静默跟部署默认」)。
 */
import { AccountModelPolicy, executionModelResolver, loadModelPolicy, MODEL_POLICY_FILE, modelPolicyPath } from './model-policy-store.ts'
import { emptyModelPolicy, type ModelCatalogPort } from './model-policy.ts'
import type { ExecutionModelSnapshot } from '../core/index.ts'

/** 装配产物:`TasksOptions` 的两个模型端口。 */
export interface AccountModelWiring {
  /** 共享快照(设置面保存与执行解析吃同一实例)。 */
  readonly policy: AccountModelPolicy
  /** accept 时的执行模型解析器(§8.2)。 */
  readonly resolveExecutionModel: (workType: string, effort: string | undefined) => ExecutionModelSnapshot | { readonly error: string }
}

/**
 * 为一个账号工作区装配模型端口。
 *
 * @param workspaceRoot - 账号工作区(策略文件在 `<它>/.eterna/model-policy.json`)
 * @param catalogOf - 目录端口**现取**面(每次解析时调用:目录随供应商与权限变化)
 * @param now - 时间源(快照的 selectedAt;测试可注入)
 */
export function accountModelWiring(
  workspaceRoot: string,
  catalogOf: () => ModelCatalogPort,
  now: () => string = () => new Date().toISOString(),
): AccountModelWiring {
  const loaded = loadModelPolicy(workspaceRoot)
  if (!loaded.ok) {
    // 坏文件:账号其余功能照常,但解析一律报可行动原因(§13「不静默跟部署默认」)。
    // 快照给空文档(设置面板读面另有 loadModelPolicy 的 corrupt 分支显示「需修复」);
    // 修复文件后账号回收重建即恢复。
    const broken = new AccountModelPolicy(workspaceRoot, emptyModelPolicy())
    return {
      policy: broken,
      resolveExecutionModel: () => ({
        error: `账号模型策略文件损坏(${modelPolicyPath(workspaceRoot)},${MODEL_POLICY_FILE}),请在「主控与执行模型」中修复:${loaded.detail}`,
      }),
    }
  }
  const policy = new AccountModelPolicy(workspaceRoot)
  // 目录在每次解析时现取:executionModelResolver 收固定目录,故用惰性适配包一层。
  const lazyCatalog: ModelCatalogPort = {
    capabilitiesOf: (provider, model) => catalogOf().capabilitiesOf(provider, model),
  }
  return { policy, resolveExecutionModel: executionModelResolver(policy, lazyCatalog, now) }
}

