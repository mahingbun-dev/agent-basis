/**
 * WP1.10 回归:embed 实装 `eterna-llm` 的 MIMO_API_KEY 语义。
 *
 * `profiles/eterna-embed/cordis.patch.yml` 以 `provider: eterna` +
 * `apiKeyEnv: MIMO_API_KEY` 挂载本插件;这里锁住:
 * 1) 注册 provider 路由与配置面;
 * 2) Bearer 凭据来自环境变量 MIMO_API_KEY,并打到配置 baseURL 的
 *    `/chat/completions`(不再有硬编码 key);
 * 3) 缺凭据时抛出结构化 MISSING_CREDENTIAL 且不发起网络请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'
import type { Config } from '../src/types.ts'

const fetchMock = vi.fn<typeof fetch>()

interface RegisteredAdapter {
  stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>
}

interface FakeRegistration {
  providers: unknown[]
  routes: string[]
  adapter: RegisteredAdapter | undefined
}

function fakeContext(): { ctx: Context; registration: FakeRegistration } {
  const registration: FakeRegistration = { providers: [], routes: [], adapter: undefined }
  const ctx = {
    llm: {
      registerConfigurableProviders: (providers: unknown[]) => { registration.providers = providers },
      registerAdapter: (routes: string[], adapter: RegisteredAdapter) => {
        registration.routes = routes
        registration.adapter = adapter
      },
    },
    fiber: { entry: { options: { id: 'eterna-llm' } } },
  } as unknown as Context
  return { ctx, registration }
}

/** 与 profiles/eterna-embed/cordis.patch.yml 的 eterna-llm 行同形。 */
function embedConfig(): Config {
  return {
    baseURL: 'https://mimo.example.test/v1',
    apiKeyEnv: 'MIMO_API_KEY',
    provider: 'eterna',
    maxTokens: 8192,
    streamIdleTimeoutMs: 5000,
  } as unknown as Config
}

function request(): GenerateOptions<string> {
  return {
    provider: 'eterna',
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }
}

function sse(frames: readonly unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function jsonBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') throw new Error('expected JSON string request body')
  return JSON.parse(init.body) as unknown
}

async function collect(target: AsyncIterable<StreamChunk>): Promise<{ chunks: StreamChunk[]; error?: unknown }> {
  const chunks: StreamChunk[] = []
  try {
    for await (const chunk of target) chunks.push(chunk)
  } catch (error) {
    return { chunks, error }
  }
  return { chunks }
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubEnv('MIMO_API_KEY', 'sk-mimo-env-test')
  vi.stubEnv('MIMO_BASE_URL', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('embed eterna-llm 插件装配与 MIMO_API_KEY', () => {
  it('注册 provider 路由 eterna 与配置面 eterna-llm', () => {
    const { ctx, registration } = fakeContext()
    apply(ctx, embedConfig())
    expect(registration.providers).toEqual([{
      provider: 'eterna',
      displayName: 'Basis LLM (OpenAI-compatible)',
      settingsNs: 'eterna-llm',
      settingsPath: [],
    }])
    expect(registration.routes).toEqual(['eterna'])
    expect(registration.adapter).toBeDefined()
  })

  it('从 MIMO_API_KEY 取 Bearer 凭据并请求配置的 /chat/completions', async () => {
    fetchMock.mockResolvedValue(new Response(sse([
      { choices: [{ delta: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const { ctx, registration } = fakeContext()
    apply(ctx, embedConfig())
    const { chunks, error } = await collect(registration.adapter!.stream(request()))
    expect(error).toBeUndefined()
    expect(chunks.find(chunk => chunk.type === 'text-delta')).toMatchObject({ type: 'text-delta', text: 'pong' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call).toBeDefined()
    const [url, init] = call ?? []
    expect(url).toBe('https://mimo.example.test/v1/chat/completions')
    const headers = init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer sk-mimo-env-test')
    expect(jsonBody(init)).toMatchObject({ model: 'deepseek-flash', max_tokens: 8192 })
  })

  it('MIMO_API_KEY 缺失 → MISSING_CREDENTIAL 且不发请求', async () => {
    vi.stubEnv('MIMO_API_KEY', '')
    const { ctx, registration } = fakeContext()
    apply(ctx, embedConfig())
    const { error } = await collect(registration.adapter!.stream(request()))
    expect(error).toBeInstanceOf(LlmError)
    const failure = error as LlmError
    expect(failure.code).toBe('MISSING_CREDENTIAL')
    expect(failure.message).toContain('MIMO_API_KEY')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
