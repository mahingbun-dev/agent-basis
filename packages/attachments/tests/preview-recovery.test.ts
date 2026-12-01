/**
 * 预览失败行「连接已断开」恢复的护栏测试(2026-12-01)。
 *
 * 两件事各自对应一类静默失败:
 * - **文案识别**:上游把远程调用失败说成「主机未启用文档预览服务」,品牌层还会把
 *   `DeepSeek Harness` 运行期改写成 `EternaAgent`——整句匹配会被改写打断,只能认
 *   前缀;识别漏了 = 用户继续被误导去改服务端配置。
 * - **幂等重打**:React 重渲染会整块重建失败行,观察器必须能重打且不能重复挂监听
 *   (否则点一次「刷新」触发两次 reload)。
 */
import { describe, expect, it } from 'vitest'
import { isOfficeUnavailableText, markPreviewFailures, type PreviewRecoveryCopy } from '../src/client/preview-recovery.ts'

const copy: PreviewRecoveryCopy = {
  connectionLost: '连接已断开，刷新页面后重试',
  refresh: '刷新页面',
}

/** 极简失败行桩:只实现 markPreviewFailures 用到的面。 */
interface FailureStub {
  readonly attrs: Map<string, string>
  readonly message: { textContent: string }
  readonly button: {
    textContent: string
    readonly attrs: Map<string, string>
    readonly listeners: EventListener[]
    setAttribute(name: string, value: string): void
    getAttribute(name: string): string | null
    addEventListener(type: string, listener: EventListener, capture?: boolean): void
  }
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  querySelector(selector: string): unknown
}

/**
 * 造一条失败行。
 * @param text - 说明文案。
 * @param code - `data-textpreview-failed` 的 code。
 * @returns 桩节点。
 */
function failureNode(text: string, code = 'gateway/internal'): FailureStub {
  const attrs = new Map<string, string>([['data-textpreview-failed', code]])
  const message = { textContent: text }
  const listeners: EventListener[] = []
  const button = {
    textContent: '重试',
    attrs: new Map<string, string>(),
    listeners,
    setAttribute(name: string, value: string): void { button.attrs.set(name, value) },
    getAttribute(name: string): string | null { return button.attrs.get(name) ?? null },
    addEventListener(_type: string, listener: EventListener): void { listeners.push(listener) },
  }
  return {
    attrs,
    message,
    button,
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attrs.set(name, value) },
    querySelector: (selector: string) => (selector === 'p' ? message : selector === 'button' ? button : null),
  }
}

/** 把桩节点包成 markPreviewFailures 消费的 ParentNode。 */
function rootOf(nodes: FailureStub[]): ParentNode {
  return { querySelectorAll: () => nodes } as unknown as ParentNode
}

describe('isOfficeUnavailableText', () => {
  it('命中中文误导文案(含品牌改写后的 EternaAgent)', () => {
    expect(isOfficeUnavailableText('读取失败：Office 预览不可用。请在运行 EternaAgent 的主机上启用文档预览服务。')).toBe(true)
    expect(isOfficeUnavailableText('Office 预览不可用。请在运行 DeepSeek Harness 的主机上启用文档预览服务。')).toBe(true)
  })

  it('命中英文文案', () => {
    expect(isOfficeUnavailableText('Read failed: Office previews are unavailable. Enable the document preview service on the computer running DeepSeek Harness.')).toBe(true)
  })

  it('不误伤转换失败/损坏文案', () => {
    expect(isOfficeUnavailableText('读取失败：无法预览此 Office 文件。文件可能已损坏、受密码保护，或与扩展名不符。')).toBe(false)
    expect(isOfficeUnavailableText('读取失败：Office 转换失败，未生成可用的 PDF。请检查该文件后重试。')).toBe(false)
  })
})

describe('markPreviewFailures', () => {
  it('把误导文案改成连接断开,并把行内按钮改成刷新页面', () => {
    const node = failureNode('读取失败：Office 预览不可用。请在运行 EternaAgent 的主机上启用文档预览服务。')
    markPreviewFailures(copy, rootOf([node]))
    expect(node.message.textContent).toBe(copy.connectionLost)
    expect(node.button.textContent).toBe(copy.refresh)
    expect(node.button.getAttribute('aria-label')).toBe(copy.refresh)
    expect(node.getAttribute('data-eterna-preview-recovered')).toBe('true')
    expect(node.button.listeners).toHaveLength(1)
  })

  it('幂等:重复扫描不重复挂监听', () => {
    const node = failureNode('读取失败：Office 预览不可用。…')
    const root = rootOf([node])
    markPreviewFailures(copy, root)
    markPreviewFailures(copy, root)
    expect(node.button.listeners).toHaveLength(1)
  })

  it('React 重渲染改回原文案时重新修正', () => {
    const node = failureNode('读取失败：Office 预览不可用。…')
    const root = rootOf([node])
    markPreviewFailures(copy, root)
    node.message.textContent = '读取失败：Office 预览不可用。…'
    markPreviewFailures(copy, root)
    expect(node.message.textContent).toBe(copy.connectionLost)
    expect(node.button.listeners).toHaveLength(1)
  })

  it('其它失败(文件损坏/转换失败)原样保留', () => {
    const node = failureNode('读取失败：无法预览此 Office 文件。文件可能已损坏、受密码保护，或与扩展名不符。')
    markPreviewFailures(copy, rootOf([node]))
    expect(node.message.textContent).toBe('读取失败：无法预览此 Office 文件。文件可能已损坏、受密码保护，或与扩展名不符。')
    expect(node.button.textContent).toBe('重试')
    expect(node.getAttribute('data-eterna-preview-recovered')).toBeNull()
  })
})
