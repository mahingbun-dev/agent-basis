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

  it('账号规则:首字符字母/数字,2-32 位;兼容 Mr.Ma,拒绝 .././_ops/-bot/.admin 等', () => {
    expect(ACCOUNT_PATTERN.test('Mr.Ma')).toBe(true)
    expect(ACCOUNT_PATTERN.test('zhangsan01')).toBe(true)
    expect(ACCOUNT_PATTERN.test('ab')).toBe(true)
    expect(ACCOUNT_PATTERN.test('a'.repeat(32))).toBe(true)
    expect(ACCOUNT_PATTERN.test('a')).toBe(false)
    expect(ACCOUNT_PATTERN.test('..')).toBe(false)
    expect(ACCOUNT_PATTERN.test('.')).toBe(false)
    expect(ACCOUNT_PATTERN.test('_ops')).toBe(false)
    expect(ACCOUNT_PATTERN.test('-bot')).toBe(false)
    expect(ACCOUNT_PATTERN.test('.admin')).toBe(false)
    expect(ACCOUNT_PATTERN.test('a'.repeat(33))).toBe(false)
    expect(() => { validateAccount('有中文') }).toThrow(PasswordPolicyError)
    expect(() => { validateAccount(''.padEnd(33, 'a')) }).toThrow(PasswordPolicyError)
    try {
      validateAccount('..')
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(PasswordPolicyError)
      expect((error as Error).message).toBe(ACCOUNT_RULE_MESSAGE)
    }
  })

  it('密码策略:8 位下限', () => {
    expect(() => { validatePassword('short') }).toThrow(PasswordPolicyError)
    expect(() => { validatePassword('longenough8') }).not.toThrow()
  })
})
