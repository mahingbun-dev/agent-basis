/**
 * 「主控与执行模型」设置面的宿主半边(60 号 §10)。
 *
 * 与 tasks 既有设置面(policy/face.ts)的分工:
 * - 既有设置面管**部署策略**(评估/执行器/预算/门禁/来源),admin 专属,存 SQLite 分块;
 * - 本面管**账号模型策略**(七角色 primary/fallback/档位),账号本人可读写,存
 *   `<账号工作区>/.eterna/model-policy.json`(session/model-policy-store.ts)。
 *
 * 三条纪律:
 * 1. **按调用给工作区**:realm 不是账号(§10.1「不再沿用只有 admin 才能读的单 realm
 *    假设」),路由层用登录主体的账号根调用;本面按根缓存快照,同一账号多次读写共用
 *    一份内存文档。缺省根 = 装配时的 tasks 工作区(单账号旧部署与测试形态)。
 * 2. **目录能力由调用方传入**:`ModelCatalogPort` 的数据源是 access 的 modelCatalog
 *    (仅 access 能取),本包不 import access;路由取到目录后随请求传入,面本身保持
 *    同步纯逻辑(可单测,不藏网络)。
 * 3. **保存与读取都是结果 union**:冲突/非法/文件损坏分别映射 409/400/503 类语义,
 *    不抛异常穿过路由层(access 为 Tier1,只做 HTTP 映射)。
 */
import {
  ModelPolicyDocumentSchema, checkModelCapability,
  type CapabilityVerdict, type ModelCatalogPort, type ModelChoice, type ModelPolicyDocument, type ModelRole,
  type RolePolicy,
} from '../session/model-policy.ts'
import { AccountModelPolicy } from '../session/model-policy-store.ts'

/** 读面结果(损坏文件不能被当成空策略——面板要显示「需修复」而不是空白表单)。 */
export type ModelPolicyReadResult =
  | { readonly ok: true; readonly revision: number; readonly document: ModelPolicyDocument }
  | { readonly ok: false; readonly code: 'corrupt'; readonly message: string }

/** 保存结果(access 映射:conflict→409、invalid→400、corrupt→503)。 */
export type ModelPolicyFaceSaveResult =
  | {
    readonly ok: true
    readonly saved: boolean
    readonly revision: number
    readonly document: ModelPolicyDocument
    /** 能力校验的非阻断提示(能力未声明等;硬失败走 invalid)。 */
    readonly warnings: readonly string[]
  }
  | { readonly ok: false; readonly code: 'conflict'; readonly message: string; readonly currentRevision: number }
  | { readonly ok: false; readonly code: 'invalid'; readonly message: string }
  | { readonly ok: false; readonly code: 'corrupt'; readonly message: string }

/**
 * 模型策略设置面(挂在 ctx.tasks 服务上;access 经反射键 'tasks' 结构解析)。
 *
 * `workspaceRoot` 缺席 = 装配时的 tasks 工作区(单账号形态);传入登录账号根即为该账号的
 * 策略(多账号形态,§7.1「真值在账号工作区」)。
 */
export interface ModelPolicyFace {
  /** 装配时的缺省工作区根(面板可用它判定「是否当前账号」;access 一般直接传账号根)。 */
  readonly defaultWorkspaceRoot: string
  read(workspaceRoot?: string): ModelPolicyReadResult
  save(workspaceRoot: string | undefined, revision: number, changes: Readonly<Record<string, unknown>>,
    catalog?: ModelCatalogPort): ModelPolicyFaceSaveResult
}

/** 角色 → 中文名(错误定位与提示共用;UI 侧另有一份展示名)。 */
const ROLE_NAMES: Readonly<Record<ModelRole, string>> = {
  orchestrator: '主控', simple: '简单执行', code: '代码执行', research: '调研执行',
  reviewer: '复核', image: '图片', video: '视频',
}

/** 一次保存里被改动角色涉及的 (角色, 策略) 对(能力校验的遍历面)。 */
function changedRolePolicies(document: ModelPolicyDocument, changes: Readonly<Record<string, unknown>>): Array<[ModelRole, RolePolicy]> {
  const pairs: Array<[ModelRole, RolePolicy]> = []
  for (const role of Object.keys(changes) as ModelRole[]) {
    const value = document[role] as RolePolicy | undefined
    if (value !== undefined) pairs.push([role, value])
  }
  return pairs
}

/** 校验某角色策略里每个选择的可用性;返回硬失败与提示两类。 */
function capabilityProblems(role: ModelRole, policy: RolePolicy, catalog: ModelCatalogPort): {
  readonly failures: string[]
  readonly warnings: string[]
} {
  const failures: string[] = []
  const warnings: string[] = []
  const choices: ModelChoice[] = [...(policy.primary === null ? [] : [policy.primary]), ...policy.fallbacks]
  // code/research 的档位覆盖同样要校验(否则面板能存进一个跑不起来的档位)。
  // 用 `in` 而不是可选字段读:RolePolicy 联合里只有 code/research 带 byEffort,
  // 直接读会把类型收窄成「恒假」(no-unnecessary-condition)。
  const tiered = policy as RolePolicy & { byEffort?: Record<string, RolePolicy> }
  if (tiered.byEffort !== undefined) {
    // Object.values 而非 entries + undefined 过滤:zod strict 的档位字段是可选的,
    // 但序列化后缺席键根本不在对象里,不必对「存在但为 undefined」再做一层判断。
    for (const [tier, tierPolicy] of Object.entries(tiered.byEffort)) {
      const tierChoices = [...(tierPolicy.primary === null ? [] : [tierPolicy.primary]), ...tierPolicy.fallbacks]
      for (const choice of tierChoices) {
        const verdict: CapabilityVerdict = checkModelCapability(role, choice, catalog)
        if (verdict.ok) warnings.push(...verdict.warnings.map(text => `${tier}:${text}`))
        else failures.push(`${tier} 档位 ${choice.provider}/${choice.model}:${verdict.reason}`)
      }
    }
  }
  for (const choice of choices) {
    const verdict = checkModelCapability(role, choice, catalog)
    if (verdict.ok) warnings.push(...verdict.warnings)
    else failures.push(`${choice.provider}/${choice.model}:${verdict.reason}`)
  }
  return { failures, warnings }
}

/**
 * 只在内存里做一次「合并 + 校验」而不落盘(纯函数),供保存前的能力校验使用。
 * 抽成独立函数是为了让 `save` 能在**写盘前**拒绝能力不符的配置(§7.3)。
 */
export function previewModelPolicySave(current: ModelPolicyDocument, revision: number,
  changes: Readonly<Record<string, unknown>>): { readonly ok: true; readonly document: ModelPolicyDocument }
  | { readonly ok: false; readonly code: 'conflict' | 'invalid'; readonly message: string } {
  if (current.revision !== revision) {
    return { ok: false, code: 'conflict', message: `设置已被其他保存更新（当前 revision ${current.revision}），已重新加载，请修改后重试` }
  }
  const merged = { ...current, ...changes, revision: current.revision + 1 }
  const parsed = ModelPolicyDocumentSchema.safeParse(merged)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, code: 'invalid', message: `设置校验未通过：${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : '未知原因'}` }
  }
  return { ok: true, document: parsed.data }
}

/**
 * 创建设置面。
 *
 * 策略快照按工作区根惰性构建(构造时不读盘——坏文件不得让宿主启动失败);载入失败保持
 * 「损坏」状态,直到修复文件后一次成功读取为止。`share` 让装配面把缺省根的同一
 * `AccountModelPolicy` 交给执行解析器(WP5 的 `executionModelResolver`),保存后面板与
 * accept 侧看到同一份内存文档。
 */
export function createModelPolicyFace(options: {
  readonly workspaceRoot: string
  /** 装配面提供的共享快照(缺省根专用,保证 accept 侧热改立即生效)。 */
  readonly share?: AccountModelPolicy
}): ModelPolicyFace {
  const snapshots = new Map<string, AccountModelPolicy>()
  const corrupt = new Map<string, string>()
  if (options.share !== undefined) snapshots.set(options.workspaceRoot, options.share)

  const at = (workspaceRoot: string): AccountModelPolicy | undefined => {
    const cached = snapshots.get(workspaceRoot)
    if (cached !== undefined) return cached
    try {
      const created = new AccountModelPolicy(workspaceRoot)
      snapshots.set(workspaceRoot, created)
      corrupt.delete(workspaceRoot)
      return created
    } catch (error) {
      corrupt.set(workspaceRoot, error instanceof Error ? error.message : String(error))
      return undefined
    }
  }

  return {
    defaultWorkspaceRoot: options.workspaceRoot,
    read(workspaceRoot?: string): ModelPolicyReadResult {
      const root = workspaceRoot ?? options.workspaceRoot
      const loaded = at(root)
      if (loaded === undefined) return { ok: false, code: 'corrupt', message: corrupt.get(root) ?? '模型策略文件不可读' }
      return { ok: true, revision: loaded.revision, document: loaded.document }
    },
    save(workspaceRoot, revision, changes, catalog): ModelPolicyFaceSaveResult {
      const root = workspaceRoot ?? options.workspaceRoot
      const loaded = at(root)
      if (loaded === undefined) return { ok: false, code: 'corrupt', message: corrupt.get(root) ?? '模型策略文件不可读' }
      // 只允许已知角色键(拼错的键 zod strict 也会拒,这里先给出点名原因)。
      const unknown = Object.keys(changes).filter(key => !(key in loaded.document))
      if (unknown.length > 0) return { ok: false, code: 'invalid', message: `未知角色：${unknown.join('、')}` }
      // §7.3「保存层能力校验」必须先于写盘:先纯函数合并校验,能力硬失败直接拒(不落盘),
      // 通过后才走 CAS 写盘(写盘内部再校验一次 revision,吸收预览与写之间的并发变更)。
      const preview = previewModelPolicySave(loaded.document, revision, changes)
      if (!preview.ok) {
        return preview.code === 'conflict'
          ? { ok: false, code: 'conflict', message: preview.message, currentRevision: loaded.revision }
          : { ok: false, code: 'invalid', message: preview.message }
      }
      const warnings: string[] = []
      if (catalog !== undefined) {
        const failures: string[] = []
        for (const [role, rolePolicy] of changedRolePolicies(preview.document, changes)) {
          const verdict = capabilityProblems(role, rolePolicy, catalog)
          failures.push(...verdict.failures.map(text => `${ROLE_NAMES[role]}：${text}`))
          warnings.push(...verdict.warnings.map(text => `${ROLE_NAMES[role]}：${text}`))
        }
        if (failures.length > 0) {
          return { ok: false, code: 'invalid', message: `模型能力不符：${failures.join('；')}` }
        }
      }
      const result = loaded.save({ revision, changes })
      if (!result.ok) {
        if (result.reason === 'conflict') {
          return {
            ok: false, code: 'conflict', currentRevision: result.currentRevision,
            message: `设置已被其他保存更新（当前 revision ${result.currentRevision}），已重新加载，请修改后重试`,
          }
        }
        if (result.reason === 'corrupt') return { ok: false, code: 'corrupt', message: result.detail }
        return { ok: false, code: 'invalid', message: `设置校验未通过：${result.detail}` }
      }
      return { ok: true, saved: true, revision: result.document.revision, document: result.document, warnings }
    },
  }
}
