/**
 * 客户端 bundle 构建:src/client/index.ts → lib/client.js。
 * 产物形态对齐 dsh 客户端包的闭包工厂工件:
 * 外层 window.__ModuleLoader__.load({id, factory}),factory(require) 内是 CJS
 * 模块体、返回 module.exports;基线外部模块(浏览器壳 PLATFORM_MODULES 种子表)
 * 以 require() 引用,由模块表在运行时注入。
 *
 * 本包额外依赖一个非种子基线:上游 Markdown 渲染件
 * (`@deepseek-ai/dsh-client-ui-primitives/client`,与预览器同一份实现)——不静态
 * 导入(避免 tsc 依赖上游类型面),由 client/primitives.ts 运行时间接 require
 * 上游模块 id,因此不进本表。
 */
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** dsh web 壳的平台基线模块(顾问面板同款子集 + react-dom)。 */
const BASELINE_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-locale',
]

mkdirSync(resolve(root, 'lib'), { recursive: true })

await build({
  entryPoints: [resolve(root, 'src/client/index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  outfile: resolve(root, 'lib/client.js'),
  external: BASELINE_EXTERNALS,
  minify: false,
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'info',
  banner: {
    js: 'window.__ModuleLoader__.load({\n  id: "@eterna/reader",\n  factory: (require) => {\n    var module = { exports: {} };\n    var exports = module.exports;\n',
  },
  footer: {
    js: '\n    return module.exports;\n  },\n});\n',
  },
})
