/**
 * 客户端半边契约单测(2026-11-30):清单解析/工件定位/占位符改写。
 * 末尾用品牌技能里的 personal-ui 模板做真实工件交叉校验(模板漂移即红)。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clientExportOf,
  readClientDeclaration,
  resolveClientHalf,
  rewriteClientHalf,
  tenantModuleId,
  TENANT_CLIENT_MODULE_TOKEN,
  TENANT_CLIENT_PLUGIN_TOKEN,
} from '../src/tenant-plugin-client.ts'

const TEMPLATE_DIR = join(import.meta.dirname, '..', '..', 'brand', 'skills', 'dsh-doc', 'templates', 'personal-ui')

describe('tenant-plugin-client:清单/工件', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'eterna-tpc-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('tenantModuleId 以机器前缀承载 pluginId(冒号不进 loader 名首段)', () => {
    expect(tenantModuleId('user:alice:hello')).toBe('eterna-tenant/user:alice:hello')
  })

  it('readClientDeclaration:未声明 undefined;非法形态给文案;合法归一', () => {
    expect(readClientDeclaration({})).toBeUndefined()
    expect(readClientDeclaration({ dsh: { client: 'x' } })).toContain('对象')
    expect(readClientDeclaration({ dsh: { client: { platform: 'node' } } })).toContain('platform')
    expect(readClientDeclaration({ dsh: { client: { platform: 'web', inject: 'x' } } })).toContain('inject')
    expect(readClientDeclaration({ dsh: { client: { platform: 'web' } } })).toEqual({ inject: [] })
  })

  it('clientExportOf:字符串与 {default} 一层条件形态', () => {
    expect(clientExportOf({ exports: { './client': './lib/client.js' } })).toBe('./lib/client.js')
    expect(clientExportOf({ exports: { './client': { default: './lib/c.js' } } })).toBe('./lib/c.js')
    expect(clientExportOf({ exports: {} })).toBeUndefined()
  })

  it('resolveClientHalf:缺 exports/文件/占位符/路径逃逸全部 fail-closed', () => {
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x' }))
    expect(resolveClientHalf(root, { dsh: { client: { platform: 'web' } } })).toContain('exports["./client"]')

    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'lib', 'client.js'), 'console.log(1)')
    const manifest = { exports: { './client': './lib/client.js' }, dsh: { client: { platform: 'web' } } }
    expect(resolveClientHalf(root, manifest)).toContain(TENANT_CLIENT_MODULE_TOKEN)

    writeFileSync(join(root, 'lib', 'client.js'), `load({ id: '${TENANT_CLIENT_MODULE_TOKEN}' })`)
    const half = resolveClientHalf(root, manifest)
    expect(typeof half).toBe('object')
    if (typeof half === 'string' || half === undefined) return
    expect(half.rev).toMatch(/^[0-9a-f]{12}$/u)

    expect(resolveClientHalf(root, { exports: { './client': '../outside.js' }, dsh: { client: { platform: 'web' } } }))
      .toContain('插件目录内')
  })

  it('rewriteClientHalf:双引号与单引号两种字面量都改,业务 id 同步', () => {
    const code = [
      `id: "${TENANT_CLIENT_MODULE_TOKEN}"`,
      `const P = '${TENANT_CLIENT_PLUGIN_TOKEN}'`,
      '// "__ETERNA_TENANT_MODULE_ID__" 注释里的也一并处理(契约占位符,无副作用)',
    ].join('\n')
    const out = rewriteClientHalf(code, { moduleId: 'm-x', pluginId: 'p-x' })
    expect(out).toContain('id: "m-x"')
    expect(out).toContain('const P = "p-x"')
    expect(out).not.toContain(TENANT_CLIENT_MODULE_TOKEN)
    expect(out).not.toContain(TENANT_CLIENT_PLUGIN_TOKEN)
  })

  it('品牌模板 personal-ui 是合法工件(模板漂移 / 占位符漏写即红)', () => {
    const manifest = JSON.parse(readFileSync(join(TEMPLATE_DIR, 'package.json'), 'utf8')) as Record<string, unknown>
    const half = resolveClientHalf(TEMPLATE_DIR, manifest)
    expect(typeof half).toBe('object')
    if (typeof half === 'string' || half === undefined) return
    const code = readFileSync(half.clientPath, 'utf8')
    expect(code).toContain(TENANT_CLIENT_MODULE_TOKEN)
    expect(code).toContain(TENANT_CLIENT_PLUGIN_TOKEN)
    const rewritten = rewriteClientHalf(code, { moduleId: 'eterna-tenant/user:a:demo', pluginId: 'user:a:demo' })
    expect(rewritten).toContain('eterna-tenant/user:a:demo')
    expect(rewritten).not.toContain(TENANT_CLIENT_MODULE_TOKEN)
  })

  it('品牌模板 personal-ui 演示「在对话里执行」桥(2026-12-02;演示被删即红)', () => {
    // 生产会话曾把「个性化页面是纯前端,无法执行,只能转内置」讲成平台事实——错。
    // 模板必须持续演示两条真执行通路,Creator 照抄出来的页面才不是「只会复制」。
    const code = readFileSync(join(TEMPLATE_DIR, 'lib', 'client.js'), 'utf8')
    // ① 执行桥:取服务 + 真调用
    expect(code).toContain("ctx.get('eternaTenantRun')")
    expect(code).toContain('runBridge.run(')
    // ② 数据面直接写(既有通路不能被演示挤掉)
    expect(code).toContain("'/access/api/my-plugins/http'")
    // ③ 反面措辞不得复现
    expect(code).not.toContain('无法调用插件的工具')
    expect(code).not.toContain('只能把个人插件转为内置')
  })
})
