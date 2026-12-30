/**
 * 调用链会话上下文（AsyncLocalStorage）。
 *
 * 子进程降权包装层只从会话/登录主体解析身份，禁止由 `spec.cwd` 推断账号。
 * `tools/execute` 中间件与 `sandboxPolicy.resolve` 包装在调用链入口写入会话 id，
 * 供嵌套的 `ctx.subprocess.spawn` 读取（如 bash 工具、ripgrep、PTC worker）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

interface CallerContextStore {
  sessionId: string | undefined
}

const storage = new AsyncLocalStorage<CallerContextStore>()

export function runWithCallerSession<T>(sessionId: string | undefined, fn: () => T): T {
  return storage.run({ sessionId }, fn)
}

export function currentCallerSession(): string | undefined {
  return storage.getStore()?.sessionId
}
