---
name: domain-pack-builder
description: 领域专家插件包的创建方法论：访谈清单、文件模板、校验与安装步骤。用户要求创建/修改领域专家、领域助手、专业 agent 或行业技能包时加载。
whenToUse: 用户提到「做一个领域专家」「创建行业助手」「把我们的流程做成 agent」「领域包/专家包」时。
---

# 领域包创建方法论

真值规范：`docs/design/58-领域专家插件包规范.md`。本技能是执行手册，冲突时以规范为准。

## 1. 先判断形态

| 用户想要 | 承载 |
|---|---|
| 一个可切换的专业助手（人格+边界+技能） | 个人领域专家包（本技能） |
| 需要按钮/表单/看板界面 | 个人包不承载 UI；先做无界面版，界面待管理员 bundle |
| 全公司统一的行业包 | L2 `packs/<industry>`，走管理员 bundle，不走本流程 |
| 只是想让模型换个语气 | 不需要装包；改会话预设或 persona 即可 |

## 2. 访谈（不要跳）

按顺序问，每轮最多 3 个问题，拿到答案再继续：

1. **对象**：谁用？他们的岗位/水平？最常做的三件事？
2. **任务**：一次典型会话的输入、输出、频率？成功的标准是什么？
3. **边界**：绝对不能做什么？哪些必须升级给人？哪些必须拒绝？
4. **资料**：读哪些目录/知识库/网页/内部系统？有样例文件吗？
5. **工具**：需要执行命令、查数据库、调内部 API 吗？
6. **界面**：需要按钮/表单/面板吗？给谁看、看什么、点什么？
7. **MCP**：接哪些外部系统？有现成 MCP 吗？HTTP 还是 stdio？凭据怎么给？
8. **技能**：哪些知识要沉淀成独立技能？分别什么时候触发？
9. **审批**：付款/合同/对外发布/删数据等红线？
10. **验收**：用 3–5 条「输入 → 期望输出」描述。

访谈结论写成一张表（对象/任务/边界/工具/技能/MCP/验收），复述给用户确认。

## 3. 生成骨架

调用 `domain_pack_init`：

```
slug: legal-expert        # 小写 kebab-case，也是插件目录名
name: 法律顾问
description: 合同法与采购合规审阅；不替代正式法律意见。
purpose: 为采购团队审阅框架合同，标出风险条款与缺失条款。
interaction: none         # none | chat | ui
```

生成：

```
domain-packs/<slug>/
  package.json      # 清单 + dsh.presets[]
  index.js          # 工具入口（占位工具，待替换）
  persona.md        # 人格（角色/语气/硬约束）
  preset.json       # 人读副本
  mcp.json          # 人读副本
  skills/<slug>-playbook/SKILL.md
  README.md
```

注意：`persona.md`、`skills/`、`tool-skill` 的装配行由装载器自动补齐，**不要**在
`plugins` 里重复写 `@deepseek-ai/dsh-persona` 或 `skill-filesystem`（除非你要自定义
`providerName` 或额外技能目录）。

## 4. 写 persona（≤2KB）

只写三类：

```markdown
# 法律顾问

你是采购团队的法律顾问。只做合同审阅与风险提示，不提供正式法律意见。

## 角色
- 服务对象：采购经理
- 专业范围：框架合同、保密协议、采购订单条款
- 不承接：诉讼策略、对外谈判代表

## 语气
- 中文，结论先行，逐条列风险等级。

## 硬约束
- 不替代正式法律意见；重大条款必须建议外部律师复核。
- 不编造法条或判例；不确定时标注「需核实」。
```

不要写工具用法、流程细节、模板正文——那些放技能。

## 5. 写技能

每个技能一个目录，frontmatter 必须单行：

```markdown
---
name: contract-review-playbook
description: 框架合同审阅的检查清单与风险分级标准。
whenToUse: 用户上传合同或要求审阅条款时。
---

# 合同审阅

## 步骤
1. 识别合同类型与适用法域。
2. 按清单逐条检查：主体、标的、价款、交付、违约、争议解决、保密、知识产权。
3. 每条给风险等级（高/中/低）与修改建议。

## 自检
- [ ] 是否区分了事实与建议？
- [ ] 是否标注了需外部律师复核的条款？
```

- `name` 必须等于目录名，kebab-case，≤64 字符。
- 描述 ≤2000 字符，写“什么时候用”。
- 资源放 `references/`，正文引用相对路径。

## 6. 写工具（`index.js`）

只做一件事；返回值必须可无损序列化：

```js
export function apply(ctx) {
  ctx.tools.register({
    name: 'risk_clause_scan',
    description: '扫描合同文本中的高风险条款关键词，返回命中列表（只读）。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '合同全文' } },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => {
      const hits = ['无限责任', '单方解除', '自动续约'].filter(word => args.text.includes(word))
      return { ok: true, hits }
    },
  })
}
```

纪律：

- 不要返回显式 `undefined`；条件字段用展开 `...(cond ? { x } : {})`。
- 参数用对象根 schema；避免顶层裸属性名 `title`/`description`。
- 工具名会自动加 `user_<account>_` 前缀；只用小写与下划线/短横。
- 需要命令执行时在预设里加 `@deepseek-ai/dsh-tool-bash`，并提醒用户写盘仍在账号目录内。

## 7. 接 MCP

在 `package.json` 的 `dsh.presets[].plugins` 里加一行：

```json
{
  "id": "demo-mcp",
  "name": "@deepseek-ai/dsh-mcp-client",
  "config": {
    "serverName": "demo",
    "transport": "streamable-http",
    "url": "https://mcp.example.com/mcp",
    "failOnStartupError": false
  }
}
```

- 优先 HTTP；stdio 会以宿主进程身份执行，必须向用户明示。
- 预设内 MCP 行**只放免凭据服务器**：不得写明文凭据，也不得写 `${...}` 模板、`expandTemplates` 或 `oauth`（rc.2 会从宿主全局凭据库解析，跨账号越权）；校验器拒绝（PACK007）。
- 需要凭据的 MCP 不要进预设：让用户在设置中配置产品「个人 MCP」服务器（按账号加密存储），其工具会自动出现在该账号会话中，可直接复用。

## 8. 校验与修复

调用 `domain_pack_validate`，错误码：

| 码 | 修复 |
|---|---|
| PACK001 | 补 package.json / name |
| PACK002 | main 改 `.js/.mjs`，入口文件放到包根 |
| PACK003 | 补 `dsh.presets[]`；检查 id/name/description |
| PACK004 | 插件行补 name；删控制面插件；拆小 config |
| PACK005 | 技能目录补 SKILL.md；frontmatter 改单行；name=目录名 |
| PACK006 | 补 persona.md 或改小到 16KB 内 |
| PACK007 | MCP 补 serverName/transport/url/command；删明文凭据、`${...}` 模板、`expandTemplates`/`oauth`（凭据型 MCP 改用「个人 MCP」） |
| PACK008 | 路径改包内相对路径，禁止 `..` 与绝对路径 |
| PACK009 | 缩短名称/描述；slug 改 kebab-case |

循环「改 → 校验」直到 `ok: true`。

## 9. 安装与验收

1. 向用户复述：能做什么、不能做什么、用什么工具、怎么验收；
2. 用户明确同意后调用 `domain_pack_install`（目录已存在要问是否 `overwrite`）；
3. 返回预设 id（`user:<id>:<slug>`）、工具名、技能名；
4. 让用户用「个人 · <名称>」预设新建会话，按验收用例自测；
5. 报告实际结果；失败就回到访谈或校验，不要粉饰。

安装后必须告诉用户：

- 停用/删除个人包会注销预设；
- 已用该预设创建的会话将无法恢复；
- 需要界面时，个人包做不到，需管理员 bundle。

## 10. 常见失败

- **技能不出现**：检查 `skills` 目录、`SKILL.md` frontmatter 是否单行、name 是否等于目录名。
- **预设不出现**：检查包是否 enabled/mounted；`domain_pack_list` 看 `presets`；看 mountError。
- **工具不出现**：工具名撞名或 `apply` 抛错；检查 `domain_pack_list` 的 mountError。
- **MCP 起不来**：`failOnStartupError` 先设 false，查 URL/网络/凭据；stdio 查命令是否存在。
- **会话恢复失败**：预设已被停用/删除；重新启用包，或接受该会话不可恢复。

## 11. 不要做

- 不要为了“看起来完整”编造能力、数据源或验收结果。
- 不要在用户未确认时安装。
- 不要把 UI 需求说成“能实现”。
- 不要引用宿主控制面插件。
- 不要把 persona 写成流程手册。
