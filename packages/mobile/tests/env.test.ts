/**
 * WP2.5 环境探测单测:官方 uiResponsive 断点查询、设备形态换算、帧宽/软键盘状态。
 * 纯函数 + 伪 DOM,无浏览器依赖;真实钩子接线由 client-bundle.test.ts 与预演实例验证。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_QUERY, PHONE_QUERY, SHELL_DESKTOP_BREAKPOINT, SHELL_DRAWER_BREAKPOINT,
  applyDeviceState, clearKeyboard, isDrawerMode, observeKeyboard, resolveDeviceClass, syncKeyboard,
} from '../src/client/env.ts'

const root = join(import.meta.dirname, '..')

interface FakeRootStyle {
  readonly values: Map<string, string>
  setProperty(name: string, value: string): void
  removeProperty(name: string): void
}

interface FakeDoc {
  readonly documentElement: {
    dataset: Record<string, string | undefined>
    readonly style: FakeRootStyle
  }
}

function fakeDoc(): FakeDoc {
  const values = new Map<string, string>()
  return {
    documentElement: {
      dataset: {},
      style: {
        values,
        setProperty(name, value) { values.set(name, value) },
        removeProperty(name) { values.delete(name) },
      },
    },
  }
}

function fakeWin(vv: { height: number; offsetTop: number; listeners: Map<string, Set<() => void>> } | null, innerHeight: number): Window {
  return {
    innerHeight,
    visualViewport: vv === null ? null : {
      height: vv.height,
      offsetTop: vv.offsetTop,
      addEventListener(type: string, listener: () => void) {
        const set = vv.listeners.get(type) ?? new Set<() => void>()
        set.add(listener)
        vv.listeners.set(type, set)
      },
      removeEventListener(type: string, listener: () => void) {
        vv.listeners.get(type)?.delete(listener)
      },
    },
  } as unknown as Window
}

describe('官方 shell 断点查询(WP2.5)', () => {
  it('断点跟随上游 ui-layout columns.ts(768 抽屉 / 1024 自动折叠)', () => {
    expect(SHELL_DRAWER_BREAKPOINT).toBe(768)
    expect(SHELL_DESKTOP_BREAKPOINT).toBe(1024)
    expect(PHONE_QUERY).toBe('(max-width: 767px)')
    expect(DESKTOP_QUERY).toBe('(min-width: 1024px)')
  })

  it('查询串是固定常量(ui-responsive 按查询串缓存 MediaQueryList)', () => {
    expect(PHONE_QUERY).not.toContain('${')
    expect(DESKTOP_QUERY).not.toContain('${')
  })
})

describe('resolveDeviceClass', () => {
  it('按官方 useMediaQuery 答案分类', () => {
    expect(resolveDeviceClass({ phone: true, desktop: false })).toBe('phone')
    expect(resolveDeviceClass({ phone: false, desktop: false })).toBe('tablet')
    expect(resolveDeviceClass({ phone: false, desktop: true })).toBe('desktop')
    // 极端互斥失败时手机档优先(<768 永远不该落到桌面)
    expect(resolveDeviceClass({ phone: true, desktop: true })).toBe('phone')
  })
})

describe('applyDeviceState', () => {
  it('写 data-eterna-device 与四舍五入的 --et-frame-width', () => {
    const doc = fakeDoc()
    applyDeviceState(doc as unknown as Document, 'tablet', 899.6)
    expect(doc.documentElement.dataset.eternaDevice).toBe('tablet')
    expect(doc.documentElement.style.values.get('--et-frame-width')).toBe('900px')
  })

  it('缺少/非正帧宽时不覆盖 --et-frame-width', () => {
    const doc = fakeDoc()
    applyDeviceState(doc as unknown as Document, 'phone')
    expect(doc.documentElement.dataset.eternaDevice).toBe('phone')
    expect(doc.documentElement.style.values.has('--et-frame-width')).toBe(false)
    applyDeviceState(doc as unknown as Document, 'desktop', 0)
    expect(doc.documentElement.style.values.has('--et-frame-width')).toBe(false)
  })
})

describe('isDrawerMode', () => {
  it('只认上游 data-sidebar-drawer 帧属性', () => {
    const attrs = new Set(['data-sidebar-drawer'])
    const frame = { hasAttribute: (name: string) => attrs.has(name) } as unknown as HTMLElement
    expect(isDrawerMode(frame)).toBe(true)
    expect(isDrawerMode(null)).toBe(false)
    attrs.delete('data-sidebar-drawer')
    expect(isDrawerMode(frame)).toBe(false)
  })
})

describe('软键盘状态(由官方 useMobile 门控调用)', () => {
  it('遮挡超过阈值才置 data-eterna-keyboard 与 --et-kb-overlap', () => {
    const doc = fakeDoc()
    const vv = { height: 500, offsetTop: 0, listeners: new Map<string, Set<() => void>>() }
    syncKeyboard(fakeWin(vv, 844), doc as unknown as Document)
    expect(doc.documentElement.dataset.eternaKeyboard).toBe('on')
    expect(doc.documentElement.style.values.get('--et-kb-overlap')).toBe('344px')

    // 地址栏收缩类小重叠(<120px 阈值)不触发
    syncKeyboard(fakeWin({ ...vv, height: 790 }, 844), doc as unknown as Document)
    expect(doc.documentElement.dataset.eternaKeyboard).toBeUndefined()
    expect(doc.documentElement.style.values.has('--et-kb-overlap')).toBe(false)
  })

  it('offsetTop 计入遮挡量;无 visualViewport 时清态', () => {
    const doc = fakeDoc()
    syncKeyboard(fakeWin({ height: 600, offsetTop: 100, listeners: new Map() }, 900), doc as unknown as Document)
    expect(doc.documentElement.style.values.get('--et-kb-overlap')).toBe('200px')
    syncKeyboard(fakeWin(null, 900), doc as unknown as Document)
    expect(doc.documentElement.dataset.eternaKeyboard).toBeUndefined()
  })

  it('observeKeyboard 挂 resize/scroll 监听,dispose 移除并清态', () => {
    const doc = fakeDoc()
    const vv = { height: 500, offsetTop: 0, listeners: new Map<string, Set<() => void>>() }
    const dispose = observeKeyboard(fakeWin(vv, 844), doc as unknown as Document)
    expect(vv.listeners.get('resize')?.size).toBe(1)
    expect(vv.listeners.get('scroll')?.size).toBe(1)
    expect(doc.documentElement.dataset.eternaKeyboard).toBe('on')
    dispose()
    expect(vv.listeners.get('resize')?.size).toBe(0)
    expect(vv.listeners.get('scroll')?.size).toBe(0)
    expect(doc.documentElement.dataset.eternaKeyboard).toBeUndefined()
    expect(doc.documentElement.style.values.has('--et-kb-overlap')).toBe(false)
  })

  it('clearKeyboard 幂等清除', () => {
    const doc = fakeDoc()
    doc.documentElement.dataset.eternaKeyboard = 'on'
    doc.documentElement.style.setProperty('--et-kb-overlap', '300px')
    clearKeyboard(doc as unknown as Document)
    expect(doc.documentElement.dataset.eternaKeyboard).toBeUndefined()
    expect(doc.documentElement.style.values.has('--et-kb-overlap')).toBe(false)
  })
})

describe('接线契约(WP2.5)', () => {
  it('package.json dsh.client.inject 含官方 ui-responsive;源码 inject 含 uiResponsive', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dsh: { client: { inject: string[] } }
    }
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-responsive')
    expect(readFileSync(join(root, 'src/client/index.ts'), 'utf8')).toContain("'uiResponsive'")
  })

  it('产品样式断点仍仅 1100/760/640;无自写 shell 宽度媒体查询', () => {
    const css = readFileSync(join(root, 'src/client/styles.ts'), 'utf8')
    const widths = [...css.matchAll(/@media[^{}]*?(?:max|min)-(?:width|inline-size):\s*([0-9]+)px/gu)].map(m => Number(m[1]))
    expect(new Set(widths)).toEqual(new Set([1100, 760, 640]))
  })
})
