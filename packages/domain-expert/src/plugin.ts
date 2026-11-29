/**
 * @eterna/domain-expert 装配位(DSH 宿主插件;default export 实例见 index.ts)。
 *
 * 三件事:
 * 1. provide 一个进程内服务面 `eternaDomainExpert`(规范版本 + 校验入口);
 * 2. 在根 ctx 注册 6 个 domain_pack_* 工具,并用 when 谓词限制为**仅创建器预设会话**
 *    (注册表缺席/无法解析预设时 fail-closed 返回 false,不把写盘工具暴露给普通会话);
 * 3. 不注入任何系统提示词段——创建器人格由 profile 的 preset 行 `persona` 承担,
 *    避免把访谈纪律带进所有会话。
 *
 * 身份与路径一律经 access 的 `eternaTenantArtifacts` 服务(见 paths.ts),本包不读
 * ETERNA_TENANT_ROOT、不猜 cwd。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createDomainExpertTools } from './tools.ts'
import { DOMAIN_EXPERT_PLUGIN_NAME, DOMAIN_EXPERT_PRESET_ID, type ValidationResult } from './types.ts'
import { validatePackDir } from './validate.ts'

interface ToolsFace {
  register(definition: ToolDefinition, options?: { when?: (activation: { readonly agent?: unknown }) => boolean }): () => void
}

interface PresetsFace {
  presetForSession(session: unknown): string | null
  composedPreset?(ctx: unknown): string | undefined
}

export interface DomainExpertService {
  readonly specVersion: 1
  readonly presetId: string
  /** 规范 v1 校验(创作期反馈;权威校验在 access 装载器)。 */
  validate(packDir: string): ValidationResult
}

export interface DomainExpertPluginConfig {
  readonly enabled?: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 判断当前 step 的 agent 是否运行在创建器预设下(实时组合优先,失败回读会话投影)。 */
function isBuilderSession(presets: PresetsFace | undefined, agent: unknown): boolean {
  if (presets === undefined) return false
  const record = (agent ?? {}) as { readonly session?: unknown; readonly ctx?: unknown }
  // 实时组合是权威:停用回退(composedPreset=standard)时,即使会话头部仍记录
  // 创建器预设,工具也不再激活(58 号 §9 恒灵插件禁用语义)。
  if (record.ctx !== undefined && typeof presets.composedPreset === 'function') {
    try {
      if (presets.composedPreset(record.ctx) === DOMAIN_EXPERT_PRESET_ID) return true
    } catch {
      // 组合面缺席(装配竞态):落到会话投影
    }
  }
  if (record.session === undefined) return false
  try {
    return presets.presetForSession(record.session) === DOMAIN_EXPERT_PRESET_ID
  } catch {
    return false
  }
}

export function defineDomainExpertPlugin(config: DomainExpertPluginConfig = {}) {
  return {
    name: DOMAIN_EXPERT_PLUGIN_NAME,
    inject: ['tools', 'agentPresets'],
    apply(ctx: Context): () => void {
      const disposers: Array<() => void> = []
      if (config.enabled === false) return () => { /* 显式关闭:不注册工具 */ }

      const service: DomainExpertService = {
        specVersion: 1,
        presetId: DOMAIN_EXPERT_PRESET_ID,
        validate: validatePackDir,
      }
      try {
        const dispose = ctx.provide('eternaDomainExpert', service)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        console.warn(`[eterna-domain-expert] 服务注册失败:${errorText(error)}`)
      }

      try {
        const tools = (ctx as unknown as { readonly tools?: ToolsFace }).tools
        const presets = (ctx as unknown as { readonly agentPresets?: PresetsFace }).agentPresets
        if (tools === undefined || typeof tools.register !== 'function') {
          console.warn('[eterna-domain-expert] tools 服务缺席,跳过工具注册')
        } else {
          const when = (activation: { readonly agent?: unknown }): boolean => isBuilderSession(presets, activation.agent)
          for (const definition of createDomainExpertTools({ ctx })) {
            disposers.push(tools.register(definition, { when }))
          }
        }
      } catch (error) {
        console.warn(`[eterna-domain-expert] 工具注册失败:${errorText(error)}`)
      }

      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // 卸载尽力而为
          }
        }
      }
    },
  }
}
