/**
 * 共读会话的进程内运行时状态:宿主半边(open/setModify 写入)与 preset 守门行
 * (tools/pre-execute 读取)之间的共享事实源。
 *
 * ## 为什么用模块级 Map 而不是 ctx 服务
 * 守门行挂在预设代际 scope(isolate);实测预设 scope 内 `ctx.reflect.get('eternaReader')`
 * 读不到根 ctx 的 provide(见 packages/adviser/cordis.patch.yml 的 isolate 实证)。
 * 宿主与守门由 DSH bundle loader 在同一 Node 进程内用同一文件 URL 加载,`./state.ts`
 * 只实例化一次——两边 import 同一模块即共享同一张表。失败即 fail-closed:
 * 表里没有的会话,守门拒绝一切写操作(默认只读)。
 *
 * 不做持久化:修改开关是「本次阅读会话内保持」的运行时语义,进程重启后默认关闭;
 * 共读会话本身经父会话 catalog 的 label 恢复(见 service.ts)。
 */

/** 一个共读子会话的运行时状态。 */
export interface ReaderSessionState {
  readonly childSessionId: string
  readonly parentSessionId: string
  /** 打开共读的文件绝对路径(与子会话 cwd 同一工作区)。 */
  readonly filePath: string
  /** 会话工作区根(父会话 cwd;备份目录与相对路径解析用;未知为空串)。 */
  readonly workspaceRoot: string
  /** 是否允许修改(输入条上的修改开关;默认 false)。 */
  modify: boolean
}

const states = new Map<string, ReaderSessionState>()

/** 登记/刷新一个共读子会话(已存在则保留 modify 值,只更新路径等不可变字段)。 */
export function registerReaderState(input: {
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly filePath: string
  readonly workspaceRoot?: string
  readonly modify?: boolean
}): ReaderSessionState {
  const existing = states.get(input.childSessionId)
  if (existing !== undefined) {
    const next: ReaderSessionState = {
      ...existing,
      filePath: input.filePath,
      workspaceRoot: input.workspaceRoot !== undefined && input.workspaceRoot !== '' ? input.workspaceRoot : existing.workspaceRoot,
      modify: input.modify ?? existing.modify,
    }
    states.set(input.childSessionId, next)
    return next
  }
  const created: ReaderSessionState = {
    childSessionId: input.childSessionId,
    parentSessionId: input.parentSessionId,
    filePath: input.filePath,
    workspaceRoot: input.workspaceRoot ?? '',
    modify: input.modify ?? false,
  }
  states.set(input.childSessionId, created)
  return created
}

/** 取某个子会话的共读状态(非共读会话/未登记 → undefined)。 */
export function readerStateOf(childSessionId: string): ReaderSessionState | undefined {
  return states.get(childSessionId)
}

/** 设置修改开关;子会话未登记时返回 undefined(fail-closed)。 */
export function setReaderModify(childSessionId: string, modify: boolean): ReaderSessionState | undefined {
  const existing = states.get(childSessionId)
  if (existing === undefined) return undefined
  const next: ReaderSessionState = { ...existing, modify }
  states.set(childSessionId, next)
  return next
}

/** 注销一个共读子会话(测试与清理用)。 */
export function unregisterReaderState(childSessionId: string): void {
  states.delete(childSessionId)
}

/** 清空整张表(单测隔离用)。 */
export function resetReaderStates(): void {
  states.clear()
}
