/**
 * 工件形态契约:产物外壳 = window.__ModuleLoader__.load({id:'@eterna/mobile',factory})、
 * React 不内联(种子表注入)、@eterna/ui 打进 bundle、shell.bottom 注册在位。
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
})
