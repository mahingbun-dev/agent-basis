#!/usr/bin/env node
/**
 * App 下载页视觉验证（56 号 §11.2）。
 *
 * 三视口 × 双主题：1440 / 900 / 390，light / dark。
 * 同时断言页面关键事实（版本号/体积出现、下载链接存在、未签名提示存在），
 * 不只看图——截图可能白屏而脚本"成功"。
 *
 * **只登录一次**：access 的登录限流是每 IP 每账号 5 次/60s，12 个组合各建新
 * context 会当场撞到限流（实测第 2 个组合起全部 401）。所以复用同一 context，
 * 只切 viewport / colorScheme。
 *
 * 用法：
 *   node scripts/shots-mobile-app-page.mjs --base=http://127.0.0.1:3237 \
 *     --account=tester --password=... --out=gui-test-screenshots/mobile-app-page
 */

import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '/Users/sunny/code/agent-basis/node_modules/.pnpm/playwright-core@1.65.0/node_modules/playwright-core/index.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const BASE = arg('base')
const ACCOUNT = arg('account')
const PASSWORD = arg('password')
const OUT = resolve(ROOT, arg('out', 'gui-test-screenshots/mobile-app-page'))
if (!BASE || !ACCOUNT || !PASSWORD) {
  console.error('需要 --base= --account= --password=')
  process.exit(2)
}
mkdirSync(OUT, { recursive: true })

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900, mobile: false },
  { name: '900', width: 900, height: 900, mobile: false },
  { name: '390', width: 390, height: 844, mobile: true },
]

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const results = []
const expect = (name, ok, detail) => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()

// ── 登录一次 ───────────────────────────────────────────────────────────────
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(1200)
if (page.url().includes('/login')) {
  await page.fill('#account', ACCOUNT)
  await page.fill('#password', PASSWORD)
  await Promise.all([
    page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 25000 }),
    page.click('#go'),
  ])
  expect('登录成功', true)
} else {
  expect('已在会话内（跳过登录）', true)
}
await page.waitForTimeout(2500)

/**
 * 首登录的「更新记录」公告：点「以后再看」后还要等 toast 退净，
 * 它的 overlay 层在退场动画期间会吞掉侧栏点击（实测 3s）。每次重载后都会弹。
 */
async function dismissAnnouncement() {
  const dismiss = page.getByRole('button', { name: '以后再看' }).first()
  if (await dismiss.count() > 0) {
    await dismiss.click({ timeout: 5000 }).catch(() => {})
    await page.waitForFunction(
      () => ![...document.querySelectorAll('[data-shell-overlay="true"] *')]
        .some(el => (el.textContent ?? '').includes('以后再看')),
      { timeout: 15000 },
    ).catch(() => {})
  }
  await page.waitForTimeout(1200)
}
await dismissAnnouncement()

/**
 * 桌面（≥760）侧栏常驻，什么都不用做——点底部导航反而会切走。
 * 窄屏侧栏在抽屉里：点底部导航「面板」把抽屉打开。
 */
async function ensureSidebarVisible() {
  if (await page.evaluate(() => window.innerWidth) >= 760) return
  const navPanels = page.locator('.et-m-nav-item').nth(1)
  if (await navPanels.count() > 0 && await navPanels.isVisible().catch(() => false)) {
    await navPanels.click().catch(() => {})
    await page.waitForTimeout(900)
  }
}

/**
 * 点侧栏「移动端」并等页面文本出现。真值判定用 body 文本，不用 attached。
 * 必须点 BUTTON 本体（aria-label=移动端），不能点里面的 span：
 * 实测点 span 时选中不生效（页面不挂载），点按钮才切换 main 槽。
 */
async function openDownloadPage() {
  const item = page.getByRole('button', { name: '移动端', exact: true }).first()
  // 刚 goto 完侧栏可能还没水合，等它可见再点（点早等于点空）
  await item.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
  if (await item.count() === 0) return false
  await item.click({ timeout: 10000 }).catch(() => {})
  return page.waitForFunction(
    () => (document.body.innerText ?? '').includes('移动端 App'),
    { timeout: 20000 },
  ).then(() => true).catch(() => false)
}

for (const theme of ['light', 'dark']) {
  for (const vp of VIEWPORTS) {
    await page.emulateMedia({ colorScheme: theme })
    // 视口一律走 Playwright 的 setViewportSize:context 建时给了 viewport,
    // Playwright 自己持有 device metrics,手工 CDP setDeviceMetricsOverride 会被
    // 它下一次动作覆盖掉(实测 390 覆盖后 innerWidth 仍是 900,截图静默变宽)。
    // 触控与 UA 另外用 CDP 补——这两项不影响布局宽度。
    await page.setViewportSize({ width: vp.width, height: vp.height })
    const cdp = await context.newCDPSession(page)
    if (vp.mobile) {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA })
    } else {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: '' })
    }
    await cdp.detach()

    // 每轮整页重载：切视口后上游会把侧栏/主区槽留在旧形态（实测从 390 回
    // 1440 后侧栏条目点不动，连续两轮 0 个下载链接）。重载让布局按新宽度重建，
    // 比在残留状态上补点击可靠。
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3000)
    await dismissAnnouncement()

    // main keyed 槽重载后回落到会话，每轮都要主动开一次。判定用下载按钮数量
    // 这个硬证据——它是本页独有的 DOM，会话视图里不存在。
    await ensureSidebarVisible()
    const reopened = await openDownloadPage()
    if (!reopened) {
      await ensureSidebarVisible()
      await openDownloadPage()
    }
    await page.waitForTimeout(700)
    const open = await page.locator('a.et-m-download').count() === 2

    const shot = join(OUT, `${theme}-${vp.name}.png`)
    await page.screenshot({ path: shot, fullPage: false })
    // 视口真值断言：CDP 覆盖失败时 innerWidth 会仍是旧值，截图静默变成错误宽度
    const innerWidth = await page.evaluate(() => window.innerWidth)
    expect(`${theme}/${vp.name} 视口宽度生效`, Math.abs(innerWidth - vp.width) <= 20, `innerWidth=${innerWidth}`)

    const body = await page.evaluate(() => document.body.innerText ?? '')
    const downloadCount = await page.locator('a.et-m-download').count()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)

    expect(`${theme}/${vp.name} 打开下载页`, open)
    expect(`${theme}/${vp.name} 标题在`, body.includes('移动端 App'))
    expect(`${theme}/${vp.name} 版本号在`, body.includes('恒灵 1.0'), body.match(/恒灵 [\d.]+/u)?.[0] ?? '(无)')
    expect(`${theme}/${vp.name} 两平台卡在`, body.includes('Android') && body.includes('iOS'))
    expect(`${theme}/${vp.name} 下载链接数=2`, downloadCount === 2, `实际 ${downloadCount}`)
    expect(`${theme}/${vp.name} 未签名提示在`, body.includes('未签名'))
    expect(`${theme}/${vp.name} 无横向溢出`, !overflow)
    console.log(`  → ${shot}`)
  }
}

await context.close()
await browser.close()

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
