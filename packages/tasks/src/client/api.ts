/**
 * 任务客户端 API 面:同源 fetch 封装(/access/api/tasks/*,eterna_session cookie 自动携带)。
 * 与 access 客户端 api.ts 同纪律:零外部类型依赖,错误统一成 TasksApiError(status)。
 *
 * 权限契约(access/routes.ts):
 * - session-roles:登录即可(会话头徽标;不含设置内容);
 * - settings GET/POST:admin;403 = 非管理员,503 = 任务内核未装载/未就绪。
 */
import type { TasksSettings } from './settings-model.ts'

export interface TasksSettingsView {
  readonly ok: true
  readonly realm: string
  readonly masterId: string | undefined
  readonly masterTitle: string
  readonly paused: boolean
  readonly policyVersion: string
  readonly settings: TasksSettings
  readonly revisions: Readonly<Record<string, number>>
  readonly workerSessionIds: readonly string[]
  readonly health: { readonly state: string; readonly detail: string }
  readonly stats: {
    readonly tickets: { readonly open: number; readonly active: number; readonly total: number }
    readonly policy: { readonly version: string; readonly rules: number; readonly evalMode: string }
    readonly executor: { readonly maxWorkers: number }
  }
}

export interface TasksSessionRoles {
  readonly masterId: string | undefined
  readonly masterTitle: string
  readonly workerSessionIds: readonly string[]
}

export interface TasksSaveOk {
  readonly ok: true
  readonly saved: boolean
  readonly changed: boolean
  readonly revision: number
  readonly policyVersion: string
  readonly settings: TasksSettings
}

/** 端点错误(HTTP status + 服务端中文说明;0 = 网络层失败,403/503 由设置分区降级展示)。 */
export class TasksApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init })
  } catch (error) {
    throw new TasksApiError(0, error instanceof Error ? error.message : String(error))
  }
  const body: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const text = (body as { error?: string }).error
    throw new TasksApiError(response.status, text ?? `请求失败（${response.status}）`)
  }
  return body as T
}

/** 设置视图(admin;403/503 按 status 区分展示)。 */
export function fetchTasksSettings(): Promise<TasksSettingsView> {
  return call<TasksSettingsView>('/access/api/tasks/settings')
}

/** 会话角色面(登录即可;徽标 30s 缓存见 session-role.tsx)。 */
export function fetchTasksSessionRoles(): Promise<TasksSessionRoles> {
  return call<TasksSessionRoles & { ok: true }>('/access/api/tasks/session-roles')
}

/** 分块保存(块白名单/校验在 access 与 tasks face 两处;409 = 修订过期)。 */
export function saveTasksBlock(block: string, value: TasksSettings, revision: number): Promise<TasksSaveOk> {
  return call<TasksSaveOk>('/access/api/tasks/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ block, value, revision }),
  })
}

// ── 账号模型策略(60 号 WP6/§10;端点 /access/api/model-policy/*)──────────────
// 与 tasks 设置分区不同:登录账号本人即可读写(不需要 admin);真值在账号工作区
// `.eterna/model-policy.json`。读面顺带返回选择器目录(与保存时能力校验同一快照)。

/** 模型选择(与服务端 ModelChoice 同形)。 */
export interface ModelChoiceView {
  provider: string
  model: string
  reasoningEffort?: string
}

/** 角色策略(primary 为 null = 未配置,不猜模型)。 */
export interface RolePolicyView {
  primary: ModelChoiceView | null
  fallbacks: ModelChoiceView[]
}

/** code/research 的三档覆盖(键缺席 = 该档回默认策略)。 */
export type EffortKeyedView = RolePolicyView & {
  byEffort: { simple?: RolePolicyView; compare?: RolePolicyView; complex?: RolePolicyView }
}

export type MediaPreferenceView = 'quality' | 'balanced' | 'speed' | 'cost'

/** 策略文档(与服务端 ModelPolicyDocument 同形;客户端只做展示与脏字段提交)。 */
export interface ModelPolicyDocument {
  schemaVersion: 1
  revision: number
  orchestrator: RolePolicyView
  simple: RolePolicyView
  code: EffortKeyedView
  research: EffortKeyedView
  reviewer: RolePolicyView & { requireDifferentProvider: boolean }
  image: RolePolicyView & { preference: MediaPreferenceView }
  video: RolePolicyView & { preference: MediaPreferenceView }
}

/** 选择器目录(服务端随读面返回;provider → 模型与能力)。 */
export interface ModelCatalogGroupView {
  provider: string
  models: Array<{ id: string; outputModality: 'text' | 'image' | 'video'; reasoningEfforts?: string[] }>
}

export interface ModelPolicyView {
  ok: true
  revision: number
  document: ModelPolicyDocument
  catalog: ModelCatalogGroupView[]
}

export interface ModelPolicySaveOk {
  ok: true
  saved: boolean
  revision: number
  document: ModelPolicyDocument
  warnings: string[]
}

/** 读当前账号的策略 + 选择器目录(本人;503 = 内核未就绪 / 文件损坏)。 */
export function fetchModelPolicy(): Promise<ModelPolicyView> {
  return call<ModelPolicyView>('/access/api/model-policy/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

/** 保存脏角色(409 = revision 过期;400 = 能力不符/结构非法)。 */
export function saveModelPolicy(revision: number, changes: Partial<Record<string, unknown>>): Promise<ModelPolicySaveOk> {
  return call<ModelPolicySaveOk>('/access/api/model-policy/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision, changes }),
  })
}
