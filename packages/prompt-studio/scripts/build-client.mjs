/**
 * 客户端 bundle 构建:src/client/index.ts → lib/client.js。
 * 产物形态对齐 dsh 客户端包的闭包工厂工件(tsdown clientBundle 预设的输出形状,
 * 见 packages/panel/scripts/build-client.mjs 与任一 dsh-client-<name> 包的
 * lib/client.js):外层 window.__ModuleLoader__.load({id, factory}),
 * factory(require) 内是 CJS 模块体、返回 module.exports;基线外部模块
 * (浏览器壳 PLATFORM_MODULES 种子表)以 require() 引用,由模块表在运行时注入。
 */
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** rc.2 平台基线模块:与 dsh-web-frontend@0.3.0-rc.2 的 PLATFORM_MODULES 种子表
 *  逐字一致(上游 packages/client/web/src/platform.ts,2026-12-16 实读);未引用的
 *  条目对产物无影响。 */
const BASELINE_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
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
    js: 'window.__ModuleLoader__.load({\n  id: "@eterna/prompt-studio",\n  factory: (require) => {\n    var module = { exports: {} };\n    var exports = module.exports;\n',
  },
  footer: {
    js: '\n    return module.exports;\n  },\n});\n',
  },
})
