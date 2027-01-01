/**
 * 路由核心(纯函数):计划书 §4.0 端点表全量实现。
 * 门禁顺序:变更类请求先过同源闸(CSRF)与全局限速;登录额外过 ip+账号 窗;
 * 会话校验含 pwv 比对(改密即全端下线);敏感操作全部出审计事件(含失败登录)。
 */
import { join } from 'node:path'
import type { AccessAuditEvent } from './audit.ts'
import {
  clientIp, errorReply, htmlResponse, isSameOrigin, jsonResponse, parseAvatarDataUrl, parseJsonBody,
  redirectReply, requestOrigin, type AccessReply, type AccessRequest,
} from './http.ts'
import {
  COMPANION_MAX_DEVICES, companionDevicesOf, companionGuideUrl, createCompanionDevice, removeCompanionDevice,
  resetCompanionToken, rotateCompanionDeviceToken, selectCompanionDevice, selectedCompanionDevice,
} from './companion.ts'
import type { ToolApprovalView } from './approval-bridge.ts'
import type { UserQuestionView } from './question-bridge.ts'
import { PasswordPolicyError } from './password.ts'
import type { ActiveLockdown } from './lockdown.ts'
import { isValidAccountName } from './account-name.ts'
import { accountPolicyMessage, accountPolicyRejection, quarantineCheckerOf, sessionAccountUser } from './account-auth.ts'
import { unauthorizedReply } from './account-http.ts'
import { workbenchStreamAccess } from './workbench-realm.ts'
import { renderLoginPage } from './pages.ts'
import type { CleanupFailedItem, CleanupReport } from './account-cleanup.ts'
import { SlidingWindow } from './ratelimit.ts'
import {
  MOBILE_APP_DOWNLOAD_PREFIX, MOBILE_APP_VIEW_PATH, handleMobileAppDownload, handleMobileAppView,
} from './mobile-app-routes.ts'
import { isReleaseSeenVia, type ReleaseCatalog } from './release-notes.ts'
import { SessionService } from './session.ts'
import {
  CleanupPendingError, LastAdminError, NicknamePolicyError, OldPasswordMismatchError, SelfDeleteError,
  SuffixExhaustedError, AccountCaseConflictError, UserNotFoundError, UserStore, type UserRow, type UserRole,
} from './store.ts'

export interface AccessDeps {
  readonly store: UserStore
  readonly session: SessionService
  /** 登录窗:每 ip+账号 5/min。 */
  readonly loginWindow: SlidingWindow
  /** 全局窗:每 ip 变更类请求 30/min。 */
  readonly globalWindow: SlidingWindow
  audit(event: AccessAuditEvent): void
  /** 登录成功桥接目标(请求侧 origin 经 dsh authenticatedUrl 附 launch token)。 */
  bridgeHome(origin: string): string
  /** 声明的公网根(ETERNA_PUBLIC_URL)——反代形态的同源信任候选;空=仅 Host 形态。 */
  readonly publicOrigin?: string | undefined
  /** 数据目录(users.db/secret.key/disabled-plugins.json 所在;T2.3 启停清单落此)。 */
  readonly dataDir: string
  /** 账号隔离名单查询(与 #262 quarantine 同一实现;缺省按 dataDir 下 isolation-quarantine.json)。 */
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
  /**
   * 登录成功后的租户开通(问题4:新用户自动在 workspaces/<account> 建根工作区)。
   * 实现方自吞异常(开通失败不阻断登录;客户端引导还有 session/create 改判兜底)。
   */
  readonly provisionWorkspace: (user: { readonly id: number; readonly account: string }) => Promise<void>
  /** companion 中继公网 ws 地址(ETERNA_RELAY_PUBLIC_URL;缺省=指引页按本机端口展示)。 */
  readonly relayPublicWsUrl?: string | undefined
  /**
   * 临时止血(设计文档 85):只允许可信账号使用 + 暂停网页终端。undefined/缺席 = 措施
   * 关闭,所有行为与历史一致。
   */
  readonly lockdown?: ActiveLockdown | undefined
  /**
   * 用户删除后的清账(个人技能/共享资源缓存 + 隔离③账号目录/OS 身份)。
   * 可同步返回（旧测试替身）或异步返回 CleanupReport；失败不阻断用户行删除，
   * 由路由汇总为 cleanupFailed 并落 access.user.cleanup 审计供 cleanup-retry 重试。
   */
  readonly onUserDeleted?: ((
    user: { readonly id: number; readonly account: string },
  ) => void | CleanupReport | Promise<void | CleanupReport>) | undefined
  /** 工具审批桥(2026-11-13):治理 ask 的 web 可见面;未装配=端点返回空表。 */
  readonly approvalBridge?: {
    listFor(ownerId: number): ToolApprovalView[]
    decide(id: string, userId: number, allow: boolean): boolean
  } | undefined
  /** 提问桥(2026-11-17):ask_user_question 在多租户下不可达的 web 可见面;
   *  未装配=端点返回空表。 */
  readonly questionBridge?: {
    listFor(ownerId: number): UserQuestionView[]
    answer(id: string, userId: number, body: { readonly answers?: unknown; readonly skip?: boolean }):
      | { readonly ok: true }
      | { readonly ok: false; readonly reason: string; readonly status: 404 | 400 }
  } | undefined
  /**
   * tasks 设置面(2026-11-19 任务设置分区;反射键 'tasks' 的 settingsFace 结构面):
   * 每次请求现读,任务插件未装载/未就绪返回 undefined → 端点 503(fail-closed)。
   * access 为 Tier1,不 import @eterna/tasks——结构面声明在本文件(panel/stream 同纪律)。
   */
  readonly tasksSettings?: (() => TasksSettingsFace | undefined) | undefined
  /**
   * 账号模型策略面(60 号 WP6/§10「主控与执行模型」;反射键 'tasks' 的
   * modelPolicyFace 结构面)。与 tasksSettings 分开登记:权限域不同(账号本人可写 vs
   * admin 专属),真值存储不同(`<账号工作区>/.eterna/model-policy.json` vs 部署 SQLite)。
   * 每次请求现读,未就绪返回 undefined → 端点 503(fail-closed)。
   */
  readonly modelPolicy?: (() => ModelPolicyFaceShape | undefined) | undefined
  /**
   * 租户根基目录(`<tenantRoot>/<account>` = 账号工作区;tenant.ts 登录开通同一布局)。
   * 60 号 WP6 模型策略端点用它把登录账号映射到账号工作区(策略文件在账号域而非
   * tasks realm 域)。缺席 = 端点 503(不猜工作区)。
   */
  readonly tenantRoot?: string | undefined
  /**
   * cordis 反射面(服务机会读取;与 plugin.ts 其余反射消费同口径)。模型策略端点经它
   * 现读 sessionController.modelCatalog 构造能力目录。缺席 = 空目录(只做结构校验)。
   */
  readonly reflect?: { get(name: string, strict?: boolean): unknown } | undefined
  /**
   * 发布说明目录(55 号 §4.2):启动时读 `releases/<VERSION>/release.json`。
   * 未装配 = 功能整体缺席(端点 404);生产装配见 plugin.ts,CI boot 门禁断言
   * 匿名访问返回 401 而非 404,防「忘了接线」静默。
   */
  readonly releaseNotes?: ReleaseCatalog | undefined
  /**
   * 参谋服务面(2026-11-24 参谋面板;反射键 'eternaAdviser' 的结构面):
   * 每次请求现读,adviser 插件未装载/未就绪返回 undefined → 端点 503(fail-closed)。
   * access 为 Tier1,**不 import @eterna/adviser**——结构面声明在本文件
   * (tasks settings / stream / panel 同纪律;铁律 T2:数据面经 adviser 提供、
   * HTTP 面只在 access 登记)。
   */
  readonly adviser?: (() => AdviserFace | undefined) | undefined
  /**
   * 共读服务面(2026-12-23 共读;反射键 'eternaReader' 的结构面):每次请求现读,
   * 插件未装载/未就绪返回 undefined → 端点 503(fail-closed)。access 不 import
   * @eterna/reader(adviser 同纪律;铁律 T2)。
   */
  readonly reader?: (() => ReaderFace | undefined) | undefined
  /**
   * 实时评测服务面(2026-11-25 56 号 P0;反射键 'eternaSessionEval' 的结构面):
   * 每次请求现读,插件未装载返回 undefined → 端点 503(fail-closed)。
   * access 为 Tier1,**不 import @eterna/session-eval**——结构面声明在本文件
   * (adviser 同纪律;铁律 T2:数据面经插件提供、HTTP 面只在 access 登记)。
   */
  readonly sessionEval?: (() => SessionEvalFace | undefined) | undefined
  /**
   * 登出回调(2026-11-20 B14 个人 MCP):会话 cookie 清除前摘除该用户 live scope。
   * 同步签名,实现方自吞异常(登出不能被资源回收失败阻断)。
   */
  readonly onLogout?: ((user: { readonly id: number; readonly account: string }) => void) | undefined
  /**
   * 会话协作服务面(2026-11-27 P2;反射键 'eternaPresence' 的结构面):
   * 每次请求现读,presence 插件未装载返回 undefined → 端点 503(fail-closed)。
   * access 为 Tier1,**不 import @eterna/presence**——结构面声明在
   * `presence-routes.ts`(adviser/session-eval 同纪律;铁律 T2)。
   */
  readonly presence?: (() => PresenceFaceShape | undefined) | undefined
  /**
   * 个人/共享 UI 插件接入面(2026-11-30):清单 + 客户端工件 + 插件数据面派发。
   * 归属鉴权在本文件完成(会话 → 用户),插件只拿已解析身份;未装配=功能缺席。
   */
  readonly tenantPlugins?: TenantPluginUiAccess | undefined
  /**
   * 任务看板服务面(2026-11-30;反射键 'eternaBoard' 的结构面)。
   * 每次请求现读,插件未装载返回 undefined → 端点 503(fail-closed)。
   * access 为 Tier1,**不 import @eterna/board**——结构面声明在 board-routes.ts。
   */
  readonly board?: (() => BoardFaceShape | undefined) | undefined
  /**
   * 上传独立限流窗口(77 号 §4.6/§16 O4:每 IP 默认 60 次/分,绕开 globalWindow
   * 30/min 在多文件逐条上传时误伤)。缺省由 upload handler 自建默认窗口。
   */
  readonly uploadWindow?: SlidingWindow | undefined
  /** 单文件上传上限(字节;77 号 §16 O2 默认 50 MiB);测试可注入小上限。 */
  readonly workspaceFilesUploadMaxBytes?: number | undefined
  /** 目录递归 copy/move/delete 条目数上限(默认 10000,§16 O10);测试可注入小上限。 */
  readonly workspaceFilesMaxEntries?: number | undefined
}

/** 会话协作服务面的结构面(定义在 presence-routes.ts,此处只引类型避免循环 import)。 */
export type PresenceFaceShape = import('./presence-routes.ts').PresenceFace

/** 账号模型策略面的结构面(定义在 model-policy-routes.ts,此处只引类型避免循环 import)。 */
export type ModelPolicyFaceShape = import('./model-policy-routes.ts').ModelPolicyFaceShape

/** 个人插件数据派发结果(定义在 tenant-plugins.ts,此处只引类型避免循环 import)。 */
export type TenantPluginHttpDispatch = import('./tenant-plugins.ts').TenantPluginHttpResult

/** 个人/共享 UI 插件接入面(实现见 tenant-plugin-ui.ts + plugin.ts 装配)。 */
export interface TenantPluginUiAccess {
  list(userId: number): import('./tenant-plugin-ui.ts').TenantUiItem[]
  bundle(pluginId: string, userId: number): import('./tenant-plugin-ui.ts').TenantUiBundle
  http(
    pluginId: string,
    path: string,
    args: unknown,
    user: { readonly id: number; readonly account: string },
  ): Promise<TenantPluginHttpDispatch>
}

/** 任务看板服务面的结构面(定义在 board-routes.ts)。 */
export type BoardFaceShape = import('./board-routes.ts').BoardFace

/**
 * 参谋服务面(结构子集;`packages/adviser/src/service.ts` 的 AdviserService 签名)。
 * 归属校验不在本层做——`parentSessionId` 由路由用 `store.sessionOwner` 校验后传入。
 */
export interface AdviserFace {
  list(parentSessionId: string): Promise<readonly AdviserSessionRow[]>
  create(parentSessionId: string, seedText: string, childId?: string): Promise<AdviserCreateOutcome>
  deliver(parentSessionId: string, text: string, delivery: 'inject' | 'followup'): Promise<AdviserDeliverOutcome>
  /**
   * 参谋模型读写(2026-11-25 模型解耦):selection 省略=只读。
   * 子父关系校验在 adviser 服务内(access 只校验父会话归属)。
   */
  model(parentSessionId: string, childSessionId: string, selection?: AdviserModelChoice): Promise<AdviserModelOutcome>
}

/**
 * 共读服务面(结构子集;`packages/reader/src/service.ts` 的 ReaderService 签名)。
 * 归属校验不在本层做——`parentSessionId` 由路由用 `store.sessionOwner` 校验后传入。
 */
export interface ReaderFace {
  open(parentSessionId: string, filePath: string): Promise<ReaderOpenOutcome>
  status(parentSessionId: string, childSessionId: string): Promise<ReaderModifyOutcome>
  setModify(parentSessionId: string, childSessionId: string, modify: boolean): Promise<ReaderModifyOutcome>
  /** 共读模型读写:selection 省略=只读(2026-12-23 增补)。 */
  model(parentSessionId: string, childSessionId: string, selection?: ReaderModelChoice): Promise<ReaderModelOutcome>
  /** 自动备份列表。 */
  backups(parentSessionId: string, childSessionId: string): Promise<ReaderBackupListOutcome>
  /** 恢复某份自动备份。 */
  restore(parentSessionId: string, childSessionId: string, backupId: string): Promise<ReaderRestoreOutcome>
}

/** 共读模型选择(与 reader 侧 ReaderModelSelection 同形)。 */
export interface ReaderModelChoice {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 共读模型读写结果(与 reader 侧 ReaderModelOutcome 同形)。 */
export type ReaderModelOutcome =
  | { readonly ok: true; readonly selection: ReaderModelChoice | undefined }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 一份自动备份的列表行。 */
export interface ReaderBackupRow {
  readonly id: string
  readonly fileName: string
  readonly createdAt: number
  readonly bytes: number
  readonly reason: string
}

/** 备份列表结果。 */
export type ReaderBackupListOutcome =
  | { readonly ok: true; readonly backups: readonly ReaderBackupRow[] }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 恢复备份结果。 */
export type ReaderRestoreOutcome =
  | { readonly ok: true; readonly fileName: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 共读打开结果(与 reader 侧 ReaderOpenResult 同形)。 */
export type ReaderOpenOutcome =
  | { readonly ok: true; readonly sessionId: string; readonly modify: boolean; readonly workspaceRoot?: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 共读修改开关结果(与 reader 侧 ReaderModifyResult 同形)。 */
export type ReaderModifyOutcome =
  | { readonly ok: true; readonly modify: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string }

/**
 * 评测服务面(结构子集;`packages/session-eval/src/service.ts` 的 SessionEvalService)。
 * 载荷整体 JSON 序列化,access 不解释领域字段(只透传 + 归属校验 + 角色闸)。
 */
export interface SessionEvalFace {
  snapshot(sessionId: string, now?: number): Promise<unknown>
  evaluate(sessionId: string, options?: { readonly scope?: 'all' | 'outcome' | 'process'; readonly turn?: number; readonly account?: string }): Promise<unknown>
  settings(account?: string): Promise<unknown>
  saveConfig(input: unknown): Promise<unknown>
  saveBusinessMetric(account: string, input: unknown, baseVersion: number): Promise<unknown>
  parseBusinessMetrics(text: string): Promise<unknown>
  label(sessionId: string, input: unknown, account: string): Promise<unknown>
  trial(sessionId: string, metricKey: string, turn: number | undefined, account: string): Promise<unknown>
  overview(sessionIds: readonly string[], now?: number): Promise<unknown>
}

/** 参谋会话行(与 adviser 侧 AdviserSessionView 同形)。 */
export interface AdviserSessionRow {
  readonly sessionId: string
  readonly label: string
  readonly activity: 'running' | 'inactive'
}

/** 创建结果(与 adviser 侧 AdviserCreateResult 同形)。 */
export type AdviserCreateOutcome =
  | { readonly ok: true; readonly sessionId: string; readonly messageId: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 投递结果(与 adviser 侧 AdviserDeliverResult 同形)。 */
export type AdviserDeliverOutcome =
  | { readonly ok: true; readonly delivery: 'inject' | 'followup'; readonly sessionId: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 参谋模型选择(与 adviser 侧 AdviserModelSelection 同形)。 */
export interface AdviserModelChoice {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 模型读/写结果(与 adviser 侧 AdviserModelOutcome 同形)。 */
export type AdviserModelOutcome =
  | { readonly ok: true; readonly selection: AdviserModelChoice | undefined }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** tasks 设置视图(结构面;载荷整体 JSON 序列化,access 不解释领域字段)。 */
export interface TasksSettingsView {
  readonly realm: string
  readonly masterId: string | undefined
  readonly masterTitle: string
  readonly paused: boolean
  readonly policyVersion: string
  readonly settings: unknown
  readonly revisions: Readonly<Record<string, number>>
  readonly workerSessionIds: readonly string[]
  readonly health: unknown
  readonly stats: unknown
}

/** 会话角色面(徽标数据源;登录用户可见,只暴露角色判定所需 id)。 */
export interface TasksSessionRolesView {
  readonly masterId: string | undefined
  readonly masterTitle: string
  readonly workerSessionIds: readonly string[]
}

/** 分块保存结果(tasks 侧 union 原样;conflict/invalid 为预期业务失败)。 */
export type TasksSettingsSaveResult =
  | {
    readonly ok: true
    readonly saved: boolean
    readonly changed: boolean
    readonly revision: number
    readonly policyVersion: string
    readonly settings: unknown
  }
  | { readonly ok: false; readonly code: 'conflict' | 'invalid'; readonly message: string }

/** tasks 设置面(tasks World.settingsFace 的结构子集;三键齐备才算就绪)。
 * realm 为单 realm 固定部署的账号名或多账号路由的 '*'；read/roles/save 的 realm
 * 参数是登录账号(由路由层传入),单 realm 面若与账号不符自身也会 fail-closed。 */
export interface TasksSettingsFace {
  readonly realm?: string
  read(realm?: string): TasksSettingsView
  roles(realm?: string): TasksSessionRolesView
  save(block: string, value: unknown, revision: number, realm?: string): TasksSettingsSaveResult
  /**
   * 冷账号按需装配(tasks 多账号聚合设置面实现;单账号面可不实现)。
   * 路由在读/写前 await:失败按 realm 拒绝映射 503,不静默回落下层。
   */
  ensure?(realm?: string): Promise<void>
}

/** T2.3 插件启停清单:红线(治理/审计/出网/门禁本体)不可停,其余 L1 可由 admin 停用。 */
export const RED_LINE_PLUGINS: ReadonlySet<string> = new Set([
  'eterna-governance', 'eterna-audit', 'eterna-egress', 'eterna-access',
])

export const TOGGLEABLE_PLUGINS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'eterna-memory', label: '记忆' },
  { id: 'eterna-knowledge', label: '知识底座' },
  { id: 'eterna-llm-doctor', label: '模型诊断' },
  { id: 'eterna-brand', label: '品牌层' },
  { id: 'eterna-panel', label: '基座面板' },
  { id: 'eterna-attachments', label: '附件入口' },
  { id: 'eterna-prompt-studio', label: '提示词工作室' },
  { id: 'eterna-usage-stats', label: '用量统计' },
  // 参谋面板(2026-11-24,54 号 P9):停用后右栏 tab 类型、导引卡、三入口(命令/
  // 快捷键/选中文字)与回写条一并消失,主会话不再收到 [adviser] 纪律段;
  // access 的 /access/api/adviser/* 因服务面缺席回 503 fail-closed(不是 500)。
  { id: 'eterna-adviser', label: '参谋面板' },
  // 移动端适配层(2026-11-30,56 号):停用后底部导航/设备探测/返回仲裁全不出现,
  // 桌面照旧;Host tapIndex 随行消失(viewport 回上游原值)。
  { id: 'eterna-mobile', label: '移动端适配' },
  // 实时评测(2026-11-25,56 号 P0):停用后右栏「评测」tab 与导引卡消失;
  // access 的 /access/api/session-eval/* 因服务面缺席回 503 fail-closed(不是 500)。
  { id: 'eterna-session-eval', label: '实时评测' },
  // 会话协作(2026-11-27):停用后花名册/收件箱/重叠告警整块消失,主会话不再收到
  // [presence] 纪律段,presence_* 七工具不再注册;access 的 /access/api/presence/*
  // 因服务面缺席回 503 fail-closed(不是 500)。
  { id: 'eterna-presence', label: '会话协作' },
  // 任务看板(2026-11-30):停用后侧栏「任务」入口与三视图整块消失,主会话不再
  // 收到 [board] 纪律段,board_* 八工具不再注册;access 的 /access/api/board/*
  // 因服务面缺席回 503 fail-closed(不是 500)。
  { id: 'eterna-board', label: '任务' },
  // 领域专家开发助手(2026-11-30,58 号):停用=「预设直接取消」——entrypoint 渲染时
  // 连带裁剪 preset-domain-expert-builder 行(family 展开);运行期 access 网关把该
  // 预设从 roster 隐藏、select/mount 回退部署默认预设,存量会话恢复时自动切到
  // 标准模式,不再因预设定义缺席而恢复失败(见 preset-guard.ts)。
  { id: 'eterna-domain-expert', label: '领域专家开发助手' },
  // 多模态生成插件(文生图 + 视频生成,2026-11-30):停用=连带取消文生图/视频生成两个
  // 预设与多模态模型适配器(entrypoint family 展开 + preset-guard 运行期隐藏与回退)。
  { id: 'eterna-imagegen', label: '多模态生成' },
  // 共读(2026-12-23):停用后文件预览头部「共读」按钮、独立阅读页、全屏预览浮层
  // 与 eterna-reader preset 一并消失(entrypoint family 展开裁 preset 行);access 的
  // /access/api/reader/* 因服务面缺席回 503 fail-closed(不是 500)。
  { id: 'eterna-reader', label: '共读' },
]

export function handleAccessRequest(deps: AccessDeps, req: AccessRequest): AccessReply {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  const mutating = method === 'POST' || method === 'DELETE'
  if (mutating && !isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) return errorReply(403, '跨源请求被拒绝')
  if (mutating && !deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')

  switch (req.pathname) {
    case '/login':
      return handleLogin(deps, req, method, ip)
    case '/logout':
      return handleLogout(deps, req, method, ip)
    case '/account':
      // 账号自助=应用内设置弹窗账号分区(铁律:不建独立页面;/account 曾是 404 白屏)。
      return redirectReply('/')
    default:
      break
  }
  if (req.pathname === '/access/api/me' && method === 'GET') {
    const user = currentUser(deps, req)
    return user === undefined
      ? unauthorizedReply(deps, req)
      : jsonResponse(200, meView(deps, user), [['cache-control', 'no-store']])
  }
  if (req.pathname === '/access/api/nickname' && method === 'POST') return handleNickname(deps, req, ip)
  if (req.pathname === '/access/api/password' && method === 'POST') return handlePassword(deps, req, ip)
  if (req.pathname === '/access/api/avatar' && method === 'POST') return handleAvatarSet(deps, req, ip)
  if (req.pathname === '/access/api/avatar' && method === 'DELETE') return handleAvatarReset(deps, req, ip)
  if (req.pathname.startsWith('/access/api/avatar/') && method === 'GET') return handleAvatarGet(deps, req)
  if (req.pathname === '/access/api/users' && method === 'GET') return handleUserList(deps, req)
  if (req.pathname === '/access/api/users' && method === 'POST') return handleUserCreate(deps, req, ip)
  if (req.pathname.startsWith('/access/api/users/') && req.pathname.endsWith('/role') && method === 'POST') {
    return handleUserRoleSet(deps, req, ip)
  }
  // 隔离③：删除/清理重试可能是异步（等待 cleanupUser 完成全部清理后再落审计/响应）；
  // 回调同步返回时保持原同步 AccessReply 形态（既有单测直接读 reply.status）。
  if (req.pathname === '/access/api/users/cleanup-retry' && method === 'POST') {
    return handleUserCleanupRetry(deps, req, ip) as AccessReply
  }
  if (req.pathname.startsWith('/access/api/users/') && method === 'DELETE') {
    return handleUserDelete(deps, req, ip) as AccessReply
  }
  if (req.pathname === '/access/api/companion' && method === 'GET') return handleCompanionView(deps, req)
  if (req.pathname === '/access/api/companion/reset' && method === 'POST') return handleCompanionReset(deps, req, ip)
  // 每设备令牌（2026-12-02）：一台电脑一条令牌，relay 以令牌作命名空间天然隔离；
  // 同账号多设备各自接入，工具按「当前选中设备」路由（严格不自动回退）。
  if (req.pathname === '/access/api/companion/devices' && method === 'POST') return handleCompanionDeviceCreate(deps, req, ip)
  if (req.pathname === '/access/api/companion/devices/select' && method === 'POST') return handleCompanionDeviceSelect(deps, req, ip)
  if (req.pathname === '/access/api/companion/devices/remove' && method === 'POST') return handleCompanionDeviceRemove(deps, req, ip)
  if (req.pathname === '/access/api/companion/devices/rotate' && method === 'POST') return handleCompanionDeviceRotate(deps, req, ip)
  if (req.pathname === '/access/api/approvals/tool-pending' && method === 'GET') return handleToolApprovalsPending(deps, req)
  if (req.pathname === '/access/api/approvals/tool-decide' && method === 'POST') return handleToolApprovalDecide(deps, req)
  if (req.pathname === '/access/api/questions/pending' && method === 'GET') return handleQuestionsPending(deps, req)
  if (req.pathname === '/access/api/questions/answer' && method === 'POST') return handleQuestionAnswer(deps, req)
  if (req.pathname === '/access/api/plugins' && method === 'GET') return handlePluginList(deps, req)
  if (req.pathname.startsWith('/access/api/plugins/') && req.pathname.endsWith('/remove') && method === 'POST') {
    return handlePluginRemove(deps, req, ip)
  }
  if (req.pathname.startsWith('/access/api/plugins/') && method === 'POST') return handlePluginToggle(deps, req, ip)
  // 任务设置分区(2026-11-19):异步路由(冷账号 ensure 按需装配),由 createNodeHandler
  // 按 TASKS_SETTINGS_ROUTE_PREFIX 分流到 handleTasksSettingsRequest;不再经同步入口。
  // 版本更新介绍(55 号):登录后首屏判定 + 资产流。读面全员、写面只有「记已读」。
  if (req.pathname === '/access/api/release-notes' && method === 'GET') return handleReleaseNotesView(deps, req)
  if (req.pathname === '/access/api/release-notes/seen' && method === 'POST') return handleReleaseNotesSeen(deps, req, ip)
  if (req.pathname.startsWith(RELEASE_ASSET_PREFIX) && method === 'GET') return handleReleaseNotesAsset(deps, req)
  // App 安装包(2026-11-30):版本视图 + 包体。登录可见——内部分发不做按账号差异化,
  // 登录只是闸门。产品页是 packages/mobile 侧栏「移动端」;真源 releases/app.json。
  if (req.pathname === MOBILE_APP_VIEW_PATH && method === 'GET') return handleMobileAppView(deps, req, requireUser)
  if (req.pathname.startsWith(MOBILE_APP_DOWNLOAD_PREFIX) && method === 'GET') {
    return handleMobileAppDownload(deps, req, requireUser)
  }
  // 个人/共享 UI 插件(2026-11-30):清单 + 客户端工件。数据面是异步(post body→插件
  // handler),走 handleTenantPluginHttpRequest 独立入口(createNodeHandler 分流)。
  if (req.pathname === TENANT_PLUGIN_UI_ROUTE && method === 'GET') {
    const user = requireUser(deps, req)
    if (user === undefined) return unauthorizedReply(deps, req)
    return jsonResponse(200, { items: deps.tenantPlugins?.list(user.id) ?? [] }, [['cache-control', 'no-store']])
  }
  if (req.pathname === TENANT_PLUGIN_BUNDLE_ROUTE && method === 'GET') {
    const user = requireUser(deps, req)
    if (user === undefined) return unauthorizedReply(deps, req)
    const pluginId = new URLSearchParams(req.query ?? '').get('plugin') ?? ''
    if (pluginId === '') return errorReply(400, '缺少 plugin 参数')
    if (deps.tenantPlugins === undefined) return errorReply(404, 'not found')
    const bundle = deps.tenantPlugins.bundle(pluginId, user.id)
    if (!bundle.ok) return errorReply(bundle.status, bundle.status === 403 ? '无权访问' : 'not found')
    return {
      status: 200,
      headers: [
        ['content-type', 'text/javascript; charset=utf-8'],
        ['cache-control', 'no-store'],
        ['x-content-type-options', 'nosniff'],
        ['cross-origin-resource-policy', 'same-origin'],
      ],
      body: bundle.body,
    }
  }
  // 参谋面板的异步端点不在这里:handleAccessRequest 是纯同步契约(既有 20+ 测试
  // 直取 reply.status),故参谋面走独立入口 handleAdviserRequest(见下),
  // 由 createNodeHandler 在同步路由之前分流。
  return errorReply(404, 'not found')
}

/** 参谋端点是否属于本路由面(createNodeHandler 用它决定走异步入口)。 */
export const ADVISER_ROUTE_PREFIX = '/access/api/adviser/'

/** 共读端点前缀(createNodeHandler 用它决定走异步入口)。 */
export const READER_ROUTE_PREFIX = '/access/api/reader/'

/** 个人/共享 UI 插件清单(浏览器宿主拉取;同源 cookie 鉴权)。 */
export const TENANT_PLUGIN_UI_ROUTE = '/access/api/my-plugins/ui'

/** 个人/共享 UI 插件客户端工件(script src;同源 cookie 鉴权 + 属主判定)。 */
export const TENANT_PLUGIN_BUNDLE_ROUTE = '/access/api/my-plugins/client.js'

/** 个人插件数据面(异步入口;body {plugin,path,args})。 */
export const TENANT_PLUGIN_HTTP_ROUTE = '/access/api/my-plugins/http'

/**
 * 个人/共享插件数据面入口(2026-11-30)。
 *
 * 与 handleAccessRequest 分离的原因:插件 handler 可 async,而前者是既有 20+
 * 测试直接取 `.status` 的同步纯函数(adviser 同款边界)。身份/归属全部在这里
 * 解析——插件 handler 只拿到已确认的 user,不得自行解释请求身份。
 * @param deps - access 依赖面。
 * @param req - 已解析请求。
 * @returns 应答(handler 异常折成 500;永不 reject)。
 */
export async function handleTenantPluginHttpRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  if (method !== 'POST') return methodNotAllowed()
  const ip = clientIp(req.xff)
  if (!isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) return errorReply(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  if (deps.tenantPlugins === undefined) return errorReply(404, 'not found')
  const body = parseJsonBody(req.body)
  const pluginId = typeof body?.plugin === 'string' ? body.plugin : ''
  const path = typeof body?.path === 'string' ? body.path : ''
  if (pluginId === '' || path === '') return errorReply(400, '缺少 plugin/path 参数')
  const result = await deps.tenantPlugins.http(pluginId, path, body?.args, { id: user.id, account: user.account })
  if (result.ok) {
    return jsonResponse(200, { ok: true, value: result.value === undefined ? null : result.value }, [['cache-control', 'no-store']])
  }
  const status = result.code === 'tenant/not-found' ? 404 : result.code === 'tenant/denied' ? 403 : 500
  return jsonResponse(status, { ok: false, error: result.message }, [['cache-control', 'no-store']])
}

/** 评测端点前缀(createNodeHandler 用它决定走异步入口). */
export const SESSION_EVAL_ROUTE_PREFIX = '/access/api/session-eval/'

/**
 * 参谋面板异步入口(2026-11-24):五条端点全部异步(服务面本身是 Promise)。
 * 与 {@link handleAccessRequest} 分离的原因:后者被既有测试当作同步纯函数
 * 直接取 `.status`,改成 union 会连带改 20+ 处测试,得不偿失。
 * @param deps - access 依赖面。
 * @param req - 已解析请求。
 * @returns 应答(永不 reject;内部异常收口为 503)。
 */
export async function handleAdviserRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return errorReply(405, 'method not allowed')
  if (!isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) return errorReply(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')
  const action = req.pathname.slice(ADVISER_ROUTE_PREFIX.length)
  if (action === 'list') return handleAdviserList(deps, req, readBodyParent(req))
  if (action === 'create') return handleAdviserCreate(deps, req, ip)
  if (action === 'deliver') return handleAdviserDeliver(deps, req, ip)
  if (action === 'model/read') return handleAdviserModelRead(deps, req)
  if (action === 'model') return handleAdviserModelSet(deps, req, ip)
  return errorReply(404, 'not found')
}

// ── 参谋面板(2026-11-24)────────────────────────────────────────────
// 五条端点,全部要求登录 + 父会话归属本人(跨租户一律 404 不泄漏存在性):
//   POST /access/api/adviser/list       {parent}
//   POST /access/api/adviser/create     {parent, seed}
//   POST /access/api/adviser/deliver    {parent, text, delivery:'inject'|'followup'}
//   POST /access/api/adviser/model/read {parent, child}                    ← 2026-11-25
//   POST /access/api/adviser/model      {parent, child, provider, model, reasoningEffort?}
// 归属判定 = store.sessionOwner(子代理父链回退已内置,参谋会话也判到它的父会话)。
// 五端点都用 POST + JSON body:createNodeHandler 的 pathname 已剥掉 query
// (new URL(...).pathname),GET 读不到 parent;POST 顺带吃到同源闸(CSRF)与全局限速。
// no-store:列表含实时 activity、模型读面含实时选择,缓存会让面板显示过期状态。

/** 参谋端点须登录+归属本人;越权/不存在统一 404(不泄漏会话是否存在)。 */
function authorizeAdviser(deps: AccessDeps, req: AccessRequest, parent: string):
  | { readonly ok: true; readonly face: AdviserFace; readonly user: UserRow }
  | { readonly ok: false; readonly reply: AccessReply } {
  const user = requireUser(deps, req)
  if (user === undefined) return { ok: false, reply: unauthorizedReply(deps, req) }
  if (parent === '') return { ok: false, reply: errorReply(400, '参数不合法：缺少主会话 id') }
  const owner = deps.store.sessionOwner(parent)
  if (owner !== user.id) return { ok: false, reply: errorReply(404, '主会话不存在或不属于你') }
  const face = deps.adviser?.()
  if (face === undefined) return { ok: false, reply: errorReply(503, '参谋内核未就绪') }
  return { ok: true, face, user }
}

/** 从 JSON body 取 parent(三条端点同形)。 */
function readBodyParent(req: AccessRequest): string {
  const body = parseJsonBody(req.body)
  return typeof body?.parent === 'string' ? body.parent : ''
}

function handleAdviserList(deps: AccessDeps, req: AccessRequest, parent: string): Promise<AccessReply> {
  const authorized = authorizeAdviser(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  return runAdviser(authorized.face.list(parent), rows =>
    jsonResponse(200, { ok: true, advisers: rows }, [['cache-control', 'no-store']]))
}

function handleAdviserCreate(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const seed = typeof body?.seed === 'string' ? body.seed : ''
  const authorized = authorizeAdviser(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (seed.trim() === '') return Promise.resolve(errorReply(400, '参数不合法：缺少开场内容'))
  const { face, user } = authorized
  return runAdviser(face.create(parent, seed), (result) => {
    deps.audit({
      kind: 'access.adviser.create', account: user.account, ip, ok: result.ok,
      detail: { parent, ...result.ok ? { sessionId: result.sessionId } : { code: result.code } },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, sessionId: result.sessionId, messageId: result.messageId })
  })
}

function handleAdviserDeliver(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const text = typeof body?.text === 'string' ? body.text : ''
  const delivery = body?.delivery === 'inject' || body?.delivery === 'followup' ? body.delivery : ''
  const authorized = authorizeAdviser(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (delivery === '') return Promise.resolve(errorReply(400, '参数不合法：delivery 只能是 inject 或 followup'))
  if (text.trim() === '') return Promise.resolve(errorReply(400, '参数不合法：投递内容不能为空'))
  const { face, user } = authorized
  return runAdviser(face.deliver(parent, text, delivery), (result) => {
    deps.audit({
      kind: 'access.adviser.deliver', account: user.account, ip, ok: result.ok,
      detail: { parent, delivery, ...result.ok ? {} : { code: result.code } },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, delivery: result.delivery, sessionId: result.sessionId })
  })
}

/**
 * 读参谋模型(2026-11-25):只读面,不出审计(与 list 同口径)。
 * 服务面缺席 503;子父关系不符由服务面回 forbidden → 404。
 */
function handleAdviserModelRead(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const authorized = authorizeAdviser(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '') return Promise.resolve(errorReply(400, '参数不合法：缺少参谋会话 id'))
  return runAdviser(authorized.face.model(parent, child), (result) => {
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, selection: result.selection ?? null }, [['cache-control', 'no-store']])
  })
}

/**
 * 切参谋模型(2026-11-25):写面出审计(只记路由,不记请求正文以外的东西)。
 * 成功回服务面确认后的选择(标准化过的 provider/model/effort)。
 */
function handleAdviserModelSet(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const reasoningEffort = typeof body?.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
  const authorized = authorizeAdviser(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '' || provider === '' || model === '') {
    return Promise.resolve(errorReply(400, '参数不合法：缺少参谋会话或模型'))
  }
  const selection: AdviserModelChoice = {
    provider, model, ...reasoningEffort === '' ? {} : { reasoningEffort },
  }
  const { face, user } = authorized
  return runAdviser(face.model(parent, child, selection), (result) => {
    deps.audit({
      kind: 'access.adviser.model', account: user.account, ip, ok: result.ok,
      detail: {
        parent, child, provider, model,
        ...reasoningEffort === '' ? {} : { reasoningEffort },
        ...result.ok ? {} : { code: result.code },
      },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, selection: result.selection ?? selection })
  })
}

/**
 * 共读面板异步入口(2026-12-23):三条端点全部异步(服务面本身是 Promise)。
 * 鉴权与 adviser 同口径:登录 + 父会话归属本人;越权/不存在统一 404(不泄漏存在性);
 * 服务面缺席 503(fail-closed)。no-store:修改开关是实时状态。
 *   POST /access/api/reader/open   {parent, path}
 *   POST /access/api/reader/status {parent, child}
 *   POST /access/api/reader/modify {parent, child, modify}
 * @param deps - access 依赖面。
 * @param req - 已解析请求。
 * @returns 应答(永不 reject;内部异常收口为 503)。
 */
export async function handleReaderRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return errorReply(405, 'method not allowed')
  if (!isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) return errorReply(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')
  const action = req.pathname.slice(READER_ROUTE_PREFIX.length)
  if (action === 'open') return handleReaderOpen(deps, req, ip)
  if (action === 'status') return handleReaderStatus(deps, req)
  if (action === 'modify') return handleReaderModify(deps, req, ip)
  if (action === 'model/read') return handleReaderModelRead(deps, req)
  if (action === 'model') return handleReaderModelSet(deps, req, ip)
  if (action === 'backups') return handleReaderBackups(deps, req)
  if (action === 'restore') return handleReaderRestore(deps, req, ip)
  return errorReply(404, 'not found')
}

/** 共读端点须登录+父会话归属本人;越权/不存在统一 404。 */
function authorizeReader(deps: AccessDeps, req: AccessRequest, parent: string):
  | { readonly ok: true; readonly face: ReaderFace; readonly user: UserRow }
  | { readonly ok: false; readonly reply: AccessReply } {
  const user = requireUser(deps, req)
  if (user === undefined) return { ok: false, reply: unauthorizedReply(deps, req) }
  if (parent === '') return { ok: false, reply: errorReply(400, '参数不合法：缺少主会话 id') }
  const owner = deps.store.sessionOwner(parent)
  if (owner !== user.id) return { ok: false, reply: errorReply(404, '主会话不存在或不属于你') }
  const face = deps.reader?.()
  if (face === undefined) return { ok: false, reply: errorReply(503, '共读服务未就绪') }
  return { ok: true, face, user }
}

function handleReaderOpen(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const path = typeof body?.path === 'string' ? body.path : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (path.trim() === '') return Promise.resolve(errorReply(400, '参数不合法：缺少文件路径'))
  const { face, user } = authorized
  return runAdviser(face.open(parent, path), (result) => {
    deps.audit({
      kind: 'access.reader.open', account: user.account, ip, ok: result.ok,
      detail: { parent, path, ...result.ok ? { sessionId: result.sessionId } : { code: result.code } },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, {
      ok: true,
      sessionId: result.sessionId,
      modify: result.modify,
      ...typeof result.workspaceRoot === 'string' && result.workspaceRoot !== '' ? { workspaceRoot: result.workspaceRoot } : {},
    }, [['cache-control', 'no-store']])
  })
}

function handleReaderStatus(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '') return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话 id'))
  return runAdviser(authorized.face.status(parent, child), (result) => {
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, modify: result.modify }, [['cache-control', 'no-store']])
  })
}

function handleReaderModify(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  if (typeof body?.modify !== 'boolean') return Promise.resolve(errorReply(400, '参数不合法：modify 只能是 true 或 false'))
  const modify = body.modify
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '') return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话 id'))
  const { face, user } = authorized
  return runAdviser(face.setModify(parent, child, modify), (result) => {
    deps.audit({
      kind: 'access.reader.modify', account: user.account, ip, ok: result.ok,
      detail: { parent, child, modify, ...result.ok ? {} : { code: result.code } },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, modify: result.modify }, [['cache-control', 'no-store']])
  })
}

/** 读共读模型(只读面,不出审计;子父关系由服务面校验)。 */
function handleReaderModelRead(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '') return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话 id'))
  return runAdviser(authorized.face.model(parent, child), (result) => {
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, selection: result.selection ?? null }, [['cache-control', 'no-store']])
  })
}

/** 切换共读模型(写面出审计)。 */
function handleReaderModelSet(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const reasoningEffort = typeof body?.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '' || provider === '' || model === '') {
    return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话或模型'))
  }
  const selection: ReaderModelChoice = { provider, model, ...reasoningEffort === '' ? {} : { reasoningEffort } }
  const { face, user } = authorized
  return runAdviser(face.model(parent, child, selection), (result) => {
    deps.audit({
      kind: 'access.reader.model', account: user.account, ip, ok: result.ok,
      detail: {
        parent, child, provider, model,
        ...reasoningEffort === '' ? {} : { reasoningEffort },
        ...result.ok ? {} : { code: result.code },
      },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, selection: result.selection ?? selection })
  })
}

/** 自动备份列表(只读面,不出审计)。 */
function handleReaderBackups(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '') return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话 id'))
  return runAdviser(authorized.face.backups(parent, child), (result) => {
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, backups: result.backups }, [['cache-control', 'no-store']])
  })
}

/** 恢复自动备份(写面出审计)。 */
function handleReaderRestore(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const body = parseJsonBody(req.body)
  const parent = typeof body?.parent === 'string' ? body.parent : ''
  const child = typeof body?.child === 'string' ? body.child : ''
  const backupId = typeof body?.backupId === 'string' ? body.backupId : ''
  const authorized = authorizeReader(deps, req, parent)
  if (!authorized.ok) return Promise.resolve(authorized.reply)
  if (child === '' || backupId === '') return Promise.resolve(errorReply(400, '参数不合法：缺少共读会话或备份编号'))
  const { face, user } = authorized
  return runAdviser(face.restore(parent, child, backupId), (result) => {
    deps.audit({
      kind: 'access.reader.restore', account: user.account, ip, ok: result.ok,
      detail: { parent, child, backupId, ...result.ok ? { fileName: result.fileName } : { code: result.code } },
    })
    if (!result.ok) return adviserFailureReply(result.code, result.message)
    return jsonResponse(200, { ok: true, fileName: result.fileName })
  })
}

/**
 * 评测端点(2026-11-25,56 号 P0/P1):
 * - `POST …/snapshot {session}`:当前会话确定性快照(含裁判区);
 * - `POST …/evaluate {session, scope?, turn?}`:手动触发裁判(「立即评测」);
 * - `POST …/settings`:设置分区读面(配置 + 指标目录 + 模型目录,任何登录用户可读);
 * - `POST …/config/save {config}`:保存裁判配置(**仅管理员**;全局配置影响所有用户)。
 *
 * 权限与 adviser 同口径——登录 + 会话归属本人;越权/不存在统一 404(不泄漏存在性);
 * 服务面缺席 503(fail-closed)。no-store:载荷含实时数字与生成时刻,缓存会让面板
 * 对着过期结果。评测是显式动作与只读面,不改变会话内容。
 */
export async function handleSessionEvalRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return errorReply(405, 'method not allowed')
  if (!isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) return errorReply(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')
  const action = req.pathname.slice(SESSION_EVAL_ROUTE_PREFIX.length)
  const knownActions = [
    'snapshot', 'evaluate', 'settings', 'config/save', 'metrics/save', 'metrics/parse', 'labels/save', 'trial',
    'overview',
  ]
  if (!knownActions.includes(action)) {
    return errorReply(404, 'not found')
  }
  const body = parseJsonBody(req.body)
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const face = deps.sessionEval?.()
  if (face === undefined) return errorReply(503, '评测内核未就绪')

  // 设置读面:不绑会话(裁判配置是部署级、只读给非管理员;业务指标层按账号)。
  if (action === 'settings') {
    try {
      const settings = await face.settings(user.account)
      return jsonResponse(200, { ok: true, settings, admin: user.role === 'admin' }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 评测总览:只聚合**当前账号名下**的会话(登记册过滤;不自行枚举租户数据)。
  if (action === 'overview') {
    try {
      const result = await face.overview(deps.store.sessionIdsOwned(user.id)) as {
        readonly ok?: unknown
        readonly overview?: unknown
        readonly error?: unknown
      }
      if (result.ok !== true) {
        return errorReply(503, typeof result.error === 'string' ? result.error : '总览读取失败')
      }
      return jsonResponse(200, { ok: true, overview: result.overview ?? null }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 业务指标保存:只写**当前账号自己的**覆盖层(账号来自会话身份,不从 body 收)。
  if (action === 'metrics/save') {
    const baseVersion = body?.baseVersion
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
      return errorReply(400, '参数不合法：baseVersion 必须是非负整数')
    }
    try {
      const result = await face.saveBusinessMetric(user.account, body?.metric, baseVersion) as {
        readonly ok?: unknown
        readonly code?: unknown
        readonly error?: unknown
        readonly version?: unknown
        readonly metric?: unknown
        readonly yaml?: unknown
      }
      if (result.ok !== true) {
        const code = typeof result.code === 'string' ? result.code : 'invalid'
        const message = typeof result.error === 'string' ? result.error : '业务指标保存失败'
        deps.audit({ kind: 'access.session-eval.metrics', account: user.account, ip, ok: false, detail: { code } })
        // 版本冲突 = 409(前端刷新后重试);校验失败 = 400;存储失败 = 503。
        return errorReply(code === 'conflict' ? 409 : code === 'io' ? 503 : 400, message)
      }
      deps.audit({ kind: 'access.session-eval.metrics', account: user.account, ip, ok: true, detail: { version: result.version ?? 0 } })
      return jsonResponse(200, {
        ok: true,
        version: result.version ?? 0,
        metric: result.metric ?? null,
        yaml: result.yaml ?? '',
      }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 业务指标 YAML 导入解析:登录即可用(纯解析不落盘,结果只回给当前用户)。
  if (action === 'metrics/parse') {
    const text = body?.text
    if (typeof text !== 'string') return errorReply(400, '参数不合法：text 必须是字符串')
    if (text.length > 200_000) return errorReply(400, '参数不合法：text 超过 200000 字符上限')
    try {
      const result = await face.parseBusinessMetrics(text) as {
        readonly ok?: unknown
        readonly error?: unknown
        readonly version?: unknown
        readonly updatedAt?: unknown
        readonly updatedBy?: unknown
        readonly metrics?: unknown
      }
      if (result.ok !== true) {
        const message = typeof result.error === 'string' ? result.error : 'YAML 解析失败'
        deps.audit({ kind: 'access.session-eval.parse', account: user.account, ip, ok: false })
        return errorReply(400, message)
      }
      deps.audit({ kind: 'access.session-eval.parse', account: user.account, ip, ok: true, detail: { version: result.version ?? 0 } })
      return jsonResponse(200, {
        ok: true,
        version: result.version ?? 0,
        updatedAt: result.updatedAt ?? '',
        updatedBy: result.updatedBy ?? '',
        metrics: Array.isArray(result.metrics) ? result.metrics : [],
      }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 配置保存:仅管理员(全局模型/预算会影响所有用户的评测口径)。
  if (action === 'config/save') {
    if (user.role !== 'admin') return errorReply(403, '评测配置仅管理员可修改')
    const config = body?.config
    try {
      const result = await face.saveConfig(config) as { readonly ok?: unknown; readonly error?: unknown; readonly config?: unknown }
      if (result.ok !== true) {
        const message = typeof result.error === 'string' ? result.error : '配置保存失败'
        deps.audit({ kind: 'access.session-eval.config', account: user.account, ip, ok: false, detail: { error: message } })
        return errorReply(400, message)
      }
      deps.audit({
        kind: 'access.session-eval.config', account: user.account, ip, ok: true,
        detail: { route: (result.config as { route?: unknown } | undefined)?.route ?? null },
      })
      return jsonResponse(200, { ok: true, config: result.config }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 会话级动作:snapshot / evaluate —— 登录 + 归属校验。
  const session = typeof body?.session === 'string' ? body.session.trim() : ''
  if (session === '') return errorReply(400, '参数不合法：缺少会话 id')
  const owner = deps.store.sessionOwner(session)
  if (owner !== user.id) return errorReply(404, '会话不存在或不属于你')

  // 人工复核:标注人只认登录身份;评分存在性/可复核性由服务面判。
  if (action === 'labels/save') {
    const metric = typeof body?.metric === 'string' ? body.metric.trim() : ''
    if (metric === '' || typeof body?.agrees !== 'boolean') {
      return errorReply(400, '参数不合法：metric 与 agrees 必填')
    }
    if (body.turn !== undefined && (typeof body.turn !== 'number' || !Number.isInteger(body.turn) || body.turn < 1)) {
      return errorReply(400, '参数不合法：turn 必须是正整数')
    }
    try {
      const result = await face.label(session, {
        metric,
        agrees: body.agrees,
        ...typeof body.turn === 'number' ? { turn: body.turn } : {},
      }, user.account) as { readonly ok?: unknown; readonly code?: unknown; readonly error?: unknown; readonly label?: unknown }
      if (result.ok !== true) {
        const code = typeof result.code === 'string' ? result.code : 'invalid'
        const message = typeof result.error === 'string' ? result.error : '人工复核保存失败'
        deps.audit({ kind: 'access.session-eval.label', account: user.account, ip, ok: false, detail: { session, metric, code } })
        return errorReply(code === 'not_found' ? 409 : code === 'io' ? 503 : 400, message)
      }
      deps.audit({ kind: 'access.session-eval.label', account: user.account, ip, ok: true, detail: { session, metric, agrees: body.agrees } })
      return jsonResponse(200, { ok: true, label: result.label ?? null }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  // 单指标试跑:一条指标走真实模型,原始输出原样回给面板(不落评分行)。
  if (action === 'trial') {
    const metric = typeof body?.metric === 'string' ? body.metric.trim() : ''
    if (metric === '') return errorReply(400, '参数不合法：缺少指标键')
    if (body?.turn !== undefined && (typeof body.turn !== 'number' || !Number.isInteger(body.turn) || body.turn < 1)) {
      return errorReply(400, '参数不合法：turn 必须是正整数')
    }
    try {
      const reply = await face.trial(session, metric, typeof body?.turn === 'number' ? body.turn : undefined, user.account) as {
        readonly ok?: unknown
        readonly trial?: unknown
        readonly code?: unknown
        readonly error?: unknown
      }
      if (reply.ok !== true) {
        const code = typeof reply.code === 'string' ? reply.code : 'invalid'
        const message = typeof reply.error === 'string' ? reply.error : '试跑被拒绝'
        deps.audit({ kind: 'access.session-eval.trial', account: user.account, ip, ok: false, detail: { session, metric, code } })
        const status = code === 'budget' ? 429 : code === 'not_loaded' || code === 'not_found' ? 404 : code === 'io' ? 503 : 400
        return errorReply(status, message)
      }
      deps.audit({ kind: 'access.session-eval.trial', account: user.account, ip, ok: true, detail: { session, metric } })
      return jsonResponse(200, { ok: true, trial: reply.trial ?? null }, [['cache-control', 'no-store']])
    } catch {
      return errorReply(503, '评测服务异常')
    }
  }

  if (action === 'snapshot') {
    try {
      const snapshot = await face.snapshot(session)
      return jsonResponse(200, { ok: true, snapshot }, [['cache-control', 'no-store']])
    } catch {
      // 服务面内部异常不把堆栈递给浏览器(与 adviser 的 runAdviser 同口径)。
      return errorReply(503, '评测服务异常')
    }
  }

  // evaluate:scope/turn 只做形状校验,业务含义由服务面判(不合法给中文原因)。
  const scope = body?.scope === 'all' || body?.scope === 'outcome' || body?.scope === 'process' ? body.scope : undefined
  if (body?.scope !== undefined && scope === undefined) {
    return errorReply(400, '参数不合法：scope 只能是 all / outcome / process')
  }
  if (body?.turn !== undefined && (typeof body.turn !== 'number' || !Number.isInteger(body.turn) || body.turn < 1)) {
    return errorReply(400, '参数不合法：turn 必须是正整数')
  }
  try {
    const reply = await face.evaluate(session, {
      ...scope === undefined ? {} : { scope },
      ...typeof body?.turn === 'number' ? { turn: body.turn } : {},
      account: user.account,
    }) as {
      readonly ok?: unknown
      readonly accepted?: unknown
      readonly pending?: unknown
      readonly skipped?: unknown
      readonly code?: unknown
      readonly message?: unknown
    }
    if (reply.ok !== true) {
      const code = typeof reply.code === 'string' ? reply.code : 'invalid'
      const message = typeof reply.message === 'string' ? reply.message : '评测请求被拒绝'
      // 预算用尽 = 临时配额(429);在途冲突 = 409;其余为业务拒绝(400)。
      const status = code === 'budget' ? 429 : code === 'busy' ? 409 : 400
      return errorReply(status, message)
    }
    deps.audit({
      kind: 'access.session-eval.evaluate', account: user.account, ip, ok: true,
      detail: { session, accepted: reply.accepted ?? 0 },
    })
    return jsonResponse(200, {
      ok: true,
      accepted: reply.accepted ?? 0,
      pending: reply.pending ?? 0,
      skipped: reply.skipped ?? [],
    }, [['cache-control', 'no-store']])
  } catch {
    return errorReply(503, '评测服务异常')
  }
}

/** adviser 失败码 → HTTP(与既有端点同口径:404 不泄漏存在性、503 内核缺席、400 参数)。 */
function adviserFailureReply(code: string, message: string): AccessReply {
  switch (code) {
    case 'forbidden':
    case 'parent-missing':
      return errorReply(404, message)
    case 'limit':
    case 'invalid':
      return errorReply(400, message)
    case 'preset-missing':
    case 'unavailable':
      return errorReply(503, message)
    default:
      return errorReply(500, message)
  }
}

/**
 * 统一把异步服务调用转成 reply,并收口异常:
 * 服务面理论上不抛(内部已映射失败码),但端口层可能有竞态异常——
 * 一律 503 + 不泄漏内部堆栈。
 *
 * 调用点只有 adviser 三条:参谋面走 handleAdviserRequest 独立异步入口后,
 * `handleAccessRequest` 保持同步契约(`AccessReply`),既有 20+ 测试的用法不变。
 */
async function runAdviser<Value>(
  pending: Promise<Value>,
  toReply: (value: Value) => AccessReply,
): Promise<AccessReply> {
  try {
    return toReply(await pending)
  } catch {
    return errorReply(503, '参谋内核暂无响应，请稍后重试')
  }
}

/**
 * companion 浏览器执行面:当前用户的设备视图(不含他人令牌)。
 * 顶层 `token`/`createdAt` 恒为**当前选中的执行设备**(未添加设备=null)——保持
 * `link-opening.ts` 等既有消费方零改动。
 */
function handleCompanionView(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const devices = companionDevicesOf(deps.dataDir, user.id)
  const selected = selectedCompanionDevice(deps.dataDir, user.id)
  return jsonResponse(200, {
    token: selected?.token ?? null,
    createdAt: selected?.createdAt ?? null,
    guideUrl: companionGuideUrl(deps.relayPublicWsUrl),
    devices: devices.map(device => ({
      id: device.id,
      name: device.name,
      token: device.token,
      createdAt: device.createdAt,
      selected: device.id === selected?.id,
    })),
  })
}

// ── 工具审批桥(web 可见面,2026-11-13)────────────────────────────────
// GET tool-pending:本人待决审批(web 前端轮询);POST tool-decide:本人裁决。
// 归属校验在 bridge.decide/listFor 内(跨用户不可见不可决);审计在桥内出。

function handleToolApprovalsPending(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  return jsonResponse(200, { items: deps.approvalBridge?.listFor(user.id) ?? [] })
}

function handleToolApprovalDecide(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const body = parseJsonBody(req.body) as { id?: unknown; allow?: unknown } | undefined
  const id = typeof body?.id === 'string' ? body.id : ''
  if (id === '' || typeof body?.allow !== 'boolean') return errorReply(400, '参数不合法')
  const decided = deps.approvalBridge?.decide(id, user.id, body.allow) ?? false
  if (!decided) return errorReply(404, '审批不存在、已收场或不属于你')
  return jsonResponse(200, { ok: true })
}

// ── 提问桥(web 可见面,2026-11-17)────────────────────────────────────
// GET questions/pending:本人待答提问(web 前端轮询);POST questions/answer:
// 本人提交答案批或整卡跳过。归属校验在桥内(跨用户不可见不可答);审计在桥内出。

function handleQuestionsPending(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  return jsonResponse(200, { items: deps.questionBridge?.listFor(user.id) ?? [] })
}

function handleQuestionAnswer(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const body = parseJsonBody(req.body) as { id?: unknown; answers?: unknown; skip?: unknown } | undefined
  const id = typeof body?.id === 'string' ? body.id : ''
  if (id === '') return errorReply(400, '参数不合法')
  const bridge = deps.questionBridge
  if (bridge === undefined) return errorReply(404, '提问不存在、已结束或不属于你')
  const result = bridge.answer(id, user.id, {
    answers: body?.answers,
    ...(body?.skip === true ? { skip: true } : {}),
  })
  if (!result.ok) return errorReply(result.status, result.reason)
  return jsonResponse(200, { ok: true })
}

// ── 任务设置分区(2026-11-19 会话级 super 标记 + 任务设置分区)──────────────
// 数据面归 tasks(ctx.tasks.settingsFace,经 deps 注入的反射解析器现读);路由面独占
// 归 access(铁律 T2)。save 的 CAS/版本/policyChanged 语义全在 tasks saveSettingsBlock,
// 本层只做身份、参数与 HTTP 映射(conflict→409、invalid→400、内核缺席→503)。
// no-store:设置视图含实时修订与计数,缓存即误判 CAS 基准(AGENTS 交互纪律)。

/** 任务设置分区异步路由前缀(plugin.ts createNodeHandler 分流;唯一事实源)。 */
export const TASKS_SETTINGS_ROUTE_PREFIX = '/access/api/tasks/'

/** tasks 设置块白名单(pause + 固定六块 + 来源实例块;与 tasks SettingsSave 同域)。 */
const TASKS_SETTINGS_BLOCK = /^(?:pause|policy|eval|executor|budget|gates|source:[a-z][a-z0-9-]*)$/u

type TasksRouteAction = 'roles' | 'read' | 'save'

interface TasksRealmFailureInfo {
  readonly code: 'invalid-realm' | 'unknown-account' | 'not-loaded' | 'directory-unavailable' | 'runtime-error' | 'realm-error'
  readonly realm: string | undefined
  readonly reason: string
}

/** 查询串里声明的 realm(缺省返回 undefined;有值就由调用方与登录账号比对)。 */
function queryRealmOf(req: AccessRequest): unknown {
  const params = new URLSearchParams(req.query ?? '')
  return params.has('realm') ? params.get('realm') : undefined
}

/** 设置面自身声明的固定 realm 与登录账号不符 → 拒绝(多账号面声明 '*' 由参数放行)。 */
function faceRealmMismatch(face: TasksSettingsFace, account: string): boolean {
  const realm = face.realm
  return typeof realm === 'string' && realm !== '' && realm !== '*' && realm !== account
}

/** 把任意请求里携带的 realm 值收敛成可安全记录的形式(不把对象/超长串写进审计)。 */
function displayRealm(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value.length > 64 ? `${value.slice(0, 64)}…` : value
  return `(${typeof value})`
}

/**
 * 识别 tasks 内核 realm 上下文 fail-closed 拒绝(不 import tasks,用结构化 code/name 或
 * 既有中文消息兜底)。返回 undefined 表示非 realm 失败,调用方应按未知异常上抛(500 可观测)。
 */
function classifyTasksFailure(error: unknown): TasksRealmFailureInfo | undefined {
  if (!(error instanceof Error)) return undefined
  const shaped = error as Error & { readonly code?: unknown; readonly realm?: unknown; readonly name?: string }
  const realm = typeof shaped.realm === 'string' ? shaped.realm : undefined
  if (shaped.code === 'invalid-realm' || shaped.code === 'unknown-account'
    || shaped.code === 'not-loaded' || shaped.code === 'directory-unavailable') {
    return { code: shaped.code, realm, reason: shaped.message }
  }
  if (shaped.name === 'AccountRuntimeError') {
    return { code: 'runtime-error', realm, reason: shaped.message }
  }
  if (/realm|跨账号|未装载|未登记/.test(shaped.message)) {
    return { code: 'realm-error', realm, reason: shaped.message }
  }
  return undefined
}

/**
 * 503 文案按失败类型区分(账号未开通 / 内核未就绪),绝不回显内部原因或他账号信息。
 * `directory-unavailable`(账号目录读取失败)归「内核未就绪」,不能误报「账号未开通」。
 */
function realmFailureMessage(info: TasksRealmFailureInfo): string {
  return info.code === 'unknown-account' || info.code === 'invalid-realm'
    ? '账号未开通任务内核'
    : '任务内核未就绪'
}

function recordTasksRealmFailure(
  deps: AccessDeps, user: UserRow, ip: string, action: TasksRouteAction, info: TasksRealmFailureInfo,
): AccessReply {
  const realm = info.realm ?? user.account
  // 结构化日志 + 审计:排障需要账号/realm/原因;响应只给通用文案(不泄漏内部细节)。
  console.error('[eterna-access] tasks route realm failure', JSON.stringify({
    account: user.account, realm, reason: info.reason, code: info.code, action,
  }))
  deps.audit({
    kind: 'access.tasks.realm', account: user.account, ip, ok: false,
    detail: { action, code: info.code, realm, reason: info.reason },
  })
  return errorReply(503, realmFailureMessage(info))
}

/** 跨账号/跨 realm 参数访问 → 403 + 日志 + 审计(响应不透露目标账号状态)。 */
function denyTasksCrossAccount(
  deps: AccessDeps, user: UserRow, ip: string, action: TasksRouteAction,
  source: 'query' | 'body' | 'face', requestedRealm: unknown,
): AccessReply {
  const requested = displayRealm(requestedRealm)
  console.error('[eterna-access] tasks route cross-account denied', JSON.stringify({
    account: user.account, realm: requested, reason: 'cross-account', source, action,
  }))
  deps.audit({
    kind: 'access.tasks.denied', account: user.account, ip, ok: false,
    detail: { action, reason: 'cross-account', source, requestedRealm: requested },
  })
  return errorReply(403, '无权访问其他账号的任务设置')
}

/** 执行 realm 范围内的操作:先 await 冷账号 ensure,再调用同步读/写面;realm 失败统一映射。 */
async function runTasksRealmOp(
  deps: AccessDeps, user: UserRow, ip: string, action: TasksRouteAction,
  face: TasksSettingsFace, op: () => AccessReply,
): Promise<AccessReply> {
  try {
    if (typeof face.ensure === 'function') await face.ensure(user.account)
    return op()
  } catch (error) {
    const info = classifyTasksFailure(error)
    if (info === undefined) throw error
    return recordTasksRealmFailure(deps, user, ip, action, info)
  }
}

/** 角色面(登录即可):会话头徽标判定主控/执行;只回 id 与标题,不含设置内容。 */
async function handleTasksSessionRoles(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const queryRealm = queryRealmOf(req)
  if (queryRealm !== undefined && queryRealm !== user.account) {
    return denyTasksCrossAccount(deps, user, ip, 'roles', 'query', queryRealm)
  }
  const face = deps.tasksSettings?.()
  if (face === undefined) return errorReply(503, '任务内核未就绪')
  if (faceRealmMismatch(face, user.account)) {
    return denyTasksCrossAccount(deps, user, ip, 'roles', 'face', face.realm)
  }
  return runTasksRealmOp(deps, user, ip, 'roles', face, () => {
    const roles: TasksSessionRolesView = face.roles(user.account)
    return jsonResponse(200, { ok: true, ...roles }, [['cache-control', 'no-store']])
  })
}

/** 设置视图(admin;设置分区「任务与超级智能体」读面)。 */
async function handleTasksSettingsView(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  if (user.role !== 'admin') return errorReply(403, '需要管理员权限')
  const queryRealm = queryRealmOf(req)
  if (queryRealm !== undefined && queryRealm !== user.account) {
    return denyTasksCrossAccount(deps, user, ip, 'read', 'query', queryRealm)
  }
  const face = deps.tasksSettings?.()
  if (face === undefined) return errorReply(503, '任务内核未就绪')
  if (faceRealmMismatch(face, user.account)) {
    return denyTasksCrossAccount(deps, user, ip, 'read', 'face', face.realm)
  }
  return runTasksRealmOp(deps, user, ip, 'read', face, () => {
    const view: TasksSettingsView = face.read(user.account)
    return jsonResponse(200, { ok: true, ...view }, [['cache-control', 'no-store']])
  })
}

/** 分块保存(admin):参数 → face.save → 409/400 映射;审计只记块与结果(不记设置值)。 */
async function handleTasksSettingsSave(deps: AccessDeps, req: AccessRequest, ip: string): Promise<AccessReply> {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  if (user.role !== 'admin') return errorReply(403, '需要管理员权限')
  const queryRealm = queryRealmOf(req)
  if (queryRealm !== undefined && queryRealm !== user.account) {
    return denyTasksCrossAccount(deps, user, ip, 'save', 'query', queryRealm)
  }
  const body = parseJsonBody(req.body)
  if (body === undefined) return errorReply(400, '参数不合法：block/revision/value 缺一不可')
  if (Object.prototype.hasOwnProperty.call(body, 'realm') && body.realm !== user.account) {
    return denyTasksCrossAccount(deps, user, ip, 'save', 'body', body.realm)
  }
  const block = typeof body.block === 'string' ? body.block : ''
  const revisionValue = body.revision
  const revision = typeof revisionValue === 'number' && Number.isInteger(revisionValue) ? revisionValue : -1
  if (block === '' || !TASKS_SETTINGS_BLOCK.test(block) || revision < 0 || !('value' in body)) {
    return errorReply(400, '参数不合法：block/revision/value 缺一不可')
  }
  const face = deps.tasksSettings?.()
  if (face === undefined) return errorReply(503, '任务内核未就绪')
  if (faceRealmMismatch(face, user.account)) {
    return denyTasksCrossAccount(deps, user, ip, 'save', 'face', face.realm)
  }
  return runTasksRealmOp(deps, user, ip, 'save', face, () => {
    const result: TasksSettingsSaveResult = face.save(block, body.value, revision, user.account)
    if (!result.ok) {
      deps.audit({ kind: 'access.tasks.settings', account: user.account, ip, ok: false, detail: { block, code: result.code } })
      return errorReply(result.code === 'conflict' ? 409 : 400, result.message)
    }
    deps.audit({ kind: 'access.tasks.settings', account: user.account, ip, ok: true,
      detail: { block, saved: result.saved, changed: result.changed } })
    return jsonResponse(200, {
      ok: true,
      saved: result.saved,
      changed: result.changed,
      revision: result.revision,
      policyVersion: result.policyVersion,
      settings: result.settings,
    }, [['cache-control', 'no-store']])
  })
}

/**
 * 任务设置异步路由入口(createNodeHandler 按前缀分流):同源/限速闸与同步入口同口径,
 * 冷账号经 face.ensure await 后读写(不再把「预热中/新开通」永久挡成 503);未知/非法
 * realm 仍由 tasks 面 fail-closed 映射 503。
 */
export async function handleTasksSettingsRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  const mutating = method === 'POST' || method === 'DELETE'
  if (mutating && !isSameOrigin(req.origin, req.host, deps.session.secure, deps.publicOrigin)) {
    return errorReply(403, '跨源请求被拒绝')
  }
  if (mutating && !deps.globalWindow.hit(ip)) return errorReply(429, '请求过于频繁，请稍后再试')
  if (req.pathname === '/access/api/tasks/session-roles' && method === 'GET') {
    return handleTasksSessionRoles(deps, req, ip)
  }
  if (req.pathname === '/access/api/tasks/settings' && method === 'GET') {
    return handleTasksSettingsView(deps, req, ip)
  }
  if (req.pathname === '/access/api/tasks/settings' && method === 'POST') {
    return handleTasksSettingsSave(deps, req, ip)
  }
  return errorReply(404, 'not found')
}

const RELEASE_ASSET_PREFIX = '/access/api/release-notes/asset/'

/**
 * 当前版发布说明(55 号 §4.2)。`current` 直接带 `announce`——rc/热修清单
 * (`announce:false`)照常可读可回看,只是客户端不弹(§5.4 规则三)。
 * `?version=<v>` 供设置分区回看历史版;非法版本按 404,不落到「最新」。
 */
function handleReleaseNotesView(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const catalog = deps.releaseNotes
  if (catalog === undefined) return errorReply(404, 'not found')
  const requested = new URLSearchParams(req.query ?? '').get('version')
  const version = requested ?? catalog.currentVersion ?? catalog.latestVersion
  if (version !== undefined && requested !== null && catalog.manifestOf(version) === undefined) {
    return errorReply(404, '版本不存在')
  }
  const manifest = version === undefined ? undefined : catalog.manifestOf(version)
  const seen = deps.store.releaseNotesSeen(user.id)
  return jsonResponse(200, {
    latest: catalog.latestVersion ?? null,
    version: version ?? null,
    current: manifest ?? null,
    seen: version !== undefined && seen.has(version),
    history: catalog.summaries().map(summary => ({
      version: summary.version,
      releasedAt: summary.releasedAt,
      theme: summary.theme,
      announce: summary.announce,
      seen: seen.has(summary.version),
    })),
  }, [['cache-control', 'no-store']])
}

/** 记已读(幂等;任何关闭路径都调一次,55 号 D2)。 */
function handleReleaseNotesSeen(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const catalog = deps.releaseNotes
  if (catalog === undefined) return errorReply(404, 'not found')
  const body = parseJsonBody(req.body)
  const version = body?.version
  const via = body?.via
  if (typeof version !== 'string' || catalog.manifestOf(version) === undefined) return errorReply(400, '版本不存在')
  if (!isReleaseSeenVia(via)) return errorReply(400, '关闭原因不合法')
  deps.store.markReleaseNotesSeen(user.id, version, via)
  deps.audit({ kind: 'access.release-notes.seen', account: user.account, ip, detail: { version, via } })
  return { status: 204, headers: [['cache-control', 'no-store']], body: undefined }
}

/**
 * 资产字节流。白名单三层(55 号 §4.2):
 * 版本必须已入目录 → 文件名必须精确命中该版 assets/ 目录 → 扩展名在类型表内。
 * 路径含版本且内容随镜像不可变,故可长缓存。
 */
function handleReleaseNotesAsset(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const catalog = deps.releaseNotes
  if (catalog === undefined) return errorReply(404, 'not found')
  const rest = req.pathname.slice(RELEASE_ASSET_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return errorReply(404, 'not found')
  let version: string
  let file: string
  try {
    version = decodeURIComponent(rest.slice(0, slash))
    file = decodeURIComponent(rest.slice(slash + 1))
  } catch {
    return errorReply(400, '路径不合法')
  }
  if (file.includes('/') || file.includes('\\')) return errorReply(400, '路径不合法')
  const asset = catalog.asset(version, file)
  if (asset === undefined) return errorReply(404, 'not found')
  return {
    status: 200,
    headers: [
      ['content-type', asset.contentType],
      ['content-length', String(asset.bytes.byteLength)],
      ['cache-control', 'public, max-age=31536000, immutable'],
      ['x-content-type-options', 'nosniff'],
    ],
    body: asset.bytes,
  }
}

/** companion 兼容入口:无设备时创建一台,已有设备时轮换当前选中设备令牌。
 *  审计只记动作与设备 id,不记令牌值。 */
function handleCompanionReset(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const device = resetCompanionToken(deps.dataDir, user.id)
  deps.audit({
    kind: 'access.companion.token', account: user.account, ip,
    detail: { action: 'reset', deviceId: device.id },
  })
  return jsonResponse(200, {
    ok: true, token: device.token, createdAt: device.createdAt,
    deviceId: device.id, guideUrl: companionGuideUrl(deps.relayPublicWsUrl),
  })
}

/** 从 body 取设备名(缺省按请求来源猜一台;空串=未命名)。 */
function deviceNameOf(req: AccessRequest): string {
  const name = parseJsonBody(req.body)?.['name']
  return typeof name === 'string' ? name : ''
}

function deviceIdOf(req: AccessRequest): string | undefined {
  const id = parseJsonBody(req.body)?.['deviceId']
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 添加一台设备(每台电脑一条令牌,自动设为当前执行设备);超上限 409。 */
function handleCompanionDeviceCreate(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const device = createCompanionDevice(deps.dataDir, user.id, deviceNameOf(req))
  if (device === undefined) return errorReply(409, `设备数已达上限（${String(COMPANION_MAX_DEVICES)} 台），请先移除不用的设备`)
  deps.audit({
    kind: 'access.companion.device', account: user.account, ip,
    detail: { action: 'create', deviceId: device.id },
  })
  return jsonResponse(200, {
    ok: true, device: { id: device.id, name: device.name, token: device.token, createdAt: device.createdAt },
    guideUrl: companionGuideUrl(deps.relayPublicWsUrl),
  })
}

/** 切换当前执行设备(严格:选定的设备离线即报错,不自动回退)。 */
function handleCompanionDeviceSelect(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const deviceId = deviceIdOf(req)
  if (deviceId === undefined) return errorReply(400, '缺少 deviceId')
  if (!selectCompanionDevice(deps.dataDir, user.id, deviceId)) return errorReply(404, '设备不存在')
  deps.audit({
    kind: 'access.companion.device', account: user.account, ip,
    detail: { action: 'select', deviceId },
  })
  return jsonResponse(200, { ok: true, selected: deviceId })
}

/** 移除设备(令牌即刻失效);删掉选中项时自动改选最后一台。 */
function handleCompanionDeviceRemove(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const deviceId = deviceIdOf(req)
  if (deviceId === undefined) return errorReply(400, '缺少 deviceId')
  if (!removeCompanionDevice(deps.dataDir, user.id, deviceId)) return errorReply(404, '设备不存在')
  deps.audit({
    kind: 'access.companion.device', account: user.account, ip,
    detail: { action: 'remove', deviceId },
  })
  return jsonResponse(200, { ok: true })
}

/** 轮换单台设备令牌(旧令牌即刻失效,该设备需重新填写)。 */
function handleCompanionDeviceRotate(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const deviceId = deviceIdOf(req)
  if (deviceId === undefined) return errorReply(400, '缺少 deviceId')
  const device = rotateCompanionDeviceToken(deps.dataDir, user.id, deviceId)
  if (device === undefined) return errorReply(404, '设备不存在')
  deps.audit({
    kind: 'access.companion.device', account: user.account, ip,
    detail: { action: 'rotate', deviceId },
  })
  return jsonResponse(200, {
    ok: true, device: { id: device.id, name: device.name, token: device.token, createdAt: device.createdAt },
  })
}

/** 插件启停清单(登录即可读;停用/删除仍 admin——T6.2 全员可见只读)。含红线标记;
 *  停用重启后生效(entrypoint 渲染管线裁剪 patch 行)。 */
function handlePluginList(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const plugins = [
    ...[...RED_LINE_PLUGINS].map(id => ({ id, label: id, redLine: true, disabled: false, removed: false })),
    ...TOGGLEABLE_PLUGINS.map((p) => {
      const removed = deps.store.isPluginRemoved(p.id)
      return { ...p, redLine: false, disabled: deps.store.isPluginDisabled(p.id) || removed, removed }
    }),
  ]
  return jsonResponse(200, { plugins })
}

function handlePluginToggle(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  const path = req.pathname.slice('/access/api/plugins/'.length)
  const slash = path.lastIndexOf('/')
  if (slash <= 0) return errorReply(404, 'not found')
  const id = path.slice(0, slash)
  const action = path.slice(slash + 1)
  if (action !== 'disable' && action !== 'enable') return errorReply(404, 'not found')
  if (!TOGGLEABLE_PLUGINS.some(p => p.id === id) || RED_LINE_PLUGINS.has(id)) {
    return errorReply(400, '该插件不可停用(红线或未收录)')
  }
  if (action === 'disable') deps.store.disablePlugin(id)
  else {
    if (deps.store.isPluginRemoved(id)) {
      deps.store.enablePlugin(id)
      deps.store.saveRemovedPlugins(join(deps.dataDir, 'removed-plugins.json'))
    }
    deps.store.enablePlugin(id)
  }
  deps.store.saveDisabledPlugins(join(deps.dataDir, 'disabled-plugins.json'))
  deps.audit({ kind: 'access.plugin.toggle', account: admin.account, ip, detail: { plugin: id, action } })
  return jsonResponse(200, { ok: true, plugin: id, disabled: action === 'disable', effectiveAfterRestart: true })
}

/** 删除(admin,永久卸载语义):写 removed 清单;重启后 entrypoint 裁剪 patch 行。 */
function handlePluginRemove(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  const id = req.pathname.slice('/access/api/plugins/'.length).replace(/\/remove$/, '')
  if (!TOGGLEABLE_PLUGINS.some(p => p.id === id) || RED_LINE_PLUGINS.has(id)) {
    return errorReply(400, '该插件不可删除(红线或未收录)')
  }
  const removed = deps.store.removePlugin(id)
  deps.store.saveDisabledPlugins(join(deps.dataDir, 'disabled-plugins.json'))
  deps.store.saveRemovedPlugins(join(deps.dataDir, 'removed-plugins.json'))
  deps.audit({ kind: 'access.plugin.remove', account: admin.account, ip, detail: { plugin: id, removed } })
  return jsonResponse(200, { ok: true, plugin: id, removed: true, effectiveAfterRestart: true })
}

export function userByCookie(deps: AccessDeps, cookie: string | undefined): UserRow | undefined {
  return sessionAccountUser(deps.session, deps.store, cookie, quarantineCheckerOf(deps))
}

function currentUser(deps: AccessDeps, req: AccessRequest): UserRow | undefined {
  return userByCookie(deps, req.cookie)
}

function meView(deps: AccessDeps, user: UserRow): Record<string, unknown> {
  const hasAvatar = deps.store.getAvatar(user.id) !== undefined
  // workbenchStreamAccess 共享判定(与 stream.ts 守卫单一事实源):canSubscribeWorkbench
  // = 归属门(不会因权限 403);workbenchStreamReady = 当前可立即进流(归属通过且非多账号
  // 聚合且 hub 就绪)。reason 仅供守卫内部区分两条 503 文案,不经 /me 暴露;不暴露 realm/hub 细节。
  const streamAccess = workbenchStreamAccess(user, deps.reflect)
  return {
    id: user.id,
    account: user.account,
    nickname: user.nickname,
    role: user.role,
    avatarUrl: hasAvatar ? `/access/api/avatar/${user.id}` : null,
    canSubscribeWorkbench: streamAccess.allowed,
    workbenchStreamReady: streamAccess.ready,
  }
}

function publicView(user: UserRow): Record<string, unknown> {
  return { id: user.id, account: user.account, nickname: user.nickname, role: user.role }
}

function methodNotAllowed(): AccessReply {
  return errorReply(405, 'method not allowed')
}

function requireUser(deps: AccessDeps, req: AccessRequest): UserRow | undefined {
  return currentUser(deps, req)
}

function handleLogin(deps: AccessDeps, req: AccessRequest, method: string, ip: string): AccessReply {
  if (method === 'GET') {
    const user = requireUser(deps, req)
    if (user === undefined) return htmlResponse(200, renderLoginPage())
    return redirectReply(deps.bridgeHome(deps.publicOrigin ?? requestOrigin(req.host, deps.session.secure)))
  }
  if (method !== 'POST') return methodNotAllowed()
  const parsed = parseLoginBody(req.body)
  const account = typeof parsed.account === 'string' ? parsed.account : ''
  const password = typeof parsed.password === 'string' ? parsed.password : ''
  if (!deps.loginWindow.hit(`${ip}:${account}`)) return errorReply(429, '登录尝试过于频繁，请稍后再试')
  if (account === '' || password === '') return errorReply(400, '请输入账号与密码')
  if (!isValidAccountName(account)) {
    deps.audit({ kind: 'access.login', account, ip, ok: false, detail: { reason: 'invalid-account-name' } })
    return errorReply(403, accountPolicyMessage('invalid-account-name'), [['set-cookie', deps.session.clearCookieHeader()]])
  }
  let user
  try {
    user = deps.store.verifyLogin(account, password)
  } catch (error) {
    if (!(error instanceof PasswordPolicyError)) throw error
    deps.audit({ kind: 'access.login', account, ip, ok: false })
    return errorReply(400, error.message)
  }
  if (user === null) {
    deps.audit({ kind: 'access.login', account, ip, ok: false })
    return errorReply(401, '账号或密码不正确')
  }
  const rejection = accountPolicyRejection(user.account, quarantineCheckerOf(deps))
  if (rejection !== undefined) {
    deps.audit({ kind: 'access.login', account: user.account, ip, ok: false, detail: { reason: rejection.reason } })
    return errorReply(403, accountPolicyMessage(rejection.reason), [['set-cookie', deps.session.clearCookieHeader()]])
  }
  // 临时止血(设计文档 85):措施开启时非可信账号不能登录(不签发 cookie、不开通工作区)
  if (deps.lockdown !== undefined && !deps.lockdown.isTrustedAccount(user.account)) {
    deps.audit({ kind: 'access.login', account: user.account, ip, ok: false, detail: { reason: 'lockdown-untrusted' } })
    return errorReply(403, '当前仅允许可信账号登录，请联系管理员')
  }
  const token = deps.session.issue({ userId: user.id, passwordVersion: user.passwordVersion })
  deps.audit({ kind: 'access.login', account: user.account, ip, ok: true })
  // 登录即开通(问题4):零工作区用户自动建根工作区;异步不阻断登录应答
  // (契约:实现方自吞异常;此处再兜一层防 unhandled rejection)
  deps.provisionWorkspace(user).catch(() => {})
  // 桥接目标规范根:PUBLIC_URL 声明优先(浏览器入口唯一权威),无声明回退请求侧 origin
  const origin = deps.publicOrigin ?? requestOrigin(req.host, deps.session.secure)
  const redirect = deps.bridgeHome(origin)
  const cookie = deps.session.setCookieHeader(token)
  // JSON 提交(页面 fetch)→200+redirect,由页面做顶层导航:不让 fetch 追 302 重定向链
  // (反代/h2 环境下重定向链是「网络错误」的高发面);表单提交保持传统 302。
  if (req.contentType?.includes('application/json') === true) {
    return jsonResponse(200, { ok: true, redirect }, [['set-cookie', cookie]])
  }
  return redirectReply(redirect, [['set-cookie', cookie]])
}

/** 兼容 JSON 与表单两种登录编码(页面走 JSON,脚本/表单客户端两者皆可)。 */
function parseLoginBody(body: Uint8Array | undefined): Record<string, unknown> {
  const json = parseJsonBody(body)
  if (json !== undefined) return json
  if (body === undefined || body.length === 0) return {}
  try {
    const params = new URLSearchParams(new TextDecoder().decode(body))
    return { account: params.get('account'), password: params.get('password') }
  } catch {
    return {}
  }
}

/** 上游 authentication-token 官方 cookie 名(dsh-auth-<base64url sha256 authority>,43 字符)。 */
const OFFICIAL_AUTH_COOKIE_RE = /^dsh-auth-[A-Za-z0-9_-]{43}$/u

/** 从 Cookie 头提取请求携带的官方认证 cookie 名(仅名字,不读值、不落日志)。 */
function officialAuthCookieNames(cookieHeader: string | undefined): string[] {
  if (cookieHeader === undefined || cookieHeader === '') return []
  const names: string[] = []
  for (const part of cookieHeader.split(';')) {
    const name = part.trim().split('=')[0] ?? ''
    if (OFFICIAL_AUTH_COOKIE_RE.test(name) && !names.includes(name)) names.push(name)
  }
  return names
}

function handleLogout(deps: AccessDeps, req: AccessRequest, method: string, ip: string): AccessReply {
  if (method !== 'POST') return methodNotAllowed()
  const user = requireUser(deps, req)
  if (user !== undefined) {
    deps.audit({ kind: 'access.logout', account: user.account, ip })
    // B14:登出即摘该用户个人 MCP live scope(失败不影响登出;回调实现方自吞)。
    try {
      deps.onLogout?.({ id: user.id, account: user.account })
    } catch {
      // 登出语义优先:资源回收失败留给 disposer/agent-disposed 兜底。
    }
  }
  // WP3.1:产品登出必须同时清除官方 dsh-auth cookie(此前只清 eterna_session,
  // 官方 owner 凭据残留 → 索引页仍可进、上游 owner-trust 面仍可达)。无状态 HMAC
  // cookie 本体无法服务端吊销,清除浏览器侧 cookie 是登出契约的唯一闭环;残留
  // 副本的边界见 docs/design/65 §登出/凭据边界。
  const headers: Array<[string, string]> = [['set-cookie', deps.session.clearCookieHeader()]]
  for (const name of officialAuthCookieNames(req.cookie)) {
    headers.push(['set-cookie', `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`])
  }
  return redirectReply('/login', headers)
}

function handleNickname(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const nickname = parseJsonBody(req.body)?.nickname
  if (typeof nickname !== 'string' || nickname.trim() === '') return errorReply(400, '昵称不能为空')
  try {
    deps.store.setNickname(user.id, nickname)
  } catch (error) {
    return storeErrorToReply(error)
  }
  deps.audit({ kind: 'access.profile.change', account: user.account, ip, detail: { field: 'nickname' } })
  return jsonResponse(200, { ok: true, nickname })
}

function handlePassword(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const body = parseJsonBody(req.body)
  const oldPassword = body?.oldPassword
  const newPassword = body?.newPassword
  if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') {
    return errorReply(400, '请输入旧密码与新密码')
  }
  try {
    deps.store.setPassword(user.id, oldPassword, newPassword)
  } catch (error) {
    return storeErrorToReply(error)
  }
  const pwv = deps.store.getPasswordVersion(user.id) ?? 1
  const token = deps.session.issue({ userId: user.id, passwordVersion: pwv })
  deps.audit({ kind: 'access.password.change', account: user.account, ip })
  return jsonResponse(200, { ok: true }, [['set-cookie', deps.session.setCookieHeader(token)]])
}

function handleAvatarSet(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const dataUrl = parseJsonBody(req.body)?.dataUrl
  if (typeof dataUrl !== 'string') return errorReply(400, '缺少头像数据')
  const avatar = parseAvatarDataUrl(dataUrl)
  if (avatar === undefined) return errorReply(400, '头像仅支持 png/jpeg/webp/gif，且不超过 256KB')
  deps.store.setAvatar(user.id, avatar.data, avatar.mime)
  deps.audit({ kind: 'access.avatar.change', account: user.account, ip })
  return jsonResponse(200, { ok: true, avatarUrl: `/access/api/avatar/${user.id}` })
}

function handleAvatarReset(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  deps.store.setAvatar(user.id, null, null)
  deps.audit({ kind: 'access.avatar.reset', account: user.account, ip })
  return jsonResponse(200, { ok: true })
}

function handleAvatarGet(deps: AccessDeps, req: AccessRequest): AccessReply {
  const user = requireUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const id = Number(req.pathname.slice('/access/api/avatar/'.length))
  if (!Number.isInteger(id) || id <= 0) return errorReply(404, 'not found')
  const avatar = deps.store.getAvatar(id)
  if (avatar === undefined) return errorReply(404, 'not found')
  return {
    status: 200,
    headers: [
      ['content-type', avatar.mime],
      ['cache-control', 'private, max-age=300'],
      ['x-content-type-options', 'nosniff'],
    ],
    body: avatar.data,
  }
}

function handleUserList(deps: AccessDeps, req: AccessRequest): AccessReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  return jsonResponse(200, { users: deps.store.listUsers() })
}

function handleUserCreate(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  // 临时止血(设计文档 85):措施开启时关闭新账号注册(保持 admin 鉴权在前)
  if (deps.lockdown !== undefined) {
    deps.audit({
      kind: 'access.user.add',
      account: admin.account,
      ip,
      ok: false,
      detail: { reason: 'lockdown-registration-closed' },
    })
    return errorReply(403, '当前已暂停新账号注册，请联系管理员')
  }
  const body = parseJsonBody(req.body)
  const account = typeof body?.account === 'string' ? body.account : ''
  const password = typeof body?.password === 'string' ? body.password : ''
  const roleRaw = body?.role
  if (account === '' || password === '') return errorReply(400, '请输入账号与密码')
  let role: UserRole = 'user'
  if (roleRaw !== undefined && roleRaw !== null) {
    if (roleRaw !== 'admin' && roleRaw !== 'approver' && roleRaw !== 'user') return errorReply(400, '角色仅支持 admin/approver/user')
    role = roleRaw
  }
  let created: UserRow
  let finalAccount: string
  try {
    const result = deps.store.createUserWithSuffix({ account, password, role })
    created = result.user
    finalAccount = result.finalAccount
  } catch (error) {
    if (error instanceof CleanupPendingError) {
      deps.audit({
        kind: 'access.user.add',
        account,
        ip,
        ok: false,
        detail: { reason: 'cleanup-pending' },
      })
      return jsonResponse(409, {
        ok: false,
        error: 'cleanup-pending',
        reason: 'cleanup-pending',
        message: '该账号名存在未完成的清理任务，请先重试清理',
      })
    }
    return storeErrorToReply(error)
  }
  deps.audit({
    kind: 'access.user.add',
    account: finalAccount,
    ip,
    detail: role === 'admin' ? { role: 'admin', requested: account } : { requested: account },
  })
  return jsonResponse(201, { user: publicView(created), finalAccount })
}

type MaybeAsyncReply = AccessReply | Promise<AccessReply>

interface CleanupOutcome {
  readonly failed: boolean
  readonly message: string
  readonly report: CleanupReport
  readonly reason?: string
}

const EMPTY_CLEANUP_REPORT: CleanupReport = {
  removed: [],
  failed: [],
  keptSharedPool: true,
  keptGlobalAttachments: true,
}

const DELETE_CLEANUP_WARNING = '用户已删除，但关联数据清理失败（个人技能或 companion 令牌可能残留），请重试清理'
const RETRY_CLEANUP_WARNING = '关联数据清理仍未完成，请检查日志后重试'

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
}

function cleanupFailureText(items: readonly CleanupFailedItem[]): string {
  if (items.length === 0) return '未知错误'
  return items.map((item) => {
    const detail = item.error !== undefined && item.error !== ''
      ? item.error
      : `${item.path}: ${item.reason}`
    return item.reason !== '' ? `${item.reason}: ${detail}` : detail
  }).join('; ')
}

function thrownCleanupOutcome(error: unknown): CleanupOutcome {
  const message = cleanupErrorText(error)
  return {
    failed: true,
    message,
    reason: 'cleanup-failed',
    report: {
      removed: [],
      failed: [{ path: 'cleanup', reason: 'cleanup-failed', error: message }],
      keptSharedPool: true,
      keptGlobalAttachments: true,
    },
  }
}

function normalizeCleanupOutcome(result: unknown): CleanupOutcome {
  if (result === undefined) {
    return { failed: false, message: '', report: EMPTY_CLEANUP_REPORT }
  }
  if (result !== null && typeof result === 'object') {
    const raw = result as Record<string, unknown>
    if (Array.isArray(raw['failed'])) {
      const failedItems = raw['failed'] as CleanupFailedItem[]
      const removedRaw = Array.isArray(raw['removed']) ? raw['removed'] : []
      const removed = removedRaw.filter((name): name is string => typeof name === 'string')
      const osUserDeleted = typeof raw['osUserDeleted'] === 'boolean' ? raw['osUserDeleted'] : undefined
      const report: CleanupReport = {
        removed,
        failed: failedItems,
        ...(osUserDeleted === undefined ? {} : { osUserDeleted }),
        keptSharedPool: true,
        keptGlobalAttachments: true,
      }
      if (failedItems.length === 0) return { failed: false, message: '', report }
      return {
        failed: true,
        message: cleanupFailureText(failedItems),
        reason: failedItems[0]?.reason ?? 'cleanup-failed',
        report,
      }
    }
  }
  const message = '清理回调返回无效结果'
  return {
    failed: true,
    message,
    reason: 'invalid-cleanup-result',
    report: {
      removed: [],
      failed: [{ path: 'cleanup', reason: 'invalid-cleanup-result', error: message }],
      keptSharedPool: true,
      keptGlobalAttachments: true,
    },
  }
}

function invokeUserCleanup(
  deps: AccessDeps,
  user: { readonly id: number; readonly account: string },
): CleanupOutcome | Promise<CleanupOutcome> {
  const callback = deps.onUserDeleted
  if (callback === undefined) {
    return { failed: false, message: '', report: EMPTY_CLEANUP_REPORT }
  }
  let result: void | CleanupReport | Promise<void | CleanupReport>
  try {
    result = callback({ id: user.id, account: user.account })
  } catch (error) {
    return thrownCleanupOutcome(error)
  }
  if (isThenable(result)) {
    return Promise.resolve(result).then(normalizeCleanupOutcome, thrownCleanupOutcome)
  }
  return normalizeCleanupOutcome(result)
}

function auditCleanupFailureEvent(
  deps: AccessDeps,
  account: string,
  ip: string,
  outcome: CleanupOutcome,
  targetId: number | undefined,
): void {
  deps.audit({
    kind: 'access.user.cleanup',
    account,
    ip,
    ok: false,
    detail: {
      reason: outcome.reason ?? 'cleanup-failed',
      retry: true,
      ...(targetId === undefined ? {} : { targetId }),
      ...(outcome.message === '' ? {} : { error: outcome.message }),
      cleanup: outcome.report,
    },
  })
}

function settleDeleteOutcome(
  deps: AccessDeps,
  target: { readonly id: number; readonly account: string },
  ip: string,
  outcome: CleanupOutcome,
): AccessReply {
  if (outcome.failed) {
    // 兼容既有失败审计结构：access.user.delete detail.cleanup 保持字符串；
    // 结构化报告与失败原因落 access.user.cleanup 事件（ok:false，可重试）。
    deps.audit({
      kind: 'access.user.delete',
      account: target.account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: outcome.message },
    })
    auditCleanupFailureEvent(deps, target.account, ip, outcome, target.id)
    return jsonResponse(200, {
      ok: true,
      cleanupFailed: true,
      cleanupError: outcome.message,
      warning: DELETE_CLEANUP_WARNING,
    })
  }
  deps.audit({
    kind: 'access.user.delete',
    account: target.account,
    ip,
    detail: { cleanup: outcome.report },
  })
  return jsonResponse(200, { ok: true })
}

function handleUserDelete(
  deps: AccessDeps,
  req: AccessRequest,
  ip: string,
): MaybeAsyncReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  const id = Number(req.pathname.slice('/access/api/users/'.length))
  if (!Number.isInteger(id) || id <= 0) return errorReply(404, 'not found')
  const target = deps.store.getUserById(id)
  if (target === undefined) return errorReply(404, '用户不存在')
  // n-1(PR #261 第二轮):自删守卫必须先于可信名单拦截——否则可信管理员删自己会得到
  //「先从名单移除并重启后再删除」的无效指引(重启后仍被 SelfDeleteError 拒绝,且名单
  // 因此变空还会触发启动预检 FATAL)。文案与 store.deleteUser 的 SelfDeleteError 一致。
  if (target.id === admin.id) return errorReply(400, '不能删除自己的账号')
  // 临时止血(设计文档 85 / PR #261 评审 B1):开启期间删除任何可信名单内账号都会
  // 让启动预检与 users.db 脱节(删掉非最后一位后,下次重启预检按名单校验会 FATAL 锁死:
  //「名单账号不存在于 users.db」)。故一律拒绝,须先从名单移除并重启再删。
  if (deps.lockdown !== undefined && deps.lockdown.isTrustedAccount(target.account)) {
    deps.audit({
      kind: 'access.user.delete',
      account: target.account,
      ip,
      ok: false,
      detail: { reason: 'lockdown-trusted-account' },
    })
    return errorReply(400, '该账号在可信名单中，请先从 ETERNA_TRUSTED_ACCOUNTS 移除并重启后再删除')
  }
  try {
    // 隔离③：同一删除请求内返回清理绑定（同时由 store 暂存，供 onUserDeleted /
    // cleanupUser 与 users 表核对、持久 os_uid 标记共同绑定被删账号身份）。
    deps.store.deleteUser(id, admin.id)
  } catch (error) {
    return storeErrorToReply(error)
  }
  // m-4：清理回调失败不能当干净成功；必须等待异步清理全部完成后再落审计与响应。
  const outcome = invokeUserCleanup(deps, { id: target.id, account: target.account })
  if (isThenable(outcome)) {
    return Promise.resolve(outcome).then(resolved => settleDeleteOutcome(deps, target, ip, resolved))
  }
  return settleDeleteOutcome(deps, target, ip, outcome)
}

function cleanupErrorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? '未知错误' : error.message
  if (typeof error === 'string') return error === '' ? '未知错误' : error
  return '非 Error 异常'
}

function settleRetryOutcome(
  deps: AccessDeps,
  id: number,
  account: string,
  ip: string,
  outcome: CleanupOutcome,
): AccessReply {
  if (outcome.failed) {
    deps.audit({
      kind: 'access.user.delete',
      account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: outcome.message, retry: true },
    })
    auditCleanupFailureEvent(deps, account, ip, outcome, id)
    return jsonResponse(200, {
      ok: true,
      cleanupFailed: true,
      cleanupError: outcome.message,
      warning: RETRY_CLEANUP_WARNING,
    })
  }
  deps.audit({
    kind: 'access.user.delete',
    account,
    ip,
    ok: true,
    detail: { retry: true, targetId: id, cleanup: outcome.report },
  })
  return jsonResponse(200, { ok: true })
}

/** 删除主体已成功但关联清理失败后的重试入口(admin-only)。
 *  隔离③：先与 users 表核对（id 存在 → 账号未删；account 存在且 id 不同 → 同名重注册），
 *  仅当 id 与 account 均查无时执行完整清理（技能/令牌/账号目录/OS 身份/隔离元数据）。 */
function handleUserCleanupRetry(
  deps: AccessDeps,
  req: AccessRequest,
  ip: string,
): MaybeAsyncReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  const body = parseJsonBody(req.body)
  const id = typeof body?.id === 'number' ? body.id : Number.NaN
  const account = typeof body?.account === 'string' ? body.account : ''
  if (!Number.isInteger(id) || id <= 0 || account === '') return errorReply(400, '参数无效')
  let targetCheck
  try {
    targetCheck = deps.store.verifyCleanupTarget(id, account)
  } catch (error) {
    const message = cleanupErrorText(error)
    const outcome: CleanupOutcome = {
      failed: true,
      message,
      reason: 'db-check-failed',
      report: {
        removed: [],
        failed: [{ path: 'account', reason: 'db-check-failed', error: message }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      },
    }
    deps.audit({
      kind: 'access.user.delete',
      account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: message, retry: true },
    })
    auditCleanupFailureEvent(deps, account, ip, outcome, id)
    return jsonResponse(500, { ok: false, error: '清理前核对失败', reason: 'db-check-failed' })
  }
  if (!targetCheck.ok) {
    const reason = targetCheck.reason
    const message = reason === 'account-name-reused'
      ? '同名账号已重新注册，拒绝清理重试'
      : '账号尚未删除，拒绝清理重试'
    const outcome: CleanupOutcome = {
      failed: true,
      message,
      reason,
      report: {
        removed: [],
        failed: [{ path: 'account', reason, error: message }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      },
    }
    deps.audit({
      kind: 'access.user.delete',
      account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: message, retry: true },
    })
    auditCleanupFailureEvent(deps, account, ip, outcome, id)
    return jsonResponse(409, { ok: false, error: message, reason })
  }
  // 持久待清理记录核对：同 account 但 id 不同（或同 id 但账号名大小写不一致）→ 409
  // 拒绝（不可错删另一删除任务的目录/OS 身份，也不允许错拼账号名绕过绑定校验）；
  // 同 id+account 或无记录（历史孤儿）放行。
  let pendingRecord: { readonly id: number; readonly account: string } | undefined
  try {
    pendingRecord = deps.store.pendingCleanupByAccount(account)
  } catch (error) {
    const message = cleanupErrorText(error)
    const outcome: CleanupOutcome = {
      failed: true,
      message,
      reason: 'db-check-failed',
      report: {
        removed: [],
        failed: [{ path: 'account', reason: 'db-check-failed', error: message }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      },
    }
    deps.audit({
      kind: 'access.user.delete',
      account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: message, retry: true },
    })
    auditCleanupFailureEvent(deps, account, ip, outcome, id)
    return jsonResponse(500, { ok: false, error: '清理前核对失败', reason: 'db-check-failed' })
  }
  if (pendingRecord !== undefined && (pendingRecord.id !== id || pendingRecord.account !== account)) {
    const reason = 'cleanup-pending-mismatch'
    const message = '该账号存在其他待清理记录，拒绝清理重试'
    const outcome: CleanupOutcome = {
      failed: true,
      message,
      reason,
      report: {
        removed: [],
        failed: [{ path: 'account', reason, error: message }],
        keptSharedPool: true,
        keptGlobalAttachments: true,
      },
    }
    deps.audit({
      kind: 'access.user.delete',
      account,
      ip,
      ok: false,
      detail: { reason: 'cleanup-failed', cleanup: message, retry: true },
    })
    auditCleanupFailureEvent(deps, account, ip, outcome, id)
    return jsonResponse(409, { ok: false, error: message, reason })
  }
  const outcome = invokeUserCleanup(deps, { id, account })
  if (isThenable(outcome)) {
    return Promise.resolve(outcome).then(resolved => settleRetryOutcome(deps, id, account, ip, resolved))
  }
  return settleRetryOutcome(deps, id, account, ip, outcome)
}

/**
 * M-3(37 号 §3)角色变更端点(G2-C5:分配/收回审批人角色)。
 * - admin-only(沿 handleUserCreate 判定);
 * - body 值域仅 {'approver','user'}——G2-C5 只拍板「分配/收回审批人」;admin 角色在线
 *   变更无拍板依据不扩(§7 缺口 7),目标现为 admin 的一并拒(变更仍走建号/删号);
 * - actor==target 返 400:§7 缺口 10 自设护栏(沿 SelfDeleteError 自操作护栏精神的
 *   类推,设计文档之外新增的限制性行为,方向 fail-closed,去留待评审——放开则删此判);
 * - 审计 kind 'access.user.role':account=操作者,detail={target,from,to}——
 *   actor=account 字段、时间=audit 侧时间戳、对象=detail.target(沿 access.user.add 先例);
 * - mux 即时生效由 bindings 回调动态读角色承担(37 号 M-2;TS-37-1 已核实上游无缓存)。
 */
function handleUserRoleSet(deps: AccessDeps, req: AccessRequest, ip: string): AccessReply {
  const admin = requireUser(deps, req)
  if (admin === undefined) return unauthorizedReply(deps, req)
  if (admin.role !== 'admin') return errorReply(403, '需要管理员权限')
  const id = Number(req.pathname.slice('/access/api/users/'.length, req.pathname.length - '/role'.length))
  if (!Number.isInteger(id) || id <= 0) return errorReply(404, 'not found')
  const body = parseJsonBody(req.body)
  const roleRaw = body?.role
  if (roleRaw !== 'approver' && roleRaw !== 'user') return errorReply(400, '角色仅支持 approver/user')
  const target = deps.store.getUserById(id)
  if (target === undefined) return errorReply(404, '用户不存在')
  if (target.id === admin.id) return errorReply(400, '不能修改自己的角色')
  if (target.role === 'admin') return errorReply(400, '管理员角色不可在线变更')
  deps.store.setUserRole(id, roleRaw)
  deps.audit({
    kind: 'access.user.role',
    account: admin.account,
    ip,
    detail: { target: target.account, from: target.role, to: roleRaw },
  })
  const updated = deps.store.getUserById(id) ?? target
  return jsonResponse(200, { ok: true, user: publicView(updated) })
}

function storeErrorToReply(error: unknown): AccessReply {
  if (error instanceof PasswordPolicyError) return errorReply(400, error.message)
  if (error instanceof NicknamePolicyError) return errorReply(400, error.message)
  if (error instanceof OldPasswordMismatchError) return errorReply(400, error.message)
  if (error instanceof SelfDeleteError) return errorReply(400, error.message)
  if (error instanceof LastAdminError) return errorReply(400, error.message)
  if (error instanceof SuffixExhaustedError) return errorReply(400, error.message)
  if (error instanceof UserNotFoundError) return errorReply(404, error.message)
  if (error instanceof AccountCaseConflictError) return errorReply(400, error.message)
  if (error instanceof CleanupPendingError) {
    return jsonResponse(409, {
      ok: false,
      error: 'cleanup-pending',
      reason: 'cleanup-pending',
      message: error.message,
    })
  }
  throw error
}
