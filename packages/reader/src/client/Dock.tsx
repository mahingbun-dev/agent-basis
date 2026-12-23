/**
 * 共读的悬浮输入条 + 聊天窗(自研阅读页内与 Office/PDF 全屏预览浮层共用)。
 *
 * 结构照批准的原型:上方上下文标签 → 聊天窗(可展开)→ 输入条
 * (退出[仅浮层] / + 添加上下文 / 输入框 / 修改开关 / 聊天窗开关 / 发送)。
 * 发送走宿主会话输入机(标准 props inputActions.setDraft + submit),消息
 * 历史由上游 conversation.content 渲染。
 */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import { describeReaderError, setReaderModify } from './api.ts'
import { ChatConversation, fileChipOf } from './chat.tsx'
import type { ReaderChatState } from './chat.tsx'
import { modifySupported } from '../file-kind.ts'
import { patchActiveReading } from './state.ts'
import type { ActiveReading } from './state.ts'
import type { ReaderSessionStandardProps } from './client-types.ts'

export interface ReaderDockProps {
  readonly active: ActiveReading
  readonly session: ReaderSessionStandardProps
  readonly chat: ReaderChatState
  readonly chatOpen: boolean
  readonly onChatOpenChange: (open: boolean) => void
  /** 浮层模式(Office/PDF 全屏预览上):在输入条左侧显示「退出共读」。 */
  readonly overlay?: boolean
  readonly onExit?: () => void
  /** 是否正在生成回复(聊天窗头部提示)。 */
  readonly running?: boolean
}

/** 悬浮输入条 + 聊天窗。 */
export function ReaderDock(props: ReaderDockProps): ReactElement {
  const { active, session, chat, chatOpen, onChatOpenChange, overlay = false, onExit, running = false } = props
  const [input, setInput] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [modifyBusy, setModifyBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error: boolean } | undefined>(undefined)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const modifiedRef = useRef(false)

  const supported = modifySupported(active.kind)
  const modify = active.modify

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (event: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [menuOpen])

  // 修改开关失败提示 3 秒后自动消失。
  useEffect(() => {
    if (note === undefined || !note.error) return
    const timer = setTimeout(() => { setNote(undefined) }, 4000)
    return () => { clearTimeout(timer) }
  }, [note])

  const submit = (): void => {
    const text = input.trim()
    if (text === '') return
    if (!chat.send(text)) {
      setNote({ text: '共读会话尚未就绪,请稍后再试。', error: true })
      return
    }
    setInput('')
    onChatOpenChange(true)
    setNote(undefined)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  const toggleModify = (): void => {
    if (!supported || modifyBusy || modifiedRef.current) return
    const next = !modify
    modifiedRef.current = true
    setModifyBusy(true)
    setNote(undefined)
    setReaderModify(active.parentSessionId, active.childSessionId, next)
      .then((applied) => {
        patchActiveReading({ modify: applied })
        setNote({ text: applied ? '已开启修改:AI 可以对文件进行改写。' : '已关闭修改:恢复只读。', error: false })
      })
      .catch((error: unknown) => { setNote({ text: describeReaderError(error), error: true }) })
      .finally(() => {
        modifiedRef.current = false
        setModifyBusy(false)
      })
  }

  const fileChip = fileChipOf(active)
  const hasFileChip = chat.chips.some(chip => chip.id === fileChip.id)
  const blank = session.useSession?.(s => s.blank) ?? false

  const lockTitle = !supported
    ? 'PDF / 图片暂不支持修改,只能讨论'
    : modify ? '关闭后 AI 不可修改文件' : '开启后 AI 可以修改文件'

  return (
    <div className={overlay ? 'et-reader-dock et-reader-overlay-dock' : 'et-reader-dock et-reader-dock-fixed'} data-eterna-reader-dock>
      {chat.chips.length > 0 && (
        <div className="et-reader-chips" aria-label="共读上下文">
          {chat.chips.map((chip) => (
            <span key={chip.id} className="et-reader-chip" title={chip.text}>
              <Icon name={chip.kind === 'file' ? 'document' : 'comment'} size={14} />
              <span>{chip.label}</span>
              <button type="button" aria-label={`移除上下文 ${chip.label}`} onClick={() => { chat.removeChip(chip.id) }}>
                <Icon name="close" size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      {chatOpen && (
        <div className="et-reader-chat" role="region" aria-label="共读对话">
          <div className="et-reader-chat-head">
            <strong>共读</strong>
            {running ? <span className="et-reader-tag">回复中</span> : null}
            <button type="button" className="et-reader-ibtn" aria-label="收起聊天窗" onClick={() => { onChatOpenChange(false) }}>
              <Icon name="close" size={16} />
            </button>
          </div>
          <div className="et-reader-chat-body">
            {blank
              ? (
                <div className="et-reader-chat-empty">
                  <p>可以就整份文档提问,也可以选中一段文字再问。</p>
                  <button
                    type="button"
                    className="et-reader-suggest"
                    onClick={() => {
                      if (chat.send('请总结这份文档的主要内容与要点。')) onChatOpenChange(true)
                    }}
                  >
                    <Icon name="document" size={14} />总结这份文档
                  </button>
                </div>
                )
              : <ChatConversation session={session} />}
          </div>
        </div>
      )}

      {menuOpen && (
        <div className="et-reader-menu" role="menu" aria-label="添加上下文" ref={menuRef}>
          <button
            type="button"
            role="menuitem"
            disabled={hasFileChip}
            onClick={() => { chat.addChip(fileChip); setMenuOpen(false) }}
          >
            <Icon name="document" size={14} />当前文件<small>{hasFileChip ? '已加入' : active.fileName}</small>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={chat.lastSelection === undefined}
            onClick={() => {
              if (chat.lastSelection !== undefined) chat.addChip(chat.lastSelection)
              setMenuOpen(false)
            }}
          >
            <Icon name="comment" size={14} />最近选中的文字<small>{chat.lastSelection === undefined ? '暂无' : `${chat.lastSelection.text.length} 字`}</small>
          </button>
        </div>
      )}

      {note !== undefined && (
        <p className="et-reader-dock-note" data-tone={note.error ? 'error' : 'info'} role="status">{note.text}</p>
      )}

      <div className="et-reader-bar">
        {overlay && onExit !== undefined && (
          <button type="button" className="et-reader-ibtn" aria-label="退出共读" title="退出共读" onClick={onExit}>
            <Icon name="chevron-left" size={18} />
          </button>
        )}
        <button
          type="button"
          className="et-reader-ibtn"
          aria-label="添加上下文"
          aria-expanded={menuOpen}
          onClick={() => { setMenuOpen(open => !open) }}
        >
          <Icon name="plus" size={18} />
        </button>
        <input
          type="text"
          aria-label="向共读提问"
          placeholder="就这份文档提问，或选中文字加入讨论"
          autoComplete="off"
          value={input}
          onChange={(event) => { setInput(event.target.value) }}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="et-reader-lock"
          aria-pressed={modify}
          aria-label={supported ? (modify ? '允许修改:开' : '允许修改:关') : '当前文件不支持修改'}
          title={lockTitle}
          disabled={!supported || modifyBusy}
          onClick={toggleModify}
        >
          <Icon name={modify ? 'edit' : 'eye'} size={16} />
          <span className="et-reader-lock-lbl">{!supported ? '只读' : modify ? '可修改' : '只读'}</span>
        </button>
        <button
          type="button"
          className="et-reader-ibtn"
          aria-label={chatOpen ? '收起聊天窗' : '展开聊天窗'}
          aria-expanded={chatOpen}
          onClick={() => { onChatOpenChange(!chatOpen) }}
        >
          <Icon name="comment" size={18} />
        </button>
        <button
          type="button"
          className="et-reader-send"
          aria-label="发送"
          disabled={input.trim() === ''}
          onClick={submit}
        >
          <Icon name="arrow-right" size={18} />
        </button>
      </div>
    </div>
  )
}
