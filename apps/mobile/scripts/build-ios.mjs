#!/usr/bin/env node
/**
 * iOS 构建入口(56 号 §10)。
 *
 * 为什么不是一行 xcodebuild:本机 SwiftPM 下载 Capacitor 的两个 binaryTarget
 * 会永久挂起(详见 scripts/spm-mirror.mjs 的说明)。这里做三件事:
 *   1. 起一个只监听回环的工件镜像服务(内容寻址,checksum 仍由 SwiftPM 校验);
 *   2. 用 SWIFTPM_MIRROR_CONFIG 把仅那两个 releases 直链重定向过去;
 *   3. 跑 xcodebuild,结束(成功或失败)后关掉镜像服务。
 *
 * 环境变量:
 *   ETERNA_IOS_SDK        默认 iphonesimulator
 *   ETERNA_IOS_DERIVED    默认 <本目录>/build
 *   ETERNA_IOS_CONFIG     默认 Debug
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const SDK = process.env.ETERNA_IOS_SDK ?? 'iphonesimulator'
const DERIVED = process.env.ETERNA_IOS_DERIVED ?? join(ROOT, 'build')
const CONFIG = process.env.ETERNA_IOS_CONFIG ?? 'Debug'

// 1. 配置校验(与 Android 同一道闸:地址错了装到手机上就是白屏)
execFileSync(process.execPath, [join(ROOT, 'scripts/check-config.mjs')], { stdio: 'inherit' })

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
    'CODE_SIGNING_ALLOWED=NO',
    'build',
  ]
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
if (existsSync(appPath)) {
  console.log(`\n✓ ${appPath}`)
  // 打印关键构建事实,便于核对壳配置真的进去了
  const info = join(appPath, 'Info.plist')
  if (existsSync(info)) {
    const name = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleDisplayName', info], { encoding: 'utf8' }).trim()
    const bundle = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', info], { encoding: 'utf8' }).trim()
    const config = JSON.parse(readFileSync(join(appPath, 'capacitor.config.json'), 'utf8'))
    console.log(`  显示名 ${name} / bundle ${bundle}`)
    console.log(`  server.url ${config.server?.url ?? '(未设置)'}`)
  }
}
