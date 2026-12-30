import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_PATTERN, ACCOUNT_RULE_MESSAGE, PasswordPolicyError, hashPassword, validateAccount, validatePassword, verifyPassword,
} from '../src/password.ts'

describe('password 密码服务', () => {
  it('哈希可被正确校验', () => {
    const stored = hashPassword('Test-only-pass-9')
    expect(stored.startsWith('s1$')).toBe(true)
    expect(verifyPassword('Test-only-pass-9', stored)).toBe(true)
    expect(verifyPassword('wrong-password', stored)).toBe(false)
  })

  it('同密码两次哈希盐不同(防彩虹表)', () => {
    expect(hashPassword('password123')).not.toBe(hashPassword('password123'))
  })

  it('篡改存储串校验失败(不抛)', () => {
    expect(verifyPassword('x', 'garbage')).toBe(false)
    expect(verifyPassword('x', 's2$aaa$bbb')).toBe(false)
    expect(verifyPassword('x', 's1$short$hash')).toBe(false)
  })

  it('账号规则:兼容预置管理员 Mr.Ma 形态;首字符须为字母/数字(禁止前导点号与 `..`)', () => {
    expect(ACCOUNT_PATTERN.test('Mr.Ma')).toBe(true)
    expect(ACCOUNT_PATTERN.test('zhangsan01')).toBe(true)
    expect(ACCOUNT_PATTERN.test('ab')).toBe(true)
    expect(ACCOUNT_PATTERN.test('a'.repeat(32))).toBe(true)
    expect(ACCOUNT_PATTERN.test('a')).toBe(false)
    // n-2:收紧后的规则拒绝前导点/下划线/连字符(含 `..` 与 `..hidden`)
    for (const bad of ['..', '.hidden', '-dash', '_under', 'a'.repeat(33), '']) {
      expect(ACCOUNT_PATTERN.test(bad), bad).toBe(false)
      expect(() => { validateAccount(bad) }).toThrow(PasswordPolicyError)
    }
    for (const ok of ['a1', 'ab', 'A_b-c.d']) {
      expect(ACCOUNT_PATTERN.test(ok), ok).toBe(true)
      expect(() => { validateAccount(ok) }).not.toThrow()
    }
    expect(() => { validateAccount('有中文') }).toThrow(PasswordPolicyError)
  })

  it('m-9 密码策略边界:7 拒绝 / 8 通过 / 128 通过 / 129 拒绝', () => {
    for (const len of [0, 7]) {
      expect(() => { validatePassword('x'.repeat(len)) }, String(len)).toThrow(PasswordPolicyError)
    }
    for (const len of [8, 128]) {
      expect(() => { validatePassword('x'.repeat(len)) }, String(len)).not.toThrow()
      // hashPassword 走同一校验策略
      const hash = hashPassword('x'.repeat(len))
      expect(verifyPassword('x'.repeat(len), hash)).toBe(true)
    }
    expect(() => { validatePassword('x'.repeat(129)) }).toThrow(PasswordPolicyError)
    expect(() => { hashPassword('x'.repeat(129)) }).toThrow(PasswordPolicyError)
    expect(() => { hashPassword('x'.repeat(7)) }).toThrow(PasswordPolicyError)
  })

  it('账号规则(M-3 严格)：首字符必须字母/数字，旧规则遗留账号（_ops/-svc/.bot/..）一律拒绝', () => {
    for (const bad of ['..', '.', '.tmp', '.hidden', '.x', '../x', 'a/b', 'a\\b', 'a b', '',
      '_ops', '_x', '-bot', '-svc', '-x', '.bot', '.admin']) {
      expect(ACCOUNT_PATTERN.test(bad), bad).toBe(false)
      expect(() => { validateAccount(bad) }, bad).toThrow(PasswordPolicyError)
    }
    expect(ACCOUNT_PATTERN.test('a'.repeat(32))).toBe(true)
    expect(ACCOUNT_PATTERN.test('a'.repeat(33))).toBe(false)
    expect(ACCOUNT_PATTERN.test('ab')).toBe(true)
    expect(ACCOUNT_PATTERN.test('a.b-c_1')).toBe(true)
    expect(ACCOUNT_PATTERN.test('0abc')).toBe(true)
    expect(() => { validateAccount('..') }).toThrow(ACCOUNT_RULE_MESSAGE)
    expect(() => { validateAccount('_ops') }).toThrow(ACCOUNT_RULE_MESSAGE)
  })

  it('账号规则收紧(A3):首字符必须字母/数字;拒绝 .. / _x / .x / -x;合法点号连字符下划线通过', () => {
    for (const bad of ['..', '_x', '.x', '-x', 'a/../b', 'a b', '../x']) {
      expect(ACCOUNT_PATTERN.test(bad)).toBe(false)
      expect(() => { validateAccount(bad) }).toThrow(PasswordPolicyError)
    }
    for (const good of ['Mr.Ma', 'a.b-c_1', 'A1', 'zhangsan01']) {
      expect(ACCOUNT_PATTERN.test(good)).toBe(true)
      expect(() => { validateAccount(good) }).not.toThrow()
    }
  })

  it('密码策略:8 位下限', () => {
    expect(() => { validatePassword('short') }).toThrow(PasswordPolicyError)
    expect(() => { validatePassword('longenough8') }).not.toThrow()
  })
})
