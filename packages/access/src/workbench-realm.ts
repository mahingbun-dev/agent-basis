/**
 * 工作台实时流「归属 + 就绪」共享判定(叶子模块,零内部依赖;单一事实源):
 * `/access/api/me` 的 `canSubscribeWorkbench` / `workbenchStreamReady` 与
 * `/workbench/api/stream` 守卫共用本模块,避免两套规则漂移。
 * 只回答归属是否通过、当前是否可进流;不返回 tasks.realm 值或 hub 名称/细节。
 */

/** tasks 服务反射键(读取单 realm 栈绑定的部署账号名,用于工作台数据面归属门)。 */
export const WORKBENCH_TASKS_SERVICE_KEY = 'tasks'

/**
 * eterna-workbench live hub 的反射键(消费侧字面量对齐——panel 不引依赖同款纪律,
 * 唯一事实源 = packages/workbench/src/stream/live-hub.ts WORKBENCH_STREAM_SERVICE_ID)。
 */
export const WORKBENCH_STREAM_SERVICE_KEY = 'eternaWorkbenchStream'

/** 服务反射面最小结构子集(stream/routes 同口径;缺席返回 undefined)。 */
export interface WorkbenchReflect {
  get(name: string, strict?: boolean): unknown
}

/** 归属判定所需的最小用户面(id 等其它字段不参与判定)。 */
export interface WorkbenchSubscriptionUser {
  readonly role: string
  readonly account: string
}

/** 工作台实时流 hub 的最小就绪面(只暴露 ready();完整消费面由 stream.ts PluginStreamHub 声明)。 */
export interface WorkbenchStreamHub {
  ready(): boolean
}

/** 共享判定的内部分支原因(仅供 SSE 守卫区分 403/两条 503 文案;不得经 /me 暴露)。 */
export type WorkbenchStreamAccessReason = 'ready' | 'forbidden' | 'multi-account' | 'not-ready'

/** 共享判定结果:allowed 与 canSubscribeWorkbench 同义;ready 表达当前是否可立即进流。 */
export interface WorkbenchStreamAccess {
  readonly allowed: boolean
  readonly ready: boolean
  readonly reason: WorkbenchStreamAccessReason
}

/**
 * tasks 单 realm 栈绑定的部署账号名(反射缺席/形态不符 → undefined,fail-closed)。
 * 与 stream.ts 原实现同式:`reflect.get(key, false)` 读到 null/非对象,或 `.realm`
 * 不是非空字符串,一律 undefined(多账号聚合世界 realm='*' 原样返回)。
 */
export function tasksRealmOf(reflect: WorkbenchReflect | undefined): string | undefined {
  if (reflect === undefined) return undefined
  const raw = reflect.get(WORKBENCH_TASKS_SERVICE_KEY, false)
  if (raw === null || typeof raw !== 'object') return undefined
  const realm = (raw as { realm?: unknown }).realm
  return typeof realm === 'string' && realm !== '' ? realm : undefined
}

/**
 * 工作台实时流归属门判定(与 stream.ts 原守卫完全一致):
 * - admin 恒 true(不看 realm;hub 未就绪/多账号聚合形态仍可能 503,不由此布尔表达);
 * - 非 admin(approver 与 user 同规则)仅当账号名等于 tasks.realm(域主)时为 true;
 * - realm 不可得或不匹配一律 false(fail-closed)。
 */
export function canSubscribeWorkbench(user: WorkbenchSubscriptionUser, reflect: WorkbenchReflect | undefined): boolean {
  if (user.role === 'admin') return true
  const realm = tasksRealmOf(reflect)
  return realm !== undefined && realm === user.account
}

/**
 * 工作台实时流「归属 + 就绪」共享判定(与 SSE 守卫原判定同序、同异常语义):
 * 1. 先读 tasks realm(`tasksRealmOf`;reflect 缺席/畸形 fail-closed);
 * 2. allowed 同 canSubscribeWorkbench;`!allowed` 时直接返回,不读 hub;
 * 3. allowed 且 realm === '*' → ready=false(reason='multi-account'),不读 hub;
 * 4. 否则读 hub(反射键 WORKBENCH_STREAM_SERVICE_KEY,strict=false):
 *    存在且 typeof ready === 'function' 且 ready() === true → ready=true;否则 not-ready。
 * ready 恒满足 `allowed && ...`(`allowed=false` 时 ready 恒 false);
 * 不捕获 reflect.get / hub.ready() 异常(由调用方外层按既有语义处理);
 * 不返回 realm 值、不返回 hub 名称/细节;reason 仅供守卫内部使用,不得经 /me 暴露。
 */
export function workbenchStreamAccess(
  user: WorkbenchSubscriptionUser,
  reflect: WorkbenchReflect | undefined,
): WorkbenchStreamAccess {
  const realm = tasksRealmOf(reflect)
  const allowed = user.role === 'admin' || (realm !== undefined && realm === user.account)
  if (!allowed) return { allowed: false, ready: false, reason: 'forbidden' }
  if (realm === '*') return { allowed: true, ready: false, reason: 'multi-account' }
  const raw = reflect === undefined ? undefined : reflect.get(WORKBENCH_STREAM_SERVICE_KEY, false)
  const hub = raw !== undefined && raw !== null && typeof (raw as Partial<WorkbenchStreamHub>).ready === 'function'
    ? raw as WorkbenchStreamHub
    : undefined
  if (hub === undefined) return { allowed: true, ready: false, reason: 'not-ready' }
  const hubReady: unknown = hub.ready()
  if (hubReady !== true) return { allowed: true, ready: false, reason: 'not-ready' }
  return { allowed: true, ready: true, reason: 'ready' }
}
