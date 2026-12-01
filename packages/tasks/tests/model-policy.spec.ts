/**
 * 60 号 WP4/WP5 门禁:WorkerProfile 注册表 + 账号模型策略。
 *
 * 对应 60 号 §6(工作类型与能力)、§7(账号模型策略)、§8.3(fallback 语义)。
 * 每条都钉住一个「此前没有落点」的能力事实,并同时断言旧形态不可表达的方向。
 */
import { describe, expect, it } from 'vitest'
import {
  AUTO_REASONING, ModelPolicyDocumentSchema, WorkerProfileRegistry, capabilityCatalog, checkModelCapability,
  emptyModelPolicy, modelResolutionMessage, resolveModelRole, workerAcceptMessage,
  type ModelCapabilities, type ModelCatalogPort, type ModelChoice, type ModelPolicyDocument,
} from '../src/index.ts'

describe('WorkerProfileRegistry:workType 是受控枚举(60 号 §6)', () => {
  const registry = new WorkerProfileRegistry()

  it('六种工作类型齐备且按稳定序列出(simple/code/research/reviewer/image/video)', () => {
    expect(registry.list().map(profile => profile.id))
      .toEqual(['simple', 'code', 'research', 'reviewer', 'image', 'video'])
  })

  it('未知 workType 被拒(不接受自由文本;旧形态只有单一 worker 概念)', () => {
    const result = registry.validateAccept('imagegen', undefined)
    expect(result).toEqual({ ok: false, reason: 'unknownWorkType', workType: 'imagegen' })
    expect(workerAcceptMessage(result as never)).toContain('未知工作类型')
  })

  it('媒体类不接受 effort(纯图片/视频请求没有 effort 语义)', () => {
    for (const workType of ['image', 'video']) {
      expect(registry.validateAccept(workType, 'complex')).toEqual({ ok: false, reason: 'effortNotAccepted', workType, effort: 'complex' })
      expect(registry.validateAccept(workType, undefined)).toMatchObject({ ok: true })
    }
  })

  it('code/research 必须显式给 effort;simple/reviewer 可省略', () => {
    for (const workType of ['code', 'research']) {
      expect(registry.validateAccept(workType, undefined)).toEqual({ ok: false, reason: 'effortRequired', workType })
      for (const effort of ['simple', 'compare', 'complex']) expect(registry.validateAccept(workType, effort)).toMatchObject({ ok: true })
      expect(registry.validateAccept(workType, 'extreme')).toEqual({ ok: false, reason: 'effortNotAccepted', workType, effort: 'extreme' })
    }
    expect(registry.validateAccept('simple', undefined)).toMatchObject({ ok: true })
    expect(registry.validateAccept('reviewer', undefined)).toMatchObject({ ok: true })
  })

  it('simple 只接受 simple 档(不接受 compare/complex)', () => {
    expect(registry.validateAccept('simple', 'compare')).toEqual({ ok: false, reason: 'effortNotAccepted', workType: 'simple', effort: 'compare' })
  })

  it('档案承载 preset/工具边界/交付物/子代理策略(平台资产,非账号可改)', () => {
    const reviewer = registry.get('reviewer')
    expect(reviewer).toMatchObject({ toolPolicy: 'read-only', deliverable: 'review', subagentPolicy: 'none' })
    const image = registry.get('image')
    expect(image).toMatchObject({ presetId: 'eterna-image-gen', deliverable: 'image', subagentPolicy: 'none' })
    const code = registry.get('code')
    expect(code).toMatchObject({ subagentPolicy: 'reviewer-and-media', toolPolicy: 'code' })
    // code/research 共用基础 preset(60 号 §6.2:不复制全量 YAML)。
    expect(registry.get('code')?.presetId).toBe(registry.get('research')?.presetId)
  })

  it('装配期 fail-closed:缺工作类型的声明直接抛错,不带病上岗', () => {
    expect(() => new WorkerProfileRegistry(new WorkerProfileRegistry().list().filter(profile => profile.id !== 'video')))
      .toThrow('WorkerProfile 缺工作类型:video')
  })

  it('重复 profile 声明同样拒(声明段自相矛盾)', () => {
    const list = new WorkerProfileRegistry().list()
    expect(() => new WorkerProfileRegistry([...list, list[0]!])).toThrow('WorkerProfile 重复:simple')
  })

  it('能力目录不含 preset 名与工具白名单(主 agent 不能自造能力,§6.3)', () => {
    const catalog = capabilityCatalog(registry)
    expect(catalog).toHaveLength(6)
    for (const entry of catalog) {
      expect(Object.keys(entry).sort()).toEqual(['acceptedEfforts', 'deliverable', 'subagents', 'workType'])
    }
    expect(JSON.stringify(catalog)).not.toContain('eterna-')
  })
})

/** 目录桩:按 (provider, model) 给能力声明。 */
const catalog = (map: Record<string, Partial<ModelCapabilities>>): ModelCatalogPort => ({
  capabilitiesOf: (provider, model) => {
    const entry = map[`${provider}/${model}`]
    return entry === undefined ? undefined : { provider, model, enabled: true, ...entry }
  },
})

const choice = (provider: string, model: string, reasoningEffort?: string): ModelChoice =>
  ({ provider, model, ...reasoningEffort !== undefined ? { reasoningEffort } : {} })

/** 取通过校验的警告列表(ok 时才有 warnings;失败即断言失败)。 */
const warningsOf = (verdict: ReturnType<typeof checkModelCapability>): string => {
  expect(verdict.ok).toBe(true)
  if (!verdict.ok) throw new Error(`预期通过,实际被拒:${verdict.reason}`)
  return verdict.warnings.join()
}

describe('checkModelCapability:能力校验分层(60 号 §7.3)', () => {
  const textModel = catalog({ 'p/a': { outputModality: 'text', toolCalling: true, structuredOutput: true } })

  it('目录里没有的模型直接拒(选不到就不该保存)', () => {
    expect(checkModelCapability('simple', choice('p', 'ghost'), textModel)).toMatchObject({ ok: false })
  })

  it('停用模型拒', () => {
    const disabled = catalog({ 'p/a': { enabled: false, outputModality: 'text' } })
    expect(checkModelCapability('simple', choice('p', 'a'), disabled)).toEqual({ ok: false, reason: '模型 p/a 已停用' })
  })

  it('模态不符拒:图片角色不能选文本模型', () => {
    expect(checkModelCapability('image', choice('p', 'a'), textModel)).toMatchObject({ ok: false,
      reason: '模型 p/a 的输出模态是 text,image 角色需要 image' })
  })

  it('模态未知:媒体角色拒(不可选),文本角色保留并警告(§7.3 第 4 条)', () => {
    const unknown = catalog({ 'p/b': { toolCalling: true } })
    expect(checkModelCapability('video', choice('p', 'b'), unknown)).toMatchObject({ ok: false })
    expect(warningsOf(checkModelCapability('simple', choice('p', 'b'), unknown))).toContain('输出模态未声明')
  })

  it('明确不支持工具调用:需要工具的角色拒;未知则只警告', () => {
    const noTools = catalog({ 'p/c': { outputModality: 'text', toolCalling: false } })
    expect(checkModelCapability('code', choice('p', 'c'), noTools)).toEqual({ ok: false,
      reason: '模型 p/c 不支持工具调用,code 角色需要' })
    const unknownTools = catalog({ 'p/d': { outputModality: 'text' } })
    expect(warningsOf(checkModelCapability('simple', choice('p', 'd'), unknownTools))).toContain('工具调用能力未声明')
  })

  it('orchestrator 额外要求结构化输出', () => {
    const noStructured = catalog({ 'p/e': { outputModality: 'text', toolCalling: true, structuredOutput: false } })
    expect(checkModelCapability('orchestrator', choice('p', 'e'), noStructured)).toMatchObject({ ok: false })
  })

  it('固定推理档位必须在目录声明里;auto 不作校验(交 thinking-auto)', () => {
    const withEfforts = catalog({ 'p/f': { outputModality: 'text', toolCalling: true, reasoningEfforts: ['low', 'high'] } })
    expect(checkModelCapability('code', choice('p', 'f', 'high'), withEfforts)).toMatchObject({ ok: true })
    expect(checkModelCapability('code', choice('p', 'f', 'extreme'), withEfforts)).toEqual({ ok: false,
      reason: '模型 p/f 不支持推理档位「extreme」;可用:low, high' })
    expect(checkModelCapability('code', choice('p', 'f', AUTO_REASONING), withEfforts)).toMatchObject({ ok: true })
  })
})

/** 一份最小可用策略:文本角色都可解析。 */
const policyWith = (patch: Partial<ModelPolicyDocument>): ModelPolicyDocument =>
  ModelPolicyDocumentSchema.parse({ ...emptyModelPolicy(), ...patch })

describe('resolveModelRole:解析语义(60 号 §7.2 / §8.3)', () => {
  const textCatalog = catalog({
    'p/strong': { outputModality: 'text', toolCalling: true, structuredOutput: true },
    'p/cheap': { outputModality: 'text', toolCalling: true },
    'p/long': { outputModality: 'text', toolCalling: true, contextWindow: 200_000 },
    'q/other': { outputModality: 'text', toolCalling: true, structuredOutput: true },
    'm/img': { outputModality: 'image' },
  })

  it('未配置:报 unconfigured 并给可行动提示,不猜模型(§7.2 规则 4)', () => {
    const result = resolveModelRole(emptyModelPolicy(), 'simple', { catalog: textCatalog })
    expect(result).toEqual({ ok: false, reason: 'unconfigured', role: 'simple' })
    expect(modelResolutionMessage(result as never)).toContain('请先在设置')
  })

  it('primary 可用时选中它,fallback 顺序原样保留', () => {
    const doc = policyWith({ simple: { primary: choice('p', 'cheap'), fallbacks: [choice('p', 'strong'), choice('q', 'other')] } })
    const result = resolveModelRole(doc, 'simple', { catalog: textCatalog })
    expect(result).toMatchObject({ ok: true, resolved: { primary: { provider: 'p', model: 'cheap' },
      fallbacks: [{ provider: 'p', model: 'strong' }, { provider: 'q', model: 'other' }], policyRevision: 0 } })
  })

  it('primary 停用 → 按顺序落到第一个可用 fallback,并留选择理由', () => {
    const doc = policyWith({ simple: { primary: choice('p', 'ghost'), fallbacks: [choice('p', 'cheap')] } })
    const result = resolveModelRole(doc, 'simple', { catalog: textCatalog })
    expect(result).toMatchObject({ ok: true, resolved: { primary: { provider: 'p', model: 'cheap' } } })
  })

  it('全部不可用 → unavailable 并列出每个候选的原因(不静默降级,§13)', () => {
    const doc = policyWith({ simple: { primary: choice('p', 'ghost'), fallbacks: [] } })
    const result = resolveModelRole(doc, 'simple', { catalog: textCatalog })
    expect(result).toMatchObject({ ok: false, reason: 'unavailable', role: 'simple' })
    expect((result as { detail: string }).detail).toContain('不在模型目录中')
  })

  it('code 的三档覆盖:命中档位优先,缺档回默认(§7.2 规则 2)', () => {
    const doc = policyWith({ code: { primary: choice('p', 'cheap'), fallbacks: [],
      byEffort: { complex: { primary: choice('p', 'strong'), fallbacks: [] } } } })
    expect(resolveModelRole(doc, 'code', { effort: 'complex', catalog: textCatalog }))
      .toMatchObject({ ok: true, resolved: { primary: { model: 'strong' }, effort: 'complex' } })
    expect(resolveModelRole(doc, 'code', { effort: 'simple', catalog: textCatalog }))
      .toMatchObject({ ok: true, resolved: { primary: { model: 'cheap' } } })
  })

  it('research 长上下文模型:按档位解析出长上下文 primary', () => {
    const doc = policyWith({ research: { primary: choice('p', 'cheap'), fallbacks: [],
      byEffort: { compare: { primary: choice('p', 'long'), fallbacks: [] } } } })
    const result = resolveModelRole(doc, 'research', { effort: 'compare', catalog: textCatalog })
    expect(result).toMatchObject({ ok: true, resolved: { primary: { model: 'long' } } })
  })

  it('reviewer provider diversity:执行者 provider 的 primary 与同源 fallback 都被排除(§8.3)', () => {
    const doc = policyWith({ reviewer: { primary: choice('p', 'strong'), fallbacks: [choice('p', 'cheap'), choice('q', 'other')],
      requireDifferentProvider: true } })
    const result = resolveModelRole(doc, 'reviewer', { executorProvider: 'p', catalog: textCatalog })
    expect(result).toMatchObject({ ok: true, resolved: { primary: { provider: 'q', model: 'other' } } })
    expect((result as { resolved: { selectionReason: string } }).resolved.selectionReason).toContain('已排除与执行者同 provider')
  })

  it('reviewer 未开 diversity 时不排除(约束是账号显式开关)', () => {
    const doc = policyWith({ reviewer: { primary: choice('p', 'strong'), fallbacks: [], requireDifferentProvider: false } })
    expect(resolveModelRole(doc, 'reviewer', { executorProvider: 'p', catalog: textCatalog }))
      .toMatchObject({ ok: true, resolved: { primary: { provider: 'p' } } })
  })

  it('diversity 过滤后无候选 → unavailable(不偷偷用回同 provider)', () => {
    const doc = policyWith({ reviewer: { primary: choice('p', 'strong'), fallbacks: [choice('p', 'cheap')],
      requireDifferentProvider: true } })
    const result = resolveModelRole(doc, 'reviewer', { executorProvider: 'p', catalog: textCatalog })
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' })
  })

  it('媒体角色:解析到图片模型并保留 preference 语义(首版不重排,顺序=账号显式顺序)', () => {
    const doc = policyWith({ image: { primary: choice('m', 'img'), fallbacks: [], preference: 'quality' } })
    expect(resolveModelRole(doc, 'image', { catalog: textCatalog }))
      .toMatchObject({ ok: true, resolved: { primary: { provider: 'm', model: 'img' } } })
  })

  it('媒体角色选到文本模型 → unavailable(能力校验在解析期生效)', () => {
    const doc = policyWith({ video: { primary: choice('p', 'strong'), fallbacks: [], preference: 'balanced' } })
    expect(resolveModelRole(doc, 'video', { catalog: textCatalog })).toMatchObject({ ok: false, reason: 'unavailable' })
  })

  it('policyRevision 随文档进入解析结果(热改留痕用)', () => {
    const doc = { ...emptyModelPolicy(), revision: 7, simple: { primary: choice('p', 'cheap'), fallbacks: [] } }
    expect(resolveModelRole(doc, 'simple', { catalog: textCatalog }))
      .toMatchObject({ ok: true, resolved: { policyRevision: 7 } })
  })
})

describe('ModelPolicyDocumentSchema:文档边界(60 号 §7.2)', () => {
  it('空策略可被 schema 接受且 revision=0', () => {
    const doc = ModelPolicyDocumentSchema.parse(emptyModelPolicy())
    expect(doc.revision).toBe(0)
    expect(doc.reviewer.requireDifferentProvider).toBe(false)
  })

  it('未知键被拒(strict,防客户端写入拼错字段)', () => {
    expect(() => ModelPolicyDocumentSchema.parse({ ...emptyModelPolicy(), extra: 1 })).toThrow()
  })

  it('schemaVersion 只接受 1(迁移锚点)', () => {
    expect(() => ModelPolicyDocumentSchema.parse({ ...emptyModelPolicy(), schemaVersion: 2 })).toThrow()
  })

  it('fallback 数量有上限(防止配置无限膨胀)', () => {
    const many = Array.from({ length: 6 }, () => choice('p', 'cheap'))
    expect(() => ModelPolicyDocumentSchema.parse({ ...emptyModelPolicy(),
      simple: { primary: null, fallbacks: many } })).toThrow()
  })

  it('媒体 preference 只接受四个值', () => {
    expect(() => ModelPolicyDocumentSchema.parse({ ...emptyModelPolicy(),
      image: { primary: null, fallbacks: [], preference: 'cheapest' } })).toThrow()
  })
})
