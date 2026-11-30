/**
 * 附件预览客户端逻辑的护栏测试(2026-12-01)。
 *
 * 这里测的是两个纯函数面,它们各自对应一类静默失败:
 * - **地址编码**:右栏只认 `dsh-resource://file/session/<sid>/<path>`。编码规则与
 *   上游 `parseFileAddress` 不一致时,`claim()` 抛 "no registered tab type claims",
 *   表现为"点了没反应"——最容易漏、也最难从界面看出来。
 * - **卡片识别**:委托挂在 document 上,选择器一宽就会误伤(比如把移除按钮、
 *   图片缩略图也当成预览目标),误伤又只在真人点击时才炸(离线烟测覆盖不到)。
 */
import { describe, expect, it } from 'vitest'
import { formatBytes, PREVIEW_MAX_BYTES, sessionFileAddress } from '../src/client/file-address.ts'
import { attachmentCardOf } from '../src/client/file-preview.ts'

/** 极简 DOM 桩:能表达 closest 的祖先链即可(node 环境没有 DOM)。 */
interface Node { readonly tag: string; readonly attrs: Record<string, string>; readonly parent: Node | null }

function node(tag: string, attrs: Record<string, string> = {}, parent: Node | null = null): Node {
  return { tag, attrs, parent }
}

/** 把桩节点包成带 closest 的元素(只实现本模块用到的那几个方法)。 */
function element(n: Node): Element {
  const closest = (selector: string): Element | null => {
    for (let current: Node | null = n; current !== null; current = current.parent) {
      if (matches(current, selector)) return element(current)
    }
    return null
  }
  return {
    closest,
    getAttribute: (name: string) => n.attrs[name] ?? null,
    get parentElement(): Element | null { return n.parent === null ? null : element(n.parent) },
    tagName: n.tag.toUpperCase(),
  } as unknown as Element
}

/** 只支持本测试用到的选择器形态:标签、[attr]、.class、[attr] .class。 */
function matches(n: Node, selector: string): boolean {
  for (const part of selector.split(',').map(s => s.trim())) {
    const tokens = part.split(/\s+/)
    const last = tokens[tokens.length - 1]!
    if (!matchesSimple(n, last)) continue
    if (tokens.length === 1) return true
    // 祖先部分:任一祖先满足即可(in-message / in-composer 都只查一层语义)。
    for (let up = n.parent; up !== null; up = up.parent) {
      if (matchesSimple(up, tokens[0]!)) return true
    }
  }
  return false
}

function matchesSimple(n: Node, token: string): boolean {
  if (token.startsWith('.')) return (n.attrs.class ?? '').split(/\s+/).includes(token.slice(1))
  const attr = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(token)
  if (attr !== null) {
    const value = n.attrs[attr[1]!]
    if (value === undefined) return false
    return attr[2] === undefined || value === attr[2]
  }
  return n.tag === token
}

describe('sessionFileAddress:与上游 parseFileAddress 的编码约定一致', () => {
  it('绝对路径保留前导空段(parseFileAddress 会还原成 /data/...)', () => {
    expect(sessionFileAddress('s-1', '/data/attachments/v1/files/aa/x.pdf'))
      .toBe('dsh-resource://file/session/s-1//data/attachments/v1/files/aa/x.pdf')
  })

  it('中文与空格按段编码,不会截断地址', () => {
    const address = sessionFileAddress('s-1', '/data/附件 目录/报告 (1).pdf')
    expect(address).toContain(encodeURIComponent('附件 目录'))
    expect(address).toContain(encodeURIComponent('报告 (1).pdf'))
    // 段内不能出现裸 `/`,否则解析时会多切一段。
    const path = address.slice('dsh-resource://file/session/s-1/'.length)
    expect(path.split('/')).toHaveLength(4) // '' + data + 附件目录 + 文件
  })

  it('反斜杠归一化为 /', () => {
    expect(sessionFileAddress('s', 'C:\\data\\a.pdf')).toBe('dsh-resource://file/session/s/C:/data/a.pdf')
  })

  it('盘符的冒号保持字面(与上游 encodeSegment 一致)', () => {
    // encodeURIComponent(':') === '%3A',上游显式替换回 ':';这里必须一致,
    // 否则 Windows 路径解析成 `C%3A` 打不开。
    expect(sessionFileAddress('s', 'C:/x.pdf')).not.toContain('%3A')
  })
})

describe('formatBytes / 上限', () => {
  it('上限与上游 maxFileBytes 默认值一致', () => {
    expect(PREVIEW_MAX_BYTES).toBe(32 * 1024 * 1024)
  })

  it('人类可读', () => {
    expect(formatBytes(27.9 * 1024 * 1024)).toBe('27.9 MB')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(12)).toBe('12 B')
  })
})

describe('attachmentCardOf:只认两处真正的附件卡', () => {
  /** 造一棵:session → 容器 → 卡 → 目标。 */
  function tree(opts: {
    inMessage?: boolean
    inComposer?: boolean
    name?: string | null
    targetTag?: string
  }): Element {
    const session = node('div', { 'data-conversation-session': 's-1' })
    const container = opts.inMessage === true
      ? node('div', { 'data-message-attachments': '' }, session)
      : opts.inComposer === true
        ? node('div', { 'data-slot': 'conversation.input.attachments' }, session)
        : node('div', {}, session)
    // 卡根只靠 title 识别(上游类名是构建期哈希,不可依赖)。
    const cardAttrs: Record<string, string> = { class: 'Sixlwa_fileCard' }
    if (opts.name !== null) cardAttrs.title = opts.name ?? '报告.pdf'
    const card = node('span', cardAttrs, container)
    const target = node(opts.targetTag ?? 'span', {}, card)
    return element(target)
  }

  it('聊天消息卡命中(类名是哈希也不影响)', () => {
    expect(attachmentCardOf(tree({ inMessage: true }))).toEqual({ sessionId: 's-1', name: '报告.pdf', draft: false })
  })

  it('composer 草稿卡命中且标为 draft(发送前历史里没有它)', () => {
    expect(attachmentCardOf(tree({ inComposer: true }))).toEqual({ sessionId: 's-1', name: '报告.pdf', draft: true })
  })

  it('卡内按钮(移除/重试)一律放行', () => {
    expect(attachmentCardOf(tree({ inComposer: true, targetTag: 'button' }))).toBeNull()
  })

  it('不在两个容器里的卡不接管(避免误伤右栏等别处)', () => {
    expect(attachmentCardOf(tree({}))).toBeNull()
  })

  it('没有会话祖先时不接管(浮层/旧壳)', () => {
    const orphan = node('div', { 'data-message-attachments': '' })
    const card = node('span', { class: 'Sixlwa_fileCard', title: 'x.pdf' }, orphan)
    expect(attachmentCardOf(element(node('span', {}, card)))).toBeNull()
  })

  it('没有文件名的卡不接管(空 title 无从寻址)', () => {
    expect(attachmentCardOf(tree({ inMessage: true, name: null }))).toBeNull()
  })

  it('非元素目标(文本节点)不接管', () => {
    expect(attachmentCardOf(null)).toBeNull()
  })

  it('容器内的模型选择按钮(带 title 的 button)不接管', () => {
    // 真实坑:[data-composer-card] 里有个 button[title="MiMo ..."],按 title
    // 找卡会误命中它;必须由 button 一条先行放行。
    const session = node('div', { 'data-conversation-session': 's-1' })
    const seat = node('div', { 'data-composer-card': '' }, session)
    const button = node('button', { title: 'MiMo V2.6 Pro · Low' }, seat)
    expect(attachmentCardOf(element(node('span', {}, button)))).toBeNull()
  })
})
