/**
 * rc.2 作用域工具源（2026-12-16，Q-01 修复）：`ToolsService` 已移除
 * `register(tool,{when})`，角色/会话可见性改由 `ctx.tools.include(registry)` 的
 * 作用域查询承载——`get/getAll(scope)` 收到观看 Agent（未限定视图为 undefined），
 * 定义 execute 再按 `exec.agent` fail-closed 复核。definition 按条目缓存，保证
 * 模型步声明与派发拿到同一对象（rc.2 pipeline 要求 definition 身份一致）。
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** 作用域工具源结构面（ToolsService.include 入参的最小结构）。 */
export interface ScopedToolRegistry {
  get(name: string, scope?: unknown): ToolDefinition | undefined
  getAll(scope?: unknown): readonly ToolDefinition[]
}

/** 可登记条目的作用域工具源；`add` 返回该工具条目的注销函数。 */
export interface ScopedToolRegistryHandle extends ScopedToolRegistry {
  add(definition: ToolDefinition, visible: (agent: unknown) => boolean): () => void
}

/** 从 Agent 结构面取会话 id（Agent.id 或 session.id；非法/缺省 → undefined）。 */
export function agentIdOf(agent: unknown): string | undefined {
  if (agent === null || typeof agent !== 'object') return undefined
  const id = (agent as { readonly id?: unknown }).id
  if (typeof id === 'string' && id !== '') return id
  const sessionId = (agent as { readonly session?: { readonly id?: unknown } }).session?.id
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
}

function allowed(visible: (agent: unknown) => boolean, agent: unknown): boolean {
  try {
    return visible(agent)
  } catch {
    return false
  }
}

/** 包装 execute：谓词不通过时抛错（内核物化为错误结果），绝不执行原工具。 */
function guardDefinition(definition: ToolDefinition, visible: (agent: unknown) => boolean): ToolDefinition {
  // oxlint-disable-next-line typescript/unbound-method -- 调用处经 original.call(definition, …) 绑定原接收者
  const original = definition.execute
  const execute = async (args: unknown, exec: unknown): Promise<unknown> => {
    const agent = exec !== null && typeof exec === 'object'
      ? (exec as { readonly agent?: unknown }).agent
      : undefined
    if (!allowed(visible, agent)) throw new Error('工具在当前会话不可用')
    return await original.call(definition, args, exec as never)
  }
  const descriptors = Object.getOwnPropertyDescriptors(definition) as Record<string, PropertyDescriptor>
  descriptors.execute = { value: execute, enumerable: true, configurable: true, writable: false }
  return Object.create(Object.getPrototypeOf(definition) as object | null, descriptors) as ToolDefinition
}

/** 构造空的作用域工具源；条目按添加顺序排列，注销即移除。 */
export function createScopedToolRegistry(): ScopedToolRegistryHandle {
  const entries: Array<{ readonly definition: ToolDefinition; readonly visible: (agent: unknown) => boolean }> = []
  return {
    add(definition, visible) {
      const entry = { definition: guardDefinition(definition, visible), visible }
      entries.push(entry)
      return () => {
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
    },
    get(name, scope) {
      const entry = entries.find(candidate => candidate.definition.name === name)
      if (entry === undefined) return undefined
      if (scope !== undefined && !allowed(entry.visible, scope)) return undefined
      return entry.definition
    },
    getAll(scope) {
      return scope === undefined
        ? entries.map(entry => entry.definition)
        : entries.filter(entry => allowed(entry.visible, scope)).map(entry => entry.definition)
    },
  }
}
