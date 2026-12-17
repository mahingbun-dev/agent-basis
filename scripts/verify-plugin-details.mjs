#!/usr/bin/env node
/**
 * 插件详情页 / 图标 GUI 验收(2026-12-01)。
 *
 * 背景:恒灵插件页签的 PLUGIN_META 曾只有 13 项(登记册 19 项),缺的 6 项画成空
 * 图标块、说明退回 `eterna-*` 技术 id;个人与转内置插件从不读 manifest 的 icon,
 * 一律通用拼图;三类插件都点不进详情。
 *
 * 判据(任一不满足 → exit 1):
 *   1. 恒灵插件页签 19 张卡片全部有可见图形(图标块内 svg 或 img,非空块);
 *   2. 页签里不再出现裸 `eterna-` 技术 id 作为说明文字;
 *   3. 逐个点开 5 个曾缺项(用量统计/参谋面板/移动端适配/实时评测/会话协作)与
 *      治理基座首项,详情页有:返回面包屑、标题、正文长度 > 80 字、行尾动作在位;
 *   4. 「我的插件」页签卡片标题可点;点开后有详情页;
 *   5. 深浅两主题 × 1440/900/390 三视口:无横向溢出、无页面异常。
 *
 * 用法:
 *   DSH_BOOT_TOKEN=<token> ETERNA_ACCESS_ADMIN_USER=<admin> ETERNA_ACCESS_ADMIN_PASSWORD=<pw> \
 *     node scripts/verify-plugin-details.mjs [--base http://127.0.0.1:3237]
 *        [--out gui-test-screenshots/plugin-details]
 *   --token 仍兼容(不推荐:launch token 会进 argv);本地隔离实例优先用环境变量 DSH_BOOT_TOKEN,
 *   管理员凭据同样可用环境变量传入。仓库根按脚本位置推导,输出相对仓库根解析。
 *
 * 依赖:playwright-core(复用 packages/browser-relay 已装)+ 仓库内置 CfT Chromium。
 * 导航配方与 scripts/release-shots.mjs 同源:先关版本说明弹层(它会吞第一次点击),
 * 再按可见文本「插件」→「恒灵插件」进页签。
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const BASE = argOf('--base', 'http://127.0.0.1:3237')
const TOKEN = argOf('--token', process.env.DSH_BOOT_TOKEN ?? '')
const USER = argOf('--user', process.env.ETERNA_ACCESS_ADMIN_USER ?? '')
const PASSWORD = argOf('--password', process.env.ETERNA_ACCESS_ADMIN_PASSWORD ?? '')
const OUT = join(REPO, argOf('--out', 'gui-test-screenshots/plugin-details'))
if (TOKEN === '' || USER === '' || PASSWORD === '') {
  console.error('verify-plugin-details: --token / --user / --password 必填(取自 dsh web 启动行与播种管理员)')
  process.exit(1)
}
mkdirSync(OUT, { recursive: true })

const req = createRequire(join(REPO, 'packages/browser-relay/package.json'))
const { chromium } = req('playwright-core')

function findChromiumBinary(dir, depth = 12) {
  if (depth < 0 || !existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) { const found = findChromiumBinary(path, depth - 1); if (found !== null) return found }
    else if (path.endsWith('/Chromium.app/Contents/MacOS/Chromium') || path.endsWith('/chrome')) return path
  }
  return null
}
let CHROME = findChromiumBinary(join(REPO, 'packages/browser-relay/smoke/.browsers/chromium'))
if (CHROME === null) {
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (existsSync(systemChrome)) CHROME = systemChrome
  else { console.error('verify-plugin-details: 找不到浏览器'); process.exit(1) }
}

const failures = []
const check = (ok, msg) => { if (!ok) failures.push(msg); console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`) }

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '900', width: 900, height: 700 },
  { name: '390', width: 390, height: 844 },
]
const THEMES = ['light', 'dark']

/** 关版本说明弹层(它会吞掉紧随的第一次点击;见 release-shots.mjs 注释)。 */
async function closeReleaseNotes(page) {  const skip = page.getByRole('button', { name: '以后再看' }).first()
  if (await skip.count() > 0) await skip.click({ timeout: 8000 }).catch(() => {})
  else {
    const close = page.locator('[data-eterna-release-notes] .ern-close').first()
    if (await close.count() > 0) await close.click({ timeout: 8000, force: true }).catch(() => {})
  }
  await page.waitForFunction(
    () => document.querySelector('[data-eterna-release-notes]') === null,
    { timeout: 8000 },
  ).catch(() => {})
  await page.waitForTimeout(700)
}

/** 真实登录路径(/login 表单 + 播种管理员;与 release-shots.mjs 同源)。 */
async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  await page.fill('#account', USER)
  await page.fill('#password', PASSWORD)
  await page.click('#go')
  await page.waitForSelector('html[data-eterna-access-role]', { timeout: 30000 })
  await page.waitForTimeout(1500)
}

/** 窄屏(<760)侧栏收纳为抽屉:点左上角开启钮把「插件」入口露出来。 */
async function openSidebarIfDrawer(page) {
  const state = await page.evaluate(() => {
    const names = document.querySelector('[data-slot="root"]')?.firstElementChild?.getAttributeNames() ?? []
    return { drawer: names.includes('data-sidebar-drawer'), collapsed: names.includes('data-sidebar-collapsed') }
  })
  if (state.collapsed) {
    const opener = page.locator('[data-sidebar-opener]').first()
    if (await opener.count() > 0) await opener.click({ timeout: 15000 })
    await page.waitForTimeout(900)
  }
}

/** 进插件页。弹层已关的前提下,点侧栏「插件」再点「恒灵插件」页签。 */
async function openPluginsPage(page) {
  await openSidebarIfDrawer(page)
  await page.getByRole('button', { name: '插件', exact: true }).first().click({ timeout: 15000 })
  await page.waitForTimeout(1200)
  await page.getByText('恒灵插件', { exact: true }).first().click({ timeout: 15000 })
  await page.getByText('治理基座', { exact: true }).first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(800)
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
try {
  for (const theme of THEMES) {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        colorScheme: theme,
        deviceScaleFactor: 1,
      })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', e => errors.push(String(e)))
      const tag = `${theme}-${vp.name}`

      try {
        await page.goto(`${BASE}/?token=${encodeURIComponent(TOKEN)}`, { waitUntil: 'domcontentloaded' })
        await page.waitForTimeout(1200)
        // token 只解 dsh 桥接;access 会话仍要走真实登录表单。
        if (await page.locator('html[data-eterna-access-role]').count() === 0) await login(page)
        await page.waitForSelector('[data-eterna-access-role]', { timeout: 45000 })
        await closeReleaseNotes(page)
        await openPluginsPage(page)
      } catch (error) {
        check(false, `${tag} 进插件页失败:${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
        await page.screenshot({ path: join(OUT, `fail-${tag}.png`) }).catch(() => {})
        await context.close()
        continue
      }

      await page.screenshot({ path: join(OUT, `plugins-${tag}.png`), fullPage: false })

      // 三视口都要报一次卡片/图标统计(数据只在 1440 点亮断言,其余仅记录)
      const stats = await page.evaluate(() => {
        const root = document.querySelector('[data-eterna-access-root]')
        if (root === null) return null
        const cards = [...root.querySelectorAll('.ea-pcard')]
        return {
          cards: cards.length,
          withSvg: cards.filter(c => c.querySelector('.ea-picon svg') !== null).length,
          withImg: cards.filter(c => c.querySelector('.ea-picon img') !== null).length,
          noPicon: cards.filter(c => c.querySelector('.ea-picon') === null).length,
          descs: cards.map(c => c.querySelector('.ea-pdesc')?.textContent ?? ''),
          titles: cards.map(c => c.querySelector('.ea-ptitle, .ea-ptitle-btn')?.textContent ?? ''),
        }
      })
      if (stats === null) {
        check(false, `${tag} 未找到 [data-eterna-access-root]`)
      } else {
        console.log(`      ${tag}: ${stats.cards} 卡片 / svg ${stats.withSvg} / img ${stats.withImg} / 无图标块 ${stats.noPicon}`)
        if (theme === 'light' && vp.name === '1440') {
          check(stats.cards >= 19, `恒灵插件卡片数 ${stats.cards} ≥ 19`)
          check(stats.noPicon === 0, `所有卡片都有 ea-picon 图标块(缺 ${stats.noPicon})`)
          const bare = stats.titles.filter((_, i) => /^eterna-[a-z-]+$/u.test((stats.descs[i] ?? '').trim()))
          check(bare.length === 0, `说明行无裸技术 id(退化:${bare.join('、') || '无'})`)
          const emptyPicon = stats.cards - stats.withSvg - stats.withImg
          check(emptyPicon <= 0, `图标块内都有图形(空格 ${emptyPicon})`)
        }
      }

      // 详情页断言:浅色 1440 逐个点开;其余组合只点 1 个看形态
      const targets = theme === 'light' && vp.name === '1440'
        ? ['用量统计', '参谋面板', '移动端适配', '实时评测', '会话协作', '治理']
        : ['用量统计']
      for (const title of targets) {
        const btn = page.getByRole('button', { name: `查看详情:${title}` }).first()
        if (await btn.count() === 0) {
          check(false, `${tag} 找不到标题按钮:${title}`)
          continue
        }
        await btn.click()
        await page.waitForTimeout(900)
        const detail = await page.evaluate(() => {
          const root = document.querySelector('[data-eterna-plugin-detail]')
          if (root === null) return null
          return {
            crumb: root.querySelector('.ea-detail-crumb')?.textContent ?? '',
            title: root.querySelector('.ea-detail-title')?.textContent ?? '',
            body: root.querySelector('.ea-md')?.textContent ?? '',
            actions: root.querySelector('.ea-pend')?.childElementCount ?? 0,
            hasIcon: root.querySelector('.ea-detail-head .ea-picon svg, .ea-detail-head .ea-picon img') !== null,
          }
        })
        if (detail === null) { check(false, `${tag} 详情页未渲染:${title}`); continue }
        const strict = theme === 'light' && vp.name === '1440'
        if (strict) {
          check(detail.crumb.includes('返回'), `${title} 详情有返回面包屑`)
          check(detail.title === title, `${title} 详情标题正确(实得「${detail.title}」)`)
          check(detail.body.length > 80, `${title} 详情正文 > 80 字(实得 ${detail.body.length})`)
          check(detail.actions > 0, `${title} 详情保留行尾动作`)
          check(detail.hasIcon, `${title} 详情页有图标`)
        } else if (!(detail.body.length > 0)) {
          check(false, `${tag} ${title} 详情正文为空`)
        }
        await page.screenshot({ path: join(OUT, `detail-${title}-${tag}.png`), fullPage: false })
        // 返回(面包屑文本随来源不同:返回插件列表 / 返回共享工具)
        await page.locator('.ea-detail-crumb').first().click({ timeout: 8000 })
        await page.waitForTimeout(700)
        const backOk = await page.locator('[data-eterna-plugin-detail]').count() === 0
        if (strict) check(backOk, `${title} 返回列表可用`)
      }

      // 「我的插件」页签
      if (theme === 'light') {
        const myTab = page.getByText('我的插件', { exact: true }).first()
        if (await myTab.count() > 0) {
          await myTab.click()
          await page.waitForTimeout(1600)
          const rowCount = await page.locator('[data-eterna-plugin-row]').count()
          await page.screenshot({ path: join(OUT, `my-plugins-${tag}.png`), fullPage: false })
          console.log(`      ${tag}: 我的插件 ${rowCount} 行`)
          if (rowCount > 0) {
            const titleBtn = page.locator('[data-eterna-plugin-row] .ea-ptitle-btn').first()
            check(await titleBtn.count() > 0, `${tag} 个人插件标题可点`)
            if (await titleBtn.count() > 0) {
              await titleBtn.click()
              await page.waitForTimeout(2200)
              const hasDetail = await page.locator('[data-eterna-plugin-detail]').count()
              check(hasDetail > 0, `${tag} 个人插件详情页可打开`)
              await page.screenshot({ path: join(OUT, `my-plugin-detail-${tag}.png`), fullPage: false })
              // 窄屏:详情正文必须能滚到底且不被底部导航压住(实测 390 曾整段压在
              // 61px 高的宿主底栏下,滚不动 = 内容读不到)。
              if (vp.width < 760 && hasDetail > 0) {
                const scroll = await page.evaluate(() => {
                  const detail = document.querySelector('[data-eterna-plugin-detail]')
                  if (detail === null) return null
                  const chain = []
                  let el = detail.parentElement
                  let scroller = null
                  while (el !== null && el !== document.documentElement) {
                    const style = getComputedStyle(el)
                    if (/(auto|scroll)/u.test(style.overflowY)) {
                      chain.push({ cls: String(el.className ?? '').slice(0, 40), max: el.scrollHeight - el.clientHeight })
                      if (scroller === null) scroller = el
                    }
                    el = el.parentElement
                  }
                  if (scroller !== null) scroller.scrollTop = scroller.scrollHeight
                  window.scrollTo(0, document.documentElement.scrollHeight)
                  return { count: chain.length, chain, docMax: document.documentElement.scrollHeight - document.documentElement.clientHeight }
                })
                await page.waitForTimeout(600)
                // 滚到底后,最后一段正文的底边必须落在视口内且高于底栏顶边
                const tail = await page.evaluate(() => {
                  const blocks = [...document.querySelectorAll('[data-eterna-plugin-md] > *')]
                  const last = blocks[blocks.length - 1]
                  if (last === undefined) return null
                  const rect = last.getBoundingClientRect()
                  // 宿主底栏:贴视口底、高 40–120 的固定层
                  const bar = [...document.querySelectorAll('body *')].find((node) => {
                    const style = getComputedStyle(node)
                    if (style.position !== 'fixed' && style.position !== 'sticky') return false
                    const r = node.getBoundingClientRect()
                    return r.height > 40 && r.height < 120 && r.bottom >= window.innerHeight - 4
                  })
                  const barTop = bar === undefined ? window.innerHeight : bar.getBoundingClientRect().top
                  return {
                    tailBottom: Math.round(rect.bottom), tailTop: Math.round(rect.top),
                    barTop: Math.round(barTop), innerH: window.innerHeight,
                    hidden: Math.round(rect.bottom - barTop),
                  }
                })
                if (scroll !== null) console.log(`      ${tag} 滚动容器 ${scroll.count} 层 ${JSON.stringify(scroll.chain)}`)
                if (tail === null) {
                  check(false, `${tag} 详情正文块缺失`)
                } else {
                  console.log(`      ${tag} 正文末块 bottom=${tail.tailBottom} 底栏顶=${tail.barTop} 视口=${tail.innerH}`)
                  check(tail.hidden <= 1, `${tag} 详情正文可完整滚到底(末块压进底栏 ${tail.hidden}px)`)
                }
                await page.screenshot({ path: join(OUT, `my-plugin-detail-scrolled-${tag}.png`), fullPage: false })
              }
            }
          }
        }
      }

      // 共享工具(转内置)分区:图标 + 中文说明 + 详情页(2026-12-01)
      if (theme === 'light' && vp.name === '1440') {
        await page.getByText('恒灵插件', { exact: true }).first().click({ timeout: 15000 })
        await page.waitForTimeout(1500)
        const shared = page.locator('[data-eterna-shared-plugins]').first()
        if (await shared.count() === 0) {
          console.log('      (本环境无转内置插件,跳过共享分区断言)')
        } else {
          const cards = await page.evaluate(() => {
            const sec = document.querySelector('[data-eterna-shared-plugins]')
            if (sec === null) return []
            return [...sec.querySelectorAll('.ea-pcard')].map(card => ({
              title: card.querySelector('.ea-ptitle-btn')?.textContent ?? '',
              desc: card.querySelector('.ea-pdesc')?.textContent ?? '',
              svg: card.querySelector('.ea-picon svg') !== null,
              img: card.querySelector('.ea-picon img') !== null,
            }))
          })
          check(cards.length > 0, `共享分区渲染 ${cards.length} 张卡片`)
          const noIcon = cards.filter(c => !c.svg && !c.img)
          check(noIcon.length === 0, `共享卡片都有图标(缺:${noIcon.map(c => c.title).join('、') || '无'})`)
          const noDesc = cards.filter(c => c.desc.trim() === '')
          check(noDesc.length === 0, `共享卡片都有说明行(缺:${noDesc.map(c => c.title).join('、') || '无'})`)
          await page.screenshot({ path: join(OUT, `shared-${tag}.png`), fullPage: false })
          // 详情:真实点击(不是 JS click)+ 请求作用域必须带 shared
          const btn = page.locator('[data-eterna-shared-plugins] .ea-ptitle-btn').first()
          if (await btn.count() > 0) {
            const seen = []
            const spy = (req) => { if (req.url().includes('/my-plugins/detail')) seen.push(req.postData() ?? '') }
            page.on('request', spy)
            await btn.scrollIntoViewIfNeeded()
            await btn.click({ timeout: 15000 })
            await page.waitForTimeout(2500)
            page.off('request', spy)
            const detail = await page.evaluate(() => {
              const root = document.querySelector('[data-eterna-plugin-detail]')
              if (root === null) return null
              return {
                crumb: root.querySelector('.ea-detail-crumb')?.textContent ?? '',
                title: root.querySelector('.ea-detail-title')?.textContent ?? '',
                body: (root.querySelector('[data-eterna-plugin-md]')?.textContent ?? '').length,
                err: root.textContent?.includes('插件不存在') ?? false,
              }
            })
            check(detail !== null, '共享插件详情页可打开')
            check(seen.some(body => body.includes('"scope":"shared"')), '共享详情请求带 scope=shared')
            if (detail !== null) {
              check(!detail.err, `共享详情未被权限拒(${detail.err ? '出现「插件不存在」' : 'ok'})`)
              check(detail.crumb.includes('返回共享工具'), '共享详情面包屑返回共享工具')
              check(detail.body > 80, `共享详情正文 > 80 字(实得 ${detail.body})`)
              await page.screenshot({ path: join(OUT, `shared-detail-${tag}.png`), fullPage: false })
            }
          }
        }
      }

      // 横向溢出 + 页面异常(每组合)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      check(overflow <= 2, `${tag} 无横向溢出(溢出 ${overflow}px)`)
      check(errors.length === 0, `${tag} 无页面异常(${errors.slice(0, 2).join(' | ')})`)
      await context.close()
    }
  }
} finally {
  await browser.close()
}

if (failures.length > 0) {
  console.error(`\nverify-plugin-details: ${failures.length} 项失败`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`\nverify-plugin-details: OK — 截图在 ${OUT}`)
