/**
 * 共读导航的单一入口:打开文件进入共读、离开共读、聊天里文件链接的跳转。
 *
 * 为什么集中在这里:入口按钮、阅读页返回、浮层退出、聊天链接跳转都要改
 * 「当前共读状态 + 宿主主面板/右侧栏全屏」两件事,散在各组件里容易漏掉
 * 模式切换(文本页 ↔ Office 浮层)时的清理。
 */
import { describeReaderError, openReader } from './api.ts'
import { fileNameOf, kindOf, usesHostPreview } from '../file-kind.ts'
import { getActiveReading, patchActiveReading, setActiveReading } from './state.ts'
import type { ActiveReading, ReaderMode } from './state.ts'
import type { LayoutFace, SidebarRightFace } from './client-types.ts'

/** 阅读页在 main 槽的 key(与 host 侧无关;全客户端唯一)。 */
export const READER_PANEL_ID = 'eterna-reader'

/** 导航依赖的宿主面(apply 时绑定)。 */
export interface ReaderNavigationServices {
  readonly layout: LayoutFace
  readonly sidebarRight: SidebarRightFace
}

let services: ReaderNavigationServices | undefined

/** 绑定导航服务(插件 apply 时调用一次)。 */
export function bindReaderNavigation(next: ReaderNavigationServices): void {
  services = next
}

/** 取已绑定的导航服务(测试/诊断用)。 */
export function readerNavigationServices(): ReaderNavigationServices | undefined {
  return services
}

/** 进入共读的结果。 */
export type EnterReaderOutcome =
  | { readonly ok: true; readonly active: ActiveReading }
  | { readonly ok: false; readonly message: string }

/**
 * 打开某文件进入共读:创建/复用共读子会话,写 active 状态,并切换宿主呈现
 * (文本类 → main 阅读页;Office/PDF 等 → 右侧栏全屏预览 + 浮层输入条)。
 * @param parentSessionId - 主会话 id。
 * @param filePath - 文件路径(绝对路径)。
 * @param options - 可选定位行号(聊天文件链接的 #L 片段)。
 */
export async function enterReaderForFile(
  parentSessionId: string,
  filePath: string,
  options: { readonly targetLine?: number } = {},
): Promise<EnterReaderOutcome> {
  try {
    const result = await openReader(parentSessionId, filePath)
    const kind = kindOf(filePath)
    const mode: ReaderMode = usesHostPreview(kind) ? 'overlay' : 'page'
    const active: ActiveReading = {
      mode,
      parentSessionId,
      childSessionId: result.sessionId,
      filePath,
      fileName: fileNameOf(filePath),
      kind,
      modify: result.modify,
      ...options.targetLine !== undefined && options.targetLine > 0 ? { targetLine: options.targetLine } : {},
      ...result.workspaceRoot === undefined ? {} : { workspaceRoot: result.workspaceRoot },
    }
    setActiveReading(active)
    if (mode === 'overlay') services?.sidebarRight.enterFullscreen()
    else services?.layout.selectPanel(READER_PANEL_ID)
    return { ok: true, active }
  } catch (error) {
    return { ok: false, message: describeReaderError(error) }
  }
}

/** 离开共读:清空状态并恢复宿主(normal 面板 / 退出全屏)。 */
export function leaveReader(): void {
  const active = getActiveReading()
  setActiveReading(undefined)
  if (active?.mode === 'overlay') services?.sidebarRight.exitFullscreen()
  services?.layout.selectPanel(null)
}

/**
 * 聊天里点击文件链接:同文件则定位行号,不同文件则进入该文件的共读。
 * @param current - 当前共读目标。
 * @param filePath - 解析出的目标文件绝对路径。
 * @param targetLine - 可选行号(1 起)。
 * @returns 成功/失败(失败给中文消息,供输入条下提示)。
 */
export async function openFileFromChatLink(
  current: ActiveReading,
  filePath: string,
  targetLine?: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const normalize = (path: string): string => path.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (normalize(filePath) === normalize(current.filePath)) {
    patchActiveReading({ ...targetLine === undefined ? {} : { targetLine } })
    return { ok: true }
  }
  const outcome = await enterReaderForFile(current.parentSessionId, filePath, targetLine === undefined ? {} : { targetLine })
  return outcome.ok ? { ok: true } : { ok: false, message: outcome.message }
}
