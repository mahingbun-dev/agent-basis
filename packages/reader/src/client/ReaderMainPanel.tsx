/**
 * 共读的宿主 main keyed 面板(独立阅读页的承载层)与 Office/PDF 全屏预览浮层宿主。
 *
 * `main` 槽是 root scope、不绑定会话(ui-layout 契约);当前共读目标来自
 * 入口按钮写入的模块状态(state.ts)。面板按目标模式分派:
 * - page(文本类):保留共读子会话引用 → SessionProvider 切到子会话作用域 →
 *   renderSlot('eterna.reader.page') 渲染完整阅读页(含对话输入条);
 * - overlay(Office/PDF):入口直接进宿主全屏预览,本组件经 shell.overlay 只渲染
 *   悬浮输入条 + 聊天窗,主面板不被选中。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { setActiveReading, useActiveReading } from './state.ts'
import type { ActiveReading } from './state.ts'
import type {
  LayoutFace, ReaderSessionStandardProps, RemoteFace, SessionRefFace, SessionsFace, SidebarRightFace,
} from './client-types.ts'
import { ReaderDock } from './Dock.tsx'
import { useReaderChat } from './chat.tsx'

/** 阅读页在 main 槽的 key(与 READER_PANEL_ID 同值;导出供门禁/测试断言)。 */
export const READER_PANEL_ID = 'eterna-reader'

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
    sessions.refreshProjections(parent).catch(() => undefined).then(() => {
      if (cancelled) return
      try {
        held = sessions.retain(child, { source: 'readerPanel' })
        if (!cancelled) setReference(held)
      } catch {
        // 子会话暂不可解析:留在加载态;下次切换/重试再取。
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

/** 空态(没从文件预览进入共读时)。 */
function ReaderEmpty({ title, hint }: { readonly title: string; readonly hint: string }): ReactElement {
  return (
    <div className="et-reader-empty" data-eterna-reader-empty>
      <h1>{title}</h1>
      <p>{hint}</p>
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

  const exit = useCallback((): void => {
    setActiveReading(undefined)
    services?.layout.selectPanel(null)
  }, [services])

  if (pageActive === undefined) {
    return <ReaderEmpty title="共读" hint="还没有打开要共读的文件。请在右侧栏打开一个文件,然后点预览头部的「共读」。" />
  }
  if (SessionProvider === undefined || renderSlot === undefined) {
    return <ReaderEmpty title="共读" hint="共读页面暂时不可用(宿主槽位未就绪),请刷新页面后重试。" />
  }
  if (reference === undefined) {
    return (
      <section className="et-reader-page" data-eterna-reader-page aria-busy="true">
        <p className="et-reader-loading" style={{ padding: 'var(--et-space-8) var(--et-gutter)' }}>正在打开共读会话…</p>
      </section>
    )
  }
  return (
    <SessionProvider
      session={reference}
      empty={() => <ReaderEmpty title="共读会话不可用" hint="共读会话可能已被清理。请返回后重新打开文件。" />}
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

  const exit = useCallback((): void => {
    setActiveReading(undefined)
    services?.sidebarRight.exitFullscreen()
  }, [services])

  if (overlayActive === undefined || SessionProvider === undefined || renderSlot === undefined || reference === undefined) {
    return null
  }
  return (
    <div className="et-reader-overlay-root" data-eterna-reader-overlay>
      <SessionProvider session={reference} empty={() => null}>
        {renderSlot('eterna.reader.overlay', { active: overlayActive, onExit: exit })}
      </SessionProvider>
    </div>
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
    />
  )
}
