import { afterEach, expect, it, vi } from 'vitest'
import { bindFileTree } from '../src/client/file-tree.ts'

class Row extends EventTarget {
  dataset = { filesEntry: 'file', filesPath: '/w/a' }
  firstElementChild = this
  constructor(private readonly input = false) { super() }
  closest(selector: string): Row | null { return selector.includes('input') && !this.input ? null : this }
  querySelectorAll(): Row[] { return [] }
  setAttribute = vi.fn()
  removeAttribute = vi.fn()
  send(name: string, data: object): boolean {
    return this.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), data))
  }
}

function fixture(input = false) {
  const page = new Row(input)
  vi.stubGlobal('Element', Row)
  const actions = {
    copy: vi.fn(), remove: vi.fn(), move: vi.fn(), paste: vi.fn(),
    upload: vi.fn(), cancel: vi.fn(), invalidDrop: vi.fn(),
  }
  const dispose = bindFileTree(page as unknown as HTMLElement, '/w', actions)
  const dataTransfer = { types: [] as string[], setData(type: string) { this.types.push(type) } }
  return { page, actions, dispose, dataTransfer }
}

afterEach(() => { vi.unstubAllGlobals() })

it('内部移动只接受本面板的拖动来源，结束和卸载清理状态', () => {
  const { page, actions, dispose, dataTransfer } = fixture()
  page.send('dragstart', { dataTransfer })
  page.dataset = { filesEntry: 'directory', filesPath: '/w/b' }
  expect(page.send('dragover', { dataTransfer })).toBe(false)
  expect(page.setAttribute).toHaveBeenCalledWith('data-et-drop', '')
  page.send('drop', { dataTransfer })
  expect(actions.move).toHaveBeenCalledWith({ path: 'a', kind: 'file' }, 'b')
  expect(page.removeAttribute).toHaveBeenCalled()
  page.send('drop', { dataTransfer })
  expect(actions.move).toHaveBeenCalledTimes(1)
  dispose()
  expect(page.send('dragover', { dataTransfer })).toBe(true)
})

it('外部多文件投到文件时上传至其父目录，拒绝目录和越界路径', () => {
  const { page, actions, dispose } = fixture()
  page.dataset.filesPath = '/w/b/name'
  const files = [new File([], '甲'), new File([], '乙')]
  const dataTransfer = { types: ['Files'], files, items: files.map(() => ({})) }
  expect(page.send('dragenter', { dataTransfer })).toBe(false)
  expect(page.send('dragenter', { dataTransfer: { types: ['text/plain'] } })).toBe(true)
  page.send('drop', { dataTransfer })
  expect(actions.upload).toHaveBeenCalledWith(files, 'b')
  page.send('drop', { dataTransfer: { ...dataTransfer, items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] } })
  expect(actions.invalidDrop).toHaveBeenCalledOnce()
  page.dataset.filesPath = '/other/b'
  expect(page.send('dragenter', { dataTransfer })).toBe(false)
  expect(page.send('dragenter', { dataTransfer: { types: ['text/plain'] } })).toBe(true)
  page.send('drop', { dataTransfer })
  expect(actions.upload).toHaveBeenCalledTimes(1)
  dispose()
})

it('快捷键支持剪切粘贴，忽略重复键和输入法组合事件', () => {
  const { page, actions, dispose } = fixture()
  page.send('keydown', { key: 'x', metaKey: true })
  expect(actions.copy).toHaveBeenCalledWith({ path: 'a', kind: 'file' }, true)
  page.send('keydown', { key: 'v', ctrlKey: true })
  expect(actions.paste).toHaveBeenCalledWith('')
  page.send('keydown', { key: 'Delete' })
  expect(actions.remove).toHaveBeenCalledWith({ path: 'a', kind: 'file' })
  page.send('keydown', { key: 'Delete', repeat: true })
  page.send('keydown', { key: 'Delete', isComposing: true })
  page.send('keydown', { key: 'Backspace', repeat: true })
  page.send('keydown', { key: 'Backspace', isComposing: true })
  expect(actions.remove).toHaveBeenCalledTimes(1)
  dispose()
})

it('Backspace 等效 Delete 触发删除，未选中行或输入框内退格不触发', () => {
  const selected = fixture()
  expect(selected.page.send('keydown', { key: 'Backspace' })).toBe(false)
  expect(selected.actions.remove).toHaveBeenCalledOnce()
  expect(selected.actions.remove).toHaveBeenCalledWith({ path: 'a', kind: 'file' })
  selected.page.dataset.filesPath = '/w'
  expect(selected.page.send('keydown', { key: 'Backspace' })).toBe(true)
  expect(selected.actions.remove).toHaveBeenCalledTimes(1)
  selected.dispose()

  const input = fixture(true)
  expect(input.page.send('keydown', { key: 'Backspace' })).toBe(true)
  expect(input.actions.remove).not.toHaveBeenCalled()
  input.dispose()
})
