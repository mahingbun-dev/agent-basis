/**
 * 文件预览头部的「共读」入口(sidebar.right.tab.document.actions,list/session 槽)。
 *
 * owner 给 absolutePath(宿主路径),标准 props 给 sessionId。点击后:
 * 1. 调 `/access/api/reader/open` 拿到(或创建)本「主会话 + 文件」的共读子会话;
 * 2. 文本类 → 写 active 状态并 `layout.selectPanel('eterna-reader')` 进独立阅读页;
 *    Office/PDF 等 → 写 active 状态并 `sidebarRight.enterFullscreen()` 让上游预览
 *    铺满,悬浮输入条经 shell.overlay 浮在其上(计划书的探针备选路径)。
 */
import { useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import { describeReaderError, openReader } from './api.ts'
import { fileNameOf, kindOf, usesHostPreview } from '../file-kind.ts'
import { setActiveReading } from './state.ts'
import { READER_PANEL_ID } from './ReaderMainPanel.tsx'
import type { ReaderServices } from './ReaderMainPanel.tsx'

export interface DocumentActionProps {
  /** 标准会话 props(本 prefix 文件预览所在会话)。 */
  readonly sessionId?: string | undefined
  /** owner props:文件在工作区的绝对路径。 */
  readonly absolutePath?: string
  readonly services?: ReaderServices
}

/** 预览头部的「共读」按钮。 */
export function ReaderDocumentAction(props: DocumentActionProps): ReactElement {
  const { sessionId, absolutePath, services } = props
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const enter = async (): Promise<void> => {
    if (busy) return
    if (typeof sessionId !== 'string' || sessionId === '' || typeof absolutePath !== 'string' || absolutePath === '') {
      setError('缺少会话或文件路径,无法进入共读')
      return
    }
    if (services === undefined) {
      setError('共读服务未就绪')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const result = await openReader(sessionId, absolutePath)
      const kind = kindOf(absolutePath)
      const mode = usesHostPreview(kind) ? 'overlay' : 'page'
      setActiveReading({
        mode,
        parentSessionId: sessionId,
        childSessionId: result.sessionId,
        filePath: absolutePath,
        fileName: fileNameOf(absolutePath),
        kind,
        modify: result.modify,
      })
      if (mode === 'overlay') {
        services.sidebarRight.enterFullscreen()
      } else {
        services.layout.selectPanel(READER_PANEL_ID)
      }
    } catch (reason: unknown) {
      setError(describeReaderError(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span>
      <button
        type="button"
        className="et-reader-entry"
        data-eterna-reader-entry
        disabled={busy}
        aria-busy={busy}
        onClick={() => { void enter() }}
      >
        <Icon name="comment" size={14} />{busy ? '打开中…' : '共读'}
      </button>
      {error !== undefined && <span className="et-reader-entry-error" role="alert">{error}</span>}
    </span>
  )
}
