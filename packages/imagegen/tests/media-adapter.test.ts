import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_VIDEO_MODEL,
  IMAGE_GEN_BADGE,
  IMAGE_GEN_PRESET_ID,
  MEDIA_PROVIDER_ID,
  OpenDesignMediaAdapter,
  VIDEO_GEN_BADGE,
  VIDEO_GEN_PRESET_ID,
  buildMediaModelInfos,
  defineImageGenPlugin,
  extractLatestUserPrompt,
  extractVideoUrl,
  generateVideo,
  mediaKindOfModel,
  normalizeVideoInput,
  requiredMediaRouteForPreset,
  resolveCatalog,
} from '../src/index.ts'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmAdapter, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-imagegen-'))
  tempDirs.push(dir)
  return dir
}

describe('多模态模型目录与标签', () => {
  it('buildMediaModelInfos 只登记可用条目并打正确标签(种子:10 图 + 6 视频)', () => {
    const models = buildMediaModelInfos()
    const imageEntries = models.filter(m => m.badge === IMAGE_GEN_BADGE)
    const videoEntries = models.filter(m => m.badge === VIDEO_GEN_BADGE)
    // 种子目录 11 个图片条目里 seedream-5.0 标记不可用(网关 400),不进选择器。
    expect(imageEntries).toHaveLength(10)
    expect(videoEntries).toHaveLength(6)
    expect(models).toHaveLength(16)
    expect(IMAGE_GEN_BADGE.text.zh).toBe('图片生成')
    expect(VIDEO_GEN_BADGE.text.zh).toBe('视频生成')
    expect(videoEntries.map(v => v.id)).toEqual([
      'doubao-seedance-2-5-260628',
      'doubao-seedance-2-5-flash-261115',
      'happywan',
      'happywan-lite',
      'magi-2',
      'wan-2.7',
    ])
  })

  it('buildMediaModelInfos 跟随传入目录快照(设置保存后热生效的最小证据)', () => {
    const catalog = resolveCatalog({
      models: [
        { id: 'only-image', name: 'Only Image', kind: 'image', available: true },
        { id: 'dead-video', name: 'Dead Video', kind: 'video', available: false, note: '下线' },
      ],
      defaultImageModel: 'only-image',
    })
    const models = buildMediaModelInfos(MEDIA_PROVIDER_ID, catalog)
    expect(models.map(m => m.id)).toEqual(['only-image'])
    expect(mediaKindOfModel('only-image', catalog)).toBe('image')
    expect(mediaKindOfModel('dead-video', catalog)).toBe('video')
    expect(mediaKindOfModel('nano-banana-2', catalog)).toBeUndefined()
  })

  it('requiredMediaRouteForPreset 为文生图/视频生成预设自动对齐默认模型', () => {
    expect(requiredMediaRouteForPreset(IMAGE_GEN_PRESET_ID, { provider: 'opendesign', model: 'gpt-5.4' })).toEqual({
      provider: MEDIA_PROVIDER_ID,
      model: DEFAULT_IMAGE_MODEL,
    })
    expect(requiredMediaRouteForPreset(IMAGE_GEN_PRESET_ID, { provider: MEDIA_PROVIDER_ID, model: 'seedream-5.5' })).toBeUndefined()
    expect(requiredMediaRouteForPreset(IMAGE_GEN_PRESET_ID, { provider: MEDIA_PROVIDER_ID, model: 'wan-2.7' })).toEqual({
      provider: MEDIA_PROVIDER_ID,
      model: DEFAULT_IMAGE_MODEL,
    })

    expect(requiredMediaRouteForPreset(VIDEO_GEN_PRESET_ID, { provider: 'opendesign', model: 'gpt-5.4' })).toEqual({
      provider: MEDIA_PROVIDER_ID,
      model: DEFAULT_VIDEO_MODEL,
    })
    expect(requiredMediaRouteForPreset(VIDEO_GEN_PRESET_ID, { provider: MEDIA_PROVIDER_ID, model: 'wan-2.7' })).toBeUndefined()
    expect(requiredMediaRouteForPreset('standard', { provider: 'opendesign', model: 'gpt-5.4' })).toBeUndefined()
  })

  it('requiredMediaRouteForPreset 用配置后的默认模型(而不是种子常量)', () => {
    const catalog = resolveCatalog({
      models: [
        { id: 'custom-image', name: 'Custom', kind: 'image', available: true },
        { id: 'custom-video', name: 'Custom V', kind: 'video', available: true },
      ],
      defaultImageModel: 'custom-image',
      defaultVideoModel: 'custom-video',
    })
    expect(requiredMediaRouteForPreset(IMAGE_GEN_PRESET_ID, undefined, catalog)).toEqual({
      provider: MEDIA_PROVIDER_ID,
      model: 'custom-image',
    })
    // 已在自定义图片模型上时不再对齐。
    expect(requiredMediaRouteForPreset(IMAGE_GEN_PRESET_ID, { provider: MEDIA_PROVIDER_ID, model: 'custom-image' }, catalog)).toBeUndefined()
  })
})

describe('视频生成纯逻辑', () => {
  it('normalizeVideoInput 校验模型与时长范围', () => {
    expect(normalizeVideoInput({ prompt: '海浪拍岸' })).toEqual({
      prompt: '海浪拍岸',
      model: DEFAULT_VIDEO_MODEL,
    })
    expect(() => normalizeVideoInput({ prompt: '  ' })).toThrow(/prompt 不能为空/)
    expect(() => normalizeVideoInput({ prompt: 'x', model: 'unknown' })).toThrow(/未知视频模型/)
    expect(() => normalizeVideoInput({ prompt: 'x', duration: 0 })).toThrow(/duration/)
    expect(() => normalizeVideoInput({ prompt: 'x', duration: 31 })).toThrow(/duration/)
  })

  it('extractVideoUrl 支持 data[].url / url / video_url', () => {
    expect(extractVideoUrl({ data: [{ url: 'https://v/1.mp4' }] })).toBe('https://v/1.mp4')
    expect(extractVideoUrl({ url: 'https://v/2.mp4' })).toBe('https://v/2.mp4')
    expect(extractVideoUrl({ video_url: 'https://v/3.mp4' })).toBe('https://v/3.mp4')
  })

  it('未配置 ETERNA_VIDEO_GEN_URL 时报 VIDEO_ENDPOINT_UNCONFIGURED 且不发起请求', async () => {
    const fetchSpy = vi.fn()
    await expect(generateVideo({ prompt: '日落' }, {
      fetch: fetchSpy as never,
      apiKey: () => 'sk-test',
      videoEndpoint: () => undefined,
    })).rejects.toThrow(/ETERNA_VIDEO_GEN_URL/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('配置兼容端点时调用 POST 并下载视频产物', async () => {
    const video = await generateVideo({ prompt: '飞鸟掠过海面', model: 'wan-2.7', duration: 5, aspectRatio: '16:9' }, {
      fetch: async (url, init) => {
        expect(url).toBe('https://video.example/v1/videos/generations')
        expect(init.headers['Authorization']).toBe('Bearer sk-test')
        expect(init.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
        expect(JSON.parse(init.body)).toEqual({
          model: 'wan-2.7',
          prompt: '飞鸟掠过海面',
          duration: 5,
          aspect_ratio: '16:9',
        })
        return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ url: 'https://cdn/out.mp4' }] }) } }
      },
      apiKey: () => 'sk-test',
      videoEndpoint: () => 'https://video.example/v1/videos/generations',
      download: async () => ({
        ok: true,
        status: 200,
        async arrayBuffer() { return new Uint8Array([9, 8, 7]).buffer },
        headers: { get: () => 'video/mp4' },
      }),
    })
    expect(video.url).toBe('https://cdn/out.mp4')
    expect([...video.bytes]).toEqual([9, 8, 7])
  })
})

describe('OpenDesignMediaAdapter 与插件装配', () => {
  it('extractLatestUserPrompt 提取最后一条用户消息文本', () => {
    expect(extractLatestUserPrompt([
      { role: 'user', content: [{ type: 'text', text: '旧提示词' }] },
      { role: 'user', content: [{ type: 'text', text: '一只橘猫 16:9' }] },
    ])).toBe('一只橘猫 16:9')
  })

  it('stream() 对图片模型落盘并按 StreamChunk 协议输出文本', async () => {
    const dir = makeTempDir()
    const adapter = new OpenDesignMediaAdapter({
      baseURL: 'https://gw.example',
      apiKey: () => 'sk-test',
      videoEndpoint: () => undefined,
      fetch: async () => ({
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ data: [{ url: 'https://cdn/cat.png' }] }) },
      }),
      download: async () => ({
        ok: true,
        status: 200,
        async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer },
        headers: { get: () => 'image/png' },
      }),
      resolveImageDir: async () => ({ ok: true, directory: join(dir, 'images'), source: 'session' }),
      resolveVideoDir: async () => ({ ok: true, directory: join(dir, 'videos'), source: 'session' }),
    })

    const chunks: StreamChunk[] = []
    const options: GenerateOptions = {
      provider: MEDIA_PROVIDER_ID,
      model: 'nano-banana-2',
      messages: [{ role: 'user', content: [{ type: 'text', text: '水墨山水画 16:9' }] }],
    }
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)

    expect(chunks.map(c => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    const delta = chunks[1]
    expect(delta?.type).toBe('text-delta')
    if (delta?.type === 'text-delta') {
      expect(delta.text).toContain('nano-banana-2')
      expect(delta.text).toContain('https://cdn/cat.png')
      // 产物行是 markdown 链接(2026-12-01):上游只把链接目标当文件引用,
      // 裸反引号路径是不可点的行内代码。`[名字](绝对路径)` 才能直达右栏。
      const match = /\[[^\]]+\]\(([^)]+\.png)\)/.exec(delta.text)
      expect(match?.[1]).toBeTruthy()
      expect([...readFileSync(match?.[1] ?? '')]).toEqual([1, 2, 3, 4])
    }
  })

  it('插件 apply 注册 adapter、两工具与预设自动选模钩子', async () => {
    const registeredAdapters: Array<{ providers: string[]; adapter: LlmAdapter }> = []
    const registeredTools: ToolDefinition[] = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const plugin = defineImageGenPlugin({
      apiKey: () => 'sk-test',
      fetch: async () => ({ ok: true, status: 200, async text() { return '{}' } }),
    })

    const dispose = plugin.apply({
      llm: {
        registerAdapter(providers, adapter) {
          registeredAdapters.push({ providers, adapter })
          return () => {}
        },
      },
      tools: {
        register(def) {
          registeredTools.push(def)
          return () => {}
        },
      },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
    })

    expect(registeredAdapters).toHaveLength(1)
    expect(registeredAdapters[0]?.providers).toEqual([MEDIA_PROVIDER_ID])
    expect(registeredTools.map(t => t.name)).toEqual(['image_generate', 'video_generate'])

    const selectSpy = vi.fn()
    const fakeAgent = {
      session: { id: 'sess-img-1' },
      options: { agentPreset: IMAGE_GEN_PRESET_ID },
      model: {
        current: () => ({ provider: 'opendesign', model: 'gpt-5.4' }),
        select: selectSpy,
      },
    }
    for (const fn of listeners.get('agent/created') ?? []) fn({ agent: fakeAgent })
    await Promise.resolve()
    expect(selectSpy).toHaveBeenCalledWith({ provider: MEDIA_PROVIDER_ID, model: DEFAULT_IMAGE_MODEL })

    for (const fn of listeners.get('agent-preset/selected') ?? []) fn('sess-img-1', VIDEO_GEN_PRESET_ID)
    await Promise.resolve()
    expect(selectSpy).toHaveBeenCalledWith({ provider: MEDIA_PROVIDER_ID, model: DEFAULT_VIDEO_MODEL })

    dispose()
  })

  // ★60 号 WP3 端到端:目录解析失败时 adapter 必须输出可见失败,且不落任何文件。
  // 旧实现在这里会落到 process.cwd()/.eterna/images 并报「已生成」。
  it('目录无法确定:stream 输出 artifact_dir_unresolved 中文失败,不写文件(60 号 WP3)', async () => {
    const adapter = new OpenDesignMediaAdapter({
      baseURL: 'https://gw.example',
      apiKey: () => 'sk-test',
      videoEndpoint: () => undefined,
      fetch: async () => ({
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ data: [{ url: 'https://cdn/cat.png' }] }) },
      }),
      download: async () => ({
        ok: true,
        status: 200,
        async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer },
        headers: { get: () => 'image/png' },
      }),
      // 解析失败:归属不明。
      resolveImageDir: async () => ({ ok: false, reason: { code: 'noSession' } }),
      resolveVideoDir: async () => ({ ok: false, reason: { code: 'noSession' } }),
    })

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: MEDIA_PROVIDER_ID,
      model: 'nano-banana-2',
      messages: [{ role: 'user', content: [{ type: 'text', text: '一只猫' }] }],
    })) chunks.push(chunk)

    const delta = chunks.find(chunk => chunk.type === 'text-delta')
    expect(delta?.type).toBe('text-delta')
    if (delta?.type === 'text-delta') {
      expect(delta.text).toContain('artifact_dir_unresolved')
      expect(delta.text).toContain('拒绝生成')
      // 不得声称已生成、不得给可点击产物链接。
      expect(delta.text).not.toContain('已使用')
      expect(delta.text).not.toMatch(/\[[^\]]+\]\([^)]+\.png\)/)
    }
  })
})
