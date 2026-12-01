#!/usr/bin/env node
/**
 * 「主控与执行模型」设置卡视觉验收(60 号 WP6/§16.4)。
 *
 * 深浅两主题 × 1440/900/390 三视口,共 6 张;每张都断言关键事实(不只看图):
 * - 卡片挂载 [data-eterna-tasks-model-policy],7 个角色各出现**恰好一次**;
 * - 主模型选择器的计算样式确实来自 --et-* 令牌(边框/圆角/字号),不是浏览器默认控件
 *   (2026-12-01 实测:模型策略卡最初的 CSS 只写在 [data-eterna-tasks-settings] 根下,
 *   卡片样式整块失效,靠截图才发现);
 * - 无横向溢出(390 视口最容易暴露)。
 *
 * 登录只做一次(access 限流 5 次/60s),之后复用同一 context 只切 viewport/colorScheme
 * ——Playwright 的 viewport 必须在 newContext 时给,故按「主题 × 视口」各建 context 会撞限流,
 * 改为一个 context 内 setViewportSize(真值用 innerWidth 断言)。
 *
 * 用法:
 *   node scripts/shots-model-policy.mjs --base=http://127.0.0.1:PORT --account=a --password=p \
 *     --out=gui-test-screenshots/model-policy
 */
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}
const BASE = arg('base')
const ACCOUNT = arg('account')
const PASSWORD = arg('password')
const OUT = resolve(ROOT, arg('out', 'gui-test-screenshots/model-policy'))
if (!BASE || !ACCOUNT || !PASSWORD) {
  console.error('需要 --base= --account= --password=')
  process.exit(2)
}
mkdirSync(OUT, { recursive: true })

const relayRequire = createRequire(join(ROOT, 'packages', 'browser-relay', 'package.json'))
const { chromium } = relayRequire('playwright-core')

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '900', width: 900, height: 900 },
  { name: '390', width: 390, height: 844 },
]
const THEMES = ['light', 'dark']

const results = []
const check = (label, ok, detail) => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
const page = await context.newPage()

// ── 登录(两步:POST /login 只回 redirect,必须跟一次才铸 dsh cookie)─────────
{
  const response = await page.request.post(`${BASE}/login`, {
    data: { account: ACCOUNT, password: PASSWORD },
    headers: { 'content-type': 'application/json' },
  })
  check('登录请求成功', response.ok(), `status=${response.status()}`)
  const body = await response.json().catch(() => null)
  const redirect = typeof body?.redirect === 'string' ? body.redirect : ''
  check('登录返回 redirect', redirect !== '', redirect === '' ? '' : '有')
  if (redirect !== '') {
    let path = redirect
    try { path = new URL(redirect).pathname + new URL(redirect).search } catch { /* 已是相对路径 */ }
    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' })
  }
  await page.waitForSelector('html[data-eterna-access-role]', { timeout: 20_000 })
  await page.waitForTimeout(1200)
}

/**
 * 打开设置弹窗并切到「主控与执行模型」分区(幂等:已打开就直接切分区)。
 *
 * 两个入口口径(2026-12-01 实测):
 * - ≥760:侧栏底部账号齿轮 `button[aria-label="偏好设置"]`;
 * - <760:侧栏收起,入口是底栏「设置」tab(`.hHd-*` 底栏,角色 tab);
 *   此时齿轮按钮仍在 DOM 里但 x<0 不可见,直接点会 15s 超时。
 */
async function openSection() {
  // 首屏版本说明弹窗(55 号)会吞掉紧随的点击:先点「以后再看」并等它真从 DOM 消失。
  const skip = page.getByRole('button', { name: '以后再看' }).first()
  if (await skip.count() > 0) await skip.click({ timeout: 8000 }).catch(() => {})
  await page.waitForFunction(() => document.querySelector('[data-eterna-release-notes]') === null, { timeout: 8000 })
    .catch(() => {})
  await page.waitForTimeout(500)
  // 上一屏留下的设置弹窗还开着时,入口被遮罩挡住 → 直接切分区。
  const alreadyOpen = await page.getByText('主控与执行模型', { exact: true }).count() > 0
  if (!alreadyOpen) {
    const gear = page.locator('button[aria-label="偏好设置"]').first()
    const gearVisible = await gear.isVisible().catch(() => false)
    if (gearVisible) {
      await gear.click({ timeout: 15_000 })
    } else {
      await page.getByRole('tab', { name: '设置' }).first()
        .or(page.getByRole('button', { name: '设置', exact: true })).first()
        .click({ timeout: 15_000 })
    }
    await page.waitForTimeout(700)
    // 窄屏先进「通用设置」总览,再选分区;宽屏两个都在左列。
  }
  await page.getByText('主控与执行模型', { exact: true }).first().click({ timeout: 15_000 })
  await page.waitForSelector('[data-eterna-tasks-model-policy]', { timeout: 15_000 })
  await page.waitForTimeout(900)
}

/** 每屏的事实断言(与截图同一次渲染)。 */
async function audit(label) {
  const facts = await page.evaluate(() => {
    const root = document.querySelector('[data-eterna-tasks-model-policy]')
    if (root === null) return { ok: false, reason: '未挂载' }
    const names = [...root.querySelectorAll('.ett-role-name')].map(el => el.textContent)
    const select = root.querySelector('select')
    const style = select === null ? null : getComputedStyle(select)
    /**
     * 每个 select 的「显示文本是否等于选中值对应的 option 文本」。
     * 2026-12-01 实测缺陷:已配置的 primary 带 reasoningEffort 时,select 的 value 与任何
     * option 都不匹配,浏览器静默回落到首项,主模型被显示成「未配置」——只看图会误判为
     * 「尚未配置」的正常状态,所以这里逐 select 比对 selectedIndex 与显式值。
     */
    const selects = [...root.querySelectorAll('select')].map(el => {
      const shown = el.selectedIndex >= 0 ? el.options[el.selectedIndex].textContent : ''
      const declared = [...el.options].some(option => option.value === el.value)
      return { aria: el.getAttribute('aria-label'), shown, value: el.value, declared }
    })
    return {
      ok: true,
      roleNames: names,
      dupNames: names.filter((name, index) => names.indexOf(name) !== index),
      selectStyle: style === null ? null : {
        radius: style.borderRadius,
        border: style.borderTopWidth + ' ' + style.borderTopStyle,
        fontSize: style.fontSize,
      },
      undeclaredValues: selects.filter(item => !item.declared).map(item => `${item.aria}=${item.value}`),
      placeholderShown: selects.filter(item => item.shown === '未配置').length,
      selectsTotal: selects.length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
    }
  })
  check(`${label} 卡片挂载`, facts.ok === true, facts.ok === true ? undefined : facts.reason)
  if (facts.ok !== true) return
  check(`${label} 七角色齐全`, facts.roleNames.length === 7, `实得 ${facts.roleNames.length} 个`)
  check(`${label} 角色标题无重复`, facts.dupNames.length === 0, facts.dupNames.join(',') || '无')
  check(`${label} 选择器套上令牌样式`, facts.selectStyle !== null && facts.selectStyle.radius !== '0px',
    JSON.stringify(facts.selectStyle))
  // 值-选项一致性:任何 select 的当前值都必须真实存在于它的 option 里(否则浏览器显示的是假象)。
  check(`${label} 无「值不匹配选项」的静默回落`, facts.undeclaredValues.length === 0,
    facts.undeclaredValues.join(' | ') || '无')
  // 审阅态断言:已配置过的账号不该整屏都是「未配置」(预置策略覆盖 7 个角色)。
  check(`${label} 已配置模型真实显示`, facts.placeholderShown < facts.selectsTotal,
    `未配置 ${facts.placeholderShown}/${facts.selectsTotal}`)
  check(`${label} 无横向溢出`, facts.overflowX <= 0, `溢出 ${facts.overflowX}px`)
  return facts.innerWidth
}

for (const theme of THEMES) {
  await page.emulateMedia({ colorScheme: theme })
  for (const viewport of VIEWPORTS) {
    const label = `${theme}-${viewport.name}`
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    if (viewport.name === '390') {
      // 窄屏侧栏收起,设置入口在侧栏抽屉里:重新加载后走一次完整打开流程。
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(1500)
    }
    await openSection()
    const innerWidth = await audit(label)
    check(`${label} 视口宽度生效`, innerWidth === viewport.width, `innerWidth=${innerWidth}`)
    const path = join(OUT, `${label}.png`)
    await page.screenshot({ path, fullPage: false })
    console.log(`SHOT ${path.replace(ROOT, '.')}`)
  }
}

await context.close().catch(() => {})
await browser.close().catch(() => {})

const failed = results.filter(item => !item.ok)
console.log(`\n合计 ${results.length} 项断言,失败 ${failed.length};截图 ${THEMES.length * VIEWPORTS.length} 张 → ${OUT.replace(ROOT, '.')}`)
process.exit(failed.length === 0 ? 0 : 1)
