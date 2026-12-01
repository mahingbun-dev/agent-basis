/**
 * 「主控与执行模型」选择器键的回归用例(2026-12-01 实测缺陷,只在截图里露头)。
 *
 * 缺陷原形:select 的选中值带着推理档第三段(`provider\0model\0high`),而 option 只声明
 * `provider\0model\0`;HTML 里 select 的 value 匹配不到任何 option 时**静默回落首项**
 * (不报错、不进 console),于是:
 * - 已配置的主模型显示成「未配置」;
 * - 用户不改动直接保存时,表单里那个 null 会覆盖真实配置 → 主模型被清空。
 *
 * 判据因此是「选中键必须与（至少一个）option 键逐字相等」——这里用同一函数生成两侧,
 * 保证它们不可能再漂移。
 */
import { describe, expect, it } from 'vitest'
import { modelSelectionKey } from '../src/client/model-policy.tsx'
import type { ModelChoiceView } from '../src/client/api.ts'

const catalogKeys = (options: ReadonlyArray<{ provider: string; model: string }>): string[] =>
  options.map(option => modelSelectionKey({ provider: option.provider, model: option.model }))

describe('modelSelectionKey', () => {
  it('不随推理档变化:同一模型配任何 effort 都是同一个键', () => {
    const base: ModelChoiceView = { provider: 'deepseek', model: 'deepseek-v4-pro' }
    const keys = [
      modelSelectionKey(base),
      modelSelectionKey({ ...base, reasoningEffort: 'high' }),
      modelSelectionKey({ ...base, reasoningEffort: 'auto' }),
    ]
    expect(new Set(keys).size).toBe(1)
  })

  it('★带 effort 的已配置模型仍能命中目录 option(否则 select 回落成「未配置」)', () => {
    const options = catalogKeys([
      { provider: 'deepseek', model: 'deepseek-v4-pro' },
      { provider: 'glm', model: 'glm-5.3' },
    ])
    const configured: ModelChoiceView = { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
    expect(options).toContain(modelSelectionKey(configured))
  })

  it('未配置 = 空串,与「未配置」占位项同键', () => {
    expect(modelSelectionKey(null)).toBe('')
  })

  it('provider/model 不会被拼接歧义吞掉(分隔符不出现在键里)', () => {
    const key = modelSelectionKey({ provider: 'opendesign-media', model: 'nano-banana-2' })
    expect(key.split('\u0000')).toEqual(['opendesign-media', 'nano-banana-2'])
  })
})
