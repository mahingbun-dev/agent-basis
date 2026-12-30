/**
 * rc.2 路由 auth / 桥接接线防漂移(附录 A §A.2/§A.3):
 * - plugin.ts 登记点显式声明 auth(公共入口 anonymous;受保护面 required);
 * - bridgeHome 从 webserver/entry-url 选官方 launch-token 入口(同 origin+pathname+单 token);
 * - channels 登记点显式 anonymous。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { selectBridgeEntryUrl, WEBSERVER_ENTRY_URL_EVENT } from '../src/plugin.ts'

const source = (name: string): string =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')

describe('selectBridgeEntryUrl(rc.2 webserver/entry-url)', () => {
  const base = 'http://localhost:3111'

  it('选中同 origin+pathname 且恰一个非空 token 的入口', () => {
    expect(WEBSERVER_ENTRY_URL_EVENT).toBe('webserver/entry-url')
    expect(selectBridgeEntryUrl(base, [
      { label: 'other', url: 'http://other:3111/?token=other-token', open: false },
      { label: 'dsh web', url: 'http://localhost:3111/?token=launch-token', open: true },
    ])).toBe('http://localhost:3111/?token=launch-token')
  })

  it('拒绝异 origin / 异 pathname / 多 token / 空 token / 非法 URL', () => {
    const entries = [
      { url: 'http://localhost:3999/?token=wrong-port' },
      { url: 'http://localhost:3111/other?token=wrong-path' },
      { url: 'http://localhost:3111/?token=a&token=b' },
      { url: 'http://localhost:3111/?token=' },
      { url: 'not a url' },
      { url: 42 },
      null,
    ]
    expect(selectBridgeEntryUrl(base, entries)).toBe(base)
    expect(selectBridgeEntryUrl('not a url', entries)).toBe('not a url')
  })
})

describe('路由 auth 接线静态钉住(rc.2 默认 required)', () => {
  it('plugin.ts:公共入口 anonymous;受保护面 required', () => {
    const plugin = source('plugin.ts')
    expect(plugin).toContain("path: '/login', auth: 'anonymous'")
    expect(plugin).toContain("path: '/logout', auth: 'anonymous'")
    expect(plugin).toContain("path: '/account', auth: 'anonymous'")
    expect(plugin).toContain("path: '/access/api', auth: 'required'")
    expect(plugin).toContain("path: WORKBENCH_STREAM_ENDPOINT, auth: 'required'")
    expect(plugin).toContain("path: '/access/api/workspace-files/upload', auth: 'required'")
  })

  it('channels-webhook.ts:公共 webhook 显式 anonymous', () => {
    const channels = source('channels-webhook.ts')
    expect(channels).toContain('path: CHANNELS_WEBHOOK_PATH_PREFIX')
    expect(channels).toContain('auth: \'anonymous\'')
  })
})
