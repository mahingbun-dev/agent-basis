/**
 * P0-1 写路径权限归一包装（`ctx.fs` 优先，`tools/execute` 退路）。
 *
 * 优先包装 `ctx.fs` 服务的写入方法（writeText/writeBytes/editText/patchText/moveFile），
 * 在成功返回后调用 `normalizeWorkspaceEntry` 归一目标及其新建父目录（逐级向上至账号根内）
 * 的权限/属主；
 * `ctx.fs` 不可包装时退路为包装 `tools/execute` 的 write/edit/apply_patch：仅在成功结果
 * （`isError !== true`）上从 `value.path`（write/edit）或 `value.affectedPaths`（apply_patch）
 * 取规范绝对路径归一，相对 `file_path`/patch 路径由此覆盖；
 * 两路均不可行时抛错（不静默跳过）。降级模式不安装。
 */
import { dirname, isAbsolute, resolve } from 'node:path'
import { isDegradedMode } from './isolation-state.ts'
import {
  isInsideTenantWorkdir,
  normalizeWorkspaceEntry,
  type NormalizeWorkspaceOptions,
  type NormalizeWorkspaceResult,
} from './workspace-permissions.ts'

interface ReflectLike {
  get(name: string, strict?: boolean): unknown
}

interface OnLike {
  (event: 'tools/execute', listener: ToolExecuteListener, options?: { global?: boolean }): () => void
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

export interface FsPermissionsWrapDeps {
  tenantRoot: string
  env?: Record<string, string | undefined>
  normalize?: (absPath: string, opts: NormalizeWorkspaceOptions) => NormalizeWorkspaceResult
  uidForPath?: (absPath: string) => number | undefined
  log?: (message: string) => void
  registerToolExecute?: (listener: ToolExecuteListener) => () => void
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

/**
 * 安装写路径归一包装。返回 disposer；降级模式返回 undefined（不安装）。
 * 非降级但 `ctx.fs` 与 `tools/execute` 均不可用时抛出明确错误。
 */
export function installFsPermissions(
  ctx: FsPermissionsContext,
  deps: FsPermissionsWrapDeps,
): (() => void) | undefined {
  const env = deps.env ?? process.env
  const log = deps.log ?? (() => {})
  if (isDegradedMode(env)) {
    log('fs-permissions-wrap: 降级模式，未安装工作区权限归一包装')
    return undefined
  }

  const normalize = deps.normalize ?? normalizeWorkspaceEntry
  const applyNormalize = (rawPath: string | undefined): void => {
    if (!rawPath || !isAbsolute(rawPath)) return
    if (!isInsideTenantWorkdir(rawPath, deps.tenantRoot)) return
    const uid = deps.uidForPath?.(rawPath)
    const opts: NormalizeWorkspaceOptions = {
      tenantRoot: deps.tenantRoot,
      env,
      log,
      ...(uid !== undefined ? { uid, gid: uid } : {}),
    }
    const normalizeOne = (absPath: string): void => {
      try {
        normalize(absPath, opts)
      } catch (error) {
        log(`fs-permissions-wrap: 归一失败 ${absPath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    normalizeOne(rawPath)
    // M-4：上游 publish 以 fs.mkdir(recursive) 创建缺失父目录（0755/root），
    // 需自 dirname(target) 向上逐级归一，账号根/.tmp→0700，其余目录→0755，失败仅记录。
    const root = resolve(deps.tenantRoot)
    let current = dirname(resolve(rawPath))
    while (current !== root && isInsideTenantWorkdir(current, deps.tenantRoot)) {
      normalizeOne(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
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
      const isMove = MOVE_METHODS.some(m => m === method)
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const receiver = this ?? service
        const result = Reflect.apply(original, receiver, args)
        const runAfter = (): void => {
          if (isMove) {
            const destination = targetPathOf(service, args[1])
            applyNormalize(destination)
          } else {
            const target = targetPathOf(service, args[0])
            applyNormalize(target)
          }
        }
        if (isThenable(result)) {
          return Promise.resolve(result).then((value) => {
            runAfter()
            return value
          })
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
      return () => {
        for (const entry of originals) {
          try {
            if (entry.hadOwn) Reflect.set(service, entry.method, entry.value)
            else Reflect.deleteProperty(service, entry.method)
          } catch {
            // 恢复失败仅记录，不覆盖原始异常。
          }
        }
      }
    }
  }

  // 退路：包装 tools/execute
  const on = typeof ctx.on === 'function' ? ctx.on as OnLike : undefined
  const register = deps.registerToolExecute
    ?? (on
      ? (listener: ToolExecuteListener) => on('tools/execute', listener, { global: true })
      : undefined)
  if (!register) {
    throw new Error('fs-permissions-wrap: ctx.fs 不可包装且 tools/execute 退路不可用，拒绝静默跳过')
  }
  const listener: ToolExecuteListener = async (exec, next) => {
    const result = await next()
    for (const path of pathsFromToolResult(exec, result)) applyNormalize(path)
    return result
  }
  const dispose = register(listener)
  if (typeof dispose !== 'function') {
    throw new Error('fs-permissions-wrap: tools/execute 退路注册未返回 disposer')
  }
  return dispose
}
