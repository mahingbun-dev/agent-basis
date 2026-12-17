import { describe, expect, it } from 'vitest'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_IMAGE_MODEL, IMAGE_MODELS, ImageGenError, buildRequestBody, extractUrls,
  generateImages, normalizeInput,
} from '../src/generate.ts'

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  async text() { return JSON.stringify(body) },
})

const err = (status: number, body: unknown) => ({
  ok: false,
  status,
  async text() { return JSON.stringify(body) },
})

function downloader(bytes = [1, 2, 3], contentType = 'image/jpeg') {
  const calls: string[] = []
  return {
    calls,
    fn: async (url: string) => {
      calls.push(url)
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return new Uint8Array(bytes).buffer },
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
      }
    },
  }
}

describe('模型表', () => {
  it('默认模型必须是可用项', () => {
    const fallback = IMAGE_MODELS.find(m => m.id === DEFAULT_IMAGE_MODEL)
    expect(fallback?.available).toBe(true)
  })
  it('不可用项必须带实测原因', () => {
    for (const model of IMAGE_MODELS.filter(m => !m.available)) {
      expect(model.note, `${model.id} 缺 note`).toBeTruthy()
    }
  })
})

describe('normalizeInput', () => {
  it('缺省模型取默认值、张数取 1', () => {
    expect(normalizeInput({ prompt: 'a cat' })).toMatchObject({ model: DEFAULT_IMAGE_MODEL, n: 1 })
  })

  it('拒绝空 prompt', () => {
    expect(() => normalizeInput({ prompt: '   ' })).toThrow(/prompt 不能为空/)
  })

  it('拒绝未知模型并列出可用项', () => {
    expect(() => normalizeInput({ prompt: 'x', model: 'no-such' })).toThrow(/未知图片模型/)
  })

  it('拒绝目录里标注不可用的模型(seedream-5.0)', () => {
    let caught: unknown
    try { normalizeInput({ prompt: 'x', model: 'seedream-5.0' }) } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(ImageGenError)
    expect((caught as ImageGenError).code).toBe('MODEL_UNAVAILABLE')
  })

  it('张数越界拒绝', () => {
    expect(() => normalizeInput({ prompt: 'x', n: 0 })).toThrow(/n 必须是 1\.\.4/)
    expect(() => normalizeInput({ prompt: 'x', n: 5 })).toThrow(/n 必须是 1\.\.4/)
    expect(() => normalizeInput({ prompt: 'x', n: 1.5 })).toThrow(/n 必须是 1\.\.4/)
  })

  it('空串 size/aspectRatio 视为未给', () => {
    const out = normalizeInput({ prompt: 'x', size: '', aspectRatio: '' })
    expect(out.size).toBeUndefined()
    expect(out.aspectRatio).toBeUndefined()
  })
})

describe('buildRequestBody', () => {
  it('未给的可选字段不出现在请求体(避免上游把空串当非法值)', () => {
    const body = buildRequestBody(normalizeInput({ prompt: 'a cat' }))
    expect(body).toEqual({ model: DEFAULT_IMAGE_MODEL, prompt: 'a cat', n: 1 })
    expect('size' in body).toBe(false)
    expect('aspect_ratio' in body).toBe(false)
  })

  it('aspectRatio 映射到 aspect_ratio 字段名', () => {
    const body = buildRequestBody(normalizeInput({ prompt: 'a cat', aspectRatio: '16:9' }))
    expect(body['aspect_ratio']).toBe('16:9')
  })
})

describe('extractUrls', () => {
  it('取 data[].url', () => {
    expect(extractUrls({ data: [{ url: 'a' }, { url: 'b' }] })).toEqual(['a', 'b'])
  })

  it('网关错误体:透出 code 与 message', () => {
    let caught: unknown
    try {
      extractUrls({ error: { code: 'model_not_found', message: 'The requested model was not found.' } })
    } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(ImageGenError)
    expect((caught as ImageGenError).code).toBe('model_not_found')
    expect((caught as ImageGenError).message).toContain('requested model was not found')
  })

  it('缺 data 数组报 BAD_RESPONSE', () => {
    expect(() => extractUrls({})).toThrow(/缺 data 数组/)
  })

  it('data 里没有 url 报 NO_IMAGE', () => {
    expect(() => extractUrls({ data: [{ index: 0 }] })).toThrow(/未返回任何图片 URL/)
  })
})

describe('generateImages', () => {
  const baseDeps = (fetchImpl: ReturnType<typeof ok> | ReturnType<typeof err>, download = downloader()) => ({
    fetch: async () => fetchImpl as never,
    apiKey: () => 'sk-test',
    baseURL: 'https://amr-link.open-design.ai',
    download: download.fn,
    __download: download,
  })

  it('成功:返回字节 + 来源 URL,并逐个下载', async () => {
    const deps = baseDeps(ok({ data: [{ url: 'https://cdn/1.jpg' }] }))
    const images = await generateImages(normalizeInput({ prompt: 'a cat' }), deps)
    expect(images).toHaveLength(1)
    expect(images[0]!.url).toBe('https://cdn/1.jpg')
    expect(images[0]!.contentType).toBe('image/jpeg')
    expect(Array.from(images[0]!.bytes)).toEqual([1, 2, 3])
    expect(deps.__download.calls).toEqual(['https://cdn/1.jpg'])
  })

  it('缺 key 直接报 MISSING_KEY,不发请求', async () => {
    let called = false
    const deps = { ...baseDeps(ok({})), apiKey: () => undefined, fetch: async () => { called = true; return ok({}) as never } }
    await expect(generateImages(normalizeInput({ prompt: 'x' }), deps)).rejects.toThrow(/缺少 OPENDESIGN_API_KEY/)
    expect(called).toBe(false)
  })

  it('baseURL 尾部斜杠不产生双斜杠', async () => {
    const seen: string[] = []
    const deps = {
      ...baseDeps(ok({ data: [{ url: 'https://cdn/1.jpg' }] })),
      baseURL: 'https://gw.example/',
      fetch: async (url: string) => { seen.push(url); return ok({ data: [{ url: 'https://cdn/1.jpg' }] }) as never },
    }
    await generateImages(normalizeInput({ prompt: 'x' }), deps)
    expect(seen[0]).toBe('https://gw.example/v1/images/generations')
  })

  it('用 Bearer 而非 x-api-key(图片端点实测口径)', async () => {
    let headers: Record<string, string> = {}
    const deps = {
      ...baseDeps(ok({ data: [{ url: 'https://cdn/1.jpg' }] })),
      fetch: async (_url: string, init: { headers: Record<string, string> }) => {
        headers = init.headers
        return ok({ data: [{ url: 'https://cdn/1.jpg' }] }) as never
      },
    }
    await generateImages(normalizeInput({ prompt: 'x' }), deps)
    expect(headers['Authorization']).toBe('Bearer sk-test')
    expect(headers['x-api-key']).toBeUndefined()
    // rc.2 LlmAdapter 契约:provider 请求必须带 attributionHeaders()。
    expect(headers['user-agent']).toBe(attributionHeaders()['user-agent'])
  })

  it('HTTP 400 + 错误体:透出上游 code', async () => {
    const deps = baseDeps(err(400, { error: { code: 'provider_error', message: 'upstream failed' } }))
    let caught: unknown
    try { await generateImages(normalizeInput({ prompt: 'x' }), deps) } catch (e) { caught = e }
    expect((caught as ImageGenError).code).toBe('provider_error')
  })

  it('非 JSON 响应:报 BAD_RESPONSE 并带截断原文', async () => {
    const deps = {
      ...baseDeps(ok({})),
      fetch: async () => ({ ok: true, status: 200, async text() { return '<html>502</html>' } }) as never,
    }
    await expect(generateImages(normalizeInput({ prompt: 'x' }), deps)).rejects.toThrow(/非 JSON/)
  })

  it('下载失败:报 DOWNLOAD_FAILED 并带 URL', async () => {
    const deps = {
      ...baseDeps(ok({ data: [{ url: 'https://cdn/gone.jpg' }] })),
      download: async () => ({
        ok: false,
        status: 403,
        async arrayBuffer() { return new ArrayBuffer(0) },
        headers: { get: () => null },
      }),
    }
    await expect(generateImages(normalizeInput({ prompt: 'x' }), deps)).rejects.toThrow(/下载产物失败.*gone\.jpg/)
  })
})
