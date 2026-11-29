import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDomainExpertTools, TOOL_NAMES } from '../src/tools.ts'
import type { TenantArtifactsFace } from '../src/paths.ts'

interface CallableTool {
  execute(args: unknown, exec: unknown): Promise<unknown>
}

interface Harness {
  readonly userRoot: string
  readonly ctx: unknown
  readonly calls: Array<{ dirName: string; name?: string }>
  tool(name: string): CallableTool
}

function harness(installResult: { ok: boolean; error?: string } = { ok: true }): Harness {
  const userRoot = mkdtempSync(join(tmpdir(), 'eterna-domain-expert-tools-'))
  const calls: Array<{ dirName: string; name?: string }> = []
  const artifacts: TenantArtifactsFace = {
    pathsForSession: (sessionId: string) => sessionId === 's1' ? { userRoot, pluginsRoot: join(userRoot, 'plugins') } : undefined,
    installForSession: async (_sessionId, opts) => {
      calls.push(opts)
      return installResult.ok
        ? {
          ok: true,
          pluginId: `user:alice:${opts.dirName}`,
          mount: { ok: true, tools: [`user_alice_${opts.dirName}_status`], presets: [`user:1:${opts.dirName}`], skills: ['legal-expert-playbook'] },
        }
        : { ok: false, error: installResult.error ?? '装载失败' }
    },
    listForSession: () => [],
  }
  const ctx = { reflect: { get: (name: string): unknown => name === 'eternaTenantArtifacts' ? artifacts : undefined } }
  const definitions = createDomainExpertTools({ ctx })
  return {
    userRoot,
    ctx,
    calls,
    tool(name: string): CallableTool {
      const found = definitions.find(definition => definition.name === name)
      if (found === undefined) throw new Error(`tool not found: ${name}`)
      return found
    },
  }
}

const EXEC = { agent: { session: { id: 's1' } }, signal: new AbortController().signal }
const EXEC_NO_SESSION = { agent: undefined, signal: new AbortController().signal }

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}

describe('domain_pack_init / validate', () => {
  it('生成骨架并通过校验', async () => {
    const h = harness()
    const init = asRecord(await h.tool(TOOL_NAMES.init).execute({
      slug: 'legal-expert',
      name: '法律顾问',
      description: '合同审阅',
    }, EXEC))
    expect(init.ok).toBe(true)
    const dir = init.dir as string
    expect(existsSync(join(dir, 'package.json'))).toBe(true)
    const validated = asRecord(await h.tool(TOOL_NAMES.validate).execute({ slug: 'legal-expert' }, EXEC))
    expect(validated.ok).toBe(true)
    expect(validated.presets).toEqual(['legal-expert'])
  })

  it('无会话身份 → no-session', async () => {
    const h = harness()
    const result = asRecord(await h.tool(TOOL_NAMES.validate).execute({ slug: 'legal-expert' }, EXEC_NO_SESSION))
    expect(result.ok).toBe(false)
    expect(result.code).toBe('no-session')
  })
})

describe('domain_pack_write / read', () => {
  it('包内写入与读取;路径逃逸拒绝', async () => {
    const h = harness()
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    const write = asRecord(await h.tool(TOOL_NAMES.write).execute({
      slug: 'legal-expert',
      path: 'notes.md',
      content: '# note',
    }, EXEC))
    expect(write.ok).toBe(true)
    const read = asRecord(await h.tool(TOOL_NAMES.read).execute({ slug: 'legal-expert', path: 'notes.md' }, EXEC))
    expect(read.content).toBe('# note')
    const escape = asRecord(await h.tool(TOOL_NAMES.write).execute({
      slug: 'legal-expert',
      path: '../escape.md',
      content: 'x',
    }, EXEC))
    expect(escape.ok).toBe(false)
    expect(escape.code).toBe('path-escape')
  })
})

describe('domain_pack_install', () => {
  it('校验失败拒绝安装', async () => {
    const h = harness()
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    writeFileSync(join(h.userRoot, 'domain-packs', 'legal-expert', 'skills', 'legal-expert-playbook', 'SKILL.md'), '---\nname: wrong\n---\n')
    const result = asRecord(await h.tool(TOOL_NAMES.install).execute({ slug: 'legal-expert' }, EXEC))
    expect(result.ok).toBe(false)
    expect(result.code).toBe('validation-failed')
    expect(h.calls).toHaveLength(0)
  })

  it('校验通过后复制到 plugins 并调用 access 安装面', async () => {
    const h = harness()
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    const result = asRecord(await h.tool(TOOL_NAMES.install).execute({ slug: 'legal-expert' }, EXEC))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(join(h.userRoot, 'plugins', 'legal-expert', 'package.json'))).toBe(true)
    expect(h.calls).toEqual([{ dirName: 'legal-expert', name: 'legal-expert' }])
    expect(result.presets).toEqual(['user:1:legal-expert'])
    expect(String(result.warning)).toContain('无法恢复')
  })

  it('目标已存在且未 overwrite → dest-exists', async () => {
    const h = harness()
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    const first = asRecord(await h.tool(TOOL_NAMES.install).execute({ slug: 'legal-expert' }, EXEC))
    expect(first.ok).toBe(true)
    const second = asRecord(await h.tool(TOOL_NAMES.install).execute({ slug: 'legal-expert' }, EXEC))
    expect(second.ok).toBe(false)
    expect(second.code).toBe('dest-exists')
  })
})

describe('domain_pack_list', () => {
  it('列出创作区与已安装行', async () => {
    const h = harness()
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    const result = asRecord(await h.tool(TOOL_NAMES.list).execute({}, EXEC))
    expect(result.ok).toBe(true)
    expect((result.packs as Array<{ slug: string }>).map(pack => pack.slug)).toEqual(['legal-expert'])
  })
})

describe('工具面形状', () => {
  it('六个工具名齐备,且骨架写入的是纯 JS 入口', async () => {
    const h = harness()
    const definitions = createDomainExpertTools({ ctx: h.ctx })
    expect(definitions.map(definition => definition.name).sort()).toEqual([
      TOOL_NAMES.init,
      TOOL_NAMES.install,
      TOOL_NAMES.list,
      TOOL_NAMES.read,
      TOOL_NAMES.validate,
      TOOL_NAMES.write,
    ].sort())
    await h.tool(TOOL_NAMES.init).execute({ slug: 'legal-expert', name: '法律顾问', description: '合同审阅' }, EXEC)
    expect(readFileSync(join(h.userRoot, 'domain-packs', 'legal-expert', 'index.js'), 'utf8')).toContain('export function apply(ctx)')
  })
})
