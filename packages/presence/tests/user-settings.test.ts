/**
 * 账号级协作设置(设置分区写面)的护栏测试。
 *
 * ## 为什么这些断言必须存在
 * 这个写面把「配置」从部署者手里分出一部分给普通用户,分错了就是**授权边界外泄**:
 * - 若 `allowSubToForeignMain` 能被用户打开,任何子会话都能给同租户的其它主会话发消息;
 * - 若 `enabled` 能被用户关掉,停用语义会与管理员开关打架(谁能停?);
 * - 若 TTL 不钳制,用户能把消息有效期设成十年,收件箱从此不再可信;
 * - 若「恢复默认」只是把当前值写回去,部署基线以后变了用户会被钉在旧值上。
 *
 * 四条都写在这里,每一条都能反向证伪(去掉实现里的钳制/白名单对应断言即红)。
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PresenceStore } from '../src/store/store.ts'
import { resolveConfig } from '../src/service.ts'
import {
  applySettingsPatch,
  mergeUserSettings,
  normalizeSettingsPatch,
  readUserSettings,
} from '../src/user-settings.ts'

const BASE = resolveConfig({ claimTtlMs: 30 * 60_000, messageTtlMs: 24 * 3_600_000 })

describe('合并与钳制', () => {
  it('用户只改投递档:其余字段保持部署基线', () => {
    const merged = mergeUserSettings(BASE, { defaultMode: 'steer' })
    expect(merged.defaultMode).toBe('steer')
    expect(merged.claimTtlMs).toBe(BASE.claimTtlMs)
    expect(merged.messageTtlMs).toBe(BASE.messageTtlMs)
  })

  it('**授权边界不可被用户覆盖**(enabled / allowSubToForeignMain 恒取基线)', () => {
    // 即便覆盖里塞了这两项(老版本写的库/手工改库),合并结果也不采纳。
    const merged = mergeUserSettings(BASE, {
      ...{ enabled: false, allowSubToForeignMain: true },
      defaultMode: 'queue',
    } as never)
    expect(merged.enabled).toBe(BASE.enabled)
    expect(merged.allowSubToForeignMain).toBe(BASE.allowSubToForeignMain)
  })

  it('告警参数不可被用户覆盖(一个人调低会让全团队告警泛滥)', () => {
    const merged = mergeUserSettings(BASE, {
      overlapThreshold: 0.01,
      topicWeight: 0.99,
    } as never)
    expect(merged.overlapThreshold).toBe(BASE.overlapThreshold)
    expect(merged.topicWeight).toBe(BASE.topicWeight)
  })

  it('TTL 被钳在部署值的 [0.5×, 2×] 区间内', () => {
    const tiny = mergeUserSettings(BASE, { claimTtlMs: 1_000 })
    const huge = mergeUserSettings(BASE, { messageTtlMs: 10 * 365 * 24 * 3_600_000 })
    expect(tiny.claimTtlMs).toBe(Math.round(BASE.claimTtlMs * 0.5))
    expect(huge.messageTtlMs).toBe(Math.round(BASE.messageTtlMs * 2))
  })

  it('TTL 不低于 60 秒地板(部署值本身很小时)', () => {
    const smallBase = resolveConfig({ claimTtlMs: 10_000 })
    const merged = mergeUserSettings(smallBase, { claimTtlMs: 1 })
    expect(merged.claimTtlMs).toBe(60_000)
  })
})

describe('入参清洗', () => {
  it('非法投递档/非正数 TTL 被丢弃(不报错也不生效)', () => {
    const patch = normalizeSettingsPatch({ defaultMode: 'telepathy' as never, claimTtlMs: -5 })
    expect(patch.defaultMode).toBeUndefined()
    expect(patch.claimTtlMs).toBeUndefined()
  })

  it('取值域外的字段被丢弃', () => {
    const patch = normalizeSettingsPatch({ enabled: false } as never)
    expect(Object.keys(patch)).toEqual([])
  })

  it('null 保留为显式清除(与 undefined 不同)', () => {
    const patch = normalizeSettingsPatch({ claimTtlMs: null })
    expect(patch.claimTtlMs).toBeNull()
  })
})

describe('补丁应用(清除 vs 保留)', () => {
  it('null 清除该条覆盖,其余保留', () => {
    const next = applySettingsPatch({ defaultMode: 'steer', claimTtlMs: 1_800_000 }, { claimTtlMs: null })
    expect(next.claimTtlMs).toBeUndefined()
    expect(next.defaultMode).toBe('steer')
  })

  it('未提的字段保持原覆盖(不是恢复默认)', () => {
    const next = applySettingsPatch({ defaultMode: 'steer' }, { claimTtlMs: 900_000 })
    expect(next.defaultMode).toBe('steer')
    expect(next.claimTtlMs).toBe(900_000)
  })
})

describe('库读写往返', () => {
  function withStore(run: (store: PresenceStore) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'presence-settings-'))
    const dir = join(root, 'eterna')
    mkdirSync(join(dir, '.eterna'), { recursive: true })
    const store = new PresenceStore('eterna', { workspaceDir: dir, tenantRoot: root })
    try {
      run(store)
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('写入后可读回;删除后回空覆盖', () => {
    withStore((store) => {
      store.writeKV('presence/settings', JSON.stringify({ defaultMode: 'steer', claimTtlMs: 900_000 }))
      expect(readUserSettings(store)).toEqual({ defaultMode: 'steer', claimTtlMs: 900_000 })
      store.deleteKV('presence/settings')
      expect(readUserSettings(store)).toEqual({})
    })
  })

  it('库里 JSON 损坏 → 视为无覆盖(fail-safe,不抛)', () => {
    withStore((store) => {
      store.writeKV('presence/settings', '{not json')
      expect(readUserSettings(store)).toEqual({})
    })
  })

  it('库里混入越界字段 → 读侧仍只认三项', () => {
    withStore((store) => {
      store.writeKV('presence/settings', JSON.stringify({ enabled: false, allowSubToForeignMain: true, defaultMode: 'queue' }))
      expect(readUserSettings(store)).toEqual({ defaultMode: 'queue' })
    })
  })
})
