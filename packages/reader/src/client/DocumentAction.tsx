/**
 * 文件预览头部的「共读」入口(sidebar.right.tab.document.actions,list/session 槽)。
 *
 * owner 给 absolutePath(宿主路径),标准 props 给 sessionId。点击后经 navigation
 * 的 enterReaderForFile:调 `/access/api/reader/open` 拿到(或创建)共读子会话,
 * 写 active 状态并切换宿主呈现(文本类 → main 阅读页;Office/PDF 等 → 全屏预览浮层)。
 */
import { useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import { enterReaderForFile } from './navigation.ts'

export interface DocumentActionProps {
  /** 标准会话 props(本 prefix 文件预览所在会话)。 */
  readonly sessionId?: string | undefined
  /** owner props:文件在工作区的绝对路径。 */
  readonly absolutePath?: string
}

/** 预览头部的「共读」按钮。 */
export function ReaderDocumentAction(props: DocumentActionProps): ReactElement {
  const { sessionId, absolutePath } = props
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const enter = async (): Promise<void> => {
    if (busy) return
    if (typeof sessionId !== 'string' || sessionId === '' || typeof absolutePath !== 'string' || absolutePath === '') {
      setError('缺少会话或文件路径,无法进入共读')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const outcome = await enterReaderForFile(sessionId, absolutePath)
      if (!outcome.ok) setError(outcome.message)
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
