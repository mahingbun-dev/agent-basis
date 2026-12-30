/**
 * P0-1 写路径权限归一包装（`ctx.fs` 优先，`tools/execute` 退路）。
 *
 * 优先包装 `ctx.fs` 服务的写入方法（writeText/writeBytes/editText/patchText/moveFile/move），
 * 在成功或失败返回后调用 `normalizeWorkspaceEntry` 归一目标及已存在的祖先目录
 * （账号根~父目录）的权限/属主（B-1：经 fd 逐段 O_NOFOLLOW 遍历 + fchmod/fchown，
 * 绝不按路径 chmod/chown；M-2：tenantRoot 可为符号链接，统一用规范根）；
 * `ctx.fs` 不可包装时退路为包装 `tools/execute` 的 write/edit/apply_patch：仅在成功结果
 * （`isError !== true`）上从 `value.path`（write/edit）或 `value.affectedPaths`（apply_patch）
 * 取规范绝对路径归一，相对 `file_path`/patch 路径由此覆盖；
 * 两路均不可行时抛错（不静默跳过）。降级模式不安装。
 *
 * m-4：非降级下 `identityForPath` 未解析/非法/抛错视为异常，记录告警 + onUidFailure
 * 审计并 fail-closed（不做 mode-only 归一，避免把 root 属主文件留成租户可写模式）。
 * m-6：`applyNormalize` 整体 try/catch，identityForPath/opts 构造/normalize 的任何异常
 * 都不向调用方抛出，绝不把成功写入变成 reject。
 */
import { isAbsolute, join } from 'node:path'
import { isDegradedMode } from './isolation-state.ts'
import {
  canonicalizeTenantRoot,
  normalizeWorkspaceEntry,
  resolveTenantPath,
  type NormalizeWorkspaceOptions,
  type NormalizeWorkspaceResult,
  type ResolvedTenantPath,
} from './workspace-permissions.ts'

interface ReflectLike {
  get(name: string, strict?: boolean): unknown
}

interface OnLike {
  (
    event: 'tools/execute',
    listener: ToolExecuteListener,
    options?: { global?: boolean },
  ): () => void
}

export interface FsPermissionsContext {
  reflect?: ReflectLike
  /** Cordis Context.on 的运行时形态；类型放宽以兼容真实 Context 的事件重载。 */
  on?: unknown
}

interface ToolExecutionLike {
  name?: string
  arguments?: unknown
}

type ToolExecuteListener = (exec: ToolExecutionLike, next: () => Promise<unknown>) => Promise<unknown>

export interface FsIdentity {
  readonly uid: number
  readonly gid: number
}

export interface FsPermissionsWrapDeps {
  tenantRoot: string
  env?: Record<string, string | undefined>
  normalize?: (absPath: string, opts: NormalizeWorkspaceOptions) => NormalizeWorkspaceResult
  /**
   * 解析路径对应 OS 身份（完整 uid/gid）。返回 undefined/非法值或抛错时按 m-4
   * fail-closed 处理（不 mode-only）；降级模式已在安装前短路。
   */
  identityForPath?: (absPath: string) => FsIdentity | undefined
  /** uid/identity 解析失败时回调（plugin 写审计用；异常不向外抛）。 */
  onUidFailure?: (detail: { path: string; account?: string; reason: string }) => void
  log?: (message: string) => void
  registerToolExecute?: (listener: ToolExecuteListener, options: { global: true }) => () => void
}

export type FsPermissionsDisposer = (() => void) & {
  /** 安装实际生效的路径：fs 主路径或 tools/execute 退路（供插件晚注册升级）。 */
  readonly mode?: 'fs' | 'tools'
}

interface FsServiceLike {
  processPath?: (target: unknown) => string
  writeText?: (...args: unknown[]) => unknown
  writeBytes?: (...args: unknown[]) => unknown
  editText?: (...args: unknown[]) => unknown
  patchText?: (...args: unknown[]) => unknown
  moveFile?: (...args: unknown[]) => unknown
  move?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

const WRITE_METHODS = ['writeText', 'writeBytes', 'editText', 'patchText'] as const
const MOVE_METHODS = ['moveFile', 'move'] as const

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

function targetPathOf(service: FsServiceLike, target: unknown): string | undefined {
  if (typeof target === 'string') return target
  if (target && typeof target === 'object') {
    if (typeof service.processPath === 'function') {
      try {
        const processed = service.processPath(target)
        if (typeof processed === 'string' && processed.length > 0) return processed
      } catch {
        // 退回 targetKey/path 字段。
      }
    }
    const record = target as { targetKey?: unknown; path?: unknown }
    if (typeof record.targetKey === 'string') return record.targetKey
    if (typeof record.path === 'string') return record.path
  }
  return undefined
}

interface ToolResultLike {
  readonly isError?: unknown
  readonly value?: unknown
}

/** 从成功工具结果提取实际改动的规范绝对路径（m-16/m-17）；失败结果不归一。 */
function pathsFromToolResult(exec: ToolExecutionLike, result: unknown): string[] {
  if (result === null || typeof result !== 'object') return []
  const outcome = result as ToolResultLike
  if (outcome.isError === true) return []
  const value = outcome.value
  if (value === null || typeof value !== 'object') return []
  const name = typeof exec.name === 'string' ? exec.name : ''
  if (name === 'write' || name === 'edit') {
    const path = (value as { path?: unknown }).path
    return typeof path === 'string' && path.length > 0 ? [path] : []
  }
  if (name === 'apply_patch') {
    const affected = (value as { affectedPaths?: unknown }).affectedPaths
    return Array.isArray(affected)
      ? affected.filter((path): path is string => typeof path === 'string' && path.length > 0)
      : []
  }
  return []
}

function validIdentity(value: unknown): value is FsIdentity {
  if (value === null || typeof value !== 'object') return false
  const identity = value as { uid?: unknown; gid?: unknown }
  return (
    typeof identity.uid === 'number' && Number.isSafeInteger(identity.uid) && identity.uid > 0
    && typeof identity.gid === 'number' && Number.isSafeInteger(identity.gid) && identity.gid > 0
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 目标 + 祖先（父目录 ~ 账号根）的规范路径序列，供自定义 normalize 保持旧调用顺序。 */
function targetAndAncestorPaths(resolved: ResolvedTenantPath): string[] {
  const paths: string[] = []
  for (let length = resolved.relativeSegments.length; length >= 1; length -= 1) {
    paths.push(join(resolved.tenantRoot, ...resolved.relativeSegments.slice(0, length)))
  }
  return paths
}

/**
 * 安装写路径归一包装。返回 disposer（带 `mode` 标识）；降级模式返回 undefined（不安装）。
 * 非降级但 `ctx.fs` 与 `tools/execute` 均不可用时抛出明确错误。
 */
export function installFsPermissions(
  ctx: FsPermissionsContext,
  deps: FsPermissionsWrapDeps,
): FsPermissionsDisposer | undefined {
  const env = deps.env ?? process.env
  const log = deps.log ?? (() => {})
  const safeLog = (message: string): void => {
    try {
      log(message)
    } catch {
      // 日志回调异常不影响归一主流程。
    }
  }
  if (isDegradedMode(env)) {
    safeLog('fs-permissions-wrap: 降级模式，未安装工作区权限归一包装')
    return undefined
  }

  const canonicalRoot = canonicalizeTenantRoot(deps.tenantRoot)
  const resolveOptionsTenantRoot = canonicalRoot.length > 0 ? canonicalRoot : deps.tenantRoot
  const customNormalize = deps.normalize !== undefined
  const normalize = deps.normalize ?? normalizeWorkspaceEntry

  const applyNormalize = (rawPath: string | undefined): void => {
    try {
      if (typeof rawPath !== 'string' || rawPath.length === 0 || !isAbsolute(rawPath)) return
      if (rawPath.includes('\0')) return
      const resolved = resolveTenantPath(rawPath, deps.tenantRoot)
      if (resolved === undefined) return

      let identity: FsIdentity | undefined
      if (deps.identityForPath !== undefined) {
        let reason: string | undefined
        try {
          const candidate: unknown = deps.identityForPath(resolved.absPath)
          if (validIdentity(candidate)) {
            identity = { uid: candidate.uid, gid: candidate.gid }
          } else if (candidate === undefined) {
            reason = 'identityForPath 未解析到 OS 身份（账号不存在或身份缺失）'
          } else {
            reason = 'identityForPath 返回非法 uid/gid'
          }
        } catch (error) {
          reason = `identityForPath 抛错: ${errorMessage(error)}`
        }
        if (identity === undefined) {
          // m-4：非降级下 uid 解析失败属异常，fail-closed（不 mode-only，避免 root 属主
          // 文件被改成租户可写模式却无告警）。
          const reasonText = reason ?? 'identityForPath 未解析到 OS 身份'
          safeLog(`fs-permissions-wrap: 跳过权限/属主归一 ${resolved.absPath}: ${reasonText}`)
          try {
            deps.onUidFailure?.({ path: resolved.absPath, account: resolved.account, reason: reasonText })
          } catch (error) {
            safeLog(`fs-permissions-wrap: onUidFailure 回调异常: ${errorMessage(error)}`)
          }
          return
        }
      }

      const opts: NormalizeWorkspaceOptions = {
        tenantRoot: resolveOptionsTenantRoot,
        env,
        log: safeLog,
        ...(identity !== undefined ? { uid: identity.uid, gid: identity.gid } : {}),
      }
      if (!customNormalize) {
        // 默认实现一次完成目标 + 沿途祖先（含写入失败时已创建的父目录）。
        normalize(resolved.absPath, { ...opts, includeAncestors: true })
      } else {
        for (const path of targetAndAncestorPaths(resolved)) {
          try {
            normalize(path, opts)
          } catch (error) {
            safeLog(`fs-permissions-wrap: 归一失败 ${path}: ${errorMessage(error)}`)
          }
        }
      }
    } catch (error) {
      // m-6：applyNormalize 永不向外抛，避免把成功写入变成 reject。
      safeLog(`fs-permissions-wrap: 归一失败 ${rawPath ?? ''}: ${errorMessage(error)}`)
    }
  }

  // 主路径：包装 ctx.fs
  const fsService = ctx.reflect?.get('fs', false)
  if (fsService && typeof fsService === 'object') {
    const service = fsService as FsServiceLike
    const originals: Array<{ method: string; value: unknown; hadOwn: boolean }> = []
    for (const method of [...WRITE_METHODS, ...MOVE_METHODS]) {
      const original = service[method]
      if (typeof original !== 'function') continue
      const hadOwn = Object.prototype.hasOwnProperty.call(service, method)
      const isMove = MOVE_METHODS.some(candidate => candidate === method)
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const receiver = this ?? service
        const runAfter = (): void => {
          try {
            if (isMove) {
              applyNormalize(targetPathOf(service, args[1]))
            } else {
              applyNormalize(targetPathOf(service, args[0]))
            }
          } catch (error) {
            safeLog(`fs-permissions-wrap: 写后归一回调异常: ${errorMessage(error)}`)
          }
        }
        let result: unknown
        try {
          result = Reflect.apply(original, receiver, args)
        } catch (error) {
          // m-5：同步抛错前上游可能已创建父目录，仍执行安全归一；原始错误原样抛出。
          runAfter()
          throw error
        }
        if (isThenable(result)) {
          return Promise.resolve(result).then(
            (value) => {
              runAfter()
              return value
            },
            (error: unknown) => {
              // m-5：Promise reject 路径（上游已建父目录后写入失败）同样归一，归一异常
              // 由 applyNormalize 吞掉，绝不覆盖原始 reject。
              runAfter()
              throw error
            },
          )
        }
        runAfter()
        return result
      }
      try {
        service[method] = wrapped
      } catch {
        continue
      }
      originals.push({ method, value: original, hadOwn })
    }
    if (originals.length > 0) {
      let disposed = false
      const dispose = (() => {
        if (disposed) return
        disposed = true
        for (const entry of originals) {
          try {
            if (entry.hadOwn) Reflect.set(service, entry.method, entry.value)
            else Reflect.deleteProperty(service, entry.method)
          } catch {
            // 恢复失败仅记录，不覆盖原始异常。
          }
        }
      }) as FsPermissionsDisposer
      ;(dispose as { mode?: 'fs' | 'tools' }).mode = 'fs'
      return dispose
    }
  }

  // 退路：包装 tools/execute（global:true 以便在 scope carrier 过滤下仍生效）
  const on = typeof ctx.on === 'function' ? (ctx.on as OnLike) : undefined
  const register = deps.registerToolExecute
    ?? (on
      ? (listener: ToolExecuteListener, options: { global: true }) => on('tools/execute', listener, options)
      : undefined)
  if (!register) {
    throw new Error('fs-permissions-wrap: ctx.fs 不可包装且 tools/execute 退路不可用，拒绝静默跳过')
  }
  const listener: ToolExecuteListener = async (exec, next) => {
    const result = await next()
    for (const path of pathsFromToolResult(exec, result)) applyNormalize(path)
    return result
  }
  const dispose = register(listener, { global: true })
  if (typeof dispose !== 'function') {
    throw new Error('fs-permissions-wrap: tools/execute 退路注册未返回 disposer')
  }
  let disposed = false
  const wrappedDispose = (() => {
    if (disposed) return
    disposed = true
    dispose()
  }) as FsPermissionsDisposer
  ;(wrappedDispose as { mode?: 'fs' | 'tools' }).mode = 'tools'
  return wrappedDispose
}
