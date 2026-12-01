/**
 * 账号级模型策略——七类角色的 primary/fallback 与解析(60 号 §7)。
 *
 * 为什么落在账号域:模型策略同时被 Tier2 tasks(选执行模型)与 Tier1 imagegen(选生成
 * 模型)消费。若只存 tasks,imagegen 将被迫反向依赖 tasks,web/super 也会形成两套默认
 * 模型真值(60 号 §7.1)。因此真值是 `<账号工作区>/.eterna/model-policy.json`,
 * tasks 与 imagegen 经结构化端口现读,互不 import。
 *
 * 三条纪律:
 * 1. **不发明模型**:`primary: null` 表示未配置,新工单报「请完成模型配置」,不猜默认;
 * 2. **能力未知不伪报支持**:校验只拒绝「明确不支持」;未知能力保留但标注,媒体模态未知
 *    不可选(§7.3);
 * 3. **保存与 launch 双层校验**:目录/启用可能在两次操作之间变化(§7.3 第 6 条)。
 *
 * 同步执行约束(§7.1):Engine 的 `decide` 是同步事务,不能在其中读 JSON 或等网络。
 * 因此解析器只吃**已载入内存的策略快照**,载入由 `forAccount` 在 runtime 就绪前完成。
 */
import { z } from 'zod'
import { isEffortTier, type ExecutionModelSnapshot, type ModelRef, type WorkType } from '../core/model.ts'

/** 七类模型角色(60 号 §7.2)。 */
export const MODEL_ROLES = ['orchestrator', 'simple', 'code', 'research', 'reviewer', 'image', 'video'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

/** `auto` 是保留值(交 thinking-auto);其余值必须命中模型目录声明的档位。 */
export const AUTO_REASONING = 'auto'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().min(1).optional(),
}).strict()
export type ModelChoice = z.infer<typeof ModelChoiceSchema>

const RolePolicySchema = z.object({
  primary: ModelChoiceSchema.nullable(),
  fallbacks: z.array(ModelChoiceSchema).max(5).default([]),
}).strict()
export type RolePolicy = z.infer<typeof RolePolicySchema>

const EffortKeyedSchema = RolePolicySchema.extend({
  byEffort: z.object({
    simple: RolePolicySchema.optional(),
    compare: RolePolicySchema.optional(),
    complex: RolePolicySchema.optional(),
  }).strict().default({}),
}).strict()

const MediaPreferenceSchema = z.enum(['quality', 'balanced', 'speed', 'cost'])
export type MediaPreference = z.infer<typeof MediaPreferenceSchema>

/**
 * 策略文档(60 号 §7.2)。
 *
 * `schemaVersion: 1` 与 `revision` 一起构成 CAS 与迁移的锚点;`revision` 每次保存递增,
 * 客户端以 409 重新加载(§10.3)。
 */
export const ModelPolicyDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().nonnegative(),
  orchestrator: RolePolicySchema,
  simple: RolePolicySchema,
  code: EffortKeyedSchema,
  research: EffortKeyedSchema,
  reviewer: RolePolicySchema.extend({ requireDifferentProvider: z.boolean().default(false) }).strict(),
  image: RolePolicySchema.extend({ preference: MediaPreferenceSchema.default('balanced') }).strict(),
  video: RolePolicySchema.extend({ preference: MediaPreferenceSchema.default('balanced') }).strict(),
}).strict()
export type ModelPolicyDocument = z.infer<typeof ModelPolicyDocumentSchema>

/** 空策略(未配置任何模型):所有 primary 为 null。 */
export function emptyModelPolicy(): ModelPolicyDocument {
  const role = { primary: null, fallbacks: [] }
  return {
    schemaVersion: 1, revision: 0,
    orchestrator: role, simple: role,
    code: { ...role, byEffort: {} }, research: { ...role, byEffort: {} },
    reviewer: { ...role, requireDifferentProvider: false },
    image: { ...role, preference: 'balanced' }, video: { ...role, preference: 'balanced' },
  }
}

/** 模型在目录中的能力声明(60 号 §7.3;字段缺席 = 未知,不等于不支持)。 */
export interface ModelCapabilities {
  readonly provider: string
  readonly model: string
  /** 显式停用(供应商下架/账号未开通)。 */
  readonly enabled: boolean
  readonly inputModalities?: readonly ('text' | 'image' | 'audio' | 'video')[]
  readonly outputModality?: 'text' | 'image' | 'video'
  readonly toolCalling?: boolean
  readonly structuredOutput?: boolean
  readonly contextWindow?: number
  readonly reasoningEfforts?: readonly string[]
}

/** 目录查询面(端口;tasks 不 import access 的 catalog)。 */
export interface ModelCatalogPort {
  capabilitiesOf(provider: string, model: string): ModelCapabilities | undefined
}

/** 一次能力校验的结果。 */
export type CapabilityVerdict =
  | { readonly ok: true; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly reason: string }

/** 角色对模型能力的硬要求(60 号 §7.3 第 3 条)。 */
interface RoleRequirement {
  readonly outputModality?: 'text' | 'image' | 'video'
  readonly needsTools?: boolean
  readonly needsStructuredOutput?: boolean
  /** 媒体角色:模态未知不可选(§7.3 第 4 条)。 */
  readonly strictModality?: boolean
}

const requirementOf = (role: ModelRole): RoleRequirement => {
  switch (role) {
    case 'image': return { outputModality: 'image', strictModality: true }
    case 'video': return { outputModality: 'video', strictModality: true }
    case 'orchestrator': return { outputModality: 'text', needsTools: true, needsStructuredOutput: true }
    case 'simple': return { outputModality: 'text', needsTools: true }
    case 'code': return { outputModality: 'text', needsTools: true }
    case 'research': return { outputModality: 'text', needsTools: true }
    case 'reviewer': return { outputModality: 'text' }
  }
}

/**
 * 校验一个模型选择是否可用于某角色(60 号 §7.3)。
 *
 * 判据分层:
 * - 明确不支持(停用、模态不符、明确 false 的工具/结构化输出)→ 拒绝;
 * - 能力未知 → 文本角色保留并给警告;媒体角色**拒绝**(模态未知不可选);
 * - 固定推理档位必须在目录声明的档位里(未知档位不猜)。
 */
export function checkModelCapability(role: ModelRole, choice: ModelChoice, catalog: ModelCatalogPort): CapabilityVerdict {
  const requirement = requirementOf(role)
  const caps = catalog.capabilitiesOf(choice.provider, choice.model)
  if (caps === undefined) {
    // 目录里完全没有这个模型:媒体角色直接拒(不能凭空生成),文本角色拒绝(选不到就不该保存)。
    return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 不在模型目录中` }
  }
  if (!caps.enabled) return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 已停用` }
  const warnings: string[] = []
  if (requirement.outputModality !== undefined) {
    const actual = caps.outputModality
    if (actual === undefined) {
      if (requirement.strictModality) return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 的输出模态未声明,${role} 角色不可选` }
      warnings.push(`模型 ${choice.provider}/${choice.model} 的输出模态未声明`)
    } else if (actual !== requirement.outputModality) {
      return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 的输出模态是 ${actual},${role} 角色需要 ${requirement.outputModality}` }
    }
  }
  if (requirement.needsTools === true) {
    if (caps.toolCalling === false) return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 不支持工具调用,${role} 角色需要` }
    if (caps.toolCalling === undefined) warnings.push(`模型 ${choice.provider}/${choice.model} 的工具调用能力未声明`)
  }
  if (requirement.needsStructuredOutput === true) {
    if (caps.structuredOutput === false) return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 不支持结构化输出,${role} 角色需要` }
    if (caps.structuredOutput === undefined) warnings.push(`模型 ${choice.provider}/${choice.model} 的结构化输出能力未声明`)
  }
  const effort = choice.reasoningEffort
  if (effort !== undefined && effort !== AUTO_REASONING) {
    if (caps.reasoningEfforts === undefined) {
      warnings.push(`模型 ${choice.provider}/${choice.model} 未声明推理档位,无法确认「${effort}」`)
    } else if (!caps.reasoningEfforts.includes(effort)) {
      return { ok: false, reason: `模型 ${choice.provider}/${choice.model} 不支持推理档位「${effort}」;可用:${caps.reasoningEfforts.join(', ') || '无'}` }
    }
  }
  return { ok: true, warnings }
}

/** 一次解析的结果(60 号 §8.2 的 ExecutionModelSnapshot 内核)。 */
export interface ResolvedModel {
  readonly role: ModelRole
  readonly workType?: WorkType
  readonly effort?: string
  readonly policyRevision: number
  readonly primary: ModelChoice
  readonly fallbacks: readonly ModelChoice[]
  readonly selectionReason: string
}

export type ModelResolution =
  | { readonly ok: true; readonly resolved: ResolvedModel }
  /** 未配置:明确报「请完成模型配置」,不猜模型(§7.2 规则 4)。 */
  | { readonly ok: false; readonly reason: 'unconfigured'; readonly role: ModelRole }
  /** 配置存在但全部不可用(停用/能力不符):给出原因,不静默降级(§13)。 */
  | { readonly ok: false; readonly reason: 'unavailable'; readonly role: ModelRole; readonly detail: string }

/**
 * 媒体偏好 → 候选排序。
 *
 * 首版**不重排**:偏好只是账号在显式 fallback 顺序之外的意图声明(60 号 §7.2 规则 5
 * 「preference 只用于账号显式 fallback 排序提示,不虚构价格或自动替换 primary」)。
 * 真正的质量/速度/成本排序需要目录里的真实单价与吞吐数据(§7.3 第 5 条「未知价格不是 0」),
 * 数据未到位前不做任何排序——保留函数只为把「有意不排序」写成可审计的显式决定,
 * 而不是让调用方以为偏好已生效。
 */
const orderByPreference = (choices: readonly ModelChoice[], _preference: MediaPreference): readonly ModelChoice[] => choices

/**
 * 从内存快照解析某角色的模型(60 号 §8.2;同步——可在 Engine 事务里调用)。
 *
 * 顺序语义:
 * - code/research 先取 `byEffort[effort]`,缺档回该角色的默认 RolePolicy(§7.2 规则 2);
 * - 媒体角色按 `preference` 只重排**账号显式给的** fallback,不改 primary(§7.2 规则 5);
 * - `reasoningEffort: 'auto'` 原样保留交 thinking-auto;固定档位不被改写(§7.2 规则 3);
 * - reviewer 开启 `requireDifferentProvider` 时排除执行者 provider 及其同源 fallback
 *   (§8.3;约束对 primary 与 fallback 同样生效)。
 */
export function resolveModelRole(document: ModelPolicyDocument, role: ModelRole, options: {
  readonly effort?: string | undefined
  readonly workType?: WorkType | undefined
  /** reviewer 专用:执行者的 provider(用于 provider diversity)。 */
  readonly executorProvider?: string | undefined
  readonly catalog: ModelCatalogPort
}): ModelResolution {
  const base = document[role] as RolePolicy & {
    byEffort?: Partial<Record<'simple' | 'compare' | 'complex', RolePolicy>>
    requireDifferentProvider?: boolean
    preference?: MediaPreference
  }
  let policy: RolePolicy = base
  let reason = `使用 ${role} 角色的默认策略`
  if ((role === 'code' || role === 'research') && options.effort !== undefined) {
    const tier = base.byEffort?.[options.effort as 'simple' | 'compare' | 'complex']
    if (tier !== undefined && (tier.primary !== null || tier.fallbacks.length > 0)) {
      policy = tier
      reason = `使用 ${role}.${options.effort} 档位覆盖`
    } else {
      reason = `${role}.${options.effort} 档位未配置,回退角色默认策略`
    }
  }
  if (policy.primary === null && policy.fallbacks.length === 0) {
    return { ok: false, reason: 'unconfigured', role }
  }
  let candidates: readonly ModelChoice[] = policy.primary === null ? policy.fallbacks : [policy.primary, ...policy.fallbacks]
  // provider diversity(reviewer):primary 与 fallback 同样过滤。
  if (role === 'reviewer' && base.requireDifferentProvider === true && options.executorProvider !== undefined) {
    const before = candidates.length
    candidates = candidates.filter(choice => choice.provider !== options.executorProvider)
    if (candidates.length !== before) reason += `;已排除与执行者同 provider(${options.executorProvider})的候选`
  }
  if (role === 'image' || role === 'video') candidates = orderByPreference(candidates, base.preference ?? 'balanced')
  if (candidates.length === 0) {
    return { ok: false, reason: 'unavailable', role, detail: 'provider diversity 过滤后无可用候选' }
  }
  const rejected: string[] = []
  for (const [index, choice] of candidates.entries()) {
    const verdict = checkModelCapability(role, choice, options.catalog)
    if (!verdict.ok) { rejected.push(`${choice.provider}/${choice.model}: ${verdict.reason}`); continue }
    return { ok: true, resolved: { role, ...(options.workType !== undefined ? { workType: options.workType } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}), policyRevision: document.revision,
      primary: choice, fallbacks: candidates.slice(index + 1), selectionReason: reason } }
  }
  return { ok: false, reason: 'unavailable', role, detail: rejected.join('; ') }
}

/** 解析失败的中文可行动提示(§13「模型未配置或不再兼容 → 给出可行动配置错误」)。 */
export function modelResolutionMessage(failure: Extract<ModelResolution, { ok: false }>): string {
  return failure.reason === 'unconfigured'
    ? `请先在设置「主控与执行模型」里配置 ${failure.role} 角色的模型(未配置时不会自动选择)`
    : `${failure.role} 角色没有可用模型:${failure.detail}`
}

/**
 * ★60 号 WP5(60 §8.2):把一次解析结果冻成 `Execution.model` 快照。
 *
 * 快照一旦落库就不再跟随账号策略热改——旧工单重启/resume 仍读自己的快照(§8.2 末条
 * 「配置热改只影响新 Ticket」)。`selectedAt` 由调用方给(内核不用系统时钟,Evals 的可
 * 重放性依赖注入的 now)。
 */
export function executionModelSnapshot(resolved: ResolvedModel, selectedAt: string): ExecutionModelSnapshot {
  // 三键原样复制;exactOptionalPropertyTypes 下可选档位按「在场才带」装配(zod 推断出的
  // reasoningEffort?: string | undefined 与 ModelRef 的窄面在此收敛)。
  const ref = (choice: ModelChoice): ModelRef => ({ provider: choice.provider, model: choice.model,
    ...choice.reasoningEffort !== undefined ? { reasoningEffort: choice.reasoningEffort } : {} })
  return { workType: resolved.workType ?? (resolved.role as WorkType),
    ...(isEffortTier(resolved.effort) ? { effort: resolved.effort } : {}),
    policyRevision: resolved.policyRevision, primary: ref(resolved.primary), fallbacks: resolved.fallbacks.map(ref),
    selectionReason: resolved.selectionReason, selectedAt }
}

/**
 * ★60 号 WP5:按工作类型解析并冻结执行模型;失败原样返回可行动原因(调用方决定拒绝还是
 * 记 `failed` 报告——绝不在这种情况下猜一个部署默认模型,§13)。
 */
export function resolveExecutionModel(document: ModelPolicyDocument, workType: WorkType, effort: string | undefined, options: {
  readonly catalog: ModelCatalogPort
  readonly selectedAt: string
  readonly executorProvider?: string | undefined
}): { readonly ok: true; readonly snapshot: ExecutionModelSnapshot } | { readonly ok: false; readonly message: string } {
  const resolved = resolveModelRole(document, workType, {
    ...(effort !== undefined ? { effort } : {}), workType, catalog: options.catalog,
    ...(options.executorProvider !== undefined ? { executorProvider: options.executorProvider } : {}),
  })
  return resolved.ok
    ? { ok: true, snapshot: executionModelSnapshot(resolved.resolved, options.selectedAt) }
    : { ok: false, message: modelResolutionMessage(resolved) }
}
