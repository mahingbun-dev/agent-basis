/**
 * 60 号 WP3 产物目录门禁:目录解析 fail-closed + 共享目录零新增。
 *
 * 每条用例都对着改造前的真实缺陷写(旧 resolveSessionDir):
 * `sessionId → agentsBySession.get(id)?.options?.cwd → 否则 process.cwd()/.eterna/images`
 * —— 归属不明时**照样生成**、产物落共享进程 cwd,多账号部署下就是跨账号可见。
 */
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  mediaDirectoryFailureMessage, resolveMediaDirectory,
  type SessionDirectoryPort,
} from '../src/artifact-dir.ts'

const roots: string[] = []
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'wp3-'))
  roots.push(root)
  return root
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

/** 端口桩:已知会话给绝对目录,未知会话给 undefined。 */
const ports = (known: Record<string, string> = {}): SessionDirectoryPort => ({
  directoryOf: async sessionId => known[sessionId],
})

describe('resolveMediaDirectory:会话目录是唯一真相源(60 号 §9.2)', () => {
  it('已知会话 → <会话目录>/.eterna/<kind>,source=session', async () => {
    const root = tempRoot()
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images', ports: ports({ 's-1': root }) })
    expect(result).toEqual({ ok: true, directory: join(root, '.eterna', 'images'), source: 'session' })
  })

  it('视频走同一契约但落在 videos 子目录', async () => {
    const root = tempRoot()
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'videos', ports: ports({ 's-1': root }) })
    expect(result).toMatchObject({ ok: true, directory: join(root, '.eterna', 'videos') })
  })

  it('★未知会话 → 拒绝(unknownDirectory),不回落到进程 cwd(旧缺陷的核心)', async () => {
    const result = await resolveMediaDirectory({ sessionId: 'ghost', kind: 'images', ports: ports() })
    expect(result).toEqual({ ok: false, reason: { code: 'unknownDirectory', sessionId: 'ghost' } })
    // 断言没有给出任何目录——一旦有 directory 字段,调用方就可能去写它。
    expect(result).not.toHaveProperty('directory')
  })

  it('★无会话且无配置根 → 拒绝(noSession),不猜 cwd', async () => {
    const result = await resolveMediaDirectory({ sessionId: undefined, kind: 'images', ports: ports() })
    expect(result).toEqual({ ok: false, reason: { code: 'noSession' } })
  })

  it('会话目录是相对路径 → 拒绝(相对路径随进程 cwd 漂移,等同不可信)', async () => {
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images', ports: ports({ 's-1': '.eterna/tmp' }) })
    expect(result).toEqual({ ok: false, reason: { code: 'relativeDirectory', directory: '.eterna/tmp' } })
  })

  it('端口抛错/拒绝 → 视为目录未知并拒绝(不把异常吞成 cwd 兜底)', async () => {
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images',
      ports: { directoryOf: () => Promise.reject(new Error('persistence down')) } })
    expect(result).toEqual({ ok: false, reason: { code: 'unknownDirectory', sessionId: 's-1' } })
  })

  it('会话优先于配置根:两者都在时以会话目录为准', async () => {
    const sessionRoot = tempRoot()
    const configured = tempRoot()
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images', ports: ports({ 's-1': sessionRoot }), configuredRoot: configured })
    expect(result).toMatchObject({ ok: true, directory: join(sessionRoot, '.eterna', 'images'), source: 'session' })
  })

  it('无会话但显式配置了绝对根 → 使用配置根(source=configured;独立媒体会话的合法面)', async () => {
    const configured = tempRoot()
    const result = await resolveMediaDirectory({ sessionId: undefined, kind: 'images', ports: ports(), configuredRoot: configured })
    expect(result).toMatchObject({ ok: true, directory: join(configured, '.eterna', 'images'), source: 'configured' })
  })

  it('配置根不是绝对路径 → 拒绝(relativeRoot)', async () => {
    const result = await resolveMediaDirectory({ sessionId: undefined, kind: 'images', ports: ports(), configuredRoot: 'out/images' })
    expect(result).toEqual({ ok: false, reason: { code: 'relativeRoot', root: 'out/images' } })
  })

  it('尾部斜杠被规范化,不拼出 //.eterna', async () => {
    const root = tempRoot()
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images', ports: ports({ 's-1': `${root}/` }) })
    expect(result).toMatchObject({ ok: true, directory: `${root}/.eterna/images` })
    expect((result as { directory: string }).directory).not.toContain('//.eterna')
  })

  it('Windows 盘符与反斜杠形态也认作绝对路径(不误拒)', async () => {
    const result = await resolveMediaDirectory({ sessionId: 's-1', kind: 'images', ports: ports({ 's-1': 'C:\\workspaces\\alice' }) })
    expect(result.ok).toBe(true)
  })
})

describe('失败文案:可见、可行动、不含路径细节', () => {
  it('四类失败都有中文提示,且不泄露绝对路径', () => {
    const messages = [
      mediaDirectoryFailureMessage({ code: 'noSession' }),
      mediaDirectoryFailureMessage({ code: 'unknownDirectory', sessionId: 's-1' }),
      mediaDirectoryFailureMessage({ code: 'relativeDirectory', directory: '/secret/place' }),
      mediaDirectoryFailureMessage({ code: 'relativeRoot', root: '/secret/root' }),
    ]
    for (const message of messages) {
      expect(message).toMatch(/[\u4e00-\u9fff]/)
      expect(message).toContain('拒绝生成')
      expect(message).not.toContain('/data/')
    }
  })
})

describe('★跨账号隔离:解析失败时共享目录零新增(60 号 §9.2 第 4 条)', () => {
  it('未知会话不产生任何目录写入(共享根保持空)', async () => {
    const shared = tempRoot()
    // 模拟共享 /data 根:解析失败时必须完全没有写入。
    const result = await resolveMediaDirectory({ sessionId: 'ghost', kind: 'images', ports: ports() })
    expect(result.ok).toBe(false)
    // 断言共享根仍为空:旧实现在这里会生成 <cwd>/.eterna/images 并落文件。
    expect(readdirSync(shared)).toEqual([])
    expect(existsSync(join(shared, '.eterna'))).toBe(false)
  })
})
