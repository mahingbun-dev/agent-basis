/**
 * @eterna/brand 测试:
 * - Host 半边:服务端 index.html/manifest 改写、模型侧 assemble 文案改写、
 *   webServer 缺席(embed 档)时降级不炸;
 * - 默认导出插件形态;
 * - client bundle 工件形态 + vm 冒烟(伪 window 装载断言 apply/inject,并驱动 apply:
 *   注册四个官方品牌槽位、document.title 写入守卫与 disposer 恢复;旧 DOM 文本/鲸鱼/
 *   favicon/locale/观察器面已按 WP2.4 移除)。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import plugin, {
  ASSEMBLE_EVENT, defineBrandPlugin, rebrandAssembly, rebrandIndexHtml, rebrandManifest, rebrandText,
} from '../src/index.ts'

const root = join(import.meta.dirname, '..')
const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

describe('插件形态', () => {
  it('default export:name=eterna-brand,apply 返回 disposer', () => {
    expect(plugin.name).toBe('eterna-brand')
    expect(typeof plugin.apply).toBe('function')
    const dispose = plugin.apply({ inject: () => undefined, on: () => () => undefined })
    expect(typeof dispose).toBe('function')
    dispose()
  })

  it('webServer 缺席(embed 档):apply 照常返回,assemble 监听仍注册', () => {
    const off = vi.fn()
    const on = vi.fn(() => off)
    const dispose = plugin.apply({ inject: () => undefined, on })
    expect(on).toHaveBeenCalledWith(ASSEMBLE_EVENT, expect.any(Function))
    dispose()
    expect(off).toHaveBeenCalled()
  })
})

describe('服务端页面改写(index.html / manifest)', () => {
  it('index.html:标题、apple 短名与 HTML 内品牌文案', () => {
    const upstream = '<meta name="apple-mobile-web-app-title" content="DSH" />\n<title>DeepSeek Harness</title>'
    const out = rebrandIndexHtml(upstream)
    expect(out).toContain('<title>EternaAgent</title>')
    expect(out).toContain('content="EternaAgent"')
    expect(out).not.toContain('DeepSeek Harness')
  })

  it('index.html:真实标识符一律不动(包名/引导变量/命令)', () => {
    const upstream = 'plugins/??@deepseek-ai/dsh-client-modules/client.js __DSH_BOOT__ dsh --profile DSH_HOME'
    expect(rebrandIndexHtml(upstream)).toBe(upstream)
  })

  it('index.html:上游鲸鱼 favicon 链接替换为唯一品牌稳定路由', () => {
    const upstream = [
      '<head>',
      '  <link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />',
      '  <link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />',
      '  <title>DeepSeek Harness</title>',
      '</head>',
    ].join('\n')
    const out = rebrandIndexHtml(upstream)
    expect(out).not.toContain('favicon-dark.svg')
    expect(out).not.toContain('./favicon.svg')
    expect(out.match(/rel="icon"/g)).toHaveLength(1)
    expect(out).toContain('href="/eterna-brand/icon.svg"')
    expect(rebrandIndexHtml(out)).toBe(out)
  })

  it('index.html:无 icon 声明时在 head 结束前补入品牌图标', () => {
    const upstream = '<head><title>DeepSeek Harness</title></head>'
    const out = rebrandIndexHtml(upstream)
    expect(out).toContain('href="/eterna-brand/icon.svg"')
    expect(out.indexOf('href="/eterna-brand/icon.svg"')).toBeLessThan(out.indexOf('</head>'))
  })

  it('index.html:幂等(tapIndex 每次渲染都会跑)', () => {
    const once = rebrandIndexHtml('<title>DeepSeek Harness</title>')
    expect(rebrandIndexHtml(once)).toBe(once)
  })

  it('manifest:name/short_name 品牌化,favicon/图标等字段原样保留', () => {
    const upstream = JSON.stringify({ name: 'DeepSeek Harness', short_name: 'DSH', start_url: './', icons: [{ src: 'icon-192.png' }] })
    const parsed = JSON.parse(rebrandManifest(upstream)) as Record<string, unknown>
    expect(parsed['name']).toBe('EternaAgent')
    expect(parsed['short_name']).toBe('EternaAgent')
    expect(parsed['icons']).toEqual([{ src: 'icon-192.png' }])
  })

  it('manifest:非法 JSON 原样返回(不阻断 PWA 资源)', () => {
    expect(rebrandManifest('not json')).toBe('not json')
  })
})

describe('模型侧文案改写(assemble 瀑布)', () => {
  it('身份句 + 三处运行时上下文改写,段名与工具声明不动', () => {
    const assembly = {
      sections: [
        { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { name: 'tool:bash', text: 'bash tool' },
      ],
      contexts: [
        { name: 'sandbox:policy', text: 'Current DSH file policy: workspace-write.' },
        { name: 'harness:source', text: 'Current DeepSeek Harness implementation checkout: "/opt/dsh".' },
        { name: 'app:web-surface', text: 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:3080".' },
      ],
      tools: [{ name: 'bash' }],
    }
    expect(rebrandAssembly(assembly)).toBe(true)
    expect(assembly.sections[0]?.text).toBe('You are an AI agent powered by EternaAgent.')
    expect(assembly.sections[1]?.text).toBe('bash tool')
    expect(assembly.contexts[0]?.text).toBe('Current EternaAgent file policy: workspace-write.')
    expect(assembly.contexts[1]?.text).toContain('Current EternaAgent implementation checkout')
    expect(assembly.contexts[2]?.text).toContain('Current EternaAgent Web GUI URL')
    expect(assembly.tools).toEqual([{ name: 'bash' }])
  })

  it('DSH_HOME 等标识符不被误改', () => {
    expect(rebrandText('Read $DSH_HOME/.env before DSH_PROFILE_DIR')).toBe('Read $DSH_HOME/.env before DSH_PROFILE_DIR')
  })

  it('非法载荷(undefined/字符串)安全返回 false', () => {
    expect(rebrandAssembly(undefined)).toBe(false)
    expect(rebrandAssembly('x')).toBe(false)
  })
})

describe('客户端 bundle 契约(WP2.4:官方槽位 + 标题写入守卫)', () => {
  it('bundle 工件形态:闭包工厂 + id 对齐', () => {
    expect(bundle.startsWith('window.__ModuleLoader__.load({')).toBe(true)
    expect(bundle).toContain('id: "@eterna/brand"')
    expect(bundle.trimEnd().endsWith('});')).toBe(true)
  })

  it('旧 DOM 覆写面已移除:无文本规则/鲸鱼置换/favicon/locale/观察器', () => {
    expect(bundle).not.toContain('方寸灵台')
    expect(bundle).not.toContain('探索未至之境')
    expect(bundle).not.toContain('powered by')
    expect(bundle).not.toContain('data:image/svg+xml')
    expect(bundle).not.toContain('MutationObserver')
    expect(bundle).not.toContain('createTreeWalker')
    expect(bundle).not.toContain('brand.localBuild')
    expect(bundle).not.toContain('0 0 23.16 17.04')
  })

  it('vm 冒烟:inject=[slots];apply 注册四个官方槽位;title 写入替换且 disposer 恢复', () => {
    const loaded: Record<string, unknown> = {}

    interface FakeNode {
      tag: string
      id: string
      textContent: string
      attrs: Record<string, string>
      setAttribute(name: string, value: string): void
      remove(): void
    }

    class FakeDocument {
      readonly head: { append(node: FakeNode): void }
      readonly body = { setAttribute: () => undefined, removeAttribute: () => undefined }
      readonly nodes: FakeNode[] = []
      private readonly titleNode: FakeNode
      constructor() {
        this.head = { append: (node) => { this.nodes.push(node) } }
        this.titleNode = {
          tag: 'title', id: '', textContent: 'DeepSeek Harness', attrs: {},
          setAttribute: () => undefined, remove: () => undefined,
        }
      }
      get title(): string { return this.titleNode.textContent }
      set title(value: string) { this.titleNode.textContent = value }
      querySelector(selector: string): FakeNode | null {
        if (selector.startsWith('#')) return this.nodes.find(node => node.id === selector.slice(1)) ?? null
        const attr = /^style\[([a-z-]+)\]$/u.exec(selector)
        if (attr !== null) return this.nodes.find(node => node.attrs[attr[1] as string] !== undefined) ?? null
        return null
      }
      querySelectorAll(): FakeNode[] { return [] }
      createElement(tag: string): FakeNode {
        const node: FakeNode = {
          tag, id: '', textContent: '', attrs: {},
          setAttribute(name: string, value: string) { node.attrs[name] = value },
          remove: () => {
            const index = this.nodes.indexOf(node)
            if (index >= 0) this.nodes.splice(index, 1)
          },
        }
        return node
      }
    }
    const doc = new FakeDocument()

    const sandbox = {
      window: {
        __ModuleLoader__: {
          load: (spec: { id: string; factory: (require: (name: string) => unknown) => unknown }) => {
            loaded[spec.id] = spec.factory(() => undefined)
          },
        },
      },
      document: doc,
      Document: FakeDocument,
    }
    vm.runInContext(bundle, vm.createContext(sandbox))
    const exports = loaded['@eterna/brand'] as { apply: (ctx: unknown) => () => void; inject?: string[] }
    expect(exports.inject).toEqual(['slots'])

    const injected: string[] = []
    const registered: string[] = []
    const disposed: string[] = []
    const dispose = exports.apply({
      slots: {
        inject(name: string, contribute: () => unknown): () => void {
          injected.push(name)
          const handle = contribute()
          return typeof handle === 'function' ? handle as () => void : () => undefined
        },
        register(options: { name: string }): () => void {
          registered.push(options.name)
          return () => { disposed.push(options.name) }
        },
      },
    })
    // ① 只注册四个官方槽位(顺序与 ui-sidebar / ui-conversation 声明一致)
    expect(injected).toEqual([
      'sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.frame', 'conversation.hero.brand.mark',
    ])
    expect(registered).toEqual(injected)
    // ② title 写入守卫:启动时纠正已有上游名,后续会话标题写入同样替换
    expect(doc.title).toBe('EternaAgent')
    doc.title = '我的会话 — DeepSeek Harness'
    expect(doc.title).toBe('我的会话 — EternaAgent')
    // ③ 无 favicon 注入、无 locale 覆写;D14 自注入令牌与 hero 样式保留
    expect(doc.nodes.some(node => node.tag === 'link')).toBe(false)
    expect(doc.nodes.find(node => node.id === 'eterna-ui-tokens')).toBeDefined()
    expect(doc.nodes.find(node => node.attrs['data-eterna-hero-styles'] !== undefined)).toBeDefined()
    // ④ disposer 撤销四槽位并恢复 document.title 原属性描述符
    dispose()
    expect(disposed).toEqual(injected)
    doc.title = '恢复 — DeepSeek Harness'
    expect(doc.title).toBe('恢复 — DeepSeek Harness')
  })
})


describe('manifest 路由注册(rc.2 路由级 auth 契约)', () => {
  interface Route {
    kind: 'exact'
    path: string
    auth?: 'anonymous' | 'required'
    resource: (request: Request, peer?: unknown) => Promise<Response>
  }

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-brand-'))
    const manifestPath = join(dir, 'manifest.webmanifest')
    writeFileSync(manifestPath, JSON.stringify({
      name: 'DeepSeek Harness',
      short_name: 'DSH',
      start_url: './',
      icons: [{ src: 'icon-192.png' }],
    }))
    const routes: Route[] = []
    const taps: Array<(html: string) => string> = []
    const webServer = {
      register(route: Route): () => void {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
      tapIndex(transform: (html: string) => string): () => void {
        taps.push(transform)
        return () => {
          const index = taps.indexOf(transform)
          if (index >= 0) taps.splice(index, 1)
        }
      },
    }
    const dispose = defineBrandPlugin({ manifestPath }).apply({
      inject: (deps: readonly string[], callback: (inner: never) => void) => {
        expect(deps).toEqual(['webServer'])
        callback({
          inject: () => undefined,
          on: () => () => undefined,
          get: (key: string) => (key === 'webServer' ? webServer : undefined),
        } as never)
      },
      on: () => () => undefined,
    })
    return { dir, manifestPath, routes, taps, dispose }
  }

  it('注册 exact /manifest.webmanifest + /eterna-brand/icon.svg 且 auth=anonymous,tapIndex 同装;disposer 全回收', () => {
    const { dir, routes, taps, dispose } = setup()
    try {
      expect(routes.map(route => route.path).sort()).toEqual(['/eterna-brand/icon.svg', '/manifest.webmanifest'])
      expect(routes.find(route => route.path === '/manifest.webmanifest')).toMatchObject({
        kind: 'exact', path: '/manifest.webmanifest', auth: 'anonymous',
      })
      expect(routes.find(route => route.path === '/eterna-brand/icon.svg')).toMatchObject({
        kind: 'exact', path: '/eterna-brand/icon.svg', auth: 'anonymous',
      })
      expect(taps).toHaveLength(1)
      expect(taps[0]?.('<title>DeepSeek Harness</title>')).toContain('<title>EternaAgent</title>')
      dispose()
      expect(routes).toHaveLength(0)
      expect(taps).toHaveLength(0)
    } finally {
      dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('favicon resource:GET 200 品牌 SVG / HEAD 200 无体 / POST 405', async () => {
    const { dir, routes, dispose } = setup()
    try {
      const resource = routes.find(route => route.path === '/eterna-brand/icon.svg')?.resource
      expect(typeof resource).toBe('function')
      const get = await resource?.(new Request('http://app.local/eterna-brand/icon.svg'))
      expect(get?.status).toBe(200)
      expect(get?.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
      expect(await get?.text()).toContain('#146ef5')
      const head = await resource?.(new Request('http://app.local/eterna-brand/icon.svg', { method: 'HEAD' }))
      expect(head?.status).toBe(200)
      expect(head?.body).toBeNull()
      for (const method of ['POST', 'PUT', 'DELETE']) {
        const denied = await resource?.(new Request('http://app.local/eterna-brand/icon.svg', { method }))
        expect(denied?.status).toBe(405)
        expect(denied?.headers.get('allow')).toBe('GET, HEAD')
      }
    } finally {
      dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resource 四态:GET 200 品牌化 no-cache / HEAD 200 无体 / POST 405 Allow / 缺文件 404', async () => {
    const { dir, manifestPath, routes, dispose } = setup()
    try {
      const resource = routes.find(route => route.path === '/manifest.webmanifest')?.resource
      expect(typeof resource).toBe('function')
      const get = await resource?.(new Request('http://app.local/manifest.webmanifest'), { id: 'peer' })
      expect(get?.status).toBe(200)
      expect(get?.headers.get('content-type')).toBe('application/manifest+json')
      expect(get?.headers.get('cache-control')).toBe('no-cache')
      const parsed = JSON.parse(await get?.text() ?? '{}') as Record<string, unknown>
      expect(parsed['name']).toBe('EternaAgent')
      expect(parsed['short_name']).toBe('EternaAgent')

      const head = await resource?.(new Request('http://app.local/manifest.webmanifest', { method: 'HEAD' }))
      expect(head?.status).toBe(200)
      expect(head?.headers.get('content-type')).toBe('application/manifest+json')
      expect(head?.body).toBeNull()

      for (const method of ['POST', 'PUT', 'DELETE']) {
        const denied = await resource?.(new Request('http://app.local/manifest.webmanifest', { method }))
        expect(denied?.status).toBe(405)
        expect(denied?.headers.get('allow')).toBe('GET, HEAD')
      }

      rmSync(manifestPath)
      const missing = await resource?.(new Request('http://app.local/manifest.webmanifest'))
      expect(missing?.status).toBe(404)
    } finally {
      dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
