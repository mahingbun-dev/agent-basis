/**
 * @eterna/domain-expert 装配位(DSH 宿主插件;default export 实例见 index.ts)。
 *
 * 三件事:
 * 1. provide 一个进程内服务面 `eternaDomainExpert`(规范版本 + 校验入口);
 * 2. 在根 ctx 通过 rc.2 作用域工具源 + `ctx.tools.include` 登记 6 个 domain_pack_* 工具,
 *    可见性限制为**仅创建器预设会话**(`get/getAll(scope)` 过滤 + execute 按 exec.agent
 *    复核;注册表缺席/无法解析预设时 fail-closed,不把写盘工具暴露给普通会话);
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

interface ScopedToolSource {
  get(name: string, scope?: unknown): ToolDefinition | undefined
  getAll(scope?: unknown): readonly ToolDefinition[]
}

interface ScopedToolSourceHandle extends ScopedToolSource {
  add(definition: ToolDefinition, visible: (agent: unknown) => boolean): () => void
}

interface ToolsFace {
  include?(registry: ScopedToolSource): () => void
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
      const composed = presets.composedPreset(record.ctx)
      // 非空组合结果即权威(standard 等回退结果直接判否,不再回读会话投影里的旧预设 id)。
      if (typeof composed === 'string' && composed !== '') return composed === DOMAIN_EXPERT_PRESET_ID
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

function allowed(presets: PresetsFace | undefined, agent: unknown): boolean {
  try {
    return isBuilderSession(presets, agent)
  } catch {
    return false
  }
}

function guardDefinition(
  definition: ToolDefinition,
  presets: PresetsFace | undefined,
): ToolDefinition {
  // oxlint-disable-next-line typescript/unbound-method -- 调用处经 original.call(definition, …) 绑定原接收者
  const original = definition.execute
  const execute = async (args: unknown, exec: unknown): Promise<unknown> => {
    const agent = exec !== null && typeof exec === 'object'
      ? (exec as { readonly agent?: unknown }).agent
      : undefined
    if (!allowed(presets, agent)) throw new Error('工具在当前会话不可用')
    return await original.call(definition, args, exec as never)
  }
  const descriptors = Object.getOwnPropertyDescriptors(definition) as Record<string, PropertyDescriptor>
  descriptors.execute = { value: execute, enumerable: true, configurable: true, writable: false }
  return Object.create(Object.getPrototypeOf(definition) as object | null, descriptors) as ToolDefinition
}

function createScopedSource(presets: PresetsFace | undefined): ScopedToolSourceHandle {
  const entries: Array<{ readonly definition: ToolDefinition; readonly visible: (agent: unknown) => boolean }> = []
  return {
    add(definition, visible) {
      const entry = { definition: guardDefinition(definition, presets), visible }
      entries.push(entry)
      return () => {
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
    },
    get(name, scope) {
      const entry = entries.find(candidate => candidate.definition.name === name)
      if (entry === undefined) return undefined
      if (scope !== undefined && !allowed(presets, scope)) return undefined
      return entry.definition
    },
    getAll(scope) {
      return scope === undefined
        ? entries.map(entry => entry.definition)
        : entries.filter(() => allowed(presets, scope)).map(entry => entry.definition)
    },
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
        if (tools === undefined || typeof tools.include !== 'function') {
          console.warn('[eterna-domain-expert] tools 服务缺席或缺少 include,跳过工具注册')
        } else {
          const source = createScopedSource(presets)
          const added: Array<() => void> = []
          const visible = (agent: unknown): boolean => allowed(presets, agent)
          try {
            for (const definition of createDomainExpertTools({ ctx })) {
              added.push(source.add(definition, visible))
            }
            disposers.push(...added)
            disposers.push(tools.include(source))
          } catch (error) {
            for (const dispose of added.splice(0).reverse()) {
              try { dispose() } catch { /* 回滚尽力而为 */ }
            }
            throw error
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
