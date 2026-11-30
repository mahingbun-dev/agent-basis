#!/usr/bin/env node
/**
 * 构建前配置校验(56 号 §10)。
 *
 * 只拦一类致命错误:把「产品源指向不可达/不安全的地址」打进安装包——壳一旦
 * 装到手机上是纯 WebView,地址错了就是白屏,现场无法自救(内部分发,无 OTA)。
 *
 * 检查项:
 *  1. url 可解析且是 https(除非显式允许明文,且仅限内网/回环主机);
 *  2. appId 符合反向域名形态(改掉默认值时必须显式);
 *  3. webDir 存在(缺了 cap sync 会静默生成空目录);
 *  4. --release:禁止明文、禁止回环/模拟器专用主机(10.0.2.2 等)。
 *     这条是防「把联调包当正式包发出去」的唯一闸门——看板上两者的差别只有
 *     内嵌 JSON 里的一行 url,肉眼与文件大小都看不出来。
 *
 * 不做网络探测:构建机到生产源的可达性与安装后的可达性是两件事
 * (内网 DNS / 反代 / 证书链),构建期探活会产生假绿。
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const RELEASE = process.argv.includes('--release')
const ALLOW_CLEARTEXT = process.env.ETERNA_APP_ALLOW_CLEARTEXT === '1'
const URL_RAW = process.env.ETERNA_APP_SERVER_URL ?? 'https://eternity-electricity.cn:3210'
const APP_ID = process.env.ETERNA_APP_ID ?? 'cn.eternity.electricity.eterna'

const errors = []

let parsed = null
try {
  parsed = new URL(URL_RAW)
} catch {
  errors.push(`ETERNA_APP_SERVER_URL 不是合法 URL: ${URL_RAW}`)
}

if (parsed !== null) {
  const secure = parsed.protocol === 'https:'
  if (!secure && !ALLOW_CLEARTEXT) {
    errors.push(`服务器地址必须是 https(当前 ${parsed.protocol}//):Android WebView 在 http 下会拒 secure cookie,混合内容策略还会拦 wss。本地联调可显式设 ETERNA_APP_ALLOW_CLEARTEXT=1。`)
  }
  if (!secure && ALLOW_CLEARTEXT) {
    // 明文只允许内网/回环,否则等于把会话 cookie 明文暴露在链路上。
    const host = parsed.hostname
    const privateHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
      || /^10\./u.test(host) || /^192\.168\./u.test(host) || /^172\.(1[6-9]|2\d|3[01])\./u.test(host)
    if (!privateHost) {
      errors.push(`明文地址只允许回环或私有网段(当前主机 ${host})。公网必须 https。`)
    }
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    // 产品是根路径部署(BASE 就是 origin);带路径会让 cookie path 与相对
    // 资源解析错位。若将来改成子路径部署,这里要连同 access 的 BASE 一起改。
    errors.push(`服务器地址不应带路径(当前 ${parsed.pathname})。产品按 origin 根部署。`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    errors.push('服务器地址不得内嵌用户名/密码(凭据只入 .secrets/ 与 .env,不进构建产物)。')
  }

  if (RELEASE) {
    // 正式包的两条硬约束。10.0.2.2 是 Android 模拟器指向宿主回环的别名,
    // 在真机上解析不到任何东西——这样的包发出去必然是白屏。
    const host = parsed.hostname
    const devOnly = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
      || host === '10.0.2.2' || host === '10.0.3.2' || /\.local$/u.test(host)
    if (devOnly) {
      errors.push(`release 包不得指向联调地址(当前主机 ${host})。请在真机不可达的地址之外指定生产源。`)
    }
    if (parsed.protocol !== 'https:') {
      errors.push(`release 包必须是 https(当前 ${parsed.protocol}//)。`)
    }
  }
}

if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*){2,}$/u.test(APP_ID)) {
  errors.push(`appId 必须是至少三段的反向域名形态(当前 ${APP_ID})`)
}

const webDir = join(ROOT, 'web-dist')
if (!existsSync(webDir)) {
  errors.push(`web-dist 不存在(${webDir})。运行 npm run prepare:web 生成占位远端加载页。`)
}

if (errors.length > 0) {
  console.error('apps/mobile 配置校验失败:')
  for (const line of errors) console.error(`  ✗ ${line}`)
  process.exit(1)
}

console.log(`apps/mobile 配置校验通过: ${parsed.origin} / ${APP_ID}${ALLOW_CLEARTEXT ? '(允许明文,仅联调)' : ''}`)
