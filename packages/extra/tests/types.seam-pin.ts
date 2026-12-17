/**
 * DSH seam 编译期钉住(只被 tsc --noEmit 消费;vitest include 只收 *.spec.ts,不运行本文件)。
 *
 * 目的(设计文档 08 §8 风险 1,与 @eterna/governance types.seam-pin 同款纪律):
 * DSH pre-stable,本包的三个适配面要在 verify 的 tsc 阶段钉死——
 * ① egress 包装器包装的 ToolDefinition / 输出契约(ToolOutputDefinition.render
 *    返回 ContentBlock[])与已发布 0.3.0-rc.2 类型双向兼容;
 * ② reviewer 工具门 → ctx.tools.restrict(ToolRestriction) 原生 disposer;
 * ③ reviewer persona 行配置 = @deepseek-ai/dsh-persona Config 形态;
 * ④ subagent 独立 preset 选项(SubagentStartRequest.agentPreset,spawn 专属);
 * ⑤ tenant realm 承载面 = cordis Context.isolate(name, label);
 * ⑦ rc.2 工具 host seam:ToolDefinition.host / ToolRunContext.host / ToolHostTarget /
 *    ToolHostMode / ToolHostId / ctx.tools.setHosts(registry) 与 Host*Error 仍按 rc.2
 *    契约导出(旧 environment* 字段已移除;WP1.11)。
 *
 * 依据(deepseek-harness 0.3.0-rc.2,只读):
 * - packages/core/tools/src/contracts.ts:57-160(ToolDefinition/execute/render/host/resolveHost)、
 *   180-225(ToolHostMode/ToolHostId/ToolHostTarget/HostUnsupportedError/HostUnavailableError)、
 *   292-370(ToolExecution/ToolRunContext)、502-507(ToolRestriction)
 * - packages/core/tools/src/index.ts:305-321(view 全局层 ∪ 作用域链)、512-533(setHosts)
 * - packages/core/tools/src/error-codes.ts:27,30(HOST_UNSUPPORTED/HOST_UNAVAILABLE)
 * - docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.md(environment* → host* 更名)
 * - packages/core/tools/README.md「Restrict tools per agent」(restrict 需 agent 作用域)
 * - packages/preset/persona/src/index.ts(Config: prefix/suffix/complete/includeRuntimeContext)
 * - packages/subagent/subagent/src/types.ts:127-135(SubagentStartRequest.agentPreset)
 * - packages/preset/agent-preset-registry/src/mount.ts:213(realm 纪律先例)
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, TextBlock } from '@deepseek-ai/dsh-llm'
import type { Config as PersonaConfig } from '@deepseek-ai/dsh-persona'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { HostUnavailableError, HostUnsupportedError } from '@deepseek-ai/dsh-tools'
import type {
  ToolDefinition,
  ToolHostId,
  ToolHostMode,
  ToolHostTarget,
  ToolOutputDefinition,
  ToolRegistry,
  ToolRestriction,
  ToolRunContext,
  ToolRuntime,
} from '@deepseek-ai/dsh-tools'
import { EgressLite } from '@eterna/governance'
import { buildReviewerPreset } from '../src/reviewer-preset.ts'
import { EgressToolWrapper } from '../src/egress-wrapper.ts'
import type { ToolLevelEgress } from '../src/egress-wrapper.ts'
import type { ToolGateHost } from '../src/reviewer-preset.ts'

declare const liveCtx: Context
declare const liveExec: ToolRunContext
declare const liveOutboundTool: ToolDefinition

/** 钉住 ①:包装器产物仍是合法 ToolDefinition(execute/output 契约不漂移)。 */
export function pinWrappedToolIsRegisterable(wrapper: EgressToolWrapper): ToolDefinition {
  return wrapper.wrap(liveOutboundTool)
}

/** 钉住 ①b:包装后的 execute 可直接进 dsh 执行面(args: unknown, exec: ToolRunContext)。 */
export async function pinWrappedExecute(wrapper: EgressToolWrapper, args: unknown): Promise<unknown> {
  return wrapper.wrap(liveOutboundTool).execute(args, liveExec)
}

/** 钉住 ①c:输出契约 render 返回 ContentBlock[](TextBlock 是其合法成员)。 */
export function pinRenderReturnsContentBlocks(output: ToolOutputDefinition, value: Parameters<ToolOutputDefinition['render']>[1]): ContentBlock[] {
  const blocks = output.render({}, value)
  const text: TextBlock = { type: 'text', text: 'x' }
  return [...blocks, text]
}

/** 钉住 ②:工具门宿主面 = ctx.tools.restrict 结构面;filter 是官方 ToolRestriction。 */
export const pinToolGateHost: ToolGateHost = {
  restrict(filter: ToolRestriction) {
    return liveCtx.tools.restrict(filter)
  },
}

/** 钉住 ③:产物 persona 行 config 满足 @deepseek-ai/dsh-persona 官方 Config。 */
export const pinPersonaConfig: PersonaConfig = buildReviewerPreset().persona.config

/** 钉住 ④:subagent 委派行携带的 agentPreset 是官方 SubagentStartRequest 的可选字段。 */
export function pinSubagentAgentPreset(request: SubagentStartRequest): string | undefined {
  return request.agentPreset
}

/** 钉住 ⑤:tenant realm 的 label 可直接喂 cordis ctx.isolate(name, label)。 */
export function pinTenantRealmIsolate(name: string, label: symbol): Context {
  return liveCtx.isolate(name, label)
}

/** 钉住 ⑥:governance EgressLite 满足本包 ToolLevelEgress 注入面(结构子集,可交换)。 */
export const pinEgressLiteSatisfiesToolLevel: ToolLevelEgress = new EgressLite({
  proxyUrl: 'http://127.0.0.1:7890',
  allowedOutboundTools: ['web_fetch'],
})

/** 钉住 ⑦(rc.2):工具 host API — 定义/运行上下文/登记面均为 host 而非旧 environment。 */
export const pinToolHostModes: readonly ToolHostMode[] = ['bound', 'explicit', 'independent']

/** 钉住 ⑦b:ToolHostTarget/ToolHostId 字段形状与 ToolDefinition.host / ToolRunContext.host 存取。 */
export function pinToolHostSeam(
  definition: ToolDefinition,
  exec: ToolRunContext,
  registry: ToolRegistry,
): {
  mode: ToolHostMode | undefined
  target: ToolHostTarget | undefined
  id: ToolHostId | undefined
  all: readonly ToolDefinition[]
  dispose: () => void
} {
  const mode: ToolHostMode | undefined = definition.host
  const target: ToolHostTarget | undefined = exec.host
  const id: ToolHostId | undefined = target?.id
  const all: readonly ToolDefinition[] = liveCtx.tools.getAll()
  const dispose: () => void = liveCtx.tools.setHosts(registry)
  return { mode, target, id, all, dispose }
}

/** 钉住 ⑦c:rc.2 的 ToolRuntime 仍为 ToolsService 别名;host 错误类由包根导出。 */
export const pinToolRuntimeAlias: ToolRuntime = liveCtx.tools
export const pinToolHostErrorClasses = [HostUnsupportedError, HostUnavailableError] as const

/** 钉住 ⑦d:rc.2 已移除旧 environment* 成员与 ToolsService 旧激活/枚举 API(WP1.11 实机发现,防静默回退漂移)。 */
// @ts-expect-error rc.2 removed ToolDefinition.environment
export type RemovedToolDefinitionEnvironment = ToolDefinition['environment']
// @ts-expect-error rc.2 removed ToolRunContext.environment
export type RemovedToolRunContextEnvironment = ToolRunContext['environment']
// @ts-expect-error rc.2 removed ToolsService.definitions()
export type RemovedToolsServiceDefinitions = ToolRuntime['definitions']
// @ts-expect-error rc.2 removed ToolsService.executable()
export type RemovedToolsServiceExecutable = ToolRuntime['executable']
// @ts-expect-error rc.2 removed ToolsService.schemas()
export type RemovedToolsServiceSchemas = ToolRuntime['schemas']
// @ts-expect-error rc.2 removed ToolsService.resolve()
export type RemovedToolsServiceResolve = ToolRuntime['resolve']
// @ts-expect-error rc.2 ToolRegistry.register accepts exactly one argument
export type RemovedToolRegistryRegisterOptions = Parameters<ToolRegistry['register']>[1]
