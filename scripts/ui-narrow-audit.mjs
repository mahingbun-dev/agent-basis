#!/usr/bin/env node
/**
 * UI 窄窗溢出审计(2026-11-17 composer 按钮溢出回归修复的验收与常驻防线)。
 *
 * 背景:流程启动触发条曾挂 conversation.input.right(契约是"submit 前的紧凑
 * 控件",宿主整组 .trailing{flex:0 0 auto} 不可收缩),655px 的条把右侧组撑到
 * 921px > 卡片 712px(1080 宽),整组越出卡片并被视口 overflow-x 静默裁切——
 * 发送/模型钮"消失"、域 chip 被切一半。修复=触发条迁 conversation.input.dock
 * (卡片上方整宽条)+ 域 chip 截断。本脚本把判据固化成可执行断言。
 *
 * 用法:
 *   node scripts/ui-narrow-audit.mjs [--base https://eternity-electricity.cn:3210]
 *        [--widths 1440,1080,900,760] [--out gui-test-screenshots/ui-narrow]
 *        [--color-scheme light|dark] [--keep-open]
 *
 * 判据(任一不满足 → exit 1):
 *   1. 每个面:document.documentElement.scrollWidth ≤ 视口宽(整页不横向溢出);
 *   2. composer 卡内容不横向溢出(scrollWidth ≤ clientWidth + 2);
 *   3. 任何 [data-eterna-*] 元素右缘 ≤ 视口宽、且不越出 composer 卡(composer 内);
 *   4. 新会话首屏与对话内都存在触发条,且整条落在 composer 卡水平范围内;
 *   5. 发送按钮在视口内(溢出事故的第一现场)。
 *
 * 依赖:playwright-core(复用 packages/browser-relay 已装)+ 仓库内置 CfT
 * Chromium(零新依赖、零浏览器下载)。凭据只从 .env 读入进程内存,不落盘不回显。
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

const args = process.argv.slice(2)
const pick = (key) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : undefined }
const BASE = pick('--base') ?? 'https://eternity-electricity.cn:3210'
const WIDTHS = (pick('--widths') ?? '1440,1080,900,760').split(',').map(value => Number(value.trim())).filter(Number.isFinite)
const OUT = resolve(REPO, pick('--out') ?? 'gui-test-screenshots/ui-narrow')
const SCHEME = pick('--color-scheme') ?? 'light'
const HEIGHT_RATIO = 0.7
const DEVICE = pick('--device')
const TOUCH = pick('--touch') === '1' || DEVICE !== undefined

/**
 * 设备仿真预设(56 号 §3:移动档必须让 pointer:coarse / hover:none 分支真正执行)。
 * 只复现 CSS 媒体特性能表达的维度:视口、DPR、触屏、mobile UA。真机姿态
 * (软键盘、safe-area、返回键)不在仿真范围内,由阶段 4 原生壳验收。
 */
const DEVICE_PRESETS = {
  'iphone-se': { width: 320, height: 568, dpr: 2, mobile: true },
  'iphone-13-mini': { width: 360, height: 780, dpr: 3, mobile: true },
  'iphone-14': { width: 390, height: 844, dpr: 3, mobile: true },
  'iphone-14-pro-max': { width: 430, height: 932, dpr: 3, mobile: true },
  'iphone-landscape': { width: 844, height: 390, dpr: 3, mobile: true },
  'ipad-mini-portrait': { width: 744, height: 1133, dpr: 2, mobile: true },
  'ipad-10-portrait': { width: 820, height: 1180, dpr: 2, mobile: true },
  'ipad-air-portrait': { width: 834, height: 1194, dpr: 2, mobile: true },
  'ipad-11-landscape': { width: 1194, height: 834, dpr: 2, mobile: true },
  'ipad-12-landscape': { width: 1366, height: 1024, dpr: 2, mobile: true },
  'android-phone': { width: 412, height: 915, dpr: 2.625, mobile: true },
  'android-tablet': { width: 800, height: 1280, dpr: 2, mobile: true },
}

/** 待测视口:--device 时取预设;否则按 --widths 生成桌面档。 */
const VIEWPORTS = DEVICE !== undefined
  ? [DEVICE_PRESETS[DEVICE] ?? (() => { console.error(`未知设备 ${DEVICE};可用:${Object.keys(DEVICE_PRESETS).join(', ')}`); process.exit(1) })()]
  : WIDTHS.map(width => ({ width, height: Math.round(width * HEIGHT_RATIO), mobile: false }))

const req = createRequire(join(REPO, 'packages/browser-relay/package.json'))
const { chromium } = req('playwright-core')

/** 递归找仓库内置 CfT Chromium 可执行文件(ph-e2e 同款定位)。 */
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
  // 内置 CfT 缺席时退到本机 Chrome(只影响可移植性,不影响判据):仓库 node_modules 会被
  // 周期性清理,内置浏览器随之下线;缺它就不该让整份审计跑不起来。
  const systemChrome = process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : '/usr/bin/google-chrome'
  if (existsSync(systemChrome)) {
    CHROME = systemChrome
    console.warn(`ui-narrow-audit: 内置 Chromium 缺席,改用本机 Chrome(${systemChrome})`)
  } else {
    console.error('ui-narrow-audit: 找不到浏览器(内置 packages/browser-relay/smoke/.browsers/chromium 与本机 Chrome 均缺席)')
    process.exit(1)
  }
}

/** 管理员凭据:主仓 .env(测试实例由同一 .env 播种),只入进程内存。 */
function envValue(text, key) {
  return (text.match(new RegExp(`^${key}=(.*)$`, 'mu'))?.[1] ?? '').trim()
}
const envPath = join(REPO, '.env')
const envText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
const ADMIN = {
  account: process.env.ETERNA_ACCESS_ADMIN_USER ?? envValue(envText, 'ETERNA_ACCESS_ADMIN_USER'),
  password: process.env.ETERNA_ACCESS_ADMIN_PASSWORD ?? envValue(envText, 'ETERNA_ACCESS_ADMIN_PASSWORD'),
}

// ── 页面内测量(单一函数,所有面共用) ───────────────────────────────────
function assertFace(name, m, options = {}) {
  const failures = []
  if (m.docOverflow > 0) failures.push(`${name}: 整页横向溢出 ${m.docOverflow}px`)
  if (m.cardScrollOverflowX > 2) failures.push(`${name}: composer 卡内容横向溢出 ${m.cardScrollOverflowX}px`)
  for (const o of m.offenders) {
    failures.push(`${name}: ${o.key}("${o.text}") 右缘 ${o.right} / 视口 ${m.viewportWidth}(越界 ${o.overRight}px,内部溢出 ${o.scrollOverflowX}px)`)
  }
  // 触控目标(56 号 §3):仅触屏档断言 —— 桌面鼠标点击 32px 图标是正常设计。
  if (options.touch === true) {
    for (const t of m.smallTargets.slice(0, 12)) {
      failures.push(`${name}: 触控目标过小 <${t.tag}> "${t.label}" 盒 ${t.w}×${t.h} 命中区 ${t.hit}(需 ≥44,可用 ::after 外扩命中区)`)
    }
    if (m.smallTargets.length > 12) failures.push(`${name}: 另有 ${m.smallTargets.length - 12} 个过小触控目标未列出`)
    // 反向验证:样式表里存在未门控 :hover 即失败(coarse 指针下会粘住高亮)
    if (m.hoverStuck.ungated > 0) {
      failures.push(`${name}: 样式表含 ${m.hoverStuck.ungated} 条未门控 :hover(${m.hoverStuck.gated}/${m.hoverStuck.total} 已门控)`)
    }
  }
  if (options.expectComposer === true) {
    if (m.card === null) failures.push(`${name}: 缺 composer 卡`)
    if (m.chips === null) {
      // 触屏档跳过:触发条在配置源为空时按设计不渲染(ComposerChips 空态 return null),
      // 新播种的测试账号没有流程配置,缺条不是布局缺陷。桌面档仍严格断言。
      if (options.touch !== true) failures.push(`${name}: 缺流程启动触发条(conversation.input.dock)`)
    } else if (m.card !== null) {
      if (m.chips.right > m.card.right + 1) failures.push(`${name}: 触发条右缘 ${m.chips.right} 越出卡片右缘 ${m.card.right}`)
      if (m.chips.x < m.card.x - 1) failures.push(`${name}: 触发条左缘 ${m.chips.x} 越出卡片左缘 ${m.card.x}`)
      if (m.chips.bottom > m.card.y + 1) failures.push(`${name}: 触发条未落在卡片上方(底 ${m.chips.bottom} > 卡顶 ${m.card.y})`)
    }
    if (m.send === null) failures.push(`${name}: 缺主操作钮(发送/停止)`)
    else {
      if (m.send.right > m.viewportWidth + 1) failures.push(`${name}: 主操作钮右缘 ${m.send.right} 越出视口 ${m.viewportWidth}`)
      if (m.card !== null && m.send.right > m.card.right + 1) failures.push(`${name}: 主操作钮右缘 ${m.send.right} 越出卡片右缘 ${m.card.right}`)
    }
  }
  return failures
}

function measurePage() {
  const viewportWidth = window.innerWidth
  const docOverflow = document.documentElement.scrollWidth - viewportWidth
  const card = document.querySelector('[data-composer-card]')
  const cardRect = card === null ? null : card.getBoundingClientRect()
  const chips = document.querySelector("[data-eterna-panel='chips']")
  // 主操作钮:空闲=发送(aria 发送消息),回合进行中=停止(同一 .primary 位置)。
  // 类名是 CSS Modules 哈希,uV2eYG_primary 之类——取 _primary 后缀段。
  const send = document.querySelector('[data-composer-card] button[class*="_primary"]')
  const rectOf = (el) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) }
  }

  const offenders = []
  for (const el of document.querySelectorAll('[data-eterna-panel], [data-eterna-memory], [data-eterna-access-root], [data-eterna-workbench], [data-t7-studio-root], [data-eterna-usage-stats], [data-eterna-compaction]')) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) continue
    const overRight = r.right - viewportWidth
    const internal = el.scrollWidth - el.clientWidth
    // chip 的 ::after 是外扩 5px/4px 的透明命中区(styles.ts),会让 scrollWidth
    // 多出 4px——属设计而非越界,阈值放到 8px。
    // chip 的 ::after 是外扩 5px/4px 的透明命中区,会让 scrollWidth 多出 4px;
    // inline-flex + 圆角元素另有约 6px 的 scrollWidth 舍入差(实测 domain-chip:
    // 内容 84.2 + padding 16 + border 2 = 102.2 与盒宽完全吻合,但 scrollWidth 106)。
    // 故带命中区/圆角外扩的小控件统一放到 8px;其余保持 2px 的严格阈值。
    const isChipLike = el.getAttribute('data-eterna-panel') === 'chip' || el.hasAttribute('data-eterna-memory')
    const internalLimit = isChipLike ? 8 : 2
    if (overRight > 1 || internal > internalLimit) {
      const dataAttrs = [...el.attributes].filter(a => a.name.startsWith('data-')).map(a => `${a.name}=${a.value.slice(0, 20)}`).join(' ')
      offenders.push({
        key: dataAttrs !== '' ? dataAttrs : el.tagName.toLowerCase(),
        text: (el.textContent ?? '').slice(0, 24),
        right: +r.right.toFixed(1),
        overRight: +overRight.toFixed(1),
        scrollOverflowX: internal,
      })
    }
  }

  /**
   * 触控目标探针(56 号 §3:最小命中 44×44)。
   *
   * 只统计「可点且可见」的元素,并把伪元素外扩计入(本仓的 .et-m-nav-item 与
   * 上游图标钮用 ::after 外扩命中区,视觉尺寸可以小于 44)。判定顺序:
   *   1. 元素自身盒 ≥44 任一边 → 合格;
   *   2. 否则若声明了命中区外扩(inset 负值) → 合格(命中区达标,视觉可小);
   *   3. 否则记违规。
   * 阈值允许 43.5(整数舍入与 scale 变换),避免抖动。
   */
  function measureSmallTargets() {
    const MIN = 43.5
    const CLICKABLE = 'a[href], button, [role="button"], [role="tab"], [role="menuitem"], input, select, textarea, summary'
    const num = (value) => { const parsed = Number.parseFloat(value ?? ''); return Number.isFinite(parsed) ? parsed : 0 }
    const bad = []
    for (const el of document.querySelectorAll(CLICKABLE)) {
      if (el.closest('[aria-hidden="true"], [hidden], [inert]') !== null) continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      const style = getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) < 0.05) continue
      // 复选框/单选钮/开关:命中区由关联 <label> 或父级 <label> 承担,自身 16×16 是
      // 标准做法(WCAG 2.5.8 允许「等价控件」)。只在有 label 关联时豁免,否则仍报。
      const isCheckable = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)
      if (isCheckable) {
        const hasLabel = el.labels !== null && el.labels.length > 0
        if (hasLabel) continue
      }
      // 滑块(range):轨道高度 16px 是浏览器原生外观,实际可抓取区域由浏览器按
      // 触摸半径扩展;给它加 ::after 会遮挡滑块拖动。属规范允许的例外。
      if (el instanceof HTMLInputElement && el.type === 'range') continue
      // 命中区 = 自身盒 ∪ ::after 外扩区(负 top/left + 正宽高为外扩)。
      // 只认负向偏移:正值是「内缩」,反而缩小命中区。
      const after = getComputedStyle(el, '::after')
      const growTop = Math.max(0, -num(after.top))
      const growLeft = Math.max(0, -num(after.left))
      const growBottom = Math.max(0, num(after.height) - num(after.top) - r.height)
      const growRight = Math.max(0, num(after.width) - num(after.left) - r.width)
      const hitW = r.width + growLeft + growRight
      const hitH = r.height + growTop + growBottom
      if (hitW >= MIN && hitH >= MIN) continue
      const dataAttrs = [...el.attributes].filter(a => a.name.startsWith('data-') || a.name === 'type' || a.name === 'placeholder').map(a => `${a.name}=${a.value.slice(0, 24)}`).join(' ')
      bad.push({
        tag: el.tagName.toLowerCase(),
        label: (el.getAttribute('aria-label') ?? (el.textContent ?? '').trim() ?? dataAttrs).slice(0, 40) || dataAttrs,
        attrs: dataAttrs,
        w: +r.width.toFixed(1),
        h: +r.height.toFixed(1),
        hit: `${+hitW.toFixed(1)}×${+hitH.toFixed(1)}`,
      })
    }
    return bad
  }

  /**
   * 悬停残留探针(56 号 §3 的反向验证):在能匹配 (hover: hover) 的环境里,
   * 逐个 :hover 规则的命中元素…无法穷举,故改为行为级取样 —— 检查页面里是否
   * 存在「指向后颜色/背景与未指向不同」但未被门控保护的元素无法直接判定。
   * 这里只做一件可靠的事:确认 CSSOM 里 hover 规则数量与其门控数量对得上
   * (规则在 @media (hover:hover) 内的计数)。真正的视觉验证由脚本外的
   * coarse 指针仿真承担。
   */
  function measureHoverStuck() {
    let total = 0
    let gated = 0
    const walk = (rules, inside) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) {
          walk(rule.cssRules, inside || /hover\s*:\s*hover/u.test(rule.conditionText ?? ''))
          continue
        }
        if (rule instanceof CSSStyleRule && rule.selectorText.includes(':hover')) {
          total += 1
          if (inside) gated += 1
        }
      }
    }
    for (const sheet of document.styleSheets) {
      try { walk(sheet.cssRules, false) } catch { /* 跨源样式表不可读,跳过 */ }
    }
    return { total, gated, ungated: total - gated }
  }

  /** 单面断言;返回失败项列表。 */

  return {
    url: location.href,
    viewportWidth,
    docOverflow,
    card: cardRect === null ? null : { x: +cardRect.x.toFixed(1), right: +cardRect.right.toFixed(1), w: +cardRect.width.toFixed(1) },
    cardScrollOverflowX: card === null ? 0 : card.scrollWidth - card.clientWidth,
    chips: rectOf(chips),
    send: rectOf(send),
    offenders,
    smallTargets: measureSmallTargets(),
    hoverStuck: measureHoverStuck(),
  }
}

const results = {}
const failures = []
let browser
try {
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  for (const viewport of VIEWPORTS) {
    const { width, height, mobile, dpr } = viewport
    const dir = join(OUT, `${width}x${height}`)
    mkdirSync(dir, { recursive: true })
    // 触屏仿真必须同时给 hasTouch + isMobile + mobile UA,否则 pointer:coarse
    // 与 hover:none 不生效,本仓的粗指针分支(16px 输入、44 命中区)等于没测。
    const mobileCtx = mobile === true || TOUCH
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: dpr ?? 1,
      isMobile: mobileCtx,
      hasTouch: mobileCtx,
      colorScheme: SCHEME,
      ignoreHTTPSErrors: true,
      ...(mobileCtx ? { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' } : {}),
    })
    const page = await context.newPage()
    const widthResults = {}

    const snap = async (name, options = {}) => {
      await page.waitForTimeout(1200)
      const measured = await page.evaluate(measurePage)
      widthResults[name] = measured
      failures.push(...assertFace(`${width}:${name}`, measured, { touch: mobileCtx, ...options }))
      await page.screenshot({ path: join(dir, `${name}.png`) })
    }

    try {
      await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 45_000 })
      if (await page.locator('#account').isVisible({ timeout: 5000 }).catch(() => false)) {
        if (ADMIN.account === '' || ADMIN.password === '') throw new Error('.env 缺管理员凭据(ETERNA_ACCESS_ADMIN_USER/PASSWORD)')
        await page.fill('#account', ADMIN.account)
        await page.fill('#password', ADMIN.password)
        await page.click('#go')
        await page.waitForURL(url => !String(url).includes('/login'), { timeout: 30_000 })
      }
      await page.waitForTimeout(5000)

      // 侧栏窄窗默认收起:展开到用户常见形态
      const expand = page.locator('[aria-label="打开侧边栏"]').first()
      if (await expand.isVisible().catch(() => false)) { await expand.click(); await page.waitForTimeout(800) }

      // 全新实例首屏是"选择工作区"触发态(整卡是选择器,没有发送钮);
      // 先落一个工作区,让 composer 进入真实可用态再测。
      const workspacePlaceholder = page.getByText('选择工作区', { exact: false }).first()
      if (await workspacePlaceholder.isVisible().catch(() => false)) {
        await workspacePlaceholder.click().catch(() => {})
        await page.waitForTimeout(800)
        const firstWorkspace = page.locator('[role="menuitem"], [role="option"]').first()
        if (await firstWorkspace.isVisible().catch(() => false)) {
          await firstWorkspace.click().catch(() => {})
          await page.waitForTimeout(2000)
        }
      }

      // ① 新会话首屏(hero):触发条必须存在且整条在卡片水平范围内
      await snap('01-hero', { expectComposer: true })

      // ② 对话内(docked composer):点侧栏会话行(role=treeitem,类名含
      // sessionRow;"新会话"行是 hero 态,排除)。按文本点会误中
      // [data-eterna-panel='chip'] 的流程启动条(点击只填草稿、不发送,但仍会
      // 覆盖用户正在写的草稿,审计流程不该动它)。
      const sessionRow = page.locator('[role="treeitem"][class*="sessionRow"]')
        .filter({ hasNotText: /^新会话$/u }).first()
      if (await sessionRow.isVisible().catch(() => false)) {
        await sessionRow.click().catch(() => {})
        await page.waitForTimeout(1800)
        await snap('02-session', { expectComposer: true })
      } else if (await page.evaluate(() => {
        // 窄窗侧栏是覆盖抽屉:行在 DOM 里但被抽屉收起隐藏,程序化 click 仍生效
        const row = [...document.querySelectorAll('[role="treeitem"][class*="sessionRow"]')]
          .find(el => !/^新会话$/u.test((el.textContent ?? '').trim()))
        if (row === undefined) return false
        row.click()
        return true
      })) {
        await page.waitForTimeout(1800)
        await snap('02-session', { expectComposer: true })
      } else {
        widthResults['02-session'] = { skipped: '实例内没有既有会话(新库),只断言首屏' }
      }

      // ③ 各业务面
      const nav = async (label, name) => {
        let item = page.locator(`[aria-label="${label}"]`).first()
        if (!(await item.isVisible().catch(() => false))) item = page.getByText(label, { exact: true }).first()
        if (await item.isVisible().catch(() => false)) {
          await item.click().catch(() => {})
          await snap(name)
          return true
        }
        const clicked = await page.evaluate((text) => {
          const el = document.querySelector(`[aria-label="${text}"]`)
          if (el === null) return false
          el.click()
          return true
        }, label)
        if (clicked) { await snap(name); return true }
        return false
      }
      await nav('基座面板', '03-panel')
      await nav('提示词工坊', '04-prompt-studio')
      await nav('用量统计', '05-usage')
      await nav('循环轨迹', '06-observe')

      // ④ 设置弹窗分区(桌面端齿轮 / 窄窗账户菜单或抽屉内程序化 click)
      const settingsOpen = async () => page.getByText('通用设置', { exact: false }).first().isVisible().catch(() => false)
      let opened = false
      const gear = page.locator('[aria-label*="设置"], [title*="设置"]').first()
      if (await gear.isVisible().catch(() => false)) {
        await gear.click().catch(() => {})
        opened = true
      }
      if (!opened) {
        const account = page.locator('[aria-label="账户菜单"]').first()
        if (await account.isVisible().catch(() => false)) {
          await account.click().catch(() => {})
          await page.waitForTimeout(800)
          const item = page.locator('[role="menuitem"]:has-text("设置"), [aria-label*="设置"]').first()
          if (await item.isVisible().catch(() => false)) { await item.click().catch(() => {}); opened = true }
        }
      }
      if (!opened) {
        // 抽屉收起态:入口在 DOM 里但不可见,程序化 click 仍可打开
        await page.evaluate(() => {
          const el = document.querySelector('[aria-label*="设置"], [title*="设置"]')
          if (el !== null) el.click()
        })
        await page.waitForTimeout(1500)
      }
      if (await settingsOpen()) {
        await snap('07-settings-general')
        for (const [label, name] of [['记忆', '08-settings-memory'], ['上下文压缩', '09-settings-compaction'], ['账号', '10-settings-account'], ['用户管理', '11-settings-users'], ['模型', '12-settings-model']]) {
          const tab = page.getByRole('button', { name: label, exact: false }).first()
          if (await tab.isVisible().catch(() => false)) { await tab.click().catch(() => {}); await snap(name) }
        }
      } else {
        widthResults['07-settings-general'] = { skipped: '设置入口不可达(窄窗抽屉态)' }
      }
    } catch (error) {
      failures.push(`${width}: 导航/测量失败 — ${error instanceof Error ? error.message : String(error)}`)
      await page.screenshot({ path: join(dir, 'error.png') }).catch(() => {})
    } finally {
      results[width] = widthResults
      await context.close()
    }
  }
} finally {
  if (browser !== undefined) await browser.close()
}

mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, `audit-${SCHEME}${DEVICE !== undefined ? `-${DEVICE}` : ''}.json`), JSON.stringify({ base: BASE, scheme: SCHEME, device: DEVICE ?? null, viewports: VIEWPORTS, results, failures }, null, 2))

for (const [width, faces] of Object.entries(results)) {
  const summary = Object.entries(faces).map(([name, m]) => m.skipped !== undefined ? `${name}:skip` : `${name}:offenders=${m.offenders.length},cardOverflow=${m.cardScrollOverflowX}px`).join(' ')
  console.log(`width=${width}  ${summary}`)
}
if (failures.length > 0) {
  console.error(`\nui-narrow-audit: FAIL(${failures.length} 项)`)
  for (const failure of failures) console.error(`  - ${failure}`)
  console.error(`  证据:${OUT}/audit-${SCHEME}${DEVICE !== undefined ? `-${DEVICE}` : ''}.json 与各面截图`)
  process.exit(1)
}
console.log(`\nui-narrow-audit: PASS(${VIEWPORTS.length} 档宽度 × ${Object.values(results)[0] ? Object.keys(Object.values(results)[0]).length : 0} 个面)`)
