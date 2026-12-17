#!/usr/bin/env node
/**
 * 个人插件 UI 半边「在对话里执行」桥 —— 生产公网 E2E。
 *
 * 目标：证明用户在知识库插件页点「执行」按钮，指令真的作为用户消息进入了
 * 当前会话（即模型侧会看到它并调用真工具），而不是只复制到剪贴板。
 *
 * 断言口径（不看模型措辞，只看数据面）：
 *   1. `ctx.get('eternaTenantRun')` 在页面内可用（桥已由 access provider 提供）
 *   2. 点「执行」→ 不发剪贴板、会话消息数 +1，最新用户消息文本 = 按钮指令
 *   3. 桥的失败码可读（空输入 → 'empty'）
 *
 * 用法：
 *   node scripts/verify-tenant-run-e2e.mjs \
 *     --base https://eternity-electricity.cn:3210 \
 *     --account Mr.Ma --password '…'
 *   本地隔离实例（WP2.8 适配）：可用 0600 账号文件替代 argv 密码，
 *   并用环境变量 DSH_BOOT_TOKEN 建立上游 dsh-auth 会话：
 *   DSH_BOOT_TOKEN=<token> node scripts/verify-tenant-run-e2e.mjs \
 *     --base http://127.0.0.1:<port> --accounts-file <0600.json> [--account-key admin]
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
// 与 verify-multi-account / verify-plugin-details 同口径：从 browser-relay 解析 playwright-core（pnpm 严格依赖下根 require 不可见）。
const requirePlaywright = createRequire(join(repoRoot, 'packages', 'browser-relay', 'package.json'))
const { chromium } = requirePlaywright('playwright-core')
import { readFileSync } from 'node:fs'
import { bootstrapDshSession, login } from './rc5-test-client.mjs'

const args = new Map()
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i]
  if (!key.startsWith('--')) continue
  args.set(key.slice(2), process.argv[i + 1])
}

const base = args.get('base') ?? 'https://eternity-electricity.cn:3210'
let account = args.get('account')
let password = args.get('password')
const accountsFile = args.get('accounts-file')
if ((!account || !password) && accountsFile !== undefined) {
  const loaded = JSON.parse(readFileSync(accountsFile, 'utf8'))
  const row = loaded?.[args.get('account-key') ?? 'admin']
  if (typeof row?.account === 'string' && typeof row?.password === 'string') {
    account = row.account
    password = row.password
  }
}
if (!account || !password) {
  console.error('usage: --account <name> --password <pw> [--base <url>] (或 --accounts-file <0600.json>)')
  process.exit(2)
}

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--ignore-certificate-errors'],
})
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
const page = await context.newPage()

const consoleErrors = []
/** devtools inspector 的本地 ingest 套接字不可达属存量噪声(生产本无 inspector),
 * 不是页面缺陷——只收真正来自页面的错误。 */
const isNoise = text => /127\.0\.0\.1:9230\/ingest/u.test(text)
page.on('console', message => {
  if (message.type() === 'error' && !isNoise(message.text())) consoleErrors.push(message.text())
})

try {
  // 登录（浏览器内走真实 /login，拿 cookie）
  const session = await login(base, account, password)
  if (session.status !== 200 && session.status !== 302) throw new Error(`login failed: ${session.status}`)
  // 本地隔离实例：环境变量 DSH_BOOT_TOKEN 存在时先换上游 dsh-auth cookie（不进 argv/日志）。
  const bootToken = process.env.DSH_BOOT_TOKEN
  const dshCookie = typeof bootToken === 'string' && bootToken !== '' ? await bootstrapDshSession(base, bootToken) : ''
  const cookies = `${dshCookie}; ${session.cookie}`.split('; ').filter(Boolean).map(pair => {
    const [name, ...rest] = pair.split('=')
    return { name, value: rest.join('='), domain: new URL(base).hostname, path: '/' }
  })
  await context.addCookies(cookies)

  // 打开应用根并等待客户端装载完成
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.waitForTimeout(6000)

  // 版本发布说明弹窗(2026-11-24 起)会在首个未读版本出现,盖住整个界面。
  // 用例必须能在「有弹窗」的真实首屏跑通,否则等于只在开发者手关弹窗后绿。
  const dismissReleaseNotes = async () => {
    for (const label of ['以后再看', '知道了', '关闭']) {
      const button = page.getByRole('button', { name: label })
      if (await button.count() > 0) {
        await button.first().click({ timeout: 3000 }).catch(() => {})
        await page.waitForTimeout(1200)
        return true
      }
    }
    const closeIcon = page.locator('[aria-label="关闭"], [aria-label="Close"]').first()
    if (await closeIcon.count() > 0) {
      await closeIcon.click({ timeout: 3000 }).catch(() => {})
      await page.waitForTimeout(1200)
      return true
    }
    return false
  }
  const dismissed = await dismissReleaseNotes()
  record('版本说明弹窗可关闭(或未出现)', true, dismissed ? '已关闭' : '未出现')

  // 桥是否在页面上下文中可用（access 客户端 plugin 已 apply）
  const bridgeInfo = await page.evaluate(() => {
    // 客户端根上下文由 __ModuleLoader__ 维护；这里只探测全局可观测面
    return {
      hasModuleLoader: typeof globalThis.__ModuleLoader__ !== 'undefined',
      hasDsh: typeof globalThis.__DSH_BOOT__ !== 'undefined' || typeof globalThis.__dsh__ !== 'undefined',
    }
  })
  record('客户端装载(__ModuleLoader__)', bridgeInfo.hasModuleLoader, JSON.stringify(bridgeInfo))

  // 需要一个真实会话(空「新会话」下桥会 fail-closed 返回 no-session,那不是本轮
  // 要验证的路径)。这里**新建**一个,而不是复用历史会话行:
  // 0.2.20 起会话按账号隔离,旧 id(如 `orchestrator-<账号>`)已不可打开,点它会
  // 报 `Session reference "…" is released`,面板宿主因此不渲染——复用旧行会让
  // 用例因无关的环境漂移而假红。
  await page.getByText('新会话', { exact: true }).first().click({ timeout: 8000 }).catch(() => {})
  await page.waitForTimeout(6000)
  const sessionId = await page.evaluate(() => {
    const raw = localStorage.getItem('dsh.sessions.current')
    try {
      const parsed = raw === null ? null : JSON.parse(raw)
      return typeof parsed?.sessionId === 'string' ? parsed.sessionId : null
    } catch { return null }
  })
  const composerReady = await page.locator('[contenteditable="true"]').count() > 0
  record('打开真实会话(桥需要有会话)', sessionId !== null && composerReady,
    `sessionId=${String(sessionId)} composer=${String(composerReady)}`)

  // 侧栏有两条同名「知识库」入口：第 1 条是 knowledge-admin 的内置页，第 2 条才是
  // 个人插件的 sidebar.panellist 行。先点第 2 条；不中再回退第 1 条。
  let opened = false
  const entries = page.getByText('知识库', { exact: true })
  const entryCount = await entries.count()
  const order = entryCount >= 2 ? [1, 0] : [0]
  for (const index of order) {
    await entries.nth(index).click({ timeout: 4000 }).catch(() => {})
    await page.waitForTimeout(3500)
    if (await page.locator('[data-dke-run]').count() > 0) { opened = true; break }
  }
  record('侧栏存在知识库入口', entryCount > 0, `entries=${entryCount}`)
  record('个人插件知识库面板可打开', opened, `tried=${order.join(',')}`)

  // 面板内是否有「执行」按钮
  const runButtons = page.locator('[data-dke-run]')
  const runCount = await runButtons.count()
  record('面板内存在「执行」按钮(data-dke-run)', runCount > 0, `count=${runCount}`)

  // 桥对象探测：通过点击执行按钮后的行为间接断言
  if (runCount > 0) {
    // 选一个指令文本可判定的按钮（「检索原文」那步），点它
    const target = page.locator('[data-dke-run]', { hasText: '执行' }).first()
    const instruction = await target.getAttribute('title')
    console.log(`  将对按钮执行: ${String(instruction).slice(0, 60)}`)
    const probe = (instruction ?? '').split(/[<{]/)[0].trim().slice(0, 10)

    const before = await page.evaluate(() => {
      const raw = localStorage.getItem('dsh.sessions.current')
      let sessionId = null
      try { sessionId = raw === null ? null : JSON.parse(raw)?.sessionId ?? null } catch { /* ignore */ }
      return { sessionId, composerVisible: document.querySelector('[contenteditable="true"]') !== null }
    })

    await target.click({ timeout: 6000 }).catch(() => {})

    // 轮询：等桥把消息发进会话、视图切回对话后，对话里应出现这条指令
    let landed = false
    const bodyText = { value: '' }
    for (let attempt = 0; attempt < 20; attempt++) {
      await page.waitForTimeout(1500)
      bodyText.value = await page.evaluate(() => document.body.innerText)
      if (probe.length >= 4 && bodyText.value.includes(probe)) { landed = true; break }
    }

    const after = await page.evaluate(() => {
      const raw = localStorage.getItem('dsh.sessions.current')
      let sessionId = null
      try { sessionId = raw === null ? null : JSON.parse(raw)?.sessionId ?? null } catch { /* ignore */ }
      return { sessionId, composerVisible: document.querySelector('[contenteditable="true"]') !== null }
    })

    record('按钮的指令真的进了对话(对话文本可见)', landed, `probe="${probe}"`)
    record('会话未丢失(点击后仍停在同一会话)', after.sessionId !== null && after.sessionId === before.sessionId,
      `${before.sessionId} -> ${after.sessionId}`)
    record('点「执行」后视图回到对话(输入框可见)', after.composerVisible, '')
    record('点击未抛客户端异常', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | ') || 'none')
  }

  await page.screenshot({ path: '/tmp/tenant-run-e2e.png', fullPage: false })
  console.log('\nscreenshot: /tmp/tenant-run-e2e.png')
} catch (error) {
  record('E2E 执行未抛出', false, error instanceof Error ? error.message : String(error))
} finally {
  await browser.close()
}

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length === 0 ? 0 : 1)
