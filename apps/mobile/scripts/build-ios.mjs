#!/usr/bin/env node
/**
 * iOS 构建入口(56 号 §10、§11.2)。
 *
 * 为什么不是一行 xcodebuild:本机 SwiftPM 下载 Capacitor 的两个 binaryTarget
 * 会永久挂起(详见 scripts/spm-mirror.mjs 的说明)。这里做四件事:
 *   1. 起一个只监听回环的工件镜像服务(内容寻址,checksum 仍由 SwiftPM 校验);
 *   2. 用 SWIFTPM_MIRROR_CONFIG 把仅那两个 releases 直链重定向过去;
 *   3. 跑 xcodebuild,结束(成功或失败)后关掉镜像服务;
 *   4. (--ipa)把 App.app 打进 Payload/ 生成 IPA。
 *
 * **两种目标形态**:
 *   - 模拟器(默认):`iphonesimulator` + Debug，产出 .app，只能跑模拟器。
 *   - 真机(--device):`iphoneos` + Release，**关闭全部签名**产出未签名 .app，
 *     再打成 `.ipa`。未签名的 ipa 装不进 iPhone（iOS 只运行有有效签名的 App），
 *     但可以被 Sideloadly / AltStore 用使用者自己的 Apple ID 重签后安装，
 *     免费账号 7 天有效。这是「没有开发者证书也能先给包体」的唯一路径。
 *
 * 环境变量:
 *   ETERNA_IOS_SDK         iphonesimulator | iphoneos（--device 等价于 iphoneos）
 *   ETERNA_IOS_CONFIG      xcodebuild 配置（缺省 Debug；--device 缺省 Release）
 *   ETERNA_IOS_DERIVED     派生数据目录（缺省 <本目录>/build）
 *   ETERNA_IOS_DEST        ipa 输出路径（缺省 <本目录>/build/ipa/<name>-<ver>-unsigned.ipa）
 *   ETERNA_APP_VERSION     MARKETING_VERSION 与 ipa 文件名（缺省读 releases/app.json）
 *   ETERNA_APP_BUILD       CURRENT_PROJECT_VERSION（缺省读 releases/app.json）
 *   ETERNA_APP_DISPLAY     包名片段（缺省 henling）
 */

import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname

const DEVICE = process.argv.includes('--device') || process.env.ETERNA_IOS_SDK === 'iphoneos'
const SDK = DEVICE ? 'iphoneos' : (process.env.ETERNA_IOS_SDK ?? 'iphonesimulator')
const CONFIG = process.env.ETERNA_IOS_CONFIG ?? (DEVICE ? 'Release' : 'Debug')
const DERIVED = process.env.ETERNA_IOS_DERIVED ?? join(ROOT, 'build')
const MAKE_IPA = DEVICE

/**
 * 读单一真源的版本号（releases/app.json）。缺文件或字段时用保守缺省，
 * 不让构建因「版本登记缺失」失败——但会在输出里明确告知用了什么值。
 */
function readReleaseMeta() {
  const fallback = { versionName: '1.0', versionCode: '1' }
  const manifest = join(ROOT, '../../releases/app.json')
  if (!existsSync(manifest)) return { ...fallback, source: '缺省(releases/app.json 不存在)' }
  try {
    const release = JSON.parse(readFileSync(manifest, 'utf8'))?.release
    if (release === undefined) return { ...fallback, source: '缺省(app.json 无 release 字段)' }
    return {
      versionName: String(release.versionName ?? fallback.versionName),
      versionCode: String(release.versionCode ?? fallback.versionCode),
      source: 'releases/app.json',
    }
  } catch (err) {
    return { ...fallback, source: `缺省(app.json 解析失败: ${String(err).slice(0, 60)})` }
  }
}

const meta = readReleaseMeta()
const VERSION = process.env.ETERNA_APP_VERSION ?? meta.versionName
const BUILD = process.env.ETERNA_APP_BUILD ?? meta.versionCode
const SLUG = process.env.ETERNA_APP_DISPLAY ?? 'henling'

// 1. 配置校验(与 Android 同一道闸:地址错了装到手机上就是白屏)
//    真机构建额外要求 --release 级别判定(禁明文、禁联调地址)。
const checkArgs = [join(ROOT, 'scripts/check-config.mjs')]
if (DEVICE) checkArgs.push('--release')
execFileSync(process.execPath, checkArgs, { stdio: 'inherit' })

// 2. 同步 web 资产与插件(生成 ios/App/App/public、CapApp-SPM/Package.swift)
execFileSync('npx', ['cap', 'sync', 'ios'], { cwd: ROOT, stdio: 'inherit' })

// 3. 起工件镜像
const mirror = spawn(process.execPath, [join(ROOT, 'scripts/spm-mirror.mjs'), 'serve'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
})
const mirrorsJson = join(process.env.HOME ?? '', '.eterna-spm-mirror', 'artifacts-8.6.3', 'mirrors.json')

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('工件镜像服务 30s 内未就绪')), 30_000)
  mirror.stdout.on('data', chunk => {
    const text = String(chunk)
    process.stdout.write(text)
    if (text.includes('已就绪')) {
      clearTimeout(timer)
      resolve()
    }
  })
  mirror.on('exit', code => {
    clearTimeout(timer)
    reject(new Error(`工件镜像服务提前退出(${code})`))
  })
})

const stop = () => { if (!mirror.killed) mirror.kill('SIGTERM') }

try {
  const args = [
    '-project', join(ROOT, 'ios/App/App.xcodeproj'),
    '-scheme', 'App',
    '-configuration', CONFIG,
    '-sdk', SDK,
    '-derivedDataPath', DERIVED,
    // 版本号注入:App 独立版本号（releases/app.json 是唯一真源），
    // versionCode 必须递增，否则 Android 无法覆盖安装。
    `MARKETING_VERSION=${VERSION}`,
    `CURRENT_PROJECT_VERSION=${BUILD}`,
  ]
  if (DEVICE) {
    // 真机未签名构建:四个开关全关。只关 ALLOWED 时 xcodebuild 仍会在
    // export/embed 阶段尝试找身份（`No signing certificate "iOS Development" found`）。
    args.push(
      'CODE_SIGNING_ALLOWED=NO',
      'CODE_SIGNING_REQUIRED=NO',
      'CODE_SIGN_IDENTITY=',
      'CODE_SIGNING_ENTITLEMENTS=',
      'CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO',
      'EXPANDED_CODE_SIGN_IDENTITY=',
    )
  } else {
    args.push('CODE_SIGNING_ALLOWED=NO')
  }
  args.push('build')

  console.log(`\nxcodebuild ${args.join(' ')}\n`)
  execFileSync('xcodebuild', args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, SWIFTPM_MIRROR_CONFIG: mirrorsJson },
  })
} finally {
  stop()
}

const appPath = join(DERIVED, 'Build/Products', `${CONFIG}-${SDK}`, 'App.app')
if (!existsSync(appPath)) {
  console.error(`\n✗ 构建产物不存在: ${appPath}`)
  process.exit(1)
}

console.log(`\n✓ ${appPath}`)

// 4. 打印关键构建事实,便于核对壳配置真的进去了
const info = join(appPath, 'Info.plist')
if (existsSync(info)) {
  const plist = (key) => {
    try {
      return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, info], { encoding: 'utf8' }).trim()
    } catch { return '(缺)' }
  }
  console.log(`  显示名 ${plist('CFBundleDisplayName')} / bundle ${plist('CFBundleIdentifier')}`)
  console.log(`  版本 ${plist('CFBundleShortVersionString')} (build ${plist('CFBundleVersion')})`)
  const configFile = join(appPath, 'capacitor.config.json')
  if (existsSync(configFile)) {
    const config = JSON.parse(readFileSync(configFile, 'utf8'))
    console.log(`  server.url ${config.server?.url ?? '(未设置)'}`)
  }
  // 真机构建必须产出 arm64 设备二进制；x86_64 说明 SDK 没切过去。
  if (DEVICE) {
    const bin = join(appPath, 'App')
    const arch = execFileSync('file', ['-b', bin], { encoding: 'utf8' }).trim()
    console.log(`  可执行文件 ${arch}`)
    if (!arch.includes('arm64')) {
      console.error('✗ 设备构建未产出 arm64 二进制，产物不可用')
      process.exit(1)
    }
    if (arch.includes('x86_64')) {
      console.error('✗ 设备构建混入了 x86_64（模拟器切片），产物不可用于真机')
      process.exit(1)
    }
  }
}

// 5. 打 IPA（Payload/App.app → zip）；IPA 本质是带固定目录结构的 zip
if (MAKE_IPA) {
  const ipaDir = join(DERIVED, 'ipa')
  const staging = join(ipaDir, 'Payload')
  const ipaPath = process.env.ETERNA_IOS_DEST ?? join(ipaDir, `${SLUG}-${VERSION}-unsigned.ipa`)

  rmSync(staging, { recursive: true, force: true })
  mkdirSync(join(staging), { recursive: true })
  // -R 保留符号链接与权限位；App.app 里的 framework 符号链接被解开会让
  // 包体翻倍且签名校验失败（Sideloadly 直接报 invalid）。
  execFileSync('cp', ['-R', appPath, staging])
  mkdirSync(dirname(ipaPath), { recursive: true })
  rmSync(ipaPath, { force: true })
  // -y 保留符号链接（与 cp -R 配套），-r 递归。顺序要紧：先 -y 再 -r。
  execFileSync('zip', ['-qry', ipaPath, 'Payload'], { cwd: ipaDir })

  rmSync(staging, { recursive: true, force: true })

  const size = execFileSync('stat', ['-f', '%z', ipaPath], { encoding: 'utf8' }).trim()
  const sha = execFileSync('shasum', ['-a', '256', ipaPath], { encoding: 'utf8' }).split(/\s+/u)[0]
  const entries = execFileSync('unzip', ['-l', ipaPath], { encoding: 'utf8' })
  const hasBinary = entries.includes('Payload/App.app/App')

  console.log(`\n✓ ${ipaPath}`)
  console.log(`  体积 ${size} 字节 / sha256 ${sha}`)
  console.log(`  结构 ${hasBinary ? 'Payload/App.app/App 在位' : '✗ 缺 Payload/App.app/App'}`)
  if (!hasBinary) process.exit(1)
  console.log('  未签名：装到 iPhone 前需用 Sideloadly / AltStore 以自有 Apple ID 重签（7 天有效）。')
}
