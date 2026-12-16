/**
 * 领域专家插件装配单测（rc.2 作用域工具源）：仅创建器预设会话可见/可执行；
 * 普通会话与无会话上下文 fail-closed；include disposer 与卸载回收。
 */
import { describe, expect, it, vi } from 'vitest'
import { defineDomainExpertPlugin } from '../src/plugin.ts'
import { DOMAIN_EXPERT_PRESET_ID } from '../src/types.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

interface ScopedSource {
  get(name: string, scope?: unknown): ToolDefinition | undefined
  getAll(scope?: unknown): readonly ToolDefinition[]
}

function fakeContext(presets?: {
  presetForSession(session: unknown): string | null
  composedPreset?(ctx: unknown): string | undefined
}) {
  const provided: Array<{ id: string; value: unknown }> = []
  let source: ScopedSource | undefined
  let includeDisposed = false
  const ctx = {
    provide: (id: string, value: unknown) => {
      provided.push({ id, value })
      return () => {}
    },
    tools: {
      include: vi.fn((registry: ScopedSource): () => void => {
        source = registry
        return () => { includeDisposed = true }
      }),
    },
    ...(presets === undefined ? {} : { agentPresets: presets }),
  }
  return {
    ctx: ctx as never,
    provided,
    source: () => source,
    includeDisposed: () => includeDisposed,
  }
}

const builderAgent = { id: 'builder-session', session: { id: 'builder-session' }, ctx: {} }
const plainAgent = { id: 'plain-session', session: { id: 'plain-session' }, ctx: {} }

describe('domain-expert 插件:rc.2 作用域工具源', () => {
  it('仅创建器预设会话可见；未限定目录保留 6 个名字；execute 按 exec.agent fail-closed', async () => {
    const fake = fakeContext({
      presetForSession: session => (session as { id?: string }).id === 'builder-session' ? DOMAIN_EXPERT_PRESET_ID : null,
    })
    const plugin = defineDomainExpertPlugin()
    const dispose = plugin.apply(fake.ctx)
    const source = fake.source()
    expect(source).toBeDefined()
    expect(fake.provided.map(entry => entry.id)).toContain('eternaDomainExpert')
    expect(source?.getAll()).toHaveLength(6)
    expect(source?.getAll(builderAgent)).toHaveLength(6)
    expect(source?.getAll(plainAgent)).toEqual([])
    expect(source?.getAll(undefined)).toHaveLength(6)
    expect(source?.get('domain_pack_list', builderAgent)).toBeDefined()
    expect(source?.get('domain_pack_list', plainAgent)).toBeUndefined()
    expect(source?.get('domain_pack_list', undefined)).toBeDefined()
    const definition = source?.get('domain_pack_list', builderAgent)
    if (definition === undefined) throw new Error('expected domain_pack_list definition')
    await expect(definition.execute({}, { agent: plainAgent, signal: new AbortController().signal } as never))
      .rejects.toThrow('当前会话不可用')
    await expect(definition.execute({}, { signal: new AbortController().signal } as never))
      .rejects.toThrow('当前会话不可用')
    // 创建器会话通过守卫；原 execute 正常返回结构化结果（本测试无 artifacts 服务）
    const result = await definition.execute({}, { agent: builderAgent, signal: new AbortController().signal } as never) as { ok?: boolean }
    expect(result.ok).toBe(false)
    dispose()
    expect(fake.includeDisposed()).toBe(true)
    expect(source?.getAll()).toEqual([])
  })

  it('实时组合优先：composedPreset=standard 时即使会话仍记录创建器预设也不可见', () => {
    const fake = fakeContext({
      presetForSession: () => DOMAIN_EXPERT_PRESET_ID,
      composedPreset: () => 'standard',
    })
    const plugin = defineDomainExpertPlugin()
    const dispose = plugin.apply(fake.ctx)
    const source = fake.source()
    if (source === undefined) throw new Error('expected scoped source')
    expect(source.getAll(builderAgent)).toEqual([])
    expect(source.get('domain_pack_list', builderAgent)).toBeUndefined()
    dispose()
  })

  it('agentPresets 缺席 fail-closed（不注册可见工具）；tools 缺少 include 时降级不抛', () => {
    const noPresets = fakeContext(undefined)
    const dispose = defineDomainExpertPlugin().apply(noPresets.ctx)
    expect(noPresets.source()?.getAll(builderAgent)).toEqual([])
    expect(noPresets.source()?.getAll()).toHaveLength(6)
    dispose()

    const noToolsCtx = { provide: () => () => {}, tools: {} } as never
    expect(() => defineDomainExpertPlugin().apply(noToolsCtx)).not.toThrow()
  })

  it('enabled=false 不注册工具且不 include', () => {
    const fake = fakeContext({ presetForSession: () => DOMAIN_EXPERT_PRESET_ID })
    const dispose = defineDomainExpertPlugin({ enabled: false }).apply(fake.ctx)
    expect(fake.source()).toBeUndefined()
    dispose()
  })
})
