import { describe, expect, it } from 'vitest'
import {
  extensionOf, fileNameOf, isOfficeKind, isTextKind, kindOf, modifySupported, usesHostPreview,
} from '../src/file-kind.ts'

describe('file-kind:文件类型判定', () => {
  it('扩展名与文件名', () => {
    expect(extensionOf('docs/review/季度复盘-第二季度.md')).toBe('md')
    expect(extensionOf('/a/b/Makefile')).toBe('')
    expect(extensionOf('C:\\a\\b.XLSX')).toBe('xlsx')
    expect(fileNameOf('/a/b/c.json')).toBe('c.json')
  })

  it('大类映射', () => {
    expect(kindOf('a.md')).toBe('markdown')
    expect(kindOf('a.markdown')).toBe('markdown')
    expect(kindOf('a.json')).toBe('json')
    expect(kindOf('a.csv')).toBe('csv')
    expect(kindOf('a.ts')).toBe('text')
    expect(kindOf('a.xlsx')).toBe('excel')
    expect(kindOf('a.doc')).toBe('word')
    expect(kindOf('a.pptx')).toBe('ppt')
    expect(kindOf('a.pdf')).toBe('pdf')
    expect(kindOf('a.png')).toBe('image')
    expect(kindOf('a.bin')).toBe('binary')
  })

  it('文本类/Office/可修改/呈现模式', () => {
    expect(isTextKind('markdown')).toBe(true)
    expect(isTextKind('excel')).toBe(false)
    expect(isOfficeKind('excel')).toBe(true)
    expect(isOfficeKind('word')).toBe(true)
    expect(isOfficeKind('ppt')).toBe(true)
    expect(isOfficeKind('markdown')).toBe(false)
    expect(modifySupported('markdown')).toBe(true)
    expect(modifySupported('excel')).toBe(true)
    expect(modifySupported('pdf')).toBe(false)
    expect(modifySupported('image')).toBe(false)
    expect(modifySupported('binary')).toBe(false)
    expect(usesHostPreview('markdown')).toBe(false)
    expect(usesHostPreview('json')).toBe(false)
    expect(usesHostPreview('excel')).toBe(true)
    expect(usesHostPreview('pdf')).toBe(true)
  })
})
