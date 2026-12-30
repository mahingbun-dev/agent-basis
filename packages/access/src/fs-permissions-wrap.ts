/**
 * P0-1 写路径权限归一包装（`ctx.fs` 优先，`tools/execute` 退路）。
 *
 * 优先包装 `ctx.fs` 服务的写入方法（writeText/writeBytes/editText/patchText/moveFile），
 * 在成功返回后调用 `normalizeWorkspaceEntry` 归一权限/属主；
 * `ctx.fs` 不可包装时退路为包装 `tools/execute` 的 write/edit/apply_patch；
 * 两路均不可行时抛错（不静默跳过）。降级模式不安装。
 */
import { isAbsolute } from 'node:path'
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
  on?: OnLike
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

function extractToolPaths(exec: ToolExecutionLike): string[] {
  const name = typeof exec.name === 'string' ? exec.name : ''
  const args = exec.arguments
  if (!args || typeof args !== 'object') return []
  const record = args as Record<string, unknown>
  if (name === 'write' || name === 'edit') {
    const filePath = record['file_path']
    return typeof filePath === 'string' && isAbsolute(filePath) ? [filePath] : []
  }
  if (name === 'apply_patch') {
    const input = typeof record['input'] === 'string'
      ? record['input']
      : typeof record['patch'] === 'string'
        ? record['patch']
        : ''
    const paths: string[] = []
    const pattern = /^\*\*\* (?:Add File|Update File|Move to|Delete File): (.+)$/gmu
    for (const match of input.matchAll(pattern)) {
      const raw = (match[1] ?? '').trim()
      if (raw.length > 0 && isAbsolute(raw)) paths.push(raw)
    }
    return paths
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
    try {
      const uid = deps.uidForPath?.(rawPath)
      const opts: NormalizeWorkspaceOptions = {
        tenantRoot: deps.tenantRoot,
        env,
        log,
        ...(uid !== undefined ? { uid, gid: uid } : {}),
      }
      normalize(rawPath, opts)
    } catch (error) {
      log(`fs-permissions-wrap: 归一失败 ${rawPath}: ${error instanceof Error ? error.message : String(error)}`)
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
  const on = ctx.on
  const register = deps.registerToolExecute
    ?? (typeof on === 'function'
      ? (listener: ToolExecuteListener) => on('tools/execute', listener, { global: true })
      : undefined)
  if (!register) {
    throw new Error('fs-permissions-wrap: ctx.fs 不可包装且 tools/execute 退路不可用，拒绝静默跳过')
  }
  const listener: ToolExecuteListener = async (exec, next) => {
    const result = await next()
    for (const path of extractToolPaths(exec)) applyNormalize(path)
    return result
  }
  const dispose = register(listener)
  if (typeof dispose !== 'function') {
    throw new Error('fs-permissions-wrap: tools/execute 退路注册未返回 disposer')
  }
  return dispose
}
