import { describe, expect, it } from 'vitest'
import { deviceNameFromUa, isEligibleUrl, PROTO_VERSION } from '../src/protocol'

describe('不可操作目标判定（红线 7）', () => {
  it('普通 http/https 可操作', () => {
    expect(isEligibleUrl('https://example.com/')).toBe(true)
    expect(isEligibleUrl('http://localhost:3000/app')).toBe(true)
  })

  it('空地址与 about:blank 可操作', () => {
    expect(isEligibleUrl('')).toBe(true)
    expect(isEligibleUrl('about:blank')).toBe(true)
  })

  it('浏览器内部页与商店不可操作', () => {
    expect(isEligibleUrl('chrome://settings/')).toBe(false)
    expect(isEligibleUrl('chrome-extension://abcdef/popup.html')).toBe(false)
    expect(isEligibleUrl('edge://version')).toBe(false)
    expect(isEligibleUrl('about:flags')).toBe(false)
    expect(isEligibleUrl('devtools://devtools/bundled/inspector.html')).toBe(false)
    expect(isEligibleUrl('https://chromewebstore.google.com/detail/foo')).toBe(false)
    expect(isEligibleUrl('https://chrome.google.com/webstore/category/extensions')).toBe(false)
  })

  it('前缀大小写不敏感', () => {
    expect(isEligibleUrl('CHROME://settings')).toBe(false)
  })
})

describe('协议版本', () => {
  it('冻结 v1', () => {
    expect(PROTO_VERSION).toBe(1)
  })
})

describe('deviceNameFromUa（可选 hello 字段，2026-12-02）', () => {
  it('平台 + Chrome 主版本；只取主版本号', () => {
    expect(deviceNameFromUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.41 Safari/537.36'))
      .toBe('macOS · Chrome 143')
    expect(deviceNameFromUa('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'))
      .toBe('Windows · Chrome 142')
    expect(deviceNameFromUa('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/141.0.7390.76 Safari/537.36'))
      .toBe('ChromeOS · Chrome 141')
  })

  it('无 Chrome 版本号时只回平台；未知 UA 回落「未知平台」', () => {
    expect(deviceNameFromUa('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Safari/537.36')).toBe('Linux')
    expect(deviceNameFromUa('')).toBe('未知平台')
  })
})
