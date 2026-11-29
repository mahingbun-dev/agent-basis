/**
 * 领域包骨架生成(domain_pack_init)。
 *
 * 只写**结构性文件**与可替换的占位内容;真正的领域知识由创建器在访谈后通过
 * domain_pack_write 逐步写入。模板全部内联为字符串——容器内不依赖仓库路径。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DOMAIN_PACKS_DIR, SLUG_PATTERN } from './types.ts'

export interface ScaffoldInput {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly purpose?: string | undefined
  readonly interaction?: 'none' | 'chat' | 'ui' | undefined
}

export interface ScaffoldResult {
  readonly ok: boolean
  readonly dir?: string
  readonly files?: readonly string[]
  readonly error?: string
}

const STARTER_PLUGINS = [
  { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
  { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search' },
  { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true } },
  { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'timed', timeout: 300 } },
  { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo' },
] as const

function manifestOf(input: ScaffoldInput): Record<string, unknown> {
  const preset = {
    id: input.slug,
    name: input.name,
    description: input.description,
    order: 500,
    persona: './persona.md',
    skills: ['./skills'],
    plugins: STARTER_PLUGINS,
  }
  return {
    name: `domain-expert-${input.slug}`,
    version: '0.1.0',
    private: true,
    type: 'module',
    main: 'index.js',
    dsh: { presets: [preset] },
  }
}

function indexJs(input: ScaffoldInput): string {
  const toolName = `${input.slug.replace(/-/gu, '_')}_status`
  return `/**
 * ${input.name} — 领域工具入口(个人插件契约:export apply(ctx))。
 * 创建器应把占位工具替换为真实领域工具;每个工具只做一件事。
 */
export function apply(ctx) {
  ctx.tools.register({
    name: ${JSON.stringify(toolName)},
    description: ${JSON.stringify(`${input.name}:报告本领域包的边界与能力(占位工具,请替换)。`)},
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async () => ({
      ok: true,
      domain: ${JSON.stringify(input.name)},
      capabilities: ['待补充'],
      boundaries: ['待补充:明确不能做什么'],
      version: '0.1.0',
    }),
  })
}
`
}

function personaMd(input: ScaffoldInput): string {
  const uiNote = input.interaction === 'ui'
    ? '\n> 注:该领域需要前端界面;个人包不支持 dsh.client,界面部分待管理员 bundle。\n'
    : ''
  return `# ${input.name}

${input.purpose ?? input.description}

## 角色

你是「${input.name}」。${input.description}

- 服务对象:待补充
- 专业范围:待补充
- 不擅长/不承接:待补充

## 语气

- 中文为主,结论先行。
- 不确定时明确说「不确定」,并给出核对路径。
- 不寒暄、不堆砌形容词。

## 硬约束

- 待补充:必须拒绝的场景。
- 待补充:需要审批或人工复核的动作。
- 不编造数据、条款、引用来源。
${uiNote}`
}

function playbookSkill(input: ScaffoldInput): string {
  return `---
name: ${input.slug}-playbook
description: ${input.name}的标准作业流程与输出规范;处理本领域任务时先加载本技能。
whenToUse: 用户提出${input.name}范围内的任务、审阅或方案请求时。
---

# ${input.name} 作业流程

## 1. 确认输入

- 对象/范围是什么?
- 期望交付物是什么(结论、清单、文档、修改稿)?
- 有哪些硬约束(时间、合规、格式)?

## 2. 执行

1. 先列事实与缺口,再给结论。
2. 需要外部信息时说明来源;无法核实时标注「未核实」。
3. 输出结构固定:结论 → 依据 → 风险 → 下一步。

## 3. 自检

- [ ] 是否越过了 persona 的硬约束?
- [ ] 是否把推测写成了事实?
- [ ] 是否给出了可执行的下一步?

## 4. 失败处理

- 信息不足:列出最小补充清单,不要硬编。
- 超出范围:明确拒绝,并建议转交谁/什么工具。
`
}

function readmeMd(input: ScaffoldInput): string {
  const uiLine = input.interaction === 'ui'
    ? '| 前端界面 | 需要 | 个人包不支持 dsh.client;待管理员 bundle |'
    : `| 前端界面 | ${input.interaction === 'chat' ? '仅对话' : '不需要'} | — |`
  return `# ${input.name}

${input.description}

## 能力

- 待补充:这个专家能做什么(动词开头,可验收)。

## 边界

- 待补充:明确不能做什么。
- 待补充:必须拒绝或升级人工的场景。

## 承载

| 组成 | 形态 | 说明 |
|---|---|---|
| 预设 | 个人预设 \`个人 · ${input.name}\` | 会话预设列表选择 |
| 工具 | 个人插件 \`${input.slug}\` | 我的插件;该用户全部会话可见 |
| 技能 | \`${input.slug}-playbook\` | 仅该专家预设会话可见 |
| MCP | 待补充 | 预设内 \`dsh-mcp-client\` 行 |
${uiLine}

## 验收用例

1. 输入:待补充 → 期望:待补充
2. 输入:待补充 → 期望:待补充

## 生命周期

停用或删除本包会注销个人预设;已用该预设创建的会话将无法恢复。
`
}

/** 生成骨架;目录已存在时拒绝(不覆盖用户内容)。 */
export function scaffoldPack(userRoot: string, input: ScaffoldInput): ScaffoldResult {
  if (!SLUG_PATTERN.test(input.slug)) {
    return { ok: false, error: 'slug 非法(小写字母数字与 -,≤32 字符)' }
  }
  if (input.name.trim() === '' || input.name.length > 40) {
    return { ok: false, error: 'name 必须为 1–40 字符' }
  }
  if (input.description.trim() === '' || input.description.length > 240) {
    return { ok: false, error: 'description 必须为 1–240 字符' }
  }
  const dir = join(userRoot, DOMAIN_PACKS_DIR, input.slug)
  if (existsSync(dir)) {
    return { ok: false, error: `包目录已存在:${dir}(不会覆盖;请换 slug 或直接编辑既有包)` }
  }
  const skillDir = join(dir, 'skills', `${input.slug}-playbook`)
  try {
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    const manifest = manifestOf(input)
    const files: Array<[string, string]> = [
      ['package.json', `${JSON.stringify(manifest, null, 2)}\n`],
      ['index.js', indexJs(input)],
      ['persona.md', personaMd(input)],
      ['preset.json', `${JSON.stringify((manifest.dsh as { presets: unknown[] }).presets[0], null, 2)}\n`],
      ['mcp.json', `${JSON.stringify({ servers: [], note: 'MCP 行应放进 package.json 的 dsh.presets[].plugins;此文件仅供人读。' }, null, 2)}\n`],
      [join('skills', `${input.slug}-playbook`, 'SKILL.md'), playbookSkill(input)],
      ['README.md', readmeMd(input)],
    ]
    for (const [relative, content] of files) {
      writeFileSync(join(dir, relative), content, { mode: 0o600 })
    }
    return { ok: true, dir, files: files.map(([relative]) => relative) }
  } catch (error) {
    return { ok: false, error: `骨架生成失败:${error instanceof Error ? error.message : String(error)}` }
  }
}
