/**
 * 插件定义面与工具契约形状。
 *
 * 单钉"声明缺失"类缺陷(name / inject / default export / 工具名集合):
 * 这类缺陷业务单测盖不住,而在真容器里表现为"行在场但从未激活"或工具静默不可见。
 */
import { describe, expect, it } from 'vitest'
import boardDefault, { defineBoardPlugin } from '../src/index.ts'
import { BOARD_PLUGIN_NAME, BOARD_SERVICE_ID } from '../src/plugin.ts'
import { BOARD_SECTION_NAME, BOARD_SECTION_ORDER, boardDisciplineText, createBoardSection } from '../src/section.ts'
import { TOOL_NAMES } from '../src/tools.ts'

describe('插件定义', () => {
  it('default export 是插件实例(loader 取 default,漏写即静默不装载)', () => {
    expect(boardDefault).toBeTypeOf('object')
    expect((boardDefault as { name?: unknown }).name).toBe(BOARD_PLUGIN_NAME)
  })

  it('name 与 provide/服务 id 唯一且对齐约定', () => {
    const plugin = defineBoardPlugin()
    expect(plugin.name).toBe('eterna-board')
    expect(BOARD_SERVICE_ID).toBe('eternaBoard')
  })

  it('inject 声明 tools 与 systemPrompt(缺声明时 cordis 拦截访问并抛)', () => {
    const plugin = defineBoardPlugin()
    expect(plugin.inject).toContain('tools')
    expect(plugin.inject).toContain('systemPrompt')
    expect(typeof plugin.apply).toBe('function')
  })

  it('在无宿主服务的环境下 apply 降级为零残留 disposer', () => {
    const plugin = defineBoardPlugin()
    // 只给最小 ctx:没有 provide/tools/systemPrompt/logger
    const ctx = { get: () => { throw new Error('absent') } } as never
    const dispose = plugin.apply(ctx)
    expect(dispose).toBeTypeOf('function')
    expect(() => { dispose() }).not.toThrow()
  })
})

describe('纪律段', () => {
  it('段名与 order 固定', () => {
    expect(BOARD_SECTION_NAME).toBe('eterna-board:discipline')
    expect(BOARD_SECTION_ORDER).toBe(9080)
    expect(createBoardSection()).toMatchObject({
      name: BOARD_SECTION_NAME,
      order: BOARD_SECTION_ORDER,
      interpolate: false,
    })
  })

  it('文本包含全部工具名与四条边界', () => {
    const text = boardDisciplineText()
    for (const name of Object.values(TOOL_NAMES)) expect(text).toContain(name)
    expect(text).toContain('todo_write')
    expect(text).toContain('HH:MM')
    expect(text).toContain('滚到下一次')
    expect(text).toContain('无日期')
    expect(text).toContain('所有者')
  })
})

describe('工具名集合', () => {
  it('八个工具、全部 board_ 前缀(与上游零重叠)', () => {
    const names = Object.values(TOOL_NAMES)
    expect(names).toHaveLength(8)
    expect(names.every(name => name.startsWith('board_'))).toBe(true)
    expect(new Set(names).size).toBe(names.length)
  })
})
