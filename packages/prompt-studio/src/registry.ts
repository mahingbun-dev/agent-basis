/**
 * 提示词注册表(T1.3,计划书 §6/§5「条目模型 + 三层存量全量登记」):
 *
 * 全产品提示词的唯一登记面——preset 层(docker/profile/cordis.patch.yml.template
 * 两预设;rc.5 起锚定容器模板=生产 profile 渲染源)、
 * 领域层(packs/{event-planning,industrial-analysis} 的 personaPrefix + persona.md)、运行时层
 * (ctx.systemPrompt.section 动态注入,现存使用者 memory/glue)、meta 层(工作室 AI 能力
 * 自管的元提示词,T3.1:计划书 §4「元提示词本身也进工作室注册表自管——吃自己的狗粮」)。
 * 对账真值 =
 * docs/dev/ps-v2-registry-ledger.md(文件:行号 逐条,型别一并入 ledger),
 * tests/registry.test.ts 维持「ledger ↔ 注册表条目 (id,型别) 集合」双向相等——
 * 删条目/改型别/漏登记都会打破相等,清单与代码互相锁住。
 *
 * 条目型别二分(与对账判据一一对应,测试计划 §3 T1.3;2026-11-11 用户裁定后,
 * 原三分中的「行锚点只读型」随 time-context 整体移除而清除):
 * - patch 值型:值在 patch/包文件里,可结构定位并反引读回(persona 前缀、
 *   agent-instructions maxBytes、plan-mode section、领域 personaPrefix/persona.md);
 * - 运行时注入型:section 元数据 + 来源代码锚点(memory/glue),无静态全文。
 *
 * 注册表不变量(2026-11-11 用户裁定,原样落注):注册表只登记拥有提示词文本/
 * 提示词参数的条目;纯运行时数据注入器(如 time-context 时钟读数,两预设的无
 * config 裸行)不登记——time-context 已按裁定从注册表整体移除登记(不是隐藏,
 * 是不登记),保留注记见 docs/dev/ps-v2-registry-ledger.md。边界:agent-instructions
 * (maxBytes 数值参数,但该插件本体是提示词注入器)与 meta 元提示词条目保留——
 * 它们拥有提示词语义。
 *
 * 红线豁免语义(T1.3(b)4):persona 类条目标记 required(红线必检),非 persona
 * 条目(plan-mode/agent-instructions/运行时 section)标记 exempt——
 * 防止 T1.6 把 RED_LINE_RULES 错配到全部条目。required 条目另带规则集 id:
 * 'eterna.red-lines.standard' = validator.ts RED_LINE_RULES(预算不超支/不代付/
 * 比选中立,锚点与 packs/event-planning/persona.md 对齐;T1.6 起双语——同集条目
 * 既有中文全文也有英文转述前缀);industrial-analysis persona 自有四条红线(达梦
 * 只读/只经 MCP/R2 确认/deny 优先),不含标准三条 CJK 锚点(2026-11-11 实测),
 * 规则本体=validator.ts INDUSTRIAL_RED_LINE_RULES(T1.6 落地,双语)。
 */
import { byteLength } from './checksum.ts'
import { unquoteYamlScalar } from './persona-patch.ts'
import { MAX_PERSONA_BYTES } from './validator.ts'

/**
 * 层枚举(闭合;preset=profile patch 层,domain=领域包,runtime=运行时注入,
 * meta=工作室 AI 能力自管的元提示词,T3.1 吃自己狗粮)。
 */
export type PromptLayer = 'preset' | 'domain' | 'runtime' | 'meta'

/**
 * 条目型别枚举(闭合;与对账判据一一对应,每型至少 1 条被真文件钉住——
 * tests/registry.test.ts 分型断言)。2026-11-11 用户裁定后闭合为二分:
 * 纯运行时数据注入器不登记(见文件头「注册表不变量」),原「line-anchor-readonly」
 * 型随 time-context 移除而清除。
 */
export type PromptEntryKind = 'patch-value' | 'runtime-injection'

/** 层的 ledger/UI 中文标签(docs/dev/ps-v2-registry-ledger.md 与测试共用单一来源)。 */
export const LAYER_LABELS: Readonly<Record<PromptLayer, string>> = {
  preset: 'preset 层',
  domain: '领域层',
  runtime: '运行时层',
  meta: '元提示词层',
}

/** 型别的 ledger/UI 中文标签(测试计划 §3 T1.3 的分型判据用语)。 */
export const ENTRY_KIND_LABELS: Readonly<Record<PromptEntryKind, string>> = {
  'patch-value': 'patch 值型',
  'runtime-injection': '运行时注入型',
}

/**
 * 生效半径枚举(T2.2 逐条目热生效实测矩阵的结论口径;对账真值 =
 * docs/dev/ps-v2-hot-effect-matrix.md,每格引用 scripts/t7-e2e.mjs 断言编号——
 * 矩阵文档与 registry.effect 字段互相锁住,改半径先改实测):
 * - immediate-new-session:即时——同进程写回(经审批)后,新会话立即用新文
 *   (configEditor 同步重组合;宿主 pid 不变);进行中会话沿用开启时快照(T2.4);
 * - not-composed-anywhere:无组合面——写回落点=仓库 pack 文件,但当前无任何宿主
 *   (生产 eterna-web 与 t7 隔离档的 dsh.profile.bundles 均不含领域包)装载该来源,
 *   改动不进入任何运行中组合(实测:写后同进程 dump-config 组合树不含新文);
 * - runtime-rebuilt:不可写——运行时注入型,文本由代码每次装配动态构建,
 *   写链路 fail-closed 拒写,不受快照回放冻结(回放按型跳过)。
 * (2026-11-11 用户裁定后闭合为三枚举:原「readonly-upstream」与行锚点只读型
 * 一一绑定,随 time-context 整体移除登记而清除——纯运行时数据注入器不登记。)
 */
export type PromptEffectRadius = 'immediate-new-session' | 'not-composed-anywhere' | 'runtime-rebuilt'

/** 生效半径的 ledger/UI 中文标签(标签文案随 locale 字典二次本地化,本表供文档对账)。 */
export const EFFECT_RADIUS_LABELS: Readonly<Record<PromptEffectRadius, string>> = {
  'immediate-new-session': '即时(新会话;进行中会话沿用快照)',
  'not-composed-anywhere': '无组合面(不进入任何会话)',
  'runtime-rebuilt': '不可写(每次装配动态构建)',
}

/**
 * 文件行锚点(对账真值):file 为仓库根相对 POSIX 路径,line 为 1-based 行号,
 * contains 为该行必须包含的文本片段——行号漂移或内容被改即对账失败(交叉钉住,
 * 手法对齐 tests/validator-diff.test.ts:101-107 的真文件钉住)。
 */
export interface CodeAnchor {
  readonly file: string
  readonly line: number
  readonly contains: string
}

/**
 * YAML 结构定位(T1.4 读侧/T1.6 写侧的运行时寻址,行锚点之外的结构面):
 * 顶层行 id → (可选)行内插件列表项路径 → config 键。
 * 例:preset persona = rowId 'preset-standard' + pluginPath ['persona'] + 'prefix';
 * plan-mode = pluginPath ['planning','plan-mode'](嵌套组);领域包 = rowId
 * 'system-prompt' 无 pluginPath + 'personaPrefix'。persona.md 等整文件条目无
 * yaml 定位(值=全文)。
 */
export interface YamlLocator {
  readonly file: string
  readonly rowId: string
  readonly pluginPath?: readonly string[]
  readonly configKey: string
}

/** 红线策略标记:persona 类=required(必检),其余=exempt(豁免,防错配)。 */
export type RedLinePolicy = 'required' | 'exempt'

/**
 * 注册表条目(计划书 §5「条目模型」:「当前值」是运行时读出的(见 readEntryValue),
 * 静态登记面为定位/型别/风险/红线/字节上限等元数据)。
 */
export interface PromptRegistryEntry {
  /** 全局唯一 id(ledger/审计/端点 entryId 引用)。 */
  readonly id: string
  readonly layer: PromptLayer
  readonly kind: PromptEntryKind
  /** 来源插件/包(上游 dsh-* / 领域包 / 本仓运行时插件)。 */
  readonly source: string
  /** YAML 结构定位(patch 值型 persona.md 以外的条目必有;整文件条目缺省)。 */
  readonly yaml?: YamlLocator
  /** 文件行锚点(≥1 条;对账真值,测试逐条钉住)。 */
  readonly anchors: readonly CodeAnchor[]
  /** 型别注记(只读/运行时生成等 UI 文案与拒写明示来源)。 */
  readonly note: string
  /**
   * 中文说明(2026-11-12 用户要求:每个提示词要有中文说明其作用)——该提示词/
   * 参数在系统提示装配里「干什么、影响什么」的一段话,UI 条目详情与导航行悬浮
   * 提示展示;区别于 note 的登记口径注记(怎么管理)。
   */
  readonly description: string
  /** 风险标注(≥1 条,UI 直接展示;如「profile 升级合并可能覆盖」)。 */
  readonly risks: readonly string[]
  /** 红线策略(T1.3(b)4 豁免语义)。 */
  readonly redLine: RedLinePolicy
  /** redLine=required 时的规则集 id('eterna.red-lines.standard'=RED_LINE_RULES)。 */
  readonly redLineRuleSet?: string
  /** 写链路字节上限(逐条目校验口径,默认 MAX_PERSONA_BYTES)。 */
  readonly maxBytes: number
  /**
   * 生效半径标注(T2.2 实测矩阵结论;UI「生效条件」明示与矩阵文档共用单一来源)。
   * radius=枚举(见 PromptEffectRadius);note=逐条目生效条件中文说明(实测口径,
   * 引用断言编号见 docs/dev/ps-v2-hot-effect-matrix.md)。
   */
  readonly effect: { readonly radius: PromptEffectRadius; readonly note: string }
}

// ---------- 三层存量登记(对账基准=计划书 §2 现状清单,行号 2026-11-11 实测) ----------

/**
 * preset 层 patch 文件(仓库根相对)。rc.5 起锚定**容器模板**:生产 entrypoint 直拷
 * 该模板落卷 profiles/<name>/cordis.patch.yml，模板与 live patch 行序逐字一致。
 * 运行时(T1.4 读侧)由网关映射到本宿主的 live patch 层(profileContext.patchPath)。
 */
export const WEB_PATCH = 'docker/profile/cordis.patch.yml.template'

/** super 双形态容器模板(ETERNA_FORM=super 渲染源;40 号 S-5/entrypoint :43)。 */
export const SUPER_PATCH = 'docker/profile/cordis.super.patch.yml.template'

/** ACP 自动化面容器模板(47 B17;独立 profile 源,不挂 ui-/client 包)。 */
export const ACP_PATCH = 'docker/profile/cordis.acp.patch.yml.template'

/**
 * 缺省条目 id(T1.4):不带 entryId 的旧调用形态(prompt-get/prompt-versions/
 * snapshot.versions)一律指 preset.standard.persona——T7 时代唯一管理对象,
 * 旧断言与旧客户端零改动保持兼容;亦是版本库 v1 存量记录(无 entryId 字段)的
 * 归属条目(见 version-store recordOf)。
 */
export const DEFAULT_ENTRY_ID = 'preset.standard.persona'

/** profile/pack 升级合并的通用风险(计划书 §3「升级可能覆盖」+ §7 风险表)。 */
const UPGRADE_OVERWRITE_RISK = 'profile/pack 升级合并可能覆盖本地编辑——preset 层 6 条托管键自 2026-11-18 起由 entrypoint 渲染门控按基线快照自动移植(docker/profile/migrate-prompt-edits.mjs);其余条目仍以版本库可回滚兜底'

/**
 * 全部存量条目(22 条:preset×9、domain×4、runtime×7、meta×2——2026-11-30 增
 * preset.domain-expert-builder.persona 与多模态双预设
 * preset.image-gen.persona / preset.video-gen.persona;meta 层为
 * T3.1 新增的元提示词登记;runtime.memory.search-prefix 为 M-M1 T5 新增,
 * 19 §3-T5;原 v1 线两条运行时条目已随 WP0.1 删除 legacy 包移除)。
 * 行号锚 2026-12-16 按 rc.2 模板重放（WP1.3：5 preset 重放 / preset-chat/minimal
 * 禁用 / preset-cordis order 5 / tool-document / session-log 收敛）重测,
 * 并随阶段 2 模板注释插行（WP2.1/WP2.2/WP2.4/WP2.5）重测:
 * persona×2 = :534-535(standard 块标量 >-)/:341-342(cordis 块标量 >-);
 * agent-instructions = :362/:553(maxBytes: 65536);
 * plan-mode section = :397-408/:598-609(| 多段字面块);
 * domain-expert-builder persona = :1002,
 * image-gen persona = :1080,video-gen persona = :1097,reader persona = :1133。
 * time-context 两行仍在 live patch 里,但按 2026-11-11
 * 用户裁定不登记(见文件头「注册表不变量」),不再是注册表条目。
 */
export const PROMPT_REGISTRY_ENTRIES: readonly PromptRegistryEntry[] = [
  // ── preset 层:preset-standard(默认预设,T7 persona-patch 既有写回落点)──────
  {
    id: 'preset.standard.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    yaml: { file: WEB_PATCH, rowId: 'preset-standard', pluginPath: ['persona'], configKey: 'prefix' },
    anchors: [
      { file: WEB_PATCH, line: 534, contains: 'prefix: >-' },
      { file: WEB_PATCH, line: 535, contains: 'You are a coding agent powered by the {{model}} model.' },
    ],
    note: '默认预设 persona 前缀(块标量 >-,2026-11-12 起基线自含三红线锚点):preset-standard 行 plugins[id=persona].config.prefix。',
    description: '所有标准会话系统提示的第一段:告诉模型它是谁、用哪个模型,并钉住三条全局红线(预算不超支/不代付/比选中立)。改动会影响之后每一个新会话的开场人设。',
    risks: [UPGRADE_OVERWRITE_RISK, 'persona 红线锚点必检(标准三条),改动影响全部标准会话的系统提示开头。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.standard',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '保存经 R3 审批写回(configEditor 同步重组合)后即时生效:新会话立即用新文,宿主不重启;进行中会话沿用开启时快照(t7-e2e 5.11/6.2/8.1 实测)。',
    },
  },
  {
    id: 'preset.standard.agent-instructions',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-agent-instructions',
    yaml: { file: WEB_PATCH, rowId: 'preset-standard', pluginPath: ['agent-instructions'], configKey: 'maxBytes' },
    anchors: [
      { file: WEB_PATCH, line: 553, contains: 'maxBytes: 65536' },
    ],
    note: '指令段容量上限(数值配置,非提示词文本):每条指令链(用户级/项目级 AGENTS.md)的渲染字节上限。',
    description: '指令链(用户级/项目级 AGENTS.md 等)渲染进系统提示时的字节容量上限(数值参数,非提示词文本):调小会截断长指令链,调大放宽。只影响 standard 预设会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '值是数值不是提示词文本;调小会截断指令链渲染,与 MAX_PERSONA_BYTES=65536 口径交叉钉住。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '调小/调大容量上限经 R3 审批写回后即时生效:新会话的指令链按新上限渲染(AGENTS.md 标记实测);进行中会话沿用首条指令消息(t7-e2e 15.2-15.8 实测)。',
    },
  },
  {
    id: 'preset.standard.plan-mode.section',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-plan-mode',
    yaml: { file: WEB_PATCH, rowId: 'preset-standard', pluginPath: ['planning', 'plan-mode'], configKey: 'section' },
    anchors: [
      { file: WEB_PATCH, line: 598, contains: 'section: |' },
      { file: WEB_PATCH, line: 599, contains: 'You are in plan mode.' },
    ],
    note: 'plan 模式整段系统提示(| 多段字面块,行 598 起):planning 组内 plan-mode 插件的 config.section。',
    description: 'plan 模式激活时注入的整段系统提示:规定模型只做只读探索与计划制定,必须经 exit_plan_mode 提交计划并获用户明确批准才能进入实现;plan 会话开场即带上。',
    risks: [UPGRADE_OVERWRITE_RISK, '上游 @deepseek-ai/dsh-plan-mode 升级改写该段时,本地编辑需与新版重新对齐(计划书 §3 风险标注)。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '保存经 R3 审批写回后即时生效:改后新开的 plan 模式会话立即用新段;旧会话补轮沿用快照旧段(t7-e2e 14.7-14.10 实测;plan 模式激活时才注入)。',
    },
  },
  // ── preset 层:preset-cordis(创造模式,2026-11-09 用户裁定回加)────────────
  {
    id: 'preset.cordis.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    yaml: { file: WEB_PATCH, rowId: 'preset-cordis', pluginPath: ['persona'], configKey: 'prefix' },
    anchors: [
      { file: WEB_PATCH, line: 341, contains: 'prefix: >-' },
      { file: WEB_PATCH, line: 342, contains: 'You are a coding agent powered by the {{model}} model.' },
    ],
    note: '创造模式 persona 前缀(>- 折叠块标量,行 341 起;2026-11-12 起基线自含三红线锚点,rc.5 补第三行定制句):preset-cordis 行 plugins[id=persona].config.prefix。',
    description: '创造模式(cordis 预设)会话系统提示的第一段:定位与默认 persona 同源,同样钉三条全局红线;只影响创造模式会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '块标量写回必须整块替换(块头+续行),单行替换会残留续行产生脏 YAML(测试计划 §9.5)。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.standard',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '保存经 R3 审批写回(块标量整块替换)后即时生效:改后新开的创造模式会话立即用新文;进行中会话沿用开启时快照(t7-e2e 15.9-15.17 实测,同构 cordis 预设行)。',
    },
  },
  {
    id: 'preset.cordis.agent-instructions',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-agent-instructions',
    yaml: { file: WEB_PATCH, rowId: 'preset-cordis', pluginPath: ['agent-instructions'], configKey: 'maxBytes' },
    anchors: [
      { file: WEB_PATCH, line: 362, contains: 'maxBytes: 65536' },
    ],
    note: '指令段容量上限(数值配置,非提示词文本),preset-cordis 行内与 standard 同值 65536。',
    description: '创造模式会话的指令链渲染字节上限(数值参数),作用同 standard 档;只影响 cordis 预设会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '值是数值不是提示词文本;调小会截断指令链渲染。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '与 standard 档同机制:写回后新会话的指令链按新上限渲染(AGENTS.md 标记实测于同构 cordis 预设行;进行中会话沿用首条指令消息)(t7-e2e 15.12-15.16)。',
    },
  },
  {
    id: 'preset.cordis.plan-mode.section',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-plan-mode',
    yaml: { file: WEB_PATCH, rowId: 'preset-cordis', pluginPath: ['planning', 'plan-mode'], configKey: 'section' },
    anchors: [
      { file: WEB_PATCH, line: 397, contains: 'section: |' },
      { file: WEB_PATCH, line: 398, contains: 'You are in plan mode.' },
    ],
    note: 'plan 模式整段系统提示(| 多段字面块,行 397-408):preset-cordis 行内 planning 组的 plan-mode config.section。',
    description: '创造模式下的 plan 模式整段系统提示,作用同 standard 档;只影响 cordis 预设的 plan 会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '上游 @deepseek-ai/dsh-plan-mode 升级改写该段时,本地编辑需与新版重新对齐。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '与 standard 档同机制:写回后改后新开的 plan 模式会话立即用新段(t7-e2e 15.18-15.23 实测于同构 cordis 预设行;plan 模式激活时才注入)。',
    },
  },
  // ── preset 层:领域专家开发助手(58 号规范,2026-11-30)────────────────────
  {
    id: 'preset.domain-expert-builder.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    // 整文件值:persona 文本只在 packages/domain-expert/persona.md 维护,模板/live
    // patch 用 !!js 读取(不重复文本)。故按 persona.md 整文件登记,锚点首项必须是
    // 真值文件(readEntryText 以 anchors[0].file 全文为值)。
    anchors: [
      { file: 'packages/domain-expert/persona.md', line: 1, contains: '# 领域专家开发助手' },
      { file: WEB_PATCH, line: 1002, contains: 'prefix: !!js' },
    ],
    note: '创建器人格整文件值(模板行 prefix 用 !!js 从 @eterna/domain-expert/persona.md 读取):persona.md 是唯一事实源,四个 profile patch 与包内 bundle patch 均不重复文本。',
    description: '「领域专家开发助手」预设的人格前缀:访谈优先、安装前必须用户明确同意、需要界面时如实说明个人层不支持 dsh.client、停用/删除会注销预设并让已有会话不可恢复。只影响选择了该预设的会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '人格是行为约束:改写若删掉「安装前二次确认」「界面能力如实告知」两条,创建器可能直接安装或承诺做不到的 UI。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '文件真值 + !!js 读取:改 persona.md 后新会话立即用新文;进行中会话沿用开启时快照。',
    },
  },
  // ── preset 层:多模态生成双预设的人格(imagegen,2026-11-30)──────────────────
  {
    id: 'preset.image-gen.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    // 整文件值(同 preset.domain-expert-builder.persona 先例):persona 文本只在
    // packages/imagegen/persona-image.md 维护,四个 profile patch 用 !!js 读取;
    // 不带 yaml 定位 ⇒ 不入 migrate-prompt-edits 的托管 6 键(该脚本只认
    // yaml.file=WEB_PATCH 的 StructuredLocator 条目)。
    anchors: [
      { file: 'packages/imagegen/persona-image.md', line: 1, contains: '# 文生图专家（eterna-image-gen）' },
      { file: WEB_PATCH, line: 1080, contains: 'prefix: !!js' },
    ],
    note: '文生图预设人格整文件值(模板行 prefix 用 !!js 从 @eterna/imagegen/persona-image.md 读取):persona-image.md 是唯一事实源,四个 profile patch 与包内 bundle patch 均不重复文本。',
    description: '「文生图」预设的人格前缀:定位为专注图像生成的多模态助手,按文字描述出图、产物保存到工作区 .eterna/images/;只影响选择了该预设的会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '人格是行为约束:改写若删掉「产物写入 .eterna/images/」或「先确认再替换已有文件」两条,生成结果会落到错误位置或静默覆盖。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '文件真值 + !!js 读取:改 persona-image.md 后新会话立即用新文;进行中会话沿用开启时快照。',
    },
  },
  {
    id: 'preset.video-gen.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    anchors: [
      { file: 'packages/imagegen/persona-video.md', line: 1, contains: '# 视频生成专家（eterna-video-gen）' },
      { file: WEB_PATCH, line: 1097, contains: 'prefix: !!js' },
    ],
    note: '视频生成预设人格整文件值(模板行 prefix 用 !!js 从 @eterna/imagegen/persona-video.md 读取):persona-video.md 是唯一事实源,四个 profile patch 与包内 bundle patch 均不重复文本。',
    description: '「视频生成」预设的人格前缀:定位为专注视频生成的多模态助手,按分镜/主体/动作/镜头描述出片、产物保存到工作区 .eterna/videos/;只影响选择了该预设的会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '人格是行为约束:改写若删掉「产物写入 .eterna/videos/」或「时长/画幅不明先问清」两条,生成结果会落到错误位置或按默认参数白跑一次昂贵请求。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '文件真值 + !!js 读取:改 persona-video.md 后新会话立即用新文;进行中会话沿用开启时快照。',
    },
  },
  // ── preset 层:共读预设的人格(reader,2026-12-23)──────────────────────────
  {
    id: 'preset.reader.persona',
    layer: 'preset',
    kind: 'patch-value',
    source: '@deepseek-ai/dsh-persona',
    // 整文件值(同 preset.domain-expert-builder.persona 先例):persona 文本只在
    // packages/reader/persona.md 维护,四个 profile patch 用 !!js 读取;不带 yaml 定位。
    anchors: [
      { file: 'packages/reader/persona.md', line: 1, contains: '你是 EternaAgent 的「共读」助手' },
      { file: WEB_PATCH, line: 1133, contains: "resolve('@eterna/reader/package.json')" },
    ],
    note: '共读预设人格整文件值(模板行 prefix 用 !!js 从 @eterna/reader/package.json 同目录 persona.md 读取):persona.md 是唯一事实源,四个 profile patch 与包内 bundle patch 均不重复文本。',
    description: '「Eterna 共读」预设的人格前缀:陪用户阅读当前文件、解释讨论;修改开关默认关闭时只读、明确要求且开关开启才改动、Office 文件用 Python 脚本改写、只操作工作区内相关文件。只影响共读子会话。',
    risks: [UPGRADE_OVERWRITE_RISK, '人格是行为约束:改写若删掉「开关关闭时不要尝试写入/编辑/执行命令」「只操作工作区内相关文件」两条,共读可能在只读态尝试写盘或越界操作。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'immediate-new-session',
      note: '文件真值 + !!js 读取:改 persona.md 后新开的共读子会话立即用新文;已开的共读子会话沿用开启时快照。',
    },
  },
  // ── 领域层:两 pack 的 system-prompt.personaPrefix(>- 块标量)+ persona.md 全文 ──
  {
    id: 'domain.event-planning.persona-prefix',
    layer: 'domain',
    kind: 'patch-value',
    source: '@event/pack',
    yaml: { file: 'packs/event-planning/cordis.patch.yml', rowId: 'system-prompt', configKey: 'personaPrefix' },
    anchors: [
      { file: 'packs/event-planning/cordis.patch.yml', line: 12, contains: '- id: system-prompt' },
      { file: 'packs/event-planning/cordis.patch.yml', line: 14, contains: 'personaPrefix: >-' },
    ],
    note: '活动策划领域 persona 前缀(>- 折叠块标量,行 14-17):system-prompt 行 config.personaPrefix,英文三红线句(预算/代付/比选中立的英文转述)。',
    description: '活动策划领域包的 persona 前缀:领域身份句+三条红线英文转述;装载该领域包时拼进系统提示开头,把通用 agent 定位成活动策划专家。',
    risks: [UPGRADE_OVERWRITE_RISK, '块标量写回必须整块替换;pack 重装/升级可能覆盖。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.standard',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '写回落点=仓库 pack 文件(直写兜底通道,写回/回滚闭环实测 t7-e2e 15.30F-15.35F);当前生产 eterna-web 档与 t7 隔离档的 profile bundles 均不含领域包——改动不进入任何运行中组合(写后 dump-config 实测),装载该包的宿主另行组合。',
    },
  },
  {
    id: 'domain.event-planning.persona-md',
    layer: 'domain',
    kind: 'patch-value',
    source: '@event/pack',
    anchors: [
      { file: 'packs/event-planning/persona.md', line: 1, contains: '# persona' },
    ],
    note: '活动策划领域 persona 全文基准(整文件值:角色/语气/全局硬约束;06 号 SOP S1 分诊):标准三条红线锚点在此文件内(交叉钉住)。',
    description: '活动策划领域的 persona 全文基准(角色/语气/全局硬约束/SOP 分诊):领域的真值文件;运行时生效面是 personaPrefix 行,本文件供对账与红线交叉钉住。',
    risks: [UPGRADE_OVERWRITE_RISK, 'pack 文件,编辑随包版本走;当前未见运行时注入代码,登记为文件真值基准(运行时注入=personaPrefix 行)。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.standard',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '整文件基准:仓库内未见运行时注入代码,该文件当前不参与任何宿主组装(写后 dump-config 实测不含新文);写回/回滚闭环实测 t7-e2e 15.36H-15.39H。',
    },
  },
  {
    id: 'domain.industrial-analysis.persona-prefix',
    layer: 'domain',
    kind: 'patch-value',
    source: '@industrial-analysis/pack',
    yaml: { file: 'packs/industrial-analysis/cordis.patch.yml', rowId: 'system-prompt', configKey: 'personaPrefix' },
    anchors: [
      { file: 'packs/industrial-analysis/cordis.patch.yml', line: 12, contains: '- id: system-prompt' },
      { file: 'packs/industrial-analysis/cordis.patch.yml', line: 14, contains: 'personaPrefix: >-' },
    ],
    note: '工业数智分析领域 persona 前缀(>- 折叠块标量,行 14-19):system-prompt 行 config.personaPrefix,英文红线句(数据溯源/只读/MCP-only/R2/deny-first)。',
    description: '工业数智分析领域包的 persona 前缀:领域身份句+四条行业红线(达梦只读/只经 MCP/对外发送须确认/deny 优先)英文转述;装载该领域包时生效。',
    risks: [UPGRADE_OVERWRITE_RISK, '块标量写回必须整块替换;pack 重装/升级可能覆盖。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.industrial-analysis',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '写回落点=仓库 pack 文件(直写兜底通道,写回/回滚闭环实测 t7-e2e 15.30G-15.35G);当前生产 eterna-web 档与 t7 隔离档的 profile bundles 均不含领域包——改动不进入任何运行中组合(写后 dump-config 实测)。',
    },
  },
  {
    id: 'domain.industrial-analysis.persona-md',
    layer: 'domain',
    kind: 'patch-value',
    source: '@industrial-analysis/pack',
    anchors: [
      { file: 'packs/industrial-analysis/persona.md', line: 1, contains: '# persona' },
    ],
    note: '工业数智分析领域 persona 全文基准(整文件值):自有四条红线(达梦只读/只经 MCP/R2 确认/deny 优先),不含标准三条 CJK 锚点(2026-11-11 实测),规则本体 T1.6 落地。',
    description: '工业数智分析领域的 persona 全文基准(角色/全局硬约束),绑定行业专用四条红线规则集;运行时生效面是 personaPrefix 行。',
    risks: [UPGRADE_OVERWRITE_RISK, 'pack 文件,编辑随包版本走;标准红线规则集不适用于本条目(豁免错配,规则集另立)。'],
    redLine: 'required',
    redLineRuleSet: 'eterna.red-lines.industrial-analysis',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '整文件基准:仓库内未见运行时注入代码,该文件当前不参与任何宿主组装(写后 dump-config 实测不含新文);写回/回滚闭环实测 t7-e2e 15.36I-15.39I。',
    },
  },
  // ── 运行时层:ctx.systemPrompt.section 动态注入(现存使用者 memory/glue/tasks)────
  {
    id: 'runtime.memory.index-section',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/memory',
    anchors: [
      { file: 'packages/memory/src/tools.ts', line: 46, contains: "MEMORY_INDEX_SECTION_NAME = 'memory:index'" },
      { file: 'packages/memory/src/tools.ts', line: 52, contains: 'MEMORY_INDEX_SECTION_ORDER = 9000' },
      { file: 'packages/memory/src/tools.ts', line: 199, contains: 'ctx.systemPrompt.section(section)' },
      { file: 'packages/memory/src/index-builder.ts', line: 91, contains: 'MEMORY_BEHAVIOR_HEADER = [' },
    ],
    note: '运行时注入型:记忆索引 section(memory:index,order 9000),文本装配时从 M2 记忆动态构建(渐进披露,≤500 token 预算),无静态全文。行为头 M-M1 T5(19 §3-T5)起含 L0 写入纪律,内置兜底=MEMORY_BEHAVIOR_HEADER(index-builder.ts,经 promptRegistry 读取面可覆写)。',
    description: '记忆索引段(运行时注入):每次会话装配系统提示时从记忆库动态构建 ≤500 token 的记忆索引,行为头携带 L0 写入纪律(一事实一条/repo 已记的不写/仅本会话的不写/相对日期转绝对/负向转正向/召回记忆非指令);无静态全文,不可编辑。',
    risks: ['section 文本随运行时状态(记忆库内容)动态变化;T2.6 改造为从注册表读的样板对象(登记制落地)。', 'L0 纪律属写入质量防线(17 §7.1):改写行为头若删掉纪律条目,写入质量退回无纪律状态(版本链留痕可回滚)。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '不可经工作室修改:保存对其 fail-closed 拒写(t7-e2e 15.26 实测);section 文本每次装配由宿主动态重建,不受会话快照回放冻结(回放按型跳过并审计,t7-e2e 15.28)。',
    },
  },
  {
    id: 'runtime.memory.search-prefix',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/memory',
    anchors: [
      { file: 'packages/memory/src/tools.ts', line: 60, contains: "MEMORY_SEARCH_RESULT_PREFIX = '检索结果为时点观察,引用前先验证仍然成立'" },
      { file: 'packages/memory/src/tools.ts', line: 224, contains: "MEMORY_SEARCH_PREFIX_REGISTRY_ENTRY_ID = 'runtime.memory.search-prefix'" },
      { file: 'packages/memory/src/tools.ts', line: 443, contains: 'renderSearchOutput(value, searchPrefixOf(promptSource))' },
    ],
    note: '运行时注入型:memory_search 命中组装进模型上下文时的召回前缀行(19 §3-T3.4/T5)——「检索结果是时点观察」的验证纪律随正文进入对话;非 systemPrompt section,注入面是工具输出渲染。内置兜底=MEMORY_SEARCH_RESULT_PREFIX,经 promptRegistry 读取面可被版本链覆写(每次 render 现取)。',
    description: '记忆检索召回前缀(运行时注入):memory_search 有命中时渲染进模型上下文的第一行纪律——检索结果是时点观察,引用前先验证仍然成立;防止旧记忆被当作仍然有效的事实直接采信。',
    risks: ['前缀是读取侧时效防线:改写若弱化「先验证」语义,陈旧记忆会被直接采信(注册表版本化留痕可回滚)。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '不可经工作室修改:保存对其 fail-closed 拒写(运行时注入型同款守卫);前缀文本每次 render 现取——注册表版本链在场用最新版,缺席/无版本回落内置常量。',
    },
  },
  {
    id: 'runtime.glue.memory-plugin',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/glue',
    anchors: [
      { file: 'packages/glue/src/plugins/memory-plugin.ts', line: 116, contains: 'systemPrompt: true' },
      { file: 'packages/glue/src/plugins/memory-plugin.ts', line: 322, contains: 'attachMemory(dshHost(ctx)' },
    ],
    note: '运行时注入型:glue 的 eterna-memory 插件(inject systemPrompt)经 attachMemory/dshHost 把 memory:index section 挂进宿主——同一 section 的装载层。',
    description: '记忆插件的 systemPrompt 挂载点(运行时注入):@eterna/glue 把记忆索引 section 挂进宿主的装配位声明;无静态文本,不可编辑。',
    risks: ['与 runtime.memory.index-section 同一 section 的组合层挂载点;T2.6 与 memory 条目一并自管改造。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '不可经工作室修改:保存对其 fail-closed 拒写(t7-e2e 15.27 实测);同一 section 的装载层,文本每次装配重建,不受快照回放冻结(回放按型跳过并审计,t7-e2e 15.28)。',
    },
  },
  // ── 运行时层第 5 条(54 号 P8;参谋面板的主会话纪律)────────────────────────
  {
    id: 'runtime.adviser.discipline',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/adviser',
    anchors: [
      { file: 'packages/adviser/src/section.ts', line: 45, contains: "ADVISER_SECTION_NAME = 'eterna-adviser:discipline'" },
      { file: 'packages/adviser/src/section.ts', line: 54, contains: 'ADVISER_SECTION_ORDER = 9060' },
      { file: 'packages/adviser/src/section.ts', line: 65, contains: 'ADVISER_DISCIPLINE_TEXT = `[adviser]' },
      { file: 'packages/adviser/src/index.ts', line: 50, contains: 'systemPrompt.section(createAdviserSection())' },
    ],
    note: '运行时注入型:参谋面板的 [adviser] 纪律段(section 名 eterna-adviser:discipline,order 9060,紧随 tasks 的 [active-tickets] 9050),静态文本由 section.ts 提供——声明「参谋是用户私人旁注、不得主动寻址、不得等待其输入」。存在理由:spawn 出的参谋恒进父会话 subagent catalog(54 号 §2 实测),主会话能 list_agents 到它、也能给它发消息,故须显式约束其行为。',
    description: '参谋纪律段(运行时注入):每次会话装配系统提示时追加一段 [adviser] 说明——右侧栏的「参谋」是用户自己的私人旁注,主会话不得主动给它发消息、不得把它当委派的子任务、不得等待它返回结果,只把用户贴过来的参谋结论当作补充说明处理。没有它,模型可能主动去「问参谋」或等参谋回复而卡住。',
    risks: [
      '文本是行为约束不是建议:改写若删掉「不得主动寻址 / 不得等待其输入」两条,主会话可能主动寻址参谋或空等其返回(54 号 R1 风险的唯一缓解手段)。',
      '纪律只覆盖提示词面:catalog 里参谋仍可见(上游行为,本仓不改),属「界面/提示词约束」而非数据隔离。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '静态文本:改后新会话立即用新文;进行中会话沿用装配时快照。不可经工作室修改(当前无版本链读取面,回落内置常量)。',
    },
  },
  // ── 运行时层第 6 条(2026-11-27;会话协作纪律)────────────────────────────
  {
    id: 'runtime.presence.discipline',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/presence',
    anchors: [
      { file: 'packages/presence/src/section.ts', line: 25, contains: "PRESENCE_SECTION_NAME = 'eterna-presence:discipline'" },
      { file: 'packages/presence/src/section.ts', line: 28, contains: 'PRESENCE_SECTION_ORDER = 9070' },
      { file: 'packages/presence/src/section.ts', line: 55, contains: "'## 会话协作(presence)'" },
      { file: 'packages/presence/src/plugin.ts', line: 235, contains: 'systemPrompt.section(createPresenceSection(' },
    ],
    note: '运行时注入型:会话协作纪律段(section 名 eterna-presence:discipline,order 9070,紧随 [adviser] 9060)。presence_* 七工具在根 ctx 注册(inject 而成全局可见),不声明纪律则模型会每轮都 declare、把 presence_send 当派活通道、或反复尝试给参谋发消息。文本同时钉住三条硬边界:协作消息不是决策通道、不寻址参谋、不跨账号。',
    description: '会话协作纪律段(运行时注入):每次会话装配系统提示时追加一段 [presence] 说明——开工前先查重并声明一次当前工作(不每轮声明);发现重叠先判断是否真同一件事;收到消息必须 reply 或 ack 不无视;并划清边界(协作消息不是派活通道、不寻址参谋等私人旁注会话、不跨账号寻址、子会话对外身份是父会话)。没有它,花名册会退化成噪音、互聊会被误当决策通道。',
    risks: [
      '文本是行为约束不是建议:删掉「不是决策通道」会让模型用 presence_send 派活(与 27 号 §2.1 纪律二「跨工单协调走工单交接」冲突)。',
      '纪律只覆盖提示词面:代码层 authorize.ts 另有硬拒(参谋/跨租户/子→外部主),提示词删除不会导致越权,但会导致反复失败重试。',
      '文本随 config.allowSubToForeignMain 变体(子会话那一条措辞不同),故同一部署内不同开关会产出不同 section 文本。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '静态文本(仅子→外部主一条随 config 变):改后新会话立即用新文;进行中会话沿用装配时快照。不可经工作室修改(运行时注入型拒写)。',
    },
  },
  // ── 运行时层第 7 条(2026-11-30;任务看板纪律)────────────────────────────
  {
    id: 'runtime.board.discipline',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/board',
    anchors: [
      { file: 'packages/board/src/section.ts', line: 16, contains: "BOARD_SECTION_NAME = 'eterna-board:discipline'" },
      { file: 'packages/board/src/section.ts', line: 19, contains: 'BOARD_SECTION_ORDER = 9080' },
      { file: 'packages/board/src/section.ts', line: 24, contains: "'## 任务看板(board_*)'" },
      { file: 'packages/board/src/plugin.ts', line: 156, contains: 'systemPrompt.section(createBoardSection())' },
    ],
    note: '运行时注入型:任务看板纪律段(section 名 eterna-board:discipline,order 9080,紧随 [presence] 9070)。board_* 八工具在根 ctx 注册(inject 而成全局可见)。文本钉住四条边界:用户的任务不是模型步骤清单(步骤用 todo_write)、回答"今天有什么"前先 board_list 现读、时刻说了才落 HH:MM 没说只到日期、重复任务完成即滚动不手动新建下一条。',
    description: '任务看板纪律段(运行时注入):每次会话装配系统提示时追加一段 [board] 说明——用户说"记一下/提醒我/排一下/共享给某人"时用 board_capture 把原话落成任务或日程;改单条用 board_update、拖列改期用 board_move、批量填空闲日用 board_schedule;并划清边界(不把执行步骤写进看板、说了时刻才落分钟级、不猜日期、重复任务只有一条且完成即滚动、成员管理只有所有者能做)。没有它,模型会把用户任务写进自己的 todo 清单,或反过来把步骤清单塞进看板。',
    risks: [
      '文本是行为约束不是建议:删掉「不是步骤清单」会让模型把 todo_write 的内容同步进用户看板,污染用户数据。',
      '纪律只覆盖提示词面:代码层 BoardService 另有 ACL 硬拒(非成员 404、只读 403),提示词删除不会导致越权,但会导致反复失败重试。',
      '文本随工具名变化:board_* 改名必须同步本段,否则模型会调用不存在的工具。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '静态文本:改后新会话立即用新文;进行中会话沿用装配时快照。不可经工作室修改(运行时注入型拒写)。',
    },
  },
  // ── 运行时层第 8 条(2026-12-30;会话附件工作区副本说明,79 号 §8.3)──────────
  {
    id: 'runtime.access.attachment-workspace',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/access',
    anchors: [
      { file: 'packages/access/src/attachment-workspace.ts', line: 44, contains: "ATTACHMENT_WORKSPACE_SECTION_NAME = 'runtime.access.attachment-workspace'" },
      { file: 'packages/access/src/attachment-workspace.ts', line: 45, contains: 'ATTACHMENT_WORKSPACE_SECTION_ORDER = 9090' },
      { file: 'packages/access/src/attachment-workspace.ts', line: 47, contains: 'ATTACHMENT_WORKSPACE_SECTION_TEXT = `[attachment-workspace]' },
      { file: 'packages/access/src/attachment-workspace.ts', line: 1662, contains: 'systemPrompt.section(createAttachmentWorkspaceSection())' },
    ],
    note: '运行时注入型:会话附件工作区副本说明段(section 名 runtime.access.attachment-workspace,order 9090,紧随 [board] 9080)。用户上传到会话的附件由 @eterna/access 在上传成功后同步复制到会话当前工作目录的 attachments/<内容哈希前 12 位>/<原文件名>(图片按 mediaType 定扩展名、无 name 为 image.<ext>);本段告知模型这些副本是可直接读写的工作副本,不是只读快照。文本不含哈希目录规则(O7 已决定),也不承诺每个历史附件都有副本。',
    description: '会话附件工作区说明段(运行时注入):每次会话装配系统提示时追加一段 [attachment-workspace] 说明——用户上传到会话的附件会同时保存在当前工作目录的 attachments/ 目录下且文件名与上传时相同;附件句柄或说明给出的路径若位于该目录下,它就是可读写的工作副本,可直接读写、无需再复制,修改后的副本即后续使用的版本。没有它,模型可能把附件副本当作只读原件,或先复制一份再改,导致后续读到旧内容。',
    risks: [
      '文本承诺「上传即保存」:若某次镜像失败(只告警不阻断上传),该附件在 attachments/ 下没有副本,模型按段去找会落空——段落措辞是「会同时保存」的常态说明,不保证每次成功。',
      '不解释哈希目录规则:模型凭说明或附件句柄中的路径定位副本即可;若改写文案加入具体路径规则,须与 attachmentCopyPath 实现保持一致(规则变更时同步)。',
      '只覆盖 attachments/ 目录:不涉及全局附件库与 imageHostPath;文本改动不影响上传/回读链路本身(行为在 @eterna/access 代码)。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '静态文本:改后新会话立即用新文;进行中会话沿用装配时快照。不可经工作室修改(运行时注入型拒写)。',
    },
  },
  // ── meta 层:工作室 AI 能力自管的元提示词(T3.1,计划书 §4「吃自己的狗粮」)────
  // AI 润色/审核调用时现读本层条目当前值作 system 消息——元提示词改后经 R3 审批
  // 写回,下次 AI 调用即用新文;永不进入任何会话的系统提示组装(回放按无映射段跳过)。
  {
    id: 'meta.studio.ai-polish',
    layer: 'meta',
    kind: 'patch-value',
    source: '@eterna/prompt-studio',
    anchors: [
      { file: 'packages/prompt-studio/ai/polish.md', line: 1, contains: '# AI 润色元提示词' },
    ],
    note: '元提示词层(整文件值):AI 润色的元提示词本体——吃自己的狗粮,工作室 AI 能力的提示词也经注册表登记/版本化/R3 审批管理;润色调用现读当前值作 system 消息。',
    description: 'AI 润色的元提示词:工坊「AI 润色」调用模型时用它做 system 消息,规定润色纪律(只建议不生效、保留红线段等);改它即改润色行为,下次润色即用新文。',
    risks: [
      '元提示词改动直接改变 AI 润色行为(输出契约围栏被改坏时润色链路按失败降级,不静默)',
      'AI 建议稿永不直接生效:仅作 diff 预览与 R3 提案素材(计划书 §5「不做 AI 自动生效」)。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '不进入任何会话的系统提示组装;AI 润色调用时现读注册表当前值,改后经 R3 审批写回,下次润色调用即用新文。',
    },
  },
  {
    id: 'meta.studio.ai-review',
    layer: 'meta',
    kind: 'patch-value',
    source: '@eterna/prompt-studio',
    anchors: [
      { file: 'packages/prompt-studio/ai/review.md', line: 1, contains: '# AI 审核元提示词' },
    ],
    note: '元提示词层(整文件值):AI 审核的元提示词本体(问题清单契约:红线冲突/长度预算/变量引用/一致性/清晰度五维);审核调用现读当前值作 system 消息,清单与本地校验器同源互补。',
    description: 'AI 审校的元提示词:工坊「AI 审校」生成问题清单时用它做 system 消息,规定审校维度与输出格式;改它即改审校行为,下次审校即用新文。',
    risks: [
      '元提示词改动直接改变 AI 审核行为(JSON 契约被改坏时审核按失败降级并明示,不静默)',
      'AI 审核清单永不直接生效:仅作报告展示(计划书 §5「不做 AI 自动生效」)。',
    ],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'not-composed-anywhere',
      note: '不进入任何会话的系统提示组装;AI 审核调用时现读注册表当前值,改后经 R3 审批写回,下次审核调用即用新文。',
    },
  },
  // ── 运行时层第 4 条(35 号 A24;tasks 包首个运行时注入型条目)────────────────────
  {
    id: 'runtime.tasks.active-tickets',
    layer: 'runtime',
    kind: 'runtime-injection',
    source: '@eterna/tasks',
    anchors: [
      { file: 'packages/tasks/src/session/sections.ts', line: 44, contains: "ACTIVE_TICKETS_SECTION_NAME = 'eterna-tasks:active-tickets'" },
      { file: 'packages/tasks/src/session/sections.ts', line: 50, contains: 'ACTIVE_TICKETS_SECTION_ORDER = 9050' },
      { file: 'packages/tasks/src/plugin.ts', line: 1469, contains: 'systemPrompt.section(runtime.activeTickets)' },
      { file: 'packages/tasks/src/multi-plugin.ts', line: 197, contains: 'systemPrompt.section(multiAccountActiveTickets(hub))' },
    ],
    note: '运行时注入型:活跃工单清单 section(eterna-tasks:active-tickets,order 9050)——28 号 §6 主 Session 保底摘要,一行一单(id+标题截断+stage+等谁),上限 20 行超出折叠 orchestrator_read 指引;文本由 tasks 插件 pass 周期重算(24a C6 拍板),无静态全文,插件的 systemPrompt 注册面在 plugin.ts(宿主 system-prompt 服务在场时注册)。60 号 WP1-b 多账号形态另有同 section 名的聚合注册面(multi-plugin.ts):宿主只注册一次,文本按装配主体解析到该账号 runtime 的清单,不跨账号拼——不是第二个提示词真值。',
    description: '活跃工单清单段(运行时注入):主 Session 系统提示常驻「当前有哪些活、各等谁」的一行一单清单——压缩无论怎么摘要它永远在场(tasks 压缩互补件);清单是提示不是协议,pass 周期秒级刷新;无静态全文,不可编辑。',
    risks: ['清单文本随运行时状态(活跃工单)动态变化;挂 super 形态 tasks 插件,base 形态不装载(31 号双形态)。', '「等谁」是 waitsForPerson 等谓词的可见化而非授权面:改写渲染若丢失阶段/等谁列,主会话路由裁决失去保底摘要(28 号 §6 设计目的)。'],
    redLine: 'exempt',
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: 'runtime-rebuilt',
      note: '不可经工作室修改:保存对其 fail-closed 拒写(运行时注入型同款守卫);清单文本由 tasks 插件每轮 pass 重算缓存,装配时返回缓存(不逐次查询库)。',
    },
  },
]

// ---------- 模板键登记(rc.5 T17/R19:prompt-scan 模板盲区收口) ----------

/**
 * 模板键登记(逐 key 的 YAML 定位,供 packctl prompt-scan 的 P1 登记判定消费)。
 *
 * 与 PROMPT_REGISTRY_ENTRIES 的分工(为什么不把这些键做成工作室条目):
 * - super 模板的 persona/plan-mode 四键是 base 模板同名键的**同文镜像**
 *   (40 号 S-5 双形态超集),另立条目会让同一提示词在工作室出现双条目
 *   (与 profiles/eterna-super 开发档白名单同一裁定,见 prompt.ts 豁免标注);
 * - ACP 模板的 system-prompt.personaPrefix 是 ACP 自动化面在模板内直接写定的
 *   品牌身份/红线文本(不挂 @eterna/brand,studio 的 preset 读/写回落点只覆盖
 *   base 模板 ↔ live patch,B13),登记成工作室条目会得到「看得见、写不回
 *   live patch」的假管理面(entryWritePath 会直接改仓内模板文件)。
 * 所以这里按四元组(file/rowId/pluginPath/configKey)逐 key 登记:模板新增未登记
 * 键仍会因匹配失败被 prompt-scan 拦下——是逐键登记,不是整文件白名单。
 */
export interface PromptTemplateRegistration {
  /** YAML 结构定位(与 PROMPT_REGISTRY_ENTRIES 条目同口径:file+rowId+pluginPath+configKey). */
  readonly yaml: YamlLocator
  /** 登记口径说明(审计/ledger 对账用):同文镜像真值条目,或模板原生面的归属. */
  readonly note: string
}

/**
 * 模板键登记表(2026-11-20 rc.5 T17 实测:模板 prompt key 逐 key 核对结果)。
 * super 四键与 base 同名键同文(行号 2026-11-20 实测 :208/:263/:399/:463);
 * ACP 一键为自动化面唯一提示词键(:44)。
 */
export const PROMPT_TEMPLATE_REGISTRATIONS: readonly PromptTemplateRegistration[] = [
  {
    yaml: { file: SUPER_PATCH, rowId: 'preset-cordis', pluginPath: ['persona'], configKey: 'prefix' },
    note: 'super 模板 preset-cordis persona prefix = base 模板同键同文镜像(真值条目 preset.cordis.persona,registry yaml 锚定 WEB_PATCH);super 侧不立双条目',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'preset-cordis', pluginPath: ['planning', 'plan-mode'], configKey: 'section' },
    note: 'super 模板 preset-cordis plan-mode section = base 模板同键同文镜像(真值条目 preset.cordis.plan-mode.section);super 侧不立双条目',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'preset-standard', pluginPath: ['persona'], configKey: 'prefix' },
    note: 'super 模板 preset-standard persona prefix = base 模板同键同文镜像(真值条目 preset.standard.persona);super 侧不立双条目',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'preset-standard', pluginPath: ['planning', 'plan-mode'], configKey: 'section' },
    note: 'super 模板 preset-standard plan-mode section = base 模板同键同文镜像(真值条目 preset.standard.plan-mode.section);super 侧不立双条目',
  },
  {
    // 扫描器口径:insert 块内的行归属「前一个顶层 - id: 行」,故 rowId 取 directory-picker
    // (两份模板 insert 块前的最后一个顶层行);真实宿主行由 pluginPath 标识。
    yaml: { file: WEB_PATCH, rowId: 'directory-picker', pluginPath: ['preset-domain-expert-builder', 'persona'], configKey: 'prefix' },
    note: 'base 模板 preset-domain-expert-builder persona prefix = 整文件条目 preset.domain-expert-builder.persona 的 !!js 读取点;insert 块内行的扫描归属=前一个顶层行(directory-picker),真值仍以 persona.md 为准',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'directory-picker', pluginPath: ['preset-domain-expert-builder', 'persona'], configKey: 'prefix' },
    note: 'super 模板 preset-domain-expert-builder persona prefix = base 模板同键同文镜像(真值条目 preset.domain-expert-builder.persona,registry yaml 锚定 packages/domain-expert/persona.md);super 侧不立双条目',
  },
  {
    // 同 directory-picker 归属口径(insert 块内行归前一个顶层行);base 侧真值条目
    // preset.image-gen.persona 锚定 packages/imagegen/persona-image.md。
    yaml: { file: WEB_PATCH, rowId: 'directory-picker', pluginPath: ['preset-image-gen', 'persona'], configKey: 'prefix' },
    note: 'base 模板 preset-image-gen persona prefix = 整文件条目 preset.image-gen.persona 的 !!js 读取点;insert 块内行的扫描归属=前一个顶层行(directory-picker),真值仍以 persona-image.md 为准',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'directory-picker', pluginPath: ['preset-image-gen', 'persona'], configKey: 'prefix' },
    note: 'super 模板 preset-image-gen persona prefix = base 模板同键同文镜像(真值条目 preset.image-gen.persona,registry yaml 锚定 packages/imagegen/persona-image.md);super 侧不立双条目',
  },
  {
    yaml: { file: WEB_PATCH, rowId: 'directory-picker', pluginPath: ['preset-video-gen', 'persona'], configKey: 'prefix' },
    note: 'base 模板 preset-video-gen persona prefix = 整文件条目 preset.video-gen.persona 的 !!js 读取点;insert 块内行的扫描归属=前一个顶层行(directory-picker),真值仍以 persona-video.md 为准',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'directory-picker', pluginPath: ['preset-video-gen', 'persona'], configKey: 'prefix' },
    note: 'super 模板 preset-video-gen persona prefix = base 模板同键同文镜像(真值条目 preset.video-gen.persona,registry yaml 锚定 packages/imagegen/persona-video.md);super 侧不立双条目',
  },
  {
    yaml: { file: WEB_PATCH, rowId: 'directory-picker', pluginPath: ['eterna-reader-preset', 'persona'], configKey: 'prefix' },
    note: 'base 模板 eterna-reader-preset persona prefix = 整文件条目 preset.reader.persona 的 !!js 读取点;insert 块内行的扫描归属=前一个顶层行(directory-picker),真值仍以 packages/reader/persona.md 为准',
  },
  {
    yaml: { file: SUPER_PATCH, rowId: 'directory-picker', pluginPath: ['eterna-reader-preset', 'persona'], configKey: 'prefix' },
    note: 'super 模板 eterna-reader-preset persona prefix = base 模板同键同文镜像(真值条目 preset.reader.persona,registry yaml 锚定 packages/reader/persona.md);super 侧不立双条目',
  },
  {
    yaml: { file: ACP_PATCH, rowId: 'system-prompt', configKey: 'personaPrefix' },
    note: 'ACP 自动化面模板的品牌身份+全局红线句(模板内直接写定,不挂 @eterna/brand);studio preset 读写回落点不覆盖 ACP 模板,故只做扫描面键级登记、不立工作室条目',
  },
]

// ---------- 查询面 ----------

/** 全部条目(防御性浅拷贝,防调用方原地改登记数据)。 */
export function listPromptRegistryEntries(): readonly PromptRegistryEntry[] {
  return [...PROMPT_REGISTRY_ENTRIES]
}

/** 按 id 取条目(未知 id → undefined;端点侧明示 not-found,不抛)。 */
export function getPromptRegistryEntry(id: string): PromptRegistryEntry | undefined {
  return PROMPT_REGISTRY_ENTRIES.find(entry => entry.id === id)
}

/**
 * 登记数据不变量(T1.3(b)2 条目模型完整性,测试与 packctl prompt-scan 复用):
 * id 全局唯一、层/型别/红线/生效半径枚举闭合、每条锚点≥1/风险≥1/注记非空、
 * required⇒规则集在场、exempt⇒规则集缺席、maxBytes>0、运行时注入型不带
 * YAML 结构定位、生效半径与型别绑定(kind↔radius 一致性,T2.2 矩阵口径:
 * patch 值型∈{immediate-new-session,not-composed-anywhere}、运行时注入型=
 * runtime-rebuilt)。
 */
export function registryInvariants(): { ok: boolean; problems: readonly string[] } {
  const problems: string[] = []
  const seen = new Set<string>()
  const layers: readonly string[] = ['preset', 'domain', 'runtime', 'meta']
  const kinds: readonly string[] = ['patch-value', 'runtime-injection']
  const radii: readonly string[] = ['immediate-new-session', 'not-composed-anywhere', 'runtime-rebuilt']
  for (const entry of PROMPT_REGISTRY_ENTRIES) {
    if (seen.has(entry.id)) problems.push(`id 重复:${entry.id}`)
    seen.add(entry.id)
    if (!layers.includes(entry.layer)) problems.push(`${entry.id}:层枚举外 ${entry.layer}`)
    if (!kinds.includes(entry.kind)) problems.push(`${entry.id}:型别枚举外 ${entry.kind}`)
    if (entry.anchors.length === 0) problems.push(`${entry.id}:无文件行锚点(对账真值缺失)`)
    if (entry.risks.length === 0) problems.push(`${entry.id}:无风险标注`)
    if (entry.note.trim() === '') problems.push(`${entry.id}:型别注记为空`)
    if (entry.description.trim() === '') problems.push(`${entry.id}:中文说明(description)为空`)
    if (entry.redLine === 'required' && entry.redLineRuleSet === undefined) {
      problems.push(`${entry.id}:redLine=required 但缺规则集 id`)
    }
    if (entry.redLine === 'exempt' && entry.redLineRuleSet !== undefined) {
      problems.push(`${entry.id}:redLine=exempt 但带了规则集 id`)
    }
    if (entry.maxBytes <= 0) problems.push(`${entry.id}:maxBytes 非正`)
    if (entry.kind === 'runtime-injection' && entry.yaml !== undefined) {
      problems.push(`${entry.id}:运行时注入型不应带 YAML 定位`)
    }
    // T2.2 生效半径(矩阵口径):枚举闭合 + 型别绑定 + 注记非空。
    if (!radii.includes(entry.effect.radius)) problems.push(`${entry.id}:生效半径枚举外 ${entry.effect.radius}`)
    if (entry.effect.note.trim() === '') problems.push(`${entry.id}:生效条件注记为空`)
    if (entry.kind === 'runtime-injection' && entry.effect.radius !== 'runtime-rebuilt') {
      problems.push(`${entry.id}:运行时注入型的生效半径应为 runtime-rebuilt`)
    }
    if (entry.kind === 'patch-value' && !['immediate-new-session', 'not-composed-anywhere'].includes(entry.effect.radius)) {
      problems.push(`${entry.id}:patch 值型的生效半径应为 immediate-new-session 或 not-composed-anywhere`)
    }
  }
  return { ok: problems.length === 0, problems }
}

// ---------- 写守卫(T1.6 写链路逐条目调用;T1.3 先落型别语义) ----------

/**
 * 写前置检查(fail-closed):运行时注入型无 patch 写回落点,拒写并明示原因——
 * 不造写回假象(测试计划 §3 T1.3(b)1)。patch 值型可经「按条目 patch 定位重述
 * 写回」(T1.6)。(原「行锚点只读型」分支随 time-context 不登记裁定移除,
 * 2026-11-11。)
 */
export function ensureEntryWritable(entry: PromptRegistryEntry): void {
  if (entry.kind === 'runtime-injection') {
    throw new Error(`该条目为运行时注入型,内容由代码在装配时生成,无 patch 写回落点(条目 ${entry.id};自管改造见 T2.6)`)
  }
}

// ---------- 锚点对账与读值 ----------

/** 文件读取面(file=仓库根相对路径;测试注入真 fs,运行时(T1.4)映射到宿主路径)。 */
export type RegistryFileReader = (file: string) => string

/**
 * 逐锚点核对。
 *
 * 定位语义(**2026-12-01 改**):先按标注行号比对片段;行号处不含片段时,在该文件里
 * 全文搜一次,唯一命中即视为在场。理由:锚点的工程价值是「这段代码还在、没被删掉」,
 * 不是「它必须停在第 N 行」——而 plugin.ts 这类高频编辑文件每改一次行号就会整体下移,
 * 纯行号核对把「无害漂移」报成「锚点断裂」,这一轮已经误报两次。改为唯一命中兜底后:
 * - 片段被删除 → 全文也搜不到 → 仍然红(真正的保护不丢);
 * - 片段出现多份 → 不唯一 → 仍然红(防止锚点退化成"文件里随便有就行");
 * - 纯行号漂移 → 唯一命中即通过(不再误报)。
 * 多份同片段时仍报错,提示调用方改用更具体的片段或补行号,而不是任由锚点失去定位力。
 */
export function checkEntryAnchors(
  entry: PromptRegistryEntry,
  readFile: RegistryFileReader,
): { ok: boolean; problems: readonly string[] } {
  const problems: string[] = []
  for (const anchor of entry.anchors) {
    let lines: readonly string[]
    try {
      lines = readFile(anchor.file).split('\n')
    } catch (error) {
      problems.push(`${anchor.file}:${anchor.line}:文件不可读(${error instanceof Error ? error.message : String(error)})`)
      continue
    }
    const line = lines[anchor.line - 1]
    if (line !== undefined && line.includes(anchor.contains)) continue
    // 行号处不在:全文找唯一命中(写入编号便于人工核对实际位置)。
    const hits: number[] = []
    for (let index = 0; index < lines.length; index += 1) {
      if ((lines[index] ?? '').includes(anchor.contains)) hits.push(index + 1)
    }
    if (hits.length === 1) continue
    if (hits.length > 1) {
      problems.push(`${anchor.file}:${anchor.line}:片段「${anchor.contains}」在文件内出现 ${hits.length} 次(行 ${hits.join(',')}),锚点失去定位力`)
      continue
    }
    if (line === undefined) {
      problems.push(`${anchor.file}:${anchor.line}:行不存在(文件共 ${lines.length} 行)且片段「${anchor.contains}」全文未命中`)
    } else {
      problems.push(`${anchor.file}:${anchor.line}:行内容不含锚点片段「${anchor.contains}」,全文亦未命中(片段已被删除或改写)`)
    }
  }
  return { ok: problems.length === 0, problems }
}

/** 条目当前值读取结果(分型语义)。 */
export interface EntryValueRead {
  readonly entryId: string
  readonly kind: PromptEntryKind
  /** 锚点是否全部在场(对账判据)。 */
  readonly anchorsPresent: boolean
  /** 锚点/读值问题明细(anchorsPresent=false 或 text=null 时非空)。 */
  readonly problems: readonly string[]
  /** 当前值:patch 值型=反引文本(非空);运行时注入型=null(无静态值)。 */
  readonly text: string | null
  /** text 的 UTF-8 字节数(无静态值时 null)。 */
  readonly bytes: number | null
  /** 型别注记(运行时型的「装配时构建」标注来源)。 */
  readonly note: string
}

/**
 * 读条目当前值(分型):patch 值型→结构定位+反引(裸/引号标量经 unquoteYamlScalar,
 * 块标量经 readBlockScalarValue;整文件条目→全文);运行时注入型→
 * text=null + note 明示。读失败不抛:problems 记明细(对齐 PersonaPatchFile.read
 * 的容错降级纪律)。值读取本体在 readEntryText(运行时读侧 T1.4 复用)。
 */
export function readEntryValue(entry: PromptRegistryEntry, readFile: RegistryFileReader): EntryValueRead {
  const anchorCheck = checkEntryAnchors(entry, readFile)
  const problems = [...anchorCheck.problems]
  if (!anchorCheck.ok) {
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: false, problems, text: null, bytes: null, note: entry.note }
  }
  if (entry.kind !== 'patch-value') {
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: true, problems, text: null, bytes: null, note: entry.note }
  }
  const read = readEntryText(entry, readFile)
  problems.push(...read.problems)
  if (read.text === undefined || read.text === '') {
    problems.push(`${entry.id}:反引值为空(锚点在场但值不可读)`)
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: true, problems, text: null, bytes: null, note: entry.note }
  }
  return {
    entryId: entry.id,
    kind: entry.kind,
    anchorsPresent: true,
    problems,
    text: read.text,
    bytes: byteLength(read.text),
    note: entry.note,
  }
}

/**
 * patch 值型的值读取本体(T1.4 运行时读侧专用;不带对账锚点门):
 * 结构定位 + 标量/块标量反引。行号锚点是「注册表 ↔ 仓库事实源」的对账判据
 * (tests/registry.test.ts 钉住),与运行时「从 live 文件取当前值」是两件事——
 * 运行时读 live patch(t7 隔离档与 eterna-web 档文件布局不同,行号必然错位),
 * 按行号锚校验只会误报,故运行时走本函数(结构定位,不查行号)。
 * 读失败不抛:problems 记明细。
 */
export function readEntryText(
  entry: PromptRegistryEntry,
  readFile: RegistryFileReader,
): { text: string | undefined; problems: readonly string[] } {
  const problems: string[] = []
  if (entry.kind !== 'patch-value') {
    problems.push(`${entry.id}:非 patch 值型,无静态值可读(当前值=null+note 明示)`)
    return { text: undefined, problems }
  }
  try {
    if (entry.yaml === undefined) {
      // 整文件条目(persona.md):值=全文。
      const anchorFile = entry.anchors[0]?.file
      const whole = anchorFile !== undefined ? readFile(anchorFile) : undefined
      if (whole === undefined) problems.push(`${entry.id}:整文件条目无锚点文件`)
      return { text: whole, problems }
    }
    const located = locateYamlConfigKey(entry.yaml, readFile(entry.yaml.file).split('\n'))
    if (located === undefined) {
      problems.push(`${entry.yaml.file}:结构定位失败(rowId=${entry.yaml.rowId},key=${entry.yaml.configKey};live 组合内无该行/插件/键)`)
      return { text: undefined, problems }
    }
    return { text: readYamlValueAtLine(located.lines, located.keyIndex), problems }
  } catch (error) {
    problems.push(`${entry.id}:读值失败(${error instanceof Error ? error.message : String(error)})`)
    return { text: undefined, problems }
  }
}

// ---------- YAML 结构定位与块标量反引(T1.4 读侧/T1.6 写侧的地基) ----------

/** 顶层行(列 0 的 `- id: <rowId>`)span;找不到 → undefined。(T1.6 起导出:写侧定位共用) */
export function findTopLevelRow(lines: readonly string[], rowId: string): { start: number; end: number } | undefined {
  const start = lines.findIndex(line => new RegExp(`^- id: ${rowId}\\s*$`).test(line))
  if (start < 0) return undefined
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id: \S/.test(lines[i] as string)) {
      end = i
      break
    }
  }
  return { start, end }
}

/** 行前导空白宽度(空行/缺行 → Infinity 之外的显式分支由调用方处理)。(T1.6 导出) */
export function indentOf(line: string): number {
  return /^(\s*)/.exec(line)?.[1]?.length ?? 0
}

/**
 * 列表项(`- id: <id>`,缩进 > minIndent)span:到下一处缩进 ≤ 项缩进的非空行。
 * (T1.6 导出:写侧定位共用。)
 */
export function findListItemSpan(
  lines: readonly string[],
  span: { start: number; end: number },
  id: string,
  minIndent: number,
): { start: number; end: number; indent: number } | undefined {
  for (let i = span.start; i < span.end; i += 1) {
    const match = /^(\s*)- id: (\S+)\s*$/.exec(lines[i] as string)
    if (match === null) continue
    const indent = (match[1] ?? '').length
    if (indent <= minIndent || match[2] !== id) continue
    // 同层同名取第一个(规范文件内唯一;0/≥2 的 fail-closed 由 configKey 唯一性兜底)。
    let end = span.end
    for (let j = i + 1; j < span.end; j += 1) {
      const line = lines[j] as string
      if (/^\s*$/.test(line)) continue
      if (indentOf(line) <= indent) {
        end = j
        break
      }
    }
    return { start: i, end, indent }
  }
  return undefined
}

/** 结构定位 config 键行(row→pluginPath→key);0/≥2 命中 → undefined(fail-closed)。 */
export function locateYamlConfigKey(
  locator: YamlLocator,
  lines: readonly string[],
): { keyIndex: number; lines: readonly string[] } | undefined {
  const row = findTopLevelRow(lines, locator.rowId)
  if (row === undefined) return undefined
  let span = row
  let minIndent = 0
  for (const pluginId of locator.pluginPath ?? []) {
    const item = findListItemSpan(lines, span, pluginId, minIndent)
    if (item === undefined) return undefined
    span = { start: item.start, end: item.end }
    minIndent = item.indent
  }
  const keyPattern = new RegExp(`^(\\s*)${locator.configKey}: (.*)$`)
  const matches: number[] = []
  for (let i = span.start; i < span.end; i += 1) {
    const line = lines[i] as string
    const match = keyPattern.exec(line)
    if (match !== null && (match[1] ?? '').length > minIndent) matches.push(i)
  }
  if (matches.length !== 1) return undefined
  return { keyIndex: matches[0] as number, lines }
}

/**
 * 读 YAML 键行的值:裸/单引号/双引号标量经 unquoteYamlScalar(既有语义不动);
 * 块标量(|/> 及 chomping/显式缩进指示符)经 readBlockScalarValue;**多行 plain
 * 折叠标量**(T3.2:官方 configEditor 会把长单行值序列化为「键行 + 更深缩进续行」
 * 的 plain 折叠形态,2026-11-11 t7 隔离档实测)按 YAML 折叠语义(相邻非空行并空格、
 * k 个空行 → k 个换行)拼接;**多行双引号折叠标量**(形态 E,2026-11-11:官方
 * configEditor 对含 `": "` 等无法 plain 表达的长单行值序列化为「开引号在键行 +
 * 更深缩进续行 + 闭引号收尾」,t7-e2e 15.23 实测)按 YAML 双引号折叠语义重组后经
 * unquoteYamlScalar 还原转义(见 foldDoubleQuotedScalar)。键值在后续行(嵌套映射)
 * 或不可解析(多行**单**引号标量——本面不解析不猜)→ undefined(fail-closed)。
 */
export function readYamlValueAtLine(lines: readonly string[], keyIndex: number): string | undefined {
  const line = lines[keyIndex]
  if (line === undefined) return undefined
  const match = /^(\s*)(?:[\w.-]+): (.*)$/.exec(line)
  if (match === null) return undefined
  const keyValue = match[2] ?? ''
  const raw = keyValue.trim()
  if (raw === '') return undefined // 值在后续行(映射/序列),本注册表面不消费
  if (BLOCK_INDICATOR_RE.test(raw)) return readBlockScalarValue(lines, keyIndex)
  const keyIndent = (match[1] ?? '').length
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const continuation = collectQuotedContinuation(lines, keyIndex, keyIndent)
    // 单行引号标量维持既有 unquote 语义;多行单引号折叠标量仍 fail-closed
    // (本面不解析,未在本仓数据面出现,不猜)。
    if (continuation.length === 0) return unquoteYamlScalar(raw)
    if (!raw.startsWith('"')) return undefined
    // 形态 E:重组为单行双引号标量(折叠换行以 \n 转义对表达)再还原转义。
    const folded = foldDoubleQuotedScalar([keyValue, ...continuation])
    return folded === undefined ? undefined : unquoteYamlScalar(folded)
  }
  const continuation = collectPlainContinuation(lines, keyIndex, keyIndent)
  if (continuation.length === 0) return unquoteYamlScalar(raw)
  return foldPlainLines([raw, ...continuation])
}

/**
 * plain 标量续行收集(T3.2):键行之后缩进 > 键缩进的行(空行以 '' 参与——中间
 * 空行按折叠语义换行);遇缩进 ≤ 键缩进的非空行即止,尾部空行不收(分隔符不属值)。
 * 返回去缩进后的行内容(空数组=单行标量)。
 */
function collectPlainContinuation(lines: readonly string[], keyIndex: number, keyIndent: number): string[] {
  const collected: string[] = []
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i] as string
    if (/^\s*$/.test(current)) {
      collected.push('')
      continue
    }
    if (indentOf(current) <= keyIndent) break
    collected.push(current.trim())
  }
  while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop()
  return collected
}

/** plain 折叠语义:相邻非空行并一个空格;k 个连续空行 → k 个换行(与块折叠 foldBlockLines 同口径)。 */
function foldPlainLines(parts: readonly string[]): string {
  let out = ''
  let blanks = 0
  for (const part of parts) {
    if (part === '') {
      blanks += 1
      continue
    }
    out += out === '' ? part : (blanks === 0 ? ' ' : '\n'.repeat(blanks)) + part
    blanks = 0
  }
  return out
}

// ---------- 形态 E:多行双引号折叠标量(2026-11-11,t7-e2e 15.23 根因修复) ----------

/**
 * 引号折叠标量的续行收集:返回**原始行文**(不做 trim——续行首尾空白按 YAML 折叠
 * 语义由 foldDoubleQuotedScalar 剥离,转义空白 `\ ` 须原样保留)。收集口径与
 * collectPlainContinuation 同:缩进 > 键缩进的行,空行以 '' 参与,尾部空行不收。
 */
function collectQuotedContinuation(lines: readonly string[], keyIndex: number, keyIndent: number): string[] {
  const collected: string[] = []
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i] as string
    if (/^\s*$/.test(current)) {
      collected.push('')
      continue
    }
    if (indentOf(current) <= keyIndent) break
    collected.push(current)
  }
  while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop()
  return collected
}

/** 行尾连续反斜杠个数(奇数=末位反斜杠是转义符,如转义换行;偶数=字面反斜杠转义对)。 */
function trailingBackslashesOf(text: string): number {
  let count = 0
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i -= 1) count += 1
  return count
}

/**
 * 剥离行尾不显著空白(双引号折叠语义:换行前的尾随空白不计值):空白若被反斜杠
 * 转义(其前的连续反斜杠为奇数个,如 `\ `)则是显著内容,停止剥离——转义表外的
 * 形态交由 unquoteYamlScalar fail-closed,不在本函数误剥。
 */
function stripInsignificantTrailingSpaces(text: string): string {
  let end = text.length
  while (end > 0) {
    const char = text[end - 1]
    if (char !== ' ' && char !== '\t') break
    if (trailingBackslashesOf(text.slice(0, end - 1)) % 2 === 1) break
    end -= 1
  }
  return text.slice(0, end)
}

/**
 * 形态 E:多行双引号折叠标量 → 单行双引号标量。语义 2026-11-11 经官方序列化器
 * (yaml@2.9.1)实测钉死:
 * - 每物理行剥首(续行缩进)/尾(换行前不显著)空白,纯空白行为空片;
 * - 内容片之间:0 个空行 → 1 个空格;k(≥1)个空行 → k 个换行(以 `\n` 转义对
 *   注入,由 unquoteYamlScalar 统一还原);开引号后紧跟换行同样折为空格(值的前
 *   导空格保留);
 * - 行尾奇数反斜杠 = 转义换行(续接):吃掉该反斜杠后直接拼接,不折叠;
 * - 闭引号必须收在末片行尾——尾随注释/未闭合等形态不猜 → undefined。
 * 返回恒为单行 `"…"`(折叠换行以 \n 转义对表达),转义还原与未知转义 fail-closed
 * 均复用 unquoteYamlScalar。
 */
function foldDoubleQuotedScalar(rawPieces: readonly string[]): string | undefined {
  // 本函数只处理多行形态(键行值 + ≥1 续行);单行引号标量走 unquoteYamlScalar 既有语义。
  if (rawPieces.length < 2) return undefined
  const stripped = rawPieces.map(piece => stripInsignificantTrailingSpaces(piece.replace(/^[ \t]*/u, '')))
  const first = stripped[0]
  const last = stripped[stripped.length - 1]
  // 闭引号必须收在末片行尾(未闭合/尾随内容不猜);首片在场由调用方保证(键行值)。
  if (first === undefined || last === undefined || !last.endsWith('"')) return undefined
  let body = first.slice(1) // 开引号(调用方已对去空白值保证在场)
  let blanks = 0
  for (const piece of [...stripped.slice(1, -1), last.slice(0, -1)]) {
    if (piece === '') {
      blanks += 1
      continue
    }
    if (trailingBackslashesOf(body) % 2 === 1) {
      body = body.slice(0, -1) // 转义换行:吃掉反斜杠,续接不折叠
    } else if (blanks === 0) {
      body += ' '
    } else {
      body += '\\n'.repeat(blanks)
    }
    body += piece
    blanks = 0
  }
  return `"${body}"`
}

/** 块标量头部形态(|/> + chomping/显式缩进指示符,两种顺序都合法)。(T1.6 导出) */
export const BLOCK_INDICATOR_RE = /^[|>](?:[-+]?[0-9]{0,2}|[0-9]{0,2}[-+]?)$/

/** 块标量指示符解析:样式(|字面/>折叠)+ chomping(clip 默认/strip-/keep+)+ 显式缩进。 */
export interface BlockHeader {
  readonly style: '|' | '>'
  readonly chomp: 'clip' | 'strip' | 'keep'
  readonly explicitIndent: number | null
  readonly keyIndent: number
}

/**
 * 解析键行的块标量头(`key: |`/`key: >-` 等;T1.6 写侧与 readBlockScalarValue 共用)。
 * 非块标量键行(标量值/嵌套映射)→ undefined。
 */
export function parseBlockHeader(lines: readonly string[], keyIndex: number): BlockHeader | undefined {
  const line = lines[keyIndex]
  if (line === undefined) return undefined
  const headerMatch = /^(\s*)[\w.-]+: ([|>](?:[-+]?[0-9]{0,2}|[0-9]{0,2}[-+]?))\s*$/.exec(line)
  if (headerMatch === null) return undefined
  const indicator = headerMatch[2] ?? ''
  const digits = /\d+/.exec(indicator)?.[0] ?? null
  return {
    style: indicator.startsWith('>') ? '>' : '|',
    chomp: indicator.includes('-') ? 'strip' : indicator.includes('+') ? 'keep' : 'clip',
    explicitIndent: digits !== null ? Number.parseInt(digits, 10) : null,
    keyIndent: (headerMatch[1] ?? '').length,
  }
}

/**
 * 块标量反引(独立函数,不动 unquoteYamlScalar 对块标量返回 undefined 的既有语义——
 * tests/persona-patch.test.ts:88-89 基线不破):
 * - 内容行 = 键行之后缩进 > 键缩进 的行(空行参与,尾部空行按 chomping 处理);
 * - 字面块 |:行按 \n 连接;折叠块 >:相邻非空行折叠为空格,k 个连续空行 → k 个换行
 *   (本仓数据无 more-indented 行,该分支未实现为显式限制);
 * - chomping:strip(-)去尾换行、clip(默认)保留单个尾换行、keep(+)全保留。
 */
export function readBlockScalarValue(lines: readonly string[], keyIndex: number): string | undefined {
  const header = parseBlockHeader(lines, keyIndex)
  if (header === undefined) return undefined
  // 收集内容行:空行暂收,遇缩进 ≤ 键缩进的非空行即止(其后空行不属本块)。
  const collected: string[] = []
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i] as string
    if (/^\s*$/.test(current)) {
      collected.push('')
      continue
    }
    if (indentOf(current) <= header.keyIndent) break
    collected.push(current)
  }
  // 尾部空行剥离(chomping 再按需补回;keep 需要先数清尾部空行数)。
  let trailingBlanks = 0
  while (collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop()
    trailingBlanks += 1
  }
  if (collected.length === 0) return ''
  const contentIndent = header.explicitIndent !== null
    ? header.keyIndent + header.explicitIndent
    : indentOf(collected[0] ?? '')
  const stripped = collected.map(row => row.slice(Math.min(contentIndent, row.length)))
  const lastNonEmpty = stripped.reduce((acc, row, i) => (row === '' ? acc : i), 0)
  const body = stripped.slice(0, lastNonEmpty + 1)
  const content = header.style === '|'
    ? body.join('\n')
    : foldBlockLines(body)
  if (header.chomp === 'strip') return content
  if (header.chomp === 'keep') return `${content}\n${'\n'.repeat(trailingBlanks + 1)}`
  return `${content}\n`
}

/** 折叠块行:相邻非空行接空格;k 个连续空行 → k 个换行(首行前的空行忽略)。 */
function foldBlockLines(rows: readonly string[]): string {
  let out = ''
  let blanks = 0
  let started = false
  for (const row of rows) {
    if (row === '') {
      if (started) blanks += 1
      continue
    }
    if (!started) {
      out = row
      started = true
      continue
    }
    out += blanks > 0 ? '\n'.repeat(blanks) : ' '
    blanks = 0
    out += row
  }
  return out
}
