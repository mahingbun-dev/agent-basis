#!/usr/bin/env node
/**
 * App 安装包发布(56 号 §11.2)。
 *
 * 把 Gradle / Xcode 的构建产物收进 `releases/app/` 并回写 `releases/app.json`——
 * 那是下载页与下载路由的唯一真源。发新版只改这里，页面代码不动。
 *
 * 用法:
 *   node scripts/publish-mobile-app.mjs --notes="首个内测版"
 *   node scripts/publish-mobile-app.mjs --version-name=1.1 --version-code=2
 *   node scripts/publish-mobile-app.mjs --android-only   # iOS 还没构建时
 *
 * 做四件事:
 *   1. 从固定产物路径取包（Android: apps/mobile/android/.../app-release.apk；
 *      iOS: apps/mobile/build/ipa/<slug>-<ver>-unsigned.ipa），复制进 releases/app/
 *      并按版本命名。旧版本文件保留，供回滚下载。
 *   2. 实算 size 与 sha256（不信任任何外部输入）。
 *   3. 重写 app.json。版本号默认从 android/app/build.gradle 读（那里是构建真源），
 *      --version-name/--version-code 可覆盖。
 *   4. **发错包闸门**：解出 apk 内嵌的 assets/capacitor.config.json，断言
 *      server.url 是 https 且非联调地址。这是唯一能挡住「把 10.0.2.2 的联调包
 *      发出去」的检查——两者的差别只有一行 json，肉眼与文件大小都看不出来。
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OUT_DIR = join(ROOT, 'releases/app')
const MANIFEST = join(ROOT, 'releases/app.json')

const SLUG = 'henling'
const GRADLE = join(ROOT, 'apps/mobile/android/app/build.gradle')
const APK_SRC = join(ROOT, 'apps/mobile/android/app/build/outputs/apk/release/app-release.apk')

const argv = process.argv.slice(2)
const flag = (name) => {
  const hit = argv.find(a => a.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}
const ANDROID_ONLY = argv.includes('--android-only')
const notesArg = flag('notes')

/** 从 build.gradle 读 versionName / versionCode——Android 构建的唯一真源。 */
function readGradleVersion() {
  const text = readFileSync(GRADLE, 'utf8')
  const name = /versionName\s+["']([^"']+)["']/u.exec(text)?.[1]
  const code = /\bversionCode\s+(\d+)/u.exec(text)?.[1]
  if (name === undefined || code === undefined) {
    throw new Error(`无法从 ${GRADLE} 读出 versionName/versionCode`)
  }
  return { versionName: name, versionCode: Number(code) }
}

/** 读产品版本（仓库根 VERSION），只作为「适配哪个产品版本」的记录。 */
function readProductVersion() {
  try {
    return readFileSync(join(ROOT, 'VERSION'), 'utf8').trim()
  } catch {
    return undefined
  }
}

/**
 * 发错包闸门：apk 内嵌的 server.url 必须是生产 https。
 * 与 apps/mobile/scripts/check-config.mjs --release 同款判定，这里再断言一次是因为
 * 构建期与发布期是两次独立动作，中间可能有人手工替换了 apk。
 */
function assertReleaseApk(apkPath) {
  let raw
  try {
    raw = execFileSync('unzip', ['-p', apkPath, 'assets/capacitor.config.json'], { encoding: 'utf8' })
  } catch {
    throw new Error(`${apkPath} 里没有 assets/capacitor.config.json——不是 Capacitor 包？`)
  }
  let config
  try {
    config = JSON.parse(raw)
  } catch {
    throw new Error(`${apkPath} 内嵌配置不是合法 JSON`)
  }
  const url = config?.server?.url
  if (typeof url !== 'string' || url === '') {
    throw new Error(`${apkPath} 未设置 server.url——装上去是白屏`)
  }
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') {
    throw new Error(`${apkPath} 的 server.url 不是 https（${url}）——构建时漏了 --release 档校验`)
  }
  const host = parsed.hostname
  const devOnly = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
    || host === '10.0.2.2' || host === '10.0.3.2' || /\.local$/u.test(host)
  if (devOnly) {
    throw new Error(`${apkPath} 指向联调地址 ${host}——这是模拟器专用包，绝不能发布`)
  }
  return url
}

function assertIpa(ipaPath) {
  const listing = execFileSync('unzip', ['-l', ipaPath], { encoding: 'utf8' })
  if (!listing.includes('Payload/App.app/App')) {
    throw new Error(`${ipaPath} 缺 Payload/App.app/App——不是合法 ipa`)
  }
}

function digest(file) {
  const bytes = readFileSync(file)
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

// ── 版本号 ─────────────────────────────────────────────────────────────────
const gradle = readGradleVersion()
const versionName = flag('version-name') ?? gradle.versionName
const versionCode = Number(flag('version-code') ?? gradle.versionCode)
if (!Number.isInteger(versionCode) || versionCode < 1) throw new Error('versionCode 必须是正整数')

const prev = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : undefined
const prevNotes = prev?.release?.notes ?? []
const notes = notesArg === undefined
  ? prevNotes
  : notesArg.split('|').map(s => s.trim()).filter(s => s !== '')
if (notes.length === 0) throw new Error('至少给一条更新说明（--notes="第一行|第二行"）')

mkdirSync(OUT_DIR, { recursive: true })

// ── Android ───────────────────────────────────────────────────────────────
if (!existsSync(APK_SRC)) {
  throw new Error(`找不到 ${APK_SRC}\n先跑：cd apps/mobile && npm run build:android:release`)
}
const serverUrl = assertReleaseApk(APK_SRC)
const apkName = `${SLUG}-${versionName}.apk`
const apkOut = join(OUT_DIR, apkName)
copyFileSync(APK_SRC, apkOut)
const apk = digest(apkOut)
console.log(`✓ Android  ${apkName}  ${apk.size} 字节  ${apk.sha256.slice(0, 16)}…  → ${serverUrl}`)

// ── iOS（可选；未构建就保留上一版的登记） ──────────────────────────────────
const ipaSrc = join(ROOT, 'apps/mobile/build/ipa', `${SLUG}-${versionName}-unsigned.ipa`)
let iosEntry
if (!ANDROID_ONLY && existsSync(ipaSrc)) {
  assertIpa(ipaSrc)
  const ipaName = `${SLUG}-${versionName}-unsigned.ipa`
  const ipaOut = join(OUT_DIR, ipaName)
  copyFileSync(ipaSrc, ipaOut)
  const ipa = digest(ipaOut)
  iosEntry = {
    file: ipaName,
    // 刻意不用 application/octet-stream:它在 mime-db 里 compressible:true,
    // 上游 webserver 的 gzip 中间件会把 content-length 删掉(实测 END-TO-END
    // 校验里 content-length 为 null),大文件下载就没法显示进度。
    // 这个类型不在 mime-db → 视为不可压,content-length 得以保留。
    contentType: 'application/x-itunes-ipa',
    size: ipa.size,
    sha256: ipa.sha256,
    signed: false,
    installNote: '未签名，需用 Sideloadly 或 AltStore 以你自己的 Apple ID 签名后安装，7 天到期需重签。',
  }
  console.log(`✓ iOS      ${ipaName}  ${ipa.size} 字节  ${ipa.sha256.slice(0, 16)}…`)
} else {
  if (!ANDROID_ONLY) console.log(`· iOS      跳过（未找到 ${ipaSrc}，先跑 npm run build:ios:ipa）`)
  iosEntry = prev?.release?.ios
  if (iosEntry === undefined) {
    iosEntry = { file: null, contentType: 'application/octet-stream', size: null, sha256: null, signed: false, installNote: '尚未构建。' }
  }
}

// ── 回写真源 ──────────────────────────────────────────────────────────────
const today = new Date().toISOString().slice(0, 10)
const productVersion = readProductVersion()
const manifest = {
  schema: 1,
  release: {
    versionName,
    versionCode,
    builtAt: today,
    ...(productVersion === undefined ? {} : { productVersion }),
    notes,
    android: {
      file: apkName,
      contentType: 'application/vnd.android.package-archive',
      size: apk.size,
      sha256: apk.sha256,
      signed: true,
      installNote: '直接安装。首次需在系统提示里允许「安装未知来源应用」。',
    },
    ios: iosEntry,
  },
}
writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`\n✓ ${MANIFEST}`)
console.log(`  版本 ${versionName} (build ${versionCode})  产物目录 ${OUT_DIR}`)
