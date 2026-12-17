// browserUse provider 注册评估适配层单测（WP2.6；D10 路线评估项，默认关闭）。
// 覆盖：默认零副作用关闭、env/config 开关优先级与非法配置 fail-loud、显式启用注册固定
// provider 名、重复注册冲突透传、effect 生命周期释放独占槽、缺服务 fail-loud、默认组合
// （两模板 + web/super/embed profile）不含任何启用/挂载行。
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ETERNA_BROWSER_USE_PROVIDER_ENV,
  ETERNA_BROWSER_USE_PROVIDER_NAME,
  apply,
  inject,
  name,
  resolveBrowserUseProviderEnabled,
  type BrowserUseProviderContextLike,
  type BrowserUseRegistryLike,
} from '../src/browser-use-provider.ts'

/** 模拟官方 BrowserUseRegistry 独占语义（同名二次注册同样抛错）。 */
function createRegistry(): BrowserUseRegistryLike & { readonly calls: string[] } {
  let registration: string | undefined
  const calls: string[] = []
  return {
    calls,
    get providerName() {
      return registration
    },
    register(provider: string) {
      calls.push(provider)
      if (registration !== undefined) {
        throw new Error(`browser use provider "${registration}" is already registered`)
      }
      registration = provider
      return async () => {
        registration = undefined
      }
    },
  }
}

interface TestContext extends BrowserUseProviderContextLike {
  readonly effects: Array<{ label: string | undefined; dispose: () => void | Promise<void> }>
  disposeAll(): Promise<void>
}

function createContext(registry: BrowserUseRegistryLike | undefined): TestContext {
  const effects: TestContext['effects'] = []
  return {
    effects,
    ...(registry === undefined ? {} : { browserUse: registry }),
    effect(setup, label) {
      const cleanup = setup()
      effects.push({
        label,
        dispose: () => {
          if (typeof cleanup === 'function') return cleanup()
        },
      })
      return async () => {
        if (typeof cleanup === 'function') await cleanup()
      }
    },
    async disposeAll() {
      for (const effect of effects.splice(0).reverse()) await effect.dispose()
    },
  }
}

describe('browserUse provider 注册评估：开关解析（默认关闭）', () => {
  it('缺省 config 且无 env → 关闭；env 仅 1/true 开启，其余值一律关闭', () => {
    expect(resolveBrowserUseProviderEnabled(undefined, {})).toBe(false)
    expect(resolveBrowserUseProviderEnabled(null, {})).toBe(false)
    expect(resolveBrowserUseProviderEnabled({}, {})).toBe(false)
    expect(resolveBrowserUseProviderEnabled(undefined, { [ETERNA_BROWSER_USE_PROVIDER_ENV]: '1' })).toBe(true)
    expect(resolveBrowserUseProviderEnabled(undefined, { [ETERNA_BROWSER_USE_PROVIDER_ENV]: 'true' })).toBe(true)
    for (const raw of ['0', 'false', 'TRUE', 'yes', 'on', '']) {
      expect(resolveBrowserUseProviderEnabled(undefined, { [ETERNA_BROWSER_USE_PROVIDER_ENV]: raw })).toBe(false)
    }
  })

  it('config.enabled 显式优先并可覆盖 env（true 开启 / false 关闭）', () => {
    expect(resolveBrowserUseProviderEnabled({ enabled: true }, {})).toBe(true)
    expect(resolveBrowserUseProviderEnabled({ enabled: true }, { [ETERNA_BROWSER_USE_PROVIDER_ENV]: '0' })).toBe(true)
    expect(resolveBrowserUseProviderEnabled({ enabled: false }, { [ETERNA_BROWSER_USE_PROVIDER_ENV]: '1' })).toBe(false)
  })

  it('非法 config 形状或 enabled 类型 fail-loud', () => {
    expect(() => resolveBrowserUseProviderEnabled('yes', {})).toThrow('config 必须是对象')
    expect(() => resolveBrowserUseProviderEnabled([], {})).toThrow('config 必须是对象')
    expect(() => resolveBrowserUseProviderEnabled({ enabled: 'true' }, {})).toThrow('config.enabled 必须是 boolean')
  })
})

describe('browserUse provider 注册评估：apply 注册与生命周期', () => {
  const saved = process.env[ETERNA_BROWSER_USE_PROVIDER_ENV]
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, ETERNA_BROWSER_USE_PROVIDER_ENV)
    else process.env[ETERNA_BROWSER_USE_PROVIDER_ENV] = saved
  })

  it('默认关闭：不读取 browserUse、不注册、不挂 effect（零副作用）', () => {
    Reflect.deleteProperty(process.env, ETERNA_BROWSER_USE_PROVIDER_ENV)
    const register = vi.fn()
    const effectSpy = vi.fn(() => async () => {})
    let read = 0
    const ctx: BrowserUseProviderContextLike = {
      get browserUse() {
        read += 1
        return { register }
      },
      effect: effectSpy,
    }
    apply(ctx)
    apply(ctx, { enabled: false })
    expect(read).toBe(0)
    expect(register).not.toHaveBeenCalled()
    expect(effectSpy).not.toHaveBeenCalled()
  })

  it('显式启用（config.enabled=true）：注册固定 provider 名并挂 effect；重复注册冲突透传', async () => {
    const registry = createRegistry()
    const ctx = createContext(registry)
    apply(ctx, { enabled: true })
    expect(registry.calls).toEqual([ETERNA_BROWSER_USE_PROVIDER_NAME])
    expect(registry.providerName).toBe(ETERNA_BROWSER_USE_PROVIDER_NAME)
    expect(ctx.effects.map(effect => effect.label)).toEqual([`${name}.register`])

    // 第二个 provider（含同名）注册失败：官方独占约定，错误不吞。
    expect(() => registry.register(ETERNA_BROWSER_USE_PROVIDER_NAME)).toThrow('already registered')
    expect(() => registry.register('playwright-mcp')).toThrow('already registered')

    // 插件卸载释放独占槽：同一上下文可再次注册其它 provider。
    await ctx.disposeAll()
    expect(registry.providerName).toBeUndefined()
    expect(() => registry.register('playwright-mcp')).not.toThrow()
  })

  it('env 开关启用（ETERNA_BROWSER_USE_PROVIDER=1）', () => {
    process.env[ETERNA_BROWSER_USE_PROVIDER_ENV] = '1'
    const registry = createRegistry()
    const ctx = createContext(registry)
    apply(ctx)
    expect(registry.providerName).toBe(ETERNA_BROWSER_USE_PROVIDER_NAME)
  })

  it('启用但组合缺少 browserUse 服务 → fail-loud 明确报错', () => {
    const ctx = createContext(undefined)
    expect(() => {
      apply(ctx, { enabled: true })
    }).toThrow('@deepseek-ai/dsh-browser-use')
    expect(ctx.effects).toEqual([])
  })

  it('插件元数据：身份/注入面/固定 provider 名', () => {
    expect(name).toBe('eterna-browser-relay-browser-use')
    expect(inject).toEqual(['browserUse'])
    expect(ETERNA_BROWSER_USE_PROVIDER_ENV).toBe('ETERNA_BROWSER_USE_PROVIDER')
    expect(ETERNA_BROWSER_USE_PROVIDER_NAME).toBe('eterna-relay')
  })
})

describe('browserUse provider 注册评估：D10 默认不启用 / 不开放给所有账号', () => {
  it('两模板与 web/super/embed profile 均无 browserUse provider 挂载行', () => {
    const artifacts = [
      '../../../docker/profile/cordis.patch.yml.template',
      '../../../docker/profile/cordis.super.patch.yml.template',
      '../../../profiles/eterna-web/cordis.patch.yml',
      '../../../profiles/eterna-super/cordis.patch.yml',
      '../../../profiles/eterna-embed/cordis.patch.yml',
    ]
    for (const relative of artifacts) {
      const text = readFileSync(new URL(relative, import.meta.url), 'utf8')
      expect(text, relative).not.toContain('browser-use-provider')
      expect(text, relative).not.toContain('dsh-browser-use')
      expect(text, relative).not.toContain('ETERNA_BROWSER_USE_PROVIDER')
    }
  })
})
