import { relativePath, targetDir, type FileEntry } from './file-model.ts'

interface TreeActions {
  copy(entry: FileEntry, cut: boolean): void
  paste(dir: string): void
  remove(entry: FileEntry): void
  move(entry: FileEntry, dir: string): void
  upload(files: File[], dir: string): void
  cancel(): void
  invalidDrop(): void
}

const rowSelector = '[data-files-entry][data-files-path]'
const dragType = 'application/x-eterna-workspace-entry'

/** 每个文件页独立绑定。拖动载荷只作标记，源项目必须来自本页的 dragstart。 */
export function bindFileTree(page: HTMLElement, root: string, actions: TreeActions): () => void {
  const lifetime = new AbortController()
  const options = { capture: true, signal: lifetime.signal }
  let source: FileEntry | undefined
  let highlight: Element | undefined
  const mark = (next?: Element): void => {
    if (highlight === next) return
    highlight?.removeAttribute('data-et-drop')
    highlight = next
    next?.setAttribute('data-et-drop', '')
  }
  const entryOf = (node: Element): FileEntry | undefined => {
    const row = node.closest<HTMLElement>(rowSelector)
    const kind = row?.dataset.filesEntry
    const path = relativePath(root, row?.dataset.filesPath ?? '')
    return path && (kind === 'file' || kind === 'directory') ? { path, kind } : undefined
  }
  // 目录行的 li 包含整棵子树，只令行按钮可拖，不改动树的 React 结构。
  const prepare = (event: Event): void => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>(rowSelector + ' > div > button')
    if (button && entryOf(button)) button.draggable = true
  }
  page.addEventListener('pointerdown', prepare, options)
  page.addEventListener('dragstart', (event) => {
    if (!event.dataTransfer || !(event.target instanceof Element)) return
    source = entryOf(event.target)
    if (!source) return
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(dragType, '1')
  }, options)
  const finish = (): void => { source = undefined; mark() }
  page.addEventListener('dragend', finish, options)
  // 宿主聊天附件在 document 冒泡阶段成对计数，不能只拦截 drop，否则会残留遮罩。
  page.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
  }, options)
  page.addEventListener('dragleave', (event) => {
    if (event.dataTransfer?.types.includes('Files')) event.stopPropagation()
    if (!(event.relatedTarget instanceof Node) || !page.contains(event.relatedTarget)) mark()
  }, options)
  const drop = (event: DragEvent): void => {
    const dt = event.dataTransfer
    if (!dt || !(event.target instanceof Element)) return
    const internal = dt.types.includes(dragType)
    if (!internal && !dt.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    const row = event.target.closest(rowSelector)
    const entry = entryOf(event.target)
    const allowed = (!internal || source !== undefined) && (!row || !!entry)
    dt.dropEffect = allowed ? (internal ? 'move' : 'copy') : 'none'
    if (event.type === 'dragover') {
      mark(allowed ? row?.firstElementChild ?? page : undefined)
      return
    }
    const from = source
    finish()
    if (!allowed) return
    const dir = targetDir(entry)
    if (internal && from) actions.move(from, dir)
    else if (Array.from(dt.items).some(item => typeof item.webkitGetAsEntry === 'function' && item.webkitGetAsEntry()?.isDirectory)) actions.invalidDrop()
    else actions.upload(Array.from(dt.files), dir)
  }
  page.addEventListener('dragover', drop, options)
  page.addEventListener('drop', drop, options)
  page.addEventListener('keydown', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-files-body]') ||
        event.target.closest('input, textarea, [contenteditable]') || event.altKey || event.repeat) return
    const entry = entryOf(event.target)
    const key = event.key.toLowerCase()
    if (event.isComposing || event.shiftKey) return
    if (key === 'escape') actions.cancel()
    else if (event.metaKey || event.ctrlKey) {
      if (key === 'v') actions.paste(targetDir(entry))
      else if (entry && (key === 'c' || key === 'x')) actions.copy(entry, key === 'x')
      else return
    } else if (entry && (key === 'delete' || key === 'backspace')) actions.remove(entry)
    else return
    event.preventDefault()
    event.stopPropagation()
  }, options)
  return () => {
    lifetime.abort()
    finish()
    page.querySelectorAll(rowSelector + ' > div > button[draggable]').forEach((button) => { button.removeAttribute('draggable') })
  }
}
