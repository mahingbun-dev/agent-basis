import { useEffect, useRef, useState } from 'react'
import { changeFile, destinationPath, FileConflict, type FileChange } from './file-api.ts'
import { relativePath, targetDir, transferProblem, type FileClip, type FileEntry } from './file-model.ts'
import { bindFileTree } from './file-tree.ts'

interface MenuAction {
  id: string
  label: string
  run(): void
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
}

export interface FileMenus {
  register(provider: {
    id: string
    target: FileEntry['kind']
    order: number
    resolve(value: { sessionId: string; path: string }): MenuAction[]
  }): () => void
  notify(message: string, success: boolean): void
}

interface FileProps {
  sessionId: string
  absolutePath: string
  menus: FileMenus
}

let nextPanel = 0

/** 文件页随会话或工作目录切换时连同待确认操作、剪贴板一起重置。 */
export function FileActions(props: FileProps): React.JSX.Element | null {
  if (!props.sessionId || !props.absolutePath) return null
  return <FileControls key={JSON.stringify([props.sessionId, props.absolutePath])} {...props} />
}

function FileControls({ sessionId, absolutePath, menus }: FileProps): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const directory = useRef('')
  const [pending, setPending] = useState<FileEntry>()
  const [conflict, setConflict] = useState<string>()
  const cancelButton = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  const [clip, setClip] = useState<FileClip>()
  const confirm = useRef<() => void>(() => {})
  const paste = useRef<() => void>(() => {})

  useEffect(() => {
    if (!pending && !conflict) return
    const timer = window.setTimeout(() => { cancelButton.current?.focus() }, 0)
    return () => { window.clearTimeout(timer) }
  }, [pending, conflict])

  useEffect(() => {
    const page = host.current?.closest<HTMLElement>('[data-files-page]')
    if (!page) return
    const lifetime = new AbortController()
    const { signal } = lifetime
    let locked = false
    let busyNoticeShown = false
    let clipboard: FileClip | undefined
    const remember = (next?: FileClip): void => { clipboard = next; setClip(next) }
    const notifyBusy = (): void => {
      if (busyNoticeShown) return
      busyNoticeShown = true
      menus.notify('正在处理中，请稍候', false)
    }
    const execute = async (changes: FileChange[]): Promise<void> => {
      if (signal.aborted) return
      if (locked) { notifyBusy(); return }
      locked = true
      busyNoticeShown = false
      setBusy(true)
      setPending(undefined)
      setConflict(undefined)
      let done = 0
      const conflicts: string[] = []
      let failure = ''
      try {
        // 只预判当前目录树和本批已成功写入的精确路径，未知目标仍由服务端裁决。
        const known = new Set(Array.from(page.querySelectorAll<HTMLElement>('[data-files-entry][data-files-path]'),
          row => relativePath(absolutePath, row.dataset.filesPath ?? '')))
        for (const change of changes) {
          const destination = destinationPath(change)
          try {
            if (destination && known.has(destination)) throw new FileConflict()
            await changeFile(sessionId, change, signal)
            if (signal.aborted) return
            if ((change.op === 'move' || change.op === 'delete') && clipboard &&
                (clipboard.path === change.path || clipboard.path.startsWith(change.path + '/'))) remember()
            if (destination) known.add(destination)
            done++
          } catch (error) {
            if (signal.aborted) return
            if (error instanceof FileConflict) conflicts.push(change.op === 'upload' ? change.file.name : change.path)
            failure ||= error instanceof Error && !(error instanceof TypeError) ? error.message : '网络异常，请刷新后重试'
          }
        }
        if (done) page.querySelector<HTMLButtonElement>('[data-files-reload]')?.click()
        if (conflicts.length) setConflict(conflicts.join('、'))
        const labels = { copy: '已复制', move: '已移动', delete: '已删除', upload: '已上传' }
        const summary = changes.length > 1 ? '已上传 ' + done + '/' + changes.length + ' 个文件' : labels[changes[0]?.op ?? 'upload']
        menus.notify(failure ? (changes.length > 1 ? summary + '，' : '') + failure : summary, !failure)
      } finally {
        locked = false
        busyNoticeShown = false
        if (!signal.aborted) setBusy(false)
      }
    }
    const transfer = (item: FileClip, dir: string): void => {
      const problem = transferProblem(item, dir)
      if (problem) { menus.notify(problem, false); return }
      void execute([{ op: item.mode, path: item.path, targetDir: dir }])
    }
    const actions = {
      copy(entry: FileEntry, cut: boolean) {
        if (locked || signal.aborted) return
        setPending(undefined)
        remember({ ...entry, mode: cut ? 'move' : 'copy' })
        menus.notify((cut ? '已剪切' : '已复制') + '，请在目标目录粘贴', true)
      },
      paste(dir: string) {
        if (clipboard) transfer(clipboard, dir)
      },
      remove(entry: FileEntry) {
        if (locked || signal.aborted) return
        setConflict(undefined)
        setPending(entry)
        confirm.current = () => { void execute([{ op: 'delete', path: entry.path }]) }
      },
      move(entry: FileEntry, dir: string) { transfer({ ...entry, mode: 'move' }, dir) },
      upload(files: File[], dir: string) {
        if (!files.length) { menus.notify('请选择本地文件', false); return }
        void execute(files.map(file => ({ op: 'upload', targetDir: dir, file })))
      },
      invalidDrop() { menus.notify('暂不支持上传文件夹，请选择文件', false) },
      cancel() { setPending(undefined); setConflict(undefined); remember() },
    }
    paste.current = () => { actions.paste('') }
    const picker = input.current
    if (picker) picker.onchange = () => {
      const files = Array.from(picker.files ?? [])
      picker.value = ''
      if (files.length) actions.upload(files, directory.current)
    }
    const unbind = bindFileTree(page, absolutePath, actions)
    const id = 'eterna-files-' + ++nextPanel
    const disposers = (['file', 'directory'] as const).map(kind => menus.register({
      target: kind, id, order: 150,
      resolve(value) {
        // 宿主触发菜单前聚焦触发行。避免给聊天引用、预览和其他分栏注册写操作。
        if (value.sessionId !== sessionId || !page.contains(document.activeElement)) return []
        const path = relativePath(absolutePath, value.path)
        if (!path && (kind !== 'directory' || value.path !== absolutePath)) return []
        const entry = path ? { kind, path } : undefined
        const dir = targetDir(entry)
        const items: MenuAction[] = []
        if (entry) {
          items.push({ id: 'copy', label: '复制', run: () => { actions.copy(entry, false) } },
            { id: 'cut', label: '剪切', run: () => { actions.copy(entry, true) } })
        }
        items.push({ id: 'paste', label: '粘贴到此目录', disabled: !clipboard, run: () => { actions.paste(dir) } },
          { id: 'upload', label: '上传到此目录', run: () => { directory.current = dir; picker?.click() } })
        if (entry) items.push({ id: 'delete', label: '删除', danger: true, run: () => { actions.remove(entry) } })
        return items.map((item, index) => ({ ...item, disabled: locked || !!item.disabled, separatorBefore: index === 0 }))
      },
    }))
    return () => {
      lifetime.abort()
      unbind()
      if (picker) picker.onchange = null
      for (const dispose of disposers) dispose()
    }
  }, [absolutePath, menus, sessionId])

  return <div ref={host} data-et-files="">
    <input hidden multiple type="file" ref={input} aria-label="选择上传文件" />
    <button type="button" disabled={busy} title="上传到根目录，也可拖入文件夹或右键操作"
      onClick={() => { directory.current = ''; input.current?.click() }}>{busy ? '处理中' : '上传'}</button>
    {clip && <button type="button" disabled={busy} title={'粘贴到根目录 · ' + clip.path}
      onClick={() => { paste.current() }}>粘贴</button>}
    {conflict && <div role="group" aria-label="同名冲突" data-et-file-confirm=""
      onKeyDown={(event) => { if (event.key === 'Escape') setConflict(undefined) }}>
      <span>「{conflict}」已存在，未覆盖。请改名或选择其他目录。</span>
      <button type="button" ref={cancelButton} onClick={() => { setConflict(undefined) }}>知道了</button>
    </div>}
    {pending && <div role="group" aria-label="确认删除" data-et-file-confirm=""
      onKeyDown={event => { if (event.key === 'Escape') setPending(undefined) }}>
      <span>删除{pending.kind === 'directory' ? '文件夹及全部内容' : '文件'}「{pending.path}」？</span>
      <button type="button" ref={cancelButton} onClick={() => { setPending(undefined) }}>取消</button>
      <button type="button" data-danger="" onClick={() => { confirm.current() }}>确认删除</button>
    </div>}
  </div>
}
