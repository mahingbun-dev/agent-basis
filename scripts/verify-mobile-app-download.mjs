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
const PASSWORD = arg('password')
if (PASSWORD === undefined) {
  console.error('需要 --password=')
  process.exit(2)
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'releases/app.json'), 'utf8')).release
const APP_DIR = join(ROOT, 'releases/app')

const results = []
const expect = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** 极简 cookie jar：登录拿 dsh 会话 cookie。 */
async function login() {
  const body = new URLSearchParams({ account: ACCOUNT, password: PASSWORD })
  const response = await fetch(`${BASE}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  })
  const cookies = (response.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).filter(c => c !== '')
  return { status: response.status, cookies, location: response.headers.get('location') }
}

const cookieHeader = (cookies) => cookies.join('; ')

async function main() {
  // 1/2 未登录
  const anonView = await fetch(`${BASE}/access/api/mobile-app/view`)
  expect('未登录 view 被拒', anonView.status === 401, `HTTP ${anonView.status}`)

  const anonDl = await fetch(`${BASE}/access/api/mobile-app/download/${encodeURIComponent(manifest.android.file)}`)
  expect('未登录 download 被拒', anonDl.status === 401, `HTTP ${anonDl.status}`)

  // 登录
  const session = await login()
  expect('登录成功', session.cookies.length > 0, `HTTP ${session.status}, cookies=${session.cookies.length}`)
  if (session.cookies.length === 0) { finish(); return }
  const cookie = cookieHeader(session.cookies)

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
