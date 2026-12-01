/**
 * 60 号 WP5 门禁:accept 的工作类型/effort 接受面 + Execution 模型快照与 launch 契约。
 *
 * 对应 60 号 §8.1(accept work_type/effort)、§8.2(Execution 扩展与 WorkerLaunchSpec)、
 * §8.3(快照留痕与不悄悄换模)、§13(模型不可用时给可行动错误)。
 *
 * 每条都钉住「此前没有落点」的事实,并同时断言旧形态不被误伤的方向(workType 缺席的
 * 存量调用必须原样工作——60 号 §14 的迁移起点)。
 */
import { describe, expect, it } from 'vitest'
import {
  EFFORT_REQUIRED_TYPES, WORK_TYPE_EFFORTS, WORK_TYPE_VALUES, capabilitySection, emptyModelPolicy,
  executionModelSnapshot, isWorkType, resolveExecutionModel, workerAcceptMessage, workTypeAcceptProblem,
  WorkerProfileRegistry, type ModelCatalogPort, type ModelChoice,
} from '../src/index.ts'

describe('workType 受控枚举与 effort 接受面(60 号 §8.1)', () => {
  it('六种工作类型齐备,且序列与注册表一致(同一真值)', () => {
    expect(WORK_TYPE_VALUES).toEqual(['simple', 'code', 'research', 'reviewer', 'image', 'video'])
    expect(new WorkerProfileRegistry().list().map(profile => profile.id)).toEqual([...WORK_TYPE_VALUES])
  })

  it('isWorkType 只认枚举成员(拒绝自由文本与近义词)', () => {
    for (const value of WORK_TYPE_VALUES) expect(isWorkType(value)).toBe(true)
    for (const value of ['imagegen', 'CODE', 'code ', '', undefined, null, 1, {}]) expect(isWorkType(value)).toBe(false)
  })

  it('注册表的 acceptedEfforts 从内核接受表派生(两边不漂移)', () => {
    for (const profile of new WorkerProfileRegistry().list()) {
      expect([...profile.acceptedEfforts]).toEqual([...WORK_TYPE_EFFORTS[profile.id]])
    }
  })

  it('workType 缺席 = 不做矩阵校验:存量 accept 不因新枚举整批失败(§14 迁移起点)', () => {
    // 未升级的调用面仍按 effort 档位工作(旧形态无法表达工作类型)。
    expect(workTypeAcceptProblem(undefined, 'complex')).toBeUndefined()
    expect(workTypeAcceptProblem(undefined, undefined)).toBeUndefined()
  })

  it('显式 workType 时按接受表校验:未知类型、媒体带档、code/research 缺档都拒', () => {
    expect(workTypeAcceptProblem('bolt-on', undefined)).toBe('unknownWorkType')
    for (const media of ['image', 'video'] as const) {
      expect(workTypeAcceptProblem(media, 'simple')).toBe('effortNotAccepted')
      expect(workTypeAcceptProblem(media, undefined)).toBeUndefined()
    }
    for (const type of EFFORT_REQUIRED_TYPES) {
      expect(workTypeAcceptProblem(type, undefined)).toBe('effortRequired')
      for (const effort of ['simple', 'compare', 'complex'] as const) expect(workTypeAcceptProblem(type, effort)).toBeUndefined()
    }
    // simple/reviewer 可省略 effort,但只接受 simple 档(不接受 compare/complex)。
    expect(workTypeAcceptProblem('simple', undefined)).toBeUndefined()
    expect(workTypeAcceptProblem('simple', 'compare')).toBe('effortNotAccepted')
    expect(workTypeAcceptProblem('reviewer', 'complex')).toBe('effortNotAccepted')
  })

  it('注册表 validateAccept 与内核规则同答(工具面不各写一套)', () => {
    const registry = new WorkerProfileRegistry()
    for (const type of WORK_TYPE_VALUES) {
      for (const effort of [undefined, 'simple', 'compare', 'complex', 'extreme']) {
        const problem = workTypeAcceptProblem(type, effort)
        const accepted = registry.validateAccept(type, effort)
        expect(accepted.ok).toBe(problem === undefined)
        if (!accepted.ok && problem !== undefined) {
          // 失败原因也同源(unknownWorkType 只在类型本身非法时出现)。
          expect(accepted.reason).toBe(problem)
        }
      }
    }
  })

  it('失败提示是中文可行动文案(交回 orchestrator 改正)', () => {
    for (const type of ['image', 'code'] as const) {
      const failure = new WorkerProfileRegistry().validateAccept(type, type === 'image' ? 'simple' : undefined)
      expect(failure.ok).toBe(false)
      if (!failure.ok) expect(workerAcceptMessage(failure)).toMatch(/effort/)
    }
  })
})

describe('Execution 模型快照与 launch 规格(60 号 §8.2)', () => {
  const catalog: ModelCatalogPort = {
    capabilitiesOf: (provider, model) => ({ provider, model, enabled: true, outputModality: 'text', toolCalling: true }),
  }
  const policy = {
    ...emptyModelPolicy(), revision: 3,
    code: { primary: { provider: 'p', model: 'coder' }, fallbacks: [], byEffort: {} },
  }

  it('解析结果冻成快照:workType/effort/policyRevision/primary/fallbacks/selectedAt 齐备', () => {
    const resolved = resolveExecutionModel(policy, 'code', 'complex', { catalog, selectedAt: '2026-12-01T00:00:00.000Z' })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    // 逐字段钉住(不用 expect.any:它会掩盖 selectedAt 未传入这类缺陷)。
    expect(resolved.snapshot.workType).toBe('code')
    expect(resolved.snapshot.effort).toBe('complex')
    expect(resolved.snapshot.policyRevision).toBe(3)
    expect(resolved.snapshot.primary).toEqual({ provider: 'p', model: 'coder' })
    expect(resolved.snapshot.fallbacks).toEqual([])
    expect(resolved.snapshot.selectionReason.length).toBeGreaterThan(0)
    expect(resolved.snapshot.selectedAt).toBe('2026-12-01T00:00:00.000Z')
  })

  it('快照的 effort 只在三档内落库(策略文档的任意字符串不会成为 Execution 档位)', () => {
    const resolved = resolveExecutionModel(policy, 'code', 'extreme', { catalog, selectedAt: '2026-12-01T00:00:00.000Z' })
    // extreme 不是合法档位:解析仍按 code 默认策略走,但快照不得把 extreme 记成 effort。
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.snapshot.effort).toBeUndefined()
  })

  it('未配置角色 → 可行动错误,不猜模型(§13)', () => {
    const resolved = resolveExecutionModel(emptyModelPolicy(), 'simple', undefined, { catalog, selectedAt: '2026-12-01T00:00:00.000Z' })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.message).toContain('请先在设置')
  })

  it('模型全部不可用 → 错误带原因明细(不静默降级到部署默认)', () => {
    // 目录里没有 ghost:解析必须报 unavailable 并点名原因,不能落到别的模型。
    const strict: ModelCatalogPort = {
      capabilitiesOf: (provider, model) => model === 'coder'
        ? { provider, model, enabled: true, outputModality: 'text', toolCalling: true }
        : undefined,
    }
    const ghost = { ...emptyModelPolicy(), simple: { primary: { provider: 'p', model: 'ghost' } as ModelChoice, fallbacks: [] } }
    const resolved = resolveExecutionModel(ghost, 'simple', undefined, { catalog: strict, selectedAt: '2026-12-01T00:00:00.000Z' })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.message).toContain('不在模型目录中')
  })

  it('快照与策略文档解耦:后续热改不改变已冻结的值', () => {
    const resolved = resolveExecutionModel(policy, 'code', 'simple', { catalog, selectedAt: '2026-12-01T00:00:00.000Z' })
    if (!resolved.ok) throw new Error('应解析成功')
    const frozen = resolved.snapshot
    const hot = { ...policy, revision: 9, code: { primary: { provider: 'p', model: 'other' }, fallbacks: [], byEffort: {} } }
    const after = resolveExecutionModel(hot, 'code', 'simple', { catalog, selectedAt: '2026-12-02T00:00:00.000Z' })
    if (!after.ok) throw new Error('应解析成功')
    // 旧快照原样(旧工单重启/resume 读自己的值),新快照才是新策略。
    expect(frozen.primary).toEqual({ provider: 'p', model: 'coder' })
    expect(frozen.policyRevision).toBe(3)
    expect(after.snapshot.primary).toEqual({ provider: 'p', model: 'other' })
    expect(after.snapshot.policyRevision).toBe(9)
  })

  it('executionModelSnapshot 不丢 reasoningEffort(auto 原样保留交 thinking-auto)', () => {
    const resolved = resolveExecutionModel({ ...emptyModelPolicy(),
      simple: { primary: { provider: 'p', model: 'm', reasoningEffort: 'auto' }, fallbacks: [] } }, 'simple', undefined,
    { catalog, selectedAt: '2026-12-01T00:00:00.000Z' })
    if (!resolved.ok) throw new Error('应解析成功')
    expect(executionModelSnapshot(Object.assign({ role: 'simple' as const },
      { ...resolved.snapshot, primary: resolved.snapshot.primary, fallbacks: [] }), '2026-12-01T00:00:00.000Z').primary)
      .toMatchObject({ reasoningEffort: 'auto' })
  })
})

describe('capabilitySection:工作类型能力段(60 号 §6.3)', () => {
  it('每种工作类型都有中文能力说明,媒体类明说不接受 effort', () => {
    const registry = new WorkerProfileRegistry()
    for (const type of WORK_TYPE_VALUES) {
      const text = capabilitySection(registry.get(type))
      expect(text).toBeTypeOf('string')
      expect(text).toContain(type)
      if (type === 'image' || type === 'video') expect(text).toContain('不接受 effort')
    }
  })

  it('未知档案返回 undefined(调用方按「不需要此段」处理)', () => {
    expect(capabilitySection(undefined)).toBeUndefined()
  })

  it('能力段不含 preset 名(会话创建已带 preset,段文本只讲能力)', () => {
    for (const type of WORK_TYPE_VALUES) {
      expect(capabilitySection(new WorkerProfileRegistry().get(type))).not.toContain('eterna-')
    }
  })
})

describe('workType 与 WorkType 类型面对齐(编译期契约的运行期校验)', () => {
  it('每个枚举成员在能力档案里都有非空说明', () => {
    for (const type of WORK_TYPE_VALUES) {
      expect(capabilitySection(new WorkerProfileRegistry().get(type))?.length ?? 0).toBeGreaterThan(20)
    }
  })
})
