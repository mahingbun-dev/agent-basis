#!/usr/bin/env node
/**
 * iOS 构建的 SPM 二进制工件本地镜像(本机工具;不改上游产物)。
 *
 * ## 问题
 * Capacitor 8 的 `capacitor-swift-pm` 用两个 `binaryTarget`,托管在 GitHub Releases:
 * `Capacitor.xcframework.zip` / `Cordova.xcframework.zip`。本机实测(2026-11-30,
 * macOS 27.2 / Xcode 27.2 / Swift 6.4.2):**SwiftPM 的下载器在这两个 URL 上永久挂起**——
 * 无网络活动、0% CPU、无限期不返回;`xcodebuild` 表现为卡在 `Resolve Package Graph`。
 * 同样的 URL 用 curl 几秒下完(TCP 通畅、302 正常),所以是本机 SwiftPM/URLSession
 * 对 GitHub Releases 重定向链的兼容问题,与本工程无关。
 *
 * ## 做法
 * 起一个只监听回环的本机 HTTP 服务,用 curl 预下载两个 zip,**再用 SwiftPM 官方支持的
 * `SWIFTPM_MIRROR_CONFIG` 把仅这两个 releases URL 重定向到本地服务**。
 *
 * 为什么这样是安全的:
 * - 只镜像两个**内容寻址**的工件:上游 `Package.swift` 里的 checksum 仍由 SwiftPM 校验
 *   (sha256 不符即失败),内容无法被替换;
 * - 只覆盖这两个 releases 直链,git 克隆、版本解析、其它依赖全部走原路;
 * - 服务只 bind 127.0.0.1,不对外;
 * - 不修改任何被跟踪文件(上游源码、`Package.swift`、`Package.resolved` 一个字节不动)。
 *
 * ## 用法
 *   node scripts/spm-mirror.mjs serve    # 前台起服务(构建期间保持运行)
 *   node scripts/spm-mirror.mjs env      # 打印需要的环境变量
 *   node scripts/spm-mirror.mjs prefetch # 只预下载并用上游 checksum 自检
 *
 * 构建时:
 *   SWIFTPM_MIRROR_CONFIG=<本脚本生成的 mirrors.json> npm run build:ios
 *
 * 上游升版本时:改 VERSION 与两条 CHECKSUMS(取自新版本 Package.swift),重跑即可。
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

const VERSION = '8.6.3'
const REPO = 'ionic-team/capacitor-swift-pm'
const PORT = Number(process.env.ETERNA_SPM_MIRROR_PORT ?? 8791)

/**
 * 期望 sha256 = 上游 `Package.swift` 的 `binaryTarget.checksum`。
 * 这是内容寻址的事实源:预下载后本地先自检一次,SwiftPM 下载后还会再校验一次。
 */
const ARTIFACTS = [
  { name: 'Capacitor', sha256: '1c27a9d60c7123df5de2013cb04ca86a7d997b99b265acbaa31836a66a779002' },
  { name: 'Cordova', sha256: '80be9d53da52d0efaa89714ef6c34f51206f3cd0ede84abaf7b637c8c0f4fb3f' },
]

const CACHE = join(homedir(), '.eterna-spm-mirror', `artifacts-${VERSION}`)
const MIRRORS_JSON = join(CACHE, 'mirrors.json')

const releaseUrl = name => `https://github.com/${REPO}/releases/download/${VERSION}/${name}.xcframework.zip`
const localUrl = name => `http://127.0.0.1:${PORT}/${name}.xcframework.zip`

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function prefetch() {
  mkdirSync(CACHE, { recursive: true })
  for (const art of ARTIFACTS) {
    const target = join(CACHE, `${art.name}.xcframework.zip`)
    const done = existsSync(target) && sha256(target) === art.sha256
    if (done) {
      console.log(`  ✓ ${art.name}.xcframework.zip 已在缓存且校验和匹配`)
      continue
    }
    console.log(`  下载 ${art.name}.xcframework.zip …`)
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', target, releaseUrl(art.name)], { stdio: 'inherit' })
    const got = sha256(target)
    if (got !== art.sha256) {
      throw new Error(`${art.name} 校验和不符(上游重发了同名 tag?):\n  期望 ${art.sha256}\n  实际 ${got}`)
    }
    console.log('    ✓ 校验和匹配')
  }

  const config = {
    object: ARTIFACTS.map(art => ({ original: releaseUrl(art.name), mirror: localUrl(art.name) })),
    version: 1,
  }
  writeFileSync(MIRRORS_JSON, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`  ✓ ${MIRRORS_JSON}`)
}

function serve() {
  prefetch()
  const server = createServer((req, res) => {
    const name = (req.url ?? '/').replace(/^\//u, '').split('?')[0]
    const art = ARTIFACTS.find(a => `${a.name}.xcframework.zip` === name)
    if (art === undefined) {
      res.writeHead(404).end('not found')
      return
    }
    const file = join(CACHE, `${art.name}.xcframework.zip`)
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': String(statSync(file).size),
    })
    createReadStream(file).pipe(res)
  })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`SPM 工件镜像已就绪: http://127.0.0.1:${PORT}/`)
    console.log(`构建时设置: SWIFTPM_MIRROR_CONFIG=${MIRRORS_JSON}`)
    console.log('（Ctrl-C 结束）')
  })
}

const mode = process.argv[2] ?? 'serve'
if (mode === 'prefetch') {
  prefetch()
} else if (mode === 'env') {
  prefetch()
  console.log(`SWIFTPM_MIRROR_CONFIG=${MIRRORS_JSON}`)
} else if (mode === 'serve') {
  serve()
} else {
  console.error('用法: node scripts/spm-mirror.mjs [serve|prefetch|env]')
  process.exit(1)
}
