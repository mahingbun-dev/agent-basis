import { TurnQuestionMerger } from "./ask.js";
import { buildApprovalCard, cardToQuestionItems } from "./card.js";
import { InteractConfigError } from "./errors.js";
import { HitlPolicy } from "./hitl.js";
import { ApprovalSignalBus } from "./negative.js";
import { generatePresetArtifact } from "./presets.js";
import { TurnQuestionMerger as TurnQuestionMerger2, mergeQuestionDrafts, validateDraft, MAX_QUESTIONS_PER_CARD } from "./ask.js";
import { buildApprovalCard as buildApprovalCard2, cardToQuestionItems as cardToQuestionItems2, PARAMS_PREVIEW_LIMIT } from "./card.js";
import { InteractConfigError as InteractConfigError2, isRecord } from "./errors.js";
import {
  confirmGate,
  createEscalationRuntime,
  EscalationRuntime,
  NO_ANSWER_ACTIONS,
  resolveNoAnswerAction
} from "./escalation.js";
import { HitlPolicy as HitlPolicy2 } from "./hitl.js";
import { ApprovalSignalBus as ApprovalSignalBus2 } from "./negative.js";
import {
  generatePresetArtifact as generatePresetArtifact2,
  renderPresetYaml,
  GRADE_PRESET_BUNDLES,
  RESERVED_PRESET_NAMES
} from "./presets.js";
import { RISK_GRADES, globToRegExp, matchAnyGlob, matchGlob, stableStringify } from "./types.js";
const INTERACT_SERVICE_ID = "@eterna/interact";
function createInteract(options) {
  const source = options.hitlYaml ?? options.hitl;
  if (source === void 0) {
    throw new InteractConfigError("createInteract \u9700\u8981 hitlYaml \u6216 hitl \u4E8C\u8005\u4E4B\u4E00");
  }
  const hitl = typeof source === "string" ? HitlPolicy.parse(source) : HitlPolicy.load(toRawHitl(source));
  const presetOptions = {
    ...options.presetNamePrefix !== void 0 && { namePrefix: options.presetNamePrefix }
  };
  const presetArtifact = generatePresetArtifact(hitl.document, presetOptions);
  const id = INTERACT_SERVICE_ID;
  return {
    id,
    hitl,
    presetArtifact,
    ask: new TurnQuestionMerger(options.ask),
    signals: new ApprovalSignalBus(options.signals),
    gradeFor: (call) => hitl.gradeFor(call),
    buildApprovalCard,
    cardToQuestionItems
  };
}
function disposeInteract(interact) {
  interact.ask.flush();
  interact.signals.clear();
}
function toRawHitl(doc) {
  return {
    ...doc.pack !== void 0 && { pack: doc.pack },
    default_grade: doc.defaultGrade,
    on_no_answer: doc.onNoAnswer,
    rules: doc.rules.map((rule) => ({
      id: rule.id,
      grade: rule.grade,
      tools: [...rule.tools],
      ...rule.argsContains !== void 0 && { args_contains: [...rule.argsContains] },
      ...rule.reason !== "" && { reason: rule.reason },
      ...rule.onNoAnswer !== "suspend" && { on_no_answer: rule.onNoAnswer },
      ...rule.escalateTo.length > 0 && { escalate_to: [...rule.escalateTo] },
      ...rule.coolingPeriodSec > 0 && { cooling_period_sec: rule.coolingPeriodSec },
      ...rule.doubleConfirm && { double_confirm: rule.doubleConfirm }
    }))
  };
}
export {
  ApprovalSignalBus2 as ApprovalSignalBus,
  EscalationRuntime,
  GRADE_PRESET_BUNDLES,
  HitlPolicy2 as HitlPolicy,
  INTERACT_SERVICE_ID,
  InteractConfigError2 as InteractConfigError,
  MAX_QUESTIONS_PER_CARD,
  NO_ANSWER_ACTIONS,
  PARAMS_PREVIEW_LIMIT,
  RESERVED_PRESET_NAMES,
  RISK_GRADES,
  TurnQuestionMerger2 as TurnQuestionMerger,
  buildApprovalCard2 as buildApprovalCard,
  cardToQuestionItems2 as cardToQuestionItems,
  confirmGate,
  createEscalationRuntime,
  createInteract,
  disposeInteract,
  generatePresetArtifact2 as generatePresetArtifact,
  globToRegExp,
  isRecord,
  matchAnyGlob,
  matchGlob,
  mergeQuestionDrafts,
  renderPresetYaml,
  resolveNoAnswerAction,
  stableStringify,
  validateDraft
};
