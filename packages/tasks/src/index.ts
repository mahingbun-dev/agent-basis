/**
 * @eterna/tasks —— 任务内核(Tier2 super 专属,31 号双形态治理;base 形态不挂载)。
 *
 * 设计依据:24 号 §5(架构与不变量)/§5.5(R1–R6 实施契约)、24a 拍板记录、
 * 27 号(冲突五机制与三层权力)、28 号(上下文策略)、34 号(包详细设计 §1 目录树)、
 * 35 号(A1 包骨架;后续 A3–A27 逐件落地)。
 *
 * 分层(Cordis 纪律,对齐 packages/governance/src/index.ts:1-13 先例):
 * - src/core/:领域内核目录(零 I/O、零外部依赖;SA/src/core 整体移植落点,34 §2.1)。
 *   A3–A9 已落地(model/ids/reasons/errors/stage/memory + engine/ports/part 五部件);
 * - src/store/:一租户一 SQLite 持久化(35 号 A11;34 号 §2.3)——Store(Repositories
 *   实现 + settings 版本史 + 回执)、schema 守卫、只读视图 reads、类型化 KV、
 *   TasksRealmRouter(realm → Store 的 LRU 池,23 号 §3.1 同构);
 * - src/effects/:持久副作用(35 号 A12/A13)——Effects 队列(健康面机制并入)、
 *   Outbox 回执投递(投递面经 ChannelsDelivery 端口接 channels 适配器);
 * - src/executor/:执行层(35 号 A14)——DshExecutor(去 worktree:R4 每工单
 *   `.ticket/<id>/` 目录 + 每工单一条 `worker-<ticketId>` DSH session;launch/delivery
 *   经 Effects、WorkerSlots 并发、四类宿主事件)、background(untilQuiet/stopBackground/
 *   jobs 收集)、slots(WorkerSlots + 插队计数);
 * - src/session/:会话面(35 号 A22/A23)——Sessions 的 ensure/prompt/promptedId/relay/holds
 *   契约,按本仓 DSH session 面(agents 注册表)重写;Prompts 双角色中文 prompt 资产
 *   装配、配置版本史与版本绑定每次模型请求、团队覆盖不漂移;
 * - src/plugin.ts:插件装配(35 号 A16)——createTasks() 真实装配(启动顺序
 *   store→effects→outbox→engine→assessor→executor→sources,sources 留接口位;关停配逆)、
 *   defineTasksPlugin(apply(ctx) 以 TASKS_SERVICE_ID provide ctx.tasks 服务,可配逆)、
 *   健康面/状态面(health()/stats(),供工作台与探针)与 assessor/executor 可控 stub
 *   (★A19/A22 替换点);
 * - 本文件:门面 re-export + createTasks() 装配入口。
 *
 * Cordis 纪律:组合层把 createTasks() 产物以 `ctx.tasks` 服务(注册表 + TASKS_SERVICE_ID
 * 唯一 ID)provide、可配逆——装配已由 35 号 A16(src/plugin.ts)落地。
 *
 * DSH seam 形态的编译期钉住见 tests/types.seam-pin.ts。
 */
export * from './core/index.ts'
// 策略与准入层(35 号 A4;34 号 §2.2):准入矩阵/SettingsSchema/策略门(名单注入口)/
// 评估转译(R3 四要素)/规则内容 hash 版本化(24a C3)。
export * from './policy/index.ts'

// 持久化与副作用层(35 号 A11–A13;34 号 §2.3):一租户一 SQLite Store + realm 路由、
// Effects 持久队列(健康面机制并入)、Outbox 回执投递(投递面换 channels 适配器端口)。
// Outbox 实现类以 ChannelOutbox 别名转出:core 端口已占名 Outbox(Engine 的回执面),
// 本类是其 channels 投递实现(A13「投递端换 channels」的命名落点)。
export {
  assertRealmName, defaultTenantRoot, tasksDbPath, Store,
  type Dropped, type DropReason, type Receipt, type SettingsVersion, type StoreOptions, type TimelinePlace,
} from './store/store.ts'
export { KV, type Family, type Key } from './store/kv.ts'
export { OLDEST_SCHEMA, SCHEMA_VERSION, tooOld } from './store/schema.ts'
export { storeReads } from './store/reads.ts'
export { TasksRealmRouter, type TasksRealmRouterOptions } from './store/realm.ts'
export {
  Effects, FAILURES_BEFORE_ERROR, HealthBoard, Later,
  type EffectKind, type EffectPayloads, type Health, type HealthEntry,
} from './effects/effects.ts'
export { Outbox as ChannelOutbox, type ChannelsDelivery, type OutboxHost } from './effects/outbox.ts'
// 60 号 WP2/§11.4:webchat 回执投递面——会话存在 × 账号归属 × 来源绑定三重校验,
// receipt id 幂等,永久不可达落 gone(与 relay 内部通知明确分工)。
export {
  WebchatDelivery, webchatSessionOf, withWebchatDelivery,
  type WebchatDeliveryHost, type WebchatSessionPort,
} from './effects/webchat-delivery.ts'

// 执行层与会话面(35 号 A14/A22;34 号 §2.4/§2.5):DshExecutor(launch/delivery 经
// Effects、WorkerSlots 并发、四类宿主事件)、后台工作停止与收集、worker session 的
// ensure/prompt/promptedId/relay/holds 投递面。
export {
  DshExecutor, batchLine, batchOf, inputMessage, inputResource, resultRelay, sourceTrigger,
  ticketExecution, ticketOfSession, transient, triggerMessage, workerSessionId, workerSessionOwner,
  type ExecutorHost,
} from './executor/dsh.ts'
export { WorkerSlots } from './executor/slots.ts'
export {
  cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet,
} from './executor/background.ts'
// 60 号 WP3/§9.2:产物目录的账号域解析(worker→本 Ticket、子代理→父 Ticket、独立会话→
// 账号工作区;失败一律显式错误不写文件)。
export {
  ArtifactResolver, artifactFailureMessage, isAbsoluteArtifactPath,
  type ArtifactKind, type ArtifactPorts, type ArtifactResolution, type ArtifactResolutionFailure,
} from './executor/artifacts.ts'
// 60 号 WP3/§9.3:产物读写路径守卫——owner + withinRoot(realpath 判软链,`../` 与
// 前缀相似目录同样拒绝;文件链接只是定位符不是权限凭证)。
export {
  assertOwner, assertWithinRoot, assertWritableWithinRoot, pathGuardMessage,
  type OwnerGuard, type PathGuard, type PathGuardFailure,
} from './executor/path-guard.ts'
// R4 工单工作区与 R2 分层门禁(35 号 A15;24 §5.5-R4/R2、24a A2 拍板):`.ticket/<id>/` 布局
// 与主 Session 读文件面、deliverable 结构校验(每单必跑)与金集 replay 抽样(replay 面经端口,
// glue 适配 @eterna/evolve gates)、Mandate 执行契约条款(「ready=门禁通过」不可自述绕过)。
export {
  TICKETS_DIR, TICKET_FILES, readTicketFile, ticketDir, ticketFile,
  type TicketFileKind,
} from './executor/workspace.ts'
export {
  DEFAULT_DELIVERABLE_SPEC, DELIVERABLE_SPECS, GATE_CONTRACT_CLAUSE, GATE_STRUCTURE_REASON, MEDIA_MANIFEST,
  RESEARCH_REPORT, REVIEW_MANIFEST, TicketGates, UNWIRED_REPLAY_GATE, checkDeliverable, deliverableSpecFor,
  formatFindings, sampleReplay, ticketFileReader,
  type DeliverableFileSpec, type DeliverableSpec, type GateFinding, type GateReportResult, type ReplayGate,
} from './executor/gates.ts'
// 60 号 WP7:结构化交付物提交(宿主校验后落 review.json / media.json;worker 的只读/无写
// preset 因此成立——结论不靠通用写工具产生)。
export {
  mimeOf, readMedia, readReview, submitMedia, submitReview,
  type MediaArtifact, type MediaSubmission, type MediaSubmitResult,
  type ReviewFinding, type ReviewSubmission, type ReviewSubmitResult,
} from './executor/submissions.ts'
// R1 预算守卫接线(35 号 A17;24 §5.5-R1、24a C2 双轨):effort 三档 → governance BudgetGuard
// 的分档上限映射、token→工单积分换算(部署配置,默认未定不发明)、工单级守卫档与双轨用量面。
export {
  budgetUsage, effortGuide, ticketBudget, ticketBudgetEntry, toCredits,
  type TicketBudgetEntry, type TicketBudgetUsage,
} from './executor/budget.ts'
// D1 subagent_policies(35 号 A18;24a D1 拍板;26 §4.1 worker 段):声明段消费面 types seam
// (不预设 YAML 格式)、默认只读 reviewer 类(引用 @eterna/extra reviewer preset 平台资产)、
// worker 派生 subagent 的借权约束门(借权不越 Mandate,不改内核)。
export {
  DEFAULT_SUBAGENT_POLICIES, REVIEWER_PRESET_ID, SubagentPolicyViolation, constrainForWorker,
  resolveSubagentPolicy, validateSubagentPolicies,
  type ConstrainedSpawn, type SubagentPolicies, type SubagentPolicy, type SubagentSpawnIntent,
} from './executor/subagent-policies.ts'
export { Sessions, messageId, masterSessionId, MASTER_SESSION_TITLE, type SessionHostPorts, type SessionRole, type SessionsHost, type WorkerLaunchSpec } from './session/sessions.ts'
// 60 号 WP1:账号隔离内核(AccountContext 收敛解析 + 每账号唯一主会话归属台账)。
export {
  MasterRegistry, MemoryMasterLedger, accountFailureMessage, guardSessionCreate, resolveAccount,
  type AccountContext, type AccountDirectory, type AccountResolution, type AccountResolutionFailure,
  type EnsureMasterResult, type MasterLedger, type MasterRecord,
} from './session/account.ts'
// 60 号 WP1-b(§5.2):账号 runtime 管理器——单次装配、按账号惰性建实例(并发共享
// in-flight、失败不缓存、显式回收可重建、disposeAll 逆序且跳过活动账号)。
export {
  AccountRuntimeError, AccountRuntimeManager,
  type AccountRuntimeHandle, type AccountRuntimeManagerOptions, type AccountRuntimeStats,
} from './session/account-runtime.ts'
// 60 号 WP1-b(§5.2 约束 1/2):账号路由器——宿主层工具只注册一次,执行时按会话解析账号
// runtime(并发共享 in-flight、失败结构化、绝不回落到别的账号)。
export {
  AccountRouteToolError, AccountRouter, accountRouteFailureMessage, routedTool, routeFailureOf, sessionIdOfAgent,
  type AccountRoute, type AccountRouteFailure, type AccountSessionDirectory,
} from './session/account-router.ts'
// 60 号 WP1-b:多账号 hub——把 createTasks(单账号装配)放进按账号管理器,提供
// 会话→账号→runtime 分派、启动预热(有活动工作的账号)与带 realm 的观测面。
export {
  TasksHub, type AccountRuntimePort, type TasksHubOptions, type TasksHubView,
} from './session/tasks-hub.ts'
// 60 号 WP4:工作类型能力档案(workType 受控枚举 + effort 接受面 + 交付物/子代理策略)。
export {
  WorkerProfileRegistry, capabilityCatalog, capabilitySection, workerAcceptMessage, WORK_TYPES, EFFORT_TIERS,
  PLATFORM_WORKER_PROFILES, SHARED_WORKER_PRESET_ID, IMAGE_GEN_WORKER_PRESET_ID, VIDEO_GEN_WORKER_PRESET_ID,
  type DeliverableKind, type ToolPolicy, type WorkerAcceptValidation,
  type WorkerProfile, type WorkerSubagentPolicy, type WorkEffort, type WorkType,
} from './session/worker-profile.ts'
// 60 号 WP4/WP5:账号级模型策略(七角色 primary/fallback + 能力校验 + 同步解析)。
export {
  ModelPolicyDocumentSchema, MODEL_ROLES, AUTO_REASONING, checkModelCapability, emptyModelPolicy,
  executionModelSnapshot, modelResolutionMessage, resolveExecutionModel, resolveModelRole,
  type CapabilityVerdict, type MediaPreference, type ModelCapabilities, type ModelCatalogPort,
  type ModelChoice, type ModelPolicyDocument, type ModelResolution, type ModelRole, type ResolvedModel,
  type RolePolicy,
} from './session/model-policy.ts'
// 60 号 WP5:账号模型策略的账号域持久化(`<工作区>/.eterna/model-policy.json`,CAS 原子写)
// 与内存快照/装配面解析器(Engine 的同步事务只吃快照,不在事务里读盘)。
export {
  AccountModelPolicy, MODEL_POLICY_FILE, executionModelResolver, loadModelPolicy, modelPolicyPath,
  readModelPolicy, saveModelPolicy,
  type ModelPolicySaveResult,
} from './session/model-policy-store.ts'
// 60 号 WP4/WP5 接线:账号模型端口装配助手(策略快照与执行解析器共享同一实例,
// 目录现取;坏策略文件不静默落部署默认——此前 resolveExecutionModel 全仓无生产消费方)。
export { accountModelWiring, type AccountModelWiring } from './session/model-wiring.ts'

// 60 号 WP1-b:多账号装配面——基础 TasksOptions 按 AccountContext 派生(realm/工作区/
// 模型策略按账号;部署注入的 masterId 等必须丢弃,否则 B 指向 A 的主会话)。
export {
  perAccountOptions, type AccountTasksOptions, type MultiAccountOptions,
} from './session/multi-account.ts'

// 60 号 WP1-b:多账号装配编排——工具面/webchat 入口/[active-tickets] section 宿主层各注册
// 一次,执行与文本按装配主体(agent.session)解析到账号 runtime(约束 2「单注册、动态路由」)。
export {
  installMultiAccountWebchat, multiAccountActiveTickets, routedOrchestratorTools, toolVisibleOn,
  type MultiAccountRuntimePort, type MultiAccountWebchatHost, type RuntimeHostOf,
} from './session/multi-account-wiring.ts'

// Source 端口与 channels 适配(35 号 A21;34 号 §2.5 port/channel-adapter 两行、§0-A5):
// Trigger 归一化契约与 SourceScope 契约位(注册表与轮询不搬,channels 是统一接收面)、
// channels 事件 → Engine 的被动汇(channel_user 收敛身份透传、幂等 id 以 core key() 重派、
// PR 生命周期转发落 bindThread/threadClosed)。对 @eterna/channels 仅类型依赖(34 §1 依赖方向行)。
export {
  normalizeChannelTrigger, threadRefOf, ChannelTriggerAdapter, applyLifecycleForwards,
  type ChannelAdapterHost,
} from './sources/channel-adapter.ts'
// webchat 委派入口与其缺省监听范围(35-A21 诊断清单①;2026-11-18 出票端到端三断点②③):
// 主会话用户消息 → Trigger(幂等 id=会话id+消息id、human、addressed=direct)进 Engine,
// 与缺省 SourceScope 真实现(webchat 主会话 listened、余 filtered;替换旧 UNWIRED_SCOPE)。
export {
  WEBSCHAT_SOURCE, WebchatDelegationEntry, normalizeWebchatTrigger, webchatMasterScope,
  type WebchatEntryHost, type WebchatMessageInput, type WebchatSessionEvent,
} from './sources/webchat.ts'
export type { SourceSink } from './sources/port.ts'
export type { ChannelsLifecycleForward, ChannelsThreadRefAligned, ChannelsTriggerAligned, SourceSinkIsTriggerSink } from './sources/port.ts'
export type { ScopeResult as SourceScopeResult, SourceScope as SourceScopePort } from './sources/port.ts'

// prompt 资产与装配面(35 号 A23;34 号 §1 prompts/ 行、§2.5 prompts 行、§4-D):
// 双角色中文 prompt 资产(prompts/ 12 件)、分段装配、Policy/执行环境生成段、
// 配置版本史与每次模型请求的版本绑定(24 §8.1-4)、团队覆盖不漂移(base 留档)。
export {
  admissionPolicy, builtInBase, builtInPart, builtInParts, composePrompt, defaultPrompts, environmentSection,
  guides, handoffPolicy, orchestratorPrompt, PART_KEYS, policySection, promptFile, promptParts, Prompts,
  PromptConflict, sharedPrompt, SKILL_NAME, TEAM_SECTIONS, workerPrompt,
  type BuiltInPart, type DefaultChange, type PartKey, type PromptConfig, type PromptPart, type PromptVersion, type TeamSection,
} from './session/prompts.ts'

// 候选评估与决策局部化(35 号 A19;34 号 §2.5 assessor/candidate 两行):候选卡的有界事实
// (threadWindow 前 5 + 前后各 5、400/1200/50、related_tickets ≤8 open 优先 + tickets_total、
// policy_version——Engine 计算不靠模型记忆)、MasterAssessor(per-eval 状态隔离/release
// 清理/'assessment' 候选卡投递/TextCache)及其 TriggerContext 端口。
export {
  admissionContext, cut, decisionCard, preview, relatedTickets, textPage, threadCard, threadWindow,
  TICKET_STATES, ticketCard, triggerCard, TRIGGER_CHARS, NEAR_CHARS, STUB_CHARS, RELATED_TICKETS,
  WINDOW_CHARS, ADMISSION_CONTEXT_MAX_PAGES, windowProjection,
} from './session/candidate.ts'
export type { TicketCardState } from './session/candidate.ts'
export {
  AssessmentSchema, EvalReadSchema, MasterAssessor, TextCache,
  type Assessment, type AssessorHost, type ContextMessage, type EvalRead, type ThreadPage, type TriggerContext,
} from './session/assessor.ts'

// 工具面(35 号 A20;34 号 §2.5 tools 行、§1 tools 两行):orchestrator 14 工具(只读+路由+
// 评估,无实现权工具)与 worker 6 工具(report/handback/mark_unrelated…)——四纪律
// (zod .strict()+默认值+.describe()、描述给资源语法、执行必接 AbortSignal、按角色分面,
// 24 §8.3),defineTool seam 适配(zod → 宿主 ToolDefinition,注册即 ctx.tools.register、
// disposer 进 ctx.effect,35 号表⑤-7)与 R4 资源读取面(orchestrator_read 读
// .ticket/<id>/ 文件,24 §5.5-R4)。
export { IM_WORDS, NOTE_WORDS, readTool, toDshTool, tool, wordCount, type Tool } from './tools/tool.ts'
export { RESOURCES, readResource, resourceGrammar, type ResourceHost } from './tools/resources.ts'
export { orchestratorTools, WorktreeNameSchema, type OrchestratorToolsHost } from './tools/orchestrator.ts'
export { workerTools, type WorkerToolsHost } from './tools/worker.ts'

// [active-tickets] 活跃工单清单 section 与 preset 声明常量(35 号 A24/A25;34 号 §2.5
// sections 行、§1 cordis.patch.yml 行):一行一单( id+标题截断+stage+等谁 )、20 行折叠、
// pass 周期刷新的 section 面;cordis.patch.yml 两组 preset 的 config.id 单一真值。
export {
  ACTIVE_TICKETS_HEADING, ACTIVE_TICKETS_MAX_LINES, ACTIVE_TICKETS_SECTION_NAME, ACTIVE_TICKETS_SECTION_ORDER,
  ACTIVE_TICKETS_TITLE_MAX_CHARS, activeTicketsFace, activeTicketsFoldLine, activeTicketsSection, renderActiveTickets,
  type ActiveTicketsRenderOptions, type ActiveTicketsSection, type ActiveTicketsSource,
} from './session/sections.ts'
export {
  COMPACTION_ROW_ORDER, CORDIS_PATCH_FILE, ORCHESTRATOR_PRESET_ID, WORKER_PRESET_ID,
} from './session/presets.ts'

// 插件装配(35 号 A16;34 号 §1 plugin.ts 行):createTasks() 真实装配(store→effects→outbox
// →engine→assessor→executor→sources,关停配逆)、defineTasksPlugin(ctx.tasks 服务 provide,
// TASKS_SERVICE_ID 唯一)、健康面/状态面(assessor 已于 A19 接线 MasterAssessor;
// executor 于 A22 接线真实 DshExecutor+Sessions——TasksOptions.sessionHost 注入即替换
// 可控 stub,sources 于 A21 接线 channels 入站汇)。★最后一公里(2026-11-18 三断点):
// masterId 按 config → KV → 约定派生解析(health()/stats() 暴露)、sessionHost 自宿主 ctx
// 反射派生(sessionHostFromContext;缺席回落 stub,联合类型保持)、缺省 scope 真实现与
// webchat 入口安装——裸挂载行即可走通 Trigger→Eval→出票→worker。
export {
  assertSupportedScheduleSource, createTasks, defaultTasksDirOf, defineTasksPlugin, isValidRealmName,
  resolveFixedRealm, resolveMaxRealms, sessionHostFromContext,
  DEFAULT_TASKS_REALM, OFFICIAL_SCHEDULE_BOUNDARY_REASON, PASS_INTERVAL_MS, resolveScheduleSource,
  SCHEDULE_SOURCE_ENV, StubExecutor, TASKS_MAX_REALMS_ENV, TASKS_PLUGIN_NAME, TASKS_REALM_ENV, TASKS_SERVICE_ID,
} from './plugin.ts'
export type {
  ExecutorCall, ScheduleSource, TasksHealth, TasksOptions, TasksPluginConfig, TasksRuntime,
  TasksSnapshotView, TasksStats, TasksWorld,
} from './plugin.ts'
// 任务设置面(2026-11-19 任务设置分区):面板/宿主面的读/roles/分块保存缝——写只经
// saveSettingsBlock,跨层以结果 union 返回(access 路由结构映射,不 import 本包)。
export { createTasksSettingsFace, settingsBlockList } from './policy/face.ts'
export type {
  TasksSessionRoles, TasksSettingsFace, TasksSettingsFaceDeps, TasksSettingsSaveResult, TasksSettingsSnapshot,
} from './policy/face.ts'
// 60 号 WP6:「主控与执行模型」账号级模型策略设置面(与部署策略分表分权限;
// 能力校验吃调用方传入的 ModelCatalogPort,本包不 import access)。
export { createModelPolicyFace, previewModelPolicySave } from './policy/model-policy-face.ts'
export type { ModelPolicyFace, ModelPolicyFaceSaveResult, ModelPolicyReadResult } from './policy/model-policy-face.ts'
// DSH bundle loader 取 default export 插件实例(profiles/eterna-super/cordis.patch.yml 的
// eterna-tasks 行 name 指向包根 exports ".";panel/llm-doctor 包根 default 同款形态)。
export { default } from './plugin.ts'
// 60 号 WP1-b:多账号插件工厂(opt-in)——同一宿主只 apply 一次,内部 TasksHub 按账号
// 惰性建 createTasks 实例;未配置 multiAccount 时退回单账号形态(ctx.tasks 域面同旧)。
export { defineMultiAccountTasksPlugin, type MultiAccountTasksConfig, type TasksHubWorld } from './multi-plugin.ts'
