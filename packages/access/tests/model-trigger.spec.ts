/**
 * 模型触发按钮识别(2026-12-01 生产实测回归钉)。
 *
 * 故障:新会话(未选模型)切到「文生图」预设后,模型菜单里全是对话模型,一张图片
 * 模型都没有;已选过模型的会话则正常。
 *
 * 根因:上游触发按钮的 aria-label 按状态切换(读
 * `dsh-client-ui-model-selection` lib/client.js 文案表实证):
 * - 未选模型:`trigger.selectAria` =「请选择模型」
 * - 已选模型:`trigger.aria`       =「选择模型，当前 {model}，推理等级 {effort}」
 * 本仓库两处(劫持挂载、当前项回填)各自硬编码 `startsWith('选择模型')`,空会话
 * 一个都不命中 → 劫持装不上 → 点按钮走上游原生菜单,它调 modelCatalog 时不带
 * agentPreset,服务端按「空会话=普通对话」兜底过滤。
 *
 * 这组用例同时钉「两处共用同一谓词」——字符串一旦再次分叉,这里先红。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isModelTrigger } from '../src/client/model-trigger.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (relative: string): string => readFileSync(join(here, '..', relative), 'utf8')

/** 造一个只带 aria-label 的假按钮。 */
function button(aria: string | null): Element {
  return {
    getAttribute: (name: string): string | null => (name === 'aria-label' ? aria : null),
  } as unknown as Element
}

describe('isModelTrigger:上游两种触发态都命中', () => {
  it('未选模型(空会话)= 请选择模型 → 命中', () => {
    expect(isModelTrigger(button('请选择模型'))).toBe(true)
  })

  it('已选模型 = 选择模型，当前 X，推理等级 Y → 命中', () => {
    expect(isModelTrigger(button('选择模型，当前 DeepSeek V4.1 Flash，推理等级 Default'))).toBe(true)
  })

  it('无 aria-label / 空串 → 不命中', () => {
    expect(isModelTrigger(button(null))).toBe(false)
    expect(isModelTrigger(button(''))).toBe(false)
  })

  it('反向:加载态、管理模型、模型标签等相邻按钮不得命中(否则会劫持错按钮)', () => {
    expect(isModelTrigger(button('正在加载模型…'))).toBe(false)
    expect(isModelTrigger(button('管理模型'))).toBe(false)
    expect(isModelTrigger(button('模型详情'))).toBe(false)
    expect(isModelTrigger(button('搜索模型…'))).toBe(false)
  })
})

describe('两处调用点共用同一谓词(禁止再各自硬编码字符串)', () => {
  it('index.tsx 的劫持挂载走 findModelTrigger', () => {
    const source = read('src/client/index.tsx')
    expect(source).toContain('findModelTrigger()')
    expect(source).not.toContain("startsWith('选择模型')")
  })

  it('model-menu.tsx 的当前项回填走 findModelTrigger', () => {
    const source = read('src/client/model-menu.tsx')
    expect(source).toContain('findModelTrigger()')
    expect(source).not.toContain("startsWith('选择模型')")
  })

  it('model-trigger.ts 同时声明两种前缀', () => {
    const source = read('src/client/model-trigger.ts')
    expect(source).toContain("'选择模型'")
    expect(source).toContain("'请选择模型'")
  })
})
