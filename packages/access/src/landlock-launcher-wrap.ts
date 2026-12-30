/**
 * Landlock 启动器路径兜底（V-ISO-2；开发 84 §2.1.C/§7.1）。
 *
 * 上游 `dsh-sandbox-local` 经 `@deepseek-ai/node-addon-system` 的固定路径解析
 * `/repo/node_modules/.pnpm/.../bin/landlock-run`，无环境变量覆盖；非降级模式下
 * `/repo` 收 0700（root），降权后的子进程无法执行该路径。Dockerfile 在镜像期把
 * 启动器复制到 `/usr/local/libexec/eterna/landlock-run`（root:root 0755），
 * 此处 wrap `sandbox` 服务的 `confine`，把结果 argv[0] 替换为该副本（存在时）。
 */
import { existsSync } from 'node:fs'
import { basename } from 'node:path'

interface ReflectLike {
  get(name: string, strict?: boolean): unknown
}

export interface LandlockLauncherWrapContext {
  reflect?: ReflectLike
}

export interface LandlockLauncherWrapDeps {
  launcher?: string
  exists?: (path: string) => boolean
  log?: (message: string) => void
}

const DEFAULT_LAUNCHER = '/usr/local/libexec/eterna/landlock-run'

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

function rewriteResult(result: unknown, launcher: string): unknown {
  if (result === null || typeof result !== 'object') return result
  const shape = result as { argv?: unknown }
  if (!Array.isArray(shape.argv) || shape.argv.length === 0) return result
  const argv: unknown[] = shape.argv
  const first: unknown = argv[0]
  if (typeof first !== 'string' || basename(first) !== 'landlock-run') return result
  if (first === launcher) return result
  return { ...shape, argv: [launcher, ...argv.slice(1)] }
}

export function installLandlockLauncherWrap(
  ctx: LandlockLauncherWrapContext,
  deps: LandlockLauncherWrapDeps = {},
): (() => void) | undefined {
  const launcher = deps.launcher ?? DEFAULT_LAUNCHER
  const has = deps.exists ?? existsSync
  const log = deps.log ?? (() => {})
  if (!has(launcher)) {
    log(`landlock-launcher-wrap: 兜底启动器不存在，保持上游路径（${launcher}）`)
    return undefined
  }
  const sandbox = ctx.reflect?.get('sandbox', false)
  if (!sandbox || typeof sandbox !== 'object') {
    log('landlock-launcher-wrap: sandbox 服务不可用，跳过安装')
    return undefined
  }
  const service = sandbox as { confine?: (...args: unknown[]) => unknown; [key: string]: unknown }
  if (typeof service.confine !== 'function') {
    log('landlock-launcher-wrap: sandbox.confine 不可用，跳过安装')
    return undefined
  }
  const original = service.confine
  const hadOwn = Object.prototype.hasOwnProperty.call(service, 'confine')
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const receiver = this ?? service
    const result = Reflect.apply(original, receiver, args)
    if (isThenable(result)) {
      return Promise.resolve(result).then(value => rewriteResult(value, launcher))
    }
    return rewriteResult(result, launcher)
  }
  try {
    service.confine = wrapped
  } catch {
    log('landlock-launcher-wrap: sandbox.confine 不可写，跳过安装')
    return undefined
  }
  return () => {
    try {
      if (hadOwn) service.confine = original
      else delete service.confine
    } catch {
      // 恢复失败不覆盖原始异常。
    }
  }
}
