// P6b E2E(2026-11-30):个人插件 UI 半边全链——本地真 boot(profiles/eterna-web)
// + 真 Chromium:登录 → install(宿主半边 + dsh.client 工件)→ 浏览器宿主热加载
// (清单/工件改写/数据面,页面内带 dsh 鉴权)→ 设置弹窗分区渲染且数据面连通 →
// 停用即时卸载。附带深浅两主题 × 1440/900/390 截图(AGENTS.md 新增 UI 证据要求)。
//
// 用法:node scripts/team-platform-gates/p6b-e2e-tenant-ui.mjs
// 环境:仓库根 .env 需 ETERNA_ACCESS_ADMIN_USER/PASSWORD;使用 <repo>/.eterna-home
// (gitignored)与 Playwright chromium(packages/browser-relay/smoke/.browsers)。
// 零容器接触:不碰运行中的 eterna-agent;本地 boot 端口由 dsh 自选(--port 0)。
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOME = join(REPO, '.eterna-home')
const envText = readFileSync(join(REPO, '.env'), 'utf8')
const envVal = (k) => (envText.match(new RegExp('^' + k + '=(.*)$', 'm'))?.[1] ?? '').trim()
const ADMIN = { account: envVal('ETERNA_ACCESS_ADMIN_USER'), password: envVal('ETERNA_ACCESS_ADMIN_PASSWORD') }

const req = createRequire(join(REPO, 'packages/browser-relay/package.json'))
const { chromium } = req('playwright-core')
function findChromium(dir, d = 12) {
  if (d < 0) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { const r = findChromium(p, d - 1); if (r !== null) return r }
    else if (p.endsWith('/Chromium.app/Contents/MacOS/Chromium') || p.endsWith('/chrome')) return p
  }
  return null
}
const CHROME = findChromium(join(REPO, 'packages/browser-relay/smoke/.browsers/chromium'))
if (CHROME === null) throw new Error('本机无 playwright chromium')

const child = spawn(process.execPath, [join(REPO, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'eterna-web', '--no-open', '--port', '0'], {
  cwd: REPO,
  env: { ...process.env, DSH_HOME: HOME, ETERNA_ACCESS_SECURE: '0', ETERNA_PUBLIC_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stdout.on('data', (c) => { out += c })
child.stderr.on('data', (c) => { out += c })
const waitUrl = async () => {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    const m = out.match(/^dsh web: (\S+)$/m)
    if (m) return m[1]
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error('boot timeout\n' + out.slice(-3000))
}
const fail = async (msg, browser) => {
  console.error('FAIL', msg)
  if (browser) await browser.close().catch(() => {})
  child.kill('SIGTERM')
  process.exit(1)
}

let browser
try {
  const url = await waitUrl()
  const base = new URL(url).origin
  console.log('boot:', base)

  browser = await chromium.launch({ executablePath: CHROME, headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = context.pages()[0] ?? await context.newPage()
  page.on('console', msg => console.log('[console]', msg.type(), msg.text()))
  page.on('pageerror', err => console.log('[pageerror]', String(err).slice(0, 400)))
  page.on('response', res => { if (res.url().includes('/access/api/my-plugins')) console.log('[resp]', res.status(), res.url()) })
  page.on('requestfailed', req => { if (req.url().includes('my-plugins')) console.log('[reqfail]', req.url(), req.failure()?.errorText) })
  await page.goto(base + '/login', { waitUntil: 'networkidle' })
  if (await page.locator('#account').isVisible({ timeout: 3000 }).catch(() => false)) {
    await page.fill('#account', ADMIN.account)
    await page.fill('#password', ADMIN.password)
    await page.click('#go')
    await page.waitForTimeout(8000)
  }
  if (String(page.url()).includes('/login')) await fail(`登录失败 ${page.url()}`, browser)
  console.log('PASS 登录')

  const fixture = join(HOME, 'workspaces', ADMIN.account, 'plugins', 'hello-ui')
  rmSync(fixture, { recursive: true, force: true })
  mkdirSync(dirname(fixture), { recursive: true })
  cpSync(join(REPO, 'packages/brand/skills/dsh-doc/templates/personal-ui'), fixture, { recursive: true })

  const rpc = async (path, args) => {
    const run = () => page.evaluate(async ({ path, args }) => {
      const r = await fetch(path, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'ui-e2e-' + Math.random().toString(36).slice(2), method: path.replace(/^\/api\//u, ''), payload: { args } }),
      })
      const body = await r.json().catch(() => null)
      return { status: r.status, ok: body?.result?.ok === true, value: body?.result?.value, error: body?.result?.error ?? null }
    }, { path, args })
    await page.waitForLoadState('networkidle').catch(() => {})
    try { return await run() } catch { await page.waitForTimeout(1500); return await run() }
  }

  const install = await rpc('/api/my-plugins/install', { request: { name: 'hello-ui', dir: 'hello-ui' } })
  if (!install.ok) await fail(`install ${JSON.stringify(install)}`, browser)
  if (install.value?.mount?.ui?.rev === undefined) await fail(`mount 无 ui ${JSON.stringify(install)}`, browser)
  console.log('PASS install + mount(含界面)')

  // 页面内(带 dsh 鉴权)fetch 三个新端点
  const probe = await page.evaluate(async () => {
    const listRes = await fetch('/access/api/my-plugins/ui', { credentials: 'same-origin' })
    const list = await listRes.json()
    const item = list.items?.[0]
    const bundleRes = await fetch(item.url, { credentials: 'same-origin' })
    const bundle = await bundleRes.text()
    const httpRes = await fetch('/access/api/my-plugins/http', {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugin: item.pluginId, path: 'hello', args: { name: 'Browser' } }),
    })
    const httpBody = await httpRes.json()
    return { listStatus: listRes.status, count: list.items?.length ?? 0, item, bundleStatus: bundleRes.status, bundle, httpStatus: httpRes.status, httpBody }
  })
  if (probe.listStatus !== 200 || probe.count !== 1) await fail(`清单 ${JSON.stringify({ status: probe.listStatus, count: probe.count })}`, browser)
  if (probe.bundleStatus !== 200 || !probe.bundle.includes(probe.item.moduleId) || probe.bundle.includes('__ETERNA_TENANT_MODULE_ID__')) {
    await fail(`工件 ${probe.bundleStatus} 改写异常`, browser)
  }
  if (probe.httpStatus !== 200 || probe.httpBody?.value?.message?.includes('界面半边已连通') !== true) {
    await fail(`数据面 ${JSON.stringify(probe.httpBody)}`, browser)
  }
  console.log('PASS HTTP 面(清单/工件改写/数据面)')

  // 刷新页面 → 宿主热加载 → 打开设置弹窗 → 插件分区可见且数据面已连通
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(2500)
  // 更新说明浮层(ern-scrim)会挡住指针;先关掉。
  for (const label of ['以后再看', '知道了', '跳过']) {
    const button = page.getByText(label, { exact: true }).first()
    if (await button.isVisible({ timeout: 1500 }).catch(() => false)) {
      await button.click().catch(() => {})
      await page.waitForTimeout(800)
    }
  }
  // 账户胶囊旁的齿轮(aria-label=偏好设置)直接打开设置弹窗;菜单里的同名项是兜底。
  const gear = page.getByLabel('偏好设置').first()
  if (await gear.isVisible({ timeout: 8000 }).catch(() => false)) {
    await gear.click()
  } else {
    const menu = page.getByLabel('账户菜单').first()
    if (await menu.isVisible({ timeout: 3000 }).catch(() => false)) await menu.click()
    const settings = page.getByText('偏好设置', { exact: true }).first()
    if (await settings.isVisible({ timeout: 3000 }).catch(() => false)) await settings.click()
  }
  await page.waitForTimeout(1500)
  // 设置弹窗已开:点导航项「示例界面」渲染分区内容。
  const nav = page.getByText('示例界面', { exact: true }).first()
  if (await nav.isVisible({ timeout: 8000 }).catch(() => false)) await nav.click()
  await page.waitForTimeout(2000)
  const section = page.getByText('个人 UI 插件示例', { exact: true }).first()
  const visible = await section.isVisible({ timeout: 8000 }).catch(() => false)
  if (!visible) {
    const dump = await page.evaluate(() => [...document.querySelectorAll('button,[role="button"],[aria-label]')]
      .map(e => ({ tag: e.tagName, label: e.getAttribute('aria-label'), text: (e.textContent ?? '').trim().slice(0, 24), hidden: e.offsetParent === null }))
      .filter(e => e.label !== null || /设置|账户|偏好|Preferences|Account|Settings/u.test(e.text)).slice(0, 40))
    console.log('DOM candidates', JSON.stringify(dump, null, 2))
    await fail(`设置分区未出现(url=${page.url()})`, browser)
  }
  const connected = await page.getByText(/界面半边已连通/u).first().isVisible({ timeout: 5000 }).catch(() => false)
  if (!connected) await fail('分区出现但数据面未连通', browser)
  console.log('PASS 浏览器宿主加载(设置分区 + 数据面)')

  // ── 截图证据:深浅两主题 × 1440/900/390(gui-test-screenshots 约定) ──
  // 主题走「跟随系统」+ Playwright emulateMedia(colorScheme):不依赖菜单点击时序,
  // 同一页面按系统偏好渲染,与产品深/浅两套令牌完全同源。
  const shots = join(REPO, 'gui-test-screenshots', 'tenant-ui-plugin-1130')
  mkdirSync(shots, { recursive: true })
  const closeSettings = async () => {
    const close = page.getByText('关闭', { exact: true }).first()
    if (await close.isVisible({ timeout: 1500 }).catch(() => false)) await close.click()
    await page.waitForTimeout(600)
  }
  const openSettings = async () => {
    const gear = page.getByLabel('偏好设置').first()
    if (await gear.isVisible({ timeout: 4000 }).catch(() => false)) await gear.click()
    await page.waitForTimeout(1200)
  }
  await openSettings()
  const general = page.getByText('通用设置', { exact: true }).first()
  if (await general.isVisible({ timeout: 3000 }).catch(() => false)) await general.click()
  await page.waitForTimeout(1000)
  const followSystem = page.getByRole('button', { name: '跟随系统', pressed: false }).first()
  if (await followSystem.isVisible({ timeout: 3000 }).catch(() => false)) await followSystem.click()
  await page.waitForTimeout(1200)
  await closeSettings()

  const sizes = [[1440, 900], [900, 900], [390, 844]]
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForTimeout(1200)
    await page.setViewportSize({ width: 1440, height: 900 })
    await openSettings()
    const nav = page.getByText('示例界面', { exact: true }).first()
    if (await nav.isVisible({ timeout: 4000 }).catch(() => false)) await nav.click()
    await page.waitForTimeout(1200)
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(900)
      await page.screenshot({ path: join(shots, `ui-section-${theme}-${width}.png`) })
    }
    await closeSettings()
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByLabel('插件').first().click().catch(() => {})
    await page.waitForTimeout(800)
    const tab = page.getByRole('tab', { name: '我的插件' }).first()
    if (await tab.isVisible({ timeout: 3000 }).catch(() => false)) await tab.click()
    await page.waitForTimeout(1200)
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(900)
      await page.screenshot({ path: join(shots, `my-plugins-${theme}-${width}.png`) })
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  console.log('PASS 截图 12 张 →', shots)

  // 停用 → 刷新 → 分区消失(即时卸载路径)
  const disable = await rpc('/api/my-plugins/disable', { request: { pluginId: probe.item.pluginId } })
  if (!disable.ok) await fail(`disable ${JSON.stringify(disable)}`, browser)
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(2500)
  const stillThere = await page.getByText('个人 UI 插件示例', { exact: true }).first().isVisible({ timeout: 3000 }).catch(() => false)
  if (stillThere) await fail('停用后分区仍在', browser)
  console.log('PASS 停用后界面卸载')

  const record = {
    ranAt: new Date().toISOString(),
    base: 'local eterna-web profile (port 0)',
    checks: ['login', 'install+mount(ui.rev)', 'http:list/bundle-rewrite/data-plane', 'browser-host-load+section+data', 'disable-unmount'],
    screenshots: readdirSync(shots).sort().map(name => join('gui-test-screenshots', 'tenant-ui-plugin-1130', name)),
  }
  const evidence = join(REPO, 'acceptance', 'team-platform', 'p6b', 'evidence', 'tenant-ui')
  mkdirSync(evidence, { recursive: true })
  writeFileSync(join(evidence, 'record.json'), `${JSON.stringify(record, null, 2)}\n`)
  console.log('ALL PASS →', join(evidence, 'record.json'))
  await browser.close()
  child.kill('SIGTERM')
  process.exit(0)
} catch (error) {
  console.error('E2E 异常:', error)
  console.error(out.slice(-3000))
  if (browser) await browser.close().catch(() => {})
  child.kill('SIGTERM')
  process.exit(1)
}
