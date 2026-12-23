/**
 * 共读的宿主 main keyed 面板(独立阅读页的承载层)与 Office/PDF 全屏预览浮层宿主。
 *
 * `main` 槽是 root scope、不绑定会话(ui-layout 契约);当前共读目标来自
 * 入口按钮写入的模块状态(state.ts)。面板按目标模式分派:
 * - page(文本类):保留共读子会话引用 → SessionProvider 切到子会话作用域 →
 *   renderSlot('eterna.reader.page') 渲染完整阅读页(含对话输入条);
 * - overlay(Office/PDF):入口直接进宿主全屏预览,本组件经 shell.overlay 只渲染
 *   悬浮输入条 + 聊天窗,主面板不被选中。浮层用 portal 挂到 document.body
 *   (宿主 shell.overlay 层 z-index 低于右侧栏全屏面板的浮动/停靠层)。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '@eterna/ui/icons'
import { useActiveReading } from './state.ts'
import type { ActiveReading } from './state.ts'
import type {
  LayoutFace, ReaderSessionStandardProps, RemoteFace, SessionRefFace, SessionsFace, SidebarRightFace,
} from './client-types.ts'
import { ReaderDock } from './Dock.tsx'
import { useReaderChat } from './chat.tsx'
import { leaveReader, READER_PANEL_ID } from './navigation.ts'
import { useSpreadsheetSelection } from './spreadsheet-selection.ts'

export { READER_PANEL_ID }

/** 客户端服务束(apply 注入)。 */
export interface ReaderServices {
  readonly layout: LayoutFace
  readonly sessions: SessionsFace
  readonly sidebarRight: SidebarRightFace
  readonly remote?: RemoteFace
}

/**
 * 持有共读子会话引用(retain);父会话投影先刷一次(子会话可解析性来自父 catalog,
 * 与 adviser resource.ts 同手法)。
 */
function useSessionRef(sessions: SessionsFace | undefined, parent: string | undefined, child: string | undefined): SessionRefFace | undefined {
  const [reference, setReference] = useState<SessionRefFace | undefined>(undefined)
  useEffect(() => {
    setReference(undefined)
    if (sessions === undefined || parent === undefined || child === undefined) return
    let cancelled = false
    let held: SessionRefFace | undefined
    sessions.refreshProjections(parent).catch(() => undefined).then(async () => {
      // 刚由 open 创建的子会话需要等父会话 catalog 投影刷新到（隔离实例实测：
      // 首次进入时 retain 可能因「未知会话」抛错，二次进入即好）——退避重试，
      // 期间周期性再刷一次父会话投影。
      for (let attempt = 0; attempt < 16 && !cancelled; attempt++) {
        try {
          held = sessions.retain(child, { source: 'readerPanel', facets: { conversation: true } })
          if (cancelled) held.release()
          else setReference(held)
          return
        } catch {
          if (attempt % 4 === 3) await sessions.refreshProjections(parent).catch(() => undefined)
          await new Promise<void>((resolve) => { setTimeout(resolve, 250) })
        }
      }
    })
    return () => {
      cancelled = true
      held?.release()
      setReference(undefined)
    }
  }, [sessions, parent, child])
  return reference
}

/** 空态/等待态(带返回会话出口,避免陈旧状态卡死)。 */
function ReaderNotice(props: { readonly title: string; readonly hint: string; readonly busy?: boolean }): ReactElement {
  const exit = useCallback((): void => { leaveReader() }, [])
  return (
    <div className="et-reader-empty" data-eterna-reader-empty aria-busy={props.busy === true ? 'true' : undefined}>
      <h1>{props.title}</h1>
      <p>{props.hint}</p>
      <button type="button" className="et-reader-back" onClick={exit}>
        <Icon name="chevron-left" size={16} />返回会话
      </button>
    </div>
  )
}

export interface ReaderPanelProps {
  readonly services?: ReaderServices
  readonly SessionProvider?: ReaderSessionStandardProps['SessionProvider']
  readonly renderSlot?: (key: string, owner: object) => ReactNode
}

/** main 槽「共读」面板。 */
export function ReaderMainPanel(props: ReaderPanelProps): ReactElement {
  const active = useActiveReading()
  const services = props.services
  const SessionProvider = props.SessionProvider
  const renderSlot = props.renderSlot
  const pageActive = active?.mode === 'page' ? active : undefined
  const reference = useSessionRef(services?.sessions, pageActive?.parentSessionId, pageActive?.childSessionId)

  const exit = useCallback((): void => { leaveReader() }, [])

  if (pageActive === undefined) {
    if (active?.mode === 'overlay') {
      return <ReaderNotice title="共读" hint="当前文件以全屏预览方式共读,请使用浮层输入条;或返回会话退出共读。" />
    }
    return <ReaderNotice title="共读" hint="还没有打开要共读的文件。请在右侧栏打开一个文件,然后点预览头部的「共读」。" />
  }
  if (SessionProvider === undefined || renderSlot === undefined) {
    return <ReaderNotice title="共读" hint="共读页面暂时不可用(宿主槽位未就绪),请刷新页面后重试。" />
  }
  if (reference === undefined) {
    return <ReaderNotice title="共读" hint="正在打开共读会话…" busy />
  }
  return (
    <SessionProvider
      session={reference}
      empty={() => <ReaderNotice title="共读会话不可用" hint="共读会话可能已被清理。请返回后重新打开文件。" />}
    >
      {renderSlot('eterna.reader.page', { active: pageActive, remote: services?.remote, onExit: exit })}
    </SessionProvider>
  )
}

/** shell.overlay 浮层宿主:仅当当前共读目标是 overlay 模式时渲染悬浮输入条。 */
export function ReaderOverlayHost(props: ReaderPanelProps): ReactElement | null {
  const active = useActiveReading()
  const services = props.services
  const SessionProvider = props.SessionProvider
  const renderSlot = props.renderSlot
  const overlayActive = active?.mode === 'overlay' ? active : undefined
  const reference = useSessionRef(services?.sessions, overlayActive?.parentSessionId, overlayActive?.childSessionId)

  const exit = useCallback((): void => { leaveReader() }, [])

  if (overlayActive === undefined || SessionProvider === undefined || renderSlot === undefined || reference === undefined) {
    return null
  }
  // 挂到 document.body:宿主 shell.overlay 层(z-index 20)低于右侧栏全屏面板的
  // 浮动/停靠层,留在槽位里会被预览器盖住(2026-12-23 隔离实例实测)。
  return createPortal(
    <div className="et-reader-overlay-root" data-eterna-reader-overlay>
      <SessionProvider session={reference} empty={() => null}>
        {renderSlot('eterna.reader.overlay', { active: overlayActive, onExit: exit })}
      </SessionProvider>
    </div>,
    document.body,
  )
}

export interface ReaderOverlayBodyProps extends ReaderSessionStandardProps {
  readonly active: ActiveReading
  readonly onExit: () => void
}

/** 浮层模式的输入条正文(session scope:拿得到 inputActions)。 */
export function ReaderOverlayBody(props: ReaderOverlayBodyProps): ReactElement {
  const { active, onExit, ...session } = props
  const chat = useReaderChat(session, active)
  const [chatOpen, setChatOpen] = useState(false)
  const running = session.useSession?.(s => s.running) ?? false
  const cellSelection = useSpreadsheetSelection(active.kind === 'excel')
  return (
    <ReaderDock
      active={active}
      session={session}
      chat={chat}
      chatOpen={chatOpen}
      onChatOpenChange={setChatOpen}
      overlay
      onExit={onExit}
      running={running}
      cellSelection={cellSelection}
    />
  )
}
