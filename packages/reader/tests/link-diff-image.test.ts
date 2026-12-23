import { describe, expect, it } from 'vitest'
import { normalizePath, parseChatFileLink } from '../src/client/file-links.ts'
import { resolveMarkdownImageUrl } from '../src/client/markdown-images.ts'
import { lineDiffSummary } from '../src/client/text-diff.ts'

describe('聊天文件链接解析', () => {
  const current = '/w/docs/review/a.md'
  it('绝对路径 + #L 行号', () => {
    expect(parseChatFileLink('/w/docs/other.md#L23', current)).toEqual({ path: '/w/docs/other.md', line: 23 })
  })
  it('dsh-resource absolute / session 地址', () => {
    expect(parseChatFileLink('dsh-resource://file/absolute/w/docs/x.md#L3', current)).toEqual({ path: '/w/docs/x.md', line: 3 })
    expect(parseChatFileLink('dsh-resource://file/session/s1/docs/x.md', current, undefined, '/w')).toEqual({ path: '/w/docs/x.md' })
  })
  it('file:// 地址与相对路径(相对当前文件目录)', () => {
    expect(parseChatFileLink('file:///w/docs/y.md#L9', current)).toEqual({ path: '/w/docs/y.md', line: 9 })
    expect(parseChatFileLink('./b.md', current)).toEqual({ path: '/w/docs/review/b.md' })
    expect(parseChatFileLink('../b.md', current)).toEqual({ path: '/w/docs/b.md' })
  })
  it('链接文本末尾 :23 补行号', () => {
    expect(parseChatFileLink('/w/docs/other.md', current, 'other.md:23')).toEqual({ path: '/w/docs/other.md', line: 23 })
  })
  it('外链 / 页内锚点 / 空值不拦截', () => {
    expect(parseChatFileLink('https://example.com/a.md', current)).toBeUndefined()
    expect(parseChatFileLink('mailto:a@b.c', current)).toBeUndefined()
    expect(parseChatFileLink('#section', current)).toBeUndefined()
    expect(parseChatFileLink('', current)).toBeUndefined()
  })
  it('normalizePath 折叠 . 与 ..', () => {
    expect(normalizePath('/a/b/../c/./d.md')).toBe('/a/c/d.md')
  })
})

describe('Markdown 本地图片解析', () => {
  const base = 'http://localhost:3210/'
  const doc = '/w/docs/review/a.md'
  it('相对路径按当前文件目录解析为 api/file URL', () => {
    const url = resolveMarkdownImageUrl(base, doc, 'img/pic.png')
    expect(url).toBe(`${base}api/file?path=${encodeURIComponent('/w/docs/review/img/pic.png')}`)
  })
  it('绝对路径与 ../ 规范化', () => {
    expect(resolveMarkdownImageUrl(base, doc, '../assets/a%20b.png')).toBe(`${base}api/file?path=${encodeURIComponent('/w/docs/assets/a b.png')}`)
    expect(resolveMarkdownImageUrl(base, doc, '/w/root.png')).toBe(`${base}api/file?path=${encodeURIComponent('/w/root.png')}`)
  })
  it('外部地址交给渲染器(返回 undefined)', () => {
    expect(resolveMarkdownImageUrl(base, doc, 'https://example.com/x.png')).toBeUndefined()
    expect(resolveMarkdownImageUrl(base, doc, 'data:image/png;base64,xx')).toBeUndefined()
    expect(resolveMarkdownImageUrl(base, doc, '//cdn.example.com/x.png')).toBeUndefined()
  })
})

describe('改动摘要', () => {
  it('无变化返回 undefined', () => {
    expect(lineDiffSummary('a\nb', 'a\nb')).toBeUndefined()
  })
  it('新增/删除行计数与样例', () => {
    const summary = lineDiffSummary('a\nb\nc\n', 'a\nB\nc\nd\n')
    expect(summary?.added).toBe(2)
    expect(summary?.removed).toBe(1)
    expect(summary?.samples.some(sample => sample.type === 'add' && sample.text.includes('d'))).toBe(true)
    expect(summary?.samples.some(sample => sample.type === 'del' && sample.text === 'b')).toBe(true)
  })
  it('大文本走快速近似('+ '-', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n')
    const after = `${before}\nextra 1\nextra 2`
    const summary = lineDiffSummary(before, after)
    expect(summary?.added).toBe(2)
    expect(summary?.removed).toBe(0)
  })
})
