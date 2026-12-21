#!/usr/bin/env node
/**
 * 流程启动条(三态快捷入口,2026-12-21)视觉验收 + 发布说明素材。
 *
 * 深浅两主题 × 1440/900/390 三视口,共 6 张;每张都断言关键事实(不只看图):
 * - 条上渲染的条目数与三态(常用提问/常用技能/提问组合)与播种配置一致;
 * - 条在宿主停靠容器内左右对称(宽度公式与上游同席位面板一致)、整条在视口内、页面无横向溢出;
 * - 有横向溢出才出现滚动箭头,没有溢出就不出现。
 *
 * 另出一张 1440×900 浅色 webp 作发布说明素材(门禁:≥1200×750、比例 1.5–1.75、
 * ≤600KB、浅色),并把 sha256 打印出来供 release.json 的 media.sha256 回填
 * (或直接用 `node scripts/release-notes-gate.mjs --hash` 回填)。
 *
 * 登录只做一次(access 限流 5 次/60s),之后复用同一 context 只切 viewport/
 * colorScheme——按「主题 × 视口」各建 context 会撞限流(shot-model-policy 同款)。
 * 条目配置经守卫端点 /api/eternaPanel/chipsSave 播种(与设置分区保存同一通道、
 * 同一校验),不走界面逐条录入。
 *
 * 用法:
 *   SHOTS_ACCOUNT=a SHOTS_PASSWORD=p node scripts/shots-chips-dock.mjs --base=http://127.0.0.1:PORT \
 *     [--out=gui-test-screenshots/chips-dock] [--release-asset=releases/<v>/assets/01-xxx.webp]
 */
import { createHash } from 'node:crypto'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}
const BASE = arg('base')
// 凭据优先走环境变量(仓库纪律:凭据不进 argv/日志);--account/--password 仅作兜底。
const ACCOUNT = process.env.SHOTS_ACCOUNT ?? arg('account')
const PASSWORD = process.env.SHOTS_PASSWORD ?? arg('password')
const OUT = resolve(ROOT, arg('out', 'gui-test-screenshots/chips-dock'))
const RELEASE_ASSET = arg('release-asset') === undefined ? undefined : resolve(ROOT, arg('release-asset'))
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

/** 播种的三态条目(发布素材与验收共用同一份,画面稳定可复现)。 */
const SEED_CHIPS = [
  { id: 'shot-weekly', type: 'prompt', title: '汇总周报', kickoff: '根据本周的会话记录整理周报：本周完成、进行中、下周计划。', enabled: true },
  { id: 'shot-doc', type: 'skill', title: '生成文档', skills: ['office'], enabled: true },
  { id: 'shot-combo', type: 'prompt', title: '整理成要点', kickoff: '帮我把这份材料整理成要点，并列出下一步建议。', skills: ['office'], enabled: true },
  { id: 'shot-minutes', type: 'prompt', title: '会议纪要', kickoff: '把下面的讨论整理成会议纪要：结论、负责人、待办与时间。', enabled: true },
  { id: 'shot-plan', type: 'prompt', title: '制定计划', kickoff: '为这个目标制定一份分阶段执行计划，标出风险与依赖。', enabled: true },
]

const results = []
const check = (label, ok, detail) => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  return ok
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
  if (redirect !== '') {
    let path = redirect
    try { path = new URL(redirect).pathname + new URL(redirect).search } catch { /* 已是相对路径 */ }
    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' })
  }
  await page.waitForSelector('html[data-eterna-access-role]', { timeout: 20_000 })
  await page.waitForTimeout(1200)
}

/** 首屏版本说明弹窗会吞掉紧随的点击:点「以后再看」并等它真从 DOM 消失。 */
async function closeReleaseNotes() {
  const skip = page.getByRole('button', { name: '以后再看' }).first()
  if (await skip.count() > 0) await skip.click({ timeout: 8000 }).catch(() => {})
  await page.waitForFunction(() => !document.querySelector('[data-eterna-release-notes] dialog, [data-eterna-release-notes] [role="dialog"]'), { timeout: 8000 })
    .catch(() => {})
  await page.waitForTimeout(400)
}

await closeReleaseNotes()

// ── 播种条目(守卫端点,RPC 信封;成功失败帧都是 HTTP 200,只能看 result.ok)────
{
  const seeded = await page.evaluate(async (chips) => {
    const call = async (method, args) => {
      const response = await fetch(`/api/${method}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `shots-${Math.random().toString(36).slice(2)}`, method, payload: { args } }),
      })
      return await response.json()
    }
    const current = await call('eternaPanel/chips', {})
    const revision = current?.result?.value?.revision
    if (typeof revision !== 'number') return { ok: false, stage: 'read', shape: Object.keys(current ?? {}) }
    const saved = await call('eternaPanel/chipsSave', { input: { revision, visible: true, chips } })
    return { ok: saved?.result?.value?.ok === true, stage: 'save', code: saved?.result?.value?.code, error: saved?.result?.error?.code }
  }, SEED_CHIPS)
  check('播种 5 条三态条目(守卫端点)', seeded.ok, JSON.stringify(seeded))
}

/** 等条按播种配置渲染出全部可见条目(带技能的条目要等技能目录就绪)。 */
async function waitForDock() {
  await page.waitForSelector('[data-eterna-panel="chips"] [data-eterna-panel="chip"]', { timeout: 20_000 })
  await page.waitForFunction(
    () => document.querySelectorAll('[data-eterna-panel="chips"] [data-eterna-panel="chip"]').length >= 4,
    { timeout: 20_000 },
  ).catch(() => {})
  await page.waitForTimeout(600)
}

/** 每屏的事实断言(与截图同一次渲染)。 */
async function audit(label, viewport) {
  const facts = await page.evaluate(() => {
    const dock = document.querySelector('[data-eterna-panel="chips"]')
    if (dock === null) return { ok: false, reason: '未挂载' }
    const chips = [...dock.querySelectorAll('[data-eterna-panel="chip"]')]
    const editor = document.querySelector('[contenteditable="true"], textarea')
    const rect = dock.getBoundingClientRect()
    const editorRect = editor?.getBoundingClientRect()
    const scroll = dock.querySelector('[data-eterna-panel="chips-scroll"]')
    const body = getComputedStyle(document.body).backgroundColor.match(/\d+/g)?.map(Number) ?? []
    return {
      ok: true,
      kinds: chips.map(chip => chip.getAttribute('data-kind')),
      labels: chips.map(chip => chip.querySelector('[data-eterna-panel="chip-label"]')?.textContent ?? ''),
      dockLeft: Math.round(rect.left),
      dockRight: Math.round(rect.right),
      dockHeight: Math.round(rect.height),
      editorLeft: editorRect === undefined ? null : Math.round(editorRect.left),
      // 宿主停靠容器 = 条往上第一个有宽度的祖先(中间有两层零尺寸包装)。
      hostLeft: (() => { let node = dock.parentElement; while (node !== null && node.getBoundingClientRect().width === 0) node = node.parentElement; return node === null ? null : Math.round(node.getBoundingClientRect().left) })(),
      hostRight: (() => { let node = dock.parentElement; while (node !== null && node.getBoundingClientRect().width === 0) node = node.parentElement; return node === null ? null : Math.round(node.getBoundingClientRect().right) })(),
      innerWidth: window.innerWidth,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      scrollable: scroll === null ? null : scroll.scrollWidth > scroll.clientWidth,
      arrows: [...dock.querySelectorAll('[data-eterna-panel="chips-arrow"]')].map(a => a.getAttribute('data-direction')),
      bodyLuma: Math.round(0.2126 * (body[0] ?? 255) + 0.7152 * (body[1] ?? 255) + 0.0722 * (body[2] ?? 255)),
    }
  })
  if (!facts.ok) { check(`${label} 条已挂载`, false, facts.reason); return }
  check(`${label} 条已挂载`, true)
  check(`${label} 渲染 5 条且三态齐备`, facts.kinds.length === 5 && ['prompt', 'skill', 'combo'].every(kind => facts.kinds.includes(kind)), facts.kinds.join(','))
  check(`${label} 条在视口内`, facts.dockLeft >= 0 && facts.dockRight <= facts.innerWidth + 1, `${facts.dockLeft}–${facts.dockRight} / ${facts.innerWidth}`)
  check(`${label} 视口真值`, facts.innerWidth === viewport.width, `innerWidth=${facts.innerWidth}`)
  check(`${label} 页面无横向溢出`, facts.overflowX === 0, `overflowX=${facts.overflowX}`)
  // 条的宽度公式与居中方式与上游同席位的停靠面板逐字一致(TodoPanel.module.css),
  // 不变量 = 在宿主停靠容器内左右对称内缩;输入卡自身内距不对称,不能当参照物。
  const insetLeft = facts.hostLeft === null ? null : facts.dockLeft - facts.hostLeft
  const insetRight = facts.hostRight === null ? null : facts.hostRight - facts.dockRight
  check(`${label} 条在宿主停靠容器内左右对称`, insetLeft !== null && insetRight !== null && Math.abs(insetLeft - insetRight) <= 1, `inset ${insetLeft}/${insetRight}`)
  check(`${label} 滚动箭头与溢出一致`, facts.scrollable === null || (facts.scrollable ? facts.arrows.length >= 1 : facts.arrows.length === 0), `scrollable=${facts.scrollable} arrows=${facts.arrows.join(',') || '无'}`)
  return facts
}

let releaseAssetSha = ''
for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    const label = `${theme} ${viewport.name}`
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.emulateMedia({ colorScheme: theme })
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-eterna-panel="chips"]', { timeout: 20_000 })
    await closeReleaseNotes()
    await waitForDock()
    const facts = await audit(label, viewport)
    if (facts !== undefined) {
      // 主题真值:深色底色亮度必须明显低于浅色(仿真未生效时直接红,不产出错主题截图)。
      check(`${label} 主题生效`, theme === 'dark' ? facts.bodyLuma < 80 : facts.bodyLuma > 200, `bodyLuma=${facts.bodyLuma}`)
    }
    const file = join(OUT, `${theme}-${viewport.name}.png`)
    await page.screenshot({ path: file, type: 'png' })
    console.log(`      → ${file.replace(ROOT, '')}`)
    // 发布素材:浅色 1440×900(与验收同一渲染),webp 原生编码。
    if (RELEASE_ASSET !== undefined && theme === 'light' && viewport.name === '1440') {
      mkdirSync(dirname(RELEASE_ASSET), { recursive: true })
      await page.screenshot({ path: RELEASE_ASSET, type: 'webp', quality: 90 })
      const bytes = statSync(RELEASE_ASSET).size
      releaseAssetSha = createHash('sha256').update(await (await import('node:fs/promises')).readFile(RELEASE_ASSET)).digest('hex')
      check('发布素材 ≤600KB', bytes <= 600 * 1024, `${(bytes / 1024).toFixed(1)}KB`)
      console.log(`      release asset: ${RELEASE_ASSET.replace(ROOT, '')} sha256=${releaseAssetSha}`)
    }
  }
}

await browser.close()

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 断言通过${failed.length === 0 ? '' : `;失败 ${failed.length} 项`}`)
process.exit(failed.length === 0 ? 0 : 1)
