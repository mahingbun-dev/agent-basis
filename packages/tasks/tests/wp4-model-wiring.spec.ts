/**
 * 60 号 WP4/WP5:账号模型装配助手(accountModelWiring)。
 *
 * 价值判据只有一条:**设置面板存的策略必须真的影响工单执行**。这组用例钉住:
 * - 面板保存(同一 snapshot)后,下一次 accept 解析立即看到新配置(MP-04);
 * - code/research 的 effort 覆盖生效、缺档回默认、非法 effort 拒(MP-02);
 * - 目录现取(供应商变化不必重建装配);
 * - 坏策略文件不拖垮账号:解析恒报可行动原因,不静默落部署默认(§13)。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountModelWiring } from '../src/session/model-wiring.ts'
import { modelPolicyPath } from '../src/session/model-policy-store.ts'
import type { ModelCapabilities, ModelCatalogPort } from '../src/session/model-policy.ts'

const roots: string[] = []
const workspace = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'model-wiring-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const model = (provider: string, id: string, extra: Partial<ModelCapabilities> = {}): ModelCapabilities => ({
  provider, model: id, enabled: true, outputModality: 'text', toolCalling: true, ...extra,
})

/** 可变的目录桩:模拟供应商/权限变化。 */
const catalogOf = (models: ModelCapabilities[]): { port: ModelCatalogPort; set: (next: ModelCapabilities[]) => void } => {
  let current = models
  return {
    port: { capabilitiesOf: (provider, id) => current.find(entry => entry.provider === provider && entry.model === id) },
    set: (next) => { current = next },
  }
}

describe('装配与热改(MP-04)', () => {
  it('保存策略后面板与解析器共享同一快照:下一次解析立即用新配置', () => {
    const root = workspace()
    const catalog = catalogOf([model('openai', 'cheap'), model('openai', 'strong')])
    const wiring = accountModelWiring(root, () => catalog.port, () => '2026-12-01T00:00:00.000Z')
    // 初始空策略:simple 角色没有选择 → 解析报可行动原因(不静默跟部署默认)。
    const before = wiring.resolveExecutionModel('simple', undefined)
    expect('error' in before).toBe(true)
    // 经设置面同一条路径保存(注意:走的是同一 policy 实例的 save)。
    const saved = wiring.policy.save({
      revision: wiring.policy.revision,
      changes: { simple: { primary: { provider: 'openai', model: 'cheap' } } },
    })
    expect(saved.ok).toBe(true)
    const after = wiring.resolveExecutionModel('simple', undefined)
    expect('error' in after).toBe(false)
    expect('error' in after ? undefined : after.primary).toEqual({ provider: 'openai', model: 'cheap' })
    expect('error' in after ? undefined : after.selectedAt).toBe('2026-12-01T00:00:00.000Z')
    // 策略文件确实落在账号工作区(§7.1 真值位置)。
    expect(readFileSync(modelPolicyPath(root), 'utf8')).toContain('cheap')
  })

  it('两个账号工作区互不影响(策略文件各在各的工作区)', () => {
    const aliceRoot = workspace()
    const bobRoot = workspace()
    const catalog = catalogOf([model('openai', 'a'), model('openai', 'b')])
    const alice = accountModelWiring(aliceRoot, () => catalog.port)
    const bob = accountModelWiring(bobRoot, () => catalog.port)
    alice.policy.save({ revision: alice.policy.revision, changes: { simple: { primary: { provider: 'openai', model: 'a' } } } })
    bob.policy.save({ revision: bob.policy.revision, changes: { simple: { primary: { provider: 'openai', model: 'b' } } } })
    const a = alice.resolveExecutionModel('simple', undefined)
    const b = bob.resolveExecutionModel('simple', undefined)
    expect('error' in a ? undefined : a.primary.model).toBe('a')
    expect('error' in b ? undefined : b.primary.model).toBe('b')
  })
})

describe('workType 与 effort(MP-02)', () => {
  it('code 的 effort 覆盖生效,缺档回默认', () => {
    const root = workspace()
    const catalog = catalogOf([model('openai', 'base'), model('openai', 'hard')])
    const wiring = accountModelWiring(root, () => catalog.port)
    wiring.policy.save({
      revision: wiring.policy.revision,
      changes: {
        code: {
          primary: { provider: 'openai', model: 'base' },
          byEffort: { complex: { primary: { provider: 'openai', model: 'hard' } } },
        },
      },
    })
    const complex = wiring.resolveExecutionModel('code', 'complex')
    expect('error' in complex ? undefined : complex.primary.model).toBe('hard')
    const simple = wiring.resolveExecutionModel('code', 'simple')
    expect('error' in simple ? undefined : simple.primary.model).toBe('base')
    // 缺档(未给 effort)同样回默认。
    const missing = wiring.resolveExecutionModel('code', undefined)
    expect('error' in missing ? undefined : missing.primary.model).toBe('base')
  })

  it('未知工作类型:显式错误,不让事务炸掉', () => {
    const wiring = accountModelWiring(workspace(), () => catalogOf([]).port)
    const result = wiring.resolveExecutionModel('no-such-type', undefined)
    expect('error' in result && result.error).toContain('未知工作类型')
  })
})

describe('目录现取与损坏文件(§13)', () => {
  it('目录在每次解析时现取:模型能力变化不必重建装配', () => {
    const root = workspace()
    const catalog = catalogOf([model('openai', 'm')])
    const wiring = accountModelWiring(root, () => catalog.port)
    wiring.policy.save({
      revision: wiring.policy.revision,
      changes: { image: { primary: { provider: 'openai', model: 'm' } } },
    })
    // 目录里 m 是 text 模型 → 图片角色不能选它(模态不符)。
    const before = wiring.resolveExecutionModel('image', undefined)
    expect('error' in before).toBe(true)
    // 供应商改为图片模型 → 同一解析器立即接受(目录是现取的)。
    catalog.set([model('openai', 'm', { outputModality: 'image' })])
    const after = wiring.resolveExecutionModel('image', undefined)
    expect('error' in after ? after.error : undefined).toBeUndefined()
  })

  it('★坏策略文件:解析恒报可行动原因,不静默落部署默认', () => {
    const root = workspace()
    mkdirSync(join(root, '.eterna'), { recursive: true })
    writeFileSync(modelPolicyPath(root), '{ not json')
    const wiring = accountModelWiring(root, () => catalogOf([]).port)
    const result = wiring.resolveExecutionModel('simple', undefined)
    expect('error' in result).toBe(true)
    expect('error' in result && result.error).toContain('损坏')
    expect('error' in result && result.error).toContain('主控与执行模型')
    // 账号仍可用:快照给的是空文档(面板读面据此显示「需修复」)。
    expect(wiring.policy.document.revision).toBe(0)
  })
})
