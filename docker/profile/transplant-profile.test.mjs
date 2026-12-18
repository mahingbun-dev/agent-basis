/**
 * 回归:entrypoint 升级重渲染的用户配置移植(docker/profile/transplant-profile.mjs)。
 *
 * 直接回归 2026-11-19 生产事故:设置页新增的 baidu-token-plan 路由在模板变更重渲染后
 * 消失,存量会话 modelSelection.lastUsed 仍指向它 → dsh-llm NO_ADAPTER。本组用例钉住
 * 三条对外行为:①用户新增 provider 跨升级保留;②模板既有 provider 不被旧值覆盖;
 * ③历史移植面(disabled 标记 / 用户追加行 / manifest dsh 块)逐字保留。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { transplantPatch, transplantManifest } from './transplant-profile.mjs'

const TEMPLATE = `# demo profile patch
- id: llm-pi-ai
  config:
    providers:
      deepseek:
        displayName: DeepSeek
        apiKeyEnv: DEEPSEEK_API_KEY
        api: openai-completions
        baseURL: https://api.deepseek.com
        models:
          - id: deepseek-flash
      opendesign:
        displayName: OpenDesign
        api: anthropic-messages
        baseURL: https://amr-link.open-design.ai
        models:
          - id: glm-5.3-flash

# 企业默认模型
- id: agent-default-model
  config:
    provider: deepseek
    model: deepseek-flash
- id: eterna-panel
  name: '@eterna/panel'
- id: runtime-flag
  name: '@deepseek-ai/plugin-x'
`

/** 旧渲染 = 模板 + 用户在设置页新增的 baidu-token-plan(整块写回)。 */
const OLD_RENDERED = `# demo profile patch
- id: llm-pi-ai
  config:
    providers:
      deepseek:
        displayName: DeepSeek
        apiKeyEnv: DEEPSEEK_API_KEY
        api: openai-completions
        baseURL: https://api.deepseek.com
        models:
          - id: deepseek-flash
      opendesign:
        displayName: OpenDesign
        api: anthropic-messages
        baseURL: https://amr-link.open-design.ai
        models:
          - id: glm-5.3-flash
      baidu-token-plan:
        apiKeyEnv: BAIDU_TOKEN_PLAN_API_KEY
        api: anthropic-messages
        baseURL: https://qianfan.baidubce.com/anthropic/tokenplan/personal
        models:
          - id: glm-5.3
            reasoningEfforts:
              off: null
              low: low
              medium: medium
              high: high
          - id: deepseek-v4.1-flash-1017
            name: deepseek-flash
            input:
              - text
              - image

# 企业默认模型
- id: agent-default-model
  config:
    provider: deepseek
    model: deepseek-flash
- id: eterna-panel
  name: '@eterna/panel'
  disabled: true
- id: runtime-flag
  name: '@deepseek-ai/plugin-x'
`

test('用户新增的 LLM provider 跨升级重渲染保留(事故回归)', () => {
  const { text, preserved } = transplantPatch(TEMPLATE, OLD_RENDERED)
  assert.deepEqual(preserved, ['baidu-token-plan'])
  assert.match(text, /^ {6}baidu-token-plan:$/m)
  assert.match(text, /baseURL: https:\/\/qianfan\.baidubce\.com\/anthropic\/tokenplan\/personal/)
  // 三个模型与推理档整块搬过去(不是只剩路由名)
  assert.match(text, /- id: deepseek-v4\.1-flash-1017/)
  assert.match(text, /^ {14}off: null$/m)
  // 插入位置:providers 映射内,模板 provider 之后、下一个根行之前
  const providerAt = text.indexOf('baidu-token-plan:')
  const nextRowAt = text.indexOf('- id: agent-default-model')
  assert.ok(providerAt > 0 && providerAt < nextRowAt, 'provider 必须落在 llm-pi-ai 行内')
  assert.ok(text.indexOf('opendesign:') < providerAt, '模板 provider 仍在,新块追加在其后')
})

test('无上一版模板快照:模板既有 provider 以模板为准(旧口径兜底)', () => {
  const old = `${OLD_RENDERED.replace('- id: deepseek-flash', '- id: deepseek-flash\n            name: 用户改过的名字')}`
  const { text } = transplantPatch(TEMPLATE, old)
  assert.doesNotMatch(text, /用户改过的名字/, '无快照无法区分模板升级与用户修改,保持旧口径')
  assert.match(text, /^ {6}deepseek:$/m)
  assert.match(text, /^ {6}baidu-token-plan:$/m)
})

/** Pull one provider block (key at 6 spaces) out of a rendered patch. */
function providerBlock(text, key) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `      ${key}:`)
  assert.ok(start >= 0, `provider ${key} must exist`)
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    const indent = /^( *)/.exec(line)[1].length
    if (line.trim() !== '' && indent <= 6) break
    end++
  }
  return lines.slice(start, end).join('\n')
}

/** Drop one provider block (with its trailing blank line) from a rendered patch. */
function withoutProvider(text, key) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `      ${key}:`)
  assert.ok(start >= 0)
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    const indent = /^( *)/.exec(line)[1].length
    if (line.trim() !== '' && indent <= 6) break
    end++
  }
  if (lines[end] === '') end++
  lines.splice(start, end - start)
  return lines.join('\n')
}

test('有快照:用户对既有 provider 的修改跨升级保留,模板未改字段的升级照常落地', () => {
  const newTemplate = TEMPLATE
    .replace('baseURL: https://api.deepseek.com', 'baseURL: https://api.deepseek.com/v2')
    .replace('      opendesign:\n        displayName: OpenDesign', '      opendesign:\n        displayName: OpenDesign\n        timeoutMs: 60000')
  const old = OLD_RENDERED
    .replace('displayName: DeepSeek', 'displayName: DeepSeek 用户改')
    .replace('baseURL: https://amr-link.open-design.ai', 'baseURL: https://user-edit.example.com')
  const { text, preserved, merged } = transplantPatch(newTemplate, old, TEMPLATE)
  assert.deepEqual(preserved, ['baidu-token-plan'])
  assert.deepEqual([...merged].sort(), ['deepseek', 'opendesign'])
  const deepseek = providerBlock(text, 'deepseek')
  assert.match(deepseek, /displayName: DeepSeek 用户改/, '用户修改的字段保留')
  assert.match(deepseek, /baseURL: https:\/\/api\.deepseek\.com\/v2/, '用户没改的字段跟新模板升级')
  const opendesign = providerBlock(text, 'opendesign')
  assert.match(opendesign, /baseURL: https:\/\/user-edit\.example\.com/, '用户修改的 baseURL 保留')
  assert.match(opendesign, /timeoutMs: 60000/, '模板新增字段落地')
  assert.match(text, /^ {6}baidu-token-plan:$/m, '用户新增 provider 仍保留')
})

test('有快照:用户修改 models 列表保留,模板对同一 provider 其它字段的更新仍落地', () => {
  const newTemplate = TEMPLATE.replace(
    '        baseURL: https://api.deepseek.com\n        models:\n          - id: deepseek-flash',
    '        baseURL: https://api.deepseek.com\n        models:\n          - id: deepseek-flash\n          - id: deepseek-new-template-model',
  )
  const old = OLD_RENDERED.replace(
    '        models:\n          - id: deepseek-flash',
    '        models:\n          - id: deepseek-flash\n            name: 用户改名\n          - id: deepseek-user-model',
  )
  const { text, merged } = transplantPatch(newTemplate, old, TEMPLATE)
  assert.deepEqual(merged, ['deepseek'])
  const deepseek = providerBlock(text, 'deepseek')
  assert.match(deepseek, /id: deepseek-user-model/, '用户加的模型保留')
  assert.match(deepseek, /name: 用户改名/, '用户改的模型字段保留')
  assert.doesNotMatch(deepseek, /deepseek-new-template-model/, '数组冲突以用户列表为准')
})

test('有快照:用户删除的模板 provider 不复活', () => {
  const old = withoutProvider(OLD_RENDERED, 'opendesign')
  const { text, removed } = transplantPatch(TEMPLATE, old, TEMPLATE)
  assert.deepEqual(removed, ['opendesign'])
  assert.doesNotMatch(text, /^ {6}opendesign:$/m)
})

test('有快照:模板主动删除的 provider 不再复活;用户改过的例外保留', () => {
  const prevTemplate = TEMPLATE.replace(
    '      opendesign:',
    '      legacy-router:\n        displayName: Legacy\n        api: openai-completions\n        baseURL: https://legacy.example.com\n      opendesign:',
  )
  const oldUnmodified = prevTemplate.replace(/\n$/, '\n')
  const untouched = transplantPatch(TEMPLATE, oldUnmodified, prevTemplate)
  assert.doesNotMatch(untouched.text, /legacy-router/)
  assert.match(untouched.text, /^ {6}opendesign:$/m)
  // 用户改过 legacy-router:保留,避免存量会话 NO_ADAPTER
  const oldModified = prevTemplate.replace('baseURL: https://legacy.example.com', 'baseURL: https://legacy-user.example.com')
  const modified = transplantPatch(TEMPLATE, oldModified, prevTemplate)
  assert.match(modified.text, /^ {6}legacy-router:$/m)
  assert.match(modified.text, /baseURL: https:\/\/legacy-user\.example\.com/)
})

test('有快照:provider 注释/换行被设置页重写后仍按语义比较,不误判为用户修改', () => {
  const old = OLD_RENDERED
    .replace('      deepseek:', '      # 用户编辑后注释位置变化\n      deepseek:')
    .replace('displayName: OpenDesign', 'displayName: "OpenDesign"') // 引号差异:同一字符串
  const { text, merged } = transplantPatch(TEMPLATE, old, TEMPLATE)
  assert.match(text, /displayName: OpenDesign/, '语义未变时以新模板为准')
  // baidu-token-plan 被搬入属预期;既有 provider 没有合并
  assert.equal(merged.length, 0)
  assert.match(text, /^ {6}baidu-token-plan:$/m)
})

test('有快照:用户修改的默认模型(agent-default-model)跨升级保留;未改时模板新默认落地', () => {
  const newTemplate = TEMPLATE.replace('    model: deepseek-flash', '    model: deepseek-flash-v2')
  const userEdited = OLD_RENDERED.replace('    provider: deepseek\n    model: deepseek-flash', '    provider: opendesign\n    model: claude-fable-5')
  const kept = transplantPatch(newTemplate, userEdited, TEMPLATE)
  assert.deepEqual(kept.mergedRows, ['agent-default-model'])
  assert.match(kept.text, /- id: agent-default-model\n {2}config:\n {4}provider: opendesign\n {4}model: claude-fable-5/)
  const untouched = transplantPatch(newTemplate, OLD_RENDERED, TEMPLATE)
  assert.deepEqual(untouched.mergedRows, [])
  assert.match(untouched.text, /- id: agent-default-model\n {2}config:\n {4}provider: deepseek\n {4}model: deepseek-flash-v2/)
})

test('有快照且幂等:重复移植同一组三方输入产出逐字一致', () => {
  const newTemplate = TEMPLATE.replace('baseURL: https://api.deepseek.com', 'baseURL: https://api.deepseek.com/v2')
  const old = OLD_RENDERED.replace('displayName: DeepSeek', 'displayName: DeepSeek 用户改')
  const first = transplantPatch(newTemplate, old, TEMPLATE).text
  const second = transplantPatch(newTemplate, first, TEMPLATE).text
  assert.equal(second, first)
})

test('历史移植面:disabled 标记与用户追加行保留', () => {
  const { text, edits } = transplantPatch(TEMPLATE, OLD_RENDERED)
  assert.ok(edits >= 1)
  assert.match(text, /- id: eterna-panel\n {2}disabled: true\n {2}name: '@eterna\/panel'/)
  // runtime-flag 两模板都有:按 id 覆写,不产生重复根行
  assert.equal(text.match(/^- id: runtime-flag$/gm)?.length, 1)
})

test('仅存于旧文件的行整块追加:标量行与嵌套 config 行都保留', () => {
  const old = `${TEMPLATE}- id: ops-appended
  name: '@eterna/ops-extra'
  disabled: false
`
  const simple = transplantPatch(TEMPLATE, old)
  assert.match(simple.text, /- id: ops-appended\n {2}name: '@eterna\/ops-extra'/)
})

// 2026-12-02 「每次部署主题回默认」回归:设置页把偏好写成嵌套 config 行,
// 旧实现按「纯标量」窄收,把整行丢弃。下列用例钉住新口径。
test('设置页写入的嵌套 config 行跨升级保留(主题偏好回归)', () => {
  const old = `${TEMPLATE}- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark
`
  const { text } = transplantPatch(TEMPLATE, old)
  assert.match(text, /^- id: ui-theme$/m)
  assert.match(text, /^ {2}config:\n {4}preference: dark$/m)
  assert.equal(text.match(/^- id: ui-theme$/gm)?.length, 1, '不得重复根行')
})

test('深一档嵌套(列表/块标量/注释)整块逐字保留', () => {
  const old = `${TEMPLATE}- id: deep-row
  name: '@eterna/deep'
  config:
    # 块内注释
    items:
      - id: a
      - id: b
    note: |
      第一行
      第二行
`
  const { text } = transplantPatch(TEMPLATE, old)
  assert.match(text, /- id: deep-row\n {2}name: '@eterna\/deep'/)
  assert.match(text, /^ {6}- id: b$/m)
  assert.match(text, /^ {6}第二行$/m)
})

test('半截结构仍拒收:悬挂键、跳档缩进、顶格散行', () => {
  const truncate = `${TEMPLATE}- id: truncated-row
  config:
    providers:
`
  const badIndent = `${TEMPLATE}- id: bad-indent
  name: '@eterna/x'
     config: stray
`
  const stray = `${TEMPLATE}- id: stray-row
  name: '@eterna/y'
not-indented: 1
`
  assert.doesNotMatch(transplantPatch(TEMPLATE, truncate).text, /truncated-row/)
  assert.doesNotMatch(transplantPatch(TEMPLATE, badIndent).text, /bad-indent/)
  assert.doesNotMatch(transplantPatch(TEMPLATE, stray).text, /stray-row/)
})

test('有上一版模板快照时,模板主动删除的行不复活', () => {
  const prevTemplate = `${TEMPLATE}- id: retired-row
  name: '@eterna/retired'
  config:
    preference: dark
`
  const old = `${prevTemplate}`
  // 新模板(TEMPLATE)已无 retired-row,且上一版模板有 → 不得复活。
  const withSnapshot = transplantPatch(TEMPLATE, old, prevTemplate)
  assert.doesNotMatch(withSnapshot.text, /retired-row/)
  // 同一份旧渲染,快照缺席(存量卷)→ 退回一律保留。
  const noSnapshot = transplantPatch(TEMPLATE, old)
  assert.match(noSnapshot.text, /- id: retired-row/)
})

test('用户写入的行即使上一版模板也有 id 也照常保留(仅模板删除才拦)', () => {
  const prevTemplate = TEMPLATE // 上一版模板里没有 ui-theme
  const old = `${TEMPLATE}- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark
`
  const { text } = transplantPatch(TEMPLATE, old, prevTemplate)
  assert.match(text, /- id: ui-theme/)
  assert.match(text, /preference: dark/)
})

test('新模板缺 llm-pi-ai 行:只告警不炸,其余移植照常', () => {
  const template = TEMPLATE.replace(/- id: llm-pi-ai[\s\S]*?\n\n# 企业默认模型/, '# 企业默认模型')
  const { text } = transplantPatch(template, OLD_RENDERED)
  assert.doesNotMatch(text, /baidu-token-plan/)
  assert.match(text, /- id: eterna-panel\n {2}disabled: true\n {2}name: '@eterna\/panel'/)
})

test('幂等:同一模板重复移植产出逐字一致', () => {
  const first = transplantPatch(TEMPLATE, OLD_RENDERED).text
  const second = transplantPatch(TEMPLATE, first).text
  assert.equal(second, first)
})

test('manifest 模式:dsh.profile 块跨升级保留', () => {
  const tpl = JSON.stringify({ name: '@eterna/profile', version: '1.0.0', dsh: { profile: { bundles: ['a'] } } })
  const old = JSON.stringify({ name: '@eterna/profile', dsh: { profile: { bundles: ['a', 'b'] } } })
  const out = JSON.parse(transplantManifest(tpl, old))
  assert.deepEqual(out.dsh, { profile: { bundles: ['a', 'b'] } })
  // 旧文件坏 json:不抛错,保留模板值
  assert.deepEqual(JSON.parse(transplantManifest(tpl, '{oops')).dsh, { profile: { bundles: ['a'] } })
})