/**
 * @eterna/reader 浏览器半边:三块原生扩展点贡献(无独立页面入口)。
 *
 * 1. `sidebar.right.tab.document.actions`(list/session)——文件预览头部的「共读」按钮;
 * 2. `main` keyed 页 key `eterna-reader`——自研独立阅读页(文本类文件),内部声明
 *    session 子槽 `eterna.reader.page` 以便用 SessionProvider 切到共读子会话作用域;
 * 3. `shell.overlay` list 条目——Office/PDF 走宿主全屏预览时,悬浮输入条与聊天窗
 *    浮在其上(子槽 `eterna.reader.overlay`)。
 *
 * 依赖服务:slots / layout(selectPanel)/ sessions(retain)/ sidebarRight(全屏)/
 * remote(workspaceFiles 分页读)。任一服务缺席整个插件不激活——这些服务在
 * eterna-web / eterna-super 形态恒在(文件预览本身就依赖它们)。
 */
import { injectReaderStyles } from './styles.ts'
import { ReaderDocumentAction } from './DocumentAction.tsx'
import { ReaderMainPanel, ReaderOverlayBody, ReaderOverlayHost, READER_PANEL_ID } from './ReaderMainPanel.tsx'
import { ReaderPageBody } from './ReaderPage.tsx'
import { bindReaderNavigation } from './navigation.ts'
import { getActiveReading } from './state.ts'
import type { ReaderClientContext, SlotsFace } from './client-types.ts'

export const inject = ['slots', 'layout', 'sessions', 'sidebarRight', 'remote', 'remote.workspaceFiles']

/** 文件预览头部动作槽(list/session)。 */
const DOCUMENT_ACTIONS_SLOT = 'sidebar.right.tab.document.actions'
/** 阅读页的会话子槽(声明者是 main 面板条目)。 */
const PAGE_SLOT = 'eterna.reader.page'
/** 全屏预览浮层的会话子槽(声明者是 shell.overlay 条目)。 */
const OVERLAY_SLOT = 'eterna.reader.overlay'

/** 浏览器半边插件体。 */
export function apply(ctx: ReaderClientContext): () => void {
  const disposeStyles = injectReaderStyles()
  const slots: SlotsFace = ctx.slots
  bindReaderNavigation({ layout: ctx.layout, sidebarRight: ctx.sidebarRight })
  const services = {
    layout: ctx.layout,
    sessions: ctx.sessions,
    sidebarRight: ctx.sidebarRight,
    ...ctx.remote === undefined ? {} : { remote: ctx.remote },
  }

  const disposeAction = slots.inject(DOCUMENT_ACTIONS_SLOT, () => slots.register({
    name: DOCUMENT_ACTIONS_SLOT,
    id: 'eterna-reader-action',
    order: 20,
    inject: () => ({ services }),
  }, ReaderDocumentAction as never))

  const disposeMain = slots.inject('main', () => slots.register({
    name: 'main',
    key: READER_PANEL_ID,
    children: { [PAGE_SLOT]: { kind: 'single', scope: 'session' } },
    inject: () => ({ services }),
  }, ReaderMainPanel as never))

  const disposePage = slots.inject(PAGE_SLOT, () => slots.register({
    name: PAGE_SLOT,
  }, ReaderPageBody as never))

  const disposeOverlayHost = slots.inject('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'eterna-reader-overlay',
    order: 60,
    children: { [OVERLAY_SLOT]: { kind: 'single', scope: 'session' } },
    inject: () => ({ services }),
  }, ReaderOverlayHost as never))

  const disposeOverlayBody = slots.inject(OVERLAY_SLOT, () => slots.register({
    name: OVERLAY_SLOT,
  }, ReaderOverlayBody as never))

  // 刷新页面后恢复共读页:sessionStorage 里仍有 active 目标时,自动重新选中
  // 阅读页(page)或重新进入全屏预览(overlay);短暂重试等宿主面板/会话就绪,
  // 用户主动返回会话(leaveReader 清态)后不再触发。
  let restoreTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const restore = (attempt: number): void => {
    if (disposed) return
    const active = getActiveReading()
    if (active === undefined) return
    if (active.mode === 'page') {
      if (document.querySelector('[data-eterna-reader-page], [data-eterna-reader-empty]') !== null) return
      ctx.layout.selectPanel(READER_PANEL_ID)
    } else {
      if (document.querySelector('[data-eterna-reader-overlay]') !== null) return
      const mounted = ctx.sidebarRight.mounted?.getSnapshot()
      if (mounted !== undefined && mounted !== '') ctx.sidebarRight.enterFullscreen()
    }
    if (attempt < 8) restoreTimer = setTimeout(() => { restore(attempt + 1) }, 300)
  }
  restoreTimer = setTimeout(() => { restore(0) }, 200)

  return () => {
    disposed = true
    if (restoreTimer !== undefined) clearTimeout(restoreTimer)
    disposeOverlayBody()
    disposeOverlayHost()
    disposePage()
    disposeMain()
    disposeAction()
    disposeStyles()
  }
}

export { READER_PANEL_ID }
