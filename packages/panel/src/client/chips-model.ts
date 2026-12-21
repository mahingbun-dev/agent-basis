/**
 * 流程启动条设置分区的纯逻辑(2026-11-20;2026-12-21 对齐快捷词三态):草稿态、
 * 脏检查、保存前问题检查、id 生成、技能目录解析与搜索。不依赖 react 与 node
 * 内建——本仓客户端测试不做组件渲染,纯函数单独成模块供 vitest 直测
 * (client-sources/client-settings 同款拆法)。
 */
import {
  CHIP_LIMITS, normalizeChip, normalizeSkillName, type ChipConfig, type ChipsConfig, type SkillCatalogState,
} from '../chips.ts'
import type { SkillCatalogClientState, SkillCatalogEntry } from './client-types.ts'

/** 设置分区里的单行草稿(editing=行内展开编辑态;note/skills 统一归一为确定形态)。 */
export interface ChipDraft {
  readonly id: string
  /** 新建时可变(由填写内容自动成形);编辑已保存条目时锁定(见 lockedType)。 */
  readonly type: 'skill' | 'prompt'
  readonly title: string
  readonly kickoff: string
  readonly skills: readonly string[]
  readonly note: string
  readonly enabled: boolean
  readonly editing: boolean
  /** 已保存条目的类型:编辑态下不可改(技能条目不能变提问,反之亦然)。 */
  readonly lockedType: boolean
}

/** 已存配置 → 草稿行(全部收起编辑态;note 缺省归一为 ''、skills 归一为空数组)。 */
export function draftsFromConfig(config: ChipsConfig): ChipDraft[] {
  return config.chips.map(chip => ({
    id: chip.id,
    type: chip.type,
    title: chip.title,
    kickoff: chip.kickoff,
    skills: [...(chip.skills ?? [])],
    note: chip.note ?? '',
    enabled: chip.enabled,
    editing: false,
    lockedType: true,
  }))
}

/**
 * 草稿行 → 落盘条目(经 normalizeChip 归一:技能名去斜杠/去重、启动语统一换行、
 * 名称留空回退)。返回 undefined = 该行不合格(缺启动语/技能条目没有合法技能/越限)。
 */
export function draftToChip(draft: ChipDraft): ChipConfig | undefined {
  return normalizeChip({
    id: draft.id,
    type: draft.type,
    title: draft.title,
    kickoff: draft.type === 'skill' ? '' : draft.kickoff,
    skills: draft.type === 'prompt' && draft.skills.length === 0 ? undefined : draft.skills,
    note: draft.note,
    enabled: draft.enabled,
  })
}

/**
 * 由填写内容推导新条目的类型(新建态:类型随内容自动成形,编辑已保存条目时锁定):
 * 只选了技能、没写启动语 → 常用技能;其余(有启动语) → 提问;提问 + 技能 = 提问组合。
 */
export function deriveDraftType(kickoff: string, skills: readonly string[]): 'skill' | 'prompt' {
  return kickoff.trim() === '' && skills.length > 0 ? 'skill' : 'prompt'
}

/**
 * 草稿全量 → 待存配置(revision 由调用方回填)。调用前提:firstDraftIssue(drafts)
 * 为 null(每行都能归一为合格条目);否则抛错——保存入口必须先过问题检查,
 * 不允许悄悄产出坏条目。
 */
export function draftsToConfig(visible: boolean, drafts: readonly ChipDraft[], revision: number): ChipsConfig {
  const chips = drafts.map((draft) => {
    const chip = draftToChip(draft)
    if (chip === undefined) throw new Error(`流程启动条:草稿 ${draft.id} 未通过校验,不能保存`)
    return chip
  })
  return { revision, visible, chips }
}

/**
 * 脏检查(合并保存口径):草稿(归一后)与已存配置逐项比对——条目内容、顺序、
 * 启停、条数、总开关任一不同即脏。saved=null(未载入)恒不脏。未通过校验的行
 * 视为脏(否则"清空启动语"后保存钮一直灰着,用户无法自查)。
 */
export function chipsDirty(saved: ChipsConfig | null, visible: boolean, drafts: readonly ChipDraft[]): boolean {
  if (saved === null) return false
  if (saved.visible !== visible) return true
  if (saved.chips.length !== drafts.length) return true
  return drafts.some((draft, index) => {
    const chip = saved.chips[index]
    if (chip === undefined) return true
    const next = draftToChip(draft)
    if (next === undefined) return true
    return chip.id !== next.id
      || chip.type !== next.type
      || chip.title !== next.title
      || chip.kickoff !== next.kickoff
      || !sameStrings(chip.skills, next.skills)
      || (chip.note ?? '') !== (next.note ?? '')
      || chip.enabled !== next.enabled
  })
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * 保存前问题检查:返回第一条中文问题文案;null=可保存。与 chips.ts 服务端
 * 校验同一口径(normalizeChip),把 400 挡在按下保存之前。
 */
export function firstDraftIssue(drafts: readonly ChipDraft[]): string | null {
  if (drafts.length > CHIP_LIMITS.count) {
    return `条目数超上限(最多 ${CHIP_LIMITS.count} 条)。`
  }
  for (const draft of drafts) {
    const name = draft.title.trim() === '' ? tbdName(draft) : `「${draft.title.trim()}」`
    const chip = draftToChip(draft)
    if (chip === undefined) {
      if (draft.type === 'skill') return `${name}还没有选择技能。`
      if (draft.kickoff.trim() === '') return `${name}缺少启动语。`
      if (draft.title.trim().length > CHIP_LIMITS.title) return `${name}标题超过 ${CHIP_LIMITS.title} 字。`
      if (draft.kickoff.trim().length > CHIP_LIMITS.kickoff) return `${name}启动语超过 ${CHIP_LIMITS.kickoff} 字。`
      return `${name}备注超过 ${CHIP_LIMITS.note} 字或技能名不合法。`
    }
  }
  return null
}

/** 问题文案里未命名条目的称呼。 */
function tbdName(draft: ChipDraft): string {
  return draft.type === 'skill' ? '未命名技能' : '未命名流程'
}

/** 客户端条目 id:c- + 时间戳 base36 + 随机尾(同草稿列表内唯一;服务端再验全局唯一)。 */
export function genChipId(): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `c-${Date.now().toString(36)}${rand === '' ? '0' : rand}`
}

/** 新建空草稿(类型待定,由填写内容成形;进编辑态)。 */
export function newDraft(): ChipDraft {
  return { id: genChipId(), type: 'prompt', title: '', kickoff: '', skills: [], note: '', enabled: true, editing: true, lockedType: false }
}

// ── 技能目录(会话级;守卫端点 /api/skills/list 的返回解析、名称集合、搜索)──────

/**
 * 守卫返回值 → 目录条目:上游形状 { skills: [{ name, description }] };结构不符或
 * 任一条目缺 name → undefined(调用方落 error 态,不渲染坏数据)。
 */
export function parseSkillCatalog(value: unknown): readonly SkillCatalogEntry[] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const skills = (value as { skills?: unknown }).skills
  if (!Array.isArray(skills)) return undefined
  const entries: SkillCatalogEntry[] = []
  const seen = new Set<string>()
  for (const entry of skills) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const name = normalizeSkillName((entry as { name?: unknown }).name)
    const description = (entry as { description?: unknown }).description
    if (name === undefined) return undefined
    if (seen.has(name)) continue
    seen.add(name)
    entries.push({ name, description: typeof description === 'string' ? description : '' })
  }
  return entries
}

/** 目录条目 → 技能名集合(可用性过滤用)。 */
export function skillNamesOf(skills: readonly SkillCatalogEntry[]): ReadonlySet<string> {
  return new Set(skills.map(entry => entry.name))
}

/** 目录状态 → 过滤谓词入参(names=undefined 表示目录未就绪/不可用,带技能条目不展示)。 */
export function catalogStateOf(state: SkillCatalogClientState): SkillCatalogState {
  if (state.status === 'ready') return { status: 'ready', names: skillNamesOf(state.skills) }
  return { status: state.status === 'loading' ? 'loading' : 'error' }
}

/**
 * 技能搜索过滤(选择器用):按空白拆词,每个词都必须命中名称或描述;查询词去掉
 * 前导 `/`;名称命中的排在仅描述命中的前面;空查询返回原顺序副本。
 */
export function filterSkillOptions(skills: readonly SkillCatalogEntry[], query: string): readonly SkillCatalogEntry[] {
  const words = query.split(/\s+/u).map(word => word.replace(/^\/+/u, '').trim().toLowerCase()).filter(word => word !== '')
  if (words.length === 0) return [...skills]
  const byName: SkillCatalogEntry[] = []
  const byDescription: SkillCatalogEntry[] = []
  for (const entry of skills) {
    const name = entry.name.toLowerCase()
    const description = entry.description.toLowerCase()
    if (!words.every(word => name.includes(word) || description.includes(word))) continue
    if (words.every(word => name.includes(word))) byName.push(entry)
    else byDescription.push(entry)
  }
  return [...byName, ...byDescription]
}
