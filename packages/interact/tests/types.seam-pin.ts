/**
 * DSH seam 编译期钉住(只被 tsc --noEmit 消费;vitest include 只收 *.spec.ts,不运行本文件)。
 *
 * 目的(设计文档 08 §8 风险 1:DSH pre-stable,所有 L1 插件的适配面要在 CI 里用接口
 * 冒烟测试钉住):本文件用**已发布的 @deepseek-ai/dsh-user-questions / dsh-user-approval /
 * dsh-permission-presets / dsh-sandbox(均与 deepseek-harness 同为 0.3.0-rc.2)类型**断言
 * interact 包的产物与官方 seam 双向兼容——DSH 升级破坏 seam 形态时,
 * `pnpm --filter @eterna/interact run verify` 的 tsc 阶段即失败。
 *
 * 依据(deepseek-harness 0.3.0-rc.2,只读):
 * - packages/interaction/user-questions/src/types.ts(AskUserQuestionItem/Intent approval 分支、
 *   detail、AskUserQuestionRequestEvent/wait、'user-questions/request' waterfall)
 * - packages/interaction/user-questions/src/index.ts(UserQuestionError 错误码、
 *   approval intent 的 ask() 校验:单 question / detail 必填 / 选项与 label 严格对齐)
 * - packages/interaction/user-approval/src/{types,index}.ts(ApprovalOutcome、ApprovalPolicy
 *   'ask'|'never'、ApprovalRequestEvent.displayReason、'approval/request' waterfall)
 * - packages/interaction/permission-presets(PresetSpec、presets/defaultPreset 配置、保留名 custom/auto)
 * - packages/sandbox/sandbox/src/index.ts(SandboxMode = 'read-only'|'workspace-write'|'danger-full-access')
 */
import type { Events } from '@deepseek-ai/cordis'
import { cardToQuestionPayloads, validateDraft, validateQuestionPayload } from '../src/index.ts'
import type { ApprovalCard, ApprovalSignalBus, PermissionPresetArtifact, TurnQuestionMerger } from '../src/index.ts'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { APPROVAL_POLICIES } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { PresetSpec } from '@deepseek-ai/dsh-permission-presets'
import type {
  AskUserQuestionAnswer, AskUserQuestionIntent, AskUserQuestionItem,
} from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'

// 触发 dsh 包对 cordis Events 的 augmentation('user-questions/request' / 'approval/request')。
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-user-approval'

declare const merger: TurnQuestionMerger
declare const bus: ApprovalSignalBus
declare const artifact: PermissionPresetArtifact
declare const card: ApprovalCard

/**
 * 钉住 ①:合并器产出的卡即官方 ask_user_question 工具调用载荷——
 * flush 结果的 questions 可直接作为 AskUserQuestionRequestEvent.questions 发给
 * ctx.userQuestions.ask()(组合层零形态转换)。
 */
export function pinMergedPayloadFeedsUserQuestions(flushedQuestions: readonly AskUserQuestionItem[]): AskUserQuestionRequestEvent {
  return { questions: [...flushedQuestions] }
}

/** 钉住 ①b:合并器产出的每一项满足官方 AskUserQuestionItem(卡片 intent approval 分支在内)。 */
export function pinCardItemIsOfficial(): AskUserQuestionItem | undefined {
  return merger.flush()?.payloads[0]?.questions[0]
}

/** 钉住 ②:官方事件面的问题项能被本包草稿校验器复检(官方形态 ⊇ 本包约束,双向兼容)。 */
export function pinOfficialQuestionsRevalidate(request: AskUserQuestionRequestEvent): void {
  for (const item of request.questions) {
    validateDraft(item)
  }
}

/**
 * 钉住 ③:interact 可作为 dsh `approval/request` waterfall 应答器——
 * 官方 ApprovalOutcome 直接喂 recordOutcome 翻译负信号(被拒),应答器整体返回官方结局词汇。
 */
export const pinApprovalAnswerer: Events['approval/request'] = async (req, next) => {
  const outcome: ApprovalOutcome = await next()
  bus.recordOutcome(outcome, {
    toolName: req.toolName,
    grade: 'R2',
    ...(req.reason !== undefined && { reason: req.reason }),
  })
  return outcome
}

/**
 * 钉住 ④:预设产物 config 满足 permission-presets 插件行配置面——
 * presets 是 Record<string, PresetSpec>(sandbox+approval 双旋钮 + 可选呈现),defaultPreset 为表内键。
 */
export const pinPresetArtifactConfig: { presets: Record<string, PresetSpec>; defaultPreset: string } = {
  presets: { ...artifact.config.presets },
  defaultPreset: artifact.config.defaultPreset,
}

/** 钉住 ④b:档→旋钮映射的取值落在官方 SandboxMode 词汇内。 */
export const pinSandboxVocabulary: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

/** 钉住 ⑤:官方答案形态(AskUserQuestionAnswer)可被组合层原样回传,本包不改答案协议。 */
export function pinAnswerPassthrough(answer: AskUserQuestionAnswer): AskUserQuestionAnswer {
  return answer
}

/**
 * 钉住 ⑥(rc.2 approval intent 载荷):审批卡转官方请求必须切成单 question 载荷
 * 且 detail 恒在场——rc.2 ask() 对 approval intent 校验 questions.length===1、
 * detail!==undefined、无 wait/multiSelect、选项与 label 数一致;违反即抛
 * UserQuestionError(BAD_INTENT)。本包 validateQuestionPayload 对官方请求同规则
 * 复检(fail-closed)。
 */
export function pinCardPayloadsAreOfficial(): readonly AskUserQuestionRequestEvent[] {
  return cardToQuestionPayloads(card).map(payload => ({ questions: [...payload.questions] }))
}

/** 钉住 ⑥b:官方请求(含 approval intent/wait 等可选字段)可被本包载荷校验器消费。 */
export function pinOfficialRequestRevalidates(request: AskUserQuestionRequestEvent): void {
  validateQuestionPayload(request)
}

/** 钉住 ⑥c:官方提问意图与请求字段在 rc.2 仍可达。 */
export const pinIntentKind: AskUserQuestionIntent['kind'] = 'approval'
export function pinOfficialQuestionDetail(request: AskUserQuestionRequestEvent): string | undefined {
  return request.questions[0]?.detail
}
export function pinOfficialRequestWait(request: AskUserQuestionRequestEvent): AskUserQuestionRequestEvent['wait'] {
  return request.wait
}

/** 钉住 ⑦(rc.2 user-approval):ApprovalPolicy 仅 ask|never;ApprovalRequestEvent 可带 displayReason。 */
export const pinApprovalPolicies: readonly ApprovalPolicy[] = APPROVAL_POLICIES
export function pinApprovalDisplayReason(req: ApprovalRequestEvent): ApprovalRequestEvent['displayReason'] {
  return req.displayReason
}

/** 钉住 ⑧(rc.2 UserQuestionError):官方错误类由包根导出,便于组合层按 name/code 判别。 */
export function pinUserQuestionError(): UserQuestionError {
  return new UserQuestionError('审批意图不合法', 'BAD_INTENT')
}
