/**
 * 流程启动条客户端纯逻辑测试(2026-11-20;2026-12-21 对齐快捷词三态):解析/归一化、
 * 三态识别、可见性谓词与技能可用性过滤、填充文本、输入冻结、草稿模型(脏检查/
 * 问题检查/id 生成/类型自动成形)、技能目录解析与搜索、拖拽几何、内置模板派生、
 * 设置分区 CSS 令牌纪律、双语文案键齐备。本仓客户端测试不做组件渲染
 * (react-dom 由宿主壳提供),纯函数直测(memory client-sources/client-settings 同款拆法)。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILTIN_CHIP_TEMPLATES, GUIDE_PROMPTS } from '../src/prompts.ts'
import {
  CHIP_LIMITS, CHIP_TITLE_FALLBACK_LENGTH, chipAvailability, chipFillText, chipKind, chipsBarEntries, DEFAULT_CHIPS_CONFIG,
  isInputFrozen, normalizeChip, normalizeSkillName, normalizeSkills, parseChipsConfig, parseChipsSaveInput, visibleChips,
  type ChipConfig,
} from '../src/chips.ts'
import {
  chipsDirty, deriveDraftType, draftToChip, draftsFromConfig, draftsToConfig, filterSkillOptions, firstDraftIssue, genChipId,
  newDraft, parseSkillCatalog, skillNamesOf,
} from '../src/client/chips-model.ts'
import { dragShifts, dragTargetIndex, reorderItems, scrollEdges, scrollStep } from '../src/client/chips-dock.ts'
import { CHIPS_SETTINGS_CSS } from '../src/client/styles.ts'
import { en, zh, type EternaPanelLocaleKey } from '../src/client/locales.ts'

const promptChip: ChipConfig = { id: 'c-a', type: 'prompt', title: '知识检索', kickoff: '启动「知识检索」流程。', enabled: true }
const skillChip: ChipConfig = { id: 'c-s', type: 'skill', title: 'PDF', kickoff: '', skills: ['pdf'], enabled: true }
const comboChip: ChipConfig = { id: 'c-c', type: 'prompt', title: '总结', kickoff: '帮我总结', skills: ['pdf', 'docx'], enabled: true }
const disabledChip: ChipConfig = { id: 'c-b', type: 'prompt', title: '预算计算', kickoff: '启动「预算计算」流程。', note: '复盘用', enabled: false }
const config = { revision: 3, visible: true, chips: [promptChip, disabledChip] }

describe('normalizeChip(归一化:三态的唯一入口)', () => {
  it('常用提问:名称留空回退为启动语前 16 字(空白压成单空格),换行统一为 LF、去首尾空白', () => {
    const chip = normalizeChip({ id: 'c-a', type: 'prompt', title: '', kickoff: '  帮我总结这份很长的文档内容并给出要点  ', enabled: true })
    expect(chip).toEqual({ id: 'c-a', type: 'prompt', title: '帮我总结这份很长的文档内容并给出…', kickoff: '帮我总结这份很长的文档内容并给出要点', enabled: true })
    expect(Array.from(chip?.title ?? '')).toHaveLength(CHIP_TITLE_FALLBACK_LENGTH + 1)
  })
  it('旧形态(无 type)读作常用提问并补上 type', () => {
    expect(normalizeChip({ id: 'c-1', title: '旧条目', kickoff: '启动流程', enabled: true }))
      .toEqual({ id: 'c-1', type: 'prompt', title: '旧条目', kickoff: '启动流程', enabled: true })
  })
  it('常用技能:技能名去前导斜杠与空白、去重保序,名称留空回退为技能名;kickoff 忽略', () => {
    expect(normalizeChip({ id: 'c-s', type: 'skill', title: '', kickoff: '不该保留', skills: ['/pdf', 'pdf', ' docx '], enabled: true }))
      .toEqual({ id: 'c-s', type: 'skill', title: 'pdf docx', kickoff: '', skills: ['pdf', 'docx'], enabled: true })
  })
  it('提问组合:提问带技能;技能清洗后为空则不写 skills 字段', () => {
    expect(normalizeChip({ id: 'c-c', type: 'prompt', title: '总结', kickoff: '帮我总结', skills: ['/pdf'], enabled: true }))
      .toEqual({ id: 'c-c', type: 'prompt', title: '总结', kickoff: '帮我总结', skills: ['pdf'], enabled: true })
    expect(normalizeChip({ id: 'c-c', type: 'prompt', title: '总结', kickoff: '帮我总结', skills: ['/'], enabled: true }))
      .toEqual({ id: 'c-c', type: 'prompt', title: '总结', kickoff: '帮我总结', enabled: true })
  })
  it('逐项拒收:缺启动语 / 技能条目无合法技能 / 非法技能名 / 越限 / 未知 type', () => {
    expect(normalizeChip({ id: 'c-a', type: 'prompt', title: 'x', kickoff: '  ', enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-s', type: 'skill', title: 'x', skills: [], enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-s', type: 'skill', title: 'x', skills: ['a/b'], enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-s', type: 'skill', title: 'x', skills: ['a b'], enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-a', type: 'tool', title: 'x', kickoff: 'y', enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-a', type: 'prompt', title: 'x', kickoff: '长'.repeat(CHIP_LIMITS.kickoff + 1), enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: 'c-a', type: 'prompt', title: '长'.repeat(CHIP_LIMITS.title + 1), kickoff: 'y', enabled: true })).toBeUndefined()
    expect(normalizeChip({ id: '坏 id', type: 'prompt', title: 'x', kickoff: 'y', enabled: true })).toBeUndefined()
  })
})

describe('技能名归一化', () => {
  it('去前导斜杠与空白;拒绝空值、含空白或斜杠、超长', () => {
    expect(normalizeSkillName('/pdf')).toBe('pdf')
    expect(normalizeSkillName('  pdf  ')).toBe('pdf')
    expect(normalizeSkillName('/')).toBeUndefined()
    expect(normalizeSkillName('a/b')).toBeUndefined()
    expect(normalizeSkillName('a b')).toBeUndefined()
    expect(normalizeSkillName('x'.repeat(CHIP_LIMITS.skillName + 1))).toBeUndefined()
    expect(normalizeSkillName(42)).toBeUndefined()
  })
  it('列表去重保序,最多 8 个;非数组或清洗后为空 → undefined', () => {
    expect(normalizeSkills(['/a', 'a', 'b', '/', 'c'])).toEqual(['a', 'b', 'c'])
    expect(normalizeSkills(Array.from({ length: 12 }, (_, index) => `s${index}`))).toHaveLength(CHIP_LIMITS.skills)
    expect(normalizeSkills([])).toBeUndefined()
    expect(normalizeSkills('/')).toBeUndefined()
    expect(normalizeSkills('pdf')).toBeUndefined()
  })
})

describe('chipKind(三态识别)', () => {
  it('skill / prompt / combo', () => {
    expect(chipKind(skillChip)).toBe('skill')
    expect(chipKind(promptChip)).toBe('prompt')
    expect(chipKind(comboChip)).toBe('combo')
  })
})

describe('parseChipsConfig(防御性解析)', () => {
  it('合法配置透传(含 note 保留);旧文件(无 type)读入即归一', () => {
    expect(parseChipsConfig(config)).toEqual(config)
    const legacy = parseChipsConfig({ revision: 4, visible: true, chips: [{ id: 'c-1', title: '旧', kickoff: '启动', enabled: true }] })
    expect(legacy?.chips[0]).toEqual({ id: 'c-1', type: 'prompt', title: '旧', kickoff: '启动', enabled: true })
  })
  it('坏结构逐项拒收(整份 fail-closed,不做丢一条保其余)', () => {
    expect(parseChipsConfig(null)).toBeUndefined()
    expect(parseChipsConfig([])).toBeUndefined()
    expect(parseChipsConfig({ ...config, revision: -1 })).toBeUndefined()
    expect(parseChipsConfig({ ...config, revision: 1.5 })).toBeUndefined()
    expect(parseChipsConfig({ ...config, visible: 'yes' })).toBeUndefined()
    expect(parseChipsConfig({ ...config, chips: 'no' })).toBeUndefined()
    expect(parseChipsConfig({ ...config, chips: [{ ...promptChip, enabled: 1 }] })).toBeUndefined()
    expect(parseChipsConfig({ ...config, chips: [{ ...promptChip, note: 'x'.repeat(CHIP_LIMITS.note + 1) }] })).toBeUndefined()
    expect(parseChipsConfig({ ...config, chips: [promptChip, promptChip] })).toBeUndefined()
    // 一条坏 + 一条好 → 整份拒收
    expect(parseChipsConfig({ ...config, chips: [promptChip, { id: 'c-x', type: 'prompt', title: 'x', kickoff: '', enabled: true }] })).toBeUndefined()
  })
  it('条目数上限 50:50 条通过,51 条拒收', () => {
    const make = (count: number): ChipConfig[] => Array.from({ length: count }, (_, index) => ({ ...promptChip, id: `c-${index}` }))
    expect(parseChipsConfig({ revision: 0, visible: true, chips: make(CHIP_LIMITS.count) })?.chips).toHaveLength(CHIP_LIMITS.count)
    expect(parseChipsConfig({ revision: 0, visible: true, chips: make(CHIP_LIMITS.count + 1) })).toBeUndefined()
  })
})

describe('parseChipsSaveInput(保存入参与读盘同一口径)', () => {
  it('合法入参归一后通过(revision 0 = 首存)', () => {
    expect(parseChipsSaveInput({ revision: 0, visible: true, chips: [{ id: 'c-s', type: 'skill', title: '', skills: ['/pdf'], enabled: true }] }))
      .toEqual({ revision: 0, visible: true, chips: [{ ...skillChip, title: 'pdf' }] })
  })
  it('坏入参拒收', () => {
    expect(parseChipsSaveInput(null)).toBeUndefined()
    expect(parseChipsSaveInput({ revision: -1, visible: true, chips: [] })).toBeUndefined()
    expect(parseChipsSaveInput({ revision: 0, visible: true, chips: [skillChip, skillChip] })).toBeUndefined()
    expect(parseChipsSaveInput({ revision: 0, visible: true, chips: [{ id: 'c-s', type: 'skill', title: 'x', enabled: true }] })).toBeUndefined()
  })
})

describe('触发条可见性(启用 + 总开关 + 技能可用性)', () => {
  const names = new Set(['pdf', 'docx'])
  it('总开关关 → 空;enabled 过滤;数组序即展示序', () => {
    expect(chipsBarEntries({ ...config, visible: false })).toEqual([])
    expect(chipsBarEntries(config).map(chip => chip.id)).toEqual(['c-a'])
    expect(chipsBarEntries({ ...config, chips: [disabledChip, promptChip] }).map(chip => chip.id)).toEqual(['c-a'])
    expect(chipsBarEntries(DEFAULT_CHIPS_CONFIG)).toEqual([])
  })
  it('纯提问不依赖目录;带技能条目要求目录就绪且技能齐全', () => {
    const mixed = { revision: 1, visible: true, chips: [promptChip, skillChip, comboChip] }
    // 目录未就绪:只有纯提问
    expect(visibleChips(mixed, names, false).map(chip => chip.id)).toEqual(['c-a'])
    // 就绪且技能齐全:全部展示
    expect(visibleChips(mixed, names, true).map(chip => chip.id)).toEqual(['c-a', 'c-s', 'c-c'])
    // 就绪但缺 docx:技能条目仍在,组合(依赖 docx)隐藏
    expect(visibleChips(mixed, new Set(['pdf']), true).map(chip => chip.id)).toEqual(['c-a', 'c-s'])
    // 无目录(旧宿主):不校验
    expect(visibleChips(mixed, undefined, false).map(chip => chip.id)).toEqual(['c-a', 'c-s', 'c-c'])
  })
  it('chipAvailability:available / missing', () => {
    expect(chipAvailability(promptChip, names)).toBe('available')
    expect(chipAvailability(skillChip, names)).toBe('available')
    expect(chipAvailability(comboChip, new Set(['pdf']))).toBe('missing')
    expect(chipAvailability(skillChip, undefined)).toBe('available')
  })
})

describe('chipFillText(点击条目填入输入框的文本)', () => {
  it('单个技能 → `/技能 `(末尾带空格);多个技能 → `/a /b `', () => {
    expect(chipFillText(skillChip)).toBe('/pdf ')
    expect(chipFillText({ ...skillChip, skills: ['pdf', 'docx'] })).toBe('/pdf /docx ')
  })
  it('提问 → 启动语原文(保留换行);组合 → `/a /b\\n启动语`', () => {
    expect(chipFillText({ ...promptChip, kickoff: '第一行\n第二行' })).toBe('第一行\n第二行')
    expect(chipFillText(comboChip)).toBe('/pdf /docx\n帮我总结')
  })
})

describe('isInputFrozen(输入冻结阶段,与宿主 frozen() 同口径)', () => {
  it('adjudicating / submitting / sending 冻结;plain / claimed / 未知 不冻结', () => {
    expect(isInputFrozen('adjudicating')).toBe(true)
    expect(isInputFrozen('submitting')).toBe(true)
    expect(isInputFrozen('sending')).toBe(true)
    expect(isInputFrozen('plain')).toBe(false)
    expect(isInputFrozen('claimed')).toBe(false)
    expect(isInputFrozen(undefined)).toBe(false)
  })
})

describe('草稿模型(设置分区纯逻辑)', () => {
  it('draftsFromConfig/draftToChip 往返:note/skills 归一、editing 收起、已存条目类型锁定', () => {
    const drafts = draftsFromConfig({ ...config, chips: [promptChip, disabledChip, comboChip] })
    expect(drafts).toHaveLength(3)
    expect(drafts[0]).toMatchObject({ id: 'c-a', type: 'prompt', skills: [], note: '', editing: false, lockedType: true })
    expect(drafts[1]).toMatchObject({ id: 'c-b', note: '复盘用', enabled: false })
    expect(drafts[2]).toMatchObject({ id: 'c-c', skills: ['pdf', 'docx'] })
    expect(drafts.map(draftToChip)).toEqual([promptChip, disabledChip, comboChip])
  })
  it('draftToChip:不合格的草稿 → undefined(技能条目清空技能 / 提问清空启动语)', () => {
    expect(draftToChip({ ...draftsFromConfig(config)[0]!, kickoff: ' ' })).toBeUndefined()
    expect(draftToChip({ ...draftsFromConfig(config)[0]!, type: 'skill', skills: [], kickoff: '' })).toBeUndefined()
  })
  it('draftsToConfig:全部合格才成形;有不合格行则抛错(保存入口必须先过问题检查)', () => {
    const drafts = draftsFromConfig(config)
    expect(draftsToConfig(false, drafts, 9)).toEqual({ revision: 9, visible: false, chips: config.chips })
    expect(() => { draftsToConfig(true, [{ ...drafts[0]!, kickoff: '' }], 0) }).toThrow('未通过校验')
  })
  it('deriveDraftType:只选技能 = skill;有启动语 = prompt(组合由 skills 派生)', () => {
    expect(deriveDraftType('', ['pdf'])).toBe('skill')
    expect(deriveDraftType('帮我总结', ['pdf'])).toBe('prompt')
    expect(deriveDraftType('帮我总结', [])).toBe('prompt')
  })
  it('newDraft:进编辑态、类型未锁、默认提问', () => {
    expect(newDraft()).toMatchObject({ type: 'prompt', skills: [], kickoff: '', editing: true, lockedType: false })
  })
  it('chipsDirty:内容/顺序/启停/技能/条数/总开关任一变化即脏;归一后一致不算脏;不合格行视为脏', () => {
    const drafts = draftsFromConfig(config)
    expect(chipsDirty(config, true, drafts)).toBe(false)
    // 首尾空白 / 技能名带斜杠(归一后一致)→ 不脏
    expect(chipsDirty(config, true, [{ ...drafts[0]!, title: ' 知识检索 ' }, drafts[1]!])).toBe(false)
    expect(chipsDirty({ ...config, chips: [comboChip] }, true, [{ ...draftsFromConfig({ ...config, chips: [comboChip] })[0]!, skills: ['/pdf', 'docx'] }])).toBe(false)
    expect(chipsDirty(config, false, drafts)).toBe(true)
    expect(chipsDirty(config, true, [{ ...drafts[0]!, title: '改' }, drafts[1]!])).toBe(true)
    expect(chipsDirty(config, true, [drafts[1]!, drafts[0]!])).toBe(true)
    expect(chipsDirty(config, true, [{ ...drafts[0]!, skills: ['pdf'] }, drafts[1]!])).toBe(true)
    expect(chipsDirty(config, true, [])).toBe(true)
    expect(chipsDirty(config, true, [{ ...drafts[0]!, kickoff: '' }, drafts[1]!])).toBe(true)
    expect(chipsDirty(null, true, drafts)).toBe(false)
  })
  it('firstDraftIssue:缺启动语 / 技能条目未选技能 / 越限 → 中文问题;齐备 → null', () => {
    const good = draftsFromConfig({ ...config, chips: [promptChip, skillChip, comboChip] })
    expect(firstDraftIssue(good)).toBeNull()
    expect(firstDraftIssue([{ ...good[0]!, kickoff: ' ' }])).toContain('缺少启动语')
    expect(firstDraftIssue([{ ...good[1]!, skills: [] }])).toContain('还没有选择技能')
    expect(firstDraftIssue([{ ...good[0]!, title: '长'.repeat(CHIP_LIMITS.title + 1) }])).toContain('标题超过')
    expect(firstDraftIssue([{ ...good[0]!, kickoff: '长'.repeat(CHIP_LIMITS.kickoff + 1) }])).toContain('启动语超过')
    expect(firstDraftIssue([{ ...good[0]!, note: '长'.repeat(CHIP_LIMITS.note + 1) }])).toContain('备注超过')
    expect(firstDraftIssue(Array.from({ length: CHIP_LIMITS.count + 1 }, () => good[0]!))).toContain('条目数超上限')
    // 名称留空不再算问题(落盘时自动回退)
    expect(firstDraftIssue([{ ...good[0]!, title: '' }])).toBeNull()
  })
  it('genChipId:格式合法且多次生成互不相同', () => {
    const ids = new Set(Array.from({ length: 64 }, () => genChipId()))
    expect(ids.size).toBe(64)
    for (const id of ids) expect(id).toMatch(/^c-[A-Za-z0-9_-]+$/)
  })
})

describe('技能目录(守卫返回解析 + 搜索)', () => {
  const skills = [
    { name: 'pdf', description: '读取与提取 PDF 文本' },
    { name: 'docx', description: '生成 Word 文档' },
    { name: 'pptx', description: '生成演示文稿 PPT' },
  ]
  it('parseSkillCatalog:上游形状 → 条目(技能名归一、去重);结构不符 → undefined', () => {
    expect(parseSkillCatalog({ skills: [{ name: '/pdf', description: '读取 PDF' }, { name: 'pdf', description: '' }] }))
      .toEqual([{ name: 'pdf', description: '读取 PDF' }])
    expect(parseSkillCatalog({ skills: [] })).toEqual([])
    expect(parseSkillCatalog(null)).toBeUndefined()
    expect(parseSkillCatalog({ items: [] })).toBeUndefined()
    expect(parseSkillCatalog({ skills: [{ description: '缺 name' }] })).toBeUndefined()
  })
  it('skillNamesOf → 名称集合', () => {
    expect([...skillNamesOf(skills)].sort()).toEqual(['docx', 'pdf', 'pptx'])
  })
  it('filterSkillOptions:多词全部命中、去前导斜杠、名称命中优先、空查询原序', () => {
    expect(filterSkillOptions(skills, '').map(entry => entry.name)).toEqual(['pdf', 'docx', 'pptx'])
    expect(filterSkillOptions(skills, '/pdf').map(entry => entry.name)).toEqual(['pdf'])
    // 「生成」只命中描述:按原序返回
    expect(filterSkillOptions(skills, '生成').map(entry => entry.name)).toEqual(['docx', 'pptx'])
    // 名称命中排在仅描述命中之前
    expect(filterSkillOptions(skills, '文档').map(entry => entry.name)).toEqual(['docx'])
    // 多词:每个词都必须命中
    expect(filterSkillOptions(skills, '生成 ppt').map(entry => entry.name)).toEqual(['pptx'])
    expect(filterSkillOptions(skills, 'pdf 表格')).toEqual([])
  })
})

describe('拖拽几何(chips-dock 纯函数)', () => {
  const boxes = [{ left: 0, width: 40 }, { left: 48, width: 60 }, { left: 116, width: 40 }]
  it('dragTargetIndex:被拖标签越过某标签的中心,目标才后移到该标签(中心 20 / 78 / 136)', () => {
    expect(dragTargetIndex(boxes, -10)).toBe(0)
    expect(dragTargetIndex(boxes, 19.9)).toBe(0)
    expect(dragTargetIndex(boxes, 21)).toBe(0)
    expect(dragTargetIndex(boxes, 78)).toBe(1)
    expect(dragTargetIndex(boxes, 79)).toBe(1)
    expect(dragTargetIndex(boxes, 136)).toBe(2)
    expect(dragTargetIndex(boxes, 500)).toBe(2)
    expect(dragTargetIndex([], 100)).toBe(0)
  })
  it('dragShifts:向右拖,区间内标签左移一个"被拖宽 + 间距";向左拖右移;越界/原地全 0', () => {
    // 0 → 2:被拖宽 40 + 间距 8 = 48;标签 1、2 左移 48
    expect(dragShifts(boxes, 0, 2, 8)).toEqual([0, -48, -48])
    // 2 → 0:标签 0、1 右移 48(被拖宽 40)
    expect(dragShifts(boxes, 2, 0, 8)).toEqual([48, 48, 0])
    // 1 → 2:被拖宽 60,标签 2 左移 68
    expect(dragShifts(boxes, 1, 2, 8)).toEqual([0, 0, -68])
    expect(dragShifts(boxes, 1, 1, 8)).toEqual([0, 0, 0])
    expect(dragShifts(boxes, 1, 5, 8)).toEqual([0, 0, 0])
    expect(dragShifts(boxes, -1, 1, 8)).toEqual([0, 0, 0])
  })
  it('reorderItems:输入不变,越界/原地返回副本', () => {
    const items = ['a', 'b', 'c', 'd']
    expect(reorderItems(items, 0, 3)).toEqual(['b', 'c', 'd', 'a'])
    expect(reorderItems(items, 3, 0)).toEqual(['d', 'a', 'b', 'c'])
    expect(reorderItems(items, 1, 2)).toEqual(['a', 'c', 'b', 'd'])
    expect(reorderItems(items, 2, 2)).toEqual(items)
    expect(reorderItems(items, 0, 9)).toEqual(items)
    expect(items).toEqual(['a', 'b', 'c', 'd'])
  })
  it('scrollStep / scrollEdges:步长 max(180, 72%);无溢出两侧都不显示', () => {
    expect(scrollStep(200)).toBe(180)
    expect(scrollStep(1000)).toBe(720)
    expect(scrollEdges(0, 300, 300)).toEqual({ left: false, right: false })
    expect(scrollEdges(0, 900, 300)).toEqual({ left: false, right: true })
    expect(scrollEdges(300, 900, 300)).toEqual({ left: true, right: true })
    expect(scrollEdges(600, 900, 300)).toEqual({ left: true, right: false })
  })
})

describe('BUILTIN_CHIP_TEMPLATES(内置模板派生)', () => {
  it('非 memory 域四条,与 GUIDE_PROMPTS 标题一致,kickoff 非空', () => {
    const expected = GUIDE_PROMPTS.filter(entry => entry.capability !== 'memory').map(entry => entry.title)
    expect(BUILTIN_CHIP_TEMPLATES.map(template => template.title)).toEqual(expected)
    expect(BUILTIN_CHIP_TEMPLATES).toHaveLength(4)
    for (const template of BUILTIN_CHIP_TEMPLATES) {
      expect(template.kickoff.trim().length).toBeGreaterThan(0)
      expect(template.kickoff.trim().length).toBeLessThanOrEqual(CHIP_LIMITS.kickoff)
    }
  })
})

describe('CHIPS_SETTINGS_CSS(令牌纪律断言)', () => {
  const css = CHIPS_SETTINGS_CSS
  it('无字面色值(无 #hex / rgb( / hsl()', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/rgba?\(/)
    expect(css).not.toMatch(/hsla?\(/)
  })
  it('只引用 --et-* 令牌,无 --dsw-alias-* 手写', () => {
    expect(css).toContain('var(--et-')
    expect(css).not.toContain('--dsw-alias-')
  })
  it('圆角只走阶梯令牌或 9999px(pill)', () => {
    const declarations = css.match(/border-radius:[^;]+;/g) ?? []
    expect(declarations.length).toBeGreaterThan(0)
    for (const declaration of declarations) {
      expect(declaration).toMatch(/var\(--et-radius-(sm|md|lg|xl|2xl|pill)\)|9999px/)
    }
  })
  it('无新增叠层(无 z-index);reduced-motion 全覆盖;断点只用 760/640', () => {
    expect(css).not.toContain('z-index')
    expect(css).toContain('prefers-reduced-motion')
    const breakpoints = [...css.matchAll(/@media[^{}]*?(?:max|min)-width:\s*([0-9]+)px/g)].map(match => Number(match[1]))
    for (const value of breakpoints) expect([1100, 760, 640]).toContain(value)
  })
})

describe('触发条点击语义(只填不发,2026-12-02 用户定版)', () => {
  // 反向护栏:启动语里常有需要按实际情况补的空,自动发送等于不给修改机会。
  // 回归形态 = 点击写草稿后再起一个定时器调 submit()。这道断言同时盯产物
  // (lib/client.js,用户实际跑的东西)与源码,任何一侧出现 submit 调用即红。
  const here = import.meta.dirname
  const read = (relative: string): string => readFileSync(join(here, '..', relative), 'utf8')

  it('成品 bundle 与组件源码都不含 submit 调用', () => {
    const bundle = read('lib/client.js')
    // 源码里只允许注释提到 submit(说明"不调它"),不允许真实调用形态
    const source = read('src/client/ComposerChips.tsx')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toContain('submit')
    expect(bundle).not.toMatch(/\.submit\(/u)
  })

  it('输入动作面只声明填草稿用到的两个方法(不含 submit 面)', () => {
    const types = read('src/client/client-types.ts')
    expect(types).toContain('captureInsertion(): DraftSpan')
    expect(types).toContain('insertText(text: string, span: DraftSpan): boolean')
    expect(types).not.toContain('submit(): void')
    // 停靠位经结构子集取用官方 inputActions,不得绕过类型面直接拿 submit
    // (先剥注释:文件头说明里会以文字形式提到"不调 inputActions.submit()")
    const source = read('src/client/ComposerChips.tsx')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toContain('inputActions.submit')
  })

  it('成品 bundle 经包根名引用宿主 Toast 原子(不把原语库打进产物,也不用 /client 子路径)', () => {
    const bundle = read('lib/client.js')
    expect(bundle).toContain('require("@deepseek-ai/dsh-client-ui-primitives")')
    expect(bundle).not.toContain('dsh-client-ui-primitives/client')
  })
})

describe('locales(chips.* 双语键齐备)', () => {
  it('zh 与 en 键集合完全一致', () => {
    const zhKeys = Object.keys(zh)
    const enKeys = Object.keys(en)
    expect(zhKeys.filter(key => !Object.hasOwn(en, key))).toEqual([])
    expect(enKeys.filter(key => !Object.hasOwn(zh, key))).toEqual([])
  })
  it('chips.* 每个键在 zh 与 en 都是非空字符串(英文词典里别处的空串键不在本断言范围)', () => {
    for (const key of Object.keys(zh).filter(key => key.startsWith('chips.'))) {
      expect(zh[key as EternaPanelLocaleKey]?.length ?? 0, `zh:${key}`).toBeGreaterThan(0)
      expect(en[key as EternaPanelLocaleKey]?.length ?? 0, `en:${key}`).toBeGreaterThan(0)
    }
  })
  it('chips.* 新增键齐备(三态名称、提示、技能目录、批量操作、编辑器)', () => {
    const keys: EternaPanelLocaleKey[] = [
      'chips.kindSkill', 'chips.kindPrompt', 'chips.kindCombo', 'chips.manage', 'chips.addFirst',
      'chips.insertedPrompt', 'chips.insertedSkill', 'chips.insertedSkills', 'chips.insertedCombo', 'chips.insertFailed',
      'chips.frozen', 'chips.reorderFailed', 'chips.settingsUnavailable', 'chips.summary', 'chips.selectAll',
      'chips.enableSelected', 'chips.disableSelected', 'chips.badgeUnavailable', 'chips.badgePending', 'chips.refreshSkills',
      'chips.skillsLimit', 'chips.skillSearch', 'chips.comboPreview', 'chips.fieldSkills', 'chips.typeLocked',
    ]
    for (const key of keys) {
      expect(Object.hasOwn(zh, key), `zh:${key}`).toBe(true)
      expect(Object.hasOwn(en, key), `en:${key}`).toBe(true)
    }
  })
})

// 说明文档里的界面文案带 {占位}:占位符在两种语言里必须一致,否则替换后会把占位符原样显示给用户。
describe('locales(带占位符的文案,双语占位符一致)', () => {
  it('{name}/{count}/{max}/{on}/{all}/{message} 在 zh 与 en 中成对出现', () => {
    const placeholders = (text: string): string[] => (text.match(/\{[a-z]+\}/g) ?? []).sort()
    for (const key of Object.keys(zh).filter(key => key.startsWith('chips.'))) {
      expect(placeholders(en[key as EternaPanelLocaleKey] ?? ''), `en:${key}`).toEqual(placeholders(zh[key as EternaPanelLocaleKey] ?? ''))
    }
  })
})
