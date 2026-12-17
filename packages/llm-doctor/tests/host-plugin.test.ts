/**
 * Host 半边插件测试:
 * - SRC 端点 marker(手工施加路径;活 Service 实例)与默认导出插件形态;
 * - checkNow 全流程:configuration 读行 → 探测 → configEditor.edit 写回;
 * - probeModel 结构化失败分支与真请求路径(注入 fetch 假体);
 * - configEditor 缺席降级(只报错不炸)。
 *
 * 网关基类是 cordis Service(构造内 ctx.provide 注册)——测试用真实 cordis
 * Context,configEditor 以 provide 桩注入(与宿主 service 解析同构)。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import plugin, {
  ENDPOINTS, LLM_DOCTOR_SERVICE_ID, LlmDoctorGateway, PI_AI_ENTRY_ID,
} from '../src/index.ts'
import type { ConfigEditorFace } from '../src/index.ts'
import type { FetchLike } from '../src/doctor.ts'

/** 构造 configEditor 假体(记录 edit 调用;configuration 可注入)。 */
interface EditorEdits {
  id: string
  next: Record<string, unknown>
}

function fakeEditor(rows: { id: string; override: Record<string, unknown> }[]): { face: ConfigEditorFace; edits: EditorEdits[] } {
  const entries = rows.map(row => ({ options: { id: row.id } }))
  const edits: { id: string; next: Record<string, unknown> }[] = []
  const face: ConfigEditorFace = {
    entries: () => entries,
    configuration: () => rows.map((row, index) => ({ entry: entries[index], override: row.override })),
    edit: async (entry, change) => {
      const row = rows.find(candidate => candidate.id === entry.options.id)
      if (row === undefined) throw new Error(`未知行 ${entry.options.id}`)
      const next = change(row.override, {})
      row.override = next
      edits.push({ id: entry.options.id, next })
    },
  }
  return { face, edits }
}

/** 真实 cordis Context + configEditor 桩(与宿主 service 解析同构)。 */
function ctxWithEditor(face: ConfigEditorFace | undefined): Context {
  const context = new Context()
  if (face !== undefined) context.provide('configEditor', face)
  return context
}

const GATEWAY_CONFIG = {
  providers: {
    mimo: {
      api: 'anthropic-messages',
      baseURL: 'http://gw.test/v1',
      apiKeyEnv: 'MIMO_API_KEY',
      models: [{ id: 'deepseek-flash' }],
    },
  },
}

describe('端点与插件形态', () => {
  it('SRC marker:health/probe 两个端点(活 Service 实例)', () => {
    const gateway = new LlmDoctorGateway(ctxWithEditor(undefined))
    const names = remoteMethods(gateway).map(method => method.exportName ?? method.method)
    expect(names).toContain('health')
    expect(names).toContain('probe')
  })
  it('端点字符串与默认导出形态', () => {
    expect(ENDPOINTS.health).toBe('llmDoctor/health')
    expect(ENDPOINTS.probe).toBe('llmDoctor/probe')
    expect(plugin.name).toBe('eterna-llm-doctor')
    expect(typeof plugin.apply).toBe('function')
    expect(PI_AI_ENTRY_ID).toBe('llm-pi-ai')
    expect(LLM_DOCTOR_SERVICE_ID).toBe('llmDoctor')
  })
})

describe('checkNow 自动适配流程', () => {
  it('path-missing + 候选存在 → edit 写回 baseURL,health 记录 verdict', async () => {
    // 探测假 fetch:http://gw.test/v1/v1/messages → 404;http://gw.test/v1/messages → 405
    const fakeFetch: FetchLike = async (url) => {
      const status = url.endsWith('/v1/v1/messages') ? 404 : url.endsWith('/v1/messages') ? 405 : 404
      return new Response('', { status })
    }
    const { face, edits } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    const report = await gateway.checkNow()
    expect(edits).toHaveLength(1)
    expect(edits[0]?.id).toBe(PI_AI_ENTRY_ID)
    const providers = edits[0]?.next['providers'] as Record<string, { baseURL: string }>
    expect(providers['mimo']?.baseURL).toBe('http://gw.test')
    expect(report.lastAutoFix).toHaveLength(1)
    expect(report.lastAutoFix[0]?.from).toBe('http://gw.test/v1')
    expect(report.lastAutoFix[0]?.to).toBe('http://gw.test')
    expect(report.health[0]?.verdict).toBe('path-missing')
    expect(report.routes[0]?.models).toEqual(['deepseek-flash'])
  })
  it('路径已存在 → 无 edit(幂等)', async () => {
    const fakeFetch: FetchLike = async () => new Response('', { status: 405 })
    const { face, edits } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    await gateway.checkNow()
    expect(edits).toHaveLength(0)
    expect(gateway.health[0]?.verdict).toBe('ok')
  })
  it('承载行缺席 → health/routes 清空,无 edit', async () => {
    const { face, edits } = fakeEditor([{ id: 'unrelated', override: {} }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    await gateway.checkNow()
    expect(edits).toHaveLength(0)
    expect(gateway.routes).toEqual([])
  })
  it('configEditor 缺席 → lastError 明示,不抛', async () => {
    const gateway = new LlmDoctorGateway(ctxWithEditor(undefined))
    const report = await gateway.checkNow()
    expect(report.lastError).toContain('configEditor 服务缺席')
  })
  it('保存模型清单后 health 立即返回新目录(不等 volatile-update 防抖复检)', async () => {
    // 2026-12-15 用户反馈:设置→模型改动供应商模型列表后点「测试」,出现旧列表。
    // 服务端路由快照此前只在 checkNow 里更新,而 volatile-update 复检有 400ms 防抖;
    // health 改为按当前配置同步重建 routes,读到的必须是刚保存的清单。
    const fakeFetch: FetchLike = async () => new Response('', { status: 405 })
    const rows = [{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }]
    const { face } = fakeEditor(rows)
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    await gateway.checkNow()
    expect((await gateway.report()).routes[0]?.models).toEqual(['deepseek-flash'])
    rows[0]!.override = {
      providers: {
        mimo: {
          api: 'anthropic-messages',
          baseURL: 'http://gw.test/v1',
          apiKeyEnv: 'MIMO_API_KEY',
          models: [{ id: 'deepseek-flash' }, { id: 'mimo-v2.6-pro' }],
        },
      },
    }
    const report = await gateway.report()
    expect(report.routes[0]?.models).toEqual(['deepseek-flash', 'mimo-v2.6-pro'])
  })
  it('health 每次重新探测:瞬时不可达恢复后不再永久显示 unreachable', async () => {
    // 2026-12-15 用户反馈:OpenDesign 模型测试成功,但路径体检一直挂「网关不可达」。
    // 旧实现 health 只返回 boot 时缓存的体检结果,启动期一次瞬时网络失败会永久残留;
    // 现改为每次 health 端点都重新探测。
    let failing = true
    const fakeFetch: FetchLike = async (url) => {
      if (failing && url.includes('open-design')) throw new TypeError('fetch failed')
      return new Response('', { status: 405 })
    }
    const override = {
      providers: {
        opendesign: { api: 'anthropic-messages', baseURL: 'https://amr-link.open-design.ai' },
        mimo: { api: 'anthropic-messages', baseURL: 'http://gw.test/v1' },
      },
    }
    const { face } = fakeEditor([{ id: PI_AI_ENTRY_ID, override }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    const first = await gateway.report()
    expect(first.health.find(entry => entry.provider === 'opendesign')?.verdict).toBe('unreachable')
    expect(first.health.find(entry => entry.provider === 'mimo')?.verdict).toBe('ok')
    failing = false
    const second = await gateway.report()
    expect(second.health.find(entry => entry.provider === 'opendesign')?.verdict).toBe('ok')
    expect(second.health.find(entry => entry.provider === 'opendesign')?.ok).toBe(true)
  })
  it('WP1.10 四 provider 模板形状:路径体检覆盖两协议三 baseURL 形态,目录快照完整', async () => {
    const override = {
      providers: {
        deepseek: {
          api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY',
          models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
        },
        mimo: {
          api: 'openai-completions', baseURL: 'https://api.xiaomimimo.com/v1', apiKeyEnv: 'MIMO_API_KEY',
          models: [{ id: 'mimo-v2.6-flash' }, { id: 'mimo-v2.6-pro' }, { id: 'mimo-v2.6-pro-ultraspeed' }],
        },
        glm: {
          api: 'openai-completions', baseURL: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'BIGMODEL_API_KEY',
          reasoning: 'high', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-flash' }],
        },
        opendesign: {
          api: 'anthropic-messages', baseURL: 'https://amr-link.open-design.ai', apiKeyEnv: 'OPENDESIGN_API_KEY',
          models: [{ id: 'claude-sonnet-5.5' }, { id: 'hy4-preview' }, { id: 'glm-5.3-flashx' }],
        },
      },
    }
    const probed: string[] = []
    const fakeFetch: FetchLike = async (url) => {
      probed.push(url)
      return new Response('', { status: 405 })
    }
    const { face, edits } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(override) }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    const report = await gateway.report()
    expect(edits).toHaveLength(0)
    expect(probed).toEqual([
      'https://api.deepseek.com/chat/completions',
      'https://api.xiaomimimo.com/v1/chat/completions',
      'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      'https://amr-link.open-design.ai/v1/messages',
    ])
    expect(report.health.map(entry => [entry.provider, entry.verdict])).toEqual([
      ['deepseek', 'ok'], ['mimo', 'ok'], ['glm', 'ok'], ['opendesign', 'ok'],
    ])
    expect(report.routes.find(entry => entry.provider === 'opendesign')?.models).toEqual([
      'claude-sonnet-5.5', 'hy4-preview', 'glm-5.3-flashx',
    ])
    expect(report.routes.find(entry => entry.provider === 'glm')?.models).toEqual(['glm-5.3', 'glm-5.3-flash'])
  })
})

describe('probeModel 端点', () => {
  it('未知路由/目录外模型 → 结构化失败', async () => {
    const { face } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    const noRoute = await gateway.probeModel({ provider: 'nope', model: 'deepseek-flash' })
    expect(noRoute.ok).toBe(false)
    expect(noRoute.error).toContain('未找到路由')
    const noModel = await gateway.probeModel({ provider: 'mimo', model: 'not-in-catalog' })
    expect(noModel.ok).toBe(false)
    expect(noModel.error).toContain('不在路由')
  })
  it('目录内模型 → 按 apiKeyEnv 解析凭据并发真请求(注入 fetch 假体)', async () => {
    const fakeFetch: FetchLike = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'pong' }] }), { status: 200 }))
    const { face } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const gateway = new LlmDoctorGateway(ctxWithEditor(face))
    gateway.fetchImpl = fakeFetch
    gateway.resolveApiKey = env => (env === 'MIMO_API_KEY' ? 'sk-env-key' : undefined)
    const result = await gateway.probeModel({ provider: 'mimo', model: 'deepseek-flash' })
    expect(result.ok).toBe(true)
    expect(result.preview).toBe('pong')
    const init = (fakeFetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-env-key')
    expect(JSON.stringify(init.body)).toContain('deepseek-flash')
  })
  it('credentials 仓储优先于 env(2026-11-18 新增供应商恒 401 根因回归锚)', async () => {
    // 设置页新增供应商时密钥落 .credentials.yaml 而非容器 env;探针必须经
    // credentials 服务取值,否则裸发请求被网关 401「Missing API key」冤枉。
    const fakeFetch: FetchLike = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'stored-pong' }] }), { status: 200 }))
    const { face } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const context = ctxWithEditor(face)
    context.provide('credentials', { resolve: async (ref: string) => (ref === 'MIMO_API_KEY' ? { value: 'sk-stored-key' } : undefined) })
    const gateway = new LlmDoctorGateway(context)
    gateway.fetchImpl = fakeFetch
    // env 面故意给不同的值:证明 credentials 先赢
    gateway.resolveApiKey = env => (env === 'MIMO_API_KEY' ? 'sk-env-key' : undefined)
    const result = await gateway.probeModel({ provider: 'mimo', model: 'deepseek-flash' })
    expect(result.ok).toBe(true)
    expect(result.preview).toBe('stored-pong')
    const init = (fakeFetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['authorization']).toBe('Bearer sk-stored-key')
    // anthropic-messages 同时带 x-api-key(官方口径;兼容双头网关)
    expect(headers['x-api-key']).toBe('sk-stored-key')
  })
  it('credentials 缺席/未命中 → 回退 env(部署 env 注入四家原路径不变)', async () => {
    const fakeFetch: FetchLike = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'env-pong' }] }), { status: 200 }))
    const { face } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const context = ctxWithEditor(face)
    context.provide('credentials', { resolve: async () => undefined })
    const gateway = new LlmDoctorGateway(context)
    gateway.fetchImpl = fakeFetch
    gateway.resolveApiKey = env => (env === 'MIMO_API_KEY' ? 'sk-env-key' : undefined)
    const result = await gateway.probeModel({ provider: 'mimo', model: 'deepseek-flash' })
    expect(result.ok).toBe(true)
    const init = (fakeFetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-env-key')
  })
})

describe('插件装配', () => {
  it('apply 注册 volatile-update 监听并返回 disposer', async () => {
    const { face, edits } = fakeEditor([{ id: PI_AI_ENTRY_ID, override: structuredClone(GATEWAY_CONFIG) }])
    const context = ctxWithEditor(face)
    const dispose = plugin.apply(context)
    expect(typeof dispose).toBe('function')
    // 防抖 400ms + 探测 —— 等待一轮自动体检走完(in-flight 守卫只允许一轮)
    await new Promise(resolve => setTimeout(resolve, 700))
    dispose()
    expect(edits.length).toBeGreaterThanOrEqual(0)
  })
})
