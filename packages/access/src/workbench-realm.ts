/**
 * 工作台实时流订阅归属判定(叶子模块,零内部依赖;单一事实源):
 * `/access/api/me` 的 `canSubscribeWorkbench` 与 `/workbench/api/stream` 的归属门
 * 共用本模块,避免两套规则漂移。本模块只回答「是否通过归属门(不会因权限 403)」,
 * **不包含** hub 就绪(503)判定;不暴露 tasks.realm 值。
 */

/** tasks 服务反射键(读取单 realm 栈绑定的部署账号名,用于工作台数据面归属门)。 */
export const WORKBENCH_TASKS_SERVICE_KEY = 'tasks'

/** 服务反射面最小结构子集(stream/routes 同口径;缺席返回 undefined)。 */
export interface WorkbenchReflect {
  get(name: string, strict?: boolean): unknown
}

/** 归属判定所需的最小用户面(id 等其它字段不参与判定)。 */
export interface WorkbenchSubscriptionUser {
  readonly role: string
  readonly account: string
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
