/**
 * DSH seam 编译期钉住(只被 tsc --noEmit 消费;vitest include 只收 *.spec.ts,不运行本文件)。
 *
 * 目的(设计文档 08 §8 风险 1):DSH 处于 pre-stable,所有 L1 插件的适配面要在 CI 里
 * 用接口冒烟测试钉住。本文件用**已发布的 @deepseek-ai/dsh-*(与 deepseek-harness 同为
 * 0.3.0-rc.2)类型**断言:治理包的最小接口与官方 seam 双向兼容——DSH 升级破坏
 * seam 形态时,`pnpm --filter @eterna/governance run verify` 的 tsc 阶段即失败。
 *
 * 依据(deepseek-harness 0.3.0-rc.2,只读):
 * - packages/core/tools/src/events.ts:18(tools/pre-execute waterfall 签名)
 * - packages/core/tools/src/contracts.ts:481-492(PreToolDecision:allow/deny/cancel/ask+displayReason)、
 *   311-323(ToolExecution.definition)
 * - packages/core/agent/src/runtime-types.ts:418(agent/turn-stopping)、213(live Agent.cancel)
 * - packages/core/session/src/types.ts:498-512(SessionEvent 事件包)
 */
import type { Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { PreToolDecision, ToolExecution, ToolRuntime } from '@deepseek-ai/dsh-tools'
import { AuditProjector, BudgetGuard, MemoryAuditSink, RuleEngine } from '../src/index.ts'

declare const liveAgent: Agent
declare const sessionEvents: readonly SessionEvent[]
declare const toolExec: ToolExecution

const rules = RuleEngine.parse('rules: []')
const budget = new BudgetGuard({ maxTurns: 8, maxTokens: 100_000 })
const audit = new AuditProjector({ sinks: [new MemoryAuditSink()] })

/**
 * 钉住 ①:BudgetGuard.onTurnStopping 可直接注册为 dsh `agent/turn-stopping` 监听器。
 * 官方签名要求 (payload: { agent: Agent; turn: number; signal: AbortSignal }) => Promise<void> | void;
 * 成立条件:dsh 载荷可赋值给 TurnStoppingEvent(live Agent 满足 TurnStoppingAgentLike 的 id/cancel)。
 */
export const pinTurnStoppingDirect: Events['agent/turn-stopping'] = budget.onTurnStopping

/** 钉住 ①b:组合层惯用的箭头注册形态同样成立。 */
export const pinTurnStoppingArrow: Events['agent/turn-stopping'] = (event) => {
  void budget.onTurnStopping(event)
}

/** 钉住 ①c:治理侧拿到的 agent 对象可直接调用 cancel({ kind: 'hook', reason })——dsh AgentCancelCause 的 hook 分支。 */
export function pinAgentCancelShape(): void {
  liveAgent.cancel({ kind: 'hook', reason: '[governance] 预算超限' })
}

/**
 * 钉住 ②:规则引擎决策可装配为 dsh `tools/pre-execute` waterfall 监听器。
 * 成立条件:ToolExecution 满足 ToolCallLike(name/arguments),且 GovernancePreDecision
 * 可赋值给官方 PreToolDecision(allow/deny/ask 三形态,reason 结构一致)。
 */
export const pinPreExecute: PreExecuteListener = (exec, next) => {
  const decision = rules.preExecuteDecision(exec)
  if (decision.kind === 'allow') return next()
  return Promise.resolve(decision)
}

/** dsh tools/pre-execute 监听器类型(官方签名)。 */
type PreExecuteListener =
  (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>

/**
 * 钉住 ③:dsh SessionEvent 可直接喂给预算记账与审计投影。
 * 成立条件:SessionEvent(seq 为 SessionSeq 品牌数、time 为毫秒、data 为判别联合)
 * 满足 SessionEventLike / AuditEventInput 的结构子集。
 */
export const pinSessionEventFeed: readonly number[] = sessionEvents.map((event) => {
  budget.applyEvent(event)
  audit.projectEvent(event)
  return event.seq
})

/** 钉住 ④:预算截断守卫可装配为 pre-execute(或 ctx.tools.guard 邻接)处的工具闸。 */
export const pinBudgetGuardOnToolExec: PreToolDecision = budget.preExecuteGuard(toolExec)

/**
 * 钉住 ⑤(rc.2 PreToolDecision 扩展):上游新增 cancel 分支与 ask.displayReason
 * (本地化提示文本)。治理包当前只用 allow/deny/ask(reason),仍须可赋值给官方
 * 判别联合——上游删改这些成员时 tsc 即失败。
 */
export const pinPreToolDecisionCancel: PreToolDecision = { kind: 'cancel' }
export const pinPreToolDecisionAskDisplayReason: PreToolDecision = {
  kind: 'ask',
  reason: '需要审批',
  displayReason: { en: 'Approval required', zh: '需要审批' },
}

/**
 * 钉住 ⑥(rc.2 ToolExecution.definition):pre-execute 阶段按本次调用可见定义
 * 判定工具是否已知(上游 tools/pre-execute 升级指南:以 exec.definition 取代
 * 全局 ctx.tools.get(exec.name))。定义可选——未解析到可见定义 / 调用声明了不同
 * 定义时缺席,治理层须回退到旧探针且保持 fail-closed。
 */
export function pinExecutionDefinition(toolExecInput: ToolExecution): ToolExecution['definition'] {
  return toolExecInput.definition
}

/** 钉住 ⑦(rc.2 移除项,防静默回退漂移):ToolsService 的旧激活/解析/枚举 API 与二参 register。 */
// @ts-expect-error rc.2 removed ToolsService.resolve()
export type RemovedToolsServiceResolve = ToolRuntime['resolve']
// @ts-expect-error rc.2 removed ToolsService.executable()
export type RemovedToolsServiceExecutable = ToolRuntime['executable']
// @ts-expect-error rc.2 removed ToolsService.definitions()
export type RemovedToolsServiceDefinitions = ToolRuntime['definitions']
// @ts-expect-error rc.2 removed ToolsService.schemas()
export type RemovedToolsServiceSchemas = ToolRuntime['schemas']
// @ts-expect-error rc.2 register(tool) accepts exactly one argument
export type RemovedToolsServiceRegisterOptions = Parameters<ToolRuntime['register']>[1]
