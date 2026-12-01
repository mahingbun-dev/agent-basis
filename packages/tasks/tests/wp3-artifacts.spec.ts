/**
 * 60 号 WP3(§9.2/§9.3):ArtifactResolver——产物目录的账号域解析。
 *
 * 验收口径(FS-01/FS-03/FS-04):
 * - 产物恒落本账号工作区,worker 落本 Ticket 的 `.eterna/<kind>`;
 * - 解析失败一律显式错误,绝不回落 cwd / 共享目录;
 * - 跨账号猜 session id 或越界路径不得解析成功。
 */
import { describe, expect, it } from 'vitest'
import { ArtifactResolver, artifactFailureMessage, type ArtifactResolutionFailure } from '../src/executor/artifacts.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { masterSessionId } from '../src/session/sessions.ts'

const ROOT = '/srv/workspaces'
const workspaces: Record<string, string> = {
  [masterSessionId('alice')]: 'alice',
  [masterSessionId('bob')]: 'bob',
  'session-alice-plain': 'alice',
}

/** 工单目录:只存在于各自账号下。 */
const ticketDirs: Record<string, string> = {
  'alice/T-1': `${ROOT}/alice/.ticket/T-1`,
  'bob/T-1': `${ROOT}/bob/.ticket/T-1`,
}

const resolverOf = (overrides: Partial<ConstructorParameters<typeof ArtifactResolver>[0]> = {}) =>
  new ArtifactResolver({
    sessionWorkspace: (sessionId) => {
      const realm = workspaces[sessionId]
      return realm === undefined ? undefined : { realm, workspaceRoot: `${ROOT}/${realm}` }
    },
    ticketDirectory: (realm, ticketId) => ticketDirs[`${realm}/${ticketId}`],
    ...overrides,
  })

describe('worker 会话(§9.2-1)', () => {
  it('带 realm 的 worker 会话落本账号该工单的 .eterna/<kind>', () => {
    const resolver = resolverOf()
    const result = resolver.resolve({ id: workerSessionId('T-1', 'alice') }, 'images')
    expect(result).toEqual({ ok: true, realm: 'alice', directory: `${ROOT}/alice/.ticket/T-1/.eterna/images`, kind: 'images' })
  })

  it('★两账号同名 ticketId 各自落自己的目录(不串)', () => {
    const resolver = resolverOf()
    const a = resolver.resolve({ id: workerSessionId('T-1', 'alice') }, 'videos')
    const b = resolver.resolve({ id: workerSessionId('T-1', 'bob') }, 'videos')
    expect(a.ok && a.directory).toBe(`${ROOT}/alice/.ticket/T-1/.eterna/videos`)
    expect(b.ok && b.directory).toBe(`${ROOT}/bob/.ticket/T-1/.eterna/videos`)
  })

  it('工单在该账号下不存在 → unknownTicket(不猜、不回落别处)', () => {
    const resolver = resolverOf()
    const result = resolver.resolve({ id: workerSessionId('T-404', 'alice') }, 'images')
    expect(result.ok ? undefined : result.failure).toEqual({ code: 'unknownTicket', realm: 'alice', ticketId: 'T-404' })
  })

  it('旧形态 worker id 无 realm:归属不明即 noAccount(不猜账号)', () => {
    const resolver = resolverOf()
    // 旧形态 `worker-T-1` 不在会话归属表里 → 账号不可解析,直接失败。
    const result = resolver.resolve({ id: workerSessionId('T-1') }, 'images')
    expect(result.ok ? undefined : result.failure).toEqual({ code: 'noAccount', sessionId: workerSessionId('T-1') })
    // 归属表明确给它账号时,走该账号的工单目录(兼容层语义)。
    const tolerant = resolverOf({ sessionWorkspace: sessionId => sessionId === workerSessionId('T-1')
      ? { realm: 'alice', workspaceRoot: `${ROOT}/alice` } : undefined })
    const legacy = tolerant.resolve({ id: workerSessionId('T-1') }, 'images')
    expect(legacy.ok && legacy.directory).toBe(`${ROOT}/alice/.ticket/T-1/.eterna/images`)
  })

  it('★工单目录越出账号工作区 → outsideWorkspace(纵深防御)', () => {
    const resolver = resolverOf({
      ticketDirectory: () => '/data/.eterna/shared/ticket',
    })
    const result = resolver.resolve({ id: workerSessionId('T-1', 'alice') }, 'images')
    expect(result.ok ? undefined : result.failure).toEqual({ code: 'outsideWorkspace', realm: 'alice', path: '/data/.eterna/shared/ticket' })
  })
})

describe('media 子代理(§9.2-2)', () => {
  it('父会话是 worker → 落同一 Ticket 的同一目录', () => {
    const parent = workerSessionId('T-1', 'alice')
    const resolver = resolverOf({ parentSession: sessionId => sessionId === 'subagent-1' ? parent : undefined })
    const viaChild = resolver.resolve({ id: 'subagent-1' }, 'images')
    const viaParent = resolver.resolve({ id: parent }, 'images')
    expect(viaChild).toEqual(viaParent)
    expect(viaChild.ok && viaChild.directory).toBe(`${ROOT}/alice/.ticket/T-1/.eterna/images`)
  })

  it('父会话不是 worker → 按自身会话归属(§9.2-3),不误落父路径', () => {
    const resolver = resolverOf({ parentSession: () => masterSessionId('bob') })
    const result = resolver.resolve({ id: 'subagent-2' }, 'images')
    // subagent-2 本身不在归属表 → noAccount(不因父是 master 就借用其工作区)。
    expect(result.ok ? undefined : result.failure).toEqual({ code: 'noAccount', sessionId: 'subagent-2' })
  })
})

describe('独立会话与失败面(§9.2-3/4)', () => {
  it('独立媒体会话落该账号工作区的 .artifacts/<kind>', () => {
    const resolver = resolverOf()
    const result = resolver.resolve({ id: 'session-alice-plain' }, 'images')
    expect(result).toEqual({ ok: true, realm: 'alice', directory: `${ROOT}/alice/.artifacts/images`, kind: 'images' })
  })

  it('无会话身份 / 无账号归属:显式失败,绝不回落到 cwd', () => {
    const resolver = resolverOf()
    expect(resolver.resolve(undefined, 'images').ok ? undefined : true).toBe(true)
    expect(resolver.resolve({}, 'images').ok).toBe(false)
    const nobody = resolverOf({ sessionWorkspace: () => undefined })
    expect(nobody.resolve({ id: 'session-x' }, 'images').ok).toBe(false)
  })

  it('每种失败都有中文可行动文案', () => {
    const failures: ArtifactResolutionFailure[] = [
      { code: 'noSession' },
      { code: 'unknownTicket', realm: 'alice', ticketId: 'T-9' },
      { code: 'noExecutionDirectory', ticketId: 'T-9' },
      { code: 'noAccount', sessionId: 's-1' },
      { code: 'outsideWorkspace', realm: 'alice', path: '/data/x' },
    ]
    for (const failure of failures) {
      const message = artifactFailureMessage(failure)
      expect(message.length).toBeGreaterThan(0)
      expect(message).not.toContain('bob')
    }
  })
})
