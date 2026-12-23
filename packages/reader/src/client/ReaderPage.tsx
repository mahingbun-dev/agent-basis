/**
 * 共读的独立阅读页(main keyed 面板内的 session-scope 正文):
 * 顶栏(返回/文件名/目录/字号/进度) + 可选目录 + 文档区 + 右下角悬浮输入条。
 *
 * 文档渲染:
 * - Markdown:上游 `MarkdownText`(`@deepseek-ai/dsh-client-ui-primitives/client`,
 *   与文件预览器同一份实现;取不到时降级 <pre>);
 * - JSON:格式化 <pre>;CSV:表格;其余文本:等宽 <pre>。
 * Office/PDF 不走本页(入口直接进宿主全屏预览 + 浮层输入条)。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react'
import { Icon } from '@eterna/ui/icons'
import { selectionChip, useReaderChat } from './chat.tsx'
import { ReaderDock } from './Dock.tsx'
import { readAllText } from './file-load.ts'
import { getHostMarkdown } from './primitives.ts'
import type { ActiveReading } from './state.ts'
import type { ReaderSessionStandardProps, RemoteFace } from './client-types.ts'
import { kindOf } from '../file-kind.ts'

/** 阅读页正文收到的 props(标准会话 props + 父面板给的 owner props)。 */
export interface ReaderPageBodyProps extends ReaderSessionStandardProps {
  readonly active: ActiveReading
  readonly remote?: RemoteFace
  readonly onExit: () => void
}

type FontScale = 'sm' | 'md' | 'lg'
const FONT_ORDER: readonly FontScale[] = ['sm', 'md', 'lg']

/** 目录条目(从 Markdown 原文粗解析;跳过代码围栏)。 */
export interface HeadingEntry {
  readonly level: number
  readonly text: string
  readonly line: number
}

export function parseHeadings(markdown: string): readonly HeadingEntry[] {
  const out: HeadingEntry[] = []
  const lines = markdown.split('\n')
  let fence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
    if (fence) continue
    const match = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line)
    if (match !== null) {
      out.push({ level: match[1]?.length ?? 1, text: (match[2] ?? '').replace(/[`*_]/g, '').trim(), line: i })
    }
  }
  return out
}

/** 格式化成易读 JSON(解析失败原样返回)。 */
export function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

/** 粗解析 CSV(支持双引号包裹与转义引号;不追求完美,阅读足够)。 */
export function parseCsv(raw: string): readonly (readonly string[])[] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? ''
    if (quoted) {
      if (ch === '"') {
        if (raw[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else cell += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === ',') { row.push(cell); cell = ''; continue }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && raw[i + 1] === '\n') i++
      row.push(cell); cell = ''
      if (row.some(value => value !== '') || row.length > 1) rows.push(row)
      row = []
      continue
    }
    cell += ch
  }
  if (cell !== '' || row.length > 0) { row.push(cell); if (row.some(value => value !== '')) rows.push(row) }
  return rows.slice(0, 2000)
}

/** 取某个 DOM 节点所在的最近小节标题(选区标签用;找不到返回空串)。 */
function sectionTitleOf(node: Node | null, root: HTMLElement | null): string {
  if (node === null || root === null) return ''
  let current: Node | null = node
  for (let guard = 0; guard < 64 && current !== null && current !== root.parentNode; guard++) {
    const element: HTMLElement | null = current.nodeType === 1 ? current as HTMLElement : null
    if (element !== null && /^H[1-3]$/.test(element.tagName)) return (element.textContent ?? '').trim().slice(0, 24)
    // 向前找最近的小节标题兄弟(选区在段落文字节点里:最常见形态)。
    const anchorElement: Element | null = element ?? current.parentElement ?? null
    if (anchorElement !== null) {
      let prev: Element | null = anchorElement.previousElementSibling
      while (prev !== null) {
        if (/^H[1-3]$/.test(prev.tagName)) return (prev.textContent ?? '').trim().slice(0, 24)
        prev = prev.previousElementSibling
      }
    }
    const next: Node | null = anchorElement !== null ? anchorElement.parentNode : current.parentNode
    if (next === current) break
    current = next
  }
  return ''
}

interface SelectionPillState {
  readonly text: string
  readonly title: string
  readonly x: number
  readonly y: number
}

/** 阅读页正文。 */
export function ReaderPageBody(props: ReaderPageBodyProps): ReactElement {
  const { active, remote, onExit, ...session } = props
  const [raw, setRaw] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)
  const [font, setFont] = useState<FontScale>('md')
  const [tocOpen, setTocOpen] = useState(active.kind === 'markdown')
  const [progress, setProgress] = useState(0)
  const [pill, setPill] = useState<SelectionPillState | undefined>(undefined)
  const [chatOpen, setChatOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const articleRef = useRef<HTMLDivElement | null>(null)
  const chat = useReaderChat(session, active)

  const running = session.useSession?.(s => s.running) ?? false
  const previousRunning = useRef(running)

  // 读取全文(加载/重载/文件切换)。
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setLoading(true)
    setError(undefined)
    readAllText(remote, active.parentSessionId, active.filePath, controller.signal)
      .then((text) => {
        if (!alive) return
        setRaw(text)
        setLoading(false)
      })
      .catch((reason: unknown) => {
        if (!alive) return
        setError(reason instanceof Error ? reason.message : String(reason))
        setLoading(false)
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [remote, active.parentSessionId, active.filePath, reloadKey])

  // 助手回合结束(可能已改文件)→ 自动重读。
  useEffect(() => {
    if (previousRunning.current && !running) setReloadKey(key => key + 1)
    previousRunning.current = running
  }, [running])

  const headings = useMemo(() => (raw === undefined ? [] : parseHeadings(raw)), [raw])
  const kind = active.kind === 'text' ? kindOf(active.filePath) : active.kind

  const onScroll = useCallback((): void => {
    const el = scrollRef.current
    if (el === null) return
    const max = el.scrollHeight - el.clientHeight
    const ratio = max <= 0 ? 1 : Math.min(1, Math.max(0, el.scrollTop / max))
    setProgress(Math.round(ratio * 100))
    setPill(undefined)
  }, [])

  const changeFont = (delta: number): void => {
    const index = FONT_ORDER.indexOf(font)
    const next = FONT_ORDER[Math.min(FONT_ORDER.length - 1, Math.max(0, index + delta))]
    if (next !== undefined) setFont(next)
  }

  const jumpTo = (heading: HeadingEntry): void => {
    const root = articleRef.current
    if (root === null) return
    const nodes = Array.from(root.querySelectorAll('h1,h2,h3'))
    const target = nodes.find(node => (node.textContent ?? '').trim() === heading.text)
    if (target !== undefined) target.scrollIntoView({ block: 'start' })
  }

  /** 选区处理:在文档内选中文字后浮出「加入共读 / 解释这段」。 */
  const onMouseUp = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    const root = articleRef.current
    if (root === null) return
    const selection = window.getSelection()
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
      setPill(undefined)
      return
    }
    const text = selection.toString().trim()
    if (text === '') { setPill(undefined); return }
    const range = selection.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) { setPill(undefined); return }
    const rect = range.getBoundingClientRect()
    const anchor = selection.anchorNode
    const title = sectionTitleOf(anchor, root)
    const chip = selectionChip(text, title)
    chat.setLastSelection(chip)
    const width = 220
    const x = Math.max(8, Math.min(Math.round(rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8))
    const y = Math.max(8, Math.round(rect.top - 48))
    setPill({ text, title: chip.label, x, y })
    event.stopPropagation()
  }, [chat])

  const addPillToChat = (): void => {
    if (pill === undefined) return
    chat.addChip(selectionChip(pill.text, pill.title))
    setPill(undefined)
    const selection = window.getSelection()
    selection?.removeAllRanges()
  }

  const explainPill = (): void => {
    if (pill === undefined) return
    const chip = selectionChip(pill.text, pill.title)
    chat.addChip(chip)
    if (chat.send('请解释这段内容。', [chip])) setChatOpen(true)
    setPill(undefined)
    window.getSelection()?.removeAllRanges()
  }

  const Markdown = getHostMarkdown()
  const labels = useMemo(() => ({ code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }), [])

  let docContent: ReactNode
  if (loading) {
    docContent = <p className="et-reader-loading" aria-busy="true">正在读取文件…</p>
  } else if (error !== undefined) {
    docContent = (
      <div role="alert">
        <p className="et-reader-error">读取失败:{error}</p>
        <button type="button" className="et-reader-back" onClick={() => { setReloadKey(key => key + 1) }}>
          <Icon name="replay" size={16} />重试
        </button>
      </div>
    )
  } else if (kind === 'json') {
    docContent = <pre className="et-reader-pre">{prettyJson(raw ?? '')}</pre>
  } else if (kind === 'csv') {
    const rows = parseCsv(raw ?? '')
    docContent = (
      <table>
        <thead>
          <tr>{(rows[0] ?? []).map((cell, index) => <th key={index}>{cell}</th>)}</tr>
        </thead>
        <tbody>
          {rows.slice(1).map((row, rowIndex) => (
            <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>
          ))}
        </tbody>
      </table>
    )
  } else if (kind === 'markdown' && raw !== undefined && Markdown !== undefined) {
    docContent = <Markdown text={raw} labels={labels} streaming={false} />
  } else {
    docContent = <pre className="et-reader-pre">{raw ?? ''}</pre>
  }

  return (
    <section className="et-reader-page" data-eterna-reader-page aria-label={`共读 ${active.fileName}`}>
      <header className="et-reader-head">
        <button type="button" className="et-reader-back" onClick={onExit}>
          <Icon name="chevron-left" size={16} />返回
        </button>
        <div className="et-reader-title">
          <strong>{active.fileName}</strong>
          <span>{active.filePath}</span>
        </div>
        <div className="et-reader-tools">
          {headings.length > 0 && (
            <button type="button" className="et-reader-tool" aria-pressed={tocOpen} onClick={() => { setTocOpen(open => !open) }}>
              目录
            </button>
          )}
          <button type="button" className="et-reader-tool" aria-label="减小字号" onClick={() => { changeFont(-1) }}>A-</button>
          <button type="button" className="et-reader-tool" aria-label="增大字号" onClick={() => { changeFont(1) }}>A+</button>
          <button type="button" className="et-reader-tool" aria-label="重新读取文件" title="重新读取文件" onClick={() => { setReloadKey(key => key + 1) }}>
            <Icon name="replay" size={16} />
          </button>
          <span className="et-reader-progress" aria-label="阅读进度">已读 {progress}%</span>
        </div>
      </header>

      <div className="et-reader-body" data-toc={tocOpen && headings.length > 0 ? 'on' : 'off'}>
        {tocOpen && headings.length > 0 && (
          <nav className="et-reader-toc" aria-label="目录">
            <h2>目录</h2>
            {headings.map((heading, index) => (
              <button
                key={`${heading.line}-${index}`}
                type="button"
                data-level={heading.level}
                onClick={() => { jumpTo(heading) }}
              >
                {heading.text}
              </button>
            ))}
          </nav>
        )}
        <div className="et-reader-scroll" ref={scrollRef} onScroll={onScroll} onMouseUp={onMouseUp}>
          <article className="et-reader-doc" data-font={font} data-eterna-reader-doc ref={articleRef}>
            {docContent}
          </article>
        </div>
      </div>

      {pill !== undefined && (
        <div className="et-reader-pill" role="toolbar" aria-label="选中文字操作" style={{ left: pill.x, top: pill.y }}>
          <button type="button" data-primary="true" onClick={addPillToChat}>
            <Icon name="plus" size={14} />加入共读
          </button>
          <button type="button" onClick={explainPill}>
            <Icon name="comment" size={14} />解释这段
          </button>
        </div>
      )}

      <ReaderDock
        active={active}
        session={session}
        chat={chat}
        chatOpen={chatOpen}
        onChatOpenChange={setChatOpen}
        onExit={onExit}
        running={running}
      />
    </section>
  )
}
