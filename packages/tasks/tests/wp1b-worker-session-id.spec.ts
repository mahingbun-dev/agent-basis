/**
 * 60 号 WP1-b:worker session id 的 realm 命名空间(§5.2 约束 4)。
 *
 * 不变量:
 * - 两个账号各自的同名 ticketId 必须得到**不同**的 worker session id(旧形态
 *   `worker-<ticketId>` 会互相覆盖);
 * - 反解必须唯一(分隔符不可与 realm/ticketId 内容歧义);
 * - 无 realm 的旧形态仍可反解(迁移兼容层):realm 如实标 undefined,不冒充新形态;
 * - 非 worker session 一律 undefined。
 */
import { describe, expect, it } from 'vitest'
import { ticketOfSession, workerSessionId, workerSessionOwner } from '../src/executor/dsh.ts'

describe('worker session id 的 realm 命名空间', () => {
  it('带 realm 与不带 realm 的形态并存(旧部署不炸)', () => {
    expect(workerSessionId('T-1')).toBe('worker-T-1')
    expect(workerSessionId('T-1', 'alice')).not.toBe('worker-T-1')
  })

  it('两账号同名 ticketId 不撞车', () => {
    const a = workerSessionId('T-dup', 'alice')
    const b = workerSessionId('T-dup', 'bob')
    expect(a).not.toBe(b)
    expect(workerSessionOwner(a)).toEqual({ realm: 'alice', ticketId: 'T-dup' })
    expect(workerSessionOwner(b)).toEqual({ realm: 'bob', ticketId: 'T-dup' })
  })

  it('realm 或 ticketId 含 - 时反解仍唯一(分隔符不可歧义)', () => {
    const id = workerSessionId('ticket-2026-12-01-abc', 'mr-ma-team')
    expect(workerSessionOwner(id)).toEqual({ realm: 'mr-ma-team', ticketId: 'ticket-2026-12-01-abc' })
  })

  it('旧形态反解:realm 为 undefined(如实标「旧形态」,供迁移兼容层判定)', () => {
    expect(workerSessionOwner('worker-T-legacy')).toEqual({ realm: undefined, ticketId: 'T-legacy' })
    expect(ticketOfSession('worker-T-legacy')).toBe('T-legacy')
  })

  it('非 worker session 一律 undefined', () => {
    for (const id of ['orchestrator-alice', '', 'worker-', 'worker']) {
      expect(workerSessionOwner(id), id).toBeUndefined()
      expect(ticketOfSession(id), id).toBeUndefined()
    }
  })

  it('空 realm 等价于旧形态(装配面未给账号时不拼空段)', () => {
    expect(workerSessionId('T-1', '')).toBe('worker-T-1')
    expect(workerSessionOwner(workerSessionId('T-1', ''))).toEqual({ realm: undefined, ticketId: 'T-1' })
  })

  it('往返恒等(100 组 realm/ticket 组合)', () => {
    const realms = ['alice', 'bob', 'mr-ma', 'a-b-c', '账号甲']
    for (const realm of realms) {
      for (let index = 0; index < 20; index++) {
        const ticketId = `t-${index}-${realm.length}`
        expect(workerSessionOwner(workerSessionId(ticketId, realm))).toEqual({ realm, ticketId })
      }
    }
  })
})
