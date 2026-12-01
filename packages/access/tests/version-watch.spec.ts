/**
 * 服务更新提示的护栏测试(2026-12-01)。
 *
 * 两个纯函数面,各对应一类静默失败:
 * - **版本读取**:release-notes 视图里 `latest` 是部署即更新的权威字段,`version`
 *   是 VERSION 文件;读错字段会让「部署后提示刷新」整条链路永远不触发。
 * - **提示判定**:基线未知时不能提示(否则「第一次读到」被误报成「更新了」),
 *   用户关掉的版本不能反复弹。
 */
import { describe, expect, it } from 'vitest'
import { shouldAnnounce, versionOf } from '../src/client/version-watch.tsx'

describe('versionOf', () => {
  it('优先 latest,缺失时回退 version', () => {
    expect(versionOf({ latest: '0.2.18', version: '0.2.17' })).toBe('0.2.18')
    expect(versionOf({ latest: null, version: '0.2.17' })).toBe('0.2.17')
  })

  it('读不到版本时返回 undefined', () => {
    expect(versionOf(null)).toBeUndefined()
    expect(versionOf('0.2.17')).toBeUndefined()
    expect(versionOf({ latest: '', version: '' })).toBeUndefined()
    expect(versionOf({})).toBeUndefined()
  })
})

describe('shouldAnnounce', () => {
  it('基线未知不提示(避免把首次读到误报成更新)', () => {
    expect(shouldAnnounce(undefined, '0.2.18', undefined)).toBe(false)
    expect(shouldAnnounce('0.2.17', undefined, undefined)).toBe(false)
  })

  it('版本未变化不提示', () => {
    expect(shouldAnnounce('0.2.17', '0.2.17', undefined)).toBe(false)
  })

  it('版本变化且未被关闭时提示', () => {
    expect(shouldAnnounce('0.2.17', '0.2.18', undefined)).toBe(true)
    expect(shouldAnnounce('0.2.17', '0.2.18', '0.2.16')).toBe(true)
  })

  it('用户关掉该版本后不再提示', () => {
    expect(shouldAnnounce('0.2.17', '0.2.18', '0.2.18')).toBe(false)
  })
})
