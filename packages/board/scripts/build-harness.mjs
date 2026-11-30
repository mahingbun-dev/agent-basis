/**
 * 客户端验收 harness 构建:src/client/harness.tsx → lib/harness.js + lib/harness.html。
 *
 * 与生产 bundle 的区别:react/react-dom **打进产物**(不依赖宿主模块表)、
 * 令牌走 WEBFLOW 独立页模式(页面自己切 data-eterna-theme),供本机点击/截图验收。
 */
import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(resolve(root, 'lib'), { recursive: true })

await build({
  entryPoints: [resolve(root, 'src/client/harness.tsx')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  outfile: resolve(root, 'lib/harness.js'),
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'warning',
})

writeFileSync(resolve(root, 'lib/harness.html'), `<!DOCTYPE html>
<html lang="zh-CN" data-eterna-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>任务看板 · 客户端验收 harness</title>
<style>
  html, body, #root { height: 100%; margin: 0; }
  body { background: var(--et-bg); }
  [data-theme-switch] {
    position: fixed; right: 16px; bottom: 16px; z-index: 40;
    display: flex; gap: 4px; padding: 4px;
    border: 1px solid var(--et-border); border-radius: var(--et-radius-pill);
    background: var(--et-surface); box-shadow: var(--et-shadow-r2);
  }
  [data-theme-switch] button {
    min-height: 32px; padding: 0 12px; border: 0; border-radius: var(--et-radius-pill);
    background: transparent; color: var(--et-muted); font-size: 12px; cursor: pointer;
  }
  [data-theme-switch] button[aria-pressed='true'] { background: var(--et-surface-3); color: var(--et-fg); }
</style>
</head>
<body>
<div id="root"></div>
<div data-theme-switch role="group" aria-label="主题预览">
  <button type="button" data-theme="light" aria-pressed="true">浅色</button>
  <button type="button" data-theme="dark" aria-pressed="false">深色</button>
</div>
<script src="./harness.js"></script>
<script>
  (function () {
    var root = document.documentElement
    document.querySelectorAll('[data-theme]').forEach(function (button) {
      button.addEventListener('click', function () {
        root.setAttribute('data-eterna-theme', button.getAttribute('data-theme'))
        document.querySelectorAll('[data-theme]').forEach(function (other) {
          other.setAttribute('aria-pressed', other === button ? 'true' : 'false')
        })
      })
    })
  })()
</script>
</body>
</html>
`, 'utf8')
