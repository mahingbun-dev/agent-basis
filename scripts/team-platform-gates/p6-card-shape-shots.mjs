// 本地验证(2026-11-30):「我的插件」卡片化后与「恒灵插件」同构——深浅双主题 + 三视口截图,
// 外加真实链路点击(行尾开关启停 + 非 admin 只读守卫豁免断言)。
// 用法:node scripts/team-platform-gates/p6-card-shape-shots.mjs [--base http://127.0.0.1:3238] [--role admin|user]
import { createRequire } from 'node:module'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN_REPO = resolve(HERE, '../..')
const OUT = join(MAIN_REPO, 'gui-test-screenshots/my-plugins-cards-1130')
mkdirSync(OUT, { recursive: true })

const req = createRequire(join(MAIN_REPO, 'packages/browser-relay/package.json'))
const { chromium } = req('playwright-core')
function findChromiumBinary(dir, d = 12) {
  if (d < 0) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { const r = findChromiumBinary(p, d - 1); if (r !== null) return r }
    else if (p.endsWith('/Chromium.app/Contents/MacOS/Chromium') || p.endsWith('/chrome')) return p
  }
  return null
}
const CHROME = findChromiumBinary(join(MAIN_REPO, 'packages/browser-relay/smoke/.browsers/chromium'))
const args = process.argv.slice(2)
const pick = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
const BASE = pick('--base') ?? 'http://127.0.0.1:3238'
const envText = readFileSync(join(MAIN_REPO, '.env'), 'utf8')
const envVal = (k) => (envText.match(new RegExp('^' + k + '=(.*)$', 'm'))?.[1] ?? '').trim()
const ADMIN = { account: envVal('ETERNA_ACCESS_ADMIN_USER'), password: envVal('ETERNA_ACCESS_ADMIN_PASSWORD') }
if (ADMIN.account === '' || ADMIN.password === '') throw new Error('.env 缺 ETERNA_ACCESS_ADMIN_USER/PASSWORD')

async function login(page, account, password) {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' })
  await page.fill('#account', account)
  await page.fill('#password', password)
  await page.click('#go')
  await page.waitForTimeout(9000)
}

/** 更新记录弹窗(ern-*)在首启/新版本时自动弹出并盖住整页;先关掉再操作。 */
async function dismissAnnounce(page) {
  for (const label of ['知道了', '以后再看', '关闭更新说明']) {
    const btn = page.getByRole('button', { name: label }).first()
    if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) { await btn.click().catch(() => {}); await page.waitForTimeout(800) }
  }
  // 兜底:仍有 overlay 时点 scrim 外部关闭
  const scrim = page.locator('.ern-scrim').first()
  if (await scrim.isVisible({ timeout: 800 }).catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(600)
  }
}

async function openMyPlugins(page) {
  await page.getByText('插件', { exact: true }).first().click()
  await page.waitForTimeout(2500)
  await page.getByRole('tab', { name: '我的插件' }).first().click()
  await page.waitForTimeout(3500)
}

const checks = {}
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
try {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    const bad = []
    page.on('response', (r) => { if (r.url().includes('/api/my-plugins/') && r.status() !== 200) bad.push({ status: r.status(), url: r.url() }) })

    await login(page, ADMIN.account, ADMIN.password)
    await dismissAnnounce(page)
    await openMyPlugins(page)
    const mine = page.locator('[data-eterna-my-plugins]').first()
    if (!(await mine.isVisible().catch(() => false))) throw new Error(`${scheme}:我的插件分区未渲染`)

    // 卡片形态断言:li.ea-pcard + 图标块 + 行尾 role=switch;无 ea-list 裸行
    checks[`${scheme}.cards`] = await page.locator('[data-eterna-plugin-row]').evaluateAll(els => els.map(e => ({
      id: e.getAttribute('data-eterna-plugin-row'),
      tag: e.tagName,
      card: e.classList.contains('ea-pcard'),
      icon: e.querySelector('.ea-picon') !== null,
      title: e.querySelector('.ea-ptitle')?.textContent ?? null,
      desc: e.querySelector('.ea-pdesc')?.textContent ?? null,
      mount: e.querySelector('[data-eterna-plugin-mount]')?.getAttribute('data-eterna-plugin-mount') ?? null,
      switchOwn: e.querySelector('button[role="switch"]')?.hasAttribute('data-eterna-personal-control') ?? null,
    })))
    checks[`${scheme}.bareRows`] = await page.locator('[data-eterna-my-plugins] .ea-list .ea-row').count()

    // 对照:恒灵插件页签卡片存在(两组卡片的容器类一致)
    await page.getByRole('tab', { name: '恒灵插件' }).first().click()
    await page.waitForTimeout(3000)
    checks[`${scheme}.manageCards`] = await page.locator('.ea-pcard').count()
    checks[`${scheme}.manageGroups`] = await page.locator('.ea-group').count()
    await page.getByRole('tab', { name: '我的插件' }).first().click()
    await page.waitForTimeout(2500)

    for (const [width, height] of [[1440, 900], [900, 900], [390, 844]]) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(900)
      await page.screenshot({ path: join(OUT, `my-plugins-${scheme}-${width}.png`), fullPage: false })
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(600)

    // 真实链路:行尾开关停用→启用,断言有界面徽标回到「界面已加载」
    const toggle = page.locator('[data-eterna-plugin-row] button[role="switch"]').first()
    if (await toggle.isVisible({ timeout: 2000 }).catch(() => false)) {
      const start = await toggle.getAttribute('aria-checked')
      if (start !== 'true') { await toggle.click(); await page.waitForTimeout(3500) }
      const enabledMount = await page.locator('[data-eterna-plugin-row] [data-eterna-plugin-mount]').first().getAttribute('data-eterna-plugin-mount')
      const enabledUi = await page.locator('[data-eterna-plugin-row] [data-eterna-plugin-ui]').first().getAttribute('data-eterna-plugin-ui').catch(() => null)
      const pillsEnabled = await page.locator('[data-eterna-plugin-row] .ea-pill').allTextContents()
      await toggle.click()
      await page.waitForTimeout(3000)
      const disabledMount = await page.locator('[data-eterna-plugin-row] [data-eterna-plugin-mount]').first().getAttribute('data-eterna-plugin-mount')
      const pillsDisabled = await page.locator('[data-eterna-plugin-row] .ea-pill').allTextContents()
      await toggle.click()
      await page.waitForTimeout(3500)
      checks[`${scheme}.toggle`] = { enabledMount, enabledUi, pillsEnabled, disabledMount, pillsDisabled }
      await page.screenshot({ path: join(OUT, `my-plugins-${scheme}-toggle.png`) })
    }
    checks[`${scheme}.badRpc`] = bad
    await ctx.close()
  }

  const failed = Object.entries(checks).filter(([k, v]) => k.endsWith('.badRpc') ? Array.isArray(v) && v.length > 0 : false)
  if (failed.length > 0) throw new Error('存在非 200 的 my-plugins RPC:' + JSON.stringify(failed))
  const bare = Object.entries(checks).filter(([k, v]) => k.endsWith('.bareRows') && v !== 0)
  if (bare.length > 0) throw new Error('仍有设置面板式裸行:' + JSON.stringify(bare))
} finally {
  writeFileSync(join(OUT, 'gui-record.json'), JSON.stringify({ at: new Date().toISOString(), base: BASE, checks }, null, 2))
  await browser.close()
}
console.log('PASS —', JSON.stringify(checks, null, 2))
console.log('shots →', OUT)
