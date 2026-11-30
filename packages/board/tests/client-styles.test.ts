/**
 * 客户端样式红线(与 theme-state-points 同款防退化):
 * 状态标记必须有对应 CSS 规则、只允许令牌、层级/字重/断点取自允许集合。
 *
 * 为什么单测还要再查一遍 lint 已经查过的:lint 查的是"有没有字面值",
 * 这里查的是"状态标记有没有对应规则"——漏一条规则时整块退化成默认样式,
 * 而任何字面值检查都不会红(marker 无 CSS 规则缺陷类)。
 */
import { describe, expect, it } from 'vitest'
import { BOARD_CSS } from '../src/client/styles.ts'

describe('BOARD_CSS', () => {
  it('不出现字面色值', () => {
    expect(BOARD_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(BOARD_CSS).not.toMatch(/\brgba?\(/)
    expect(BOARD_CSS).not.toMatch(/\bhsla?\(/)
  })

  it('圆角只用阶梯变量', () => {
    const literals = [...BOARD_CSS.matchAll(/border-radius:\s*([^;]+);/g)]
      .map(match => match[1]?.trim() ?? '')
      .filter(value => !value.startsWith('var(--et-radius-') && value !== '0')
    expect(literals).toEqual([])
  })

  it('字重只用 400/500/600', () => {
    const weights = [...BOARD_CSS.matchAll(/font-weight:\s*(\d+);/g)].map(match => Number(match[1]))
    expect(weights.every(weight => weight === 400 || weight === 500 || weight === 600)).toBe(true)
  })

  it('断点只允许 1100/760/640', () => {
    const widths = [...BOARD_CSS.matchAll(/@media \(max-width:\s*(\d+)px/g)].map(match => Number(match[1]))
    expect([...new Set(widths)].sort((a, b) => b - a)).toEqual([1100, 760, 640])
  })

  it('z-index 只允许 100/200', () => {
    const values = [...BOARD_CSS.matchAll(/z-index:\s*(\d+);/g)].map(match => Number(match[1]))
    expect([...new Set(values)].sort((a, b) => a - b)).toEqual([100, 200])
  })

  it('每条状态标记都有对应规则', () => {
    const markers = [
      "[data-dot][data-status='doing']",
      "[data-dot][data-status='done']",
      "[data-card][data-overdue='true']",
      "[data-card][data-done='true']",
      "[data-card][data-picked='true']",
      "[data-card][data-dragging='true']",
      "[data-col][data-drop-over='true']",
      "[data-day][data-today='true']",
      "[data-day][data-outside='true']",
      "[data-day][data-drop-over='true']",
      "[data-pill][data-kind='event']",
      "[data-pill][data-overdue='true']",
      "[data-pill][data-done='true']",
      "[data-pill][data-virtual='true']",
      "[data-day-dots] i[data-kind='virtual']",
      "[data-flash][data-tone='note']",
      "[data-parse][data-preview='true']",
      "[data-eterna-board='drawer'] [data-tabs] button[aria-selected='true']",
      "[data-row][data-done='true']",
      "[data-check][aria-pressed='true']",
    ]
    const missing = markers.filter(marker => !BOARD_CSS.includes(marker))
    expect(missing, `缺规则的状态标记:${missing.join(', ')}`).toEqual([])
  })

  it('覆盖 reduced-motion', () => {
    expect(BOARD_CSS).toContain('prefers-reduced-motion')
  })

  it('根元素自带滚动五条', () => {
    const root = BOARD_CSS.slice(BOARD_CSS.indexOf("[data-eterna-board='page'] {"), BOARD_CSS.indexOf('}', BOARD_CSS.indexOf("[data-eterna-board='page'] {")))
    for (const rule of ['height: 100%', 'min-height: 0', 'overflow-y: auto', 'box-sizing: border-box', 'padding: var(--et-gutter)']) {
      expect(root, `根元素缺 ${rule}`).toContain(rule)
    }
  })
})
