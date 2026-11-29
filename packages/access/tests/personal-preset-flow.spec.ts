/**
 * 个人领域包全链(2026-11-30):真实 UserStore + T6 装载器 + access 产物服务。
 * 覆盖「记账 → 装载 → 注册个人预设 → 列表可见 → 停用注销」的集成路径。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTenantArtifacts } from '../src/artifacts-service.ts'
import { UserStore } from '../src/store.ts'
import type { TenantDeps } from '../src/tenant.ts'
import { installPersonalPlugin } from '../src/user-plugins.ts'
import {
  createTenantPluginLoader,
  type TenantPluginPresetsFace,
  type TenantPluginToolsFace,
} from '../src/tenant-plugins.ts'

let root: string
let store: UserStore

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eterna-personal-preset-flow-'))
  store = new UserStore(join(root, 'users.db'))
  store.seedAdmin('alice', 'password123')
})
afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

function writePack(dir: string): void {
  mkdirSync(join(dir, 'skills', 'contract-review'), { recursive: true })
  writeFileSync(join(dir, 'persona.md'), '# 法律顾问\n')
  writeFileSync(join(dir, 'skills', 'contract-review', 'SKILL.md'), '---\nname: contract-review\ndescription: 合同审阅\n---\n# x\n')
  writeFileSync(join(dir, 'index.js'), 'export function apply(ctx) { ctx.tools.register({ name: "legal_status", description: "d", parameters: {}, output: { schema: { type: "string" }, render: () => [] }, execute() { return "ok" } }) }\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'domain-expert-legal',
    type: 'module',
    main: 'index.js',
    dsh: {
      presets: [{
        id: 'legal',
        name: '法律顾问',
        description: '合同审阅',
        persona: './persona.md',
        skills: ['./skills'],
        plugins: [{ name: '@deepseek-ai/dsh-tool-fs' }],
      }],
    },
  }))
}

function toolsFace(): TenantPluginToolsFace {
  return { register: () => () => {} }
}

function presetsRecorder(): { face: TenantPluginPresetsFace; definitions: Array<Record<string, unknown> & { disposed?: boolean }> } {
  const definitions: Array<Record<string, unknown> & { disposed?: boolean }> = []
  return {
    definitions,
    face: {
      async register(definition) {
        const row = definition as Record<string, unknown> & { disposed?: boolean }
        definitions.push(row)
        return async () => { row.disposed = true }
      },
    },
  }
}

function tenantDepsOf(tenantRoot: string): TenantDeps {
  return {
    store,
    tenantRoot,
    session: {} as never,
    reflect: { get: () => undefined },
    audit: () => {},
  }
}

describe('个人领域包全链', () => {
  it('安装 → 注册 user:<userId>:legal → 列表可见 → 停用注销', async () => {
    const tenantRoot = join(root, 'workspaces')
    const user = store.getUserById(store.userIdByAccount('alice') as number)
    expect(user).toBeDefined()
    writePack(join(tenantRoot, 'alice', 'plugins', 'legal'))

    const presets = presetsRecorder()
    const loader = createTenantPluginLoader({
      store,
      sessionOwnerOf: (sessionId: string) => sessionId === 's1' ? user!.id : undefined,
      readTools: () => toolsFace(),
      readAgentPresets: () => presets.face,
      audit: () => {},
    })
    const deps = tenantDepsOf(tenantRoot)
    const outcome = await installPersonalPlugin(deps, loader, { userId: user!.id, account: user!.account }, 'legal', 'legal')
    expect(outcome.ok, outcome.error).toBe(true)
    expect(outcome.mount?.presets).toEqual([`user:${user!.id}:legal`])
    expect(outcome.mount?.skills).toEqual(['contract-review'])
    expect(presets.definitions[0]?.id).toBe(`user:${user!.id}:legal`)
    expect(presets.definitions[0]?.name).toBe('个人 · 法律顾问')

    const artifacts = createTenantArtifacts({ tenantDeps: deps, loader, audit: () => {} })
    store.recordSession('s1', user!.id, null)
    expect(artifacts.pathsForSession('s1')).toEqual({
      userRoot: join(tenantRoot, 'alice'),
      pluginsRoot: join(tenantRoot, 'alice', 'plugins'),
    })
    const rows = artifacts.listForSession('s1') ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0]?.presets).toEqual([`user:${user!.id}:legal`])

    loader.unmount(outcome.pluginId as string)
    expect(presets.definitions[0]?.disposed).toBe(true)
    expect(loader.stateOf(outcome.pluginId as string).mounted).toBe(false)
  })

  it('无主会话:产物服务 fail-closed', async () => {
    const artifacts = createTenantArtifacts({ tenantDeps: tenantDepsOf(join(root, 'workspaces')), loader: undefined, audit: () => {} })
    expect(artifacts.pathsForSession('unknown')).toBeUndefined()
    expect(artifacts.listForSession('unknown')).toBeUndefined()
  })

  it('他人会话不能安装到当前用户目录', async () => {
    const tenantRoot = join(root, 'workspaces')
    const alice = store.getUserById(store.userIdByAccount('alice') as number)!
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password123' }).user
    mkdirSync(join(tenantRoot, 'alice', 'plugins', 'legal'), { recursive: true })
    writePack(join(tenantRoot, 'alice', 'plugins', 'legal'))
    const artifacts = createTenantArtifacts({ tenantDeps: tenantDepsOf(tenantRoot), loader: undefined, audit: () => {} })
    store.recordSession('bob-session', bob.id, null)
    const result = await artifacts.installForSession('bob-session', { dirName: 'legal' })
    expect(result.ok).toBe(false)
    expect(store.userPluginsOfOwner(bob.id)).toHaveLength(0)
    expect(store.userPluginsOfOwner(alice.id)).toHaveLength(0)
  })
})
