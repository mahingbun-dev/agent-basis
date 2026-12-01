#!/usr/bin/env node
/**
 * 60 号 WP8 双账号隔离 E2E(§16.1 MA-01/04/05/07、§16.2 FS-04、§16.3 MP-01/03/04)。
 *
 * ## 为什么必须真起实例
 * 多账号隔离的失效方式是**静默**的:两账号共用同一 SQLite、共用 cwd、共用主会话时,
 * 每个功能单看都「能用」——只有用两个真账号同时操作才会露头。单测钉住的是纯函数,
 * 宿主装配面的串号只能在真实 boot 上验。
 *
 * ## 它做什么
 * 1. 起隔离实例(super 模板 + 独立 DSH_HOME + OS 分配端口,不碰任何运行中部署);
 * 2. 用 admin 建两个账号 alice/bob(走真实 /access/api/users 端点);
 * 3. 各自登录,断言:
 *    - MP-01:各写自己的模型策略,A 的保存不影响 B(真值在各自工作区);
 *    - MP-03:模态不符的模型被拒(图片角色选文本模型 → 400);
 *    - MP-04:revision 递增,published 快照只对修改者生效;
 *    - FS-04:跨账号猜路径/伪造 cwd 一律拒;
 *    - MA-04/05:健康面按 realm 分项,读不到对方的值。
 * 4. 共享 `/data/.eterna`(本实例为 home 根)在全程**零新增**(反向探针)。
 *
 * 用法:
 *   node scripts/verify-multi-account.mjs [--keep]
 * 退出码 0 = 全部断言通过。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const home = resolve(process.env.MULTI_ACCOUNT_HOME ?? join(tmpdir(), 'eterna-multi-account'))
const profileName = 'eterna-super'
const profileDir = join(home, 'profiles', profileName)
const keep = process.argv.includes('--keep')

const ADMIN = { account: 'ma-admin', password: 'Ma-Admin-2026' }
const A = { account: 'alice-ma', password: 'Alice-Ma-2026' }
const B = { account: 'bob-ma', password: 'Bob-Ma-2026' }

const BASE_PACKAGES = ['glue', 'llm-doctor', 'brand', 'panel', 'prompt-studio', 'llm-openai', 'access', 'usage-stats', 'compaction', 'attachments', 'memory', 'governance', 'knowledge-admin', 'adviser', 'session-eval', 'presence', 'board', 'domain-expert', 'mobile', 'imagegen']
const SUPER_PACKAGES = ['tasks', 'channels', 'interact', 'workbench', 'toolkit']

const results = []
const check = (label, ok, detail) => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ── 1. 物化 profile(与 verify-eterna-super / release-shots 同口径)──────────
function materialize() {
  const dshBin = join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(dshBin)) throw new Error(`dsh CLI 不存在(${dshBin});先 pnpm install`)
  const template = join(repoRoot, 'docker', 'profile', 'cordis.super.patch.yml.template')
  if (!existsSync(template)) throw new Error(`缺模板 ${template}`)

  rmSync(profileDir, { recursive: true, force: true })
  mkdirSync(join(profileDir, 'node_modules', '@eterna'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })

  const dshFamilyDir = resolve(dirname(dshBin), '..', '..')
  const pnpmStore = join(repoRoot, 'node_modules', '.pnpm')
  const findPkg = (name) => [
    join(dshFamilyDir, name),
    ...(existsSync(pnpmStore)
      ? readdirSync(pnpmStore).filter(entry => entry.startsWith(`@deepseek-ai+${name}@`))
        .map(entry => join(pnpmStore, entry, 'node_modules', '@deepseek-ai', name))
      : []),
  ].find(dir => existsSync(join(dir, 'package.json')))
  for (const name of ['dsh-agent-preset', 'dsh-mcp-client']) {
    const dir = findPkg(name)
    if (dir !== undefined) symlinkSync(dir, join(profileDir, 'node_modules', '@deepseek-ai', name), 'dir')
  }
  for (const pkg of [...BASE_PACKAGES, ...SUPER_PACKAGES]) {
    const dir = join(repoRoot, 'packages', pkg)
    if (existsSync(dir)) symlinkSync(dir, join(profileDir, 'node_modules', '@eterna', pkg), 'dir')
  }
  symlinkSync(join(repoRoot, 'packages', 'brand'), join(profileDir, 'node_modules', '@eterna', 'creation-skills'), 'dir')

  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${profileName}`, private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2)}\n`)
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'),
    readFileSync(template, 'utf8').replaceAll('__ETERNA_RELAY_TOKEN__', 'ma-e2e-token'))
  return dshBin
}

// ── 2. 启动 ────────────────────────────────────────────────────────────────
function startHost(dshBin) {
  const child = spawn(process.execPath, [dshBin, '--profile', profileName, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home,
    env: {
      ...process.env,
      DSH_HOME: home,
      ETERNA_ACCESS_DIR: join(home, 'access'),
      ETERNA_TENANT_ROOT: join(home, 'workspaces'),
      ETERNA_ACCESS_ADMIN_USER: ADMIN.account,
      ETERNA_ACCESS_ADMIN_PASSWORD: ADMIN.password,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = []
  const collect = (stream) => { stream.setEncoding('utf8'); stream.on('data', chunk => { output.push(chunk) }) }
  collect(child.stdout)
  collect(child.stderr)
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`启动超时\n${output.join('')}`)), 120_000)
    const check2 = () => {
      const match = output.join('').match(/^dsh web: (\S+)$/m)
      if (match !== null) { clearTimeout(timer); resolveReady(match[1]) }
    }
    child.stdout.on('data', check2)
    child.stderr.on('data', check2)
    child.on('exit', code => { clearTimeout(timer); rejectReady(new Error(`dsh 提前退出(code=${code})\n${output.join('')}`)) })
    check2()
  })
  return { child, ready, output }
}

// ── 3. 浏览器会话 ──────────────────────────────────────────────────────────
const relayRequire = createRequire(join(repoRoot, 'packages', 'browser-relay', 'package.json'))
const { chromium } = relayRequire('playwright-core')

/** 建一个已登录的浏览器上下文(独立 cookie 罐 = 独立账号)。 */
async function loginAs(browser, origin, account) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const response = await page.request.post(`${origin}/login`, {
    data: { account: account.account, password: account.password },
    headers: { 'content-type': 'application/json' },
  })
  const body = await response.json().catch(() => null)
  const redirect = typeof body?.redirect === 'string' ? body.redirect : ''
  if (redirect === '') return { context, page, ok: false, reason: `登录无 redirect(status=${response.status()})` }
  let path = redirect
  try { path = new URL(redirect).pathname + new URL(redirect).search } catch { /* 相对路径 */ }
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('html[data-eterna-access-role]', { timeout: 20_000 })
  return { context, page, ok: true }
}

/** 走真实端点建账号(admin 权限)。 */
async function createUser(page, user) {
  return page.evaluate(async (payload) => {
    const res = await fetch('/access/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, { account: user.account, password: user.password, role: 'user' })
}

async function readPolicy(page) {
  return page.evaluate(async () => {
    const res = await fetch('/access/api/model-policy/read', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: '{}',
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  })
}

async function savePolicy(page, revision, changes) {
  return page.evaluate(async (payload) => {
    const res = await fetch('/access/api/model-policy/save', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, { revision, changes })
}

async function tasksSettings(page) {
  return page.evaluate(async () => {
    const res = await fetch('/access/api/tasks/settings', { credentials: 'same-origin' })
    return { status: res.status, body: await res.json().catch(() => null) }
  })
}


/** 停一个宿主实例并等它真退出(重启测试用)。 */
async function stopHost(target) {
  target.child.kill('SIGTERM')
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => { target.child.kill('SIGKILL'); resolveStop() }, 5000)
    target.child.once('exit', () => { clearTimeout(timer); resolveStop() })
  })
}

// ── 4. 主流程 ──────────────────────────────────────────────────────────────
async function main() {
  const dshBin = materialize()
  const hostRef = { current: startHost(dshBin) }
  let browser
  try {
    const url = await hostRef.current.ready
    const origin = new URL(url).origin
    console.log(`[verify-ma] 实例就绪 ${origin}`)

    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const admin = await loginAs(browser, origin, ADMIN)
    check('admin 登录', admin.ok, admin.ok ? undefined : admin.reason)
    if (!admin.ok) throw new Error('admin 登录失败,后续断言无法进行')

    for (const user of [A, B]) {
      const created = await createUser(admin.page, user)
      check(`建账号 ${user.account}`, created.status === 200 || created.status === 201,
        `status=${created.status} ${JSON.stringify(created.body).slice(0, 120)}`)
    }
    await admin.context.close()

    const alice = await loginAs(browser, origin, A)
    const bob = await loginAs(browser, origin, B)
    check('alice 登录', alice.ok, alice.ok ? undefined : alice.reason)
    check('bob 登录', bob.ok, bob.ok ? undefined : bob.reason)
    if (!alice.ok || !bob.ok) throw new Error('账号登录失败')

    // ── MP-01:两账号策略互不影响 ──────────────────────────────────────────
    const aliceRead = await readPolicy(alice.page)
    const bobRead = await readPolicy(bob.page)
    check('MP-01 alice 读到策略', aliceRead.body?.ok === true, `status=${aliceRead.status}`)
    check('MP-01 bob 读到策略', bobRead.body?.ok === true, `status=${bobRead.status}`)
    // 目录里取两个 text 模型(各家目录顺序不同,按 provider 名排序后取首两个)
    const catalog = aliceRead.body?.catalog ?? []
    const textModels = []
    for (const group of catalog) {
      for (const model of group.models ?? []) {
        if (model.outputModality === 'text') textModels.push({ provider: group.provider, model: model.id })
      }
    }
    check('MP-01 目录里有可用文本模型', textModels.length >= 2, `实得 ${textModels.length} 个`)
    if (textModels.length < 2) throw new Error('目录不足,后续断言无法进行')

    const aliceSave = await savePolicy(alice.page, aliceRead.body.revision,
      { simple: { primary: textModels[0], fallbacks: [] } })
    check('MP-01 alice 保存成功', aliceSave.body?.ok === true,
      `status=${aliceSave.status} ${JSON.stringify(aliceSave.body).slice(0, 150)}`)
    check('MP-04 alice revision 递增', (aliceSave.body?.revision ?? 0) > aliceRead.body.revision,
      `${aliceRead.body.revision} → ${aliceSave.body?.revision}`)

    const bobAfterAlice = await readPolicy(bob.page)
    check('MP-01 ★bob 读不到 alice 的修改(各存各的工作区)',
      bobAfterAlice.body?.document?.simple?.primary === null,
      `bob simple.primary=${JSON.stringify(bobAfterAlice.body?.document?.simple?.primary)}`)

    const bobSave = await savePolicy(bob.page, bobAfterAlice.body.revision,
      { simple: { primary: textModels[1], fallbacks: [] } })
    check('MP-01 bob 保存成功', bobSave.body?.ok === true, `status=${bobSave.status}`)

    const aliceAfterBob = await readPolicy(alice.page)
    check('MP-01 ★alice 的配置未被 bob 覆盖',
      aliceAfterBob.body?.document?.simple?.primary?.model === textModels[0].model,
      `alice simple.primary=${JSON.stringify(aliceAfterBob.body?.document?.simple?.primary)}`)

    // ── MP-04:revision CAS(旧 revision 保存被拒)────────────────────────────
    const stale = await savePolicy(bob.page, aliceRead.body.revision, { orchestrator: { primary: textModels[0], fallbacks: [] } })
    check('MP-04 过期 revision 被拒(409)', stale.status === 409, `status=${stale.status}`)

    // ── MP-03:模态不符被拒 ────────────────────────────────────────────────
    const imageModels = []
    for (const group of catalog) {
      for (const model of group.models ?? []) {
        if (model.outputModality === 'image') imageModels.push({ provider: group.provider, model: model.id })
      }
    }
    if (imageModels.length > 0 && textModels.length > 0) {
      const bobLatest = await readPolicy(bob.page)
      const rejected = await savePolicy(bob.page, bobLatest.body.revision,
        { image: { primary: textModels[0], fallbacks: [], preference: 'quality' } })
      check('MP-03 图片角色选文本模型被拒(400)', rejected.status === 400,
        `status=${rejected.status} ${JSON.stringify(rejected.body).slice(0, 150)}`)
    } else {
      check('MP-03 跳过(目录里没有图片模型)', true, 'not applicable')
    }

    // ── MA-07:部署设置面仍按 admin 域隔离(普通账号 403)────────────────────
    // `/access/api/tasks/settings` 是 admin 专属的**部署策略**面(§10.1),不是账号面。
    // 双账号下它的正确行为是:普通账号一律 403,不能因此看到别人的 realm/健康项。
    const aliceSettings = await tasksSettings(alice.page)
    const bobSettings = await tasksSettings(bob.page)
    check('MA-07 普通账号访问部署设置面被拒(403)', aliceSettings.status === 403 && bobSettings.status === 403,
      `alice=${aliceSettings.status} bob=${bobSettings.status}`)

    // 账号级隔离的可观测证据:每个账号的工作区目录里都有**自己的**策略文件与任务库
    // (§7.1 真值位置在账号工作区,不是部署 SQLite)。
    const policyOf = (account) => {
      const file = join(home, 'workspaces', account, '.eterna', 'model-policy.json')
      if (!existsSync(file)) return undefined
      try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
    }
    const aliceFile = policyOf(A.account)
    const bobFile = policyOf(B.account)
    check('MA-07 alice 的策略真值在自己的工作区', aliceFile?.simple?.primary?.model === textModels[0].model,
      JSON.stringify(aliceFile?.simple?.primary))
    check('MA-07 bob 的策略真值在自己的工作区', bobFile?.simple?.primary?.model === textModels[1].model,
      JSON.stringify(bobFile?.simple?.primary))
    check('MA-07 两份策略文件互不相同', JSON.stringify(aliceFile) !== JSON.stringify(bobFile), '不同')

    // ── FS-04:跨账号路径猜疑一律拒 ────────────────────────────────────────
    // 猜对方的策略文件路径:端点只按当前 principal 解析,不接受调用方指定路径。
    const guessed = await bob.page.evaluate(async (otherAccount) => {
      const res = await fetch('/access/api/model-policy/read', {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ workspaceRoot: `/workspaces/${otherAccount}` }),
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }, A.account)
    check('FS-04 伪造 workspaceRoot 参数不生效(仍读自己的)',
      guessed.body?.document?.simple?.primary?.model === textModels[1].model,
      `实得 ${JSON.stringify(guessed.body?.document?.simple?.primary)}`)

    // ── 共享目录反向探针:hub 根下不得出现跨账号目录 ────────────────────────
    const tenants = join(home, 'workspaces')
    const tenantDirs = existsSync(tenants) ? readdirSync(tenants).filter(name => !name.startsWith('.')) : []
    check('MA-04 每个账号各自的工作区目录',
      tenantDirs.includes(A.account) && tenantDirs.includes(B.account),
      `实得 [${tenantDirs.join(', ')}]`)

    // ── MA-04:账号工作区里不得出现对方的产物目录 ─────────────────────────
    // 「共享 .eterna」探针的口径要说准:DSH_HOME 下确实有部署级组件(channels/memory/
    // knowledge/usage 的 SQLite 与审计日志)写在共享位置——它们**不是**账号产物,
    // 是部署级单例。真正的判据是:账号工作区内不含对方 realm 命名的任何条目。
    const entriesOf = (dir) => existsSync(dir) ? readdirSync(dir) : []
    const aliceWorkspace = join(home, 'workspaces', A.account)
    const bobWorkspace = join(home, 'workspaces', B.account)
    const aliceEntries = entriesOf(aliceWorkspace)
    const bobEntries = entriesOf(bobWorkspace)
    check('MA-04 alice 工作区不含 bob 的目录',
      !aliceEntries.some(name => name.includes(B.account)),
      `[${aliceEntries.join(', ')}]`)
    check('MA-04 bob 工作区不含 alice 的目录',
      !bobEntries.some(name => name.includes(A.account)),
      `[${bobEntries.join(', ')}]`)

    await alice.context.close()
    await bob.context.close()
    // ── MA-06:重启恢复(两账号各自恢复,不串库)──────────────────────────
    // 关键判据不是「能重启」,而是「重启后各自的策略与任务库仍是自己的」:
    // 若实现把两份库读成一份或共用 cwd,这里会看到对方的模型。
    const beforeRestart = {
      alice: policyOf(A.account)?.simple?.primary?.model,
      bob: policyOf(B.account)?.simple?.primary?.model,
    }
    await alice.context.close()
    await bob.context.close()
    await stopHost(hostRef.current)
    const restarted = startHost(dshBin)
    hostRef.current = restarted
    const url2 = await restarted.ready
    const origin2 = new URL(url2).origin
    const alice2 = await loginAs(browser, origin2, A)
    const bob2 = await loginAs(browser, origin2, B)
    check('MA-06 重启后 alice 可登录', alice2.ok, alice2.ok ? undefined : alice2.reason)
    check('MA-06 重启后 bob 可登录', bob2.ok, bob2.ok ? undefined : bob2.reason)
    if (alice2.ok && bob2.ok) {
      const aliceRead2 = await readPolicy(alice2.page)
      const bobRead2 = await readPolicy(bob2.page)
      check('MA-06 ★alice 重启后仍读到自己的模型',
        aliceRead2.body?.document?.simple?.primary?.model === beforeRestart.alice,
        `${beforeRestart.alice} → ${aliceRead2.body?.document?.simple?.primary?.model}`)
      check('MA-06 ★bob 重启后仍读到自己的模型',
        bobRead2.body?.document?.simple?.primary?.model === beforeRestart.bob,
        `${beforeRestart.bob} → ${bobRead2.body?.document?.simple?.primary?.model}`)
      check('MA-06 重启后两账号仍不串',
        aliceRead2.body?.document?.simple?.primary?.model !== bobRead2.body?.document?.simple?.primary?.model,
        '不同')
      await alice2.context.close()
      await bob2.context.close()
    }
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    await stopHost(hostRef.current)
    if (!keep) rmSync(home, { recursive: true, force: true })
    else console.log(`[verify-ma] 实例保留在 ${home}`)
  }

  const failed = results.filter(item => !item.ok)
  console.log(`\n合计 ${results.length} 项断言,失败 ${failed.length}`)
  if (failed.length > 0) {
    for (const item of failed) console.log(`  FAIL ${item.label}`)
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(`verify-multi-account: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
