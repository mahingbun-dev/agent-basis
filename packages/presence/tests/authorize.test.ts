/**
 * 授权矩阵单测(矩阵逐格覆盖 + 判定顺序 + 边界口径)。
 *
 * 为什么逐格:授权是本包唯一的安全边界,漏一格=跨租户或与上游纪律冲突。
 * 矩阵来自 docs 设计表:
 *
 * | 调用方 \\ 目标 | 同树 | 同租户其它主会话 | 他租户 |
 * |---|---|---|---|
 * | 主会话 | ✅ | ✅ | ❌ |
 * | 子会话 | ✅ | ⚠️ 默认拒 | ❌ |
 */
import { describe, expect, it } from 'vitest'
import { authorizeDelivery, looksLikeAdviserSession, visibleInRoster } from '../src/authorize.ts'
import type { CallerFacts, TargetFacts } from '../src/types.ts'

const mainCaller: CallerFacts = { sessionId: 's-main-a', role: 'main' }
const subCaller: CallerFacts = { sessionId: 's-sub-a', role: 'sub' }

/** 目标构造器(只写关心字段,其余给安全缺省)。 */
function target(overrides: Partial<TargetFacts> & { sessionId: string }): TargetFacts {
  return { role: 'main', sameTenant: true, sameTree: false, continuable: true, ...overrides }
}

describe('authorizeDelivery:① 自身', () => {
  it('给自己发消息一律拒(即使其它条件全满足)', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-main-a' }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('self')
  })

  it('子会话给自己也拒', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-sub-a', role: 'sub', sameTree: true }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('self')
  })
})

describe('authorizeDelivery:② 保留子会话(参谋)', () => {
  it('同租户的参谋也拒,且拒绝码指向参谋纪律而非租户', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-main-a--adviser-1', role: 'sub', sameTree: true, reserved: true }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.code).toBe('adviser-reserved')
      expect(verdict.message).toContain('参谋')
    }
  })

  it('判定顺序:保留先于租户,参谋+跨租户仍报 reserved(不被租户分支吞掉)', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 'x--adviser-2', role: 'sub', sameTenant: false, reserved: true }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('adviser-reserved')
  })
})

describe('authorizeDelivery:③ 租户', () => {
  it('跨租户拒', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-main-other', sameTenant: false }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('cross-tenant')
  })

  it('账本缺席(undefined)按单租户语义放行', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-main-other', sameTenant: undefined }))
    expect(verdict.ok).toBe(true)
  })
})

describe('authorizeDelivery:④ 一次性子会话', () => {
  it('同树的一次性子会话拒(不可继续=投递必丢)', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-one-shot', role: 'sub', sameTree: true, continuable: false }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('unsupported-target')
  })

  it('可继续子会话放行(上游 subagents.sendMessage 负责冷恢复)', () => {
    const verdict = authorizeDelivery(mainCaller, target({ sessionId: 's-child', role: 'sub', sameTree: true, continuable: true }))
    expect(verdict.ok).toBe(true)
  })
})

describe('authorizeDelivery:⑤ 角色边界(主↔主 / 子→外部主)', () => {
  it('主会话 → 同租户其它主会话:放行(本包存在的理由)', () => {
    expect(authorizeDelivery(mainCaller, target({ sessionId: 's-main-b' })).ok).toBe(true)
  })

  it('子会话 → 同树祖先主会话:放行(汇报路径)', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-main-parent', sameTree: true }))
    expect(verdict.ok).toBe(true)
  })

  it('子会话 → 同树其它子会话:放行', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-sibling', role: 'sub', sameTree: true }))
    expect(verdict.ok).toBe(true)
  })

  it('子会话 → 同租户其它主会话:默认拒', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-main-b' }))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('sub-to-foreign-main-disabled')
  })

  it('config.allowSubToForeignMain=true 时才放行', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-main-b' }), { allowSubToForeignMain: true })
    expect(verdict.ok).toBe(true)
  })

  it('开关不影响租户边界:放开后跨租户仍拒', () => {
    const verdict = authorizeDelivery(subCaller, target({ sessionId: 's-other', sameTenant: false }), { allowSubToForeignMain: true })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.code).toBe('cross-tenant')
  })
})

describe('looksLikeAdviserSession', () => {
  it('识别 <parent>--adviser-<n>', () => {
    expect(looksLikeAdviserSession('s-main--adviser-1')).toBe(true)
    expect(looksLikeAdviserSession('orchestrator-admin--adviser-3')).toBe(true)
  })

  it('普通会话/伪后缀不误判', () => {
    expect(looksLikeAdviserSession('s-main')).toBe(false)
    expect(looksLikeAdviserSession('--adviser-1')).toBe(false) // 空前缀不是合法父会话 id
    expect(looksLikeAdviserSession('s-main--adviser-x')).toBe(false) // 序号必须是数字
    expect(looksLikeAdviserSession('s-main--adviser-')).toBe(false)
  })
})

describe('visibleInRoster', () => {
  it('参谋不进花名册(任何人视角)', () => {
    expect(visibleInRoster(mainCaller, target({ sessionId: 'a--adviser-1', role: 'sub', sameTree: true, reserved: true }))).toBe(false)
  })

  it('他租户不进花名册', () => {
    expect(visibleInRoster(mainCaller, target({ sessionId: 'other', sameTenant: false }))).toBe(false)
  })

  it('主会话视角:同租户其它主会话 + 同树子会话可见', () => {
    expect(visibleInRoster(mainCaller, target({ sessionId: 's-main-b' }))).toBe(true)
    expect(visibleInRoster(mainCaller, target({ sessionId: 's-child', role: 'sub', sameTree: true }))).toBe(true)
  })

  it('主会话视角:别人树的子会话不可见(子会话只属于它的父会话)', () => {
    expect(visibleInRoster(mainCaller, target({ sessionId: 's-foreign-child', role: 'sub', sameTree: false }))).toBe(false)
  })

  it('子会话视角:只见自己树(不把注意力引出委派范围)', () => {
    expect(visibleInRoster(subCaller, target({ sessionId: 's-sibling', role: 'sub', sameTree: true }))).toBe(true)
    expect(visibleInRoster(subCaller, target({ sessionId: 's-main-b', sameTree: false }))).toBe(false)
  })
})
