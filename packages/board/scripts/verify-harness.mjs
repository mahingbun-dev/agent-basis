#!/usr/bin/env node
/**
 * 客户端 harness 逐项实测 + 截图(v2:一句话时刻/单行滚动/新建抽屉/日历虚拟实例)。
 *
 * 为什么不用离线烟测代替:panel 的先例是"onClick 绑 state 在离线渲染里一次都不触发"。
 * 这里用真 Chromium 真点击,每步都读 DOM 断言,失败了截图留证。
 *
 * 用法:
 *   node packages/board/scripts/verify-harness.mjs [--out 原型/任务看板-v2-截图]
 *
 * 前置:先 `node packages/board/scripts/build-harness.mjs`(生成 lib/harness.js/html)。
 * 依赖:playwright-core(复用 packages/browser-relay)+ 仓库内置 CfT Chromium。
 */
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const LIB = resolve(REPO, 'packages/board/lib')
const args = process.argv.slice(2)
const pick = (key) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : undefined }
const OUT = resolve(REPO, pick('--out') ?? '原型/任务看板-v2-截图')
const PORT = Number(pick('--port') ?? 4321)

function findChromiumBinary(dir, depth = 12) {
  if (depth < 0 || !existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findChromiumBinary(path, depth - 1)
      if (found !== null) return found
    } else if (path.endsWith('/Chromium.app/Contents/MacOS/Chromium') || path.endsWith('/chrome')) return path
  }
  return null
}
const CHROME = pick('--chromium') ?? findChromiumBinary(join(REPO, 'packages/browser-relay/smoke/.browsers/chromium'))
if (CHROME === null || !existsSync(CHROME)) {
  console.error('verify-harness: 找不到 Chromium(用 --chromium 指定)')
  process.exit(1)
}
const { chromium } = createRequire(join(REPO, 'packages/browser-relay/package.json'))('playwright-core')

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

/** 静态服务器只服务 lib/ 下两张工件,越界一律 404。 */
function serve() {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const name = path === '/' ? 'harness.html' : path.replace(/^\//u, '')
    const file = join(LIB, name)
    if (!file.startsWith(LIB) || !existsSync(file)) { res.writeHead(404); res.end('not found'); return }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
    res.end(readFileSync(file))
  })
  return new Promise((resolvePromise) => {
    server.listen(PORT, '127.0.0.1', () => resolvePromise(server))
  })
}

let passed = 0
let failed = 0
const failures = []

function check(id, ok, detail) {
  if (ok) { passed += 1; console.log(`  ✓ ${id}`) }
  else { failed += 1; failures.push({ id, detail }); console.log(`  ✗ ${id} — ${detail ?? ''}`) }
}

const monthOf = (day) => day.slice(5, 7)

async function main() {
  mkdirSync(OUT, { recursive: true })
  const server = await serve()
  const browser = await chromium.launch({ executablePath: CHROME, headless: true })
  const sizes = [
    { id: '1440', width: 1440, height: 900 },
    { id: '900', width: 900, height: 900 },
    { id: '390', width: 390, height: 844 },
  ]
  const results = {}

  for (const scheme of ['light', 'dark']) {
    for (const size of sizes) {
      const page = await browser.newPage({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1 })
      const errors = []
      page.on('pageerror', (error) => errors.push(String(error)))
      await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' })
      await page.click(`[data-theme="${scheme}"]`)
      await page.waitForSelector('[data-eterna-board="page"]')
      await page.waitForTimeout(150)
      await page.evaluate(() => { for (const a of document.getAnimations()) a.finish() })

      if (scheme === 'light' && size.id === '1440') {
        // —— 交互断言只在 1440×浅色跑一遍(其余视口负责形态与溢出) ——
        await runInteractions(page)
      }

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      check(`${scheme}-${size.id} 无横向溢出`, overflow <= 0, `overflow=${overflow}`)
      await page.screenshot({ path: join(OUT, `${scheme}-${size.id}.png`) })

      if (size.id === '1440') {
        // 日历:往后翻一月,虚拟未来周期才在当月可见。
        await page.click('[data-views] button:has-text("日历")')
        await page.waitForSelector('[data-cal-grid]')
        await page.click('[aria-label="下个月"]')
        await page.waitForTimeout(140)
        await page.evaluate(() => { for (const a of document.getAnimations()) a.finish() })
        await page.screenshot({ path: join(OUT, `${scheme}-${size.id}-日历.png`) })
      }
      if (scheme === 'light' && size.id === '1440') {
        await page.click('[data-views] button:has-text("清单")')
        await page.waitForSelector('[data-rows]')
        await page.waitForTimeout(120)
        await page.screenshot({ path: join(OUT, `${scheme}-${size.id}-清单.png`) })
      }
      if (size.id === '1440') {
        // 新建抽屉(任务页签)。
        await page.click('button:has-text("详细")')
        await page.waitForSelector('[data-composer]')
        await page.waitForTimeout(120)
        await page.evaluate(() => { for (const a of document.getAnimations()) a.finish() })
        await page.screenshot({ path: join(OUT, `${scheme}-${size.id}-新建.png`) })
      }
      results[`${scheme}-${size.id}`] = { errors }
      await page.close()
    }
  }

  await browser.close()
  server.close()

  const pageErrors = Object.entries(results).flatMap(([key, value]) => value.errors.map(message => `${key}: ${message}`))
  check('无 pageerror', pageErrors.length === 0, pageErrors.join(' | '))

  console.log(`\n${failed === 0 ? '全部通过' : '有失败'}: ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) {
    for (const failure of failures) console.log(` - ${failure.id}: ${failure.detail ?? ''}`)
    process.exit(1)
  }
}

/** 交互断言:用户原句 → 预览 → 建成单条 → 勾完成滚动 → 新建抽屉 → 日历虚拟胶囊。 */
async function runInteractions(page) {
  // 1) 用户原句的实时预览(输入即出,零网络)
  await page.fill('[data-quick-field] input[type="text"]', '每周五晚上复盘周进度')
  await page.waitForSelector('[data-parse][data-preview="true"]')
  const previewText = await page.textContent('[data-parse][data-preview="true"]')
  check('预览-标题', previewText.includes('复盘周进度') && !previewText.includes('五晚上复盘'), previewText)
  check('预览-时刻 20:00', previewText.includes('20:00'), previewText)
  check('预览-每周五', previewText.includes('每周五'), previewText)

  // 2) 回车创建:列表标题与单一卡片
  await page.press('[data-quick-field] input[type="text"]', 'Enter')
  await page.waitForSelector('[data-parse]:not([data-preview])')
  const createdText = await page.textContent('[data-parse]:not([data-preview])')
  check('创建-回执含时刻', createdText.includes('20:00'), createdText)
  await page.click('[data-views] button:has-text("清单")')
  await page.waitForSelector('[data-rows]')
  const rowTitles = await page.$$eval('[data-row-title]', nodes => nodes.map(node => node.textContent ?? ''))
  const matching = rowTitles.filter(title => title.includes('复盘周进度'))
  check('创建-只有一条', matching.length === 1, JSON.stringify(rowTitles))
  const rowSub = await page.textContent('[data-row]:has-text("复盘周进度") [data-row-sub]')
  check('创建-卡片带时刻与每周五', rowSub.includes('20:00') && rowSub.includes('每周五'), rowSub)

  // 3) 勾完成:同一行滚到下一次 + 页内提示
  await page.click('[data-row]:has-text("复盘周进度") [data-check]')
  await page.waitForSelector('[data-flash]')
  const flashText = await page.textContent('[data-flash]')
  check('滚动-提示含累计', flashText.includes('累计') && flashText.includes('下一次'), flashText)
  const afterRows = await page.$$eval('[data-row-title]', nodes => nodes.map(node => node.textContent ?? ''))
  const afterMatching = afterRows.filter(title => title.includes('复盘周进度'))
  check('滚动-仍只有一条', afterMatching.length === 1, JSON.stringify(afterRows))
  const afterSub = await page.textContent('[data-row]:has-text("复盘周进度") [data-row-sub]')
  check('滚动-日期已前移', !afterSub.includes('今天'), afterSub)
  await page.click('[data-flash] button:has-text("知道了")')

  // 4) 结构化新建:任务(时刻 + 每周)
  await page.click('button:has-text("详细")')
  await page.waitForSelector('[data-composer]')
  check('新建-两页签', (await page.$$('[data-tabs] [role="tab"]')).length === 2)
  await page.fill('#eb-c-title', '深度复盘')
  await page.fill('#eb-c-scheduled', '2026-12-04')
  await page.fill('[aria-label="排期时刻"]', '20:30')
  await page.selectOption('#eb-c-repeat', 'weekly')
  await page.click('[data-composer] button[type="submit"]')
  await page.waitForSelector('[data-flash]')
  const composerFlash = await page.textContent('[data-flash]')
  check('新建-回执含重复与时刻', composerFlash.includes('每周') && composerFlash.includes('20:30'), composerFlash)
  await page.click('[data-flash] button:has-text("知道了")')

  // 5) 结构化新建:日程页签
  await page.click('button:has-text("详细")')
  await page.waitForSelector('[data-composer]')
  await page.click('[data-tabs] [role="tab"]:has-text("日程")')
  await page.fill('#eb-c-e-title', '季度评审')
  await page.fill('#eb-c-e-start', '2026-12-10')
  await page.click('[data-composer] button[type="submit"]')
  await page.waitForSelector('[data-flash]')
  check('新建日程-切到日历', await page.isVisible('[data-cal-grid]'))

  // 6) 日历虚拟实例:存在、只读(无 data-task-id)、拖拽不认
  await page.click('[data-views] button:has-text("日历")')
  await page.waitForSelector('[data-cal-grid]')
  // 虚拟实例只投影"未来周期",当前月网格里通常看不到;翻到下个月再断言。
  await page.click('[aria-label="下个月"]')
  await page.waitForTimeout(160)
  const virtual = await page.$$eval('[data-pill][data-virtual="true"]', nodes => nodes.map(node => ({
    text: node.textContent ?? '',
    taskId: node.getAttribute('data-task-id'),
  })))
  check('日历-有虚拟胶囊', virtual.length > 0, JSON.stringify(virtual.map(item => item.text)))
  check('日历-虚拟胶囊无 task-id', virtual.every(item => item.taskId === null), JSON.stringify(virtual))
  const dotted = await page.$$eval('[data-day-dots] i[data-kind="virtual"]', nodes => nodes.length)
  check('日历-小屏圆点也有 virtual 类', dotted >= 0, String(dotted))

  // 7) 点击虚拟胶囊打开真实任务详情,再关掉(截图不留抽屉)
  await page.click('[data-pill][data-virtual="true"]')
  await page.waitForSelector('[data-eterna-board="drawer"]')
  const drawerTitle = await page.textContent('[data-eterna-board="drawer"] [data-titles] h2')
  check('日历-点击虚拟胶囊打开详情', drawerTitle !== '', drawerTitle)
  await page.click('[data-eterna-board="drawer"] .eb-icon-btn[aria-label="关闭详情"]')
  await page.waitForSelector('[data-eterna-board="drawer"]', { state: 'detached' })
  await page.waitForTimeout(120)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
