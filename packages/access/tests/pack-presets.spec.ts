import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  containsForeignPersonalPreset,
  personalPresetOwner,
  presetDefinitionOf,
  readPackPresets,
  skillNamesOf,
  type NormalizedPackPreset,
} from '../src/pack-presets.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eterna-pack-presets-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function writePack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  writeFileSync(join(dir, 'persona.md'), '# 法律顾问\n\n你只做合同审阅。\n')
  mkdirSync(join(dir, 'skills', 'contract-review'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'contract-review', 'SKILL.md'), '---\nname: contract-review\ndescription: 合同审阅\n---\n# x\n')
  writeFileSync(join(dir, 'index.js'), 'export function apply() {}\n')
  const preset = {
    id: 'legal',
    name: '法律顾问',
    description: '合同审阅',
    order: 10,
    persona: './persona.md',
    skills: ['./skills'],
    plugins: [{ id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' }],
    ...overrides,
  }
  const manifest = {
    name: 'domain-expert-legal',
    main: 'index.js',
    dsh: { presets: [preset] },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  return manifest
}

function presetsOf(manifest: Record<string, unknown>): readonly NormalizedPackPreset[] {
  const result = readPackPresets(dir, manifest)
  expect(typeof result).not.toBe('string')
  return (result as { presets: readonly NormalizedPackPreset[] }).presets
}

describe('readPackPresets', () => {
  it('读取 persona 与技能目录(相对路径 → 绝对)', () => {
    const manifest = writePack()
    const presets = presetsOf(manifest)
    expect(presets).toHaveLength(1)
    expect(presets[0]?.slug).toBe('legal')
    expect(presets[0]?.personaText).toContain('合同审阅')
    expect(presets[0]?.skillDirs).toEqual([join(dir, 'skills')])
    expect(skillNamesOf(presets[0]?.skillDirs ?? [])).toEqual(['contract-review'])
  })

  it('无 dsh.presets → 空表', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dsh: {} }))
    const result = readPackPresets(dir, { name: 'x', dsh: {} })
    expect(result).toEqual({ presets: [] })
  })

  it('控制面插件被拒', () => {
    const manifest = writePack({ plugins: [{ name: '@deepseek-ai/dsh-plugin-manager/tools' }] })
    const result = readPackPresets(dir, manifest)
    expect(typeof result).toBe('string')
    expect(result).toEqual(expect.stringContaining('控制面'))
  })

  it('个人预设 MCP 行:免凭据放行;模板 / expandTemplates / oauth 被拒(全局凭据跨账号越权)', () => {
    const ok = readPackPresets(dir, writePack({
      plugins: [{
        id: 'demo-mcp',
        name: '@deepseek-ai/dsh-mcp-client',
        config: { serverName: 'demo', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      }],
    }))
    expect(typeof ok).not.toBe('string')

    for (const config of [
      { serverName: 'erp', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${credential:DEEPSEEK_API_KEY}' } },
      { serverName: 'erp', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', expandTemplates: true },
      { serverName: 'erp', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', oauth: { credentialKey: 'mcp-client/erp' } },
      { serverName: 'erp', transport: 'stdio', command: 'npx', args: ['${secret:X}'] },
    ]) {
      const manifest = writePack({ plugins: [{ id: 'erp-mcp', name: '@deepseek-ai/dsh-mcp-client', config }] })
      const result = readPackPresets(dir, manifest)
      expect(typeof result).toBe('string')
      expect(result).toEqual(expect.stringContaining('个人 MCP'))
    }
  })

  it('persona 越出包目录被拒', () => {
    const manifest = writePack({ persona: '../persona.md' })
    const result = readPackPresets(dir, manifest)
    expect(typeof result).toBe('string')
    expect(result).toEqual(expect.stringContaining('persona'))
  })

  it('技能目录越出包目录被拒', () => {
    const manifest = writePack({ skills: ['../skills'] })
    const result = readPackPresets(dir, manifest)
    expect(typeof result).toBe('string')
    expect(result).toEqual(expect.stringContaining('skills'))
  })

  it('预设 id 非法 / 重复 / 超量被拒', () => {
    expect(typeof readPackPresets(dir, { dsh: { presets: [{ id: 'Bad Id', plugins: [{ name: 'x' }] }] } })).toBe('string')
    expect(typeof readPackPresets(dir, { dsh: { presets: [
      { id: 'a', plugins: [{ name: 'x' }] },
      { id: 'a', plugins: [{ name: 'x' }] },
    ] } })).toBe('string')
    expect(typeof readPackPresets(dir, { dsh: { presets: [
      { id: 'a', plugins: [{ name: 'x' }] },
      { id: 'b', plugins: [{ name: 'x' }] },
      { id: 'c', plugins: [{ name: 'x' }] },
      { id: 'd', plugins: [{ name: 'x' }] },
    ] } })).toBe('string')
  })
})

describe('presetDefinitionOf', () => {
  it('改写 id/名称/order 并补齐 persona/skill-filesystem/tool-skill', () => {
    const manifest = writePack()
    const preset = presetsOf(manifest)[0]
    expect(preset).toBeDefined()
    const definition = presetDefinitionOf(preset!, 7)
    expect(definition.id).toBe('user:7:legal')
    expect(definition.name).toBe('个人 · 法律顾问')
    expect(definition.order).toBe(500)
    const plugins = definition.plugins as Array<{ id?: string; name: string; config?: Record<string, unknown> }>
    expect(plugins.map(row => row.name)).toEqual([
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-persona',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-tool-skill',
    ])
    const persona = plugins.find(row => row.name === '@deepseek-ai/dsh-persona')
    expect(String(persona?.config?.prefix)).toContain('合同审阅')
    const filesystem = plugins.find(row => row.name === '@deepseek-ai/dsh-skill-filesystem')
    expect(filesystem?.config?.providerName).toBe('pack-7-legal')
    expect(filesystem?.config?.customSkillDirs).toEqual([join(dir, 'skills')])
  })

  it('已有 skill-filesystem 行时只并入目录,不重复插入', () => {
    const manifest = writePack({
      plugins: [{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { providerName: 'mine' } }],
    })
    const definition = presetDefinitionOf(presetsOf(manifest)[0]!, 7)
    const plugins = definition.plugins as Array<{ name: string; config?: Record<string, unknown> }>
    expect(plugins.filter(row => row.name === '@deepseek-ai/dsh-skill-filesystem')).toHaveLength(1)
    expect(plugins.find(row => row.name === '@deepseek-ai/dsh-skill-filesystem')?.config?.customSkillDirs)
      .toEqual([join(dir, 'skills')])
  })
})

describe('个人预设 id / 默认值扫描', () => {
  it('personalPresetOwner 只认 user:<数字>:', () => {
    expect(personalPresetOwner('user:7:legal')).toBe(7)
    expect(personalPresetOwner('user:abc:legal')).toBeUndefined()
    expect(personalPresetOwner('user:0:x')).toBeUndefined()
    expect(personalPresetOwner('standard')).toBeUndefined()
    expect(personalPresetOwner('user:7')).toBeUndefined()
  })

  it('containsForeignPersonalPreset 递归识别他人预设', () => {
    expect(containsForeignPersonalPreset({ selectedDefault: 'user:8:x' }, 7)).toBe(true)
    expect(containsForeignPersonalPreset({ selectedDefault: 'user:7:x' }, 7)).toBe(false)
    expect(containsForeignPersonalPreset({ nested: [{ value: 'user:9:x' }] }, 7)).toBe(true)
    expect(containsForeignPersonalPreset({ selectedDefault: 'standard' }, 7)).toBe(false)
  })
})
