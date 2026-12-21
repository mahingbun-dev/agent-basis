/**
 * 流程启动条配置(2026-11-20,每用户各自一套;2026-12-21 对齐快捷词三态)——
 * **纯模块**:模型、防御性校验、可见性谓词、填充文本、默认值。浏览器面板
 * (src/client)直接打包引入,不依赖 node 内建;落盘读写在 chips-store.ts
 * (node:fs),经 access 守卫通道(/api/eternaPanel/chips|chipsSave)按 cookie
 * 身份路由到本人用户根。
 *
 * 三态(同一份条目结构,由 chipKind() 派生;type 决定字段集合):
 *   - 常用提问 type='prompt' 无 skills:点击填入启动语;
 *   - 常用技能 type='skill':点击填入 `/技能`(可多个);
 *   - 提问组合 type='prompt' 带 skills:点击填入 `/技能…\n启动语`。
 * 旧数据兼容:2026-12-21 之前的条目没有 type/skills(只有 title+kickoff),
 * 读入即视为常用提问——不迁移文件,下次保存自然带上 type。
 *
 * 初始为空(用户拍板 2026-11-20):缺文件/损坏一律 fail-closed 回默认空配置,
 * 触发条隐藏;用户在设置分区「流程启动条」自行增删(可从内置模板导入)。
 * 不做首次自动播种。
 */

/** 条目主类型(决定编辑器的字段集合;三态见 chipKind)。 */
export type ChipType = 'skill' | 'prompt'

/** 条目三态(界面区分用):常用技能 / 常用提问 / 提问组合。 */
export type ChipKind = 'skill' | 'prompt' | 'combo'

/** 一条触发条条目(用户自定义;id 由客户端生成,服务端只验格式与唯一性)。 */
export interface ChipConfig {
  /** 稳定 id(客户端 DOM 锚点 data-eterna-panel-chip 用;[A-Za-z0-9_-]{1,64})。 */
  readonly id: string
  /** 主类型(解析输出一律带上;磁盘上的旧条目可能缺省,读入即归一为 'prompt')。 */
  readonly type: ChipType
  /** chip 名称(显示在条上;1..40 字符,trim 后;空则由启动语或技能名回退)。 */
  readonly title: string
  /**
   * 启动语:点击 chip 只填入输入框草稿,用户按实际情况补全后手动发送。
   * 常用提问/提问组合必填(1..20000 字符,保留换行);常用技能不使用。
   */
  readonly kickoff: string
  /** 关联技能名(不含前导 `/`;type='skill' 至少 1 个,最多 8 个)。 */
  readonly skills?: readonly string[]
  /** 备注(可选;设置分区行卡说明,≤120 字符)。 */
  readonly note?: string
  /** 启用开关(false=保留配置但不在条上出现)。 */
  readonly enabled: boolean
}

/** 每用户触发条配置(revision 为乐观并发版本号,保存 CAS 用)。 */
export interface ChipsConfig {
  readonly revision: number
  /** 总开关(false=整条隐藏,条目配置保留)。 */
  readonly visible: boolean
  /** 条目有序列表(数组序即展示序)。 */
  readonly chips: readonly ChipConfig[]
}

/** 字段上限(客户端与服务端共用同一常量,校验口径一致)。 */
export const CHIP_LIMITS = {
  /** 条目数上限。 */
  count: 50,
  /** title 长度上限。 */
  title: 40,
  /** kickoff 长度上限(完整可执行的启动语,不是一句话提示)。 */
  kickoff: 20000,
  /** note 长度上限。 */
  note: 120,
  /** 单个技能名长度上限。 */
  skillName: 128,
  /** 单条条目可关联的技能数上限。 */
  skills: 8,
} as const

/** 名称留空时的回退长度(按字符计,超出加省略号)。 */
export const CHIP_TITLE_FALLBACK_LENGTH = 16

/** id 格式(客户端生成;路径/DOM 锚点安全字符集)。 */
const CHIP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** 默认配置:空 + 显示开启(空列表时触发条整条隐藏,由可见性谓词兜住)。 */
export const DEFAULT_CHIPS_CONFIG: ChipsConfig = { revision: 0, visible: true, chips: [] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 按字符截断(不切坏代理对):超出 max 则截到 max 并加省略号。 */
function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join('')}…`
}

/**
 * 技能名归一化:去首尾空白与前导 `/`(用户常顺手带斜杠);非法(空、超长、
 * 含空白或 `/`)返回 undefined,由调用方剔除。
 */
export function normalizeSkillName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim().replace(/^\/+/, '').trim()
  if (name === '' || name.length > CHIP_LIMITS.skillName || /[\s/]/u.test(name)) return undefined
  return name
}

/** 技能列表归一化:逐个清洗、去重、保序,最多 CHIP_LIMITS.skills 个;空 → undefined。 */
export function normalizeSkills(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const names: string[] = []
  for (const entry of raw) {
    const name = normalizeSkillName(entry)
    if (name !== undefined && !names.includes(name)) names.push(name)
    if (names.length === CHIP_LIMITS.skills) break
  }
  return names.length === 0 ? undefined : names
}

/** 启动语归一化:CRLF/CR 统一为 LF,保留内部换行,去首尾空白。 */
export function normalizeKickoff(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  return raw.replace(/\r\n?/gu, '\n').trim()
}

/**
 * 条目三态:skill = 常用技能;prompt 且带技能 = 提问组合;其余 = 常用提问。
 * 缺省 type 的旧条目(无技能)落在 prompt 一态。
 */
export function chipKind(chip: ChipConfig): ChipKind {
  if (chip.type === 'skill') return 'skill'
  return chip.skills !== undefined && chip.skills.length > 0 ? 'combo' : 'prompt'
}

/**
 * 条目归一化(读盘与保存入参的唯一入口):结构不符 → undefined(由整份配置
 * 的解析整体拒收,不做"丢一条保其余"的静默改写——触发条是用户显式配置)。
 * - 旧形态(无 type):kickoff 必填,读作常用提问;
 * - type='skill':至少一个合法技能,kickoff 忽略;
 * - type='prompt':kickoff 必填;skills 清洗后为空则不写入该字段。
 * title 为空时回退:提问取启动语前 16 字;技能取技能名(多个用空格连接)。
 * 输出一律带 type(旧条目归一为 'prompt'),下游不必再判缺省。
 */
export function normalizeChip(raw: unknown): ChipConfig | undefined {
  if (!isRecord(raw)) return undefined
  const { id, type, title, kickoff, skills, note, enabled } = raw
  if (typeof id !== 'string' || !CHIP_ID_PATTERN.test(id)) return undefined
  if (type !== undefined && type !== 'skill' && type !== 'prompt') return undefined
  if (note !== undefined && (typeof note !== 'string' || note.trim().length > CHIP_LIMITS.note)) return undefined
  if (typeof enabled !== 'boolean') return undefined
  const skillsNormalized = normalizeSkills(skills)
  const titleRaw = typeof title === 'string' ? title.trim() : ''
  if (titleRaw.length > CHIP_LIMITS.title) return undefined

  const noteText = typeof note === 'string' ? note.trim() : ''
  if (type === 'skill') {
    if (skillsNormalized === undefined) return undefined
    return withNote({
      id,
      type: 'skill',
      title: titleRaw === '' ? clipChars(skillsNormalized.join(' '), CHIP_LIMITS.title) : titleRaw,
      kickoff: '',
      skills: skillsNormalized,
      enabled,
    }, noteText)
  }
  const text = normalizeKickoff(kickoff)
  if (text === undefined || text === '' || text.length > CHIP_LIMITS.kickoff) return undefined
  const prompt: ChipConfig = {
    id,
    type: 'prompt',
    title: titleRaw === '' ? clipChars(flatPreview(text), CHIP_TITLE_FALLBACK_LENGTH) : titleRaw,
    kickoff: text,
    enabled,
    ...(skillsNormalized !== undefined ? { skills: skillsNormalized } : {}),
  }
  return withNote(prompt, noteText)
}

/** 备注为空串则省略字段(与旧数据形态一致:无备注不写 note)。 */
function withNote(chip: ChipConfig, note: string): ChipConfig {
  return note === '' ? chip : { ...chip, note }
}

/**
 * 启动语单行预览(名称回退与行卡摘要用):换行与连续空白压成单个空格。
 * 起始的技能指令(`/技能 …`)不属于提问本身,回退名称时跳过。
 */
export function flatPreview(text: string): string {
  return text.replace(/^\s*(?:\/\S+\s*)+/gu, '').replace(/\s+/gu, ' ').trim()
}

/**
 * 防御性解析:任意 unknown → ChipsConfig | undefined。结构与逐条校验同一口径;
 * 越限/重复 id 即整份拒收(fail-closed,坏形不静默改写)。
 * 旧条目(无 type)读入即归一为常用提问(输出带 type:'prompt');文件本身不动,
 * 下次保存自然带上 type。
 */
export function parseChipsConfig(raw: unknown): ChipsConfig | undefined {
  if (!isRecord(raw)) return undefined
  const { revision, visible, chips } = raw
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined
  if (typeof visible !== 'boolean') return undefined
  if (!Array.isArray(chips) || chips.length > CHIP_LIMITS.count) return undefined
  const parsed: ChipConfig[] = []
  const seen = new Set<string>()
  for (const entry of chips) {
    const chip = normalizeChip(entry)
    if (chip === undefined) return undefined
    if (seen.has(chip.id)) return undefined
    seen.add(chip.id)
    parsed.push(chip)
  }
  return { revision, visible, chips: parsed }
}

/**
 * 触发条实际呈现的条目:总开关开 且 逐条启用;数组序即展示序。
 * (技能可用性过滤见 visibleChips——那一步依赖会话技能目录,不在此纯函数里。)
 */
export function chipsBarEntries(config: ChipsConfig): readonly ChipConfig[] {
  if (!config.visible) return []
  return config.chips.filter(chip => chip.enabled)
}

/**
 * 技能可用性:条目关联的技能是否都在当前会话的技能目录里。
 *   - 纯提问(无技能)恒可用,不依赖目录;
 *   - 带技能的条目:目录未就绪 → 'pending'(校验中);就绪但缺技能 → 'missing'。
 * skillNames 为 undefined 表示宿主不提供技能目录(旧宿主):不校验,恒可用。
 */
export type ChipAvailability = 'available' | 'pending' | 'missing'

export function chipAvailability(chip: ChipConfig, skillNames: ReadonlySet<string> | undefined): ChipAvailability {
  const skills = chip.type === 'skill' || chipKind(chip) === 'combo' ? chip.skills ?? [] : []
  if (skills.length === 0) return 'available'
  if (skillNames === undefined) return 'available'
  return skills.every(name => skillNames.has(name)) ? 'available' : 'missing'
}

/** 目录状态(触发条与设置分区共用;ready 携带归一化后的技能名集合)。 */
export interface SkillCatalogState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly names?: ReadonlySet<string>
}

/** 目录是否处于"可以判定技能存在与否"的状态(loading/error 时带技能条目不展示)。 */
export function catalogReady(state: SkillCatalogState): boolean {
  return state.status === 'ready' && state.names !== undefined
}

/**
 * 输入冻结阶段(宿主 conversation.input.dock 的 input.phase 取值;与上游
 * input/facade.ts 的 frozen() 同口径):裁决中 / 提交中 / 发送中。冻结期间
 * 触发条整条禁用——此时 insertText 也会被编辑器的提交锁拒绝。
 */
export type InputPhase = 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'

const FROZEN_PHASES: ReadonlySet<string> = new Set(['adjudicating', 'submitting', 'sending'])

export function isInputFrozen(phase: InputPhase | undefined): boolean {
  return phase !== undefined && FROZEN_PHASES.has(phase)
}

/**
 * 触发条可见条目:启用 + 总开关开 + 技能可用。带技能的条目在目录未就绪
 * (loading/error)时暂不展示——宁可晚出现,也不让点击后填入一个当前会话
 * 不认的 `/技能`。skillNames 传 undefined 表示无目录(不校验)。
 */
export function visibleChips(
  config: ChipsConfig,
  skillNames: ReadonlySet<string> | undefined,
  catalogIsReady: boolean,
): readonly ChipConfig[] {
  return chipsBarEntries(config).filter((chip) => {
    const kind = chipKind(chip)
    if (kind === 'prompt') return true
    if (skillNames === undefined) return true
    if (!catalogIsReady) return false
    return chipAvailability(chip, skillNames) === 'available'
  })
}

/**
 * 点击条目时填入输入框的完整文本(整段替换草稿,只填不发):
 *   单个常用技能   → `/技能 `(末尾带空格,便于接着写要求);
 *   多个常用技能   → `/技能1 /技能2 `;
 *   常用提问       → 启动语(保留换行);
 *   提问组合       → `/技能1 /技能2\n启动语`。
 */
export function chipFillText(chip: ChipConfig): string {
  const kind = chipKind(chip)
  const skills = kind === 'prompt' ? [] : [...(chip.skills ?? [])]
  if (kind === 'skill') return `${skills.map(name => `/${name}`).join(' ')} `
  if (kind === 'combo') return `${skills.map(name => `/${name}`).join(' ')}\n${chip.kickoff}`
  return chip.kickoff
}

/** 保存入参(客户端 wire 形状;chips 为全量列表,数组序即新展示序)。 */
export interface ChipsSaveInput {
  /** 乐观并发版本号(与落盘 revision 不符 → conflict)。 */
  readonly revision: number
  readonly visible: boolean
  readonly chips: readonly ChipConfig[]
}

/** 保存结果(conflict 附当前落盘配置供客户端对齐;invalid 附中文原因)。 */
export type ChipsSaveOutcome =
  | { readonly ok: true; readonly config: ChipsConfig }
  | {
    readonly ok: false
    readonly code: 'conflict' | 'invalid' | 'unavailable'
    readonly message: string
    readonly config?: ChipsConfig
  }

/** 保存前问题定位的返回(第一条问题的条目下标;too-many 不绑定下标)。 */
export type ChipsSaveIssue =
  | { readonly code: 'empty'; readonly index: number }
  | { readonly code: 'too-many' }

/**
 * 保存前问题定位(纯;设置分区把 400 挡在按下保存之前):返回第一条不合格的
 * 条目下标,null = 可保存。与服务端逐条校验同一口径(normalizeChip):缺启动语、
 * 技能条目没有合法技能、名称/备注/技能名越限都算不合格。
 */
export function firstChipIssue(chips: readonly ChipConfig[]): ChipsSaveIssue | null {
  if (chips.length > CHIP_LIMITS.count) return { code: 'too-many' }
  for (const [index, chip] of chips.entries()) {
    if (normalizeChip(chip) === undefined) return { code: 'empty', index }
  }
  return null
}

/**
 * 保存入参校验(纯):unknown → ChipsSaveInput | undefined。结构与逐条校验同
 * parseChipsConfig 口径(条目经 normalizeChip 归一);revision 单独验(允许 0 = 首存)。
 */
export function parseChipsSaveInput(raw: unknown): ChipsSaveInput | undefined {
  if (!isRecord(raw)) return undefined
  const { revision, visible, chips } = raw
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined
  if (typeof visible !== 'boolean') return undefined
  if (!Array.isArray(chips) || chips.length > CHIP_LIMITS.count) return undefined
  const parsed: ChipConfig[] = []
  const seen = new Set<string>()
  for (const entry of chips) {
    const chip = normalizeChip(entry)
    if (chip === undefined) return undefined
    if (seen.has(chip.id)) return undefined
    seen.add(chip.id)
    parsed.push(chip)
  }
  return { revision, visible, chips: parsed }
}
