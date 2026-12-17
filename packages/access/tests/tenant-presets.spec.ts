/**
 * T6 扩展(2026-11-30):个人插件包携带 dsh.presets 的装载/注销/回滚矩阵。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTenantPluginLoader, type TenantPluginPresetsFace, type TenantPluginToolDefinition, type TenantPluginToolRegistry, type TenantPluginToolsFace } from '../src/tenant-plugins.ts'

interface RecordedTool {
  name: string
  definition: TenantPluginToolDefinition
  registry: TenantPluginToolRegistry
  disposed: boolean
}

function recorderTools(face?: TenantPluginToolsFace): {
  face: TenantPluginToolsFace | undefined
  recorded: RecordedTool[]
} {
  if (face !== undefined) return { face, recorded: [] }
  const recorded: RecordedTool[] = []
  return {
    recorded,
    face: {
      include(registry) {
        const rows = registry.getAll().map(definition => ({
          name: String(definition.name),
          definition,
          registry,
          disposed: false,
        }))
        recorded.push(...rows)
        return () => { for (const row of rows) row.disposed = true }
      },
    },
  }
}

function recorderPresets(fail = false): {
  face: TenantPluginPresetsFace
  definitions: Array<Record<string, unknown> & { disposed?: boolean }>
} {
  const definitions: Array<Record<string, unknown> & { disposed?: boolean }> = []
  return {
    definitions,
    face: {
      async register(definition) {
        if (fail) throw new Error('preset register boom')
        const stored = definition as Record<string, unknown> & { disposed?: boolean }
        definitions.push(stored)
        return async () => { stored.disposed = true }
      },
    },
  }
}

function writePresetPlugin(dir: string, presetPlugins: unknown[] = [{ name: '@deepseek-ai/dsh-tool-fs' }]): string {
  mkdirSync(join(dir, 'skills', 'contract-review'), { recursive: true })
  writeFileSync(join(dir, 'persona.md'), '# 法律顾问\n')
  writeFileSync(join(dir, 'skills', 'contract-review', 'SKILL.md'), '---\nname: contract-review\ndescription: 合同审阅\n---\n# x\n')
  writeFileSync(join(dir, 'index.js'), [
    'export const inject = ["tools"]',
    'export function apply(ctx) {',
    '  ctx.tools.register({ name: "legal_status", description: "d", parameters: {}, output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] }, execute() { return "ok" } })',
    '}',
  ].join('\n'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'domain-expert-legal',
    version: '0.1.0',
    type: 'module',
    main: 'index.js',
    dsh: {
      presets: [{
        id: 'legal',
        name: '法律顾问',
        description: '合同审阅',
        persona: './persona.md',
        skills: ['./skills'],
        plugins: presetPlugins,
      }],
    },
  }))
  return dir
}

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'eterna-tenant-presets-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function loaderOf(opts: {
  tools?: TenantPluginToolsFace | undefined
  presets?: TenantPluginPresetsFace | undefined
} = {}): { loader: ReturnType<typeof createTenantPluginLoader>; recorded: RecordedTool[] } {
  const tools = recorderTools(opts.tools)
  const loader = createTenantPluginLoader({
    store: {
      allEnabledUserPlugins: () => [],
      sharedPlugins: () => [],
      getUserById: (id: number) => id === 1 ? { id: 1, account: 'alice' } as never : undefined,
    },
    sessionOwnerOf: (sessionId: string) => sessionId === 's1' ? 1 : undefined,
    readTools: () => tools.face,
    readAgentPresets: () => opts.presets ?? recorderPresets().face,
    audit: () => {},
  })
  return { loader, recorded: tools.recorded }
}

describe('个人预设装载', () => {
  it('mount 注册 user:<userId>:<slug>,补齐 persona/技能行,状态可见', async () => {
    const dir = writePresetPlugin(join(root, 'p1'))
    const presets = recorderPresets()
    const { loader, recorded } = loaderOf({ presets: presets.face })
    const result = await loader.mount('user:alice:legal', { dir, ownerUserId: 1 })
    expect(result.ok, result.error).toBe(true)
    expect(result.tools).toEqual(['user_alice_legal_status'])
    expect(result.presets).toEqual(['user:1:legal'])
    expect(result.skills).toEqual(['contract-review'])
    expect(recorded).toHaveLength(1)

    const definition = presets.definitions[0]
    expect(definition?.id).toBe('user:1:legal')
    expect(definition?.name).toBe('个人 · 法律顾问')
    const plugins = definition?.plugins as Array<{ name: string; config?: Record<string, unknown> }>
    expect(plugins.map(row => row.name)).toEqual([
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-persona',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-tool-skill',
    ])

    const state = loader.stateOf('user:alice:legal')
    expect(state.mounted).toBe(true)
    expect(state.presets).toEqual(['user:1:legal'])
    expect(state.skills).toEqual(['contract-review'])
  })

  it('unmount 注销预设并入账工具回收', async () => {
    const dir = writePresetPlugin(join(root, 'p2'))
    const presets = recorderPresets()
    const { loader, recorded } = loaderOf({ presets: presets.face })
    await loader.mount('user:alice:legal', { dir, ownerUserId: 1 })
    expect(presets.definitions[0]?.disposed).toBeUndefined()
    loader.unmount('user:alice:legal')
    expect(presets.definitions[0]?.disposed).toBe(true)
    expect(recorded[0]?.disposed).toBe(true)
    expect(loader.stateOf('user:alice:legal').mounted).toBe(false)
  })

  it('注册表缺席 → 拒载并回收工具', async () => {
    const dir = writePresetPlugin(join(root, 'p3'))
    const loader = createTenantPluginLoader({
      store: { allEnabledUserPlugins: () => [], sharedPlugins: () => [], getUserById: () => ({ id: 1, account: 'alice' } as never) },
      sessionOwnerOf: () => 1,
      readTools: () => recorderTools().face,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
    const result = await loader.mount('user:alice:legal', { dir, ownerUserId: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('agentPresets')
  })

  it('注册失败 → 整体回滚(工具注销、状态未挂载)', async () => {
    const dir = writePresetPlugin(join(root, 'p4'))
    const { loader, recorded } = loaderOf({ presets: recorderPresets(true).face })
    const result = await loader.mount('user:alice:legal', { dir, ownerUserId: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('预设注册失败')
    // 预设注册失败发生在 include 之前:工具条目已回滚,宿主没有收到任何残余
    expect(recorded).toHaveLength(0)
    expect(loader.stateOf('user:alice:legal').mounted).toBe(false)
  })

  it('共享(转内置)层不承载个人预设', async () => {
    const dir = writePresetPlugin(join(root, 'p5'))
    const { loader } = loaderOf({ presets: recorderPresets().face })
    const result = await loader.mount('shared:legal', { dir })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('共享')
  })

  it('控制面插件行 → 拒载', async () => {
    const dir = writePresetPlugin(join(root, 'p6'), [{ name: '@deepseek-ai/dsh-mcp-manager' }])
    const { loader } = loaderOf({ presets: recorderPresets().face })
    const result = await loader.mount('user:alice:legal', { dir, ownerUserId: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('控制面')
  })

  it('无 dsh.presets 的工具插件不受影响', async () => {
    const dir = join(root, 'p7')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.js'), 'export function apply(ctx) { ctx.tools.register({ name: "plain", description: "d", parameters: {}, output: { schema: { type: "string" }, render: () => [] }, execute() { return "ok" } }) }')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'plain', type: 'module', main: 'index.js' }))
    const { loader } = loaderOf({ presets: undefined })
    const result = await loader.mount('user:alice:plain', { dir, ownerUserId: 1 })
    expect(result.ok, result.error).toBe(true)
    expect(result.presets).toBeUndefined()
  })
})
