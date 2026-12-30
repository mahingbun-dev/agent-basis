import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_PATTERN, PasswordPolicyError, hashPassword, validateAccount, validatePassword, verifyPassword,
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

  it('账号规则:兼容预置管理员 Mr.Ma 形态', () => {
    expect(ACCOUNT_PATTERN.test('Mr.Ma')).toBe(true)
    expect(ACCOUNT_PATTERN.test('zhangsan01')).toBe(true)
    expect(ACCOUNT_PATTERN.test('a')).toBe(false)
    expect(() => { validateAccount('有中文') }).toThrow(PasswordPolicyError)
    expect(() => { validateAccount(''.padEnd(33, 'a')) }).toThrow(PasswordPolicyError)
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
    expect(() => { validateAccount('..') }).toThrow(/首字符/)
    expect(() => { validateAccount('_ops') }).toThrow(/首字符/)
  })

  it('密码策略:8 位下限', () => {
    expect(() => { validatePassword('short') }).toThrow(PasswordPolicyError)
    expect(() => { validatePassword('longenough8') }).not.toThrow()
  })
})
