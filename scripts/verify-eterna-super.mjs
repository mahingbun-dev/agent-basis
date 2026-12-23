#!/usr/bin/env node
/**
 * Real-boot verification for the Eterna super 形态 (profiles/eterna-super).
 *
 * 复制 verify-eterna-web.mjs 模式(33 号 G1-2「同 G1-1 口径,对 super 挂载面」;
 * 40 号 S-6):物化 profile → 真 boot 等 readiness 行 → pluginInventory 活体断言 →
 * 浏览器花名册取证 → 有界停机。与母本仅四处差异,其余逐字同源:
 *
 *  1. sourcePatch = profiles/eterna-super/cordis.patch.yml;profileName=eterna-super;
 *     home 缺省 <repo>/.eterna-super-home(ETERNA_PROFILE_HOME 覆盖,与 base 验证
 *     home 隔离互不污染;40 号 §9 Q2)。
 *  2. super 挂载面断言:挂载清单内全部 @eterna insert 行 present+enabled+ACTIVE
 *     ——行集从清单**派生**(挂一行、验一行),随包落地自动扩展;G1-2 判据原文
 *     「tasks/channels/workbench/toolkit 挂载行 active」即此断言在四包全部落地
 *     (M4)后的终态,不需要分阶段维护行表。
 *  3. 无同 id 冲突(G1-2 原文):pluginInventory 快照内 entryId 无重复且 0 failed
 *     (0 failed 由母本 3a 断言天然覆盖;重复 id 为本脚本新增遍历)。
 *  4. CUT_ROWS / 宿主与预设保留行 / 花名册断言原样继承(super 裁切面=base,
 *     40 号 S-3 纪律 3)。「行序正确」由 FORM001 的按序比对静态看护(40 号 §9 Q6),
 *     本脚本只断言 active——两命令分工。
 *
 * 凭据纪律与母本同:无模型调用、无凭据、OS 随机端口(--port 0),CI 可跑。
 *
 * Exit 0 = all assertions passed; exit 1 = boot or assertion failure.
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTargetDshVersion } from './dsh-target-version.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET_DSH_VERSION = resolveTargetDshVersion(repoRoot, { allowEnvOverride: false })
const dshBin = join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
// patch 源=容器模板（2026-11-18 端到端缺口修复）：40 号 S-3 表第 6 行已记录 base 两
// 工件实质漂移——容器模板含 18 条挂载行（治理三件套/access/panel 等生产挂载），
// 开发档 profiles/* 只是裁切层（7 条）。容器 /login、/access/api 之所以可用，靠的
// 是 entrypoint 渲染 docker 模板 + 第 3 步全量 symlink。本地 verify 要与容器同口径
// （ETERNA_FORM 渲染语义），故源取 docker 模板、symlink 全量清单；断言面（HOST_KEPT
//_ROWS 的 eterna-* 段）与此对应。profiles/eterna-super/cordis.patch.yml 仍作 FORM001
// 的漂移看护对象（packctl form-check 校验其与模板挂载行一致）。
const sourcePatch = join(repoRoot, 'docker', 'profile', 'cordis.super.patch.yml.template')
const home = resolve(process.env.ETERNA_PROFILE_HOME ?? join(repoRoot, '.eterna-super-home'))
// WP3.1 登录门禁后 /api/* 需「官方 dsh-auth + 产品 eterna_session」双 cookie：
// 探针以本次运行随机管理员口令（或调用方 env）做产品登录，口令只进子进程 env/内存。
const VERIFY_ADMIN = {
  account: process.env.ETERNA_ACCESS_ADMIN_USER ?? 'verify-eterna-admin',
  password: process.env.ETERNA_ACCESS_ADMIN_PASSWORD ?? `Verify-${randomBytes(12).toString('hex')}!`,
}
const profileName = 'eterna-super'
const profileDir = join(home, 'profiles', profileName)

const BOOT_TIMEOUT_MS = 120_000
const PROBE_TIMEOUT_MS = 10_000

/**
 * T11 出口口径（54 §4.4/§4.11、51 BOOT-004..007/012）：
 *  - host entries 是本形态 settle 后的 Loader 树规模（rc.2 基线 277；行漂移即红）；
 *  - 模板形态 67 blocks = 3 insert + 64 override（rc.2 重放；cua-runtime group:true 不进
 *    inventory），普通 override 必须全部命中活体树，0 unknown；
 *  - 槽位漂移：本仓 client 注册的 slot 必须命中活宿主 slot catalog，且源码声明
 *    面 == 浏览器实收 bundle 的注册面（无缺失/无多出）；
 *  - stderr 不得出现 app-boot 的 `disabling profile plugin`（兼容性冲突静默裁行）。
 */
// R22(2026-11-21):tasks 双 preset restatement 行进 super 树,+2(preset 行本身是树行;
// 其组成插件行挂 preset 后面,不占宿主树)。
// 2026-11-23 /clear:command-clear 为组内嵌套行(顶层 `- ` 行口径不变),常量不动。
// 2026-11-24 54 号:参谋面板 +2 行(eterna-adviser 挂载行 + eterna-adviser-preset)。
// 2026-11-25 56 号:实时评测 P0 +1 行(eterna-session-eval 挂载行,单插行无 preset)。
// 2026-11-27 presence +1;2026-11-30 board +1 / 58 号 domain-expert +1;#179 UI 半边另加行。
// 2026-11-30 56 号:移动端适配层 +1 行(eterna-mobile 单插行)。
// 2026-11-30 多模态生成 +3 行(eterna-imagegen 挂载行 + preset-image-gen + preset-video-gen)。
// 2026-12-23 共读: +2 行(eterna-reader 挂载行 + eterna-reader-preset)。
const EXPECTED_HOST_ENTRIES = 280
const EXPECTED_TEMPLATE_BLOCKS = 68
const EXPECTED_TEMPLATE_INSERTS = 3
const EXPECTED_TEMPLATE_OVERRIDES = 65
/** group:true 的行不进 inventory（如 web-app/cua.patch.yml 的 cua-runtime），无法按 entryId 断言。 */
const GROUP_OVERRIDE_ROWS = new Set(['cua-runtime'])
/** T36 固定产品客户端包（super 全挂：12/12）。 */
const T36_PRODUCT_CLIENT_PACKAGES = [
  'access', 'attachments', 'brand', 'compaction', 'imagegen', 'llm-doctor',
  'memory', 'mobile', 'panel', 'prompt-studio', 'reader', 'usage-stats', 'workbench',
]
/** 可选：设为目录时由本脚本落脱敏证据（inventory/boot 日志/槽位报告）。 */
const EVIDENCE_DIR = process.env.ETERNA_EVIDENCE_DIR

/** Rows the enterprise Web 档 cuts (plans §11.2/§11.3/§11.8)——super 裁切面继承 base。 */
const CUT_ROWS = [
  // 遥测两处
  'otel', 'session-telemetry-otel', 'desktop-product-telemetry', 'product-analytics',
  // 凭据库 + 账号体系（credentials 保留：connection 必需行硬依赖，见 docs）
  'authorization', 'deepseek-account', 'llm-deepseek', 'llm-deepseek-account',
  'ui-settings-account',
  // 50 §3.2 第 3 条「禁」：账号通知面与 Desktop 专属依赖解析（模板显式 disabled 钉死）。
  'ui-account-notifications', 'workspace-dependencies',
  // rc.2 (WP1.4) 裁切面：远程接入/设备/多账号/日程/动作卡/推荐/会话引用/会话控制/CUA。
  'remote-connection', 'device-hub', 'ui-device-info', 'cli-account', 'mcp-account',
  'schedule', 'ui-schedule',
  'action-cards', 'client-ui-action-cards',
  'creation-recommendations', 'client-ui-creation-recommendations',
  'plugin-recommendations', 'client-ui-plugin-recommendations',
  'session-reference', 'tool-session-control',
  'ui-cua', 'cua-runtime',
  // ptc 家族：创造模式（preset-cordis）回加 ptc-runtime/workflow-ptc/tool-workflow
  // 三行宿主；rc.2 tool-registry-ptc 保持 disabled，标准会话经 preset-standard 内
  // workflow-ptc/tool-workflow/plugin-manager tools 行 disabled 不可见。
  'tool-registry-ptc', 'fs-observation-policy', 'tool-plugin-manager', 'ui-workflow-run',
  // 禁用预设与 directory-picker auto 行（browse 客户端裁切，改挂 directory-picker-host insert）
  'preset-ptc', 'preset-chat', 'preset-minimal', 'directory-picker',
  // 场景裁切（shortcuts 不在此列：client 服务根，2026-11-09 浏览器 E2E 教训——
  // 裁掉即 26 个 client-ui 插件 web boot 全家 pending，宿主侧断言照绿）
  'open-in-app', 'ui-open-in-app', 'ui-shortcuts',
  'ui-brand-official', 'ui-message-feedback',
  // Session Log 上传（2026-11-09 用户裁定：通用设置去掉该开关，上传能力一并裁——数据不出内网）
  'session-log-deepseek', 'ui-settings-session-log',
]

/** Kept rows that live in the HOST plane: present + enabled + active. */
const HOST_KEPT_ROWS = [
  // 基础能力骨架
  'llm', 'llm-retry', 'session', 'session-persistence-jsonl', 'session-checkpoint-policy',
  'spill-local', 'spill-policy', 'image-offload', 'agent', 'agent-loop', 'agent-default-model',
  'system-prompt', 'tools', 'tool-registry-native', 'fs-sandbox', 'sandbox', 'sandbox-policy',
  'bash-sandbox', 'approval', 'permission', 'shell-env', 'subprocess', 'jobs', 'timeout-policy',
  'repeat-tool-reminder', 'token-meter', 'commands', 'command-feedback', 'user-questions',
  'working-directory', 'working-directory-context', 'session-projection', 'session-projection-cache',
  'storage', 'storage-json', 'storage-domain', 'attachment-local', 'mcp-resources',
  // 回加家族（host 半）
  'goal', 'goal-round-driver', 'subagent', 'agent-team', 'tool-agent-team',
  'subagent-spawn-in-process', 'subagent-fork-in-process',
  'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http',
  // 创造模式宿主行（2026-11-09 回加：workflow-ptc 硬依赖 ptcRuntime）
  'ptc-runtime', 'workflow-ptc', 'tool-workflow',
  // skill / title / query
  'skill', 'session-title', 'session-title-llm', 'session-query-sqlite',
  // WP3.2/D13 根会话检索工具行（session-search bundle 隔离组副本已禁用；五只读工具）
  'eterna-session-query',
  // Web 网关与传输
  'typert', 'typert-loader', 'typert-gateway', 'remote-access', 'timer',
  'webserver', 'web-runtime', 'web-startup', 'connection', 'modules', 'plugin-inventory',
  // jobs/报告异步化（图纸⑦）
  'job-controller', 'ui-jobs', 'deliverable-file-references',
  // rc.5 新增宿主行（47 §2.2 行漂移）：MCP 系统层 manager、Office 行集、
  // 文件动作/上下文菜单/Agent Team UI、terminal bundle 组（组行+三内行）；
  // rc.2 (WP1.4) 回加/保持启用：token 认证面、DeepSeek 账号登录桥、工作目录上下文、
  // chat-import 插件行。
  'mcp-manager', 'office-kit', 'skill-office',
  'ui-file-actions', 'ui-context-menu', 'ui-agent-team',
  'authentication-token', 'deepseek-auth', 'working-directory-context', 'deepseek-chat-import',
  // terminal bundle 的 cordis:group 行本身不进 inventory（2026-11-20 真 boot 实测：
  // 229 entries 内是三个子行），组在场由子行全 active + 侧栏 terminal-controller 间接证明。
  'optional-terminal-registry', 'optional-terminal-panel', 'optional-tool-terminal',
  // 企业挂载面（2026-11-18 补断言）：治理三行 + access/brand/llm-doctor/usage-stats
  // ——2026-11-17 端到端发现：symlink 缺链时这些行静默不激活且原断言面不覆盖，
  // /login 404、/access/api 无守卫。此处与 BASE_MOUNT_PACKAGES 一一对应防回归。
  'eterna-governance', 'eterna-audit', 'eterna-egress', 'eterna-access',
  'eterna-brand', 'eterna-llm-doctor', 'eterna-usage-stats',
  // UI：审批/上传/设置/交付
  'ui-chat', 'ui-conversation', 'ui-approval', 'ui-permission', 'ui-user-questions',
  'ui-attachment', 'ui-tool', 'ui-renderer', 'settings-controller', 'ui-settings',
  'ui-settings-models', 'ui-deliverables', 'ui-skill', 'session-log-download',
  'session-controller', 'session-stats', 'session-turn-outline',
  // 回加 UI（§11.8；rc.2 ui-schedule 按 WP1.4 裁切，从保留面移除）
  'ui-goal', 'ui-plan', 'ui-subagent', 'subagent-model-selection-settings',
  'ui-sidebar-browser', 'ui-sidebar-terminal', 'terminal-controller',
  // workspace 与预设
  'workspace', 'workspace-controller', 'workspace-files', 'file-upload', 'file-reference-local',
  'locale', 'ui-theme', 'agent-preset-registry',
  // client 服务根（§11.3 修订：浏览器 E2E 实测 26 插件等待链的根，必留）
  'shortcuts',
  // 计划书偏差说明的实证行：必须保持启用
  'credentials',
  // 提示词工作室（T1.2 生产挂载，insert 行 + profile node_modules symlink）
  'eterna-prompt-studio',
  // 附件入口（2026-11-12 生产挂载，输入框工具行「附件」按钮，客户端双面包）
  'eterna-attachments',
  // 参谋面板（2026-11-24 54 号 P9，与 eterna-web 同构；base⊆super 超集）
  'eterna-adviser',
  // 移动端适配层（2026-11-30 56 号：shell.bottom 底部导航 + 设备/键盘/返回仲裁）
  'eterna-mobile',
  // 实时评测（2026-11-25 56 号 P0，与 eterna-web 同构）：本行断言 enabled+active，
  // 捕捉「导入失败 → enabled=true 但 fiberPhase=null」的静默不激活（首轮实测的
  // observe 参数属性语法错即此类；client 半边因此不进花名册）。
  'eterna-session-eval',
  // 会话协作（2026-11-27 P1，与 eterna-web 同构）：Host 半边零路由（T2），
  // 缺链时该行静默不激活，故同 session-eval 列入 enabled+active 断言面。
  'eterna-presence',
  // 任务看板（2026-11-30 57 号生产挂载：三视图 + 跨租户共享 + board_* 八工具；
  // @eterna/board 双面插件，Host 半边零路由，HTTP 面由 access 登记）。同
  // session-eval 的理由列入：缺链/缺 bundle 时该行静默不激活，必须断言 enabled+active。
  'eterna-board',
  // 领域专家开发助手（2026-11-30 58 号规范，与 eterna-web 同构）
  'eterna-domain-expert',
  // 多模态生成（2026-11-30，与 eterna-web 同构）
  'eterna-imagegen',
  // 共读（2026-12-23：预览头部按钮 + 独立阅读页 + 浮层输入条 + eterna-reader preset；
  // @eterna/reader 双面插件）。缺链/缺 bundle 即静默 disable，必须断言 enabled+active。
  'eterna-reader',
]

/** Kept rows that live behind agent presets: present + enabled + active in `standard`. */
const PRESET_KEPT_ROWS = [
  'tool-bash', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'tool-schedule',
  'skill-filesystem', 'tool-skill', 'command-goal', 'tool-goal', 'plan-mode',
  'compaction-basic', 'command-compact', 'tool-result-pruner',
  'stale-tool-result-pruner',
  'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
  'tool-todo', 'tool-web', 'agent-instructions', 'tool-ask-user',
  // rc.2：rc.5 的 tool-office 已由上游替换为 tool-document；同时断言 tool-cordis/present。
  'tool-document', 'tool-cordis', 'present',
]

/** super 形态的 Tier2/接线包(守卫式 symlink:目录存在才建链,镜像 entrypoint 第 3 步同款)。 */
const SUPER_FUTURE_PACKAGES = ['tasks', 'channels', 'interact', 'workbench', 'toolkit']

// ---------------------------------------------------------------------------
// 1. Materialize the profile under the DSH home.

if (!existsSync(dshBin)) {
  console.error(`verify-eterna-super: dsh CLI not found at ${dshBin}; run pnpm install first`)
  process.exit(1)
}
if (!existsSync(sourcePatch)) {
  console.error(`verify-eterna-super: missing ${sourcePatch}`)
  process.exit(1)
}
const homePatch = join(home, 'cordis.patch.yml')
if (existsSync(homePatch)) {
  console.error(`verify-eterna-super: ${homePatch} exists; a home-level user patch would compose over the profile layer and break determinism — remove it or point ETERNA_PROFILE_HOME at a clean home`)
  process.exit(1)
}

rmSync(profileDir, { recursive: true, force: true })
mkdirSync(profileDir, { recursive: true })
// 创造模式（preset-cordis）硬依赖：skill-filesystem 的 customSkillDirs 表达式
// 以 createRequire(baseUrl) 解析 **@eterna/creation-skills**（baseUrl=profile 目录；
// rc.5 H5 起由 dsh-agent-preset/skills 改指品牌化 fork = packages/brand，entrypoint
// 第 3 步建同名别名）——缺链即 skill-filesystem failed（MODULE_NOT_FOUND）。
const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
const profileNodeModules = join(profileDir, 'node_modules', '@deepseek-ai')
mkdirSync(profileNodeModules, { recursive: true })
// companion 浏览器执行面（E1）：dsh-mcp-client 插件（mcp-browser 条目的 name 引用）
const mcpClientPrefix = `@deepseek-ai+dsh-mcp-client@${TARGET_DSH_VERSION}`
const mcpClientCandidates = existsSync(pnpmDir)
  ? readdirSync(pnpmDir).filter((dir) => dir === mcpClientPrefix || dir.startsWith(`${mcpClientPrefix}_`))
  : []
if (mcpClientCandidates.length === 0) {
  console.error(`verify-eterna-super: @deepseek-ai/dsh-mcp-client@${TARGET_DSH_VERSION} 未安装——mcp-browser 条目无法解析`)
  process.exit(1)
}
const mcpClientDir = join(pnpmDir, mcpClientCandidates[0], 'node_modules', '@deepseek-ai', 'dsh-mcp-client')
symlinkSync(mcpClientDir, join(profileNodeModules, 'dsh-mcp-client'), 'dir')
// WP3.2/D13 会话检索工具（eterna-session-query 行 name 引用）：与 dsh-mcp-client 同口径，
// 从 pnpm store 解析同版包并 symlink 进 profile node_modules；缺链时该行静默不激活。
const sessionQueryToolPrefix = `@deepseek-ai+dsh-tool-session-query@${TARGET_DSH_VERSION}`
const sessionQueryToolCandidates = existsSync(pnpmDir)
  ? readdirSync(pnpmDir).filter((dir) => dir === sessionQueryToolPrefix || dir.startsWith(`${sessionQueryToolPrefix}_`))
  : []
if (sessionQueryToolCandidates.length === 0) {
  console.error(`verify-eterna-super: @deepseek-ai/dsh-tool-session-query@${TARGET_DSH_VERSION} 未安装——eterna-session-query 条目无法解析`)
  process.exit(1)
}
const sessionQueryToolDir = join(pnpmDir, sessionQueryToolCandidates[0], 'node_modules', '@deepseek-ai', 'dsh-tool-session-query')
symlinkSync(sessionQueryToolDir, join(profileNodeModules, 'dsh-tool-session-query'), 'dir')
// 提示词工作室（T1.2 生产挂载）：insert 行 name 解析 '@eterna/prompt-studio' 经
// profile node_modules（Loader + client-modules 两个消费方都只按 node_modules 解析，
// 不读 profile 依赖表——t7-smoke.mjs ensurePluginInstalled 同款 symlink 终态；
// realpath 落 repo 源树，运行时依赖走 repo 工作区）。
const promptStudioPkg = join(repoRoot, 'packages', 'prompt-studio')
if (!existsSync(join(promptStudioPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/prompt-studio/lib/client.js 缺失——先跑 pnpm --filter @eterna/prompt-studio run verify（build:client）')
  process.exit(1)
}
mkdirSync(join(profileDir, 'node_modules', '@eterna'), { recursive: true })
symlinkSync(join(repoRoot, 'packages', 'brand'), join(profileDir, 'node_modules', '@eterna', 'creation-skills'), 'dir')
symlinkSync(promptStudioPkg, join(profileDir, 'node_modules', '@eterna', 'prompt-studio'), 'dir')
// 附件入口（2026-11-12 生产挂载）：insert 行 name 解析 '@eterna/attachments'
// 同样只经 profile node_modules；客户端双面包需宿主 Loader 条目 + lib/client.js。
const attachmentsPkg = join(repoRoot, 'packages', 'attachments')
if (!existsSync(join(attachmentsPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/attachments/lib/client.js 缺失——先跑 pnpm --filter @eterna/attachments run verify（build:client）')
  process.exit(1)
}
symlinkSync(attachmentsPkg, join(profileDir, 'node_modules', '@eterna', 'attachments'), 'dir')
// 上下文压缩家族（2026-11-12 fork 本地化）：compaction group 三行 name 解析
// '@eterna/compaction/{engine,stale,clear}-plugin' 与官方 command-compact/pruner 同样只经 profile node_modules。缺此行时解析失败，
// 整组 standard 预设行静默不激活（fiberPhase=null）——与 entrypoint 记载的
// @deepseek-ai 版本错配同一种「静默 disable」表现。
symlinkSync(join(repoRoot, 'packages', 'compaction'), join(profileDir, 'node_modules', '@eterna', 'compaction'), 'dir')
// 记忆插件载具（M-M3 T12 前端四件，2026-11-14）：eterna-memory-client /
// eterna-memory-admin 两行 name 解析 '@eterna/memory(+/admin-plugin)' 同样只经
// profile node_modules（宿主 Loader + SRC 端点两面）；客户端双面包需 lib/client.js。
const memoryPkg = join(repoRoot, 'packages', 'memory')
if (!existsSync(join(memoryPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/memory/lib/client.js 缺失——先跑 pnpm --filter @eterna/memory run verify（build:client）')
  process.exit(1)
}
symlinkSync(memoryPkg, join(profileDir, 'node_modules', '@eterna', 'memory'), 'dir')
// 任务内核客户端半边（2026-11-19 会话级 super 标记 + 任务设置分区）：eterna-tasks
// 是双面包——设置分区「任务与超级智能体」与会话头角色徽标都从 lib/client.js
// 载入浏览器；缺失时两件静默不渲染（pre-restart 不拦，只能靠本断言）。
const tasksPkg = join(repoRoot, 'packages', 'tasks')
if (!existsSync(join(tasksPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/tasks/lib/client.js 缺失——先跑 pnpm --filter @eterna/tasks run verify（build:client）')
  process.exit(1)
}
// base 模板 insert 面其余 @eterna 行的 symlink（2026-11-18 端到端缺口修复）：治理面
// 三行 name='@eterna/glue/*-plugin'、记忆 = glue memory-plugin；知识底座 =
// @eterna/knowledge-admin 单宿主（2026-11-19 融合：四工具 + 知识库工作台 + 账号面）。
// access/brand/llm-doctor/usage-stats 各行同样只经 profile node_modules 解析——缺链时
// Loader 静默跳过（boot log clean），行不激活但 verify 原断言面不覆盖（/login 404、
// /access/api 无守卫）。镜像侧由 entrypoint 第 3 步全量清单承担；本地 verify 同口径补齐。
const knowledgeAdminPkg = join(repoRoot, 'packages', 'knowledge-admin')
if (!existsSync(join(knowledgeAdminPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/knowledge-admin/lib/client.js 缺失——先跑 pnpm --filter @eterna/knowledge-admin run build:client')
  process.exit(1)
}
const imagegenPkg = join(repoRoot, 'packages', 'imagegen')
if (!existsSync(join(imagegenPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/imagegen/lib/client.js 缺失——先跑 pnpm --filter @eterna/imagegen run build:client')
  process.exit(1)
}
const readerPkg = join(repoRoot, 'packages', 'reader')
if (!existsSync(join(readerPkg, 'lib', 'client.js'))) {
  console.error('verify-eterna-super: packages/reader/lib/client.js 缺失——先跑 pnpm --filter @eterna/reader run build:client')
  process.exit(1)
}
const BASE_MOUNT_PACKAGES = ['glue', 'llm-doctor', 'brand', 'panel', 'access', 'usage-stats', 'governance', 'knowledge-admin', 'adviser', 'session-eval', 'presence', 'board', 'domain-expert', 'mobile', 'imagegen', 'reader']
for (const pkg of BASE_MOUNT_PACKAGES) {
  symlinkSync(join(repoRoot, 'packages', pkg), join(profileDir, 'node_modules', '@eterna', pkg), 'dir')
}
// super 形态守卫式补链（40 号 S-5 镜像 entrypoint 第 3 步同款清单）：Tier2/接线包
// 目录存在才建链。挂载行随包落地 PR 加入清单后本脚本
// 「挂一行、验一行」断言随之生效，无需改这里。
const superGuardedLinks = []
for (const pkg of SUPER_FUTURE_PACKAGES) {
  if (existsSync(join(repoRoot, 'packages', pkg))) {
    symlinkSync(join(repoRoot, 'packages', pkg), join(profileDir, 'node_modules', '@eterna', pkg), 'dir')
    superGuardedLinks.push(pkg)
  }
}
writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
  name: `dsh-profile-${profileName}`,
  private: true,
  dsh: { profile: { bundles: [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-experimental-session-search',
    '@deepseek-ai/dsh-experimental-plugin-market-bundle',
    '@deepseek-ai/dsh-experimental-terminal-bundle',
  ] } },
}, null, 2)}\n`)
writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
copyFileSync(sourcePatch, join(profileDir, 'cordis.patch.yml'))
const copied = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
if (copied !== readFileSync(sourcePatch, 'utf8')) {
  console.error('verify-eterna-super: profile patch copy drifted from the source file')
  process.exit(1)
}
// 模板形态静态口径（T10）：顶层 patch block = insert 块 + override 行。
const templateStats = summarizeTemplate(copied)

/**
 * super 挂载面行集（从清单派生,40 号 S-6 差异点 2）:insert 块内 @eterna 行的
 * id+name 按出现序(与 packctl form-check 的 FORM001 提取口径同源——form.ts
 * extractEternaMountRows;行序由 FORM001 静态看护,此处只取集合供 active 断言)。
 */
function extractEternaMountRows(text) {
  const rows = []
  let inInsert = false
  let pendingId
  for (const line of text.split('\n')) {
    if (/^-\s+insert:\s*$/.test(line)) { inInsert = true; pendingId = undefined; continue }
    if (/^\S/.test(line)) { inInsert = false; pendingId = undefined; continue }
    if (!inInsert) continue
    // R22(2026-11-21):只取 insert 块的顶层行(精确 4 空格 id / 6 空格 name)——
    // preset 组内的嵌套插件行(compaction 组的 @eterna/compaction/* 与官方 compaction 包)挂在
    // @deepseek-ai/dsh-agent-preset 后面,不是宿主树行,断言面归 preset 组成行(3d-3)。
    const idMatch = /^ {4}- id:\s*(\S+)\s*$/.exec(line)
    if (idMatch !== null) { pendingId = idMatch[1]; continue }
    const nameMatch = /^ {6}name:\s*['"]?([^'"\s#]+)['"]?\s*$/.exec(line)
    if (nameMatch !== null && pendingId !== undefined) {
      if (nameMatch[1].startsWith('@eterna/')) rows.push({ id: pendingId, name: nameMatch[1] })
      pendingId = undefined
    }
  }
  return rows
}
const superMountRows = extractEternaMountRows(copied)
console.log(`verify-eterna-super: 挂载面清单派生 ${superMountRows.length} 行 @eterna insert(守卫式补链:${superGuardedLinks.join(', ') || '无'})`)

// ---------------------------------------------------------------------------
// 2. Boot.

const child = spawn(process.execPath, [dshBin, '--profile', profileName, '--no-open', '--port', '0'], {
  cwd: repoRoot,
  env: {
    ...process.env,
    DSH_HOME: home,
    ETERNA_ACCESS_ADMIN_USER: VERIFY_ADMIN.account,
    ETERNA_ACCESS_ADMIN_PASSWORD: VERIFY_ADMIN.password,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const output = []
const collect = (stream, sink) => {
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    sink(chunk)
    output.push(chunk)
  })
}
collect(child.stdout, () => {})
collect(child.stderr, () => {})
// T11 的 `disabling profile plugin` 是 stderr 判据：与合并 output 分开留档。
let stdoutText = ''
let stderrText = ''
child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stdout.on('data', (chunk) => { stdoutText += chunk })
child.stderr.on('data', (chunk) => { stderrText += chunk })

let urlLine
try {
  urlLine = await new Promise((resolveLine, rejectLine) => {
    const timer = setTimeout(() => rejectLine(new Error(`boot did not print the readiness line within ${BOOT_TIMEOUT_MS}ms`)), BOOT_TIMEOUT_MS)
    const check = () => {
      const match = output.join('').match(/^dsh web: (\S+)$/m)
      if (match) {
        clearTimeout(timer)
        resolveLine(match[1])
      }
    }
    child.stdout.on('data', check)
    child.stderr.on('data', check)
    child.on('exit', (code) => {
      clearTimeout(timer)
      rejectLine(new Error(`dsh exited early with code ${code}`))
    })
    check()
  })
} catch (error) {
  await stop(child)
  console.error(`verify-eterna-super: boot failed: ${error.message}`)
  console.error('--- dsh output ---')
  console.error(output.join(''))
  process.exit(1)
}

// ---------------------------------------------------------------------------
// 3. Probe the live inventory.

const result = await probe(urlLine)
// 浏览器花名册取证（母本同款;须在 stop 前对活宿主取证）。
const roster = await probeRoster(urlLine)
await stop(child)

if (!result.ok) {
  console.error(`verify-eterna-super: pluginInventory/list failed: ${JSON.stringify(result.error)}`)
  process.exit(1)
}
const snapshot = result.value
const hostByEntry = new Map(snapshot.entries.map((entry) => [entry.entryId.replace(/^include:/, ''), entry]))
const presetByName = new Map((snapshot.agentPresets ?? []).map((preset) => [preset.id, preset]))

const failures = []
const pass = (label, condition, detail) => {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures.push(label)
}

// 3-pre. 启动日志洁净（无 skipping/incompatible——装载被跳过或版本不兼容时
// 宿主只打日志不进 failed 相位,母本 t7-ui-check.mjs:127 同款口径)。
const skipLines = output.join('').split('\n').filter(line => /skipping|incompatible/i.test(line))
pass('boot log clean (no skipping/incompatible)', skipLines.length === 0,
  skipLines.length === 0
    ? 'boot + probe 期间 stdout/stderr 无装载跳过或版本不兼容记录'
    : `命中 ${skipLines.length} 行(前 8 行):\n${skipLines.slice(0, 8).map(l => `    ${l.trim().slice(0, 220)}`).join('\n')}`)

// 3a. No failed rows: a failed row means an injection chain broke (e.g. a cut
// row still has a hard consumer) — fatal even when the audit only warns.
const failed = snapshot.entries.filter((entry) => entry.fiberPhase === 'failed')
pass('no failed entries', failed.length === 0,
  failed.map((entry) => `${entry.entryId}: ${entry.diagnostic ?? 'failed'}`).join(' | ') || `${snapshot.entries.length} entries settled`)

// 3a-dup. 无同 id 冲突（G1-2 原文,40 号 S-6 差异点 3）:快照内 entryId 无重复。
const entryIdCounts = new Map()
for (const entry of snapshot.entries) entryIdCounts.set(entry.entryId, (entryIdCounts.get(entry.entryId) ?? 0) + 1)
const duplicateIds = [...entryIdCounts.entries()].filter(([, n]) => n > 1).map(([id, n]) => `${id}×${n}`)
pass('no duplicate entryId in pluginInventory', duplicateIds.length === 0,
  duplicateIds.join('; ') || `${snapshot.entries.length} entry ids all unique`)

// 3b. Cut rows: absent or disabled in the host tree, and not enabled in any preset
// （super 裁切面继承 base,40 号 S-3 纪律 3）。
const cutViolations = []
for (const id of CUT_ROWS) {
  const host = hostByEntry.get(id)
  if (host !== undefined && host.enabled) cutViolations.push(`${id}: host entry enabled`)
  for (const preset of presetByName.values()) {
    const row = preset.rows.find((candidate) => candidate.entryId === id)
    if (row !== undefined && row.enabled) cutViolations.push(`${id}: enabled in preset ${preset.id}`)
  }
}
pass(`all ${CUT_ROWS.length} cut rows inactive`, cutViolations.length === 0, cutViolations.join('; ') || 'absent or disabled everywhere')

// 3c. Host kept rows: present, enabled, active.
const hostMissing = HOST_KEPT_ROWS.filter((id) => !hostByEntry.has(id))
const hostInactive = HOST_KEPT_ROWS.filter((id) => {
  const host = hostByEntry.get(id)
  return host !== undefined && (!host.enabled || host.fiberPhase !== 'active')
})
pass(`all ${HOST_KEPT_ROWS.length} kept host rows enabled+active`,
  hostMissing.length === 0 && hostInactive.length === 0,
  [...hostMissing.map((id) => `${id}: absent`), ...hostInactive.map((id) => `${id}: ${describe(hostByEntry.get(id))}`)].join('; ') || 'active in the settled Loader tree')

// 3c-super. super 挂载面断言（40 号 S-6 差异点 2,行集从清单派生）:挂载清单内
// 全部 @eterna insert 行 present+enabled+ACTIVE——挂一行、验一行,随包落地自动
// 扩展;G1-2「tasks/channels/workbench/toolkit 挂载行 active」即四包落地后的终态。
const superFaceMissing = superMountRows.filter((row) => !hostByEntry.has(row.id))
const superFaceInactive = superMountRows.filter((row) => {
  const host = hostByEntry.get(row.id)
  return host !== undefined && (!host.enabled || host.fiberPhase !== 'active')
})
pass(`super 挂载面:清单派生 ${superMountRows.length} 行 @eterna insert 全部 enabled+active`,
  superFaceMissing.length === 0 && superFaceInactive.length === 0,
  [...superFaceMissing.map((row) => `${row.id}(${row.name}): absent——symlink 或 insert 行缺失`),
    ...superFaceInactive.map((row) => `${row.id}(${row.name}): ${describe(hostByEntry.get(row.id))}`)].join('; ')
    || superMountRows.map((row) => row.id).join(', '))

// 3c-companion. mcp-browser（companion 浏览器执行面挂载，E1）：present + enabled + active。
// 本地裸跑无 /repo：boot 日志里 browser-relay '/repo/packages/browser-relay/dist/mcp.mjs' 的 MODULE_NOT_FOUND 告警属容器时代路径（模板 args 写死 /repo，容器内由镜像 WORKDIR=/repo 承担），本地预期内——仅注释说明，不改本断言逻辑。
const browserMcpEntry = hostByEntry.get('mcp-browser')
pass('mcp-browser (companion browser execution plane) enabled+active',
  browserMcpEntry !== undefined && browserMcpEntry.enabled && browserMcpEntry.fiberPhase === 'active',
  browserMcpEntry === undefined ? 'mcp-browser absent — dsh-mcp-client symlink 或 patch insert 缺失' : describe(browserMcpEntry))

// 3c-studio. eterna-prompt-studio（T1.2 生产挂载）：present + enabled + active。
const studioEntry = hostByEntry.get('eterna-prompt-studio')
pass('eterna-prompt-studio (prompt studio panel) enabled+active',
  studioEntry !== undefined && studioEntry.enabled && studioEntry.fiberPhase === 'active',
  studioEntry === undefined ? 'eterna-prompt-studio absent — profile node_modules symlink 或 patch insert 缺失' : describe(studioEntry))

// 3d. Preset kept rows: present, enabled, active in the default preset.
const standard = presetByName.get('standard')
pass('standard preset composed and default', standard !== undefined && standard.isDefault === true,
  standard === undefined ? 'preset standard missing from the roster' : `presets: ${[...presetByName.keys()].join(', ')}`)
const domainExpert = presetByName.get('eterna-domain-expert-builder')
pass('domain-expert builder preset composed (not broken)',
  domainExpert !== undefined && domainExpert.broken === undefined,
  domainExpert === undefined ? 'preset eterna-domain-expert-builder missing' : `broken=${String(domainExpert.broken ?? 'no')}`)
for (const mediaPresetId of ['eterna-image-gen', 'eterna-video-gen', 'eterna-reader']) {
  const mediaPreset = presetByName.get(mediaPresetId)
  pass(`${mediaPresetId} preset composed (not broken)`,
    mediaPreset !== undefined && mediaPreset.broken === undefined,
    mediaPreset === undefined ? `preset ${mediaPresetId} missing` : `broken=${String(mediaPreset.broken ?? 'no')}`)
}
if (standard !== undefined) {
  const rowById = new Map(standard.rows.map((row) => [row.entryId, row]))
  const presetMissing = PRESET_KEPT_ROWS.filter((id) => !rowById.has(id))
  const presetInactive = PRESET_KEPT_ROWS.filter((id) => {
    const row = rowById.get(id)
    return row !== undefined && (!row.enabled || row.fiberPhase !== 'active')
  })
  pass(`all ${PRESET_KEPT_ROWS.length} kept preset rows enabled+active in standard`,
    presetMissing.length === 0 && presetInactive.length === 0,
    [...presetMissing.map((id) => `${id}: absent`), ...presetInactive.map((id) => `${id}: ${JSON.stringify(rowById.get(id) && { enabled: rowById.get(id).enabled, fiberPhase: rowById.get(id).fiberPhase })}`)].join('; ') || 'flattened composition active')
}

// 3d-2. tasks 双 preset 在册(R22 接线,2026-11-21):restatement 行(preset 行非 @eterna
// 挂载行,FORM001 不覆盖)经 registry 注册后,roster 必须含 orchestrator/worker 两组;
// 消费面 = Sessions presets 接线(plugin.ts,src/session/presets.ts 常量)。
const tasksPresetIds = ['eterna-tasks-orchestrator', 'eterna-tasks-worker']
const missingTasksPresets = tasksPresetIds.filter(id => !presetByName.has(id))
pass('tasks 双 preset 在册(R22)', missingTasksPresets.length === 0,
  missingTasksPresets.length === 0
    ? `roster 含 ${tasksPresetIds.join(' + ')}(roster ${presetByName.size} 组)`
    : `roster 缺 ${missingTasksPresets.join(' + ')};现有 ${[...presetByName.keys()].join(', ')}`)

// 3d-3. tasks 双 preset 组成行 enabled+active(R22):preset 后面的行不在宿主树
// (3c-super 的抽取器已排除),在 roster 的 preset 组成里断言关键行——共有面只有
// 指令/时间/fs/skill/压缩四件套。★60 号 WP0:orchestrator 不再挂 shell 组与 tool-jobs
// (主会话写面硬收口),故两份 preset 的可断言交集收窄到下列行;worker 专属
// bash/todo/web 与 orchestrator 的只读 tool-fs 差异由 preset.spec 的深等断言守卫。
const TASKS_PRESET_KEPT_ROWS = [
  'agent-instructions', 'time-context', 'tool-fs', 'skill-filesystem', 'tool-skill',
  'stale-tool-result-pruner', 'compaction-basic', 'command-compact', 'tool-result-pruner',
]
for (const presetId of tasksPresetIds) {
  const preset = presetByName.get(presetId)
  const rowById = preset === undefined ? new Map() : new Map(preset.rows.map(row => [row.entryId, row]))
  const absent = TASKS_PRESET_KEPT_ROWS.filter(id => !rowById.has(id))
  const inactive = TASKS_PRESET_KEPT_ROWS.filter(id => {
    const row = rowById.get(id)
    return row !== undefined && (!row.enabled || row.fiberPhase !== 'active')
  })
  pass(`${presetId} 组成行 enabled+active(R22)`,
    preset !== undefined && absent.length === 0 && inactive.length === 0,
    preset === undefined
      ? 'preset 不在 roster'
      : [...absent.map(id => `${id}: absent`), ...inactive.map(id => `${id}: ${JSON.stringify({ enabled: rowById.get(id).enabled, fiberPhase: rowById.get(id).fiberPhase })}`)].join('; ') || `${TASKS_PRESET_KEPT_ROWS.length} 行 active(preset ${preset.rows.length} 行)`)
}

// 3e. 浏览器半边花名册取证（母本原样继承;super 初始挂载面=base）。
if (!roster.ok) {
  pass('browser roster: index.html + combo 花名册取证', false, JSON.stringify(roster.error))
} else {
  const { html, ours, comboBody } = roster
  pass('browser roster: index.html 200 且注入 __DSH_BOOT__ 花名册',
    roster.status === 200 && html.includes('__DSH_BOOT__'),
    `status=${roster.status}, __DSH_BOOT__=${html.includes('__DSH_BOOT__')}`)
  pass('browser roster: combo 花名册含 @eterna/prompt-studio/client.js', ours !== undefined,
    ours === undefined ? 'combo urls 无本包条目——dsh.client 声明或 Loader 行缺席' : ours.slice(0, 120))
  pass('browser roster: 本包 combo 脚本可取且含 factory 注册(id=@eterna/prompt-studio)',
    comboBody !== '' && comboBody.includes('id: "@eterna/prompt-studio"'),
    comboBody === '' ? 'combo 取回为空' : `bytes=${comboBody.length}`)
  // 上下文压缩(2026-11-12 fork):设置分区 client 半边同款口径——花名册含
  // @eterna/compaction/client.js 且 factory 注册,否则设置弹窗分区不渲染。
  pass('browser roster: combo 花名册含 @eterna/compaction/client.js', roster.compactionCombo !== '',
    roster.compactionCombo === '' ? 'combo urls 无压缩包条目——dsh.client 声明或 lib/client.js 缺失' : roster.compactionCombo.slice(0, 120))
  pass('browser roster: 压缩包 combo 可取且含 factory 注册(id=@eterna/compaction)',
    roster.compactionBody !== '' && roster.compactionBody.includes('id: "@eterna/compaction"'),
    roster.compactionBody === '' ? 'combo 取回为空' : `bytes=${roster.compactionBody.length}`)
  // 附件入口(2026-11-12):工具行「附件」按钮 client 半边——花名册含
  // @eterna/attachments/client.js 且 factory 注册,否则按钮不渲染。
  pass('browser roster: combo 花名册含 @eterna/attachments/client.js', roster.attachmentsCombo !== '',
    roster.attachmentsCombo === '' ? 'combo urls 无附件包条目——dsh.client 声明或 lib/client.js 缺失' : roster.attachmentsCombo.slice(0, 120))
  pass('browser roster: 附件包 combo 可取且含 factory 注册(id=@eterna/attachments)',
    roster.attachmentsBody !== '' && roster.attachmentsBody.includes('id: "@eterna/attachments"'),
    roster.attachmentsBody === '' ? 'combo 取回为空' : `bytes=${roster.attachmentsBody.length}`)
  // 任务设置分区 + 会话头角色徽标（2026-11-19）：tasks 双面包的浏览器半边——
  // 花名册含 @eterna/tasks/client.js 且 factory 注册，否则设置分区空白、徽标
  // 不渲染而宿主无任何报错。
  pass('browser roster: combo 花名册含 @eterna/tasks/client.js', roster.tasksCombo !== '',
    roster.tasksCombo === '' ? 'combo urls 无任务包条目——dsh.client 声明或 lib/client.js 缺失' : roster.tasksCombo.slice(0, 120))
  pass('browser roster: 任务包 combo 可取且含 factory 注册(id=@eterna/tasks)',
    roster.tasksBody !== '' && roster.tasksBody.includes('id: "@eterna/tasks"'),
    roster.tasksBody === '' ? 'combo 取回为空' : `bytes=${roster.tasksBody.length}`)
  // 知识底座(2026-11-19 融合):@eterna/knowledge-admin 单宿主的侧栏/工作台半边,
  // 花名册与 factory 注册双证;缺席 = 侧栏「知识库」入口静默消失。
  pass('browser roster: combo 花名册含 @eterna/knowledge-admin/client.js', roster.knowledgeCombo !== '',
    roster.knowledgeCombo === '' ? 'combo urls 无知识底座条目——dsh.client 声明或 lib/client.js 缺失' : roster.knowledgeCombo.slice(0, 120))
  pass('browser roster: 知识底座 combo 可取且含 factory 注册(id=@eterna/knowledge-admin)',
    roster.knowledgeBody !== '' && roster.knowledgeBody.includes('id: "@eterna/knowledge-admin"'),
    roster.knowledgeBody === '' ? 'combo 取回为空' : `bytes=${roster.knowledgeBody.length}`)
}

// ---------------------------------------------------------------------------
// 3f..3n. T11 出口面：模板形态 / 行集 / BOOT-004..007 / 槽位漂移 / BOOT-012。

const hostIds = new Set(snapshot.entries.map((entry) => entry.entryId.replace(/^include:/, '')))
const presetRowIds = new Set()
for (const preset of presetByName.values()) {
  for (const row of preset.rows) if (row.entryId !== null) presetRowIds.add(row.entryId)
}
const standardPreset = presetByName.get('standard')

// 3f. 模板形态（rc.2：67 blocks = 3 insert + 64 override；/clear 为组内嵌套行不占顶层口径）。
pass(`template shape: ${EXPECTED_TEMPLATE_BLOCKS} blocks = ${EXPECTED_TEMPLATE_INSERTS} insert + ${EXPECTED_TEMPLATE_OVERRIDES} override`,
  templateStats.blocks === EXPECTED_TEMPLATE_BLOCKS
    && templateStats.inserts === EXPECTED_TEMPLATE_INSERTS
    && templateStats.overrides.length === EXPECTED_TEMPLATE_OVERRIDES,
  `blocks=${templateStats.blocks}, insert=${templateStats.inserts}, override=${templateStats.overrides.length}, lines=${templateStats.lines}`)

// 3g. 0 unknown：每个非 group override id 必须在活体 Loader 树里（死行=启动只 warn 跳过、门禁假绿）。
// rc.2 web-app/cua.patch.yml 把 cua-runtime 声明为 group:true（不产生 inventory entry）；
// 其可见子行由 ui-cua disabled 裁剪，模板保留 cua-runtime disabled:true 作为整组禁用。
const groupOverrides = templateStats.overrides.filter((row) => !hostIds.has(row.id) && GROUP_OVERRIDE_ROWS.has(row.id))
const unknownOverrides = templateStats.overrides.filter((row) => !hostIds.has(row.id) && !GROUP_OVERRIDE_ROWS.has(row.id))
pass(`template overrides: ${EXPECTED_TEMPLATE_OVERRIDES - templateStats.overrides.filter((row) => !hostIds.has(row.id)).length}/${EXPECTED_TEMPLATE_OVERRIDES} resolve in live host tree (0 unknown)`,
  unknownOverrides.length === 0,
  unknownOverrides.length === 0
    ? `all override ids present & settled${groupOverrides.length > 0 ? ` (group rows not in inventory: ${groupOverrides.map((row) => row.id).join(', ')})` : ''}`
    : unknownOverrides.map((row) => `${row.id}@line ${row.line}`).join('; '))

// 3h. host entry count(T11 交付口径 235;2026-11-30 presence 双面插件 +1=241;
// 2026-12-01 WP7 增 reviewer preset 顶层行 +1=242;此后模板行集变化同步本常量——
// 实测口径=容器模板顶层 `- id:` 行,不推算)。
pass(`host entry count = ${EXPECTED_HOST_ENTRIES}`, snapshot.entries.length === EXPECTED_HOST_ENTRIES,
  `live=${snapshot.entries.length}, expected=${EXPECTED_HOST_ENTRIES}`)

// 3h-pre. 静默 disable 扫描（T11 §4.11 / 49 §10.2）：stderr 无 `disabling profile plugin`。
const disableLines = stderrText.split('\n').filter((line) => line.includes('disabling profile plugin'))
pass('boot stderr clean (no disabling profile plugin)', disableLines.length === 0,
  disableLines.length === 0
    ? 'stderr 无兼容性裁行记录'
    : `命中 ${disableLines.length} 行:${disableLines.slice(0, 5).map((line) => line.trim().slice(0, 180)).join(' | ')}`)

// 3i. BOOT-004：未知行 id / 未知 patch 目标计数 0（app-boot 的 patch 告警面）。
const unknownRowLines = output.join('').split('\n').filter((line) =>
  /unknown plugin row|patch(?: insert)?: entry "[^"]+" (?:not found|is not a group)|patch: name mismatch/i.test(line))
pass('BOOT-004 unknown plugin row count = 0', unknownRowLines.length === 0 && unknownOverrides.length === 0,
  unknownRowLines.length === 0
    ? `live patch targets all resolve (${templateStats.overrides.length} overrides)`
    : `命中 ${unknownRowLines.length} 行:${unknownRowLines.slice(0, 5).map((line) => line.trim().slice(0, 180)).join(' | ')}`)

// 3j. BOOT-005：rc.5/rc.2 已删除行不得复活（host 与 preset 两面都查）。
const REMOVED_ROWS = ['account-controller', 'office-to-pdf', 'tool-office',
  'tool-executor-ptc', 'tool-executor-native', 'tool-working-directory', 'ui-settings-plugins']
const removedHits = []
for (const id of REMOVED_ROWS) {
  if (hostIds.has(id)) removedHits.push(`${id}: host`)
  if (presetRowIds.has(id)) removedHits.push(`${id}: preset`)
}
pass(`BOOT-005 deleted rows absent (${REMOVED_ROWS.join(', ')})`, removedHits.length === 0,
  removedHits.join('; ') || 'absent in host tree and every preset')

// 3k. BOOT-006：rc.2 基线新增/保持启用行全在且 active。
const NEW_ROWS = ['agent-team', 'tool-agent-team', 'ui-agent-team', 'ui-file-actions', 'ui-context-menu',
  'mcp-manager', 'office-kit', 'skill-office', 'deepseek-chat-import',
  'authentication-token', 'deepseek-auth', 'working-directory-context']
const newRowProblems = NEW_ROWS.flatMap((id) => {
  const entry = hostByEntry.get(id)
  if (entry === undefined) return [`${id}: absent`]
  if (!entry.enabled || entry.fiberPhase !== 'active') return [`${id}: ${describe(entry)}`]
  return []
})
pass(`BOOT-006 rc.2 baseline rows present+active (${NEW_ROWS.length})`, newRowProblems.length === 0,
  newRowProblems.join('; ') || NEW_ROWS.join(', '))

// 3l. BOOT-007：preset-standard 整份重述后仍保留 rc.2 默认，无丢行。
const presetComposition = flattenPresetRows(copied, 'preset-standard')
let presetDrift = []
if (!presetComposition.ok) {
  presetDrift = [`预设解析失败:${presetComposition.error}`]
} else if (standardPreset === undefined) {
  presetDrift = ['standard preset missing']
} else {
  const liveRows = new Map(standardPreset.rows.map((row) => [row.entryId, row]))
  for (const row of presetComposition.rows) {
    const live = liveRows.get(row.id)
    if (live === undefined) { presetDrift.push(`${row.id}: absent`); continue }
    if (row.disabled === true && live.enabled !== false) {
      presetDrift.push(`${row.id}: declared disabled but enabled=${String(live.enabled)}`)
    }
    if (row.disabled === undefined && !(live.enabled === true && live.fiberPhase === 'active')) {
      presetDrift.push(`${row.id}: ${JSON.stringify({ enabled: live.enabled, fiberPhase: live.fiberPhase })}`)
    }
  }
}
pass('BOOT-007 preset-standard restatement retains rc.2 default rows', presetDrift.length === 0,
  presetDrift.join('; ') || `${presetComposition.rows?.length ?? 0} declared rows all present (disabled flags honored)`)

// 3m. 槽位漂移（T11 §4.11 硬约束）：本仓 packages/*/src/client 的注册面必须
// 命中活宿主的 slot catalog（served runner bundle 的 CLIENT_SLOT_API），且源码
// 声明面 == 浏览器实收 bundle 的注册面（无缺失/无多出）。super 全挂 12 包。
const declaredSlots = enumerateDeclaredSlots(join(repoRoot, 'packages'))
const mountedPackages = new Set()
for (const entry of snapshot.entries) {
  const match = /^@eterna\/([^/]+)/.exec(entry.moduleName)
  if (match !== null) mountedPackages.add(match[1])
}
const bootEntries = roster.ok ? (roster.boot?.entries ?? []) : []
const bootEntryIds = new Set(bootEntries.map((entry) => entry.id))
const servedBundles = roster.ok ? (roster.bundles ?? {}) : {}
const liveSlotCatalog = new Set(roster.ok ? (roster.liveSlots ?? []) : [])
const slotReports = []
const slotProblems = { missingCatalog: [], missingBundle: [], extraBundle: [], notInRoster: [], fetchFailed: [] }
let checkedSlotPackages = 0
for (const [pkg, keys] of [...declaredSlots.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (!mountedPackages.has(pkg)) {
    console.log(`SKIP  slot drift [${pkg}] — 本形态未挂载该包（${keys.size} 个声明槽位不参与）`)
    continue
  }
  checkedSlotPackages += 1
  const bundle = servedBundles[pkg]
  const served = new Set(bundle?.status === 200 ? extractSlotKeys(bundle.body) : [])
  const missingFromBundle = [...keys.keys()].filter((key) => !served.has(key))
  const extraInBundle = [...served].filter((key) => !keys.has(key))
  const missingFromCatalog = [...keys.keys()].filter((key) => !liveSlotCatalog.has(key))
  if (!bootEntryIds.has(`@eterna/${pkg}`)) slotProblems.notInRoster.push(pkg)
  if (bundle === undefined || bundle.status !== 200) slotProblems.fetchFailed.push(`${pkg}:${bundle?.status ?? 'none'}`)
  slotProblems.missingBundle.push(...missingFromBundle.map((key) => `${pkg}:${key}`))
  slotProblems.extraBundle.push(...extraInBundle.map((key) => `${pkg}:${key}`))
  slotProblems.missingCatalog.push(...missingFromCatalog.map((key) => `${pkg}:${key}`))
  slotReports.push({
    package: `@eterna/${pkg}`,
    declared: keys.size,
    served: served.size,
    missingFromBundle,
    extraInBundle,
    missingFromCatalog,
    bundleStatus: bundle?.status ?? 0,
    rosterEntry: bootEntryIds.has(`@eterna/${pkg}`),
    slots: [...keys.keys()],
    sources: Object.fromEntries([...keys.entries()].map(([key, files]) => [key, files])),
  })
  console.log(`SLOT  [${pkg}] declared=${keys.size} served=${served.size} missing=${missingFromBundle.length} extra=${extraInBundle.length} catalogMiss=${missingFromCatalog.length}`)
}
const declaredKeyTotal = slotReports.reduce((sum, report) => sum + report.declared, 0)
const familyCount = (prefix) => slotReports.reduce(
  (sum, report) => sum + report.slots.filter((key) => key.startsWith(prefix)).length, 0)
pass(`slot drift: all ${declaredKeyTotal} declared slot keys hit the live host slot catalog (${liveSlotCatalog.size} slots)`,
  liveSlotCatalog.size > 0 && slotProblems.missingCatalog.length === 0,
  liveSlotCatalog.size === 0
    ? 'live slot catalog unavailable（runner bundle 未取到）'
    : (slotProblems.missingCatalog.join('; ')
      || `settings.section=${familyCount('settings.section')}, conversation.*=${familyCount('conversation.')}, plugins.tab=${familyCount('plugins.tab')}`))
pass(`slot drift: ${checkedSlotPackages} mounted packages — declared == served (no missing / no extra)`,
  checkedSlotPackages > 0 && slotProblems.missingBundle.length === 0 && slotProblems.extraBundle.length === 0,
  [...slotProblems.missingBundle.map((item) => `missing ${item}`),
    ...slotProblems.extraBundle.map((item) => `extra ${item}`)].join('; ')
    || 'source declarations and served client bundles agree')
pass('slot drift: every mounted slot-declaring package has a __ModuleLoader__ entry',
  slotProblems.notInRoster.length === 0 && slotProblems.fetchFailed.length === 0 && bootEntries.length > 0,
  [...slotProblems.notInRoster.map((pkg) => `${pkg}: no boot entry`),
    ...slotProblems.fetchFailed.map((item) => `${item}: bundle fetch failed`)].join('; ')
    || `${checkedSlotPackages} packages present in roster`)

// 3n. BOOT-012：浏览器花名册完整（T36 产品 client bundle 全部在册、可取、
// factory 注册在；release.version 与宿主 dsh 一致）。真实浏览器的
// 「版本不匹配」控制台面仍需 E1/容器（W5），本断言覆盖花名册/工件半边。
const dshVersion = readDshVersion()
const bootProblems = []
if (!roster.ok || roster.boot === undefined) {
  bootProblems.push('__DSH_BOOT__ 花名册不可读')
} else {
  if (roster.boot.release?.version !== dshVersion) {
    bootProblems.push(`release.version=${String(roster.boot.release?.version)}, dsh=${dshVersion}`)
  }
  for (const entry of bootEntries) {
    if (typeof entry.url !== 'string' || typeof entry.rev !== 'string') {
      bootProblems.push(`${String(entry.id)}: 花名册缺 url/rev`)
      break
    }
  }
  for (const pkg of T36_PRODUCT_CLIENT_PACKAGES) {
    if (!mountedPackages.has(pkg)) continue
    if (!bootEntryIds.has(`@eterna/${pkg}`)) bootProblems.push(`${pkg}: 不在花名册`)
    const bundle = servedBundles[pkg]
    if (bundle === undefined || bundle.status !== 200) bootProblems.push(`${pkg}: bundle ${bundle?.status ?? 0}`)
    else if (!bundle.body.includes(`id: "@eterna/${pkg}"`)) bootProblems.push(`${pkg}: 无 factory 注册`)
  }
}
const t36Mounted = T36_PRODUCT_CLIENT_PACKAGES.filter((pkg) => mountedPackages.has(pkg))
pass(`BOOT-012 client roster complete: T36 ${t36Mounted.length}/${T36_PRODUCT_CLIENT_PACKAGES.length} mounted bundles + release`,
  bootProblems.length === 0,
  bootProblems.join('; ') || `${bootEntries.length} boot entries, release ${String(roster.boot?.release?.version)}, ${t36Mounted.join(', ')}`)

// ---------------------------------------------------------------------------
// 4. Verdict.

// 证据落盘（默认关闭；T11 验收用 ETERNA_EVIDENCE_DIR 打开）：日志先脱敏。
if (EVIDENCE_DIR !== undefined && EVIDENCE_DIR !== '') {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(join(EVIDENCE_DIR, 'inventory.json'), `${JSON.stringify(snapshot, null, 1)}\n`)
  writeFileSync(join(EVIDENCE_DIR, 'boot.stdout.log'), sanitizeLog(stdoutText))
  writeFileSync(join(EVIDENCE_DIR, 'boot.stderr.log'), sanitizeLog(stderrText))
  writeFileSync(join(EVIDENCE_DIR, 'template-stats.json'), `${JSON.stringify(templateStats, null, 1)}\n`)
  writeFileSync(join(EVIDENCE_DIR, 'slot-drift.json'), `${JSON.stringify({
    profile: profileName,
    liveSlotCatalogSize: liveSlotCatalog.size,
    checkedPackages: checkedSlotPackages,
    packages: slotReports,
  }, null, 1)}\n`)
  writeFileSync(join(EVIDENCE_DIR, 'preset-standard.json'), `${JSON.stringify({
    declaredRows: presetComposition.rows ?? [],
    drift: presetDrift,
  }, null, 1)}\n`)
  console.log(`verify-eterna-super: evidence -> ${EVIDENCE_DIR}`)
}

console.log(`verify-eterna-super: boot ${urlLine}`)
console.log(failures.length === 0
  ? `verify-eterna-super: OK — ${snapshot.entries.length} host entries, ${presetByName.size} presets, cut rows inactive, kept rows active, super 挂载面 ${superMountRows.length} 行 active`
  : `verify-eterna-super: FAILED — ${failures.join('; ')}`)
process.exitCode = failures.length === 0 ? 0 : 1

// ---------------------------------------------------------------------------

function describe(entry) {
  return entry === undefined ? 'absent' : `${entry.enabled ? 'enabled' : 'disabled'}/${entry.fiberPhase ?? 'no-fiber'}`
}

/**
 * 模板形态（T10/T11 同口径）：顶层 `- ` block = insert 块或 override 行。
 * @param text - patch 模板原文。
 * @returns 行数、顶层 block 数、insert 块数、override 行（id + 行号）。
 */
function summarizeTemplate(text) {
  const lines = text.split('\n')
  const overrides = []
  let blocks = 0
  let inserts = 0
  for (let index = 0; index < lines.length; index += 1) {
    const block = /^- (.*)$/.exec(lines[index])
    if (block === null) continue
    blocks += 1
    const id = /^id:\s*(\S+)\s*$/.exec(block[1])
    if (id !== null) {
      overrides.push({ id: id[1], line: index + 1 })
      continue
    }
    if (/^insert:\s*$/.test(block[1])) inserts += 1
  }
  return { lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), blocks, inserts, overrides }
}

/** yaml 从 tools/packctl 依赖树解析（与 migrate-mcp-servers.mjs 同源）；缺失不炸脚本。 */
function loadYamlForVerify() {
  try {
    return createRequire(join(repoRoot, 'tools', 'packctl', 'package.json'))('yaml')
  } catch {
    return undefined
  }
}

/**
 * preset 整份重述的扁平行集（BOOT-007）：跳过 group 行本身、递归 group config，
 * 保留每行的 id（无 id 用 name）与显式 disabled 标记。
 * @param patchText - 模板原文。
 * @param presetId - 例如 `preset-standard`。
 * @returns {ok, rows} 或 {ok:false,error}。
 */
function flattenPresetRows(patchText, presetId) {
  const yaml = loadYamlForVerify()
  if (yaml === undefined) return { ok: false, error: 'yaml 不可解析（tools/packctl/node_modules/yaml）' }
  let data
  try {
    const doc = yaml.parseDocument(patchText, { strict: false })
    if (doc.errors.length > 0) {
      return { ok: false, error: `YAML 解析失败:${String(doc.errors[0]?.message ?? doc.errors[0]).split('\n')[0].slice(0, 200)}` }
    }
    data = doc.toJS({ maxAliasCount: 1000 })
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
  if (!Array.isArray(data)) return { ok: false, error: '顶层不是补丁数组' }
  const preset = data.find((entry) => entry !== null && typeof entry === 'object' && entry.id === presetId)
  const plugins = preset?.config?.plugins
  if (!Array.isArray(plugins)) return { ok: false, error: `${presetId} 行无 config.plugins` }
  const rows = []
  const walk = (list) => {
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue
      if (Array.isArray(entry.config)) { walk(entry.config); continue }
      if (entry.name === 'cordis:group') continue
      const id = typeof entry.id === 'string' ? entry.id : (typeof entry.name === 'string' ? entry.name : undefined)
      if (id === undefined) continue
      rows.push({ id, disabled: entry.disabled })
    }
  }
  walk(plugins)
  return { ok: true, rows }
}

/**
 * 源码注册面枚举：packages/<pkg>/src/client 下所有 `slots.inject('key'` 字面量。
 * 注释先剥离（头注/契约说明大量出现槽位名，不剥会把文档当声明）。
 * @param packagesRoot - 仓库 packages 目录。
 * @returns Map<pkg, Map<key, sourceFile[]>>。
 */
function enumerateDeclaredSlots(packagesRoot) {
  const byPackage = new Map()
  const strip = (text) => {
    let out = ''
    let index = 0
    let quote = null
    while (index < text.length) {
      const current = text[index]
      const next = text[index + 1]
      if (quote !== null) {
        out += current
        if (current === '\\') { out += text[index + 1] ?? ''; index += 2; continue }
        if (current === quote) quote = null
        index += 1
        continue
      }
      if (current === '/' && next === '/') {
        while (index < text.length && text[index] !== '\n') index += 1
        continue
      }
      if (current === '/' && next === '*') {
        index += 2
        let newlines = ''
        while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
          if (text[index] === '\n') newlines += '\n'
          index += 1
        }
        index += 2
        // 保留行号与 token 分隔：块注释折算为空格 + 原有换行。
        out += ` ${newlines}`
        continue
      }
      if (current === '\'' || current === '"' || current === '`') quote = current
      out += current
      index += 1
    }
    return out
  }
  const visit = (dir, pkg) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { visit(full, pkg); continue }
      if (!/\.(?:ts|tsx|js|jsx)$/.test(entry.name)) continue
      const source = strip(readFileSync(full, 'utf8'))
      for (const match of source.matchAll(/slots\.inject\(\s*(['"`])([^'"`]+)\1/g)) {
        const key = match[2]
        if (!byPackage.has(pkg)) byPackage.set(pkg, new Map())
        const bucket = byPackage.get(pkg)
        if (!bucket.has(key)) bucket.set(key, [])
        const relative = full.slice(repoRoot.length + 1)
        const line = source.slice(0, match.index ?? 0).split('\n').length
        bucket.get(key).push(`${relative}:${line}`)
      }
    }
  }
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const clientDir = join(packagesRoot, entry.name, 'src', 'client')
    if (existsSync(clientDir)) visit(clientDir, entry.name)
  }
  return byPackage
}

/** 从一段 client bundle / 源码里取 `slots.inject('key'` 字面量集合。 */
function extractSlotKeys(code) {
  return [...new Set([...code.matchAll(/slots\.inject\(\s*(['"`])([^'"`]+)\1/g)].map((match) => match[2]))]
}

/**
 * 活宿主槽位契约：served runner bundle 里 `CLIENT_SLOT_API=[...]` 的 key 集。
 * 用括号配对切出数组（bundle 是压缩后的单行，正则跨不过嵌套模板串）。
 * @param bundle - 浏览器实收的 runner client.js。
 * @returns 槽位 key 数组（空数组=未取到契约）。
 */
function extractLiveSlotCatalog(bundle) {
  const marker = bundle.indexOf('CLIENT_SLOT_API')
  if (marker < 0) return []
  const start = bundle.indexOf('[', marker)
  if (start < 0) return []
  let depth = 0
  let quote = null
  let end = -1
  for (let index = start; index < bundle.length; index += 1) {
    const current = bundle[index]
    if (quote !== null) {
      if (current === '\\') { index += 1; continue }
      if (current === quote) quote = null
      continue
    }
    if (current === '\'' || current === '"' || current === '`') { quote = current; continue }
    if (current === '[') depth += 1
    else if (current === ']') {
      depth -= 1
      if (depth === 0) { end = index; break }
    }
  }
  if (end < 0) return []
  const slice = bundle.slice(start, end + 1)
  return [...new Set([...slice.matchAll(/\bkey:\s*([`'"])([^`'"]+)\1\s*,\s*kind:\s*([`'"])([^`'"]+)\3/g)].map((match) => match[2]))]
}

/** 宿主 dsh 版本（BOOT-012 release.version 对照）。 */
function readDshVersion() {
  try {
    return JSON.parse(readFileSync(join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

/** 证据脱敏：boot URL 的会话 token 不落盘（AGENTS.md 凭据纪律）。 */
function sanitizeLog(text) {
  return text.replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>')
}

/** 产品登录换 eterna_session（与官方 dsh-auth 叠成双 cookie；WP3.1 登录门禁后必需）。 */
async function productLoginCookie(origin) {
  const response = await fetch(new URL('/login', origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: VERIFY_ADMIN.account, password: VERIFY_ADMIN.password }),
    redirect: 'manual',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
  const sets = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? '']
  const pair = sets.flatMap(item => item.split(/,(?=\s*[A-Za-z0-9_-]+=)/))
    .map(item => item.split(';')[0])
    .find(item => item.startsWith('eterna_session='))
  if (pair === undefined) throw new Error(`产品登录 status=${response.status} 无 eterna_session Set-Cookie`)
  return pair
}

/** One authenticated pluginInventory/list call against the booted web host. */
async function probe(url) {
  const index = new URL(url)
  const auth = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  const authSets = typeof auth.headers.getSetCookie === 'function'
    ? auth.headers.getSetCookie()
    : [auth.headers.get('set-cookie') ?? '']
  const dshCookie = authSets.map(item => item.split(';')[0]).filter(Boolean).join('; ')
  if (!auth.ok && auth.status !== 303) {
    return { ok: false, error: { code: 'auth', message: `index request returned ${auth.status}` } }
  }
  let productCookie
  try { productCookie = await productLoginCookie(index.origin) } catch (error) {
    return { ok: false, error: { code: 'login', message: String(error?.message ?? error) } }
  }
  const cookie = [dshCookie, productCookie].filter(Boolean).join('; ')
  const response = await fetch(new URL('/api/pluginInventory/list', index.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ type: 'client-request', rpcId: 'verify-eterna-super', method: 'pluginInventory/list', payload: { args: {} } }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
  const body = await response.json().catch((error) => ({ parseError: String(error) }))
  if (response.status !== 200 || body.type !== 'server-response' || body.result === undefined) {
    return { ok: false, error: { code: 'transport', message: `POST /api/pluginInventory/list -> ${response.status}`, body } }
  }
  return body.result
}

/**
 * 浏览器会话三步换票（/connect token→cookie → /?token= 会话升级 → / 最终 200
 * HTML,母本 t7-ui-check.mjs:96-110 同款）,取证 index.html 花名册与
 * @eterna/prompt-studio combo 脚本。任一步失败返回 {ok:false,error},不抛出。
 */
async function probeRoster(url) {
  try {
    const index = new URL(url)
    const token = index.searchParams.get('token')
    if (token === null) return { ok: false, error: { code: 'token', message: `boot url 无 token: ${url}` } }
    const productCookie = await productLoginCookie(index.origin)
    let cookie = productCookie
    const step = async (u) => {
      const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: cookie === '' ? {} : { cookie } })
      const set = res.headers.get('set-cookie')
      if (set !== null) cookie = `${productCookie}; ${set.split(';')[0]}`
      return res
    }
    const connect = await step(`${index.origin}/connect?token=${token}&interactions=answer`)
    if (connect.headers.get('set-cookie') === null) return { ok: false, error: { code: 'connect', message: `/connect 无 set-cookie (status=${connect.status})` } }
    const upgrade = await step(`${index.origin}/?token=${token}`)
    if (upgrade.status === 303) await step(`${index.origin}/`)
    const page = await fetch(index.origin, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    const html = await page.text()
    const comboUrls = [...html.matchAll(/(plugins\/\?\?[^"']+client\.js[^"']*)/g)]
      .map((m) => m[1].replaceAll('&amp;', '&'))
    const ours = comboUrls.find((u) => u.includes('@eterna/prompt-studio/client.js'))
    let comboBody = ''
    if (ours !== undefined) {
      const combo = await fetch(`${index.origin}/${ours.replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (combo.ok) comboBody = await combo.text()
    }
    // 上下文压缩(2026-11-12 fork):设置分区 client 半边的花名册取证,同款口径。
    const compactionCombo = comboUrls.find((u) => u.includes('@eterna/compaction/client.js')) ?? ''
    let compactionBody = ''
    if (compactionCombo !== '') {
      const combo = await fetch(`${index.origin}/${compactionCombo.replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (combo.ok) compactionBody = await combo.text()
    }
    // 附件入口(2026-11-12):输入框工具行按钮 client 半边的花名册取证,同款口径。
    const attachmentsCombo = comboUrls.find((u) => u.includes('@eterna/attachments/client.js')) ?? ''
    let attachmentsBody = ''
    if (attachmentsCombo !== '') {
      const combo = await fetch(`${index.origin}/${attachmentsCombo.replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (combo.ok) attachmentsBody = await combo.text()
    }
    // 知识底座(2026-11-19 融合):侧栏「知识库」+ 工作台 client 半边的花名册取证。
    const knowledgeCombo = comboUrls.find((u) => u.includes('@eterna/knowledge-admin/client.js')) ?? ''
    let knowledgeBody = ''
    if (knowledgeCombo !== '') {
      const combo = await fetch(`${index.origin}/${knowledgeCombo.replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (combo.ok) knowledgeBody = await combo.text()
    }
    // 任务客户端半边(2026-11-19):设置分区(settings.section)与会话头角色徽标
    // (conversation.session.header.utilities)——与附件/压缩同款花名册取证。
    const tasksCombo = comboUrls.find((u) => u.includes('@eterna/tasks/client.js')) ?? ''
    let tasksBody = ''
    if (tasksCombo !== '') {
      const combo = await fetch(`${index.origin}/${tasksCombo.replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      if (combo.ok) tasksBody = await combo.text()
    }
    // T11 槽位漂移取证：__DSH_BOOT__ 花名册给出每个 client entry 的独立 URL；
    // runner 的 client bundle 内嵌 CLIENT_SLOT_API（活宿主编译期槽位契约），
    // 各 @eterna 包的 bundle 是浏览器实际收到的注册面。两者与源码枚举比对。
    const bootMatch = html.match(/__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/)
    let boot
    try {
      boot = bootMatch === null ? undefined : JSON.parse(bootMatch[1])
    } catch {
      boot = undefined
    }
    const bundles = {}
    let liveSlots = []
    if (boot !== undefined && Array.isArray(boot.entries)) {
      for (const entry of boot.entries.filter((candidate) => typeof candidate.id === 'string' && candidate.id.startsWith('@eterna/'))) {
        const pkg = entry.id.split('/')[1]
        try {
          const res = await fetch(`${index.origin}/${String(entry.url).replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
          bundles[pkg] = { status: res.status, body: res.ok ? await res.text() : '' }
        } catch (error) {
          bundles[pkg] = { status: 0, body: '', error: String(error?.message ?? error) }
        }
      }
      const runnerEntry = boot.entries.find((candidate) => candidate.id === '@deepseek-ai/dsh-cordis-client-runner')
      if (runnerEntry !== undefined) {
        try {
          const res = await fetch(`${index.origin}/${String(runnerEntry.url).replace(/^\/+/, '')}`, { headers: { cookie }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
          if (res.ok) liveSlots = extractLiveSlotCatalog(await res.text())
        } catch {
          liveSlots = []
        }
      }
    }
    return {
      ok: true, status: page.status, html, ours, comboBody, compactionCombo, compactionBody,
      attachmentsCombo, attachmentsBody, knowledgeCombo, knowledgeBody, tasksCombo, tasksBody,
      boot, bundles, liveSlots,
    }
  } catch (error) {
    return { ok: false, error: { code: 'roster', message: String(error?.message ?? error) } }
  }
}

/** Bounded shutdown: SIGTERM, then SIGKILL after the grace period. */
async function stop(childProcess) {
  if (childProcess.exitCode !== null) return
  childProcess.kill('SIGTERM')
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      childProcess.kill('SIGKILL')
      resolveStop()
    }, 5000)
    childProcess.once('exit', () => {
      clearTimeout(timer)
      resolveStop()
    })
  })
}
