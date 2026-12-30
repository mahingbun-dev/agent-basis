/**
 * 回归:临时止血(设计文档 85)的 profile 终端 UI 隐藏覆盖行注入/剥离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  LOCKDOWN_TERMINAL_BEGIN,
  LOCKDOWN_TERMINAL_END,
  LOCKDOWN_TERMINAL_ROW_ID,
  enableLockdownBlock,
  stripLockdownBlock,
  main,
} from './apply-lockdown-patch.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'apply-lockdown-patch.mjs')
const TEMPLATE = join(HERE, 'cordis.patch.yml.template')

const BASE = `# sample
- id: eterna-access
  name: '@eterna/access'
`

test('enable 追加 marker 块(单行 id=ui-sidebar-terminal disabled:true),幂等', () => {
  const once = enableLockdownBlock(BASE)
  assert.equal(once.changed, true)
  assert.ok(once.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.ok(once.text.includes(LOCKDOWN_TERMINAL_END))
  assert.ok(once.text.includes(`- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n`))
  assert.ok(once.text.startsWith(BASE))
  const twice = enableLockdownBlock(once.text)
  assert.equal(twice.changed, false)
  assert.equal(twice.text, once.text)
})

test('enable 对无换行结尾文本补换行,不粘连上一行', () => {
  const noNewline = '# tail without newline'
  const out = enableLockdownBlock(noNewline)
  assert.ok(out.text.includes('\n# __ETERNA_LOCKDOWN_TERMINAL_BEGIN__\n'))
  const reEnabled = enableLockdownBlock(stripLockdownBlock(out.text).text)
  assert.equal(reEnabled.changed, true)
  assert.ok(reEnabled.text.includes('\n# __ETERNA_LOCKDOWN_TERMINAL_BEGIN__\n'))
})

test('strip 精确移除 marker 块且不破坏其余内容;幂等;无块零写', () => {
  const enabled = enableLockdownBlock(BASE).text
  const stripped = stripLockdownBlock(enabled)
  assert.equal(stripped.changed, true)
  assert.equal(stripped.text, BASE)
  const again = stripLockdownBlock(stripped.text)
  assert.equal(again.changed, false)
  assert.equal(again.text, BASE)
})

test('strip 遇到不完整 marker 块抛错(fail-closed)', () => {
  assert.throws(() => stripLockdownBlock(`${BASE}${LOCKDOWN_TERMINAL_BEGIN}\n- id: x\n`))
  assert.throws(() => enableLockdownBlock(`${BASE}${LOCKDOWN_TERMINAL_BEGIN}\n`))
})

test('已存在同 id 且显式 disabled:true 时 enable 不叠加', () => {
  const existing = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n`
  const out = enableLockdownBlock(existing)
  assert.equal(out.changed, false)
  assert.equal(out.text, existing)
})

test('模板本身不含 ui-sidebar-terminal 行(marker 只能来自本脚本注入)', () => {
  const template = readFileSync(TEMPLATE, 'utf8')
  assert.ok(!template.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.ok(!template.includes(LOCKDOWN_TERMINAL_END))
  assert.ok(!new RegExp(`^- id: ${LOCKDOWN_TERMINAL_ROW_ID}\\s*$`, 'm').test(template))
})

test('开启 → strip 还原为未注入原文(关闭措施后无痕恢复)', () => {
  const enabled = enableLockdownBlock(BASE).text
  const clean = stripLockdownBlock(enabled).text
  assert.equal(clean, BASE)
  assert.equal(clean.includes(LOCKDOWN_TERMINAL_ROW_ID), false)
})

test('CLI:strip 文件缺失 no-op;enable 文件缺失非 0;CLI 写入后可 strip 还原', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lockdown-patch-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    const stripMissing = spawnSync(process.execPath, [SCRIPT, 'strip', file], { encoding: 'utf8' })
    assert.equal(stripMissing.status, 0)
    assert.equal(existsSync(file), false)

    const enableMissing = spawnSync(process.execPath, [SCRIPT, 'enable', file], { encoding: 'utf8' })
    assert.notEqual(enableMissing.status, 0)
    assert.match(enableMissing.stderr, /FATAL/)

    writeFileSync(file, BASE)
    const enable = spawnSync(process.execPath, [SCRIPT, 'enable', file], { encoding: 'utf8' })
    assert.equal(enable.status, 0, enable.stderr)
    const afterEnable = readFileSync(file, 'utf8')
    assert.ok(afterEnable.includes(LOCKDOWN_TERMINAL_BEGIN))

    // 二次 enable 幂等
    const before = readFileSync(file, 'utf8')
    const enable2 = spawnSync(process.execPath, [SCRIPT, 'enable', file], { encoding: 'utf8' })
    assert.equal(enable2.status, 0)
    assert.equal(readFileSync(file, 'utf8'), before)

    const strip = spawnSync(process.execPath, [SCRIPT, 'strip', file], { encoding: 'utf8' })
    assert.equal(strip.status, 0, strip.stderr)
    assert.equal(readFileSync(file, 'utf8'), BASE)

    // 非法命令/missing 参数非 0
    assert.throws(() => main(['bogus', file]))
    assert.throws(() => main(['enable']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
