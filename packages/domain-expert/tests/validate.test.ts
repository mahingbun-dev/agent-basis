import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { scaffoldPack } from '../src/scaffold.ts'
import { parseSkillFrontmatter, validatePackDir } from '../src/validate.ts'

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'eterna-domain-expert-'))
}

function scaffold(root: string, slug = 'legal-expert'): string {
  const result = scaffoldPack(root, {
    slug,
    name: '法律顾问',
    description: '合同法与采购合规审阅；不替代正式法律意见。',
    purpose: '为采购团队审阅框架合同。',
  })
  expect(result.ok, result.error).toBe(true)
  return result.dir as string
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
}

function writeManifest(dir: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function presetOf(manifest: Record<string, unknown>): Record<string, unknown> {
  const dsh = manifest.dsh as { presets: Record<string, unknown>[] }
  return dsh.presets[0] as Record<string, unknown>
}

describe('validatePackDir', () => {
  it('骨架零错误,且技能 frontmatter 可被解析', () => {
    const dir = scaffold(tempRoot())
    const result = validatePackDir(dir)
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.presets.map(preset => preset.id)).toEqual(['legal-expert'])
  })

  it('缺少 package.json → PACK001', () => {
    const dir = tempRoot()
    const result = validatePackDir(dir)
    expect(result.ok).toBe(false)
    expect(result.issues.some(issue => issue.code === 'PACK001')).toBe(true)
  })

  it('main 指向 TS → PACK002', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    manifest.main = 'index.ts'
    writeManifest(dir, manifest)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK002')).toBe(true)
  })

  it('控制面插件行 → PACK004', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    const preset = presetOf(manifest)
    preset.plugins = [
      ...(preset.plugins as unknown[]),
      { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' },
    ]
    writeManifest(dir, manifest)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK004' && issue.message.includes('控制面'))).toBe(true)
  })

  it('技能 frontmatter 多行 → PACK005', () => {
    const dir = scaffold(tempRoot())
    writeFileSync(join(dir, 'skills', 'legal-expert-playbook', 'SKILL.md'), `---
name: legal-expert-playbook
description: >
  多行描述
---

# x
`)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK005')).toBe(true)
  })

  it('技能 name 与目录名不一致 → PACK005', () => {
    const dir = scaffold(tempRoot())
    writeFileSync(join(dir, 'skills', 'legal-expert-playbook', 'SKILL.md'), `---
name: other-name
description: 合法描述
---

# x
`)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK005' && issue.message.includes('目录名'))).toBe(true)
  })

  it('persona 越出包目录 → PACK008', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    presetOf(manifest).persona = '../persona.md'
    writeManifest(dir, manifest)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK008')).toBe(true)
  })

  it('MCP 明文凭据 → PACK007', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    const preset = presetOf(manifest)
    preset.plugins = [
      ...(preset.plugins as unknown[]),
      {
        id: 'erp-mcp',
        name: '@deepseek-ai/dsh-mcp-client',
        config: {
          serverName: 'erp',
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer abcdefghijklmnop' },
        },
      },
    ]
    writeManifest(dir, manifest)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK007' && issue.message.includes('明文凭据') && issue.message.includes('个人 MCP'))).toBe(true)
  })

  it('免凭据 MCP 行通过校验', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    const preset = presetOf(manifest)
    preset.plugins = [
      ...(preset.plugins as unknown[]),
      {
        id: 'demo-mcp',
        name: '@deepseek-ai/dsh-mcp-client',
        config: {
          serverName: 'demo',
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          failOnStartupError: false,
        },
      },
    ]
    writeManifest(dir, manifest)
    expect(validatePackDir(dir).ok).toBe(true)
  })

  it('MCP 凭据模板 / expandTemplates / oauth → PACK007(rc.2 全局凭据越权)', () => {
    for (const config of [
      {
        serverName: 'erp',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${credential:ERP_TOKEN}' },
      },
      {
        serverName: 'erp',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        expandTemplates: true,
      },
      {
        serverName: 'erp',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        oauth: { credentialKey: 'mcp-client/erp' },
      },
      {
        serverName: 'erp',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '${secret:ERP_TOKEN}'],
      },
    ]) {
      const dir = scaffold(tempRoot())
      const manifest = readManifest(dir)
      const preset = presetOf(manifest)
      preset.plugins = [
        ...(preset.plugins as unknown[]),
        { id: 'erp-mcp', name: '@deepseek-ai/dsh-mcp-client', config },
      ]
      writeManifest(dir, manifest)
      const result = validatePackDir(dir)
      expect(result.issues.some(issue => issue.code === 'PACK007' && issue.message.includes('个人 MCP'))).toBe(true)
    }
  })

  it('dsh.client / dsh.bundle → PACK003', () => {
    const dir = scaffold(tempRoot())
    const manifest = readManifest(dir)
    manifest.dsh = { ...(manifest.dsh as Record<string, unknown>), client: { platform: 'web' } }
    writeManifest(dir, manifest)
    const result = validatePackDir(dir)
    expect(result.issues.some(issue => issue.code === 'PACK003')).toBe(true)
  })
})

describe('parseSkillFrontmatter', () => {
  it('单行字段通过;未闭合报错', () => {
    const ok = parseSkillFrontmatter('---\nname: a\ndescription: b\n---\n# x\n')
    expect(ok.error).toBeUndefined()
    expect(ok.fields.get('description')).toBe('b')
    expect(parseSkillFrontmatter('---\nname: a\n').error).toBeDefined()
  })

  it('缩进字段被拒(metadata 块)', () => {
    const parsed = parseSkillFrontmatter('---\nname: a\ndescription: b\nmetadata:\n  evo: 1\n---\n')
    expect(parsed.error).toBeDefined()
  })
})

describe('scaffoldPack', () => {
  it('目录已存在时拒绝覆盖', () => {
    const root = tempRoot()
    const first = scaffoldPack(root, { slug: 'legal-expert', name: '法律顾问', description: '审阅合同' })
    expect(first.ok).toBe(true)
    const second = scaffoldPack(root, { slug: 'legal-expert', name: '法律顾问', description: '审阅合同' })
    expect(second.ok).toBe(false)
    expect(second.error).toContain('已存在')
  })

  it('ui 需求写入 README 的个人层限制', () => {
    const root = tempRoot()
    const result = scaffoldPack(root, {
      slug: 'legal-expert',
      name: '法律顾问',
      description: '审阅合同',
      interaction: 'ui',
    })
    expect(result.ok).toBe(true)
    const readme = readFileSync(join(result.dir as string, 'README.md'), 'utf8')
    expect(readme).toContain('dsh.client')
    expect(readme).toContain('管理员 bundle')
  })

  it('slug 非法直接拒绝', () => {
    const result = scaffoldPack(tempRoot(), { slug: 'Bad Slug', name: 'x', description: 'y' })
    expect(result.ok).toBe(false)
  })
})

describe('骨架完整性', () => {
  it('生成的文件全部存在且 index.js 可解析为模块文本', () => {
    const dir = scaffold(tempRoot())
    for (const relative of ['package.json', 'index.js', 'persona.md', 'README.md', 'skills/legal-expert-playbook/SKILL.md']) {
      expect(() => readFileSync(join(dir, relative), 'utf8')).not.toThrow()
    }
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toContain('export function apply(ctx)')
  })

  it('目录名不是 slug 只提示不阻断(安装时按插件目录名处理)', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'domain-packs', 'NotSlug'), { recursive: true })
    writeFileSync(join(root, 'domain-packs', 'NotSlug', 'package.json'), JSON.stringify({
      name: 'x',
      main: 'index.js',
      dsh: { presets: [{ id: 'not-slug', plugins: [{ name: '@deepseek-ai/dsh-tool-fs' }] }] },
    }))
    writeFileSync(join(root, 'domain-packs', 'NotSlug', 'index.js'), 'export function apply() {}')
    const result = validatePackDir(join(root, 'domain-packs', 'NotSlug'))
    expect(result.issues.some(issue => issue.code === 'PACK009')).toBe(true)
  })
})
