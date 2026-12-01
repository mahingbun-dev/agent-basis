# 60 · Super 多账号单主会话与分角色模型策略开发设计

> 状态：**方案定稿，尚未实施**。本文把 2026-12-01 superagent 审查与后续三轮拍板收敛为可施工契约。
> 范围：`@eterna/access` / `@eterna/tasks` / `@eterna/workbench` / `@eterna/imagegen` 及 super 容器模板。
> 关联：[23 号](23-记忆多租户分库设计.md)（per-account store 池与 fail-closed）、[24 号](24-主动工作体系融合设计-任务内核与chat-demo范式.md)（任务内核）、[26 号](26-扩展模型-插件领域包与专业agent.md)（专业 worker）、[27 号](27-执行者模型与冲突解决-superagent与subagent对照.md)（三层权力结构）、[35 号](35-tasks内核开发文档.md)（tasks 实施）、[46 号](46-角色模型选择策略.md)（角色模型现状）、[52 号](52-会话级super标记与任务设置分区.md)（设置与入口）、[53 号](53-主会话上下文治理-orchestrator特化压缩与话题分治.md)（单主会话上下文治理）。
> 图示：本文 §12 有时序图；可编辑画板见 [60-super-user-flow.excalidraw](60-super-user-flow.excalidraw)。

---

## 0. 一句话结论

**以账号为唯一隔离与归属边界：每个账号有且只有一个主会话、一套 tasks runtime 和一份模型策略；主 agent 只选择工作类型与 effort，服务端按账号配置确定 worker preset、模型和备用链，worker 与全部媒体产物只能落在该账号的工单目录，任何归属解析失败都 fail-closed。**

---

## 1. 已拍板决策

| # | 决策 | 最终口径 |
| --- | --- | --- |
| D1 | 多账号隔离 | super 必须支持多账号；账号之间的主会话、工单、设置、文件、媒体、SSE、RPC 均隔离。 |
| D2 | 每账号一个主会话 | 每个账号都能自动获得一个可派发 worker 的主会话；**同一账号至多一个**，多个标签页仍打开同一个。 |
| D3 | 主会话系统创建 | 主会话由系统按账号 `ensure`，不提供“新建主会话”入口；普通 `session/create` 不得伪造 orchestrator 主会话。 |
| D4 | 按工作类型派 worker | orchestrator 选择 `workType + effort`，不再只有统一的通用 worker 概念。 |
| D5 | 模型显式可配 | orchestrator、simple、code、research、reviewer、image、video 分角色配置；账号本人可在设置弹窗查看和修改。 |
| D6 | 服务端选模 | worker 不随意选模型；服务端按账号模型策略确定性解析 primary/fallback，并把选择快照固化进 Execution。 |
| D7 | effort 与并行数解耦 | `effort` 管模型/推理/预算；`maxSubagents` 管并行，禁止继续用“复杂=10+ subagents”代替真实能力。 |
| D8 | reviewer 只读 | reviewer 使用硬只读 preset；可要求与执行者不同 provider，fallback 不得静默破坏该约束。 |
| D9 | 媒体双路径 | 纯图片/视频请求可直接派媒体 Ticket worker；混合任务保留 worker → media_subagent。 |
| D10 | 产物账号归属 | worker 文件与媒体统一落 `<账号工作区>/.ticket/<ticketId>/`；禁止共享进程 cwd 兜底。 |
| D11 | 配置生效边界 | orchestrator 配置自下一次 Eval 起生效，worker/reviewer/media 配置只影响新工单/新子代理；进行中的回合与 Assignment 保持原选择，实际 fallback 留痕。 |
| D12 | 不破坏现有任务契约 | 委派四要素必须真正交给 worker；ready 门禁必须进入生产汇报路径，relay 只能报告门禁后的真实状态。 |

### 1.1 非目标

- 同一账号多个主会话、按专业多个 orchestrator。
- worker 在会话内绕过账号策略任意切 provider/model。
- 为每种工作类型复制一整份平台 preset YAML；优先共享基础 preset + 受控增量。
- 首版自动给模型打分、自动猜价格、自动选择“最便宜可用模型”。首版以账号显式配置为准。
- 用 UI 隐藏代替服务端鉴权，或以 admin 身份默认开放所有账号内容。
- 在没有通用 subagent 工具与测试前承诺复杂任务自动扩成多 agent 团队。
- 新增独立模型配置页面；设置仍走 `settings.section` 原生扩展点。

---

## 2. 当前基线与必须修正的断点

以下均为 2026-12-01 当前工作树事实，不是目标行为：

| 面 | 当前事实 | 证据 |
| --- | --- | --- |
| 单 realm | super 模板固定 `realm: Mr.Ma`，不是按登录账号解析完整 runtime | `docker/profile/cordis.super.patch.yml.template:716-721` |
| 单 master | `masterId` 单值，webchat、候选、relay、工具、徽标均只认它 | `packages/tasks/src/plugin.ts:746-757`；`packages/tasks/src/sources/webchat.ts:136-146` |
| 工作台 | 登录后 SSE 直接订阅共享 hub 快照 | `packages/access/src/stream.ts:89-132`；`packages/workbench/src/stream/live-hub.ts:250-273` |
| webchat 回执 | `source='webchat'` 无渠道适配器，Outbox 回执会长期 pending；worker relay 是另一条内部通知链 | `packages/tasks/src/effects/channels-delivery.ts:39-44`；`packages/tasks/src/effects/outbox.ts:73-84` |
| worker | accept 无工作类型/preset/model 字段，每票固定 `worker-<ticketId>` + `eterna-tasks-worker` | `packages/tasks/src/tools/orchestrator.ts:99-127`；`packages/tasks/src/session/presets.ts:13-17` |
| 模型 | `eval.model` / `executor.model` 是角色级静态配置；无按工单选模和跨模型 fallback | `packages/tasks/src/policy/settings.ts:67-83`；`packages/tasks/src/session/sessions.ts:252-287` |
| 委派 | 四要素写 Decision，但未进入 assignment/首发 payload；显式 route 还把 scope 写成标题 | `packages/tasks/src/tools/orchestrator.ts:158-166`；`packages/tasks/src/executor/dsh.ts:123-136` |
| ready 门禁 | `TicketGates` 有独立实现与单测，真实 worker 工具直接 `engine.report` | `packages/tasks/src/executor/gates.ts:148-189`；`packages/tasks/src/tools/worker.ts:128-142` |
| 媒体 | worker 可调 `media_subagent`；未开子代理模型选择，自动切模失败被吞 | `packages/tasks/cordis.patch.yml:117-129`；`packages/imagegen/src/index.ts:428-440` |
| 媒体目录 | 直接工具固定 `process.cwd()`；adapter 依赖不可靠的 `agent.options.cwd` | `packages/imagegen/src/index.ts:358-365,406-421` |

**施工含义：多账号不是把固定 realm 改成请求参数，模型配置也不是把手填输入框换成下拉框。必须同时改 runtime 生命周期、执行契约、文件归属和生产门禁。**

---

## 3. 产品对象与不变量

### 3.1 核心对象

| 对象 | 定义 | 归属 |
| --- | --- | --- |
| `AccountContext` | 由当前 principal 解析出的 `{ realm, ownerId, workspaceRoot }` | access |
| `AccountRuntime` | 某账号完整 tasks 实例：Engine、Sessions、Effects、Outbox、settings、master | 每账号一个 |
| `MasterSession` | 该账号唯一 orchestrator 会话 | 每账号一个 |
| `WorkerProfile` | 平台定义的工作类型能力、 preset/增量、交付物和子代理约束 | 平台资产 |
| `ModelPolicy` | 账号为各角色显式配置的 primary/fallback/effort 策略 | 每账号一份 |
| `ExecutionModelSnapshot` | accept 时解析出的不可变模型选择与理由 | 每 Ticket 一份 |
| `TicketWorkspace` | `<账号工作区>/.ticket/<ticketId>/` | 每 Ticket 一个 |

### 3.2 必须始终成立的不变量

1. 所有 tasks 请求只能先由 principal 得到 `AccountContext`，再得到 runtime；禁止直接传 realm 绕过 principal。
2. `realm` 使用稳定账号标识，不使用可修改显示名；账号与工作区一一对应。
3. 每账号最多一个 master；master 只能内部 `ensure`，不能经公网创建接口指定。
4. Ticket 的 realm、Mandate realm、Execution workspace、worker session owner 必须一致。
5. worker/media/subagent 的 cwd 必须位于本 Ticket 目录；归属不明即拒绝生成，不退回 `/data`。
6. `workType` 决定能力面，`effort` 决定模型/推理/预算，二者不得由自由文本代替。
7. accept 后模型快照不变；配置热改不改写历史 Execution。
8. reviewer 对目标与实现永远没有通用写工具；审查结果只能经专用结构化出口持久化。provider diversity 若开启，对 primary 和 fallback 同样生效。
9. 四要素必须进入 Execution 和 worker 首发 payload；Mandate scope 不得再用标题冒充。
10. ready 必须经过结构与交付物门禁；relay 使用落库后的真实报告状态。
11. 账号 B 即使知道账号 A 的 sessionId、ticketId、文件名，也不能读取或修改。
12. worker/session/effect 的宿主级 ID 必须全局唯一且可反查 realm；不得假设 `worker-<ticketId>` 天然不会跨账号碰撞。

---

## 4. 目标架构

```mermaid
flowchart LR
    subgraph A["账号 A"]
        MA["唯一主会话<br/>orchestrator-A"] --> RA["AccountRuntime A<br/>Engine / Effects / Outbox"]
        RA --> WA["Worker / Reviewer / Media"]
        WA --> FA["工作区 A/.ticket/&lt;ticketId&gt;/"]
        PA["模型策略 A"] --> RA
    end
    subgraph B["账号 B"]
        MB["唯一主会话<br/>orchestrator-B"] --> RB["AccountRuntime B"]
        RB --> WB["Worker / Reviewer / Media"]
        WB --> FB["工作区 B/.ticket/&lt;ticketId&gt;/"]
        PB["模型策略 B"] --> RB
    end
    P["access principal"] --> MA
    P --> MB
    MA -. "不可读" .-x RB
    MB -. "不可读" .-x RA
    FA -. "不可读" .-x MB
    FB -. "不可读" .-x MA
```

### 4.1 组件职责

| 组件 | 职责 | 明确不负责 |
| --- | --- | --- |
| `AccountContextResolver` | principal/session → realm、owner、workspace | 不创建 Ticket，不选模型 |
| `AccountRuntimeManager` | 懒建/复用/恢复每账号 runtime；唯一生命周期 owner | 不直接处理模型面工具 |
| `MasterRegistry` | realm ↔ master session ↔ owner 唯一映射 | 不管普通会话数量 |
| `WorkerProfileRegistry` | 工作类型、能力、prompt/preset 增量、deliverable、子代理策略 | 不存账号模型选择 |
| `AccountModelPolicyStore` | 账号模型策略读、校验、CAS 写、revision | 不决定 Ticket 类型 |
| `ExecutionModelResolver` | workType+effort → 兼容 primary/fallback → 快照 | 不自由调用 LLM 评分 |
| `ArtifactResolver` | agent/session → ticket/cwd → 产物目录 | 不接受调用方任意绝对路径 |
| `TicketGates` | 结构、媒体 artifact、review/replay 门禁 | 不代替 worker 写产物 |

---

## 5. 多账号 runtime 与单主会话

### 5.1 AccountContext

```ts
interface AccountContext {
  /** access 稳定账号键，当前 accountOf() 语义的唯一真值。 */
  readonly realm: string
  readonly ownerId: number
  /** 已由 access 开通并校验存在的账号工作区绝对路径。 */
  readonly workspaceRoot: string
}
```

两条入口必须收敛到同一解析实现：

- HTTP/RPC/SSE：mux principal → AccountContext；
- agent 工具/后台事件：agent.session → access 会话归属/工作区 → AccountContext；
- channels/webhook：渠道 binding → owner 账号 → AccountContext；来源 payload 不得直接指定 realm 或覆盖绑定账号。

匿名、归属行缺失、工作区不匹配、目录不存在均返回结构化错误；**不得使用默认账号、固定 Mr.Ma 或进程 cwd 兜底。**

### 5.2 AccountRuntimeManager

当前 `createTasks()` 返回单 realm runtime，内部另有 Store LRU。目标改为：

```ts
interface AccountRuntimeManager {
  forAccount(account: AccountContext): Promise<AccountRuntime>
  disposeAccount(realm: string): Promise<void>
  dispose(): Promise<void>
}
```

每个 `AccountRuntime` 持有自己的：

- Store / Engine / Evals / Tickets / Assignments；
- Sessions / masterId / role sections / active-tickets；
- Effects / Outbox / WorkerSlots / budgets；
- settings / health / subscriptions / boundary compaction。

**宿主装配约束：**

1. `defineTasksPlugin` 在宿主中仍只装配一次，`AccountRuntimeManager` 是其内部的账号实例管理器；不得按账号重复执行插件 apply，避免 service id、全局工具、健康项和事件监听重名。
2. orchestrator 工具、webchat 入口、workbench SSE/hub 在宿主层只注册一次，执行时按 agent.session 或 principal 动态解析 AccountRuntime；worker 的 per-agent 工具与 role section 仍只注册到对应 agent.ctx。
3. 健康项、日志和审计键必须带 realm；不得让多个 AccountRuntime 认领同名全局健康项。
4. 新 worker session ID 采用带 realm 的命名空间（如 `worker-<realm>-<ticketId>`），或提供等强的全局唯一证明与反查映射。既有 `worker-<ticketId>` 只在 Mr.Ma 迁移兼容层解析，不能继续作为跨账号通用规则。
5. 启动时先根据 MasterRegistry/持久台账找出有开放 Assignment 或未结算 Effects 的账号并恢复；无活动账号仍可懒建，不能等用户再次打开页面后才恢复后台工作。

**生命周期约束：**

1. 首次进入 super 或首次处理该账号任务时懒建；同 realm 并发 `forAccount` 必须共享同一个 in-flight Promise。
2. Store 与 Runtime 不得形成两个独立 LRU 所有者；Runtime 是 Store、事件订阅和会话引用的唯一生命周期 owner。
3. 现有 Store 池的 8 实例/10 分钟参数不能直接照搬到 Runtime：活动 master turn、open Assignment、未结算 Effects/Outbox、活跃 SSE 期间禁止逐出。
4. 首版只实现“进程关闭时全量 dispose + 账号显式安全回收”；空闲自动回收须在容量探针后单独开启，不与多账号正确性 PR 混入。
5. 进程重启后按账号恢复主会话、开放工单和持久 Effects；恢复仍按 realm 隔离。

### 5.3 MasterRegistry

主会话继续使用确定性 ID：

```ts
masterSessionId(realm) = `orchestrator-${realm}`
```

增加独立归属记录（可实现于 access 账本，不在普通 sessions 表加 owner 唯一约束）：

```text
realm        PRIMARY KEY
session_id   UNIQUE NOT NULL
owner_id     NOT NULL
created_at   NOT NULL
updated_at   NOT NULL
```

规则：

- 账号首次进入 super 时 ensure；之后复用同一 ID。
- 多标签页、并发首进、重启均幂等。
- 删除后再次进入可重建同 ID，并恢复 access 归属；历史 Ticket 不因此改主。
- 公网 `session/create` 对 `agentPreset=eterna-tasks-orchestrator` 一律拒绝；该 preset 标记为系统 preset，不在普通选择器展示。
- 角色面、worker 面、候选卡、relay、active-tickets、边界压缩均从当前 AccountRuntime 取 master，不再读全局单值。

---

## 6. WorkerProfile：工作类型与执行能力

### 6.1 类型定义

```ts
type WorkType = 'simple' | 'code' | 'research' | 'reviewer' | 'image' | 'video'
type EffortTier = 'simple' | 'compare' | 'complex'

interface WorkerProfile {
  readonly id: WorkType
  readonly presetId: string
  readonly promptSection: string
  readonly acceptedEfforts: readonly EffortTier[]
  readonly toolPolicy: 'simple' | 'code' | 'research' | 'read-only' | 'media'
  readonly deliverable: 'default' | 'research' | 'review' | 'image' | 'video'
  readonly subagentPolicy: 'none' | 'reviewer' | 'media' | 'reviewer-and-media'
}
```

orchestrator 是模型角色，不是 WorkType；它继续在每账号唯一主会话运行。

### 6.2 平台初始档案

| 工作类型 | preset/增量 | 工具边界 | 交付物 |
| --- | --- | --- | --- |
| simple | 共享 `eterna-tasks-worker` + simple section | 基础工具；无子代理 | 默认工单产物 |
| code | 共享基础 preset + code section | 编码工具；可派 reviewer；按声明可派 media | 实现、证据、检查记录 |
| research | 共享基础 preset + research section | web/knowledge/read；长上下文模型；可派 reviewer/media | 研究正文、引用、证据 |
| reviewer | 新增 `eterna-tasks-reviewer` 硬只读 preset | 对目标仅 read/grep/glob、工单只读；无 write/edit/bash/对外发送；审查结论走 `review_submit` | 结构化审查结论、问题、证据 |
| image | 现有 `eterna-image-gen` | 仅图片生成、工单协作与 `media_submit`；无通用写实现工具 | 图片、结构化生成 manifest、证据 |
| video | 现有 `eterna-video-gen` | 仅视频生成、工单协作与 `media_submit`；无通用写实现工具 | 视频、结构化生成 manifest、证据 |

基础 preset 不复制全量 YAML。code/research/simple 的差异化由受控 prompt section、工具策略和 deliverable 组合；reviewer 因需要硬只读边界，使用独立 preset。

### 6.3 orchestrator 可见的能力目录

主会话新增有界 `worker-profiles` section，只包含：

- 工作类型及何时使用；
- accepted efforts；
- 可用交付物类型；
- 是否允许 reviewer/media 子代理。

不包含其他账号信息，不让主 agent自由编写 preset 名或工具白名单。accept 的 `workType` 必须命中注册表，未知值由服务端拒绝。

---

## 7. 账号级模型策略

### 7.1 为什么由 access 账号域持有

模型策略同时被 Tier2 tasks 和 Tier1 imagegen 消费。若只存 tasks，imagegen 将被迫反向依赖 tasks，web/super 也会形成两套默认模型真值。因此：

- **配置真值归 access 账号域**，路径为 `<账号工作区>/.eterna/model-policy.json`；
- tasks 与 imagegen 通过结构化 `AccountModelPolicyFace` 现读，不 import 对方服务实例；
- 文件只含模型选择与偏好，不含 API key；写路径原子化（临时文件 + rename）并带 revision；
- access 路由只按当前 principal 解析文件，调用方不能指定他人路径。

**同步执行约束：**当前 Engine `decide` 是同步事务，不能在其中临时读取 JSON 或等待网络 modelCatalog。`AccountRuntimeManager.forAccount` 必须在 runtime 就绪前预加载并校验策略，ExecutionModelResolver 只读内存中的 revisioned snapshot。保存顺序为“原子写文件 → 发布新缓存到对应 runtime → 返回成功”；缓存缺失或失效时 fail-closed。文件 watch 只用于外部修改后的再校验/失效通知，不作为权限或一致性兜底。

### 7.2 策略模型

```ts
type ModelRole = 'orchestrator' | 'simple' | 'code' | 'research' | 'reviewer' | 'image' | 'video'
type ReasoningChoice = 'auto' | (string & {}) // auto 为保留值，其余值必须命中模型目录声明的档位

interface ModelChoice {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningChoice
}

interface RolePolicy {
  readonly primary: ModelChoice | null
  readonly fallbacks: readonly ModelChoice[]
}

interface ModelPolicyDocument {
  readonly schemaVersion: 1
  readonly revision: number
  readonly orchestrator: RolePolicy
  readonly simple: RolePolicy
  readonly code: RolePolicy & { readonly byEffort: Partial<Record<EffortTier, RolePolicy>> }
  readonly research: RolePolicy & { readonly byEffort: Partial<Record<EffortTier, RolePolicy>> }
  readonly reviewer: RolePolicy & { readonly requireDifferentProvider: boolean }
  readonly image: RolePolicy & { readonly preference: 'quality' | 'balanced' | 'speed' | 'cost' }
  readonly video: RolePolicy & { readonly preference: 'quality' | 'balanced' | 'speed' | 'cost' }
}
```

规则：

- simple/reviewer/image/video 只读默认 RolePolicy，不显示无意义的 effort 三档。
- code/research 支持“默认 + simple/compare/complex 可选覆盖”；缺档回默认 RolePolicy。
- `reasoningEffort:'auto'` 才交 thinking-auto；固定档位不得被 thinking-auto 改写。
- `null` 只用于迁移期“未配置”，新工单若对应角色无有效 primary/fallback 必须明确报“请完成模型配置”，不猜模型。
- 图片/视频的 preference 只用于账号显式 fallback 排序提示，不虚构价格或自动替换 primary。

### 7.3 模型能力与校验

模型目录需要逐步补齐以下元数据：

```text
provider/model/enabled
inputModalities / outputModality
toolCalling / structuredOutput
contextWindow / reasoningEfforts
pricing: token | image | video-second | unknown
```

校验原则：

1. 明确停用、模态不符、明确不支持所需能力：拒绝。
2. image/video 的输出模态必须明确匹配；图生图另校验 image input。
3. code/research/orchestrator 对工具、结构化输出、上下文按角色校验。
4. 能力“未知”不得伪报为“支持”；UI 显示“未声明”。文本角色可保留并加验证警告，媒体模态未知不可选。
5. 价格只能来自供应商真实数据或账号显式配置；未知价格不是 0，不参与“成本优先”自动断言。
6. 保存时校验一次，launch 时再校验一次，防止目录/启用在两次操作之间变化。

---

## 8. accept、Execution 与 worker 启动契约

### 8.1 orchestrator accept

新增字段并保留四要素：

```ts
interface AcceptRouteItem {
  readonly kind: 'accept'
  readonly trigger_id: string
  readonly work_type: WorkType
  readonly effort?: EffortTier
  readonly title: string
  readonly acknowledgement: string
  readonly delegation: {
    readonly objective: string
    readonly output_format: string
    readonly tool_guidance: string
    readonly task_boundaries: string
  }
  readonly note?: string
}
```

- code/research 必须给 effort；simple/reviewer 可使用 simple 或不填；image/video 不接受 effort。
- 删除无实际执行语义的 `worktree_name` 必填遗留。
- `delegation.task_boundaries` 是 Mandate scope 的正式来源；标题只是展示。
- 路由注记仍只是背景，不替代四要素。

### 8.2 ExecutionModelSnapshot

```ts
interface ExecutionModelSnapshot {
  readonly workType: WorkType
  readonly effort?: EffortTier
  readonly policyRevision: number
  readonly primary: ModelChoice
  readonly fallbacks: readonly ModelChoice[]
  readonly selectionReason: string
  readonly selectedAt: string
}
```

`Execution` 扩展为：

```ts
interface Execution {
  readonly name: string
  readonly directory: string
  readonly assignment: string
  readonly workType: WorkType
  readonly effort?: EffortTier
  readonly delegation: Delegation
  readonly presetId: string
  readonly model: ExecutionModelSnapshot
  readonly maxSubagents?: number
}
```

约束：

- 四要素同时结构化落 Execution，并进入首次 worker JSON payload；长文本仍走分页读取。
- `Sessions.ensure` 从“角色只选 orchestrator/worker”升级为消费 `WorkerLaunchSpec { presetId, modelSnapshot, profileSection }`。
- 纯媒体 worker 与 `media_subagent` 都必须在创建时传入同一套 preset/model/cwd 绑定；不得省略 preset 后继承父 worker，也不得依赖 `agent/created` 的 queueMicrotask 事后静默补选模型。运行期钩子最多做一致性复核，失败必须显式报错。
- 受管 worker 调用 `image_generate/video_generate` 时，实际模型只能来自 Execution/Assignment；移除或拒绝任意 `model` 覆盖参数，不得借直接工具绕过账号策略。非 tasks 的独立媒体会话同样按本账号 media 策略与目录守卫执行。
- 被 tasks 管理的 worker 模型选择器显示“由执行模型策略管理”，不再提供第二个任意写入口。
- 配置热改只影响新 Ticket；旧 Ticket 重启/resume 仍读自己的模型快照。

### 8.3 fallback 与实际模型留痕

- primary 不可用且允许 fallback 时，按快照顺序选择第一个仍满足角色约束的模型。
- reviewer 开启 provider diversity 时，执行者 provider 及其同源 fallback 均排除。
- 每次 Assignment 记录 `requestedModel`、`actualModel`、`fallbackReason`；重试同一 Assignment 默认不重复已产生的副作用。
- 有外部副作用的任务恢复时优先保持 actualModel；跨模型恢复必须留下明确原因，不做无记录切换。

---

## 9. 文件、媒体与访问权限

### 9.1 目录契约

```text
<账号工作区>/
  .eterna/
    tasks.sqlite3
    model-policy.json
  .ticket/
    <ticketId>/
      progress.md
      decisions.md
      evidence.md
      result/                       # 可选的领域交付物
      .eterna/
        images/
        videos/
```

worker cwd 恒为 `.ticket/<ticketId>/`。worker、reviewer、media 子代理读取与写入都只能落在被授权的子树；reviewer 只有读权限。

### 9.2 ArtifactResolver

```ts
interface ArtifactResolver {
  resolveForAgent(agent: unknown, kind: 'images' | 'videos'): Promise<string>
}
```

解析顺序：

1. worker session → 新 realm 命名空间/兼容反查映射 → 当前 AccountRuntime Ticket → Execution.directory；
2. media 子代理 → 父 worker/显式子代理绑定 → 同一 Ticket directory；
3. 非 tasks 的独立媒体会话 → access session/workspace 归属 → 该会话账号工作区；
4. 任一环节失败：**拒绝生成并返回可见错误，不写文件。**

直接工具 `execute` 必须接当前 ToolRunContext/agent；adapter 通过 sessionController/access 的真实会话投影取 cwd，不能继续依赖 `agent.options.cwd`。

### 9.3 预览与下载

- 文件链接只是定位符，不是权限凭证。
- openFile、预览、下载、工单资源读取均重新执行 owner + withinRoot 校验。
- 媒体工具返回路径、MIME、大小、模型、prompt、参数和来源 URL 的结构化元数据，供 artifact gate 使用。
- 禁止通过 `../`、软链、替换 cwd、伪造 sessionId 跳出账号目录。

---

## 10. 设置弹窗：主控与执行模型

### 10.1 入口与权限

在现有 `settings.section`「任务与超级智能体」中增加 **「主控与执行模型」** 卡，不新增页面。

- 当前账号本人可查看和修改自己的模型策略；不再沿用“只有 admin 才能读 tasks 设置”的单 realm 假设。
- 其他 tasks 策略块是否仍需 admin，按各自权限独立判断；不能因为某人是 admin 就开放其他账号内容。
- GET/PUT 响应 `no-store`；审计只记角色、revision、成功/失败，不记密钥或完整敏感配置。

### 10.2 信息架构

| 区域 | 内容 |
| --- | --- |
| orchestrator | primary、fallback、固定/auto 推理档；结构化输出能力提示 |
| simple worker | 低成本 primary/fallback；工具能力提示 |
| code worker | 默认策略 + simple/compare/complex 可选覆盖 |
| research worker | 默认策略 + 三档覆盖；上下文/搜索能力提示 |
| reviewer | primary/fallback、只读说明、“与执行者不同 provider”开关 |
| image | 图片模型、fallback、质量/均衡/速度/成本偏好、单张成本（未知则如实显示） |
| video | 视频模型、fallback、偏好、每秒成本与时长/画幅能力 |

provider/model/effort 均由当前账号可见 modelCatalog 驱动；不再手填任意字符串。

### 10.3 保存契约

建议路由：

```text
GET /access/api/tasks/model-policies
PUT /access/api/tasks/model-policies
  body: { revision, changes: Partial<Record<ModelRole, unknown>> }
```

- 客户端提交脏字段，服务端合并后校验完整文档并原子写入。
- revision 冲突返回 409，客户端重新加载；非法能力/模型返回 400 并定位角色。
- 单按钮「保存模型配置」、脏检查、防重复点击；离开未保存提示不使用原生 confirm/alert。
- 页面明确显示：**“orchestrator 修改自下一次 Eval 起生效；worker/reviewer/media 修改只影响新工单或新子代理；进行中的回合与 Assignment 保持原选择。”**
- 既有 `orchestrator_settings_save`、手工 session selectModel 等旧写入口必须迁移到同一 AccountModelPolicyFace，或对受管角色明确拒绝；不得在新界面之外保留第二套模型真值。
- UI 使用 `@eterna/ui` 与 `--et-*` 令牌，新增 UI 必须附深浅主题 × 1440/900/390 截图。

---

## 11. ready、reviewer 与媒体交付门禁

### 11.1 委派与门禁先行修正

在真实 worker 工具路径接入 `TicketGates`：

```text
worker 请求 ready
  → TicketGates 按 profile deliverable 校验
  → 通过：Engine.report(ready)
  → 不通过：Engine.report(failed/gate)
  → relay 读取 Engine 落库后的真实 state/summary
```

禁止继续用原始 `args.state` 生成 relay。金集 replay 若要作为门禁，必须在 ready 收口执行并消费结果；只提供 `replayOnce()` 辅助函数不算完成。

orchestrator 的“只读+路由”也必须是硬边界：关闭其 write/edit 还不够，当前 preset 中的通用 bash 同样能写工作区。应移除主会话通用执行写面，或以确定性命令策略仅保留明确只读命令；不能只靠 prompt 禁止主 agent 亲自实现。

### 11.2 reviewer

- 用户明确要求审查：orchestrator 可直接派 reviewer Ticket。
- code/research 需要复核：worker 按 profile 派 reviewer 子代理，或经 orchestrator 开交接 Ticket。
- “只读”指 reviewer 对目标实现、账号文件和外部系统没有通用写权限，不等于无法交付审查报告。
- reviewer 通过专用 `review_submit(findings, evidence, conclusion)` 提交结构化结果：宿主校验后把它持久化到本 Ticket 的 `review.json`/对应证据文件；子代理则绑定到发起它的父 Ticket。不得为写报告而开放通用 write/edit/bash。
- reviewer 不直接对用户发消息；只返回问题、证据与结论。
- reviewer 通过不等于跳过结构/artifact gate；两类门禁各自负责不同层面。

### 11.3 媒体 artifact gate

媒体 worker 通过专用 `media_submit` 提交结构化 manifest，宿主校验并持久化到本 Ticket；通用 progress/decisions/evidence 可由宿主根据执行事实生成，不能为了写这些 Markdown 而给媒体 preset 开放通用写实现工具。至少校验：

- artifact 文件存在、非空、位于本 Ticket 目录；
- MIME/扩展名与 image/video 类型一致；
- 元数据包含实际模型、prompt、生成参数、文件大小与来源；
- 视频有时长时，记录真实时长与计量单位；
- 路径解析失败、共享目录产物、缺失元数据均不得 ready。

### 11.4 webchat 回执结算

新增独立 `WebchatDelivery` 适配器，按当前 AccountRuntime 的 master/session owner 校验后，把 acknowledgement/reply/notice 回投到来源会话并结算 Outbox：

- `available/channelAllowed` 必须同时校验会话存在、账号归属和来源绑定；
- 回投以 receipt id 幂等，成功/永久不可达分别落 sent/dropped，不能无限 pending；
- worker report → 主会话的 relay 是内部通知，webchat Outbox 是面向来源消息的回执，二者必须明确分工，不得重复向用户发送同一内容；
- 账号 B 的 WebchatDelivery 不能解析或投递账号 A 的回执。

---

## 12. 用户视角端到端流程

以下示例为账号 A 用户提出：**“调研两个竞品，给我一份方案并配一张图。”**

```mermaid
sequenceDiagram
    autonumber
    actor U as 账号 A 用户
    participant M as 唯一主会话
    participant E as AccountRuntime A
    participant P as WorkerProfile + 模型策略 A
    participant W as research worker
    participant I as image 子代理
    participant R as reviewer（可选）
    participant F as 账号 A 工单目录

    U->>M: 发送“调研两个竞品，出方案并配图”
    M->>E: webchat 消息归一化为 Trigger（realm=A）
    E->>E: Scope/Gate/Eval，生成候选卡
    E->>M: 候选卡只投账号 A 主会话
    M->>P: 选择 research + compare + 完整 delegation
    P->>P: 解析 research.compare 的 primary/fallback
    P-->>E: 返回 preset 与 ExecutionModelSnapshot
    E->>E: accept：Decision/Mandate/Execution/Ticket 同事务落库
    E->>W: launch；确保 worker owner=A，投递四要素与模型快照
    W->>F: 在 A/.ticket/ticketId/ 写调研、方案与证据
    W->>I: media_subagent(agent_preset=eterna-image-gen)
    I->>I: 使用 media.image 策略；失败显式报错
    I->>F: 图片只写同一 Ticket 的 .eterna/images/
    opt 需要独立复核
        W->>R: 只读审查；按配置使用不同 provider
        R-->>W: 返回问题、证据与审查结论
    end
    W->>E: 请求 ready
    E->>E: 结构 + 引用 + 图片 artifact 门禁
    alt 门禁未通过
        E-->>M: relay 真实 failed/gate 状态与缺失项
        M-->>U: 明示尚未完成及原因；可修复/重试
    else 门禁通过
        E-->>M: relay ready 与结果定位符
        M-->>U: 交付方案、图片与可点击预览
    end
    Note over U,F: 账号 B 无此主会话、Ticket、SSE、文件或模型策略的读取权限
```

### 12.1 用户能看到什么

1. 自己账号始终只有一个主会话入口。
2. 受理后有明确工单与当前阶段，不需要理解 Trigger/Eval 内部术语。
3. 失败时看到真实失败与缺失条件，不把半成品说成完成。
4. 完成后看到结果、证据与图片/视频预览；文件都属于自己的工作区。
5. 在设置里可查看实际默认模型和修改生效规则；旧工单不会因改配置而悄悄换模。

### 12.2 纯媒体与混合任务的分流

- “生成一张海报”：`workType=image`，直接创建图片 Ticket worker，无需通用 research/simple worker 中转。
- “写方案并配图”：主 worker 负责方案，媒体子代理负责图片，产物仍归同一 Ticket。
- 多个专业工作需要独立授权/验收时：orchestrator 使用工单交接，不让 worker 之间私聊协调。

---

## 13. 失败、安全与恢复语义

| 场景 | 必须行为 |
| --- | --- |
| principal/工作区解析失败 | 拒绝请求，不落任何库/文件，不使用默认账号。 |
| 第二主会话创建尝试 | 普通创建接口拒绝；内部 ensure 仍返回原 master。 |
| 模型未配置或不再兼容 | launch 前给出可行动配置错误，不静默跟部署默认。 |
| primary 故障 | 仅按快照 fallback；记录 actualModel 与原因；无可用项则 failed。 |
| media 自动选模失败 | 显式报错并终止该媒体执行，不保留文本模型假装生成。 |
| 产物目录无法确定 | 不写共享目录，媒体报告 failed。 |
| ready 缺交付物 | failed/gate，relay 不得显示 ready。 |
| 进程重启 | 按各账号 runtime 恢复；Execution 模型快照不变；持久 Effects 不跨账号。 |
| 其他账号猜 ID/路径 | 服务端拒绝，日志只记必要安全审计，不回显敏感内容。 |
| 空闲 runtime 回收 | 仅无活动 turn、open Assignment、未结算副作用和活跃订阅时允许。 |

部署容量还需两层并发：账号级 `maxWorkers` 保持公平，部署级全局槽限制防止“账号数 × 每账号并发”拖垮进程。全局上限与调度权重必须经容量实测后配置，不在本文编造数字。

---

## 14. 数据迁移与兼容

### 14.1 现有 Mr.Ma realm

- 现有 `orchestrator-Mr.Ma`、tasks.sqlite3、Ticket 与工作区归账给 Mr.Ma，不改变历史 ID。
- 将固定模板 realm 改为运行时 principal 解析；Mr.Ma 只是首个迁移账号，不再是全局默认。
- 其他账号首次进入时创建各自 runtime/master，不复制 Mr.Ma 工单或设置。

### 14.2 模型配置

- `eval.model` → orchestrator.primary；
- `executor.model` → simple/code/research 的初始默认 primary，保留原行为作为迁移起点；
- 当前静态图片/视频默认 → image/video.primary；
- 迁移只执行一次并记录 schemaVersion；新 `model-policy.json` 成为唯一写真值，旧字段退出 UI，不长期双写。
- 历史 Ticket 不重写模型；新快照只用于新 accept。

### 14.3 共享媒体目录

`/data/.eterna/images|videos` 中无法可靠证明归属的历史文件：

- 不批量搬入任何账号；
- 默认不在新账号路由中展示；
- 只有能经会话/归属记录证明 owner 的项才进入迁移清单；
- 迁移脚本默认 dry-run，部署窗口卷快照后才 apply。

---

## 15. 施工分解

| WP | 内容 | 主要落点 | 依赖 |
| --- | --- | --- | --- |
| WP0 | 四要素进入 Execution/payload、scope 修正、ready 门禁与真实 relay、orchestrator 写面硬收口 | tasks core/executor/tools/preset + 集成测试 | 无，可先行 |
| WP1 | AccountContext、单装配 AccountRuntimeManager、MasterRegistry、每账号唯一主会话、realm 命名 worker ID | access/tasks/glue、super 模板 | 无 |
| WP2 | 单注册 webchat/candidate/relay/SSE/settings/roles 按账号动态路由；WebchatDelivery；跨账号负向守卫 | access/tasks/workbench | WP1 |
| WP3 | ArtifactResolver；worker/adapter/direct tool/media_subagent 全部落 Ticket；文件访问鉴权 | tasks/imagegen/access | WP1 |
| WP4 | WorkerProfileRegistry、AccountModelPolicyStore、模型目录能力与 ExecutionModelResolver | access/tasks/imagegen | WP1 |
| WP5 | accept workType/effort、WorkerLaunchSpec、模型快照与 fallback 留痕 | tasks core/session/executor | WP4 |
| WP6 | 「主控与执行模型」设置卡、catalog 选择器、CAS 保存与生效提示 | access/tasks client | WP4 |
| WP7 | reviewer 硬只读 preset 与 `review_submit`、媒体双路径与 `media_submit`、profile deliverable/artifact gate | tasks/imagegen | WP3/WP5 |
| WP8 | 双账号 E2E、重启恢复、迁移脚本、容量探针与上线门禁 | scripts/tests/docker | WP0–WP7 |

**PR 切分建议：WP0 独立；WP1+WP2 一个隔离主 PR；WP3 一个产物安全 PR；WP4+WP5 一个执行策略 PR；WP6 一个 UI PR；WP7 一个角色/媒体 PR；WP8 为各 PR 必带测试与最终总验收，不把全部测试堆到最后。**

---

## 16. 测试与验收契约

### 16.1 多账号与主会话

| ID | 用例 | 通过判据 |
| --- | --- | --- |
| MA-01 | A、B 首次进入 super | 各自得到一个 master；ID、owner、workspace 均正确。 |
| MA-02 | 同账号并发首进/多标签页/重启 | 仍只有同一 master，无重复 ensure 或归属错乱。 |
| MA-03 | 公网创建 orchestrator preset、伪造 orchestrator-* ID | 明确拒绝，不产生孤立主会话。 |
| MA-04 | A 发需求，B 打开工作台/角色/SSE | B 只见自己的 runtime；A 的 Ticket/master/worker 不可见。 |
| MA-05 | B 猜 A 的 session/ticket/trigger/decision ID | 读、写、stop、retry、settings 全部拒绝。 |
| MA-06 | 重启与恢复 | 两账号各自恢复，无跨库 Effects、relay 或 active-tickets；有活动工单的账号无需等待用户打开页面才恢复。 |
| MA-07 | 多账号同时装配与发消息 | 插件/工具/webchat/SSE 只注册一次，无重名；按账号正确分派，健康与审计均带 realm。 |
| MA-08 | 两账号构造相同 ticketId 前缀与旧 worker ID | 新 worker ID 不碰撞且可反查 realm；仅 Mr.Ma 旧 ID 走兼容映射。 |
| MA-09 | webchat acknowledgement/reply/notice | 回执幂等结算，无永久 pending；relay 与 Outbox 不重复向用户发同一内容。 |

### 16.2 文件与媒体

| ID | 用例 | 通过判据 |
| --- | --- | --- |
| FS-01 | code/research worker 写文件 | 全部位于本账号 `.ticket/<id>/`，owner 一致。 |
| FS-02 | direct image/video tool、adapter、media_subagent | 三条路径都落同一 Ticket 媒体目录。 |
| FS-03 | 无法解析 session/ticket/cwd | 生成失败且共享 `/data/.eterna` 无新增文件。 |
| FS-04 | B 猜 A 的绝对路径/预览/下载 | 拒绝；`../`、软链和伪造 cwd 同样拒绝。 |
| FS-05 | 媒体 `media_submit` 与 artifact gate | manifest 能落本 Ticket；缺文件、空文件、错 MIME、缺元数据均不能 ready，且无需开放通用写工具。 |

### 16.3 模型策略与派发

| ID | 用例 | 通过判据 |
| --- | --- | --- |
| MP-01 | 各角色读取/保存配置 | 账号 A/B 互不影响；revision/CAS/原子写正确。 |
| MP-02 | code/research 三档 | 正确选择覆盖档；缺档回默认；非法 effort 拒绝。 |
| MP-03 | 模态/工具/上下文不兼容 | 保存与 launch 双层拒绝，未知能力不误标支持。 |
| MP-04 | 配置热改 | 进行中的 Eval/Assignment 不变；orchestrator 下一次 Eval 使用新配置，旧 Ticket 模型快照不变，新 Ticket/子代理使用新 revision。 |
| MP-05 | primary/fallback | 顺序、actualModel、原因留痕正确；无可用模型明确 failed。 |
| MP-06 | reviewer 与 `review_submit` | 对目标无任何通用写工具；结构化审查能落本 Ticket；provider diversity 对 fallback 同样成立。 |
| MP-07 | thinking-auto | 仅 auto 档生效，固定 effort 不被覆盖。 |
| MP-08 | 纯媒体与混合任务 | 纯媒体直派；混合任务同 Ticket 产物；选模失败显式可见；直接工具的 model 覆盖参数不能绕过 Execution。 |

### 16.4 既有契约回归

- worker 首发 payload 含完整四要素，Mandate scope 等于任务边界而非标题。
- ready 缺交付物时真实落 failed/gate，主会话收到的也不是 ready。
- orchestrator 无写实现权限；worker 仍只能读自己的 Ticket 资源。
- `pnpm verify`、双形态 boot、tenant-scan、prompt/model-surface、UI token lint 全绿。
- 设置卡深浅主题 × 1440/900/390 截图齐全；移动宽度只收缩形态，不改变设置语义。

### 16.5 必做端到端剧本

使用两个真实账号 A/B 与独立测试实例，不触碰运行中部署：

1. A 配置 research.compare 与 image.primary；B 配置不同模型。
2. A 在主会话发送“调研两个竞品，出方案并配图”。
3. 验证 accept 快照、research worker、图片子代理、reviewer（若启用）和 artifact gate。
4. 验证 A 可打开方案和图片，B 对所有 ID/路径均不可见。
5. 修改 A 的模型配置，确认旧工单不变、下一工单才使用新配置。
6. 重启实例，验证两账号各自恢复且没有共享目录新增产物。
7. 真实供应商媒体 smoke 与上述确定性 E2E 分开记录；无凭据时不得声称真实生成已验收。

---

## 17. 观测与上线门禁

每个账号至少可观测：

- master ensure/恢复失败；
- runtime 创建与安全回收；
- accept 的 workType/effort/policyRevision；
- primary/fallback/actualModel 与选择原因；
- worker launch/ready/failed/gate；
- artifact 解析失败与被拒绝的跨账号访问；
- 每账号 worker 槽与部署全局槽；
- 共享 `/data/.eterna` 反向探针必须保持无新增。

上线顺序：

1. WP0 正确性修复与负向测试；
2. 单账号兼容迁移 + 双账号隔离 E2E；
3. 产物三路径与跨账号路径攻击测试；
4. 模型策略后端与快照，再开放 UI；
5. reviewer/media 全链与双主题截图；
6. 全仓 verify、双 boot、真实双账号验收后放量。

任一跨账号读取、共享目录新增、旧工单被热改模型、ready 绕门禁，均为**发布阻断项**，不得以“单账号时正常”放行。

---

## 18. 实施前置探针（不改变已拍板方案）

| # | 探针 | 要回答的工程事实 |
| --- | --- | --- |
| S1 | principal/session → AccountContext 全入口覆盖 | webchat、worker 工具、media 子代理、后台 Effects 是否都能稳定取得同一账号。 |
| S2 | Runtime 生命周期 | 哪些宿主事件/订阅会在 idle 后仍存活；安全回收判据如何由真实状态提供。 |
| S3 | 模型目录能力覆盖 | 现有 provider 对工具、结构化输出、上下文、模态、价格的声明覆盖与 unknown 清单。 |
| S4 | media 子代理归属 seam | spawn 创建参数、父 worker 映射、实际 cwd/session meta 与 owner 登记位置。 |
| S5 | 全局并发容量 | 多账号同时 launch 时进程、SQLite、provider 限流与内存表现，用于配置全局槽。 |

探针只用于确定实现参数和测试夹具，不得把固定 realm、共享 cwd、worker 自由选模等旧行为重新带回来。

---

## 19. 与既有文档的关系

- 23 号的 per-account store 池与“解析失败绝不退全局”原则，升级为本文的**完整 AccountRuntime 与文件隔离**。
- 24/35 号的 Trigger→Eval→Ticket→Assignment→Report 主链保持不变；本文补 workType、模型快照和真实生产门禁。
- 26 号“专业边界在 worker，不在多 orchestrator”保持不变；WorkerProfile 是其可施工形态。
- 27 号 orchestrator/worker/subagent 三层权力结构保持不变；reviewer/media 子代理仍不得越过 Mandate。
- 46 号双角色模型是迁移起点；本文扩展为七类账号级策略，并把选择快照钉到 Ticket。
- 52 号设置分区继续作为唯一 UI 入口；权限从固定单 realm/admin 视角改为当前账号视角。
- 53 号每账号单主会话的压缩与 active-tickets 机制保留，只把作用域改为各 AccountRuntime。

**本文不改变“每账号一个主会话”的拍板；多账号不是多主会话共享一套世界，而是多个彼此不可见的单主会话任务世界。**
