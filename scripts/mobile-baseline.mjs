#!/usr/bin/env node
/**
 * 移动端基线:设备仿真(触屏 + 移动 UA)下的手机 / 平板视口矩阵。
 *
 * 与 ui-narrow-audit.mjs 的区别:那份在窄窗下对屏幕外的侧栏元素用程序化 click 绕路,
 * 所以「真人点一下抽屉能不能开」从未被验证。本脚本全程用真实触控命中坐标
 * (page.touchscreen.tap / CDP 触摸滑动),点不到就记 skipped,不绕。
 *
 * 已知的现状干扰(基线如实记录,不规避):access 的落座兜底(BADGE_SCRIPT)在新会话首屏
 * 会误触发——加载后 1.2/3.5/7s 三次程序化点击「在…中新建会话」(每次导航都会收起已打开
 * 的抽屉),第 9s 一次性 reload,重载后再来一轮。脚本因此等到第 17 秒之后才操作;
 * reload 时刻与程序化点击次数记进报告(reloads / strayClicks)。
 *
 * 用法:
 *   ETERNA_ACCESS_ADMIN_USER=… ETERNA_ACCESS_ADMIN_PASSWORD=… \
 *   node scripts/mobile-baseline.mjs --base http://127.0.0.1:3237 [--matrix phone|tablet|all]
 *        [--scheme light|dark] [--only iphone-14,ipad-834] [--out gui-test-screenshots/mobile-baseline]
 *
 * 依赖:playwright-core(复用 packages/browser-relay 已装)+ 仓库内置 CfT Chromium
 * (--chromium 可显式指定可执行文件)。凭据只从环境变量读入进程内存,不落盘不回显。
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const pick = (key) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : undefined }
const BASE = (pick('--base') ?? 'http://127.0.0.1:3237').replace(/\/$/u, '')
const MATRIX = pick('--matrix') ?? 'all'
const SCHEME = pick('--scheme') ?? 'light'
const OUT = resolve(REPO, pick('--out') ?? 'gui-test-screenshots/mobile-baseline')
const ONLY = new Set((pick('--only') ?? '').split(',').filter((id) => id !== ''))
const ACCOUNT = process.env.ETERNA_ACCESS_ADMIN_USER ?? ''
const PASSWORD = process.env.ETERNA_ACCESS_ADMIN_PASSWORD ?? ''
if (ACCOUNT === '' || PASSWORD === '') {
  console.error('mobile-baseline: 缺管理员凭据(环境变量 ETERNA_ACCESS_ADMIN_USER / ETERNA_ACCESS_ADMIN_PASSWORD)')
  process.exit(1)
}

/** 递归找 Chromium 可执行文件(ui-narrow-audit 同款定位;另接受同级检出的内置副本)。 */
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
const CHROME = pick('--chromium')
  ?? findChromiumBinary(join(REPO, 'packages/browser-relay/smoke/.browsers/chromium'))
  ?? findChromiumBinary(resolve(REPO, '..', 'agent-basis/packages/browser-relay/smoke/.browsers/chromium'))
if (CHROME === null || CHROME === undefined || !existsSync(CHROME)) {
  console.error('mobile-baseline: 找不到 Chromium(用 --chromium 指定)')
  process.exit(1)
}
const { chromium } = createRequire(join(REPO, 'packages/browser-relay/package.json'))('playwright-core')

/**
 * iPadOS 的 Safari 与 iPad 上的 WKWebView 默认都是桌面型 UA——上游按 UA 判定移动设备的
 * 分支在真机 iPad 上并不会走,仿真必须同样用桌面型 UA,否则测到的是真机上不存在的形态。
 */
const UA = {
  ios: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  androidTablet: 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

/** 视口矩阵。宽度是布局的唯一输入;高度取该设备的典型值。 */
const DEVICES = [
  { id: 'iphone-se', label: 'iPhone SE', group: 'phone', width: 320, height: 568, dpr: 2, ua: UA.ios },
  { id: 'android-360', label: 'Android 小屏', group: 'phone', width: 360, height: 640, dpr: 3, ua: UA.android },
  { id: 'iphone-14', label: 'iPhone 14 / 15', group: 'phone', width: 390, height: 844, dpr: 3, ua: UA.ios },
  { id: 'iphone-14-max', label: 'iPhone Pro Max', group: 'phone', width: 430, height: 932, dpr: 3, ua: UA.ios },
  { id: 'iphone-14-landscape', label: 'iPhone 横屏', group: 'phone', width: 844, height: 390, dpr: 3, ua: UA.ios },
  { id: 'ipad-split-507', label: 'iPad 分屏', group: 'tablet', width: 507, height: 1194, dpr: 2, ua: UA.ipad },
  { id: 'ipad-834', label: 'iPad Air / Pro 11 英寸', group: 'tablet', width: 834, height: 1194, dpr: 2, ua: UA.ipad },
  { id: 'ipad-split-678', label: 'iPad 分屏 2/3', group: 'tablet', width: 678, height: 1194, dpr: 2, ua: UA.ipad },
  { id: 'ipad-768', label: 'iPad mini', group: 'tablet', width: 768, height: 1024, dpr: 2, ua: UA.ipad },
  { id: 'ipad-810', label: 'iPad 10.2 英寸', group: 'tablet', width: 810, height: 1080, dpr: 2, ua: UA.ipad },
  { id: 'ipad-1024-landscape', label: 'iPad 横屏', group: 'tablet', width: 1024, height: 768, dpr: 2, ua: UA.ipad },
  { id: 'ipad-1180-landscape', label: 'iPad Air 横屏', group: 'tablet', width: 1180, height: 820, dpr: 2, ua: UA.ipad },
  { id: 'android-tablet-1280', label: 'Android 平板横屏', group: 'tablet', width: 1280, height: 800, dpr: 2, ua: UA.androidTablet },
].filter((device) => (MATRIX === 'all' || device.group === MATRIX) && (ONLY.size === 0 || ONLY.has(device.id)))

const PANEL_LABELS = ['基座面板', '提示词工坊', '循环轨迹', '用量统计', '知识库', '插件']
const SECTION_LABELS = ['通用', '模型', 'Agent 预设', '账号', '用户管理', 'MCP 服务器', '消息与审批', '上下文压缩', '审批队列', '记忆', '更新记录', '流程启动条']
/** 登录跳转之后静置到这个时刻再操作(见文件头:落座兜底的最后一轮程序化点击在第 16 秒左右)。 */
const SETTLE_MS = 17_000

/** 页面内测量(单一函数,所有面共用;只读)。有模态时只量最上层模态。 */
function measure() {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const de = document.documentElement
  const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter((el) => el.getBoundingClientRect().width > 0)
  const root = dialogs[dialogs.length - 1] ?? document
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh && getComputedStyle(el).visibility !== 'hidden'
  }
  const labelOf = (el) => (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? (el.textContent ?? '').trim().slice(0, 16) ?? '')
  const frame = document.querySelector('[data-slot="root"]')?.firstElementChild ?? null
  const interactive = [...root.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="treeitem"], [role="tab"], [role="menuitem"], [role="option"], summary, [contenteditable="true"]')]
    .filter((el) => visible(el) && el.disabled !== true)
  const small = interactive
    .map((el) => { const r = el.getBoundingClientRect(); return { label: labelOf(el), w: Math.round(r.width), h: Math.round(r.height) } })
    .filter((t) => t.w < 44 || t.h < 44)
    .sort((a, b) => Math.min(a.w, a.h) - Math.min(b.w, b.h))
  /** 横向可滚动容器里的内容越出视口属设计(标签条横滚),不算越界。 */
  const inScroller = (el) => {
    for (let p = el.parentElement; p !== null && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p)
      if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 1) return true
    }
    return false
  }
  const offenders = [...document.querySelectorAll('body *')]
    .filter((el) => {
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0 && r.right > vw + 1 && r.left < vw)) return false
      const cs = getComputedStyle(el)
      return cs.visibility !== 'hidden' && cs.position !== 'fixed' && !inScroller(el)
    })
    .slice(0, 8)
    // 只有整页真的能横向滚动(docOverflowX>0)才算越界;被祖先 overflow 裁掉的不产生滚动条,
    // 记为 clipped 供人工看图判断是否裁掉了有用内容。
    .map((el) => ({ tag: el.tagName.toLowerCase(), label: labelOf(el), overflow: Math.round(el.getBoundingClientRect().right - vw) }))
  const overflow = de.scrollWidth - de.clientWidth
  const shortcutHints = ((root === document ? document.body : root).innerText.match(/[⌘⌥⌃⇧][A-Z0-9⌘⌥⌃⇧]?/gu) ?? []).length
  const mm = (mediaQuery) => matchMedia(mediaQuery).matches
  return {
    vw,
    vh,
    scope: root === document ? 'page' : (root.getAttribute('data-shortcut-modal') ?? 'dialog'),
    docOverflowX: overflow,
    clippedOverflow: overflow > 0 ? [] : offenders.slice(0, 3),
    offenders,
    frameAttrs: frame === null ? null : frame.getAttributeNames().filter((name) => name.startsWith('data-')).sort(),
    interactive: interactive.length,
    smallCount: small.length,
    smallest: small.slice(0, 10),
    shortcutHints,
    media: { coarse: mm('(pointer: coarse)'), hoverNone: mm('(hover: none)') },
    shellBottomEntries: document.querySelector('[data-slot="shell.bottom"]')?.childElementCount ?? null,
    usagePanelPresent: document.querySelector('[data-eterna-usage-stats]') !== null,
    offenders,
  }
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
const report = { base: BASE, scheme: SCHEME, settleMs: SETTLE_MS, devices: {} }
const defects = []
try {
  for (const device of DEVICES) {
    const dir = join(OUT, SCHEME, `${device.id}-${device.width}x${device.height}`)
    mkdirSync(dir, { recursive: true })
    const context = await browser.newContext({
      viewport: { width: device.width, height: device.height }, deviceScaleFactor: device.dpr, isMobile: true, hasTouch: true,
      userAgent: device.ua, locale: 'zh-CN', colorScheme: SCHEME, ignoreHTTPSErrors: true,
    })
    const page = await context.newPage()
    const errors = []
    const reloads = []
    const strayClicks = []
    page.on('pageerror', (error) => { errors.push(String(error).slice(0, 240)) })
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text().slice(0, 240)) })
    page.on('response', (response) => { if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`) })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Page.enable')
    let bootAt = 0
    cdp.on('Page.frameRequestedNavigation', (payload) => { if (payload.reason === 'reload') reloads.push(+((Date.now() - bootAt) / 1000).toFixed(1)) })
    // 程序化点击(clientX/Y=0)落在「在…中新建会话」上 = 落座兜底的痕迹。
    await page.exposeFunction('__strayClick', (pageT) => { strayClicks.push(pageT) })
    await page.addInitScript(() => {
      window.addEventListener('click', (event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null
        const aria = button?.getAttribute('aria-label') ?? ''
        if (event.clientX === 0 && event.clientY === 0 && aria.includes('新建会话')) window.__strayClick(Math.round(performance.now())).catch(() => {})
      }, true)
    })

    const surfaces = {}
    let mark = 0
    const errorsSince = () => { const slice = errors.slice(mark); mark = errors.length; return slice }
    /** 落一张截图并测量;失败项累计到 defects。 */
    const snap = async (name) => {
      await page.waitForTimeout(900)
      await page.screenshot({ path: join(dir, `${name}.png`) })
      const m = await page.evaluate(measure)
      const since = errorsSince()
      surfaces[name] = { ...m, errors: since }
      if (m.docOverflowX > 0) {
        defects.push(`${device.id}:${name} 整页横向溢出 ${m.docOverflowX}px`)
        for (const o of m.offenders) defects.push(`${device.id}:${name} <${o.tag}> "${o.label}" 越出视口 ${o.overflow}px`)
      } else if (m.clippedOverflow.some((o) => o.overflow > 8)) {
        defects.push(`${device.id}:${name} 有内容被裁在视口外:${m.clippedOverflow.filter((o) => o.overflow > 8).map((o) => `<${o.tag}>${o.overflow}px`).join(' ')}`)
      }
      for (const error of since) defects.push(`${device.id}:${name} ${error}`)
      return m
    }
    const rectOf = (selector, scope = 'body') => page.evaluate(([s, sc]) => {
      const root = document.querySelector(sc)
      const el = root === null ? null : root.querySelector(s)
      if (el === null) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }, [selector, scope])
    /** 真实触控命中指定坐标。 */
    const tapAt = async (x, y) => {
      if (x < 0 || y < 0 || x >= device.width || y >= device.height) return false
      await page.touchscreen.tap(x, y)
      return true
    }
    /** 真实触控命中元素中心;元素不存在或中心不在视口内则返回 false(不绕)。 */
    const tap = async (rect) => {
      if (rect === null || rect.w === 0 || rect.h === 0) return false
      return tapAt(rect.x + rect.w / 2, rect.y + rect.h / 2)
    }
    /** 真实触摸滑动(CDP 触摸事件),用于横滚标签条等。 */
    const swipe = async (x1, y1, x2, y2, steps = 12) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] })
      for (let i = 1; i <= steps; i += 1) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps }] })
        await page.waitForTimeout(16)
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(500)
    }
    const sidebarState = () => page.evaluate(() => {
      const names = document.querySelector('[data-slot="root"]')?.firstElementChild?.getAttributeNames() ?? []
      return { drawerMode: names.includes('data-sidebar-drawer'), collapsed: names.includes('data-sidebar-collapsed') }
    })
    /** 展开左栏:抽屉态点左上角开启钮,图标栏态点栏内切换钮。 */
    const openSidebar = async () => {
      const state = await sidebarState()
      if (!state.collapsed) return true
      const ok = await tap(state.drawerMode ? await rectOf('[data-sidebar-opener]') : await rectOf('[data-slot="sidebar"] [data-sidebar-toggle]'))
      await page.waitForTimeout(800)
      return ok && !(await sidebarState()).collapsed
    }
    /** 收起左栏:抽屉态点遮罩,图标栏态点栏内切换钮。 */
    const closeSidebar = async () => {
      const state = await sidebarState()
      if (state.collapsed) return
      if (state.drawerMode) await tapAt(device.width - 16, device.height / 2)
      else await tap(await rectOf('[data-slot="sidebar"] [data-sidebar-toggle]'))
      await page.waitForTimeout(700)
    }
    /** 点侧栏内带指定 aria-label 的按钮(必要时先展开左栏)。 */
    const tapInSidebar = async (ariaLabel) => {
      if (!(await openSidebar())) return false
      const ok = await tap(await rectOf(`button[aria-label="${ariaLabel}"]`, '[data-slot="sidebar"]'))
      if (!ok) await closeSidebar()
      return ok
    }
    /** 回到会话:展开左栏后点第一条会话行(排除工作区行),再收起左栏。 */
    const gotoConversation = async () => {
      if (!(await openSidebar())) return false
      const ok = await tap(await rectOf('[role="treeitem"][data-row-key^="session:"]', '[data-slot="sidebar"]'))
      await page.waitForTimeout(1200)
      await closeSidebar()
      return ok
    }
    /** 按可见文本点按钮 / 菜单项:优先整字相同,退而取开头相同的第一个。 */
    const tapByText = async (text) => {
      const rect = await page.evaluate((needle) => {
        const nodes = [...document.querySelectorAll('button, [role="menuitem"], [role="button"]')]
        const textOf = (node) => (node.textContent ?? '').trim()
        const el = nodes.find((node) => textOf(node) === needle) ?? nodes.find((node) => textOf(node).startsWith(needle))
        if (el === undefined) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height }
      }, text)
      return tap(rect)
    }
    /** 设置分区标签:不在视口内就先真实滑动导航条,最多 5 次。 */
    const tapSection = async (label) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const rect = await page.evaluate((text) => {
          const root = document.querySelector('[data-shortcut-modal="settings"]')
          const el = root === null ? null : [...root.querySelectorAll('button, [role="tab"]')].find((node) => (node.textContent ?? '').trim().startsWith(text))
          if (el === null) return null
          const r = el.getBoundingClientRect()
          return { x: r.x, y: r.y, w: r.width, h: r.height }
        }, label)
        if (rect === null) return false
        const cx = rect.x + rect.w / 2
        if (cx >= 8 && cx <= device.width - 8) return tap(rect)
        await swipe(device.width - 30, rect.y + rect.h / 2, 30, rect.y + rect.h / 2)
      }
      return false
    }
    /** 收起右栏(全屏或推开):tab 条右端的收起钮。 */
    const closeRightPane = async () => {
      const shown = await page.evaluate(() => document.querySelector('[data-slot="root"]')?.firstElementChild?.hasAttribute('data-rightbar-fullscreen') ?? false)
      if (!shown) return
      const ok = (await tap(await rectOf('[data-sidebar-right-toggle]'))) || (await tap(await rectOf('[data-sidebar-right-mode]')))
      if (!ok) defects.push(`${device.id}: 右栏收起钮点不到`)
      await page.waitForTimeout(700)
    }

    try {
      await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 45_000 })
      await snap('00-login')
      await page.fill('#account', ACCOUNT)
      await page.fill('#password', PASSWORD)
      bootAt = Date.now()
      await page.tap('#go')
      await page.waitForURL((url) => !String(url).includes('/login'), { timeout: 30_000 })
      errorsSince()
      // 首访会弹「版本更新介绍」;它在最上层,先截图留证再关掉。
      await page.waitForTimeout(2500)
      const releaseNotesShown = await page.evaluate(() => [...document.querySelectorAll('button')].some((node) => (node.textContent ?? '').trim() === '以后再看'))
      if (releaseNotesShown) {
        await page.screenshot({ path: join(dir, '01-release-notes.png') })
        surfaces['01-release-notes'] = { ...(await page.evaluate(measure)), errors: [] }
        await tapByText('以后再看')
      }
      await page.waitForTimeout(SETTLE_MS - 2500)
      errorsSince()

      await snap('02-home')

      // 左栏(抽屉 / 图标栏展开态)
      if (await openSidebar()) await snap('03-sidebar')
      else defects.push(`${device.id}: 左栏展开按钮真实触控点不到或点了没开`)
      await closeSidebar()

      // 各主面板
      for (const label of PANEL_LABELS) {
        if (await tapInSidebar(label)) {
          await snap(`04-panel-${label}`)
          await gotoConversation()
        } else {
          surfaces[`04-panel-${label}`] = { skipped: '侧栏内未找到入口或点不到' }
        }
      }

      // 设置弹窗与分区:侧栏底部的「偏好设置」齿轮
      if (await tapInSidebar('偏好设置')) {
        const opened = await snap('05-settings')
        const offscreen = await page.evaluate(() => {
          const root = document.querySelector('[data-shortcut-modal="settings"]')
          if (root === null) return null
          const tabs = [...root.querySelectorAll('button, [role="tab"]')].filter((node) => node.closest('[data-shortcut-modal="settings"]') !== null && node.getAttribute('role') !== 'dialog')
          const seen = new Set()
          const labels = []
          for (const tab of tabs) {
            const text = (tab.textContent ?? '').trim()
            const r = tab.getBoundingClientRect()
            if (text === '' || r.height < 20 || r.height > 60 || r.width < 24 || r.y > 140 || seen.has(text)) continue
            seen.add(text)
            labels.push({ text, centerVisible: r.x + r.width / 2 <= window.innerWidth - 8 })
          }
          return labels
        })
        opened.navTabs = offscreen
        if (offscreen !== null) {
          const hidden = offscreen.filter((tab) => !tab.centerVisible).map((tab) => tab.text)
          if (hidden.length > 0) defects.push(`${device.id}: 设置导航首屏看不到 ${hidden.length} 个分区:${hidden.join('、')}`)
        }
        for (const label of SECTION_LABELS) {
          if (await tapSection(label)) await snap(`06-settings-${label}`)
          else surfaces[`06-settings-${label}`] = { skipped: '分区标签滑动后仍点不到' }
        }
        await page.keyboard.press('Escape')
        await page.waitForTimeout(600)
        await closeSidebar()
      } else {
        surfaces['05-settings'] = { skipped: '「偏好设置」点不到' }
      }

      // 右栏:会话头右上角的展开钮 → 导引页 → 参谋
      await gotoConversation()
      if (await tap(await rectOf('[data-sidebar-right-expand]'))) {
        await snap('07-rightpane')
        if (await tapByText('参谋')) await snap('07b-adviser')
        await closeRightPane()
      } else {
        surfaces['07-rightpane'] = { skipped: '右栏展开钮不在视口内' }
      }

      // 账户菜单 →「使用统计」:该入口调用的 ctx.layout.selectMainPanel 在上游不存在(实测抛 TypeError)
      await gotoConversation()
      if (await tapInSidebar('账户菜单')) {
        await snap('09-account-menu')
        if (await tapByText('使用统计')) {
          const afterUsage = await snap('10-after-usage')
          if (!afterUsage.usagePanelPresent) defects.push(`${device.id}: 点「使用统计」后用量面板未打开`)
        }
        await closeSidebar()
      } else {
        surfaces['09-account-menu'] = { skipped: '「账户菜单」点不到' }
      }

      // 模型选择器
      await gotoConversation()
      if (await tap(await rectOf('[data-slot="conversation.input.model"] button', '[data-composer-card]'))) {
        await snap('08-model-menu')
        await page.keyboard.press('Escape')
      } else {
        surfaces['08-model-menu'] = { skipped: '模型选择器不在视口内' }
      }
    } catch (error) {
      defects.push(`${device.id}: 流程中断 — ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`)
      await page.screenshot({ path: join(dir, 'error.png') }).catch(() => {})
    } finally {
      report.devices[device.id] = {
        label: device.label, group: device.group, viewport: `${device.width}x${device.height}`,
        ua: device.ua.includes('iPhone') ? 'ios' : device.ua.includes('Macintosh') ? 'ipad-desktop' : 'android',
        reloads, strayClicks, surfaces,
      }
      await context.close()
    }
  }
} finally {
  await browser.close()
}

mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, `baseline-${SCHEME}.json`), JSON.stringify({ ...report, defects }, null, 2))

for (const [id, entry] of Object.entries(report.devices)) {
  const done = Object.entries(entry.surfaces).filter(([, s]) => s.skipped === undefined)
  const skipped = Object.entries(entry.surfaces).filter(([, s]) => s.skipped !== undefined).map(([name]) => name)
  const overflow = done.filter(([, s]) => s.docOverflowX > 0).map(([name, s]) => `${name}+${s.docOverflowX}px`)
  const home = entry.surfaces['02-home']
  console.log(`${id.padEnd(24)} ${entry.viewport.padEnd(10)} 面=${String(done.length).padStart(2)} 溢出=[${overflow.join(' ')}] 重载@${entry.reloads.join(',') || '无'}s 兜底点击=${entry.strayClicks.length}次 触屏=${home === undefined ? '?' : `${home.media.coarse}/${home.media.hoverNone}`} 小目标=${home?.smallCount ?? '?'}/${home?.interactive ?? '?'}${skipped.length > 0 ? ` 跳过=${skipped.length}` : ''}`)
}
if (defects.length > 0) {
  console.error(`\nmobile-baseline: 记录 ${defects.length} 项问题(同类只列首条;完整清单见 ${OUT}/baseline-${SCHEME}.json)`)
  const seen = new Set()
  for (const defect of defects) {
    const kind = defect.replace(/^[a-z0-9-]+:/u, '').replace(/\d+(\.\d+)?px/u, 'Npx').replace(/[\u4e00-\u9fa5A-Za-z ]{6,}/gu, (m) => m.slice(0, 6)).slice(0, 60)
    if (seen.has(kind)) continue
    seen.add(kind)
    console.error(`  - ${defect}`)
  }
}
console.log(`\nmobile-baseline: ${Object.keys(report.devices).length} 台设备,截图与数据在 ${OUT}`)
