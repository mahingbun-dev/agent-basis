#!/usr/bin/env node
/**
 * 双模板 ↔ 开发档 profile 同步对账（WP0.5 / D15）。
 *
 * 对两对工件做只读结构对账：
 *   - web  ：docker/profile/cordis.patch.yml.template ↔ profiles/eterna-web/cordis.patch.yml
 *   - super：docker/profile/cordis.super.patch.yml.template ↔ profiles/eterna-super/cordis.patch.yml
 *
 * 提取并对比：顶层覆写行 id（含重复计数）、- insert: 挂载块/行（id+name+内容）、
 * preset 块（嵌套插件结构+内容）以及关键计数。职责差异/既有差异登记在 WHITELIST
 * 中（带理由；内容/顺序类差异用 fingerprint 锁定，任何变化都会失效并报未解释
 * 差异），其余任何漂移均视为未解释差异并退出 1。白名单条目失效（不再命中）
 * 同样退出 1，防止「静默放行」。
 *
 * 另含 WP1.3 产品策略断言（POLICY_CHECKS）：web/super 模板与开发档、embed、
 * ACP 模板、tasks 包源中每个 tool-fs 行块必须显式 `applyPatch: false`（rc.2
 * applyPatch 默认跟随 edit=true）；四份 web/super 工件不再含 rc.5 旧行 id/包名，
 * 且 preset-cordis order=5、preset-chat/preset-minimal 显式禁用、preset-standard
 * 含 tool-cordis/tool-document、preset-cordis 不含 tool-document、
 * session-log-deepseek 单行收敛为 disabled+config.enabled:false。
 *
 * WP1.6 旧行迁移断言：7 份配置（web/super 模板与开发档、embed、ACP 模板、
 * tasks 补丁）清零 `tool-office` / `tool-executor-ptc` / `tool-executor-native` /
 * `ui-settings-plugins` 及对应旧包名；每个 `tool-document` 行块必须与
 * `name: '@deepseek-ai/dsh-tool-document'` 逐块成对（web/super 恰 1 对）；
 * `packages/brand/skills/dsh-doc/references/packages.md` 为 rc.2 包快照且无旧包名。
 *
 * WP1.7 bundle 退役断言：`docker/profile/package.json` 的 dsh.profile.bundles
 * 须为 rc.2 五项默认集（不含已退役的 `@deepseek-ai/dsh-deepseek-chat-import`）。
 *
 * WP2.1 compaction 官方组合断言：web/super 模板与开发档、adviser、domain-expert、
 * tasks 补丁中 compaction-basic 行 name=@eterna/compaction/engine-plugin（薄适配层），
 * command-compact/tool-result-pruner 行名用官方 @deepseek-ai/dsh-command-compact /
 * @deepseek-ai/dsh-compaction-tool-result-pruner，stale-tool-result-pruner 保留
 * @eterna/compaction/stale-plugin；旧 fork 行名（basic/command/pruner-plugin）与
 * eterna-tool-result-pruner 一律清零；embed 不再覆写/换装 pruner（沿用 base 官方行）。
 *
 * WP2.4 品牌槽位断言：web/super 四份工件 `ui-brand-official` 顶层行恰 1 行且
 * 显式 `disabled: true`（由 @eterna/brand 占用官方品牌槽位 `sidebar.brand.*` /
 * `conversation.hero.*`），`eterna-brand` insert 挂载行在位且 name 为 `@eterna/brand`、
 * 未被整行禁用。
 *
 * WP2.5 mobile 官方化断言：web/super 四份工件不得禁用 `ui-responsive`（@eterna/mobile
 * 依赖官方 uiResponsive 标准 props），`eterna-mobile` insert 挂载行在位、name 成对且未被禁用。
 *
 * WP1.10 LLM 配置断言：web/super 模板的 `llm-pi-ai` 行恰含 deepseek(2)/
 * mimo(3)/glm(2)/opendesign(50) 四 provider；所有 `reasoningEfforts` 档位键/
 * 值满足 rc.2 严格校验（仅 off 可 null、至少一个非 off 档位）；GLM 强制思考
 * 路由默认 `reasoning: high`、不声明 off、模型级 compat 显式
 * supportsReasoningEffort+thinkingFormat:zai、档位 low/high/max；opendesign
 * 实测 12 个对 thinking disabled 回 400 的模型不声明 off，其余 38 个保留
 * off:null，4 个低档不可用模型恰为 off/medium/high；旧 2026-11-30 反转注释
 * 不得回潮；ACP 模板 mimo 行与 embed 的官方 llm-pi-ai 自定义 provider eterna
 * （MIMO_API_KEY / MIMO_BASE_URL、deepseek-flash 单模型表）保持在位。
 *
 * WP2.11 cache-guard 冻结断言（D8，2026-12-16）：`packages/cache-guard` 保留源码不删包
 * （`package.json` `eterna.status=frozen` / `decision=D8` / `upgradeGate=excluded`、README、
 * `src/index.ts` 与 `tests/types.seam-pin.ts` 标注冻结、`pnpm-lock.yaml` importer 与
 * `docs/tiers.yml` tier1 保留）；未挂载、无运行时/组合/清单依赖引用（唯一外部引用为
 * `packages/compaction/tests/e2e-compaction.spec.ts` 测试面相对路径结构导入）；root
 * `verify` 仍含全量 36 包（不回归），升级门禁 `verify:upgrade-gate` 与 CI `upgrade-gate`
 * job 排除 `@eterna/cache-guard`（35 个 verify 任务）。
 *
 * 只读，不写任何文件；不依赖第三方包。
 *
 * 用法：
 *   node scripts/check-profile-sync.mjs [--verbose] [--root <repo>]
 * 退出码：0 = 无未解释差异（含白名单全部命中）；1 = 存在未解释差异或白名单失效；
 *         2 = 用法/工件缺失错误。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const PAIRS = [
  {
    id: 'web',
    template: 'docker/profile/cordis.patch.yml.template',
    profile: 'profiles/eterna-web/cordis.patch.yml',
  },
  {
    id: 'super',
    template: 'docker/profile/cordis.super.patch.yml.template',
    profile: 'profiles/eterna-super/cordis.patch.yml',
  },
]

/**
 * 已声明差异白名单。
 * 字段：pairs（适用的形态列表）、kind、item、可选 detail/fingerprint、reason。
 * 白名单按「每条必须命中」校验：差异消失或内容指纹变化即视为失效，退出 1。
 */
const BOTH = ['web', 'super']
const WHITELIST = [
  // 容器模板与开发档职责差异：模板承载容器专属覆写/裁切，开发档不重述（既有差异）。
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'permission',
    reason: '模板专属容器权限档收敛（P1-T3：permission 只留 read-only/workspace-write 两档）；开发档保持上游默认，既有差异。',
  },
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'approval',
    reason: '模板专属审批策略收敛（approval.policy=never；2026-11-19 静默拒绝）；开发档保持上游默认，既有差异。',
  },
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'llm-pi-ai',
    reason: '模板专属容器模型路由（四家直连/多协议 provider 配置，密钥走 env）；开发档不含容器网关配置，既有差异。',
  },
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'agent-default-model',
    reason: '模板专属默认模型（provider=mimo / model=mimo-v2.6-pro）；开发档未覆写，既有差异。',
  },
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'ui-settings-general',
    reason: '模板专属欢迎公告版本基线（welcomeNoticeVersion）；开发档未覆写，既有差异。',
  },
  {
    pairs: BOTH,
    kind: 'top-row-template-only',
    item: 'agent-preset-registry',
    reason: '模板专属默认预设钉 standard；开发档未覆写，既有差异。',
  },
  {
    pairs: ['super'],
    kind: 'top-row-template-only',
    item: 'directory-picker',
    reason: 'super 清单头注声明：不回加 base 裁切行，P1-T5 成对行（directory-picker disabled 覆写 + directory-picker-host insert）仅在容器模板/base；既有职责差异。',
  },
  {
    pairs: ['web'],
    kind: 'insert-block-order',
    item: 'insert-blocks',
    detail: '模板=[directory-picker-host, eterna-governance, mcp-browser] 清单=[mcp-browser, directory-picker-host, eterna-governance]',
    fingerprint: 'e56c181bedba',
    reason: '开发档 mcp-browser insert 块前置、容器模板置尾；@eterna 挂载块内行序一致由 packctl form-check FORM001 看护。既有顺序差异。',
  },
  {
    pairs: ['super'],
    kind: 'insert-block-order',
    item: 'insert-blocks',
    detail: '模板=[directory-picker-host, eterna-governance, mcp-browser] 清单=[mcp-browser, eterna-governance]',
    fingerprint: '95ea394d655d',
    reason: '开发档 mcp-browser insert 块前置、容器模板置尾；模板另有 directory-picker-host 块（见下条）。既有顺序差异。',
  },
  {
    pairs: ['super'],
    kind: 'insert-block-template-only',
    item: 'directory-picker-host',
    reason: 'super 清单头注声明：不回加 base 裁切行，directory-picker-host insert 块仅存在于容器模板/base 清单对；既有职责差异。',
  },
  {
    pairs: BOTH,
    kind: 'insert-row-content',
    item: 'mcp-browser',
    detail: '块 mcp-browser · 模板独有 2 行 / 清单独有 1 行',
    fingerprint: '8caa5aea1783',
    reason: '容器模板用 /repo 绝对入口与 __ETERNA_RELAY_TOKEN__ 占位符；开发档用仓内相对路径、无注入令牌。既有职责差异。',
  },
]

/* ------------------------------------------------------------------ 策略断言 */

const WEB_SUPER_POLICY_FILES = [
  'docker/profile/cordis.patch.yml.template',
  'docker/profile/cordis.super.patch.yml.template',
  'profiles/eterna-web/cordis.patch.yml',
  'profiles/eterna-super/cordis.patch.yml',
]

const TOOL_FS_POLICY_FILES = [
  ...WEB_SUPER_POLICY_FILES,
  'profiles/eterna-embed/cordis.patch.yml',
  'docker/profile/cordis.acp.patch.yml.template',
  'packages/tasks/cordis.patch.yml',
]

/** WP1.6：7 份配置旧行名/旧包名清零（与 tool-fs 策略同覆盖面）。 */
const WP16_ROW_MIGRATION_FILES = TOOL_FS_POLICY_FILES
const WP16_OLD_ROW_IDS = ['tool-office', 'tool-executor-ptc', 'tool-executor-native', 'ui-settings-plugins']
const WP16_OLD_PACKAGE_NAMES = [
  '@deepseek-ai/dsh-tool-office',
  '@deepseek-ai/dsh-tool-executor-ptc',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-client-ui-settings-plugins',
]
const WP16_DOC_SNAPSHOT = 'packages/brand/skills/dsh-doc/references/packages.md'
const WP16_DOC_REQUIRED_PACKAGES = [
  '@deepseek-ai/dsh-tool-document',
  '@deepseek-ai/dsh-tool-registry-native',
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-host-plugin-inventory',
]

/** 返回顶层（不缩进）`- id: <id>` 行块（至下一个顶层 `- ` 行止）。 */
function topRowBlocks(text, id) {
  const lines = text.split(/\r?\n/)
  const out = []
  const head = new RegExp(`^- id:\\s*${id}\\s*$`)
  for (let i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue
    const block = [lines[i]]
    for (let j = i + 1; j < lines.length; j++) {
      if (/^- /.test(lines[j])) break
      block.push(lines[j])
    }
    out.push(block)
  }
  return out
}

function hasLine(lines, re) {
  return lines.some(line => re.test(line))
}

/** 返回任意缩进层级（含 preset 嵌套插件）的 `- id: <id>` 行块。 */
function allRowBlocks(text, id) {
  const lines = text.split(/\r?\n/)
  const out = []
  const head = new RegExp(`^(\\s*)- id:\\s*${id}\\s*$`)
  for (let i = 0; i < lines.length; i++) {
    const m = head.exec(lines[i])
    if (m === null) continue
    const indent = m[1].length
    const block = [lines[i]]
    for (let j = i + 1; j < lines.length; j++) {
      const nextRow = /^(\s*)- id:\s*\S+\s*$/.exec(lines[j])
      if (nextRow !== null && nextRow[1].length <= indent) break
      if (indent === 0 && /^- /.test(lines[j])) break
      block.push(lines[j])
    }
    out.push({ line: i + 1, indent, block })
  }
  return out
}

/** WP1.6：单份配置旧行/旧包名清零与 tool-document 行块逐块成对校验。 */
function checkWp16RowMigration(text, rel, failures, { requireToolDocument = false } = {}) {
  const lines = text.split(/\r?\n/)
  for (const badId of WP16_OLD_ROW_IDS) {
    if (hasLine(lines, new RegExp(`^\\s*- id:\\s*${badId}\\s*$`))) {
      failures.push(`${rel}: 仍含 rc.5 旧行 id: ${badId}`)
    }
  }
  for (const badPkg of WP16_OLD_PACKAGE_NAMES) {
    if (text.includes(badPkg)) failures.push(`${rel}: 仍含 rc.5 旧包名 ${badPkg}`)
  }
  const blocks = allRowBlocks(text, 'tool-document')
  const nameRe = /^\s+name:\s*['"]?@deepseek-ai\/dsh-tool-document['"]?\s*$/
  const nameCount = lines.filter(line => nameRe.test(line)).length
  if (blocks.length !== nameCount) {
    failures.push(`${rel}: tool-document 行块与包名不成对（id 行块=${blocks.length} / name=${nameCount}）`)
  }
  for (const { line, block } of blocks) {
    if (!block.some(entry => nameRe.test(entry))) {
      failures.push(`${rel}:${line}: tool-document 行块缺成对 name: '@deepseek-ai/dsh-tool-document'`)
    }
  }
  if (requireToolDocument && blocks.length !== 1) {
    failures.push(`${rel}: tool-document 行块数=${blocks.length}（preset-standard 应恰 1 对）`)
  }
}

/** WP1.6：dsh-doc 包快照须为 rc.2 生成内容（旧包名清零、新包名在位）。 */
function checkWp16DocSnapshot(root, failures) {
  const path = join(root, WP16_DOC_SNAPSHOT)
  if (!existsSync(path)) {
    failures.push(`${WP16_DOC_SNAPSHOT}: 文件缺失，无法校验 rc.2 包快照`)
    return
  }
  const text = readFileSync(path, 'utf8')
  for (const badPkg of WP16_OLD_PACKAGE_NAMES) {
    if (text.includes(badPkg)) failures.push(`${WP16_DOC_SNAPSHOT}: 仍含旧包名快照 ${badPkg}`)
  }
  for (const pkg of WP16_DOC_REQUIRED_PACKAGES) {
    if (!text.includes('| `' + pkg + '` |')) {
      failures.push(`${WP16_DOC_SNAPSHOT}: 缺 rc.2 包快照 ${pkg}`)
    }
  }
}

/** WP1.7：docker/profile/package.json 默认 bundle 集对齐 rc.2（chat-import 已退役移除）。 */
const WP17_PROFILE_PACKAGE = 'docker/profile/package.json'
const WP17_RETIRED_BUNDLES = [
  '@deepseek-ai/dsh-deepseek-chat-import',
]
const WP17_EXPECTED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
]

function checkWp17ProfileManifest(root, failures) {
  const path = join(root, WP17_PROFILE_PACKAGE)
  if (!existsSync(path)) {
    failures.push(`${WP17_PROFILE_PACKAGE}: 文件缺失，无法校验 rc.2 默认 bundle 集`)
    return
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    failures.push(`${WP17_PROFILE_PACKAGE}: JSON 解析失败(${error?.message ?? error})`)
    return
  }
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || !bundles.every(item => typeof item === 'string')) {
    failures.push(`${WP17_PROFILE_PACKAGE}: dsh.profile.bundles 不是字符串数组`)
    return
  }
  for (const retired of WP17_RETIRED_BUNDLES) {
    if (bundles.includes(retired)) failures.push(`${WP17_PROFILE_PACKAGE}: 仍含 rc.2 已退役 bundle ${retired}（WP1.7 应从默认清单移除）`)
  }
  if (JSON.stringify(bundles) !== JSON.stringify(WP17_EXPECTED_BUNDLES)) {
    failures.push(`${WP17_PROFILE_PACKAGE}: dsh.profile.bundles 与 rc.2 五项默认集不一致：${JSON.stringify(bundles)}`)
  }
}

/* ------------------------------------------------------------------ WP1.10 */

const WP110_TEMPLATE_FILES = [
  'docker/profile/cordis.patch.yml.template',
  'docker/profile/cordis.super.patch.yml.template',
]
const WP110_ACP_TEMPLATE = 'docker/profile/cordis.acp.patch.yml.template'
const WP110_EMBED_PROFILE = 'profiles/eterna-embed/cordis.patch.yml'
const WP110_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const WP110_EXPECTED_PROVIDERS = new Map([
  ['deepseek', 2],
  ['mimo', 3],
  ['glm', 2],
  ['opendesign', 50],
])
/** WP1.10 实测：thinking disabled（off:null）回 400 upstream_error，省略 off 后 200 的 opendesign 模型。 */
const WP110_DISABLED_REJECTED = new Set([
  'gemini-4-argon', 'gemini-4-neon',
  'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol',
  'grok-4.5', 'grok-4.6', 'grok-4.7',
  'minimax-m3.1-flash',
  'muse-ember-1.0', 'muse-spark-1.3', 'muse-wonder',
])
/** 历史低档预算实测不可用（budget_tokens=2048 回 400）：只暴露 off/medium/high（省略 low）。 */
const WP110_NO_LOW = new Set(['claude-sonnet-5.5', 'glm-5.3-flashx', 'kimi-k2.7-code', 'qwen3.7-max'])

/** 解析 llm-pi-ai 行块：provider 行（缩进 6）/ provider 字段（8）/ model（10）/ 字段（12）/ 档位与 compat 项（14）。 */
function parseWp110LlmBlock(blockLines) {
  const providers = new Map()
  let provider = null
  let model = null
  let section = null
  for (const raw of blockLines) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (indent === 6) {
      const match = /^      ([A-Za-z0-9_-]+):\s*$/.exec(raw)
      if (match !== null) {
        provider = { name: match[1], fields: new Map(), models: [] }
        providers.set(provider.name, provider)
        model = null
      }
      section = null
      continue
    }
    if (provider === null) continue
    if (indent === 8) {
      const match = /^        ([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw)
      if (match !== null) provider.fields.set(match[1], match[2].trim())
      section = null
      continue
    }
    if (indent === 10) {
      const match = /^          - id:\s*(\S+)\s*$/.exec(raw)
      if (match !== null) {
        model = { id: match[1], compat: new Map(), levels: new Map(), reasoningDeclared: false, inlineReasoning: undefined }
        provider.models.push(model)
      }
      section = null
      continue
    }
    if (model === null) continue
    if (indent === 12) {
      if (/^            compat:\s*$/.test(raw)) { section = 'compat'; continue }
      if (/^            reasoningEfforts:\s*$/.test(raw)) {
        model.reasoningDeclared = true
        section = 'reasoning'
        continue
      }
      const inline = /^            reasoningEfforts:\s*(.+)$/.exec(raw)
      if (inline !== null) {
        model.reasoningDeclared = true
        model.inlineReasoning = inline[1].trim()
        section = null
        continue
      }
      section = null
      continue
    }
    if (indent === 14 && section === 'compat') {
      const match = /^              ([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw)
      if (match !== null) model.compat.set(match[1], match[2].trim())
      continue
    }
    if (indent === 14 && section === 'reasoning') {
      const match = /^              ([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw)
      if (match !== null) model.levels.set(match[1], match[2].trim())
    }
  }
  return providers
}

function expectWp110Compat(model, expected, rel, failures) {
  for (const [key, value] of Object.entries(expected)) {
    if (model.compat.get(key) !== value) {
      failures.push(`${rel}: ${model.id} compat.${key} 应为 ${value}（实测 ${model.compat.get(key) ?? '缺失'}）`)
    }
  }
}

function expectWp110Levels(model, expected, rel, failures) {
  if (!model.reasoningDeclared || model.inlineReasoning !== undefined) {
    failures.push(`${rel}: ${model.id} 须以 dict 形式声明 reasoningEfforts`)
    return
  }
  for (const [level, wire] of model.levels) {
    if (!WP110_LEVELS.has(level)) failures.push(`${rel}: ${model.id} 未知推理档位 ${level}`)
    if (wire === '') failures.push(`${rel}: ${model.id} reasoningEfforts.${level} 不得为空`)
    if (wire === 'null' && level !== 'off') failures.push(`${rel}: ${model.id} 仅 off 可留空(null)`)
  }
  if (model.levels.size === 0) failures.push(`${rel}: ${model.id} reasoningEfforts 档位为空`)
  if (![...model.levels.keys()].some(level => level !== 'off')) {
    failures.push(`${rel}: ${model.id} reasoningEfforts 需至少一个非 off 档位`)
  }
  const actual = JSON.stringify([...model.levels.entries()].sort(([a], [b]) => a.localeCompare(b)))
  const want = JSON.stringify(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)))
  if (actual !== want) {
    failures.push(`${rel}: ${model.id} reasoningEfforts 档位/取值应为 ${want}（实际 ${actual}）`)
  }
}

/** WP1.10：四 provider 配置/off 语义/GLM 强制思考/opendesign 实测矩阵/embed MIMO_API_KEY 断言。 */
function checkWp110LlmConfig(root, failures) {
  for (const rel of WP110_TEMPLATE_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP1.10 llm-pi-ai 配置`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const blocks = topRowBlocks(text, 'llm-pi-ai')
    if (blocks.length !== 1) {
      failures.push(`${rel}: llm-pi-ai 顶层行数=${blocks.length}（应为 1）`)
      continue
    }
    const rawBlock = blocks[0]
    const blockText = rawBlock.join('\n')
    for (const stale of [
      'off: null 必须全量声明',
      '写 off: null  → 未选档时不发 thinking 字段',
      '省略 off 键  → 未选档时发 thinking:{type:"disabled"}',
      '实测 17 个模型',
    ]) {
      if (blockText.includes(stale)) failures.push(`${rel}: llm-pi-ai 仍含已被实测推翻的旧 off 注释「${stale}」`)
    }
    if (!blockText.includes('WP1.10')) failures.push(`${rel}: llm-pi-ai 注释缺 WP1.10 实测口径标注`)
    if (!blockText.includes('声明 off: null → 未选档/选 off 发 thinking:{type:"disabled"}')) {
      failures.push(`${rel}: llm-pi-ai 注释缺 anthropic off:null 实测语义`)
    }
    if (!blockText.includes('未选档不发任何 thinking 字段')) {
      failures.push(`${rel}: llm-pi-ai 注释缺省略 off 实测语义`)
    }

    let providers
    try {
      providers = parseWp110LlmBlock(rawBlock)
    } catch (error) {
      failures.push(`${rel}: llm-pi-ai 解析失败(${error?.message ?? error})`)
      continue
    }
    const providerNames = [...providers.keys()]
    const expectedNames = [...WP110_EXPECTED_PROVIDERS.keys()]
    if (JSON.stringify(providerNames) !== JSON.stringify(expectedNames)) {
      failures.push(`${rel}: llm-pi-ai provider 集合应为 ${JSON.stringify(expectedNames)}（实际 ${JSON.stringify(providerNames)}）`)
    }
    if (/\bmodelOverrides:/.test(blockText)) failures.push(`${rel}: llm-pi-ai 不应含 modelOverrides（无内置目录覆盖依赖）`)

    for (const [name, count] of WP110_EXPECTED_PROVIDERS) {
      const provider = providers.get(name)
      if (provider === undefined) {
        failures.push(`${rel}: llm-pi-ai 缺 provider ${name}`)
        continue
      }
      if (provider.models.length !== count) {
        failures.push(`${rel}: ${name} 模型数=${provider.models.length}（应为 ${count}）`)
      }
      for (const model of provider.models) {
        if (!model.reasoningDeclared) failures.push(`${rel}: ${name}/${model.id} 缺 reasoningEfforts`)
        for (const [level, wire] of model.levels) {
          if (!WP110_LEVELS.has(level)) failures.push(`${rel}: ${name}/${model.id} 未知档位 ${level}`)
          if (wire === '' || (wire === 'null' && level !== 'off')) failures.push(`${rel}: ${name}/${model.id} 非法 reasoningEfforts.${level}=${wire}`)
        }
        if (model.levels.size > 0 && ![...model.levels.keys()].some(level => level !== 'off')) {
          failures.push(`${rel}: ${name}/${model.id} 仅声明 off，缺思考档位`)
        }
      }
    }

    const deepseek = providers.get('deepseek')
    if (deepseek !== undefined) {
      for (const model of deepseek.models) {
        expectWp110Compat(model, {
          supportsDeveloperRole: 'false', maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: 'true',
        }, rel, failures)
        expectWp110Levels(model, { off: 'null', low: 'low', medium: 'medium', high: 'high' }, rel, failures)
      }
    }
    const mimo = providers.get('mimo')
    if (mimo !== undefined) {
      for (const model of mimo.models) {
        expectWp110Compat(model, {
          supportsDeveloperRole: 'false', requiresReasoningContentOnAssistantMessages: 'true',
        }, rel, failures)
        expectWp110Levels(model, { off: 'null', low: 'low', medium: 'medium', high: 'high' }, rel, failures)
      }
    }
    const glm = providers.get('glm')
    if (glm !== undefined) {
      if (glm.fields.get('reasoning') !== 'high') {
        failures.push(`${rel}: glm 路由须设 reasoning: high（实测无档位发 disabled 会被 GLM-5.3 强制思考拒绝 400/1210）`)
      }
      for (const model of glm.models) {
        expectWp110Compat(model, {
          supportsDeveloperRole: 'false', supportsReasoningEffort: 'true', thinkingFormat: 'zai',
        }, rel, failures)
        expectWp110Levels(model, { low: 'low', high: 'high', max: 'max' }, rel, failures)
      }
    }
    const opendesign = providers.get('opendesign')
    if (opendesign !== undefined) {
      let offCount = 0
      for (const model of opendesign.models) {
        const rejected = WP110_DISABLED_REJECTED.has(model.id)
        const noLow = WP110_NO_LOW.has(model.id)
        if (rejected && model.levels.has('off')) {
          failures.push(`${rel}: opendesign/${model.id} 实测 disabled 回 400，不得再声明 off（应省略 off 走无 thinking 字段）`)
        }
        if (!rejected && model.levels.get('off') === 'null') offCount++
        if (noLow && model.levels.has('low')) failures.push(`${rel}: opendesign/${model.id} 低档预算不可用，不应声明 low`)
        if (!noLow && model.levels.get('low') !== 'low') failures.push(`${rel}: opendesign/${model.id} 应声明 low: low`)
        const expected = rejected
          ? { low: 'low', medium: 'medium', high: 'high' }
          : noLow
            ? { off: 'null', medium: 'medium', high: 'high' }
            : { off: 'null', low: 'low', medium: 'medium', high: 'high' }
        expectWp110Levels(model, expected, rel, failures)
      }
      if (offCount !== opendesign.models.length - WP110_DISABLED_REJECTED.size) {
        failures.push(`${rel}: opendesign 保留 off:null 模型数=${offCount}（应为 ${opendesign.models.length - WP110_DISABLED_REJECTED.size}）`)
      }
      for (const id of [...WP110_DISABLED_REJECTED]) {
        if (!opendesign.models.some(model => model.id === id)) failures.push(`${rel}: opendesign 缺模型 ${id}`)
      }
    }
  }

  // ACP 模板：只声明 mimo-v2.6-pro，与 web/super 的 mimo 方言一致。
  const acpPath = join(root, WP110_ACP_TEMPLATE)
  if (!existsSync(acpPath)) {
    failures.push(`${WP110_ACP_TEMPLATE}: 文件缺失，无法校验 WP1.10 ACP mimo 配置`)
  } else {
    const acpBlocks = topRowBlocks(readFileSync(acpPath, 'utf8'), 'llm-pi-ai')
    if (acpBlocks.length !== 1) {
      failures.push(`${WP110_ACP_TEMPLATE}: llm-pi-ai 顶层行数=${acpBlocks.length}（应为 1）`)
    } else {
      const providers = parseWp110LlmBlock(acpBlocks[0])
      if (JSON.stringify([...providers.keys()]) !== JSON.stringify(['mimo'])) {
        failures.push(`${WP110_ACP_TEMPLATE}: llm-pi-ai provider 集合应为 ["mimo"]（实际 ${JSON.stringify([...providers.keys()])}）`)
      }
      const mimo = providers.get('mimo')
      if (mimo !== undefined && mimo.models.length !== 1) {
        failures.push(`${WP110_ACP_TEMPLATE}: mimo 模型数=${mimo.models.length}（应为 1）`)
      }
      const model = mimo?.models.find(entry => entry.id === 'mimo-v2.6-pro')
      if (model === undefined) {
        failures.push(`${WP110_ACP_TEMPLATE}: 缺 mimo-v2.6-pro`)
      } else {
        expectWp110Compat(model, {
          supportsDeveloperRole: 'false', requiresReasoningContentOnAssistantMessages: 'true',
        }, WP110_ACP_TEMPLATE, failures)
        expectWp110Levels(model, { off: 'null', low: 'low', medium: 'medium', high: 'high' }, WP110_ACP_TEMPLATE, failures)
      }
    }
  }

  // embed：官方 llm-pi-ai 根级行激活自定义 provider eterna（MIMO_API_KEY /
  // MIMO_BASE_URL），默认模型走 eterna/deepseek-flash；旧自研挂载行须退役。
  const embedPath = join(root, WP110_EMBED_PROFILE)
  if (!existsSync(embedPath)) {
    failures.push(`${WP110_EMBED_PROFILE}: 文件缺失，无法校验 embed llm-pi-ai 路由`)
  } else {
    const embedText = readFileSync(embedPath, 'utf8')
    const embedLlm = topRowBlocks(embedText, 'llm-pi-ai')
    if (embedLlm.length !== 1) {
      failures.push(`${WP110_EMBED_PROFILE}: llm-pi-ai 顶层行数=${embedLlm.length}（应为 1，根级覆写 base 休眠行）`)
    } else {
      const block = embedLlm[0]
      if (!hasLine(block, /^\s+eterna:\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: llm-pi-ai 须声明 provider eterna`)
      if (!hasLine(block, /^\s+apiKeyEnv:\s*MIMO_API_KEY\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: provider eterna 须 apiKeyEnv: MIMO_API_KEY`)
      if (!hasLine(block, /^\s+api:\s*openai-completions\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: provider eterna 须 api: openai-completions`)
      if (!hasLine(block, /^\s+baseURL:\s*!!js process\.env\.MIMO_BASE_URL \?\? ''\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: provider eterna 须 baseURL: !!js process.env.MIMO_BASE_URL ?? ''`)
      if (!hasLine(block, /^\s+supportsStore:\s*false\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: compat 须 supportsStore: false`)
      if (!hasLine(block, /^\s+supportsDeveloperRole:\s*false\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: compat 须 supportsDeveloperRole: false`)
      if (!hasLine(block, /^\s+maxTokensField:\s*max_tokens\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: compat 须 maxTokensField: max_tokens`)
      if (!hasLine(block, /^\s+- id:\s*deepseek-flash\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: provider eterna 模型表缺 deepseek-flash`)
      if (!hasLine(block, /^\s+contextWindow:\s*128000\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: deepseek-flash 须 contextWindow: 128000`)
      if (!hasLine(block, /^\s+maxTokens:\s*8192\s*$/)) failures.push(`${WP110_EMBED_PROFILE}: deepseek-flash 须 maxTokens: 8192`)
    }
    if (allRowBlocks(embedText, 'eterna-llm').length !== 0) {
      failures.push(`${WP110_EMBED_PROFILE}: 旧 eterna-llm 挂载行须移除（D8 退役）`)
    }
    const defaults = topRowBlocks(embedText, 'agent-default-model')
    if (defaults.length !== 1) {
      failures.push(`${WP110_EMBED_PROFILE}: agent-default-model 顶层行数=${defaults.length}（应为 1）`)
    } else if (!hasLine(defaults[0], /^\s+provider:\s*eterna\s*$/) || !hasLine(defaults[0], /^\s+model:\s*deepseek-flash\s*$/)) {
      failures.push(`${WP110_EMBED_PROFILE}: agent-default-model 须指向 provider eterna / model deepseek-flash`)
    }
  }
}

/** WP1.4 §5.4 默认行收口：web/super 必须显式 disabled:true 的高风险行。 */
const WP14_WEB_SUPER_DISABLED_ROWS = [
  'remote-connection', 'device-hub', 'ui-device-info',
  'cli-account', 'mcp-account',
  'schedule', 'ui-schedule',
  'action-cards', 'client-ui-action-cards',
  'creation-recommendations', 'client-ui-creation-recommendations',
  'plugin-recommendations', 'client-ui-plugin-recommendations',
  'session-reference', 'tool-session-control',
  'ui-cua', 'cua-runtime',
  // 既有官方账号/遥测面：本层同样显式钉死，不依赖上游默认（D7）。
  'authorization', 'deepseek-account', 'llm-deepseek', 'llm-deepseek-account',
  'ui-settings-account', 'ui-account-notifications', 'workspace-dependencies',
]
/** WP1.4：web/super 必须显式保留（disabled:false）的官方行（隔离而非启用官方账号面）。 */
const WP14_WEB_SUPER_ACTIVE_ROWS = [
  'authentication-token', 'deepseek-auth', 'working-directory-context', 'deepseek-chat-import',
]
/** WP1.4：仅 base 层存在的默认行（embed / ACP）。 */
const WP14_BASE_POLICY_FILES = [
  'profiles/eterna-embed/cordis.patch.yml',
  'docker/profile/cordis.acp.patch.yml.template',
]
const WP14_BASE_DISABLED_ROWS = ['cli-account', 'llm-deepseek', 'llm-deepseek-account']
const WP14_BASE_ACTIVE_ROWS = ['deepseek-auth', 'working-directory-context']

function expectDisabledTopRow(text, rel, id, failures, why) {
  const blocks = topRowBlocks(text, id)
  if (blocks.length !== 1) {
    failures.push(`${rel}: ${id} 顶层行数=${blocks.length}（应显式声明 1 行 ${why}）`)
  } else if (!hasLine(blocks[0], /^\s+disabled:\s*true\s*$/)) {
    failures.push(`${rel}: ${id} 须显式 disabled: true（${why}）`)
  }
}

function expectActiveTopRow(text, rel, id, failures) {
  const blocks = topRowBlocks(text, id)
  if (blocks.length !== 1) {
    failures.push(`${rel}: ${id} 顶层行数=${blocks.length}（应显式声明 1 行 disabled: false）`)
  } else if (!hasLine(blocks[0], /^\s+disabled:\s*false\s*$/)) {
    failures.push(`${rel}: ${id} 须显式 disabled: false`)
  }
}

function expectInertSessionQuery(text, rel, id, failures) {
  const blocks = topRowBlocks(text, id)
  if (blocks.length !== 1) {
    failures.push(`${rel}: ${id} 顶层行数=${blocks.length}（WP1.4/D13 应显式配置 1 行 openAt: never）`)
    return
  }
  const block = blocks[0]
  if (!hasLine(block, /^\s+openAt:\s*never\s*$/)) failures.push(`${rel}: ${id} 须显式 openAt: never（D13 默认关闭 FTS）`)
  if (!hasLine(block, /^\s+path:\s*['"]?:memory:['"]?\s*$/)) failures.push(`${rel}: ${id} 须显式 path: ':memory:'`)
  if (hasLine(block, /^\s+disabled:\s*true\s*$/)) failures.push(`${rel}: ${id} 不得整行禁用（保留精确读取，仅 openAt: never 关 FTS）`)
}

/** WP3.2/D13（2026-12-17）：web/super 根查询服务启用按需 FTS + access 账号作用域包装；
 *  session-search bundle 的隔离组副本（第二 provider + 重复工具行）必须整行禁用，
 *  五只读工具改由根 eterna-session-query insert 行挂载。 */
function expectScopedSessionQuery(text, rel, failures) {
  const blocks = topRowBlocks(text, 'session-query-sqlite')
  if (blocks.length !== 1) {
    failures.push(`${rel}: session-query-sqlite 顶层行数=${blocks.length}（WP3.2/D13 应显式配置 1 行 openAt: first-search）`)
  } else {
    const block = blocks[0]
    if (!hasLine(block, /^\s+openAt:\s*first-search\s*$/)) failures.push(`${rel}: session-query-sqlite 须显式 openAt: first-search（D13 已启用账号隔离包装）`)
    if (!hasLine(block, /^\s+path:\s*['"]?:memory:['"]?\s*$/)) failures.push(`${rel}: session-query-sqlite 须显式 path: ':memory:'`)
    if (hasLine(block, /^\s+disabled:\s*true\s*$/)) failures.push(`${rel}: session-query-sqlite 不得整行禁用（根服务承载精确读取与 FTS）`)
  }
  for (const id of ['optional-session-query-sqlite', 'optional-tool-session-query']) {
    expectDisabledTopRow(text, rel, id, failures, 'WP3.2/D13 隔离组副本会绕开账号作用域包装')
  }
  const mounts = allRowBlocks(text, 'eterna-session-query')
  if (mounts.length !== 1) {
    failures.push(`${rel}: eterna-session-query 挂载行数=${mounts.length}（WP3.2/D13 应恰 1 行 insert）`)
    return
  }
  const entry = mounts[0]
  if (entry.indent === 0) failures.push(`${rel}: eterna-session-query 须为 insert 挂载行（非顶层覆写）`)
  if (!hasLine(entry.block, /^\s+name:\s*['"]@deepseek-ai\/dsh-tool-session-query['"]\s*$/)) {
    failures.push(`${rel}: eterna-session-query 挂载行缺成对 name: '@deepseek-ai/dsh-tool-session-query'`)
  }
  if (hasLine(entry.block, /^\s+disabled:\s*true\s*$/)) failures.push(`${rel}: eterna-session-query 挂载行不得禁用`)
}

function expectAgentTeamDefaultOff(text, rel, id, failures) {
  const blocks = topRowBlocks(text, id)
  if (blocks.length !== 1) {
    failures.push(`${rel}: ${id} 顶层行数=${blocks.length}（应显式声明 1 行 config.defaultEnabled: false）`)
    return
  }
  const block = blocks[0]
  if (!hasLine(block, /^\s+defaultEnabled:\s*false\s*$/)) failures.push(`${rel}: ${id} 须显式 config.defaultEnabled: false`)
  if (!hasLine(block, /^\s+maxTasks:\s*256\s*$/)) failures.push(`${rel}: ${id} 须重述 config.maxTasks: 256（config 整份替换）`)
  if (hasLine(block, /^\s+disabled:\s*true\s*$/)) failures.push(`${rel}: ${id} 维持激活 + defaultEnabled:false（勿整行禁用）`)
}

/* ── WP3.2 会话存储边界（D13 + 默认 JSONL）────────────────────────────── */

const WP32_PROFILE_MANIFEST = 'docker/profile/package.json'
const WP32_PERSISTENCE_RE = /(?:@deepseek-ai\/dsh-)?session-persistence-sqlite/u

/** 递归收集产品侧 cordis 补丁/模板（跳过 node_modules 与点目录）。 */
function collectWp32ConfigFiles(root) {
  const results = []
  const visit = (absolute, relative) => {
    let entries
    try { entries = readdirSync(absolute, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        visit(join(absolute, entry.name), relative === '' ? entry.name : `${relative}/${entry.name}`)
      } else if (entry.isFile() && /^cordis.*\.ya?ml(?:\.template)?$/u.test(entry.name)) {
        results.push(relative === '' ? entry.name : `${relative}/${entry.name}`)
      }
    }
  }
  for (const base of ['docker/profile', 'profiles', 'packages', 'packs', 'market']) {
    visit(join(root, base), base)
  }
  return results.sort()
}

/** WP3.2：所有产品 profile/模板/包补丁不得启用 SQLite 会话持久化；FTS 仅 embed/ACP 保持
 *  openAt: never，web/super 根会话检索仅允许 openAt: first-search（D13 账号作用域包装）。 */
function checkWp32SessionStorageBoundary(root, failures) {
  for (const rel of collectWp32ConfigFiles(root)) {
    const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/)
    let topId
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const active = lines[i].replace(/\s+#.*$/u, '')
      const topRow = /^- id:\s*(\S+)\s*$/u.exec(active)
      if (topRow !== null) topId = topRow[1]
      else if (/^- /.test(active)) topId = undefined
      if (WP32_PERSISTENCE_RE.test(active)) {
        failures.push(`${rel}:${i + 1}: 不得启用 SQLite 会话持久化（产品默认 JSONL，WP3.2/D13）`)
      }
      const openAt = /^\s+openAt:\s*(.*?)\s*$/u.exec(active)
      if (openAt !== null && openAt[1] !== 'never') {
        const scopedFirstSearch = WEB_SUPER_POLICY_FILES.includes(rel)
          && topId === 'session-query-sqlite'
          && openAt[1] === 'first-search'
        if (!scopedFirstSearch) {
          failures.push(`${rel}:${i + 1}: openAt 仅允许 never（web/super 根 session-query-sqlite 可 first-search；当前=${openAt[1]}）`)
        }
      }
    }
  }
  const manifestPath = join(root, WP32_PROFILE_MANIFEST)
  if (existsSync(manifestPath)) {
    let manifest
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { manifest = undefined }
    if (manifest === undefined) {
      failures.push(`${WP32_PROFILE_MANIFEST}: JSON 解析失败，无法校验会话后端 bundle`)
    } else {
      const bundles = manifest?.dsh?.profile?.bundles
      const deps = Object.keys(manifest?.dependencies ?? {})
      const merged = [...(Array.isArray(bundles) ? bundles : []), ...deps]
      for (const item of merged) {
        if (WP32_PERSISTENCE_RE.test(String(item))) {
          failures.push(`${WP32_PROFILE_MANIFEST}: 默认 bundle/依赖不得含 SQLite 会话持久化（${item}）`)
        }
      }
    }
  }
}

function policyChecks(root) {
  const failures = []

  for (const rel of TOOL_FS_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 tool-fs.applyPatch 策略`)
      continue
    }
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    let count = 0
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)- id:\s*tool-fs\s*$/.exec(lines[i])
      if (m === null) continue
      count++
      const indent = m[1].length
      const block = [lines[i]]
      for (let j = i + 1; j < lines.length; j++) {
        const next = /^(\s*)- id:\s*\S+\s*$/.exec(lines[j])
        if (next !== null && next[1].length <= indent) break
        block.push(lines[j])
      }
      if (!hasLine(block, /^\s+applyPatch:\s*false\s*$/)) {
        failures.push(`${rel}:${i + 1}: tool-fs 行块缺显式 applyPatch: false`)
      }
    }
    if (count === 0) failures.push(`${rel}: 未找到任何 tool-fs 行块（策略要求至少 1 处并显式 applyPatch: false）`)
  }

  for (const rel of WEB_SUPER_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) continue // 缺失已在上面报过
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/)

    // WP1.6：旧行名/旧包名清零 + tool-document 行块逐块成对（web/super 恰 1 对）。
    checkWp16RowMigration(text, rel, failures, { requireToolDocument: true })

    // preset-cordis：order 5、含 tool-cordis、不含 tool-document（rc.2 cordis 无文档工具行）。
    const cordis = topRowBlocks(text, 'preset-cordis')
    if (cordis.length !== 1) {
      failures.push(`${rel}: preset-cordis 顶层行数=${cordis.length}（应为 1）`)
    } else {
      const block = cordis[0]
      if (!hasLine(block, /^\s+order:\s*5\s*$/)) failures.push(`${rel}: preset-cordis 须 order: 5`)
      if (hasLine(block, /^\s+order:\s*4\s*$/)) failures.push(`${rel}: preset-cordis 仍含旧 order: 4`)
      if (!hasLine(block, /^\s+- id:\s*tool-cordis\s*$/)) failures.push(`${rel}: preset-cordis 缺 tool-cordis 行`)
      if (hasLine(block, /^\s+- id:\s*tool-document\s*$/)) failures.push(`${rel}: preset-cordis 不应含 tool-document`)
    }

    // preset-standard：order 1、含 tool-cordis 与 tool-document（替代 rc.5 旧文档工具行）。
    const standard = topRowBlocks(text, 'preset-standard')
    if (standard.length !== 1) {
      failures.push(`${rel}: preset-standard 顶层行数=${standard.length}（应为 1）`)
    } else {
      const block = standard[0]
      if (!hasLine(block, /^\s+order:\s*1\s*$/)) failures.push(`${rel}: preset-standard 须 order: 1`)
      if (!hasLine(block, /^\s+- id:\s*tool-cordis\s*$/)) failures.push(`${rel}: preset-standard 缺 tool-cordis 行`)
      if (!hasLine(block, /^\s+- id:\s*tool-document\s*$/)) failures.push(`${rel}: preset-standard 缺 tool-document 行`)
    }

    // rc.2 新增 preset-chat / preset-minimal：顶层显式 disabled: true（D7 同口径）。
    for (const id of ['preset-chat', 'preset-minimal']) {
      const blocks = topRowBlocks(text, id)
      if (blocks.length !== 1) {
        failures.push(`${rel}: ${id} 顶层行数=${blocks.length}（应在预设层显式声明 1 行为 disabled: true）`)
      } else if (!hasLine(blocks[0], /^\s+disabled:\s*true\s*$/)) {
        failures.push(`${rel}: ${id} 须显式 disabled: true`)
      }
    }

    // session-log-deepseek：单行收敛为 disabled: true + config.enabled: false。
    const sessionLog = topRowBlocks(text, 'session-log-deepseek')
    if (sessionLog.length !== 1) {
      failures.push(`${rel}: session-log-deepseek 顶层行数=${sessionLog.length}（收敛后应为 1）`)
    } else {
      const block = sessionLog[0]
      if (!hasLine(block, /^\s+disabled:\s*true\s*$/)) failures.push(`${rel}: session-log-deepseek 须 disabled: true`)
      if (!hasLine(block, /^\s+enabled:\s*false\s*$/)) failures.push(`${rel}: session-log-deepseek 须 config.enabled: false`)
    }

    // ── WP1.4 §5.4 默认行与多租户收口（D7/D9/D10/D13）──────────────────
    for (const id of WP14_WEB_SUPER_DISABLED_ROWS) {
      expectDisabledTopRow(text, rel, id, failures, '多账号/隔离红线')
    }
    for (const id of WP14_WEB_SUPER_ACTIVE_ROWS) {
      expectActiveTopRow(text, rel, id, failures)
    }
    // mcp-manager：保留官方 manager（active）+ 系统层 servers 基线为空（admin-only 隔离）。
    const mcpManager = topRowBlocks(text, 'mcp-manager')
    if (mcpManager.length !== 1) {
      failures.push(`${rel}: mcp-manager 顶层行数=${mcpManager.length}（应为 1）`)
    } else {
      const block = mcpManager[0]
      if (!hasLine(block, /^\s+disabled:\s*false\s*$/)) failures.push(`${rel}: mcp-manager 须显式 disabled: false`)
      if (!hasLine(block, /^\s+servers:\s*\{\}\s*$/)) failures.push(`${rel}: mcp-manager 须显式 config.servers: {}`)
    }
    // WP3.2/D13：根 session-query-sqlite 启用 first-search（由 access 账号作用域包装兜底），
    // session-search bundle 的隔离组副本整行禁用，工具行改由根 eterna-session-query 挂载。
    expectScopedSessionQuery(text, rel, failures)
    // agent-team：rc.2 schema defaultEnabled 默认 false 已确认，显式钉死。
    expectAgentTeamDefaultOff(text, rel, 'agent-team', failures)
    // D10 实验能力：liveshare / timeline 不得被引入默认 profile 行。
    for (const badId of ['liveshare', 'liveshare-share-host', 'timeline', 'timeline-experimental']) {
      if (hasLine(lines, new RegExp(`^\\s*- id:\\s*${badId}\\s*$`))) {
        failures.push(`${rel}: 不得含 D10 实验能力默认行 id: ${badId}`)
      }
    }
  }

  // WP1.4：embed / ACP 走 base（无 web-app 行）——base 带入的账号/索引/团队默认行同口径。
  for (const rel of WP14_BASE_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP1.4 base 默认行`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    for (const id of WP14_BASE_DISABLED_ROWS) expectDisabledTopRow(text, rel, id, failures, 'base 默认行收口')
    for (const id of WP14_BASE_ACTIVE_ROWS) expectActiveTopRow(text, rel, id, failures)
    expectInertSessionQuery(text, rel, 'session-query-sqlite', failures)
    expectAgentTeamDefaultOff(text, rel, 'agent-team', failures)
  }

  // WP1.6：embed / ACP / tasks 补丁同样清零旧行（无 preset 层，不要求 tool-document 行）。
  for (const rel of WP16_ROW_MIGRATION_FILES) {
    if (WEB_SUPER_POLICY_FILES.includes(rel)) continue
    const path = join(root, rel)
    if (!existsSync(path)) continue // 缺失已在上面报过
    checkWp16RowMigration(readFileSync(path, 'utf8'), rel, failures, { requireToolDocument: false })
  }
  // WP1.6：dsh-doc 包快照为 rc.2 生成内容（旧包名清零、新包名在位）。
  checkWp16DocSnapshot(root, failures)

  // WP1.7：docker/profile/package.json 默认 bundle 集对齐 rc.2（退役 chat-import 已移除）。
  checkWp17ProfileManifest(root, failures)

  // WP1.10：四 provider reasoningEfforts/compat/off 语义 + GLM 强制思考 + embed MIMO_API_KEY。
  checkWp110LlmConfig(root, failures)

  // WP2.1：compaction 官方组合 / 旧 fork 行名清零 / embed 沿用 base 官方行。
  checkWp21CompactionComposition(root, failures)

  // WP2.4：品牌客户端改官方槽位——四份 web/super 工件 official 行禁用 + eterna-brand 挂载在位。
  checkWp24BrandComposition(root, failures)

  // WP2.5：mobile 接官方 uiResponsive——四份 web/super 工件 ui-responsive 不得禁用 + eterna-mobile 挂载在位。
  checkWp25MobileComposition(root, failures)

  // WP2.8（D10）：官方实验 IM（飞书/Lark/QQ）纳入路线评估、不默认启用——
  // 默认 profile 行与 docker 默认 bundle 集不得出现 im-bundle / im-* 行。
  checkWp28D10ImBoundary(root, failures)

  // WP2.9（D9）：schedule/ui-schedule/tool-session-control/session-reference 保持禁用、
  // 不启用裸 session_send_message；presence/prompt-studio/tasks 行与 flag 取值合法。
  checkWp29Boundary(root, failures)

  // WP3.4：跨会话官方能力（session-reference/tool-session-control/session_send_message）
  // 在全部产品 profile/模板（含 embed/ACP/tasks）保持禁用/缺席。
  checkWp34CrossSessionBoundary(root, failures)

  // WP2.11（D8）：cache-guard 保留源码并标注冻结；无运行时/profile/清单依赖引用；
  // 升级门禁（verify:upgrade-gate / CI upgrade-gate job）排除冻结包，root verify 仍全量。
  checkWp211CacheGuardFrozen(root, failures)

  // WP3.2（D13）：产品默认 JSONL 会话持久化，不启用 SQLite 后端；FTS 仅 openAt: never。
  checkWp32SessionStorageBoundary(root, failures)

  return failures
}

/** WP2.11（D8）：cache-guard 冻结不删断言（见文件头 WP2.11 段）。
 *
 *  - 保留：`packages/cache-guard` 源码/README/manifest 在位，`eterna.status=frozen`、
 *    `decision=D8`、`since=2026-12-16`、`upgradeGate=excluded`；README、`src/index.ts`、
 *    `tests/types.seam-pin.ts` 均标注冻结；`pnpm-lock.yaml` importer、`pnpm-workspace.yaml`
 *    `packages/*` 与 `docs/tiers.yml` tier1 保留（D8：不删包/不清 lockfile）；
 *  - 无运行时/组合/清单引用：所有 profile/模板/patch（docker/profile、profiles、
 *    各包根 `cordis.patch.yml`、packs、market）零 `cache-guard` 引用；workspace/root/
 *    docker/profile/market/packs 的 package.json 零 `@eterna/cache-guard` 依赖或 bundle；
 *    各包 `src`/`tests` 非注释代码零引用——唯一许可为
 *    `packages/compaction/tests/e2e-compaction.spec.ts` 的测试面相对路径结构导入
 *    （`../../cache-guard/src/prefix.ts` 等），不得出现 `@eterna/cache-guard` 包名导入；
 *  - 门禁隔离：root `verify` 仍跑全量（`pnpm -r --if-present run verify`），
 *    `verify:upgrade-gate` 带 `--filter '!@eterna/cache-guard'`；CI `upgrade-gate` job
 *    用 `verify:upgrade-gate` 且不再跑全量 `run verify`；`docs/upgrade-gate.md` 记录口径。 */
const WP211_ALLOWED_TEST_REF = 'packages/compaction/tests/e2e-compaction.spec.ts'
const WP211_CACHE_GUARD_RE = /cache[-_]?guard/iu

function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1')
}

function walkCodeFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkCodeFiles(path, out)
    else if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(path)
  }
  return out
}

function checkWp211CacheGuardFrozen(root, failures) {
  const pkgDir = join(root, 'packages/cache-guard')
  const manifestPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgDir) || !existsSync(manifestPath)) {
    failures.push('packages/cache-guard: 缺失（WP2.11/D8 冻结不删：必须保留源码，不得删包/清 lockfile）')
    return
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    failures.push('packages/cache-guard/package.json: JSON 不可解析，无法校验冻结标注')
    manifest = undefined
  }
  if (manifest !== undefined) {
    if (manifest?.name !== '@eterna/cache-guard') {
      failures.push(`packages/cache-guard/package.json: name=${String(manifest?.name)}（应为 @eterna/cache-guard）`)
    }
    if (manifest?.eterna?.status !== 'frozen') {
      failures.push('packages/cache-guard/package.json: 缺 frozen 标注（eterna.status 应为 frozen）')
    }
    if (manifest?.eterna?.decision !== 'D8') {
      failures.push('packages/cache-guard/package.json: 缺决策标注（eterna.decision 应为 D8）')
    }
    if (manifest?.eterna?.since !== '2026-12-16') {
      failures.push('packages/cache-guard/package.json: 缺冻结日期（eterna.since 应为 2026-12-16）')
    }
    if (manifest?.eterna?.upgradeGate !== 'excluded') {
      failures.push('packages/cache-guard/package.json: 应标注不纳入升级门禁（eterna.upgradeGate 应为 excluded）')
    }
    if (typeof manifest?.description !== 'string' || !/已冻结/.test(manifest.description) || !/D8/.test(manifest.description)) {
      failures.push('packages/cache-guard/package.json: description 未标注「已冻结·D8」')
    }
  }

  const frozenDocs = [
    ['packages/cache-guard/README.md', join(pkgDir, 'README.md')],
    ['packages/cache-guard/src/index.ts', join(pkgDir, 'src/index.ts')],
    ['packages/cache-guard/tests/types.seam-pin.ts', join(pkgDir, 'tests/types.seam-pin.ts')],
  ]
  for (const [rel, path] of frozenDocs) {
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失（WP2.11/D8 冻结保留源码与冻结标注）`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    if (!/已冻结|冻结状态/.test(text) || !/D8/.test(text) || !/WP2\.11/.test(text)) {
      failures.push(`${rel}: 缺 frozen 标注（应含「已冻结/冻结状态」+ D8 + WP2.11）`)
    }
  }
  const readmePath = join(pkgDir, 'README.md')
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, 'utf8')
    if (!/不纳入上游升级门禁|不纳入升级门禁/.test(readme)) {
      failures.push('packages/cache-guard/README.md: 未写明「不纳入升级门禁」')
    }
    if (!/不删包|保留源码/.test(readme)) {
      failures.push('packages/cache-guard/README.md: 未写明 D8 保留源码不删包')
    }
  }

  // D8：不删包/不清 lockfile/保留 tier1 登记与 workspace 收录。
  const lockPath = join(root, 'pnpm-lock.yaml')
  if (!existsSync(lockPath) || !/^  packages\/cache-guard:\s*$/m.test(readFileSync(lockPath, 'utf8'))) {
    failures.push('pnpm-lock.yaml: 缺 packages/cache-guard importer（D8 冻结不删：不得清理 lockfile）')
  }
  const workspacePath = join(root, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath) || !/^\s*-\s*packages\/\*\s*$/m.test(readFileSync(workspacePath, 'utf8'))) {
    failures.push('pnpm-workspace.yaml: 缺 packages/* workspace 条目（D8 冻结不删：包仍须被 workspace 收录）')
  }
  const tiersPath = join(root, 'docs/tiers.yml')
  if (!existsSync(tiersPath) || !/^\s*-\s*cache-guard(?:\s|#|$)/m.test(readFileSync(tiersPath, 'utf8'))) {
    failures.push('docs/tiers.yml: tier1 缺 cache-guard 条目（D8 冻结不删：保留包登记，应标注 frozen）')
  }

  // 无 profile/模板/patch 引用。
  const patchFiles = []
  const dockerProfileDir = join(root, 'docker/profile')
  if (existsSync(dockerProfileDir)) {
    for (const name of readdirSync(dockerProfileDir)) {
      if (/^cordis(?:\.[\w-]+)?\.patch\.yml\.template$/.test(name)) patchFiles.push(`docker/profile/${name}`)
    }
  }
  for (const base of ['profiles', 'packages', 'packs', 'market']) {
    const dir = join(root, base)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const rel = `${base}/${entry.name}/cordis.patch.yml`
      if (existsSync(join(root, rel))) patchFiles.push(rel)
    }
  }
  for (const rel of patchFiles) {
    const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*#/.test(lines[i])) continue
      if (WP211_CACHE_GUARD_RE.test(lines[i])) {
        failures.push(`${rel}:${i + 1}: 不得含 cache-guard 组合/挂载引用（WP2.11 冻结：未挂载/无运行时消费方）: ${lines[i].trim()}`)
      }
    }
  }

  // 无清单/依赖/bundle 引用（自身清单除外）。
  const manifestRels = ['package.json', 'docker/profile/package.json', 'docker/profile/package.acp.json']
  for (const base of ['packages', 'tools', 'packs', 'market']) {
    const dir = join(root, base)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const rel = `${base}/${entry.name}/package.json`
      if (existsSync(join(root, rel))) manifestRels.push(rel)
    }
  }
  for (const rel of manifestRels) {
    if (rel === 'packages/cache-guard/package.json') continue
    const path = join(root, rel)
    if (!existsSync(path)) continue
    let json
    try {
      json = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const table = json?.[section]
      if (table !== null && typeof table === 'object' && '@eterna/cache-guard' in table) {
        failures.push(`${rel}: ${section} 不得依赖 @eterna/cache-guard（WP2.11 冻结：无运行时消费方）`)
      }
    }
    const bundles = json?.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.some(item => typeof item === 'string' && WP211_CACHE_GUARD_RE.test(item))) {
      failures.push(`${rel}: dsh.profile.bundles 不得含 cache-guard（WP2.11 冻结：未挂载）`)
    }
  }

  // 源码/测试非注释引用：唯一许可为 compaction e2e 测试面相对路径结构导入。
  const codeDirs = []
  for (const base of ['packages', 'tools']) {
    const dir = join(root, base)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || (base === 'packages' && entry.name === 'cache-guard')) continue
      codeDirs.push(join(dir, entry.name, 'src'), join(dir, entry.name, 'tests'))
    }
  }
  for (const dir of codeDirs) {
    for (const path of walkCodeFiles(dir)) {
      const rel = path.slice(root.length + 1).split('\\').join('/')
      const code = stripJsComments(readFileSync(path, 'utf8'))
      if (!WP211_CACHE_GUARD_RE.test(code)) continue
      if (rel === WP211_ALLOWED_TEST_REF) {
        const hasRelative = /from\s+['"]\.\.\/\.\.\/cache-guard\/src\/[^'"]+['"]/.test(code)
        const hasPackageImport = /from\s+['"]@eterna\/cache-guard(?:\/[^'"]*)?['"]/.test(code)
        if (!hasRelative || hasPackageImport) {
          failures.push(`${rel}: cache-guard 引用仅允许测试面相对路径结构导入（不得改用 @eterna/cache-guard 包名导入，无运行时依赖）`)
        }
        continue
      }
      failures.push(`${rel}: 存在 cache-guard 非许可引用（WP2.11 冻结：未挂载/无运行时消费方；测试引用仅限 ${WP211_ALLOWED_TEST_REF}）`)
    }
  }

  // 升级门禁隔离：root verify 全量不回归；verify:upgrade-gate 排除冻结包；CI upgrade-gate 同口径。
  const rootManifestPath = join(root, 'package.json')
  if (!existsSync(rootManifestPath)) {
    failures.push('package.json: 根清单缺失，无法校验升级门禁脚本')
  } else {
    let rootManifest
    try {
      rootManifest = JSON.parse(readFileSync(rootManifestPath, 'utf8'))
    } catch {
      rootManifest = undefined
    }
    const verifyScript = rootManifest?.scripts?.verify
    const upgradeScript = rootManifest?.scripts?.['verify:upgrade-gate']
    if (typeof verifyScript !== 'string' || !/pnpm -r --if-present run verify/.test(verifyScript)) {
      failures.push('package.json: scripts.verify 应保留全量 `pnpm -r --if-present run verify`（root verify 不回归，含冻结包）')
    } else if (/!@eterna\/cache-guard/.test(verifyScript)) {
      failures.push('package.json: scripts.verify 不得排除 @eterna/cache-guard（全量不回归；仅升级门禁排除冻结包）')
    }
    if (typeof upgradeScript !== 'string') {
      failures.push('package.json: 缺 scripts["verify:upgrade-gate"]（升级门禁需排除冻结包 @eterna/cache-guard）')
    } else {
      if (!/--filter\s+['"]?!@eterna\/cache-guard['"]?/.test(upgradeScript)) {
        failures.push('package.json: scripts["verify:upgrade-gate"] 须含 --filter \'!@eterna/cache-guard\'（冻结包不纳入升级门禁）')
      }
      if (!/run verify\s*$/.test(upgradeScript)) {
        failures.push('package.json: scripts["verify:upgrade-gate"] 末尾须为 `run verify` 递归执行')
      }
      if (!/check-profile-sync\.mjs/.test(upgradeScript)) {
        failures.push('package.json: scripts["verify:upgrade-gate"] 须与 root verify 同款前置门禁（含 check-profile-sync.mjs）')
      }
    }
  }
  const ciPath = join(root, '.github/workflows/ci.yml')
  if (!existsSync(ciPath)) {
    failures.push('.github/workflows/ci.yml: 缺失，无法校验 upgrade-gate job')
  } else {
    const lines = readFileSync(ciPath, 'utf8').split(/\r?\n/)
    const start = lines.findIndex(line => /^ {2}upgrade-gate:\s*$/.test(line))
    if (start < 0) {
      failures.push('.github/workflows/ci.yml: 缺 upgrade-gate job')
    } else {
      let end = lines.length
      for (let i = start + 1; i < lines.length; i++) {
        if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) { end = i; break }
      }
      const job = lines.slice(start, end).join('\n')
      if (!/verify:upgrade-gate/.test(job)) {
        failures.push('.github/workflows/ci.yml: upgrade-gate job 未使用 scripts.verify:upgrade-gate（应排除冻结包 @eterna/cache-guard）')
      }
      if (!/冻结/.test(job)) {
        failures.push('.github/workflows/ci.yml: upgrade-gate job 缺 D8 冻结包说明注释（verify:upgrade-gate 排除冻结包）')
      }
      if (/^\s*run:\s*pnpm(?:\s+-w)?\s+run\s+verify\s*$/m.test(job)) {
        failures.push('.github/workflows/ci.yml: upgrade-gate job 仍直接运行全量 `pnpm -w run verify`（应改用 verify:upgrade-gate 排除冻结包）')
      }
    }
  }
  const gateDocPath = join(root, 'docs/upgrade-gate.md')
  if (!existsSync(gateDocPath)) {
    failures.push('docs/upgrade-gate.md: 缺失，无法校验冻结包升级门禁口径')
  } else {
    const doc = readFileSync(gateDocPath, 'utf8')
    if (!/verify:upgrade-gate/.test(doc)) {
      failures.push('docs/upgrade-gate.md: 未记录升级门禁使用 verify:upgrade-gate 排除冻结包')
    }
    if (!/@eterna\/cache-guard/.test(doc) || !/冻结/.test(doc)) {
      failures.push('docs/upgrade-gate.md: 未记录 @eterna/cache-guard 冻结口径（D8/WP2.11）')
    }
  }
}

/** WP2.9（D9）：schedule/presence/prompt-studio/session-reference 多租户边界断言。
 *
 *  - `schedule`/`ui-schedule`：官方全局存储无 creator/tenant（D9 未隔离不桥接）——
 *    四份 web/super 工件顶层恰 1 行且 disabled:true（含任何嵌套/insert 行不得启用）；
 *  - `tool-session-control`：裸 `session_send_message` 工具属主行——保持 disabled:true，
 *    且非注释行不得出现 `session_send_message` 工具声明/启用配置；
 *  - `session-reference`：`listCandidates` 遍历全 Host 会话无租户过滤（D9 多账号禁用，
 *    决策见计划 §8；不写 `scope: same-account`）；
 *  - `eterna-presence` / `eterna-prompt-studio` 挂载行在位且 name 成对，若配置 flag 则
 *    取值合法：`messageSource ∈ legacy|official-prefix`、`writeback ∈ legacy|config-editor`；
 *  - `eterna-tasks` 行（super 形态）若配置 `scheduleSource` 只允许 `off`（默认 profile
 *    不得启用当前 fail-closed 的 `isolated` 预留分支）。 */
const WP29_DISABLED_ROWS = ['schedule', 'ui-schedule', 'session-reference', 'tool-session-control']
const WP29_ALLOWED_FLAGS = new Map([
  ['messageSource', new Set(['legacy', 'official-prefix'])],
  ['writeback', new Set(['legacy', 'config-editor'])],
  ['scheduleSource', new Set(['off'])],
])

/** 检查一个行块内可选 flag 的取值（缺省允许，出现则必须合法）。 */
function checkWp29Flag(block, key, rel, id, failures) {
  const allowed = WP29_ALLOWED_FLAGS.get(key)
  const flagLines = block.filter(line => new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`).test(line))
  for (const line of flagLines) {
    const raw = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`).exec(line)?.[1] ?? ''
    const value = raw.replace(/^['"]|['"]$/g, '')
    if (!allowed.has(value)) {
      failures.push(`${rel}: ${id} 的配置 ${key}=${value} 非法（WP2.9 允许值：${[...allowed].join('|')}；缺省合法）`)
    }
  }
}

function checkWp29Boundary(root, failures) {
  for (const rel of WEB_SUPER_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP2.9 边界`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/)

    for (const id of WP29_DISABLED_ROWS) {
      const blocks = allRowBlocks(text, id)
      if (blocks.length !== 1) {
        failures.push(`${rel}: WP2.9 要求 ${id} 恰 1 个顶层禁用行（实际 ${blocks.length} 个行块）`)
      } else if (blocks[0].indent !== 0 || !hasLine(blocks[0].block, /^\s+disabled:\s*true\s*$/)) {
        failures.push(`${rel}:${blocks[0].line}: WP2.9 要求 ${id} 位于顶层且显式 disabled: true（多账号隔离红线）`)
      }
    }

    // 裸 session_send_message 不得出现在任何非注释行（工具声明/agent preset 启用均算）。
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*#/.test(lines[i])) continue
      if (/session_send_message/.test(lines[i])) {
        failures.push(`${rel}:${i + 1}: 不得启用/声明裸 session_send_message（D9：presence 保留授权层）`)
      }
    }

    // 产品挂载行与配置 flag 合法性。
    const requiredMounts = new Map([
      ['eterna-presence', { pkg: '@eterna/presence', flag: 'messageSource' }],
      ['eterna-prompt-studio', { pkg: '@eterna/prompt-studio', flag: 'writeback' }],
    ])
    for (const [id, spec] of requiredMounts) {
      const blocks = allRowBlocks(text, id).filter(entry => entry.indent > 0)
      if (blocks.length !== 1) {
        failures.push(`${rel}: ${id} 挂载行数=${blocks.length}（WP2.9 应恰 1 行 insert）`)
        continue
      }
      const block = blocks[0].block
      if (!hasLine(block, new RegExp(`^\\s+name:\\s*['"]${spec.pkg.replace('/', '\\/')}['"]\\s*$`))) {
        failures.push(`${rel}: ${id} 挂载行缺成对 name: '${spec.pkg}'`)
      }
      if (hasLine(block, /^\s+disabled:\s*true\s*$/)) {
        failures.push(`${rel}: ${id} 挂载行不得禁用（WP2.9 要求 presence/prompt-studio 在位）`)
      }
      checkWp29Flag(block, spec.flag, rel, id, failures)
    }

    for (const entry of allRowBlocks(text, 'eterna-tasks').filter(item => item.indent > 0)) {
      const block = entry.block
      if (!hasLine(block, /^\s+name:\s*['"]@eterna\/tasks['"]\s*$/)) {
        failures.push(`${rel}:${entry.line}: eterna-tasks 挂载行缺成对 name: '@eterna/tasks'`)
      }
      if (hasLine(block, /^\s+disabled:\s*true\s*$/)) {
        failures.push(`${rel}:${entry.line}: eterna-tasks 挂载行不得禁用`)
      }
      checkWp29Flag(block, 'scheduleSource', rel, 'eterna-tasks', failures)
    }

    // sessionReference 同账号作用域未接线（D9 决策：保持 off/禁用），不得在默认 profile
    // 写 same-account 配置假装已隔离。
    if (/\bscope:\s*['"]?same-account['"]?\s*$/.test(text)) {
      failures.push(`${rel}: 出现 sessionReference.scope=same-account，但 WP2.9 决策为 off/保持 session-reference 禁用（未实现同账号候选过滤）`)
    }
  }
}

/** WP3.4（跨会话隔离，rc.2 阶段 3）：
 *  - embed / ACP 走 base（无 web-app 预设层）：不得声明 session-reference /
 *    tool-session-control 行，保持官方跨会话能力默认禁用/缺席；
 *  - 全部 7 份产品 profile/模板/包补丁：任何 session-reference / tool-session-control
 *    行必须顶层且显式 disabled: true；非 web/super 文件（embed/ACP/tasks）非注释行
 *    不得出现裸 session_send_message（web/super 已由 WP2.9 逐行钉死）；
 *  - 任一非 web/super 文件不得以 sessionReference.scope=same-account 假装同账号已隔离
 *    （D9 决策：session-reference 未接线同账号候选过滤，保持禁用）。
 *  运行期断言见 scripts/verify-cross-session-isolation.mjs（web/super 活体 + embed headless）。 */
function checkWp34CrossSessionBoundary(root, failures) {
  const baseOnlyFiles = [
    'profiles/eterna-embed/cordis.patch.yml',
    'docker/profile/cordis.acp.patch.yml.template',
  ]
  for (const rel of TOOL_FS_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/)
    for (const id of ['session-reference', 'tool-session-control']) {
      const blocks = allRowBlocks(text, id)
      if (baseOnlyFiles.includes(rel) && blocks.length > 0) {
        failures.push(`${rel}:${blocks[0].line}: base-only 形态不得声明 ${id} 行（WP3.4：官方跨会话能力保持禁用/缺席）`)
      }
      for (const entry of blocks) {
        if (entry.indent !== 0) {
          failures.push(`${rel}:${entry.line}: ${id} 须为顶层行（WP3.4 跨会话隔离）`)
        } else if (!hasLine(entry.block, /^\s+disabled:\s*true\s*$/)) {
          failures.push(`${rel}:${entry.line}: ${id} 须显式 disabled: true（WP3.4 跨会话隔离）`)
        }
      }
    }
    if (!WEB_SUPER_POLICY_FILES.includes(rel)) {
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*#/.test(lines[i])) continue
        if (/session_send_message/.test(lines[i])) {
          failures.push(`${rel}:${i + 1}: 不得声明/启用裸 session_send_message（WP3.4 跨会话隔离）`)
        }
      }
      if (/\bscope:\s*['"]?same-account['"]?\s*$/.test(text)) {
        failures.push(`${rel}: 出现 sessionReference.scope=same-account，但 WP2.9/D9 决策为保持 session-reference 禁用（未实现同账号候选过滤）`)
      }
    }
  }
}

/** WP2.8（D10）：官方实验 IM（Feishu/Lark/QQ）默认关闭边界。
 *
 *  事实依据（rc.2 只读实读）：
 *  - `packages/experimental/im-bundle/README.md:81-82` 仅 WebSocket 长连接、每
 *    `$DSH_HOME` 单进程独占；
 *  - `packages/experimental/im-connector/README.md:90,133` bot 记录落全局
 *    `im_connector` storage domain，密钥落 profile 全局 credentials
 *    (`im-connector/<bot id>`)；
 *  - `packages/experimental/im/README.md:289,301-304` dispatcher 跨聊天共享单会话、
 *    `im_read_file`/`im_send_file` 读面无隔离且 `im_*` 工具全局注册；
 *  - 绑定归属按平台 bot owner/allowlist，无 EternaAccess 账号维度，bots 页面全局。
 *  结论：不默认启用、不默认开放给所有账号、不替换产品 channels/presence/board/
 *  workbench，仅登记为后续路线评估项（负责人待路线管理指定）。 */
const WP28_IM_ROW_ID = /^\s*- id:\s*(?:im|im-http|im-core|im-markdown|im-session-commands|im-connector|im-connector-ui|im-connector-lark|im-connector-qq)\s*$/
const WP28_IM_PACKAGE = /@deepseek-ai\/(?:dsh|cordis-plugin)-(?:experimental-)?im(?:-|['"]|\/)/
function checkWp28D10ImBoundary(root, failures) {
  for (const rel of TOOL_FS_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) continue
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (WP28_IM_ROW_ID.test(line) || WP28_IM_PACKAGE.test(line)) {
        failures.push(`${rel}:${i + 1}: 不得含 D10 官方实验 IM（飞书/Lark/QQ）默认行: ${line.trim()}`)
      }
    }
  }
  const manifests = [WP17_PROFILE_PACKAGE]
  for (const rel of manifests) {
    const path = join(root, rel)
    if (!existsSync(path)) continue
    let manifest
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue // JSON 解析失败已由 WP1.7 断言报告
    }
    const bundles = manifest?.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      for (const bundle of bundles) {
        if (typeof bundle === 'string' && bundle.includes('im-bundle')) {
          failures.push(`${rel}: dsh.profile.bundles 不得含 D10 官方实验 IM bundle: ${bundle}`)
        }
      }
    }
  }
}

/** WP2.5：mobile 依赖官方 ui-responsive —— 四份 web/super 工件不得禁用 ui-responsive，eterna-mobile 挂载行在位。 */
function checkWp25MobileComposition(root, failures) {
  for (const rel of WEB_SUPER_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP2.5 mobile 行`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const responsive = topRowBlocks(text, 'ui-responsive')
    if (responsive.length > 1) {
      failures.push(`${rel}: ui-responsive 顶层行数=${responsive.length}（WP2.5 mobile 依赖官方 ui-responsive，至多 1 行覆写）`)
    } else if (responsive.length === 1 && hasLine(responsive[0], /^\s+disabled:\s*true\s*$/)) {
      failures.push(`${rel}: ui-responsive 不得禁用（WP2.5 @eterna/mobile 依赖 uiResponsive 标准 props）`)
    }
    const mobileInsert = allRowBlocks(text, 'eterna-mobile').filter(entry => entry.indent > 0)
    if (mobileInsert.length !== 1) {
      failures.push(`${rel}: eterna-mobile 挂载行数=${mobileInsert.length}（WP2.5 应恰 1 行 insert）`)
    } else if (!hasLine(mobileInsert[0].block, /^\s+name:\s*['"]@eterna\/mobile['"]\s*$/)) {
      failures.push(`${rel}: eterna-mobile 挂载行缺成对 name: '@eterna/mobile'`)
    } else if (hasLine(mobileInsert[0].block, /^\s+disabled:\s*true\s*$/)) {
      failures.push(`${rel}: eterna-mobile 不得整行禁用（WP2.5 移动端适配层挂载行）`)
    }
  }
}

/** WP2.4：web/super 四份工件维持 ui-brand-official disabled + eterna-brand 挂载行在位。 */
function checkWp24BrandComposition(root, failures) {
  for (const rel of WEB_SUPER_POLICY_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP2.4 brand 行`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const brandOfficial = topRowBlocks(text, 'ui-brand-official')
    if (brandOfficial.length !== 1) {
      failures.push(`${rel}: ui-brand-official 顶层行数=${brandOfficial.length}（WP2.4 应恰 1 行 disabled: true）`)
    } else if (!hasLine(brandOfficial[0], /^\s+disabled:\s*true\s*$/)) {
      failures.push(`${rel}: ui-brand-official 须显式 disabled: true（WP2.4 由 @eterna/brand 占用官方品牌槽位）`)
    }
    const brandInsert = allRowBlocks(text, 'eterna-brand').filter(entry => entry.indent > 0)
    if (brandInsert.length !== 1) {
      failures.push(`${rel}: eterna-brand 挂载行数=${brandInsert.length}（WP2.4 应恰 1 行 insert）`)
    } else if (!hasLine(brandInsert[0].block, /^\s+name:\s*['"]@eterna\/brand['"]\s*$/)) {
      failures.push(`${rel}: eterna-brand 挂载行缺成对 name: '@eterna/brand'`)
    } else if (hasLine(brandInsert[0].block, /^\s+disabled:\s*true\s*$/)) {
      failures.push(`${rel}: eterna-brand 不得整行禁用（WP2.4 品牌槽位占用方）`)
    }
  }
}

const WP21_COMPACTION_FILES = [
  'docker/profile/cordis.patch.yml.template',
  'docker/profile/cordis.super.patch.yml.template',
  'profiles/eterna-web/cordis.patch.yml',
  'profiles/eterna-super/cordis.patch.yml',
  'profiles/eterna-embed/cordis.patch.yml',
  'packages/adviser/cordis.patch.yml',
  'packages/domain-expert/cordis.patch.yml',
  'packages/tasks/cordis.patch.yml',
]

const WP21_EXPECTED_ROW_NAMES = {
  'compaction-basic': '@eterna/compaction/engine-plugin',
  'command-compact': '@deepseek-ai/dsh-command-compact',
  'tool-result-pruner': '@deepseek-ai/dsh-compaction-tool-result-pruner',
  'stale-tool-result-pruner': '@eterna/compaction/stale-plugin',
}

const WP21_OLD_ROW_PATTERN = /'@eterna\/compaction\/(?:basic|command|pruner)-plugin'|eterna-tool-result-pruner|name:\s*'@deepseek-ai\/dsh-compaction-basic'/

/** WP2.1：代码块外的行结构/行名断言（旧 fork 行名清零 + 官方组合行名逐行钉住）。 */
function checkWp21CompactionComposition(root, failures) {
  for (const rel of WP21_COMPACTION_FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      failures.push(`${rel}: 文件缺失，无法校验 WP2.1 compaction 行`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/)
    const isEmbed = rel === 'profiles/eterna-embed/cordis.patch.yml'
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (trimmed.startsWith('#')) continue
      if (WP21_OLD_ROW_PATTERN.test(lines[i])) {
        failures.push(`${rel}:${i + 1}: compaction 旧 fork 行名/独立 basic 行残留`)
      }
      const m = /^- id:\s*(compaction-basic|command-compact|tool-result-pruner|stale-tool-result-pruner)\s*(?:#.*)?$/.exec(trimmed)
      if (m === null) continue
      if (isEmbed) {
        failures.push(`${rel}:${i + 1}: embed 档应沿用 base 官方 compaction 行，不应重述 ${m[1]} 覆写/换装行`)
        continue
      }
      let foundName
      for (let j = i + 1; j < lines.length && j < i + 8; j++) {
        const next = lines[j].trim()
        if (next.startsWith('- id:') || next.startsWith('- insert:')) break
        const nameMatch = /^name:\s*(.+?)\s*$/.exec(next)
        if (nameMatch !== null) { foundName = nameMatch[1].replace(/^['"]|['"]$/g, ''); break }
      }
      const expected = WP21_EXPECTED_ROW_NAMES[m[1]]
      if (foundName !== expected) {
        failures.push(`${rel}:${i + 1}: 行 id=${m[1]} name=${foundName ?? '缺失'}（WP2.1 应为 ${expected}）`)
      }
    }
    if (!isEmbed) {
      const compactText = lines.filter(line => !line.trim().startsWith('#')).join('\n')
      for (const [id, expected] of Object.entries(WP21_EXPECTED_ROW_NAMES)) {
        const count = (compactText.match(new RegExp(`^\\s*- id:\\s*${id}\\s*(?:#.*)?$`, 'gm')) ?? []).length
        if (count === 0) failures.push(`${rel}: 缺 compaction 行 id=${id}（WP2.1 官方组合）`)
        else if (!compactText.includes(`name: '${expected}'`)) {
          failures.push(`${rel}: 行 id=${id} 缺官方组合 name=${expected}`)
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ 解析 */

function stripCommentAndBlank(lines) {
  const out = []
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    out.push(raw.replace(/\s+$/, ''))
  }
  return out
}

function parsePatch(text) {
  const lines = text.split(/\r?\n/)
  const items = []
  let current = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const rowMatch = /^- id:\s*(\S+)\s*$/.exec(line)
    const isInsert = /^-\s+insert:\s*$/.test(line)
    if (rowMatch !== null || isInsert) {
      if (current !== null) current.end = i
      current = isInsert
        ? { kind: 'insert', line: i + 1, start: i, lines: [] }
        : { kind: 'row', id: rowMatch[1], line: i + 1, start: i, lines: [] }
      items.push(current)
    }
    if (current !== null) current.lines.push(line)
  }
  if (items.length > 0) items[items.length - 1].end = lines.length

  const topRows = []
  const insertBlocks = []
  for (const item of items) {
    const normalizedLines = stripCommentAndBlank(item.lines)
    if (item.kind === 'row') {
      const row = {
        id: item.id,
        line: item.line,
        normalizedLines,
        normalized: normalizedLines.join('\n'),
      }
      if (row.id.startsWith('preset-')) row.presetPlugins = extractPresetPlugins(item.lines)
      topRows.push(row)
    } else {
      const direct = extractDirectInsertRows(item.lines, item.line)
      insertBlocks.push({
        line: item.line,
        rows: direct,
        blockId: direct[0]?.id ?? `empty@${item.line}`,
      })
    }
  }
  return { topRows, insertBlocks }
}

/** 提取 - insert: 块内的直接挂载行（最小缩进的 `- id:`；更深缩进属行内嵌套配置）。 */
function extractDirectInsertRows(blockLines, blockStartLine) {
  const candidates = []
  for (let i = 0; i < blockLines.length; i++) {
    const m = /^(\s+)- id:\s*(\S+)\s*$/.exec(blockLines[i])
    if (m !== null) candidates.push({ i, indent: m[1].length, id: m[2] })
  }
  if (candidates.length === 0) return []
  const directIndent = Math.min(...candidates.map(c => c.indent))
  const direct = candidates.filter(c => c.indent === directIndent)
  const rows = []
  for (let k = 0; k < direct.length; k++) {
    const start = direct[k].i
    const end = k + 1 < direct.length ? direct[k + 1].i : blockLines.length
    const slice = blockLines.slice(start, end)
    const nameMatch = /^\s+name:\s*['"]?([^'"\s#]+)['"]?\s*$/.exec(slice.join('\n'))
    const normalizedLines = stripCommentAndBlank(slice)
    rows.push({
      id: direct[k].id,
      name: nameMatch?.[1] ?? '',
      line: blockStartLine + start,
      normalizedLines,
      normalized: normalizedLines.join('\n'),
    })
  }
  return rows
}

/** 提取 preset 块的嵌套插件结构（id+name+相对缩进）。 */
function extractPresetPlugins(blockLines) {
  const plugins = []
  for (let i = 0; i < blockLines.length; i++) {
    const m = /^(\s+)- id:\s*(\S+)\s*$/.exec(blockLines[i])
    if (m === null) continue
    let name = ''
    for (let j = i + 1; j < blockLines.length; j++) {
      if (/^\s+- id:/.test(blockLines[j])) break
      const nm = /^\s+name:\s*['"]?([^'"\s#]+)['"]?\s*$/.exec(blockLines[j])
      if (nm !== null) { name = nm[1]; break }
    }
    plugins.push(`${m[1].length}:${m[2]}:${name}`)
  }
  return plugins
}

/* ------------------------------------------------------------------ 差异 */

function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

function lcsOps(a, b) {
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', line: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'template', line: a[i] })
      i++
    } else {
      ops.push({ type: 'profile', line: b[j] })
      j++
    }
  }
  while (i < n) ops.push({ type: 'template', line: a[i++] })
  while (j < m) ops.push({ type: 'profile', line: b[j++] })
  return ops
}

/** 文本内容差异：detail 为行数摘要，fingerprint 锁定完整 LCS 差异行。 */
function contentDiff(templateLines, profileLines) {
  if (templateLines.join('\n') === profileLines.join('\n')) return undefined
  const ops = lcsOps(templateLines, profileLines)
  const changed = ops.filter(op => op.type !== 'same')
  const templateOnly = changed.filter(op => op.type === 'template')
  const profileOnly = changed.filter(op => op.type === 'profile')
  const canonical = changed.map(op => `${op.type === 'template' ? '-' : '+'}${op.line}`).join('\n')
  return {
    detail: `模板独有 ${templateOnly.length} 行 / 清单独有 ${profileOnly.length} 行`,
    fingerprint: fingerprint(canonical),
    changed,
  }
}

function groupCounts(values) {
  const map = new Map()
  for (const v of values) map.set(v, (map.get(v) ?? 0) + 1)
  return map
}

function compareSide(pair, template, profile) {
  const findings = []

  // 1) 顶层覆写行：id 存在性 + 重复计数 + 内容（preset 块单独归入 preset-content）。
  const templateById = groupIdLists(template.topRows)
  const profileById = groupIdLists(profile.topRows)
  for (const [id, tRows] of templateById) {
    const pRows = profileById.get(id)
    if (pRows === undefined) {
      findings.push({
        pair: pair.id,
        kind: 'top-row-template-only',
        item: id,
        detail: `模板独有（模板第 ${tRows[0].line} 行 / 清单缺失）`,
      })
      continue
    }
    if (tRows.length !== pRows.length) {
      findings.push({
        pair: pair.id,
        kind: 'top-row-multiplicity',
        item: id,
        detail: `模板 ${tRows.length} 行 / 清单 ${pRows.length} 行`,
      })
      continue
    }
    for (let k = 0; k < tRows.length; k++) {
      const diff = contentDiff(tRows[k].normalizedLines, pRows[k].normalizedLines)
      if (diff !== undefined) {
        const isPreset = id.startsWith('preset-')
        findings.push({
          pair: pair.id,
          kind: isPreset ? 'preset-content' : 'top-row-content',
          item: id,
          detail: diff.detail,
          fingerprint: diff.fingerprint,
          changed: diff.changed,
        })
      }
    }
  }
  for (const [id, pRows] of profileById) {
    if (!templateById.has(id)) {
      findings.push({
        pair: pair.id,
        kind: 'top-row-profile-only',
        item: id,
        detail: `清单独有（清单第 ${pRows[0].line} 行 / 模板缺失）`,
      })
    }
  }

  // 2) preset 块：嵌套插件结构/计数对比（内容已由 preset-content 覆盖）。
  const templatePresets = new Map(template.topRows.filter(r => r.id.startsWith('preset-')).map(r => [r.id, r]))
  const profilePresets = new Map(profile.topRows.filter(r => r.id.startsWith('preset-')).map(r => [r.id, r]))
  for (const [id, tRow] of templatePresets) {
    const pRow = profilePresets.get(id)
    if (pRow === undefined) continue // 顶层行缺失已报 top-row-template-only
    const tPlugins = tRow.presetPlugins
    const pPlugins = pRow.presetPlugins
    if (tPlugins.join('\n') !== pPlugins.join('\n')) {
      const ops = lcsOps(tPlugins, pPlugins).filter(op => op.type !== 'same')
      const tOnly = ops.filter(op => op.type === 'template')
      const pOnly = ops.filter(op => op.type === 'profile')
      const canonical = ops.map(op => `${op.type === 'template' ? '-' : '+'}${op.line}`).join('\n')
      findings.push({
        pair: pair.id,
        kind: 'preset-plugins',
        item: id,
        detail: `模板 ${tPlugins.length} 个插件 / 清单 ${pPlugins.length} 个插件（模板独有 ${tOnly.length} / 清单独有 ${pOnly.length}）`,
        fingerprint: fingerprint(canonical),
        changed: ops,
      })
    }
  }

  // 3) insert 块：块顺序、块存在性、块内行 id+name 顺序、行内容。
  const tBlocksById = groupBlocks(template.insertBlocks)
  const pBlocksById = groupBlocks(profile.insertBlocks)
  const tOrder = template.insertBlocks.map(b => b.blockId)
  const pOrder = profile.insertBlocks.map(b => b.blockId)
  if (tOrder.join(',') !== pOrder.join(',')) {
    const detail = `模板=[${tOrder.join(', ')}] 清单=[${pOrder.join(', ')}]`
    findings.push({
      pair: pair.id,
      kind: 'insert-block-order',
      item: 'insert-blocks',
      detail,
      fingerprint: fingerprint(detail),
    })
  }
  for (const [blockId, tBlocks] of tBlocksById) {
    const pBlocks = pBlocksById.get(blockId)
    if (pBlocks === undefined) {
      const block = tBlocks[0]
      findings.push({
        pair: pair.id,
        kind: 'insert-block-template-only',
        item: blockId,
        detail: `模板独有 insert 块（模板第 ${block.line} 行 / ${block.rows.length} 行挂载 / 清单缺失）`,
      })
      continue
    }
    if (tBlocks.length !== pBlocks.length) {
      findings.push({
        pair: pair.id,
        kind: 'insert-block-multiplicity',
        item: blockId,
        detail: `模板 ${tBlocks.length} 个块 / 清单 ${pBlocks.length} 个块`,
      })
      continue
    }
    const tBlock = tBlocks[0]
    const pBlock = pBlocks[0]
    const tRows = tBlock.rows.map(r => `${r.id}:${r.name}`)
    const pRows = pBlock.rows.map(r => `${r.id}:${r.name}`)
    if (tRows.join('\n') !== pRows.join('\n')) {
      const ops = lcsOps(tRows, pRows).filter(op => op.type !== 'same')
      const canonical = ops.map(op => `${op.type === 'template' ? '-' : '+'}${op.line}`).join('\n')
      findings.push({
        pair: pair.id,
        kind: 'insert-block-rows',
        item: blockId,
        detail: `模板 ${tRows.length} 行 / 清单 ${pRows.length} 行（模板独有 ${ops.filter(op => op.type === 'template').length} / 清单独有 ${ops.filter(op => op.type === 'profile').length}）`,
        fingerprint: fingerprint(canonical),
        changed: ops,
      })
      continue // 行集合/顺序已不一致时，逐行内容对比噪音大，交由本项覆盖
    }
    for (let k = 0; k < tBlock.rows.length; k++) {
      const tRow = tBlock.rows[k]
      const pRow = pBlock.rows[k]
      const diff = contentDiff(tRow.normalizedLines, pRow.normalizedLines)
      if (diff !== undefined) {
        findings.push({
          pair: pair.id,
          kind: 'insert-row-content',
          item: tRow.id,
          detail: `块 ${blockId} · ${diff.detail}`,
          fingerprint: diff.fingerprint,
          changed: diff.changed,
        })
      }
    }
  }
  for (const [blockId, pBlocks] of pBlocksById) {
    if (!tBlocksById.has(blockId)) {
      const block = pBlocks[0]
      findings.push({
        pair: pair.id,
        kind: 'insert-block-profile-only',
        item: blockId,
        detail: `清单独有 insert 块（清单第 ${block.line} 行 / ${block.rows.length} 行挂载 / 模板缺失）`,
      })
    }
  }

  return findings
}

function groupIdLists(rows) {
  const map = new Map()
  for (const row of rows) {
    const list = map.get(row.id)
    if (list === undefined) map.set(row.id, [row])
    else list.push(row)
  }
  return map
}

function groupBlocks(blocks) {
  const map = new Map()
  for (const block of blocks) {
    const list = map.get(block.blockId)
    if (list === undefined) map.set(block.blockId, [block])
    else list.push(block)
  }
  return map
}

/* ------------------------------------------------------------------ 指标 */

function metricsOf(parsed) {
  const topRows = parsed.topRows.length
  const topUnique = new Set(parsed.topRows.map(r => r.id)).size
  const insertBlocks = parsed.insertBlocks.length
  const insertRows = parsed.insertBlocks.reduce((n, b) => n + b.rows.length, 0)
  const presetRows = parsed.topRows.filter(r => r.id.startsWith('preset-'))
  const presetPlugins = Object.fromEntries(presetRows.map(r => [r.id, r.presetPlugins.length]))
  const presetPluginsTotal = presetRows.reduce((n, r) => n + r.presetPlugins.length, 0)
  return {
    topRows,
    topUnique,
    insertBlocks,
    insertRows,
    presetBlocks: presetRows.length,
    presetPlugins,
    presetPluginsTotal,
  }
}

/* ------------------------------------------------------------------ 主流程 */

function parseArgs(argv) {
  let root = defaultRepoRoot
  let verbose = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--verbose') { verbose = true; continue }
    if (arg === '--root') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) return { error: '--root 需要目录参数' }
      root = resolve(value)
      i++
      continue
    }
    return { error: `未知参数: ${arg}` }
  }
  return { root, verbose }
}

function findWhitelistEntry(finding) {
  return WHITELIST.find(entry =>
    entry.pairs.includes(finding.pair) &&
    entry.kind === finding.kind &&
    entry.item === finding.item &&
    (entry.detail === undefined || entry.detail === finding.detail) &&
    (entry.fingerprint === undefined || entry.fingerprint === finding.fingerprint))
}

function printFinding(finding, opts) {
  console.log(`  - [${finding.kind}] ${finding.item} — ${finding.detail}`)
  if (finding.fingerprint !== undefined) console.log(`      fingerprint: ${finding.fingerprint}`)
  if (finding.changed !== undefined) {
    const limit = opts.verbose ? finding.changed.length : 6
    for (const op of finding.changed.slice(0, limit)) {
      const mark = op.type === 'template' ? '-' : '+'
      console.log(`      ${mark} ${op.line}`)
    }
    if (finding.changed.length > limit) console.log(`      … 其余 ${finding.changed.length - limit} 行（--verbose 全量）`)
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log([
      '用法: node scripts/check-profile-sync.mjs [--verbose] [--root <repo>]',
      '只读对账 web/super 容器模板与开发档 profile；输出关键计数、白名单差异、未解释差异与 WP1.3/WP1.4/WP1.6 策略断言。',
      '退出码: 0=通过(0 未解释差异、白名单全部命中且策略断言全过), 1=有未解释差异/白名单失效/策略断言失败, 2=用法/工件错误',
    ].join('\n'))
    return 0
  }
  if (args.error !== undefined) {
    console.error(`check-profile-sync: ${args.error}`)
    return 2
  }

  const usedWhitelistPairs = new Map()
  let unexplainedTotal = 0
  let whitelistedTotal = 0

  for (const pair of PAIRS) {
    const templatePath = join(args.root, pair.template)
    const profilePath = join(args.root, pair.profile)
    if (!existsSync(templatePath) || !existsSync(profilePath)) {
      console.error(`check-profile-sync: 工件缺失: ${!existsSync(templatePath) ? pair.template : pair.profile}`)
      return 2
    }
    const template = parsePatch(readFileSync(templatePath, 'utf8'))
    const profile = parsePatch(readFileSync(profilePath, 'utf8'))
    const findings = compareSide(pair, template, profile)
    const metricsT = metricsOf(template)
    const metricsP = metricsOf(profile)

    console.log(`\n=== ${pair.id}: ${pair.template} ↔ ${pair.profile} ===`)
    console.log('关键计数:')
    console.log(`  顶层覆写行: 模板 ${metricsT.topRows}（唯一 id ${metricsT.topUnique}）/ 清单 ${metricsP.topRows}（唯一 id ${metricsP.topUnique}）`)
    console.log(`  insert 块: 模板 ${metricsT.insertBlocks} / 清单 ${metricsP.insertBlocks}`)
    console.log(`  insert 挂载行: 模板 ${metricsT.insertRows} / 清单 ${metricsP.insertRows}`)
    console.log(`  preset 块: 模板 ${metricsT.presetBlocks} / 清单 ${metricsP.presetBlocks}（嵌套插件合计 模板 ${metricsT.presetPluginsTotal} / 清单 ${metricsP.presetPluginsTotal}）`)
    console.log(`    preset 嵌套插件明细: 模板 ${JSON.stringify(metricsT.presetPlugins)} / 清单 ${JSON.stringify(metricsP.presetPlugins)}`)

    const whitelisted = []
    const unexplained = []
    for (const finding of findings) {
      const entry = findWhitelistEntry(finding)
      if (entry === undefined) {
        unexplained.push(finding)
      } else {
        whitelisted.push({ finding, entry })
        const matchedPairs = usedWhitelistPairs.get(entry) ?? new Set()
        matchedPairs.add(finding.pair)
        usedWhitelistPairs.set(entry, matchedPairs)
      }
    }
    console.log(`白名单已解释差异: ${whitelisted.length}`)
    for (const { finding, entry } of whitelisted) {
      console.log(`  - [${finding.kind}] ${finding.item} — ${entry.reason}`)
      if (finding.fingerprint !== undefined) console.log(`      fingerprint: ${finding.fingerprint}`)
      if (finding.changed !== undefined) {
        const limit = args.verbose ? finding.changed.length : 3
        for (const op of finding.changed.slice(0, limit)) {
          console.log(`      ${op.type === 'template' ? '-' : '+'} ${op.line}`)
        }
        if (finding.changed.length > limit) console.log(`      … 其余 ${finding.changed.length - limit} 行（--verbose 全量）`)
      }
    }
    console.log(`未解释差异: ${unexplained.length}`)
    for (const finding of unexplained) printFinding(finding, args)
    if (unexplained.length === 0) console.log(`结果: PASS（${whitelisted.length} 项已登记职责/既有差异）`)
    else console.log('结果: FAIL')

    whitelistedTotal += whitelisted.length
    unexplainedTotal += unexplained.length
  }

  const staleEntries = WHITELIST.filter(entry => {
    const matched = usedWhitelistPairs.get(entry)
    return entry.pairs.some(pair => !matched?.has(pair))
  })
  if (staleEntries.length > 0) {
    console.log(`\n白名单失效（未在声明的形态命中）: ${staleEntries.length}`)
    for (const entry of staleEntries) {
      const matched = usedWhitelistPairs.get(entry)
      const missingPairs = entry.pairs.filter(pair => !matched?.has(pair))
      console.log(`  - [${entry.kind}] ${entry.item}（未命中形态=${missingPairs.join(',')}）: ${entry.reason}`)
    }
  }

  const policyFailures = policyChecks(args.root)
  console.log('\n=== 策略断言（WP1.3 产品定制重放 + WP1.4 默认行与多租户收口 + WP1.6 旧行迁移/包快照 + WP1.7 bundle 退役 + WP1.10 LLM off/compat 语义 + WP2.1 compaction 官方组合 + WP2.4 品牌槽位 + WP2.5 mobile 官方化 + WP2.8 D10 IM 边界 + WP2.9 D9 schedule/presence/prompt-studio 写回边界 + WP2.11 D8 cache-guard 冻结/升级门禁排除 + WP3.2 D13 会话存储默认 JSONL/FTS 关闭边界 + WP3.4 跨会话官方能力禁用/缺席边界）===')
  if (policyFailures.length === 0) {
    console.log('  PASS：tool-fs 全部显式 applyPatch:false；WP1.6 七份配置旧行/旧包名清零且 tool-document 行块 id+包名逐块成对、dsh-doc packages.md 为 rc.2 快照；WP1.7 docker/profile/package.json 为 rc.2 五项默认 bundle 集（chat-import 已移除）；preset 策略与 session-log 收敛；§5.4 高风险默认行显式禁用/隔离/断言、web/super 根 session-query-sqlite 仅 first-search（账号作用域包装）而 embed/ACP openAt:never、agent-team 默认关；WP1.10 四 provider schema 形状/off 语义/GLM 强制思考/opendesign 实测矩阵/ACP mimo/embed MIMO_API_KEY 全部符合；WP2.1 compaction 官方组合行名与 embed 沿用 base 官方行全部符合；WP2.4 ui-brand-official 四工件显式禁用 + eterna-brand 挂载行在位；WP2.5 ui-responsive 四工件未禁用 + eterna-mobile 挂载行在位；WP2.8 D10 官方实验 IM 行/bundle 零引入默认 profile；WP2.9/D9 schedule/ui-schedule/session-reference/tool-session-control 四工件顶层显式禁用、无裸 session_send_message、presence/prompt-studio/tasks 挂载与 flag 合法（含 legacy|official-prefix、legacy|config-editor、scheduleSource 默认 off）；WP2.11/D8 cache-guard 保留源码并标注 frozen（D8/2026-12-16/upgradeGate excluded，lockfile importer 与 tier1 保留）、零 profile/组合/清单依赖/源码运行时引用（仅 compaction e2e 测试面相对路径结构导入）、root verify 全量不回归且 verify:upgrade-gate 与 CI upgrade-gate job 排除 @eterna/cache-guard；WP3.2/D13 全部产品 profile/模板/包补丁不启用 session-persistence-sqlite；web/super 根 session-query-sqlite 仅 openAt: first-search（access 账号作用域包装隔离）且隔离组副本 optional-session-query-sqlite/optional-tool-session-query 禁用 + eterna-session-query 根工具行在位，embed/ACP 仍 openAt: never；docker/profile 默认 bundle/依赖零 SQLite 会话持久化；WP3.4 全部 7 份产品 profile/模板/包补丁跨会话行（session-reference/tool-session-control）顶层 disabled:true 或（embed/ACP）缺席，非 web/super 文件无裸 session_send_message、无 scope=same-account 假隔离。')
  } else {
    console.log(`  FAIL（${policyFailures.length} 项）`)
    for (const failure of policyFailures) console.log(`  - ${failure}`)
  }

  console.log(`\n汇总: 白名单命中 ${whitelistedTotal} 项，未解释差异 ${unexplainedTotal} 项，白名单失效 ${staleEntries.length} 项，策略断言失败 ${policyFailures.length} 项。`)
  if (unexplainedTotal > 0 || staleEntries.length > 0 || policyFailures.length > 0) return 1
  console.log('check-profile-sync 通过。')
  return 0
}

process.exitCode = main()
