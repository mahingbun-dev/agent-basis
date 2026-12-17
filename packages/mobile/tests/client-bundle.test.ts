/**
 * 工件形态契约:产物外壳 = window.__ModuleLoader__.load({id:'@eterna/mobile',factory})、
 * React 不内联(种子表注入)、@eterna/ui 打进 bundle、shell.bottom 注册在位。
 * WP2.5:产物必须经官方 uiResponsive 标准 props(useMediaQuery/useMobile +
 * useDocumentViewport)驱动环境探测,不再包含自写 MutationObserver/断点探测。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

describe('@eterna/mobile 客户端工件', () => {
  it('闭包工厂外壳(id=@eterna/mobile)', () => {
    expect(bundle).toContain('window.__ModuleLoader__.load({')
    expect(bundle).toContain('id: "@eterna/mobile"')
    expect(bundle).toContain('factory: (require) => {')
  })

  it('React 不内联(运行时由壳种子表注入单例)', () => {
    expect(bundle).not.toMatch(/__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED/u)
    expect(bundle).toContain('require("react/jsx-runtime")')
  })

  it('@eterna/ui 打进 bundle(令牌与图标不 external)', () => {
    expect(bundle).toContain('--et-')
  })

  it('shell.bottom 注册在位(56 号:上游空闲席位)', () => {
    expect(bundle).toContain('"shell.bottom"')
    expect(bundle).toContain('"mobile.nav"')
  })

  it('返回仲裁与键盘让位在位', () => {
    expect(bundle).toContain('__eternaBack')
    expect(bundle).toContain('--et-kb-overlap')
    expect(bundle).toContain('data-eterna-keyboard')
  })

  it('WP2.5:inject uiResponsive 并读取官方标准 props', () => {
    expect(bundle).toContain('var inject = ["slots", "locale", "layout", "sidebarRight", "uiResponsive"]')
    expect(bundle).toContain('useMediaQuery')
    expect(bundle).toContain('useMobile')
    expect(bundle).toContain('useDocumentViewport')
    expect(bundle).toContain('var SHELL_DRAWER_BREAKPOINT = 768')
    expect(bundle).toContain('var SHELL_DESKTOP_BREAKPOINT = 1024')
    expect(bundle).toContain('(max-width: ${SHELL_DRAWER_BREAKPOINT - 1}px)')
    expect(bundle).toContain('(min-width: ${SHELL_DESKTOP_BREAKPOINT}px)')
  })

  it('WP2.5:移除自写 DOM observer 与帧宽/媒体查询探测', () => {
    expect(bundle).not.toContain('MutationObserver')
    expect(bundle).not.toContain('ResizeObserver')
    expect(bundle).not.toContain('getBoundingClientRect')
    expect(bundle).not.toContain('matchMedia')
  })

  it('WP2.5:设备形态/帧宽/软键盘状态仍通过官方 hook 副作用发布', () => {
    expect(bundle).toContain('eternaDevice')
    expect(bundle).toContain('--et-frame-width')
    expect(bundle).toContain('observeKeyboard')
    expect(bundle).toContain('useMobile()')
  })
})
