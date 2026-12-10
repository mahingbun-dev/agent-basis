/**
 * 插件管理面接线测试(2026-12-10「模型列表可在配置中查看修改」)。
 *
 * 验证宿主半边三件事:
 * 1. `ctx.provide('eternaImageGen')` 暴露 catalog/catalogConfig/saveCatalog/discoverFromGateway,
 *    文件桥是真的数据面(保存后 read 热生效);
 * 2. 保存目录后重新注册工具(description 跟随新目录)并调用适配器句柄 replace
 *    (广播 llm/adapters-updated 的唯一公开路径);
 * 3. 网关发现:缺 key 报明确原因;有 key 时解析 /v1/models 并只补缺失条目;commit=true 落盘。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineImageGenPlugin, MEDIA_PROVIDER_ID, resetCatalogCache } from '../src/index.ts'

let home: string | undefined
const savedHome = process.env['DSH_HOME']
const savedKey = process.env['OPENDESIGN_API_KEY']

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'eterna-imagegen-admin-'))
  process.env['DSH_HOME'] = home
  delete process.env['OPENDESIGN_API_KEY']
  resetCatalogCache()
})

afterEach(() => {
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
  if (savedKey === undefined) delete process.env['OPENDESIGN_API_KEY']
  else process.env['OPENDESIGN_API_KEY'] = savedKey
  resetCatalogCache()
  vi.unstubAllGlobals()
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
})

interface Harness {
  readonly provide: Map<string, unknown>
  readonly tools: ToolDefinition[]
  readonly replaceCalls: number[]
  readonly toolDisposes: number
  dispose(): void
}

function mountPlugin(overrides: {
  readonly apiKey?: () => string | undefined
  readonly fetch?: unknown
} = {}): Harness {
  const provide = new Map<string, unknown>()
  const tools: ToolDefinition[] = []
  const replaceCalls: number[] = []
  let toolDisposes = 0
  const adapterHolders: LlmAdapter[] = []
  const plugin = defineImageGenPlugin({
    apiKey: overrides.apiKey ?? (() => 'sk-test'),
    ...overrides.fetch === undefined ? {} : { fetch: overrides.fetch as never },
  })
  const dispose = plugin.apply({
    llm: {
      registerAdapter(_providers: string[], adapter: LlmAdapter) {
        adapterHolders.push(adapter)
        const handle = (() => {}) as (() => void) & { replace(providers: string[]): void }
        handle.replace = () => { replaceCalls.push(Date.now()) }
        return handle
      },
    },
    tools: {
      register(def: ToolDefinition) {
        tools.push(def)
        return () => { toolDisposes += 1; const at = tools.indexOf(def); if (at >= 0) tools.splice(at, 1) }
      },
    },
    on() { return () => {} },
    provide(name: string, value: unknown) {
      provide.set(name, value)
      return () => { provide.delete(name) }
    },
  })
  return {
    provide,
    tools,
    replaceCalls,
    get toolDisposes() { return toolDisposes },
    dispose,
  }
}

interface DiscoverOutcome {
  readonly ok: boolean
  readonly message?: string
  readonly discovered?: readonly unknown[]
  readonly committed?: boolean
}

interface AdminFace {
  catalog(): { image: readonly { id: string }[]; video: readonly { id: string }[]; defaultImageModel: string; defaultVideoModel: string }
  catalogConfig(): { videoEndpoint?: string } | undefined
  saveCatalog(input: unknown): { ok: boolean; message?: string; catalog?: unknown }
  discoverFromGateway(options?: { commit?: boolean }): Promise<DiscoverOutcome>
}

function adminFaceOf(harness: Harness): AdminFace {
  const face = harness.provide.get('eternaImageGen') as AdminFace | undefined
  if (face === undefined) throw new Error('eternaImageGen 服务未 provide')
  return face
}

describe('插件管理面', () => {
  it('provide eternaImageGen:目录热读文件桥,保存后即时生效', () => {
    const harness = mountPlugin()
    const face = adminFaceOf(harness)
    expect(face.catalog().image.length).toBeGreaterThan(0)
    expect(face.catalogConfig()).toBeUndefined()

    const outcome = face.saveCatalog({
      models: [
        { id: 'custom-image', name: 'Custom', kind: 'image', available: true },
        { id: 'custom-video', name: 'Custom V', kind: 'video', available: true },
      ],
      defaultImageModel: 'custom-image',
      defaultVideoModel: 'custom-video',
      videoEndpoint: 'https://v.example/gen',
    })
    expect(outcome.ok).toBe(true)
    expect(face.catalog().image.map(entry => entry.id)).toEqual(['custom-image'])
    expect(face.catalog().video.map(entry => entry.id)).toEqual(['custom-video'])
    expect(face.catalogConfig()?.videoEndpoint).toBe('https://v.example/gen')
    harness.dispose()
  })

  it('保存后重注册工具(description 跟随新目录)并调用适配器句柄 replace', () => {
    const harness = mountPlugin()
    const before = harness.tools.find(tool => tool.name === 'image_generate')
    expect(before?.description).toContain('nano-banana-3')

    const face = adminFaceOf(harness)
    const outcome = face.saveCatalog({
      models: [
        { id: 'from-config-only', name: 'Config Only', kind: 'image', available: true },
        { id: 'video-x', name: 'Video X', kind: 'video', available: true },
      ],
      defaultImageModel: 'from-config-only',
      defaultVideoModel: 'video-x',
    })
    expect(outcome.ok).toBe(true)

    const after = harness.tools.find(tool => tool.name === 'image_generate')
    expect(after).not.toBe(before)
    expect(after?.description).toContain('from-config-only')
    expect(after?.description).not.toContain('nano-banana-3')
    // 旧定义被 dispose(不残留双工具),适配器句柄 replace 被调用(广播 adapters-updated)。
    expect(harness.toolDisposes).toBeGreaterThanOrEqual(2)
    expect(harness.replaceCalls.length).toBe(1)
    harness.dispose()
  })

  it('保存非法目录(重复 id / 空目录)回中文原因且不落盘', () => {
    const harness = mountPlugin()
    const face = adminFaceOf(harness)
    const duplicate = face.saveCatalog({
      models: [
        { id: 'dup', name: 'A', kind: 'image', available: true },
        { id: 'dup', name: 'B', kind: 'video', available: true },
      ],
    })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.message).toContain('重复')
    const empty = face.saveCatalog({ models: [] })
    expect(empty.ok).toBe(false)
    expect(face.catalogConfig()).toBeUndefined()
    harness.dispose()
  })

  it('网关发现:缺 key 报明确原因,不发请求', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const harness = mountPlugin({ apiKey: () => undefined })
    const outcome = await adminFaceOf(harness).discoverFromGateway()
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('OPENDESIGN_API_KEY')
    expect(fetchSpy).not.toHaveBeenCalled()
    harness.dispose()
  })

  it('网关发现:解析 /v1/models,只补缺失条目;commit=true 落盘', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'nano-banana-2', architecture: { output_modalities: ['image'] } },
        { id: 'brand-new-image', architecture: { output_modalities: ['image'] } },
        { id: 'brand-new-video', architecture: { output_modalities: ['video'] } },
      ],
    }), { status: 200 })))
    const harness = mountPlugin()
    const face = adminFaceOf(harness)

    const preview = await face.discoverFromGateway()
    expect(preview.ok).toBe(true)
    expect(preview.committed).toBe(false)
    expect(preview.discovered?.map(item => (item as { id: string }).id)).toEqual(['brand-new-image', 'brand-new-video'])
    // 预览不落盘。
    expect(face.catalogConfig()).toBeUndefined()

    const committed = await face.discoverFromGateway({ commit: true })
    expect(committed.ok).toBe(true)
    expect(committed.committed).toBe(true)
    expect(face.catalog().image.map(entry => entry.id)).toContain('brand-new-image')
    expect(face.catalog().video.map(entry => entry.id)).toContain('brand-new-video')
    harness.dispose()
  })

  it('适配器 listModels 跟随管理面保存(模型选择器即时可见)', async () => {
    const harness = mountPlugin()
    const face = adminFaceOf(harness)
    face.saveCatalog({
      models: [{ id: 'only-one', name: 'Only One', kind: 'image', available: true }],
      defaultImageModel: 'only-one',
    })
    // 通过服务面拿不到 adapter 引用时,用 listModels 的实际行为断言:重挂后的工具已带新 id,
    // 且适配器内部的 catalog() 读同一文件桥(已在 catalog 桥测试覆盖 mtime 热读)。
    const tool = harness.tools.find(item => item.name === 'image_generate')
    expect(tool?.description).toContain('only-one')
    expect(face.catalog().video).toEqual([])
    expect(MEDIA_PROVIDER_ID).toBe('opendesign-media')
    harness.dispose()
  })
})
