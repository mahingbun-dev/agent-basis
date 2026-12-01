/**
 * WorkerProfile 注册表——工作类型 → 执行能力的平台资产(60 号 §6)。
 *
 * 为什么需要它:改造前 accept 只有一个统一的「worker」概念,每张工单固定
 * `eterna-tasks-worker` preset + 角色级静态模型(settings.executor.model)。
 * 「派发生图 agent / 视频 agent」「调研用长上下文模型」「复核用不同供应商」
 * 这些需求没有落点:orchestrator 无法表达工作类型,服务端也无法按类型选模型。
 *
 * 本文件把「工作类型」变成受控枚举 + 平台声明的能力档案:
 * - workType 由注册表校验(未知值拒绝),不让主 agent 自由写 preset 名或工具白名单;
 * - effort 的接受面按 profile 声明(code/research 必须给,image/video 不接受);
 * - presetId / 工具边界 / 交付物 / 子代理策略都是平台资产,账号不可改;
 * - 模型与账号策略分离(§7 的 AccountModelPolicy 才是账号可改的部分)。
 */

/**
 * 六种工作类型(60 号 §6.1;orchestrator 是模型角色,不是 WorkType)。
 * 真值在 core/model.ts(`WorkType` / `WORK_TYPE_VALUES`)——accept 的结构校验在 Engine
 * 事务里跑,core 不能反向依赖本包;这里转出别名,保持既有 import 面不变。
 */
export { WORK_TYPE_VALUES as WORK_TYPES } from '../core/model.ts'
export type { WorkType } from '../core/model.ts'
import { WORK_TYPE_EFFORTS, workTypeAcceptProblem, isWorkType, WORK_TYPE_VALUES, type WorkType } from '../core/model.ts'
import { REVIEWER_WORKER_PRESET_ID } from './presets.ts'

/** 本地别名(转出与内部使用同一数组;60 号 §6.1 六种工作类型)。 */
const WORK_TYPES = WORK_TYPE_VALUES

/** effort 三档(与 core/model.ts 的 EffortTier 同值;此处独立声明避免循环依赖)。 */
export const EFFORT_TIERS = ['simple', 'compare', 'complex'] as const
export type WorkEffort = (typeof EFFORT_TIERS)[number]

/** 工具边界的受控词汇(平台声明;不是自由文本白名单)。 */
export type ToolPolicy = 'simple' | 'code' | 'research' | 'read-only' | 'media'

/** 交付物类别(决定 ready 门禁的校验面,60 号 §11)。 */
export type DeliverableKind = 'default' | 'research' | 'review' | 'image' | 'video'

/**
 * 允许的子代理类别(60 号 §6.2 表)。
 *
 * 名字带 `Worker` 前缀:executor/subagent-policies.ts 已占用 `SubagentPolicy`
 * (D1 子代理策略**文档**形态),两者是不同概念,不能在门面重名。
 */
export type WorkerSubagentPolicy = 'none' | 'reviewer' | 'media' | 'reviewer-and-media'

/** 一种工作类型的平台档案(60 号 §6.1 的 WorkerProfile)。 */
export interface WorkerProfile {
  readonly id: WorkType
  /** 该工作类型使用的 agent preset id(平台资产,账号不可改)。 */
  readonly presetId: string
  /** 该工作类型专属的 prompt section id(装配面按它注入能力说明)。 */
  readonly promptSection: string
  /** 接受哪些 effort 档;空数组 = 不接受 effort 参数(媒体类)。 */
  readonly acceptedEfforts: readonly WorkEffort[]
  readonly toolPolicy: ToolPolicy
  readonly deliverable: DeliverableKind
  readonly subagentPolicy: WorkerSubagentPolicy
}

/** 共享基础 preset(60 号 §6.2:simple/code/research 共用,不复制 YAML)。 */
export const SHARED_WORKER_PRESET_ID = 'eterna-tasks-worker'
/** 媒体类沿用既有媒体预设(60 号 §6.2 表;image/video 各自一个)。 */
export const IMAGE_GEN_WORKER_PRESET_ID = 'eterna-image-gen'
export const VIDEO_GEN_WORKER_PRESET_ID = 'eterna-video-gen'

/**
 * 平台初始档案表(60 号 §6.2 表逐行落地)。
 *
 * `reviewer` 的 preset 在 WP7 落地(需硬只读 preset),此表先声明其契约,
 * preset 未注册时 `resolveWorkerProfile` 不因此失败——preset 是否存在由装配面
 * 的 registry 校验,本表只定义能力语义。
 */
export const PLATFORM_WORKER_PROFILES: readonly WorkerProfile[] = [
  { id: 'simple', presetId: SHARED_WORKER_PRESET_ID, promptSection: 'worker-simple',
    acceptedEfforts: WORK_TYPE_EFFORTS.simple, toolPolicy: 'simple', deliverable: 'default', subagentPolicy: 'none' },
  { id: 'code', presetId: SHARED_WORKER_PRESET_ID, promptSection: 'worker-code',
    acceptedEfforts: WORK_TYPE_EFFORTS.code, toolPolicy: 'code', deliverable: 'default',
    subagentPolicy: 'reviewer-and-media' },
  { id: 'research', presetId: SHARED_WORKER_PRESET_ID, promptSection: 'worker-research',
    acceptedEfforts: WORK_TYPE_EFFORTS.research, toolPolicy: 'research', deliverable: 'research',
    subagentPolicy: 'reviewer-and-media' },
  { id: 'reviewer', presetId: REVIEWER_WORKER_PRESET_ID, promptSection: 'worker-reviewer',
    acceptedEfforts: WORK_TYPE_EFFORTS.reviewer, toolPolicy: 'read-only', deliverable: 'review', subagentPolicy: 'none' },
  { id: 'image', presetId: IMAGE_GEN_WORKER_PRESET_ID, promptSection: 'worker-image',
    acceptedEfforts: WORK_TYPE_EFFORTS.image, toolPolicy: 'media', deliverable: 'image', subagentPolicy: 'none' },
  { id: 'video', presetId: VIDEO_GEN_WORKER_PRESET_ID, promptSection: 'worker-video',
    acceptedEfforts: WORK_TYPE_EFFORTS.video, toolPolicy: 'media', deliverable: 'video', subagentPolicy: 'none' },
]

/** 注册表:按 workType 查档案 + 校验 accept 的 workType/effort 组合。 */
export class WorkerProfileRegistry {
  readonly #profiles = new Map<WorkType, WorkerProfile>()

  constructor(profiles: readonly WorkerProfile[] = PLATFORM_WORKER_PROFILES) {
    for (const profile of profiles) {
      if (this.#profiles.has(profile.id)) throw new Error(`WorkerProfile 重复:${profile.id}`)
      this.#profiles.set(profile.id, profile)
    }
    // 完整性:六种工作类型必须齐备,缺一即在装配期拒(fail-closed,不带病上岗)。
    const missing = WORK_TYPES.filter(type => !this.#profiles.has(type))
    if (missing.length) throw new Error(`WorkerProfile 缺工作类型:${missing.join(', ')}`)
  }

  /** 全部档案(按 WORK_TYPES 序,供 orchestrator 的能力目录 section 使用)。 */
  list(): WorkerProfile[] {
    // 构造器已断言六种类型齐备,这里用显式收窄代替非空断言(缺失时抛错而非静默 undefined)。
    return WORK_TYPES.map((type) => {
      const profile = this.#profiles.get(type)
      if (profile === undefined) throw new Error(`WorkerProfile 缺工作类型:${type}`)
      return profile
    })
  }

  /** 按 workType 取档案;未知返回 undefined(调用方拒绝该 accept)。 */
  get(workType: string): WorkerProfile | undefined {
    return isWorkType(workType) ? this.#profiles.get(workType) : undefined
  }

  /**
   * 校验一次 accept 的 (workType, effort) 组合(60 号 §8.1)。
   *
   * 规则真值在 core 的 `workTypeAcceptProblem`(Engine 事务里的最后一道结构校验);
   * 本方法只把它映射成带档案的结果,供工具面与设置面提前给出同样的答案——
   * 两边不各写一套规则。
   */
  validateAccept(workType: string, effort: string | undefined): WorkerAcceptValidation {
    const profile = this.get(workType)
    if (profile === undefined) return { ok: false, reason: 'unknownWorkType', workType }
    const problem = workTypeAcceptProblem(workType, effort)
    if (problem === 'effortRequired') return { ok: false, reason: 'effortRequired', workType: profile.id }
    if (problem === 'effortNotAccepted') return { ok: false, reason: 'effortNotAccepted', workType: profile.id, effort: effort ?? '' }
    return { ok: true, profile }
  }
}

export type WorkerAcceptValidation =
  | { readonly ok: true; readonly profile: WorkerProfile }
  | { readonly ok: false; readonly reason: 'unknownWorkType'; readonly workType: string }
  | { readonly ok: false; readonly reason: 'effortRequired'; readonly workType: WorkType }
  | { readonly ok: false; readonly reason: 'effortNotAccepted'; readonly workType: WorkType; readonly effort: string }

/** 校验失败的中文可行动提示(交回 orchestrator 与设置面)。 */
export function workerAcceptMessage(failure: Extract<WorkerAcceptValidation, { ok: false }>): string {
  switch (failure.reason) {
    case 'unknownWorkType':
      return `未知工作类型「${failure.workType}」:可用值为 simple/code/research/reviewer/image/video`
    case 'effortRequired':
      return `工作类型 ${failure.workType} 必须声明 effort(simple/compare/complex)`
    case 'effortNotAccepted':
      return `工作类型 ${failure.workType} 不接受 effort「${failure.effort}」`
  }
}

/**
 * orchestrator 可见的能力目录(60 号 §6.3):只列工作类型、何时用、接受哪些 effort、
 * 交付物、是否可派子代理。**不含**其他账号信息,也不暴露 preset 名与工具白名单
 * 的可编辑面——主 agent 只能选类型,不能自造能力。
 */
export function capabilityCatalog(registry: WorkerProfileRegistry): readonly {
  readonly workType: WorkType
  readonly acceptedEfforts: readonly WorkEffort[]
  readonly deliverable: DeliverableKind
  readonly subagents: WorkerSubagentPolicy
}[] {
  return registry.list().map(profile => ({
    workType: profile.id,
    acceptedEfforts: profile.acceptedEfforts,
    deliverable: profile.deliverable,
    subagents: profile.subagentPolicy,
  }))
}

/** 工作类型 → 一句中文能力说明(装配面 prompt section 与设置面提示共用)。 */
const CAPABILITY_TEXT: Readonly<Record<WorkType, string>> = {
  simple: '简单改动与例行事务:单一目标、无需并行调研,交付默认工单产物。',
  code: '代码实现与修复:可在工单目录内读写与执行,按 effort 决定探索与验证的深度。',
  research: '调研与技术选型:以检索、阅读与对比为主,交付调研报告;不改动业务代码。',
  reviewer: '复核:只读被复核的产物并给出结论与问题清单,不修改任何文件,也不派子代理。',
  image: '图片生成:按提示词产出图片文件;模型由账号的图片角色策略决定,不接受 effort。',
  video: '视频生成:按提示词产出视频文件;模型由账号的视频角色策略决定,不接受 effort。',
}
/**
 * 工作类型 → 交付方式说明(60 号 §11.2/§11.3):告诉 worker**怎么交**。
 *
 * 为什么必须写进 prompt:reviewer 与媒体 worker 的 preset 没有通用写工具(硬只读 /
 * 无写实现),它们的交付物只能由宿主的专用工具落盘。worker 不知道这一点就会去尝试
 * write 然后失败,或者把结论写在回复里而没有 manifest,门禁永远 missing。
 */
const DELIVERY_TEXT: Readonly<Record<WorkType, string | undefined>> = {
  simple: undefined,
  code: undefined,
  research: undefined,
  reviewer: '交付方式:复核结论只能经 orchestrator_review_submit(conclusion / evidence / findings)提交,'
    + '由宿主校验后写入本工单的 review.json。本会话没有写文件或执行命令的工具——这是有意的边界,不要尝试绕过。',
  image: '交付方式:每张产物先落到本工单目录(如 .eterna/images/),再用 orchestrator_media_submit 提交清单'
    + '(path / kind / model / prompt,可带 params 与来源);宿主校验文件与元数据后写 media.json。'
    + '没有提交清单就报告 ready 会被门禁判失败。',
  video: '交付方式:每段产物先落到本工单目录(如 .eterna/videos/),再用 orchestrator_media_submit 提交清单'
    + '(path / kind / model / prompt,可带 params、来源与时长);宿主校验文件与元数据后写 media.json。'
    + '没有提交清单就报告 ready 会被门禁判失败。',
}

/**
 * 某工作类型的能力说明段(60 号 §6.3):装配面把它作为该 worker 会话的 prompt
 * 追加段注入——worker 由此知道自己的交付物形态与工具边界。未知类型返回 undefined
 * (调用方按不需要该段处理)。
 */
export function capabilitySection(profile: WorkerProfile | undefined): string | undefined {
  if (profile === undefined) return undefined
  const efforts = profile.acceptedEfforts.length === 0
    ? '不接受 effort 档位'
    : `接受 effort:${profile.acceptedEfforts.join('/')}`
  const delivery = DELIVERY_TEXT[profile.id]
  return `## 工作类型:${profile.id}\n${CAPABILITY_TEXT[profile.id]}\n${efforts}。`
    + (delivery === undefined ? '' : `\n${delivery}`)
}
