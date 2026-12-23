/**
 * 共读的悬浮输入条 + 聊天窗(自研阅读页内与 Office/PDF 全屏预览浮层共用)。
 *
 * 结构:上下文标签 → 聊天窗(头部:模型/撤销/收起;模型条;改动卡片;建议;消息)
 * → 选中单元格条(Excel 浮层)→ 输入条(退出[仅浮层]/+ 添加/输入框/修改开关/聊天窗/发送)。
 * 发送走宿主会话输入机(inputActions.setDraft + submit);消息历史由上游
 * conversation.content 渲染;聊天里的文件链接在本组件拦截并直接跳转共读。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import {
  describeReaderError,
  listReaderBackups,
  restoreReaderBackup,
  setReaderModify,
  type ReaderBackupInfo,
} from './api.ts'
import { ChatConversation, fileChipOf, selectionChip } from './chat.tsx'
import type { ReaderChatState } from './chat.tsx'
import { modifySupported } from '../file-kind.ts'
import { patchActiveReading } from './state.ts'
import type { ActiveReading } from './state.ts'
import type { ReaderSessionStandardProps } from './client-types.ts'
import { ReaderModelPicker } from './ReaderModelPicker.tsx'
import { parseChatFileLink } from './file-links.ts'
import { openFileFromChatLink } from './navigation.ts'
import type { LineDiffSummary } from './text-diff.ts'

/** Excel 选区(浮层里从 FortuneSheet 读到的当前单元格范围)。 */
export interface SpreadsheetCellSelection {
  readonly address: string
  readonly sheet: string
  readonly value?: string
}

export interface ReaderDockProps {
  readonly active: ActiveReading
  readonly session: ReaderSessionStandardProps
  readonly chat: ReaderChatState
  readonly chatOpen: boolean
  readonly onChatOpenChange: (open: boolean) => void
  /** 浮层模式(Office/PDF 全屏预览上):在输入条左侧显示「退出共读」。 */
  readonly overlay?: boolean | undefined
  readonly onExit?: (() => void) | undefined
  /** 是否正在生成回复(聊天窗头部提示)。 */
  readonly running?: boolean | undefined
  /** Excel 浮层当前选中单元格(加入上下文入口)。 */
  readonly cellSelection?: SpreadsheetCellSelection | undefined
  /** 文本类文件被恢复/重读后通知父组件重载正文。 */
  readonly onRestored?: (() => void) | undefined
  /** 文本类文件改动摘要(改动卡片)。 */
  readonly change?: LineDiffSummary | undefined
  readonly onDismissChange?: (() => void) | undefined
}

const SUGGESTIONS: ReadonlyArray<{ readonly label: string; readonly prompt: string }> = [
  { label: '总结这份文档', prompt: '请总结这份文档的主要内容与要点。' },
  { label: '列出关键要点', prompt: '请列出这份文档的关键要点。' },
  { label: '找出可改进之处', prompt: '请找出这份文档中值得改进或需要核实的地方。' },
]

/** 悬浮输入条 + 聊天窗。 */
export function ReaderDock(props: ReaderDockProps): ReactElement {
  const {
    active, session, chat, chatOpen, onChatOpenChange, overlay = false, onExit,
    running = false, cellSelection, onRestored, change, onDismissChange,
  } = props
  const [input, setInput] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [modifyBusy, setModifyBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error: boolean } | undefined>(undefined)
  const [backups, setBackups] = useState<readonly ReaderBackupInfo[]>([])
  const [confirmUndo, setConfirmUndo] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [backupNotice, setBackupNotice] = useState<string | undefined>(undefined)
  const [dismissedBackupNotice, setDismissedBackupNotice] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const chatRef = useRef<HTMLDivElement | null>(null)
  const modifiedRef = useRef(false)
  const latestBackupRef = useRef<string | undefined>(undefined)
  const previousRunning = useRef(running)
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const supported = modifySupported(active.kind)
  const modify = active.modify
  const blank = session.useSession?.(s => s.blank) ?? false
  // 对话流节点数(用于判断是否仍是「刚开始」:只有开场轮时显示快捷提问建议)。
  const [flowCount, setFlowCount] = useState(0)

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (event: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [menuOpen])

  useEffect(() => {
    if (note === undefined || !note.error) return
    const timer = setTimeout(() => { setNote(undefined) }, 4000)
    return () => { clearTimeout(timer) }
  }, [note])

  useEffect(() => () => { if (confirmTimer.current !== undefined) clearTimeout(confirmTimer.current) }, [])

  // 备份列表:聊天窗打开时刷新;AI 回合结束时刷新并检测新备份(提示"已自动备份")。
  const refreshBackups = useCallback((announceNew: boolean): void => {
    listReaderBackups(active.parentSessionId, active.childSessionId)
      .then((rows) => {
        const latest = rows[0]?.id
        if (announceNew && latest !== undefined && latest !== latestBackupRef.current) {
          setBackupNotice(`文件已修改,已自动备份 ← ${rows[0]?.fileName ?? ''}`)
          setDismissedBackupNotice(false)
        }
        latestBackupRef.current = latest
        setBackups(rows)
      })
      .catch(() => { /* 备份列表失败不阻断对话 */ })
  }, [active.parentSessionId, active.childSessionId])

  useEffect(() => {
    if (!chatOpen) {
      setConfirmUndo(false)
      return
    }
    refreshBackups(false)
  }, [chatOpen, refreshBackups])
  useEffect(() => {
    if (!chatOpen) return
    const read = (): void => {
      const flow = chatRef.current?.querySelector('[data-chat-flow]')
      setFlowCount(flow !== null && flow !== undefined ? flow.children.length : 0)
    }
    read()
    const timer = setInterval(read, 600)
    return () => { clearInterval(timer) }
  }, [chatOpen])


  useEffect(() => {
    if (previousRunning.current && !running) {
      refreshBackups(true)
    }
    previousRunning.current = running
  }, [running, refreshBackups])

  // 聊天里的文件链接:捕获点击并直接进阅读页/浮层(避免宿主默认的右栏预览行为)。
  useEffect(() => {
    if (!chatOpen) return
    const node = chatRef.current
    if (node === null) return
    const onClick = (event: MouseEvent): void => {
      const element = event.target instanceof Element ? event.target : null
      if (element === null) return
      let parsed: ReturnType<typeof parseChatFileLink>
      const anchor = element.closest('a[href]')
      if (anchor !== null) {
        const href = anchor.getAttribute('href') ?? ''
        parsed = parseChatFileLink(href, active.filePath, anchor.textContent ?? undefined, active.workspaceRoot)
      } else {
        // 上游聊天把文件引用渲染成按钮(class 含 fileLink/fileMention,title 为绝对路径),
        // 拦截它们的点击并直接进共读(默认行为是打开右栏预览)。
        const button = element.closest('button')
        const cls = button !== null ? (button.className || '').toString() : ''
        const title = button?.getAttribute('title') ?? ''
        const isFileLink = /fileLink|fileMention/.test(cls) || title.startsWith('/')
        if (button === null || !isFileLink) return
        const text = (button.textContent ?? '').trim()
        parsed = parseChatFileLink(title !== '' ? title : text, active.filePath, text, active.workspaceRoot)
      }
      if (parsed === undefined) return
      event.preventDefault()
      event.stopPropagation()
      void openFileFromChatLink(active, parsed.path, parsed.line).then((outcome) => {
        if (!outcome.ok) setNote({ text: outcome.message, error: true })
      })
    }
    node.addEventListener('click', onClick, true)
    return () => { node.removeEventListener('click', onClick, true) }
  }, [chatOpen, active, active.filePath])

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
    setDismissedBackupNotice(true)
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

  const armUndo = (): void => {
    if (confirmTimer.current !== undefined) clearTimeout(confirmTimer.current)
    setConfirmUndo(true)
    confirmTimer.current = setTimeout(() => { setConfirmUndo(false) }, 3000)
  }

  const undoLast = (): void => {
    if (!confirmUndo) { armUndo(); return }
    if (confirmTimer.current !== undefined) clearTimeout(confirmTimer.current)
    setConfirmUndo(false)
    const latest = backups[0]
    if (latest === undefined || restoring) return
    setRestoring(true)
    setNote(undefined)
    restoreReaderBackup(active.parentSessionId, active.childSessionId, latest.id)
      .then((result) => {
        setNote({ text: `已恢复修改前版本:${result.fileName || latest.fileName}`, error: false })
        setBackupNotice(undefined)
        onRestored?.()
        refreshBackups(false)
      })
      .catch((error: unknown) => { setNote({ text: describeReaderError(error), error: true }) })
      .finally(() => { setRestoring(false) })
  }

  const fileChip = fileChipOf(active)
  const hasFileChip = chat.chips.some(chip => chip.id === fileChip.id)
  const openChat = (): void => { if (!chatOpen) onChatOpenChange(true) }
  const sendSuggestion = (prompt: string, extraChips: readonly ReturnType<typeof selectionChip>[] = []): void => {
    if (chat.send(prompt, extraChips)) openChat()
  }

  const cellChip = cellSelection === undefined
    ? undefined
    : selectionChip(
      `工作表「${cellSelection.sheet === '' ? '当前' : cellSelection.sheet}」,单元格 ${cellSelection.address}${cellSelection.value !== undefined && cellSelection.value !== '' ? `,当前值:${cellSelection.value}` : ''}`,
      cellSelection.sheet === '' ? `单元格 ${cellSelection.address}` : `${cellSelection.sheet}!${cellSelection.address}`,
    )
  const hasCellChip = cellChip !== undefined && chat.chips.some(chip => chip.id === cellChip.id)
  const showChange = change !== undefined
  const showBackupNotice = !showChange && backupNotice !== undefined && !dismissedBackupNotice
  const showSuggestions = flowCount <= 2

  const lockTitle = !supported
    ? 'PDF / 图片暂不支持修改,只能讨论'
    : modify ? '关闭后 AI 不可修改文件' : '开启后 AI 可以修改文件'

  return (
    <div className={overlay ? 'et-reader-dock et-reader-overlay-dock' : 'et-reader-dock et-reader-dock-fixed'} data-eterna-reader-dock>
      {cellSelection !== undefined && cellSelection.address !== '' && (
        <div className="et-reader-cellbar" data-eterna-reader-cellbar>
          <span className="et-reader-cellbar-text" title={cellSelection.value}>
            选中 <strong>{cellSelection.sheet === '' ? '' : `${cellSelection.sheet}!`}{cellSelection.address}</strong>
            {cellSelection.value !== undefined && cellSelection.value !== '' ? ` = ${cellSelection.value}` : ''}
          </span>
          <button
            type="button"
            className="et-reader-cellbar-btn"
            disabled={hasCellChip}
            onClick={() => {
              if (cellChip !== undefined) {
                chat.addChip(cellChip)
                setNote({ text: `已加入单元格 ${cellSelection.address} 到上下文`, error: false })
              }
            }}
          >
            <Icon name={hasCellChip ? 'check' : 'plus'} size={14} />{hasCellChip ? '已加入' : '加入共读'}
          </button>
        </div>
      )}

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
        <div className="et-reader-chat" role="region" aria-label="共读对话" ref={chatRef}>
          <div className="et-reader-chat-head">
            <strong>共读</strong>
            {running ? <span className="et-reader-tag">回复中</span> : null}
            <span className="et-reader-chat-gap" />
            <button
              type="button"
              className={confirmUndo ? 'et-reader-undo et-reader-undo--armed' : 'et-reader-undo'}
              aria-label={confirmUndo ? '再点一次确认撤销' : '撤销上次修改'}
              title={backups.length === 0 ? '暂无可撤销的修改(每次 AI 修改前会自动备份)' : `撤销最近一次 AI 修改(恢复 ${backups[0]?.fileName ?? ''} 的修改前版本)`}
              disabled={backups.length === 0 || restoring}
              onClick={undoLast}
            >
              <Icon name={confirmUndo ? 'check' : 'replay'} size={14} />
              <span>{restoring ? '恢复中…' : confirmUndo ? '确认撤销?' : '撤销'}</span>
            </button>
            <button type="button" className="et-reader-ibtn" aria-label="收起聊天窗" onClick={() => { onChatOpenChange(false) }}>
              <Icon name="close" size={16} />
            </button>
          </div>
          <ReaderModelPicker parent={active.parentSessionId} child={active.childSessionId} />
          {showChange && change !== undefined && (
            <div className="et-reader-change-card" role="status" data-eterna-reader-change>
              <div className="et-reader-change-head">
                <span>文档已更新</span>
                <span className="et-reader-change-stat" data-tone="add">+{change.added}</span>
                <span className="et-reader-change-stat" data-tone="del">−{change.removed}</span>
                <button type="button" className="et-reader-change-close" aria-label="关闭改动提示" onClick={() => { onDismissChange?.() }}>
                  <Icon name="close" size={12} />
                </button>
              </div>
              {change.samples.length > 0 && (
                <ul className="et-reader-change-samples">
                  {change.samples.slice(0, 4).map((sample, index) => (
                    <li key={index} data-kind={sample.type}>
                      <span aria-hidden="true">{sample.type === 'add' ? '+' : '−'}</span>{sample.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {showBackupNotice && (
            <div className="et-reader-change-card" role="status" data-eterna-reader-backup-notice>
              <div className="et-reader-change-head">
                <Icon name="replay" size={14} aria-hidden="true" />
                <span>{backupNotice}</span>
                <button type="button" className="et-reader-change-close" aria-label="关闭备份提示" onClick={() => { setDismissedBackupNotice(true) }}>
                  <Icon name="close" size={12} />
                </button>
              </div>
            </div>
          )}
          {showSuggestions && (
            <div className="et-reader-suggests" aria-label="快捷提问">
              {SUGGESTIONS.map(item => (
                <button key={item.label} type="button" className="et-reader-suggest" onClick={() => { sendSuggestion(item.prompt) }}>
                  {item.label}
                </button>
              ))}
              {chat.lastSelection !== undefined && (
                <button type="button" className="et-reader-suggest" onClick={() => { sendSuggestion('请解释选中的这段文字。', [chat.lastSelection as NonNullable<typeof chat.lastSelection>]) }}>
                  解释选中的文字
                </button>
              )}
            </div>
          )}
          <div className="et-reader-chat-body">
            {blank
              ? (
                <div className="et-reader-chat-empty">
                  <p>可以就整份文档提问,也可以选中一段文字再问。</p>
                  {SUGGESTIONS.map(item => (
                    <button key={item.label} type="button" className="et-reader-suggest" onClick={() => { sendSuggestion(item.prompt) }}>
                      <Icon name="document" size={14} />{item.label}
                    </button>
                  ))}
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
