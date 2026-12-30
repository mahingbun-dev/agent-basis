/**
 * 「主控与执行模型」端点(60 号 WP6/§10)。
 *
 * 与 `/access/api/tasks/*` 的分工(§10.1):
 * - tasks 设置 = **部署策略**,admin 专属,realm 级(存 tasks SQLite);
 * - 本端点 = **账号模型策略**,登录账号本人即可读写,存
 *   `<账号工作区>/.eterna/model-policy.json`。不再沿用「只有 admin 能看 tasks 设置」
 *   的单 realm 假设。
 *
 * 为什么走独立前缀而不是加进 tasks settings:权限域不同(本人 vs admin),真值存储不同
 * (账号工作区 vs 部署 SQLite),混在一条路由里迟早把 admin 判定带进账号面。
 *
 * 数据面归 tasks(反射键 'tasks' 的 modelPolicyFace),路由面归 access(铁律 T2)。
 * 目录能力面:本层从 sessionController.modelCatalog 取一次目录(带能力标签),映射成
 * tasks 的 ModelCatalogPort 形状传进去——access 不 import tasks,只传结构。
 *
 * POST-only:目录请求需要请求体;POST 顺带吃到同源闸(CSRF)与全局限速(board/presence 同款)。
 */
import type { AccessDeps } from './routes.ts'
import type { AccessReply, AccessRequest } from './http.ts'
import { clientIp, parseJsonBody } from './http.ts'
import { accountRejectionReply } from './account-http.ts'
import { sessionAccountUser, quarantineCheckerOf } from './account-auth.ts'
import { classifyModelCapability, readHostModelCatalog } from './model-catalog.ts'
import { WorkspaceRootError, validatedUserRoot } from './account-root.ts'

/** 端点前缀(plugin.ts 据此走异步入口;唯一事实源)。 */
export const MODEL_POLICY_ROUTE_PREFIX = '/access/api/model-policy/'

/**
 * tasks 侧模型策略面的结构子集(`packages/tasks/src/policy/model-policy-face.ts`)。
 *
 * 结构端口,不 import 本包(access 为 Tier1)。`document` 原样透传给客户端,
 * access 不解释领域字段。
 */
export interface ModelPolicyFaceShape {
  readonly defaultWorkspaceRoot: string
  read(workspaceRoot?: string): ModelPolicyReadResultShape
  save(workspaceRoot: string | undefined, revision: number, changes: Readonly<Record<string, unknown>>,
    catalog?: ModelCatalogPortShape): ModelPolicySaveResultShape
}

export type ModelPolicyReadResultShape =
  | { readonly ok: true; readonly revision: number; readonly document: unknown }
  | { readonly ok: false; readonly code: 'corrupt'; readonly message: string }

export type ModelPolicySaveResultShape =
  | {
    readonly ok: true
    readonly saved: boolean
    readonly revision: number
    readonly document: unknown
    readonly warnings: readonly string[]
  }
  | { readonly ok: false; readonly code: 'conflict'; readonly message: string; readonly currentRevision: number }
  | { readonly ok: false; readonly code: 'invalid'; readonly message: string }
  | { readonly ok: false; readonly code: 'corrupt'; readonly message: string }

/** tasks `ModelCatalogPort` 的结构面(只要求一个查询方法)。 */
export interface ModelCatalogPortShape {
  capabilitiesOf(provider: string, model: string): CatalogCapabilitiesShape | undefined
}

interface CatalogCapabilitiesShape {
  readonly provider: string
  readonly model: string
  readonly enabled: boolean
  readonly outputModality?: 'text' | 'image' | 'video'
  readonly toolCalling?: boolean
  readonly structuredOutput?: boolean
  readonly reasoningEfforts?: readonly string[]
}

interface ModelPolicyUser {
  readonly id: number
  readonly account: string
}

/**
 * 登录用户(与 board/presence 同口径)。
 *
 * 不用 `session.verify(cookie)`:`verify` 收裸 token,而 cookie 头是
 * `name=token; name2=token2`——直接传会让 verify 恒 undefined。
 */
function requireUserSafe(deps: AccessDeps, req: AccessRequest): ModelPolicyUser | undefined {
  const user = sessionAccountUser(deps.session, deps.store, req.cookie, quarantineCheckerOf(deps))
  return user === undefined ? undefined : { id: user.id, account: user.account }
}

/** 同源闸(与 routes.ts 同口径:Origin 的 host 必须等于期望 host)。 */
function isSameOriginSafe(deps: AccessDeps, req: AccessRequest): boolean {
  const origin = req.origin
  if (origin === undefined || origin === '') return true
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (!deps.session.secure && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  const expectedHost = deps.publicOrigin === undefined ? req.host : new URL(deps.publicOrigin).host
  return parsed.host === expectedHost
}

function reject(status: number, error: string): AccessReply {
  return {
    status,
    headers: [['content-type', 'application/json; charset=utf-8'], ['cache-control', 'no-store']],
    body: JSON.stringify({ ok: false, error }),
  }
}

function json(status: number, value: unknown): AccessReply {
  return {
    status,
    headers: [['content-type', 'application/json; charset=utf-8'], ['cache-control', 'no-store']],
    body: JSON.stringify(value ?? null),
  }
}

/**
 * 从宿主 modelCatalog 值构造能力目录(60 §7.3 的数据来源)。
 *
 * 目录里的能力标签只有「图片生成/视频生成」两类(access model-catalog.ts 的分类面),
 * 因此这里只声明**能确定**的能力:输出模态(生成类=image/video、其余=text)与停用状态;
 * 工具调用/结构化输出/推理档位在目录里没有权威声明 → **不声明**(未知不等于不支持,
 * `checkModelCapability` 对未知能力只给提示)。推理档位取自模型的 `reasoning.efforts`
 * (上游菜单的同一真值)。
 */
function catalogPortOf(groups: readonly unknown[]): ModelCatalogPortShape {
  const index = new Map<string, CatalogCapabilitiesShape>()
  for (const caps of catalogEntriesOf(groups)) index.set(`${caps.provider}/${caps.model}`, caps)
  return { capabilitiesOf: (provider, model) => index.get(`${provider}/${model}`) }
}

/** 目录条目(能力校验与设置面板选择器共用的同一份解析结果)。 */
function catalogEntriesOf(groups: readonly unknown[]): CatalogCapabilitiesShape[] {
  const entries: CatalogCapabilitiesShape[] = []
  for (const group of groups) {
    if (typeof group !== 'object' || group === null) continue
    const groupRecord = group as { id?: unknown; models?: unknown }
    if (typeof groupRecord.id !== 'string' || !Array.isArray(groupRecord.models)) continue
    for (const model of groupRecord.models) {
      if (typeof model !== 'object' || model === null) continue
      const record = model as { id?: unknown; reasoning?: unknown }
      if (typeof record.id !== 'string') continue
      const capability = classifyModelCapability(record)
      const efforts = readabilityEfforts(record.reasoning)
      entries.push({
        provider: groupRecord.id,
        model: record.id,
        enabled: true,
        outputModality: capability === 'image-gen' ? 'image' : capability === 'video-gen' ? 'video' : 'text',
        ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
      })
    }
  }
  return entries
}

/** 面板选择器目录(按 provider 分组;与能力校验同一来源,前端零额外 RPC)。 */
export interface CatalogGroupView {
  readonly provider: string
  readonly models: ReadonlyArray<{
    readonly id: string
    readonly outputModality: 'text' | 'image' | 'video'
    readonly reasoningEfforts?: readonly string[]
  }>
}

/** 上推理档位 id 列表(`reasoning.efforts[].id`;形状不符返回 undefined=未知)。 */
function readabilityEfforts(value: unknown): readonly string[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const efforts = (value as { efforts?: unknown }).efforts
  if (!Array.isArray(efforts)) return undefined
  const ids = efforts
    .map(effort => (typeof effort === 'object' && effort !== null ? (effort as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string' && id !== '')
  return ids.length === 0 ? undefined : ids
}

/** 读目录值(宿主 sessionController.modelCatalog / rc.2 modelController.catalog;
 *  缺席=空目录,保存时只做结构校验)。 */
async function catalogValue(deps: AccessDeps): Promise<readonly unknown[]> {
  const value = await readHostModelCatalog(deps.reflect)
  const groups = value?.groups
  return Array.isArray(groups) ? (groups as readonly unknown[]) : []
}

/**
 * 目录分组 → 同步查能力端口(60 号 §7.3/§8.2 的 tasks 侧消费点)。
 *
 * 路由面用 `catalogValue` 异步读一次目录,tasks 的 accept 事务是同步的——装配面因此
 * 用「最后一次读到的目录」构造本端口并交给 tasks(`modelCatalog` 端口现取面),
 * 每次读到新目录时重建即可。空目录只做结构校验(未知能力不给硬拒,checkModelCapability
 * 口径)。
 */
export function modelCatalogPortOf(groups: readonly unknown[]): ModelCatalogPortShape {
  return catalogPortOf(groups)
}

/** 选择器视图:按 provider 分组(保留目录原始顺序)。 */
function catalogGroupsOf(groups: readonly unknown[]): CatalogGroupView[] {
  const byProvider = new Map<string, Array<CatalogGroupView['models'][number]>>()
  for (const entry of catalogEntriesOf(groups)) {
    const bucket = byProvider.get(entry.provider) ?? []
    bucket.push({
      id: entry.model,
      outputModality: entry.outputModality ?? 'text',
      ...(entry.reasoningEfforts === undefined ? {} : { reasoningEfforts: entry.reasoningEfforts }),
    })
    byProvider.set(entry.provider, bucket)
  }
  return [...byProvider].map(([provider, models]) => ({ provider, models }))
}

/**
 * 账号工作区根(与 tenant.ts 登录开通同一布局:<tenantRoot>/<account>)。
 * 只校验不建目录;不合规/越界账号 fail-closed:落结构化日志与审计,返回 undefined
 * (路由回 503),不回显内部路径或其它账号信息。validatedUserRoot 已做白名单与
 * withinRoot 钳制。
 */
function workspaceOf(deps: AccessDeps, account: string, ip: string): string | undefined {
  const tenantRoot = deps.tenantRoot
  if (tenantRoot === undefined) return undefined
  try {
    return validatedUserRoot(tenantRoot, account)
  } catch (error) {
    if (!(error instanceof WorkspaceRootError)) throw error
    // 与 #260 合并契约对齐:保留中文前缀 + JSON 载荷(含 account),供上游/回归断言匹配。
    console.error('[eterna-access] model-policy 拒绝账号工作区', JSON.stringify({
      event: 'access.model-policy.denied',
      account,
      ip,
      reason: error.message,
    }))
    deps.audit({
      kind: 'access.model-policy.denied',
      account,
      ip,
      ok: false,
      detail: { action: 'workspace', reason: error.message },
    })
    return undefined
  }
}

/** 请求体字段读取(board-routes 同风格)。 */
function bodyOf(req: AccessRequest): Record<string, unknown> | undefined {
  return parseJsonBody(req.body)
}
function bodyNumber(body: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = body?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function bodyObject(body: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  const value = body?.[key]
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function displayRealm(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value.length > 64 ? `${value.slice(0, 64)}…` : value
  return `(${typeof value})`
}

/** 请求声明的 realm(体或查询串)必须等于登录账号;未声明按登录账号路由。 */
function realmParamMismatch(req: AccessRequest, body: Record<string, unknown> | undefined, account: string):
  { readonly source: 'body' | 'query'; readonly requested: unknown } | undefined {
  if (body !== undefined && Object.prototype.hasOwnProperty.call(body, 'realm') && body.realm !== account) {
    return { source: 'body', requested: body.realm }
  }
  const params = new URLSearchParams(req.query ?? '')
  if (params.has('realm')) {
    const value = params.get('realm')
    if (value !== account) return { source: 'query', requested: value }
  }
  return undefined
}

/** 跨账号/跨 realm 参数访问 → 403 + 日志 + 审计(响应不透露目标账号状态)。 */
function denyModelPolicyCrossAccount(
  deps: AccessDeps, user: { readonly account: string }, ip: string,
  mismatch: { readonly source: 'body' | 'query'; readonly requested: unknown },
): AccessReply {
  const requested = displayRealm(mismatch.requested)
  console.error('[eterna-access] model-policy cross-account denied', JSON.stringify({
    account: user.account, realm: requested, reason: 'cross-account', source: mismatch.source,
  }))
  deps.audit({
    kind: 'access.model-policy.denied', account: user.account, ip, ok: false,
    detail: { action: 'realm', reason: 'cross-account', source: mismatch.source, requestedRealm: requested },
  })
  return reject(403, '无权访问其他账号的模型策略')
}

/**
 * 模型策略端点入口。
 *
 * @param deps - access 依赖面(modelPolicy 经 deps.modelPolicy 现读)。
 * @param req - 已解析请求。
 * @returns 应答(永不 reject;内部异常收口为 503)。
 */
export async function handleModelPolicyRequest(deps: AccessDeps, req: AccessRequest): Promise<AccessReply> {
  const method = req.method.toUpperCase()
  const ip = clientIp(req.xff)
  if (method !== 'POST') return reject(405, 'method not allowed')
  if (!isSameOriginSafe(deps, req)) return reject(403, '跨源请求被拒绝')
  if (!deps.globalWindow.hit(ip)) return reject(429, '请求过于频繁，请稍后再试')
  const user = requireUserSafe(deps, req)
  if (user === undefined) return accountRejectionReply(deps, req) ?? reject(401, '未登录')
  const body = bodyOf(req)
  const mismatch = realmParamMismatch(req, body, user.account)
  if (mismatch !== undefined) return denyModelPolicyCrossAccount(deps, user, ip, mismatch)
  const face = deps.modelPolicy?.()
  if (face === undefined) return reject(503, '任务内核未就绪')
  const workspaceRoot = workspaceOf(deps, user.account, ip)
  if (workspaceRoot === undefined) return reject(503, '账号工作区未开通')

  const action = req.pathname.slice(MODEL_POLICY_ROUTE_PREFIX.length)

  if (action === 'read') {
    const result = face.read(workspaceRoot)
    if (!result.ok) return reject(503, result.message)
    // 目录随读面一起返回(选择器与能力校验同一来源;前端不再单独打 modelCatalog RPC,
    // 否则「选得到的模型」与「服务端认得的模型」可能来自两次不同快照)。
    const groups = await catalogValue(deps)
    return json(200, { ok: true, revision: result.revision, document: result.document,
      catalog: catalogGroupsOf(groups) })
  }

  if (action === 'save') {
    const revision = bodyNumber(body, 'revision')
    const changes = bodyObject(body, 'changes')
    if (revision === undefined || revision < 0) return reject(400, '参数不合法：revision 缺失')
    if (changes === undefined || Object.keys(changes).length === 0) return reject(400, '参数不合法：没有要保存的更改')
    const catalog = catalogPortOf(await catalogValue(deps))
    const result = face.save(workspaceRoot, revision, changes, catalog)
    if (!result.ok) {
      deps.audit({ kind: 'access.model-policy.save', account: user.account, ip, ok: false, detail: { code: result.code } })
      const status = result.code === 'conflict' ? 409 : result.code === 'invalid' ? 400 : 503
      return json(status, { ok: false, code: result.code, error: result.message,
        ...result.code === 'conflict' ? { currentRevision: result.currentRevision } : {} })
    }
    // 审计只记角色、revision 与成败,不记模型值细节(§10.1 末条)。
    deps.audit({ kind: 'access.model-policy.save', account: user.account, ip, ok: true,
      detail: { revision: result.revision, roles: Object.keys(changes) } })
    return json(200, { ok: true, saved: result.saved, revision: result.revision,
      document: result.document, warnings: result.warnings })
  }

  return reject(404, 'not found')
}
