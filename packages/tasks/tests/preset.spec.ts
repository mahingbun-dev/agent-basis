/**
 * preset 声明用例(35 号 A25 验收门禁「tests/preset.spec.ts」;34 号 §4-E bundle-patch 承接行
 * 「bundle-patch → packages/tasks/tests/preset.spec.ts」;28 号 §3/§4)。
 *
 * 门禁面(33 号 §1.3 G2-A17 与 §6「压缩组挂载」行,原文拆解):
 * - orchestrator/worker 两组 preset 结构(- insert: 两行 @deepseek-ai/dsh-agent-preset,
 *   config.id 与 src/session/presets.ts 常量交叉钉住——双侧字符串漂移即红);
 * - 压缩组四件套行序不可调换:stale-tool-result-pruner → compaction-basic →
 *   command-compact → tool-result-pruner(28 号 §3 YAML 原文照搬;§4-2 行序保留:
 *   agent/pre-step 先于摘要层泄压,22 号 §4-C6,调换即白烧一次摘要模型调用);
 * - isolate 三键 compaction/toolResultPruner/staleToolResultPruner(28 号 §3;
 *   stale 为本仓 fork 增件,上游 SA 只有两键);
 * - 上游 compaction 行不挂载:全文件无 '@deepseek-ai/dsh-compaction' 引用(B6:生产已
 *   替换、上游从未挂载;22b embed 探针「上游行 disabled: true」的 preset 层对应面——
 *   本包 preset 的 compaction-basic 行 name 即 '@eterna/compaction/engine-plugin',
 *   上游行在本 preset 中不存在而非 disabled,两种形态都等价于「不挂载」);
 * - 压缩组参数与生产(eterna-web profile 同组)一致:stale(5/4096/0.7)、pruner
 *   (8192/4096/1024)两组同参;basic 参数按角色分置——worker 沿用默认参不覆写
 *   (28 号 §2.2),orchestrator 落 53 号 D2 特化参数(thresholdRatio 0.7 +
 *   attachments true,与生产 standard preset 有意分叉,断言在 role-models.spec.ts);
 * - C5 摘要分档键落位(24a C5;33 号 G2-A17):orchestrator 的 compaction-basic 带
 *   summarizationProvider/summarizationModel 空串对(22a §4 拍板 Q1 结论 A「维持会话
 *   模型」;35 号 §12-9 分档键暂留占位),worker 不落分档键——role-models.spec.ts 承接。
 *
 * ★本文件为静态声明面用例:patch 的真实装载与行 active 断言归 super 形态真 boot 门禁
 * (node scripts/verify-eterna-super.mjs,G1-2;A25 交付原文「preset 挂载行 active 且行序
 * 正确,行序由 packctl form-check FORM001 静态看护」)。
 */
import { describe, expect, it } from 'vitest'
import { devSuperProfileText, insertRowsOf, parseRows, parseTasksPatch, superTemplateText } from './fixtures/patch.ts'
import { COMPACTION_ROW_ORDER, ORCHESTRATOR_PRESET_ID, REVIEWER_WORKER_PRESET_ID, WORKER_PRESET_ID } from '../src/session/presets.ts'

/** 解析包根 cordis.patch.yml(单真值;行序即数组序,YAML 列表保序;!!js 前处理见 fixtures/patch.ts)。 */
const rows = parseTasksPatch()
const insertBlock = rows.find(row => row.insert !== undefined)?.insert as Array<Record<string, unknown>> | undefined
const presets = (insertBlock ?? []).filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
const presetConfig = (id: string): Record<string, unknown> => {
  const row = presets.find(preset => (preset.config as Record<string, unknown>).id === id)
  expect(row, `preset ${id} 存在`).toBeDefined()
  return row!.config as Record<string, unknown>
}
/** preset 内压缩组插件行(config.plugins 中 id === 'compaction' 的 cordis:group)。 */
const compactionGroup = (id: string): { isolate: Record<string, unknown>; config: Array<Record<string, unknown>> } => {
  const plugins = presetConfig(id).plugins as Array<Record<string, unknown>>
  const group = plugins.find(plugin => plugin.id === 'compaction')
  expect(group, `${id} 压缩组存在(28 §3)`).toBeDefined()
  return group as unknown as { isolate: Record<string, unknown>; config: Array<Record<string, unknown>> }
}

describe('orchestrator/worker 双 preset 结构(34 §1 cordis.patch.yml 行)', () => {
  it('新增行走 - insert: 且恰三组 @deepseek-ai/dsh-agent-preset(WP7 增 reviewer)', () => {
    expect(insertBlock, '本包行集须为 - insert: 块(裸 id 行会被 applyPatches 丢弃,glue E2E 教训)').toBeDefined()
    expect(presets).toHaveLength(3)
  })

  it.each([
    ['orchestrator', ORCHESTRATOR_PRESET_ID, 'eterna-tasks-orchestrator-preset'],
    ['worker', WORKER_PRESET_ID, 'eterna-tasks-worker-preset'],
    ['reviewer', REVIEWER_WORKER_PRESET_ID, 'eterna-tasks-reviewer-preset'],
  ])('%s preset:config.id 与 src/session/presets.ts 常量交叉钉住(Sessions host.presets 消费面)', (_role, configId, rowId) => {
    const row = insertBlock!.find(item => item.id === rowId)
    expect(row, `行 ${rowId} 存在`).toBeDefined()
    expect((row!.config as Record<string, unknown>).id).toBe(configId)
    // preset 选择器可见性由 name/description 表达(SA 同款;UI 文案中文,AGENTS.md 铁律)。
    expect(String(presetConfig(configId).name)).toMatch(/[\u4e00-\u9fff]/)
    expect(String(presetConfig(configId).description)).toMatch(/[\u4e00-\u9fff]/)
  })

  it('三组 preset 压缩组齐备,行序 stale→basic→command→pruner 不可调换(28 §3/§4-2;G2-A17)', () => {
    for (const id of [ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID, REVIEWER_WORKER_PRESET_ID]) {
      const group = compactionGroup(id)
      expect(group.config.map(row => row.id)).toEqual([...COMPACTION_ROW_ORDER])
    }
  })

  it('isolate 三键 compaction/toolResultPruner/staleToolResultPruner(28 §3;stale 为 fork 增件)', () => {
    for (const id of [ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID, REVIEWER_WORKER_PRESET_ID]) {
      expect(compactionGroup(id).isolate).toEqual({ compaction: true, toolResultPruner: true, staleToolResultPruner: true })
    }
  })

  it('压缩组官方组合(WP2.1):stale/engine-adapter 自研薄层 + 官方 command-compact/pruner,旧 fork 行名不再出现', () => {
    const FORK_ROW_NAMES = new Set([
      '@eterna/compaction/basic-plugin',
      '@eterna/compaction/command-plugin',
      '@eterna/compaction/pruner-plugin',
    ])
    for (const id of [ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID, REVIEWER_WORKER_PRESET_ID]) {
      const rowsById = new Map(compactionGroup(id).config.map(row => [String(row.id), row]))
      expect(rowsById.get('stale-tool-result-pruner')!.name).toBe('@eterna/compaction/stale-plugin')
      expect(rowsById.get('compaction-basic')!.name).toBe('@eterna/compaction/engine-plugin')
      expect(rowsById.get('command-compact')!.name).toBe('@deepseek-ai/dsh-command-compact')
      expect(rowsById.get('command-clear')!.name).toBe('@eterna/compaction/clear-plugin')
      expect(rowsById.get('tool-result-pruner')!.name).toBe('@deepseek-ai/dsh-compaction-tool-result-pruner')
      for (const row of compactionGroup(id).config) {
        expect(FORK_ROW_NAMES.has(String(row.name)), `${id}/${row.id} 旧 fork 行名`).toBe(false)
      }
    }
    // 官方基础引擎不单挂独立行:由 engine-plugin 适配层继承并挂载(避免重复 compaction service)。
    const upstreamBasicRows: string[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return }
      if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value)) {
          if (key === 'name' && item === '@deepseek-ai/dsh-compaction-basic') upstreamBasicRows.push(String(item))
          walk(item)
        }
      }
    }
    walk(rows)
    expect(upstreamBasicRows, '官方 dsh-compaction-basic 不应作为独立行重复挂载').toEqual([])
  })

  it('压缩组参数与生产同组一致(eterna-web profile 同参;stale/pruner 行;basic 分置见 role-models.spec,28 §2.2 + 53 D2)', () => {
    for (const id of [ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID, REVIEWER_WORKER_PRESET_ID]) {
      const rowsById = new Map(compactionGroup(id).config.map(row => [String(row.id), row]))
      expect(rowsById.get('stale-tool-result-pruner')!.config).toEqual({ keepGroups: 5, minSavingsTokens: 4096, thresholdRatio: 0.7 })
      expect(rowsById.get('tool-result-pruner')!.config).toEqual({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
    }
  })

  it('worker 的 bash-sandbox 前台命令超时行在册(SA 值 5000;35 号 §12-12 未拍板,值变更有意识)', () => {
    const plugins = presetConfig(WORKER_PRESET_ID).plugins as Array<Record<string, unknown>>
    const shellGroup = plugins.find(plugin => plugin.id === 'shell') as { config: Array<Record<string, unknown>> } | undefined
    expect(shellGroup, 'worker shell 组存在(24 §2.4 分水岭设计)').toBeDefined()
    const bash = shellGroup!.config.find(row => row.id === 'bash-sandbox') as { config: Record<string, unknown> } | undefined
    expect(bash, 'bash-sandbox 行存在').toBeDefined()
    expect(bash!.config.timeoutMs).toBe(5000)
    expect(bash!.config.maxTimeoutMs).toBe(5000)
  })

  it('worker 挂载 tool-media-subagent，允许按需选用文生图与视频生成预设且禁止递归嵌套', () => {
    const plugins = presetConfig(WORKER_PRESET_ID).plugins as Array<Record<string, unknown>>
    const mediaSubagent = plugins.find(plugin => plugin.id === 'tool-media-subagent') as
      { name?: unknown; config?: Record<string, unknown> } | undefined
    expect(mediaSubagent, 'worker tool-media-subagent 行存在').toBeDefined()
    expect(mediaSubagent!.name).toBe('@deepseek-ai/dsh-tool-subagent')
    expect(mediaSubagent!.config).toEqual({
      provider: 'spawn',
      toolName: 'media_subagent',
      allowedAgentPresets: ['eterna-image-gen', 'eterna-video-gen'],
      maxDepth: 1,
    })
  })

  // ★60 号 WP0(orchestrator 写面硬收口,2026-12-01 用户拍板「直接移除 bash」):
  // 反向断言——主会话 preset 不得出现任何执行/写盘面。旧形态只关 tool-fs 的 write/edit,
  // bash 仍可 `echo > file` 写工作区,「只读」只是 prompt 约定而非硬边界(60 号 §11.1)。
  it('orchestrator 无任何执行/写盘面:无 shell 组、无 tool-jobs、tool-fs 只读(60 号 WP0)', () => {
    const plugins = presetConfig(ORCHESTRATOR_PRESET_ID).plugins as Array<Record<string, unknown>>
    const ids = plugins.map(plugin => String(plugin.id))
    // 整组缺席:bash/pwsh 沙箱与对应工具,连同依赖它们的 job 等待面。
    expect(ids).not.toContain('shell')
    expect(ids).not.toContain('tool-jobs')
    // 结构面再兜一层:任何行(含嵌套)都不得解析到执行类包名。
    const executionPackages = ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox',
      '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-jobs']
    const found: string[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return }
      if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value)) {
          if (key === 'name' && typeof item === 'string' && executionPackages.includes(item)) found.push(item)
          walk(item)
        }
      }
    }
    walk(plugins)
    expect(found, `orchestrator 内的执行类包:${found.join(', ') || '无'}`).toEqual([])
    // fs 读面保留但写面关闭(读工单产物经 orchestrator_read,写盘一份不留);
    // rc.2 applyPatch 默认跟随 edit=true,须显式关闭 applyPatch 工具面。
    const fs = plugins.find(plugin => plugin.id === 'tool-fs') as { config?: Record<string, unknown> } | undefined
    expect(fs, 'tool-fs 读面保留').toBeDefined()
    expect(fs!.config).toEqual({ write: false, edit: false, applyPatch: false })
  })

  it('worker 仍保留 shell 组与 tool-jobs(执行权在 worker,收口只针对主会话)', () => {
    const ids = (presetConfig(WORKER_PRESET_ID).plugins as Array<Record<string, unknown>>).map(plugin => String(plugin.id))
    expect(ids).toContain('shell')
    expect(ids).toContain('tool-jobs')
  })
})

describe('R22 restatement:super 模板/开发档 profile ≡ 包源(40 号 S-3 纪律 2;2026-11-21 接线)', () => {
  /** 一份行集里的 tasks 三 preset 行(按 config.id 取,保持包源序)。 */
  const restatedTasksPresets = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
    (insertRowsOf(rows) ?? []).filter(row => row.name === '@deepseek-ai/dsh-agent-preset'
      && [ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID, REVIEWER_WORKER_PRESET_ID]
        .includes((row.config as Record<string, unknown> | undefined)?.id as string))
  const sourcePresets = restatedTasksPresets(parseTasksPatch())

  it('包源恰三行(前置 sanity:worker → orchestrator → reviewer)', () => {
    expect(sourcePresets).toHaveLength(3)
    expect((sourcePresets[0]!.config as Record<string, unknown>).id).toBe(WORKER_PRESET_ID)
    expect((sourcePresets[1]!.config as Record<string, unknown>).id).toBe(ORCHESTRATOR_PRESET_ID)
    expect((sourcePresets[2]!.config as Record<string, unknown>).id).toBe(REVIEWER_WORKER_PRESET_ID)
  })

  it.each([
    ['super 容器模板', superTemplateText],
    ['开发档 super profile', devSuperProfileText],
  ])('%s 的 insert 复述与包源深等(逐字漂移即红)', (_name, text) => {
    const restated = restatedTasksPresets(parseRows(text))
    expect(restated).toHaveLength(3)
    expect(restated).toEqual(sourcePresets)
  })

  it.each([
    ['super 容器模板', superTemplateText],
    ['开发档 super profile', devSuperProfileText],
  ])('%s 的 eterna-tasks 挂载行在 preset 行之前(同一 insert 块内,R22 接线局部性)', (_name, text) => {
    const rows = insertRowsOf(parseRows(text))
    const presetAt = rows.findIndex(row => row.name === '@deepseek-ai/dsh-agent-preset'
      && (row.config as Record<string, unknown> | undefined)?.id === ORCHESTRATOR_PRESET_ID)
    const pluginAt = rows.findIndex(row => row.id === 'eterna-tasks' && row.name === '@eterna/tasks')
    expect(presetAt).toBeGreaterThan(-1)
    expect(pluginAt).toBeGreaterThan(-1)
    expect(pluginAt).toBeLessThan(presetAt)
  })
})
