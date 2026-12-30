/**
 * WP3.3 历史缺陷防回潮:2026-11-10「完全权限全拒」事故组合。
 *
 * 事故链:镜像缺 governance.rules.yml → 空规则集 fail-closed 默认 ask,而容器
 * 「完全权限」档 approval=never 对 ask 确定性自动拒 → 所有工具静默全拒。
 * 修复后拓扑:治理规则文件显式 `default: allow` + 核心工具族具名 allow + 凭据面
 * deny 优先;容器模板的 permission 两档 approval=never 且 approval.policy=never
 * 保持收敛;治理/审计/出网三插件在 web/super 模板与产品 profile 均挂载。
 *
 * 本测试钉住这组策略口径,任一环节回退(规则文件丢失/改回 default: deny 或 ask、
 * 模板审批策略回潮、挂载行缺失)即红。规则内容自身的解析/逐工具对账另见
 * packages/glue/tests/governance-rules-fixture.spec.ts(本包不依赖 glue)。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { RuleEngine } from '../src/index.ts'

const fromHere = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url))

interface PresetResult {
  text: string
  changed: boolean
  present: boolean
  mode: string
}

// 开发 84 §2.6 / V-ISO-11：模板渲染后由 entrypoint 调用该脚本按有效
// ETERNA_ALLOW_FULL_ACCESS（默认 0）保留/剔除 danger-full-access 预设块。
// 测试直接复用同一实现，避免 TS 无 .mjs 声明问题故按变量 URL 动态导入。
const presetModule = (await import(pathToFileURL(fromHere('../../../scripts/full-access-preset.mjs')).href)) as {
  applyFullAccessPreset: (text: string, allow: boolean) => PresetResult
}
const applyFullAccessPreset = presetModule.applyFullAccessPreset
const RULES_PATH = fromHere('../../../docker/profile/governance.rules.yml')
const TEMPLATES = [
  ['web', fromHere('../../../docker/profile/cordis.patch.yml.template')],
  ['super', fromHere('../../../docker/profile/cordis.super.patch.yml.template')],
] as const
const PROFILES = [
  ['web profile', fromHere('../../../profiles/eterna-web/cordis.patch.yml')],
  ['super profile', fromHere('../../../profiles/eterna-super/cordis.patch.yml')],
] as const

describe('WP3.3 历史缺陷回归:治理规则 default allow + 容器审批策略 never', () => {
  it('默认规则文件存在、可严格解析且显式 default: allow;未知工具不被全拒', () => {
    const engine = RuleEngine.parse(readFileSync(RULES_PATH, 'utf8'), RULES_PATH)
    expect(engine.policy.default).toBe('allow')
    expect(engine.evaluateCall({ name: 'some_future_tool' }).decision).toBe('allow')
  })

  it('核心工具族具名 allow 仍生效;凭据面 deny 优先于 allow', () => {
    const engine = RuleEngine.parse(readFileSync(RULES_PATH, 'utf8'), RULES_PATH)
    for (const tool of ['bash', 'read', 'write', 'edit', 'web_fetch', 'ask_user_question', 'present']) {
      const evaluation = engine.evaluateCall({ name: tool })
      expect(evaluation.decision, tool).toBe('allow')
      expect(evaluation.isDefault, `${tool} 须来自显式规则而非 default`).toBe(false)
    }
    expect(engine.evaluateCall({ name: 'read', arguments: { path: '/data/relay-token' } }).decision).toBe('deny')
    expect(engine.evaluateCall({ name: 'bash', arguments: { command: 'cat companion-tokens.json' } }).decision).toBe('deny')
  })

  it.each(TEMPLATES)('%s 模板:默认渲染 approval.policy=never 与 permission 两档 approval=never,且不含 danger-full-access', (_label, path) => {
    const raw = readFileSync(path, 'utf8')
    // 模板源码含带标记的 danger 块，默认渲染（ETERNA_ALLOW_FULL_ACCESS 未置 1）必须剔除。
    expect(raw).toMatch(/__ETERNA_FULL_ACCESS_PRESET_BEGIN__[\s\S]*?danger-full-access:[\s\S]*?__ETERNA_FULL_ACCESS_PRESET_END__/u)
    const rendered = applyFullAccessPreset(raw, false)
    expect(rendered.mode).toBe('disabled')
    expect(rendered.present).toBe(false)
    expect(rendered.text).not.toMatch(/danger-full-access:\s*\r?\n/u)
    expect(rendered.text).toMatch(/- id: approval\r?\n\s+config:\r?\n\s+policy: never/u)
    for (const preset of ['read-only', 'workspace-write']) {
      expect(rendered.text, `permission.${preset} 须显式 approval: never`).toMatch(
        new RegExp(`- id: permission[\\s\\S]*?${preset}:\\r?\\n\\s+sandbox: [^\\n]+\\r?\\n\\s+approval: never`, 'u'),
      )
    }
  })

  it.each(TEMPLATES)('%s 模板:ETERNA_ALLOW_FULL_ACCESS=1 渲染保留 danger-full-access 预设块且幂等', (_label, path) => {
    const raw = readFileSync(path, 'utf8')
    const enabled = applyFullAccessPreset(raw, true)
    expect(enabled.mode).toBe('enabled')
    expect(enabled.present).toBe(true)
    expect(enabled.changed).toBe(false)
    expect(enabled.text).toMatch(
      /danger-full-access:\r?\n\s+sandbox: danger-full-access\r?\n\s+approval: never/u,
    )
    expect(applyFullAccessPreset(enabled.text, true).changed).toBe(false)
    // 关闭后再开启可往返恢复等价的预设块。
    const off = applyFullAccessPreset(raw, false)
    expect(off.text).not.toMatch(/danger-full-access:\s*\r?\n/u)
    const onAgain = applyFullAccessPreset(off.text, true)
    expect(onAgain.mode).toBe('enabled')
    expect(onAgain.text).toMatch(
      /danger-full-access:\r?\n\s+sandbox: danger-full-access\r?\n\s+approval: never/u,
    )
  })

  it.each([...TEMPLATES, ...PROFILES])('%s:治理/审计/出网三插件挂载行在位', (_label, path) => {
    const text = readFileSync(path, 'utf8')
    expect(text).toMatch(/- id: eterna-governance\r?\n\s+name: '@eterna\/glue\/governance-plugin'/u)
    expect(text).toMatch(/- id: eterna-audit\r?\n\s+name: '@eterna\/glue\/audit-plugin'/u)
    expect(text).toMatch(/- id: eterna-egress\r?\n\s+name: '@eterna\/glue\/egress-plugin'/u)
  })
})
