#!/usr/bin/env node
/**
 * App 下载面端到端验证（56 号 §11.2）。
 *
 * 验证六件事：
 *   1. 未登录访问 view → 401（不是 404；404 说明路由没接上）
 *   2. 未登录访问 download → 401
 *   3. 登录后 view 返回的版本/体积/指纹与 releases/app.json 一致
 *   4. 登录后下载 apk → 200 + 正确 content-type + content-length + 字节 sha256 一致
 *   5. 登录后下载 ipa → 同上
 *   6. 路径穿越与未登记文件名 → 400/404（不发字节）
 *
 * 用法：
 *   node scripts/verify-mobile-app-download.mjs --base=http://127.0.0.1:3238 --account=admin --password=...
 *
 * 不做：改部署、碰 eterna-agent。base 必须显式给（与仓库纪律一致：审计脚本默认
 * 指向生产，本地必须 --base）。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const BASE = arg('base')
if (BASE === undefined) {
  console.error('必须显式给 --base=（本脚本不默认指向生产）')
  process.exit(2)
}
const ACCOUNT = arg('account', 'admin')
// 凭据不进 argv：优先 --password-env=变量名 从环境读取；--password= 仅保留旧用法兼容。
const PASSWORD_ENV = arg('password-env')
const PASSWORD = PASSWORD_ENV === undefined ? arg('password') : process.env[PASSWORD_ENV]
if (PASSWORD === undefined || PASSWORD === '') {
  console.error('需要 --password-env=变量名（或 --password=，不推荐：凭据会进 argv）')
  process.exit(2)
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'releases/app.json'), 'utf8')).release
const APP_DIR = join(ROOT, 'releases/app')

const results = []
const expect = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** 地址脱敏：登录桥 URL 携带短时 launch token，绝不写日志。 */
function safeUrl(raw) {
  try {
    const u = new URL(raw, BASE)
    return u.searchParams.has('token') ? `${u.origin}${u.pathname}?<redacted>` : `${u.origin}${u.pathname}${u.search}`
  } catch {
    return '<bad-url>'
  }
}

/** 极简 cookie jar：按名保存，支持产品 cookie 与 rc.2 官方桥接 cookie 并存。 */
class CookieJar {
  constructor() { this.store = new Map() }
  update(setCookies) {
    for (const line of setCookies ?? []) {
      const pair = line.split(';')[0]
      const eq = pair.indexOf('=')
      if (eq > 0) this.store.set(pair.slice(0, eq), pair.slice(eq + 1))
    }
  }
  hasPrefix(prefix) {
    return [...this.store.keys()].some(name => name.startsWith(prefix))
  }
  header() {
    return [...this.store.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  }
}

/**
 * rc.2 登录桥（A.4-4 G4）：
 *   1. POST /login（表单）→ 302 + 产品 eterna_session，Location 指向官方 launch-token URL；
 *   2. GET 该 ?token= 地址（manual）→ 303 ./ + 官方 dsh-auth-* cookie；
 *   3. 两个 cookie 合并送受保护面；全程不绕过官方认证、不打印 token/cookie 值。
 */
async function login() {
  const body = new URLSearchParams({ account: ACCOUNT, password: PASSWORD })
  const response = await fetch(`${BASE}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  })
  const jar = new CookieJar()
  jar.update(response.headers.getSetCookie?.())
  const location = response.headers.get('location')
  const productCookie = jar.hasPrefix('eterna_session')
  let bridgeStatus = null
  let bridgeLocation = null
  let officialCookie = false
  if (response.status === 302 && location !== null) {
    const bridgeUrl = new URL(location, BASE)
    const bridge = await fetch(bridgeUrl, { redirect: 'manual' })
    bridgeStatus = bridge.status
    const next = bridge.headers.get('location')
    bridgeLocation = next === null ? null : safeUrl(next)
    jar.update(bridge.headers.getSetCookie?.())
    officialCookie = jar.hasPrefix('dsh-auth-')
  }
  return {
    status: response.status,
    location: location === null ? null : safeUrl(location),
    productCookie,
    bridgeStatus,
    bridgeLocation,
    officialCookie,
    jar,
  }
}

async function main() {
  // 1/2 未登录
  const anonView = await fetch(`${BASE}/access/api/mobile-app/view`)
  expect('未登录 view 被拒', anonView.status === 401, `HTTP ${anonView.status}`)

  const anonDl = await fetch(`${BASE}/access/api/mobile-app/download/${encodeURIComponent(manifest.android.file)}`)
  expect('未登录 download 被拒', anonDl.status === 401, `HTTP ${anonDl.status}`)

  // 登录（产品 cookie + 官方桥接 cookie）
  const session = await login()
  expect('登录成功（产品 cookie）', session.productCookie, `HTTP ${session.status}, location=${session.location}`)
  expect('登录桥兑换 launch token', session.bridgeStatus === 303, `HTTP ${session.bridgeStatus}, location=${session.bridgeLocation}`)
  expect('官方桥接 cookie 已获得', session.officialCookie, session.officialCookie ? 'dsh-auth-* 存在' : '缺少 dsh-auth-*')
  if (!session.productCookie || !session.officialCookie) { finish(); return }
  const cookie = session.jar.header()
  const homeRes = await fetch(`${BASE}/`, { headers: { cookie }, redirect: 'manual' })
  expect('双 cookie 可进首页', homeRes.status === 200, `HTTP ${homeRes.status}`)

  // 3 view
  const viewRes = await fetch(`${BASE}/access/api/mobile-app/view`, { headers: { cookie } })
  const view = viewRes.status === 200 ? await viewRes.json() : null
  expect('登录后 view 200', viewRes.status === 200, `HTTP ${viewRes.status}`)
  expect('view 版本号与真源一致', view?.versionName === manifest.versionName, `${view?.versionName} vs ${manifest.versionName}`)
  expect('view 体积与真源一致', view?.android?.size === manifest.android.size, `${view?.android?.size} vs ${manifest.android.size}`)
  expect('view 指纹与真源一致', view?.android?.sha256 === manifest.android.sha256, 'sha256 比对')

  // 4/5 下载两个包
  for (const [platform, entry] of [['android', manifest.android], ['ios', manifest.ios]]) {
    if (entry?.file == null) {
      expect(`${platform} 未登记（跳过下载校验）`, true, '尚无该平台包')
      continue
    }
    const url = `${BASE}/access/api/mobile-app/download/${encodeURIComponent(entry.file)}`
    const res = await fetch(url, { headers: { cookie } })
    const bytes = Buffer.from(await res.arrayBuffer())
    const sha = createHash('sha256').update(bytes).digest('hex')
    const localSha = createHash('sha256').update(readFileSync(join(APP_DIR, entry.file))).digest('hex')
    expect(`${platform} 下载 200`, res.status === 200, `HTTP ${res.status}`)
    expect(`${platform} content-type`, res.headers.get('content-type') === entry.contentType, `${res.headers.get('content-type')} vs ${entry.contentType}`)
    expect(`${platform} content-length 一致`, res.headers.get('content-length') === String(entry.size), `${res.headers.get('content-length')} vs ${entry.size}`)
    expect(`${platform} 字节指纹一致`, sha === localSha && sha === entry.sha256, `${sha.slice(0, 12)} vs ${localSha.slice(0, 12)}`)
    expect(`${platform} 有 content-disposition`, (res.headers.get('content-disposition') ?? '').includes('attachment'), res.headers.get('content-disposition') ?? '(无)')
  }

  // 6 白名单与穿越
  const traversal = await fetch(`${BASE}/access/api/mobile-app/download/..%2F..%2Fpackage.json`, { headers: { cookie } })
  expect('路径穿越被拒', traversal.status === 400 || traversal.status === 404, `HTTP ${traversal.status}`)

  const unknown = await fetch(`${BASE}/access/api/mobile-app/download/not-registered.apk`, { headers: { cookie } })
  expect('未登记文件名被拒', unknown.status === 404, `HTTP ${unknown.status}`)

  const separator = await fetch(`${BASE}/access/api/mobile-app/download/a%2Fb.apk`, { headers: { cookie } })
  expect('含分隔符被拒', separator.status === 400 || separator.status === 404, `HTTP ${separator.status}`)

  finish()
}

function finish() {
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
