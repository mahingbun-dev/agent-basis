/**
 * 「在对话里执行」桥单测(2026-12-02):会话解析优先级、子会话拒绝、空指令、
 * 发送失败与回视图语义。纯端口假件,不碰真实 cordis/DOM。
 */
import { describe, expect, it } from 'vitest'
import {
  createTenantRunBridge,
  TENANT_RUN_MAX_CHARS,
  type TenantRunPorts,
} from '../src/client/tenant-run.ts'

interface Recorder {
  readonly ports: TenantRunPorts
  readonly sent: { sessionId: string; text: string }[]
  readonly revealed: string[]
  bridged: string | null
  stored: string | null
  subagents: Set<string>
  failSend: string | undefined
  throwOnSend: Error | undefined
}

function makePorts(): Recorder {
  const state: Recorder = {
    sent: [],
    revealed: [],
    bridged: null,
    stored: null,
    subagents: new Set(),
    failSend: undefined,
    throwOnSend: undefined,
    ports: {
      bridgedSessionId: () => state.bridged,
      storedSessionId: () => state.stored,
      isSubagent: sessionId => state.subagents.has(sessionId),
      async send(sessionId, text) {
        if (state.throwOnSend !== undefined) throw state.throwOnSend
        if (state.failSend !== undefined) return { ok: false, message: state.failSend }
        state.sent.push({ sessionId, text })
        return { ok: true }
      },
      reveal: (sessionId) => { state.revealed.push(sessionId) },
    },
  }
  return state
}

describe('tenant-run:会话解析', () => {
  it('优先会话桥;桥缺席回退 localStorage 导航快照', async () => {
    const rec = makePorts()
    rec.bridged = 'session-bridge'
    rec.stored = 'session-stored'
    const bridge = createTenantRunBridge(rec.ports)
    expect(await bridge.run('读第 16 份文档')).toEqual({ ok: true, sessionId: 'session-bridge' })

    rec.bridged = null
    expect(await bridge.run('读第 16 份文档')).toEqual({ ok: true, sessionId: 'session-stored' })
    // 两条都按 queue 模式发原文(与输入框发送同一条上游 RPC)
    expect(rec.sent).toEqual([
      { sessionId: 'session-bridge', text: '读第 16 份文档' },
      { sessionId: 'session-stored', text: '读第 16 份文档' },
    ])
  })

  it('桥里的 id 是子会话时跳过,继续回退(参谋面板不抢执行面)', async () => {
    const rec = makePorts()
    rec.bridged = 'parent--adviser-1'
    rec.stored = 'parent'
    rec.subagents.add('parent--adviser-1')
    const bridge = createTenantRunBridge(rec.ports)
    expect(await bridge.run('继续')).toEqual({ ok: true, sessionId: 'parent' })
    expect(rec.sent.map(row => row.sessionId)).toEqual(['parent'])
  })

  it('显式会话优先;显式是子会话 → fail-closed(不退回落)', async () => {
    const rec = makePorts()
    rec.bridged = 'parent'
    rec.subagents.add('child')
    const bridge = createTenantRunBridge(rec.ports)
    expect(await bridge.run('继续', { sessionId: 'child' }))
      .toEqual({ ok: false, code: 'subagent', message: '子会话不是执行面' })
    expect(rec.sent).toEqual([])

    expect(await bridge.run('继续', { sessionId: 'other' })).toEqual({ ok: true, sessionId: 'other' })
  })

  it('没有任何可用会话 → no-session(不猜、不建会话)', async () => {
    const rec = makePorts()
    const bridge = createTenantRunBridge(rec.ports)
    expect(await bridge.run('继续')).toEqual({
      ok: false,
      code: 'no-session',
      message: '先打开一个对话再执行',
    })
    expect(rec.sent).toEqual([])
  })
})

describe('tenant-run:输入与失败', () => {
  it('空指令/超长指令拒发(trim 后判定)', async () => {
    const rec = makePorts()
    rec.bridged = 's1'
    const bridge = createTenantRunBridge(rec.ports)
    expect((await bridge.run('   ')).code).toBe('empty')
    expect((await bridge.run('x'.repeat(TENANT_RUN_MAX_CHARS + 1))).code).toBe('empty')
    expect(rec.sent).toEqual([])
  })

  it('发送被拒/抛错 → prompt-failed 并带原因(绝不 reject)', async () => {
    const rec = makePorts()
    rec.bridged = 's1'
    const bridge = createTenantRunBridge(rec.ports)

    rec.failSend = 'session/agent-busy'
    expect(await bridge.run('继续')).toEqual({
      ok: false,
      code: 'prompt-failed',
      message: 'session/agent-busy',
    })

    rec.failSend = undefined
    rec.throwOnSend = new Error('boom')
    expect(await bridge.run('继续')).toEqual({ ok: false, code: 'prompt-failed', message: 'boom' })
  })

  it('reveal 默认执行一次;显式 reveal:false 跳过;reveal 抛错不影响成功', async () => {
    const rec = makePorts()
    rec.bridged = 's1'
    const bridge = createTenantRunBridge(rec.ports)

    expect((await bridge.run('继续')).ok).toBe(true)
    expect(rec.revealed).toEqual(['s1'])

    expect((await bridge.run('继续', { reveal: false })).ok).toBe(true)
    expect(rec.revealed).toEqual(['s1'])

    const throwing = createTenantRunBridge({ ...rec.ports, reveal: () => { throw new Error('no layout') } })
    expect(await throwing.run('继续')).toEqual({ ok: true, sessionId: 's1' })
  })
})
