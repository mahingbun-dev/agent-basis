/**
 * 浏览器半边的「当前共读」状态:哪个父会话、哪个文件、哪个共读子会话、
 * 以哪种呈现(自研阅读页 / 宿主全屏预览 + 浮层输入条)。
 *
 * 为什么不走 main 槽 props:宿主 `main` 槽是 root scope,不绑定会话
 * (ui-layout:「other keys receive no Session binding」)——入口按钮在
 * 右栏文件预览头(session scope),点击时把目标写进这里,主面板读它。
 *
 * 持久化到 sessionStorage:刷新页面后回到同一个共读页(浏览器标签页内)。
 * 跨标签页不共享;读失败一律当无状态(不炸)。
 */
import { useSyncExternalStore } from 'react'
import type { ReaderFileKind } from '../file-kind.ts'

/** 共读呈现模式。 */
export type ReaderMode = 'page' | 'overlay'

/** 当前共读目标。 */
export interface ActiveReading {
  readonly mode: ReaderMode
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly filePath: string
  readonly fileName: string
  readonly kind: ReaderFileKind
  readonly modify: boolean
  /** 打开/跳转时要定位到的行号(聊天里的文件链接如 file.md#L23)。 */
  readonly targetLine?: number
  /** 会话工作区根(host open 返回;解析工作区相对链接用)。 */
  readonly workspaceRoot?: string
}

const STORAGE_KEY = 'eterna.reader.active'

function readStored(): ActiveReading | undefined {
  try {
    if (typeof sessionStorage === 'undefined') return undefined
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw === null) return undefined
    const parsed = JSON.parse(raw) as Partial<ActiveReading>
    if (typeof parsed.parentSessionId !== 'string' || typeof parsed.childSessionId !== 'string'
      || typeof parsed.filePath !== 'string' || (parsed.mode !== 'page' && parsed.mode !== 'overlay')) {
      return undefined
    }
    return {
      mode: parsed.mode,
      parentSessionId: parsed.parentSessionId,
      childSessionId: parsed.childSessionId,
      filePath: parsed.filePath,
      fileName: typeof parsed.fileName === 'string' ? parsed.fileName : parsed.filePath.split('/').pop() ?? parsed.filePath,
      kind: typeof parsed.kind === 'string' ? parsed.kind : 'text',
      modify: parsed.modify === true,
      ...typeof parsed.targetLine === 'number' && Number.isFinite(parsed.targetLine) && parsed.targetLine > 0
        ? { targetLine: Math.floor(parsed.targetLine) }
        : {},
      ...typeof parsed.workspaceRoot === 'string' && parsed.workspaceRoot !== ''
        ? { workspaceRoot: parsed.workspaceRoot }
        : {},
    }
  } catch {
    return undefined
  }
}

let current: ActiveReading | undefined = readStored()
const listeners = new Set<() => void>()

function publish(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (current === undefined) sessionStorage.removeItem(STORAGE_KEY)
      else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(current))
    }
  } catch {
    // 存储不可用(隐私模式/配额):内存态照常工作,只是刷新后不恢复。
  }
  for (const listener of [...listeners]) listener()
}

/** 读当前共读目标。 */
export function getActiveReading(): ActiveReading | undefined {
  return current
}

/** 设置当前共读目标(undefined 清空)。 */
export function setActiveReading(next: ActiveReading | undefined): void {
  current = next
  publish()
}

/** 局部更新当前共读目标(例如修改开关变化)。 */
export function patchActiveReading(patch: Partial<ActiveReading>): void {
  if (current === undefined) return
  current = { ...current, ...patch }
  publish()
}

/** 订阅变化(useSyncExternalStore 用;返回取消函数)。 */
export function subscribeActiveReading(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** React 侧读取当前共读目标。 */
export function useActiveReading(): ActiveReading | undefined {
  return useSyncExternalStore(subscribeActiveReading, getActiveReading, () => undefined)
}
