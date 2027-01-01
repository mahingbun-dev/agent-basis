/**
 * access 客户端 API 面:同源 fetch 封装(/access/api/*,eterna_session cookie
 * 自动携带)+最小类型(本地结构面,panel 同纪律:零外部类型依赖)。
 * 角色值域与服务端同源:UserRole(type-only import,构建期擦除,不引 node:sqlite
 * 运行时依赖;30 §7-3「一次立住角色模型」——UI 层不另造角色字符串)。
 */
import type { UserRole } from '../store.ts'

export interface Me {
  readonly id: number
  readonly account: string
  readonly nickname: string
  readonly role: UserRole
  readonly avatarUrl: string | null
  /** 是否通过工作台实时流归属门(不含就绪);由服务端按请求实算。 */
  readonly canSubscribeWorkbench: boolean
  /**
   * 工作台实时流当前是否可订阅(归属通过且非多账号聚合且 hub 就绪);false 时不连流不排程。
   * 由服务端按请求实算;旧后端缺省 undefined 时前端兼容开流。
   */
  readonly workbenchStreamReady: boolean
}

export interface UserRowView {
  readonly id: number
  readonly account: string
  readonly nickname: string
  readonly role: UserRole
  readonly createdAt: string
  readonly hasAvatar: boolean
}

/** 一台浏览器设备（每台电脑一条令牌，2026-12-02）。 */
export interface CompanionDeviceView {
  readonly id: string
  readonly name: string
  readonly token: string
  readonly createdAt: string
  readonly selected: boolean
}

export interface CompanionView {
  /** 当前选中执行设备的令牌（无设备=null；link-opening 等既有消费方依赖此字段）。 */
  readonly token: string | null
  readonly createdAt: string | null
  readonly guideUrl: string
  readonly devices: CompanionDeviceView[]
}

/** 删除用户响应:主体删除成功时 ok=true;关联清理(技能根/companion 令牌)失败时
 *  cleanupFailed=true 并带 cleanupError 原因与 warning 文案。字段可能缺失或为空串，
 *  客户端只在 cleanupFailed===true 或非空字符串时视为清理异常(不把空串误判为失败)。 */
export interface DeleteUserResult {
  readonly ok: true
  readonly cleanupFailed?: boolean
  readonly cleanupError?: string
  readonly warning?: string
}

/** 判定删除/重试响应的清理异常:cleanupFailed===true 或非空 warning/cleanupError 才算；
 *  空字符串与缺省字段一律视为干净成功(避免 warning:'' 被误判成失败)。 */
export function cleanupIssueReason(result: DeleteUserResult): { failed: boolean; reason: string } {
  const errorText = typeof result.cleanupError === 'string' ? result.cleanupError.trim() : ''
  const warningText = typeof result.warning === 'string' ? result.warning.trim() : ''
  const failed = result.cleanupFailed === true || errorText !== '' || warningText !== ''
  return { failed, reason: errorText !== '' ? errorText : warningText }
}

export interface PluginRowView {
  readonly id: string
  readonly label: string
  readonly redLine: boolean
  readonly disabled: boolean
  readonly removed?: boolean
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init })
  const data: unknown = await res.json().catch(() => ({}))
  if (res.status === 401) {
    window.location.href = '/login'
    throw new ApiError(401, '未登录')
  }
  const body = data as { error?: string; message?: string }
  if (!res.ok) throw new ApiError(res.status, body.message ?? body.error ?? `请求失败(${res.status})`)
  return data as T
}

export const api = {
  me: (): Promise<Me> => call('/access/api/me'),
  setNickname: (nickname: string): Promise<{ ok: true; nickname: string }> =>
    call('/access/api/nickname', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nickname }) }),
  setPassword: (oldPassword: string, newPassword: string): Promise<{ ok: true }> =>
    call('/access/api/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oldPassword, newPassword }) }),
  setAvatar: (dataUrl: string): Promise<{ ok: true; avatarUrl: string }> =>
    call('/access/api/avatar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dataUrl }) }),
  resetAvatar: (): Promise<{ ok: true }> => call('/access/api/avatar', { method: 'DELETE' }),
  users: (): Promise<{ users: UserRowView[] }> => call('/access/api/users'),
  createUser: (account: string, password: string, role: UserRole): Promise<{ user: UserRowView; finalAccount: string }> =>
    call('/access/api/users', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account, password, role }) }),
  /** M-3(37 号 §3):分配/收回审批人角色(端点值域仅 approver/user,admin 在线变更未开放)。 */
  setUserRole: (id: number, role: 'approver' | 'user'): Promise<{ ok: true; user: UserRowView }> =>
    call(`/access/api/users/${id}/role`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role }) }),
  deleteUser: (id: number): Promise<DeleteUserResult> => call(`/access/api/users/${id}`, { method: 'DELETE' }),
  /** 主体已删除但关联清理失败后的重试入口(admin-only,幂等)。 */
  retryUserCleanup: (id: number, account: string): Promise<DeleteUserResult> =>
    call('/access/api/users/cleanup-retry', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, account }),
    }),
  companion: (): Promise<CompanionView> => call('/access/api/companion'),
  resetCompanionToken: (): Promise<{ ok: true; token: string; createdAt: string; guideUrl: string }> =>
    call('/access/api/companion/reset', { method: 'POST' }),
  /** 添加一台设备（每台电脑一条令牌，自动设为执行设备）。 */
  addCompanionDevice: (name: string): Promise<{ ok: true; device: CompanionDeviceView; guideUrl: string }> =>
    call('/access/api/companion/devices', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
    }),
  /** 切换当前执行设备（严格：该设备离线即工具报错，不自动回退）。 */
  selectCompanionDevice: (deviceId: string): Promise<{ ok: true; selected: string }> =>
    call('/access/api/companion/devices/select', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId }),
    }),
  removeCompanionDevice: (deviceId: string): Promise<{ ok: true }> =>
    call('/access/api/companion/devices/remove', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId }),
    }),
  rotateCompanionDevice: (deviceId: string): Promise<{ ok: true; device: CompanionDeviceView }> =>
    call('/access/api/companion/devices/rotate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId }),
    }),
  plugins: (): Promise<{ plugins: PluginRowView[] }> => call('/access/api/plugins'),
  togglePlugin: (id: string, action: 'disable' | 'enable'): Promise<{ ok: true; disabled: boolean; effectiveAfterRestart: boolean }> =>
    call(`/access/api/plugins/${id}/${action}`, { method: 'POST' }),
  removePlugin: (id: string): Promise<{ ok: true }> =>
    call(`/access/api/plugins/${id}/remove`, { method: 'POST' }),
  logout: (): Promise<void> =>
    fetch('/logout', { method: 'POST', credentials: 'same-origin' }).then(() => undefined),
}

/** 客户端 canvas 缩放头像(≤256×256 PNG dataURL)。 */
export function fileToAvatarDataUrl(file: File): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      const scale = Math.min(256 / img.width, 256 / img.height, 1)
      canvas.width = Math.max(1, Math.round(img.width * scale))
      canvas.height = Math.max(1, Math.round(img.height * scale))
      canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
      resolvePromise(canvas.toDataURL('image/png'))
    }
    img.onerror = () => { rejectPromise(new Error('图片读取失败')) }
    img.src = URL.createObjectURL(file)
  })
}
