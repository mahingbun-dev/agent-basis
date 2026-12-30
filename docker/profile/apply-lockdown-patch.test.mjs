/**
 * 回归:临时止血(设计文档 85)的 profile 终端 UI 隐藏覆盖行注入/剥离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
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


function loadYaml() {
  const req = createRequire(import.meta.url)
  try { return req('yaml') } catch { return createRequire(req.resolve('@deepseek-ai/dsh/package.json'))('yaml') }
}
function parsePatch(text) {
  const yaml = loadYaml()
  return yaml.parse(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
}
function effectiveDisabled(value) {
  let disabled
  for (const entry of value ?? []) {
    if (entry !== null && typeof entry === 'object' && entry.id === 'ui-sidebar-terminal') disabled = entry.disabled
  }
  return disabled
}

test('B3.1:marker 之间追加的其它行(含同形 disabled: true)strip 时保留;再次 enable 后 YAML 合法且两条都在', () => {
  const enabled = enableLockdownBlock(BASE).text
  const injectedEnd = `${LOCKDOWN_TERMINAL_END}\n`
  const lastIdx = enabled.lastIndexOf(injectedEnd)
  assert.ok(lastIdx > 0)
  // 模拟插件管理器/用户向 marker 块内追加另一条覆盖项(after - id: ui-sidebar-terminal, before END)
  const withOther = `${enabled.slice(0, lastIdx)}- id: zzz\n  disabled: true\n${enabled.slice(lastIdx)}`
  assert.equal(parsePatch(withOther).filter(x => x.id === 'zzz').length, 1)
  const stripped = stripLockdownBlock(withOther)
  assert.equal(stripped.changed, true)
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_END))
  assert.equal(stripped.text, `${BASE}- id: zzz\n  disabled: true\n`)
  const parsed = parsePatch(stripped.text)
  assert.deepEqual(parsed.map(x => x.id), ['eterna-access', 'zzz'])
  // 再次 enable:两条都在,YAML 合法,终端行 disabled true
  const reEnabled = enableLockdownBlock(stripped.text)
  assert.equal(reEnabled.changed, true)
  const reParsed = parsePatch(reEnabled.text)
  assert.deepEqual(reParsed.map(x => x.id).sort(), ['eterna-access', 'ui-sidebar-terminal', 'zzz'])
  assert.equal(effectiveDisabled(reParsed), true)
  // 再次 strip 仍保留 zzz
  const reStripped = stripLockdownBlock(reEnabled.text)
  assert.equal(reStripped.text, `${BASE}- id: zzz\n  disabled: true\n`)

  // 相反顺序:其它行位于注入行之前(仍位于 marker 内)
  const beginLine = `${LOCKDOWN_TERMINAL_BEGIN}\n`
  const beginIdx = enabled.indexOf(beginLine)
  const withOtherBefore = `${enabled.slice(0, beginIdx + beginLine.length)}- id: aaa\n  disabled: true\n${enabled.slice(beginIdx + beginLine.length)}`
  const stripped2 = stripLockdownBlock(withOtherBefore)
  assert.equal(stripped2.text, `${BASE}- id: aaa\n  disabled: true\n`)
  assert.equal(parsePatch(stripped2.text).length, 2)
})

test('B3.2:只有 END 无 BEGIN(或只有 BEGIN)的残缺 marker 在 strip/enable 双向报错', () => {
  const onlyEnd = `${BASE}${LOCKDOWN_TERMINAL_END}\n`
  const onlyBegin = `${BASE}${LOCKDOWN_TERMINAL_BEGIN}\n- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n`
  for (const broken of [onlyEnd, onlyBegin]) {
    assert.throws(() => stripLockdownBlock(broken), /marker/)
    assert.throws(() => enableLockdownBlock(broken), /marker/)
  }
  // 重复 marker / 顺序颠倒同样拒绝
  const dupBegin = `${BASE}${LOCKDOWN_TERMINAL_BEGIN}\n${LOCKDOWN_TERMINAL_BEGIN}\n- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n${LOCKDOWN_TERMINAL_END}\n`
  assert.throws(() => stripLockdownBlock(dupBegin), /不成对/)
  assert.throws(() => enableLockdownBlock(dupBegin), /不成对/)
  const reversed = `${BASE}${LOCKDOWN_TERMINAL_END}\n- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n${LOCKDOWN_TERMINAL_BEGIN}\n`
  assert.throws(() => stripLockdownBlock(reversed), /顺序/)
  assert.throws(() => enableLockdownBlock(reversed), /顺序/)
})

test('B3.4:顶层为 [] / flow 序列 / 映射 / 标量时 enable 拒绝(不产生非法 YAML);空文档可追加', () => {
  for (const bad of ['[]\n', '[ ]\n', '[ { id: foo } ]\n', 'foo: bar\n', 'hello\n', '- \n']) {
    // '- \n' 是 block 序列但解析为 [null],仍属合法 block 序列
    if (bad === '- \n') continue
    assert.throws(() => enableLockdownBlock(bad), /block (序列|array)/, bad)
  }
  // 空文档/仅注释:可安全追加 block 序列
  const emptyEnabled = enableLockdownBlock('')
  assert.equal(emptyEnabled.changed, true)
  assert.equal(effectiveDisabled(parsePatch(emptyEnabled.text)), true)
  const commentOnly = enableLockdownBlock('# just a comment\n')
  assert.equal(commentOnly.changed, true)
  assert.equal(effectiveDisabled(parsePatch(commentOnly.text)), true)
  assert.equal(stripLockdownBlock(commentOnly.text).text, '# just a comment\n')
})

test('B3.5:显式 disabled:false → 覆盖为 true 并记录原值,strip 精确恢复;无显式行 → 插入并恢复', () => {
  const falseBlock = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  config:\n    foo: bar\n  disabled: false\n`
  const enabled = enableLockdownBlock(falseBlock)
  assert.equal(enabled.changed, true)
  assert.ok(enabled.text.includes('restore=line:'))
  const parsed = parsePatch(enabled.text)
  assert.equal(effectiveDisabled(parsed), true)
  assert.equal(parsed[1].config.foo, 'bar')
  // 幂等
  const again = enableLockdownBlock(enabled.text)
  assert.equal(again.changed, false)
  assert.equal(again.text, enabled.text)
  // strip 精确恢复原值与原顺序
  const stripped = stripLockdownBlock(enabled.text)
  assert.equal(stripped.changed, true)
  assert.equal(stripped.text, falseBlock)
  assert.equal(parsePatch(stripped.text)[1].disabled, false)

  const noDisabled = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  config:\n    foo: bar\n`
  const enabled2 = enableLockdownBlock(noDisabled)
  assert.equal(enabled2.changed, true)
  assert.ok(enabled2.text.includes('restore=absent'))
  assert.equal(effectiveDisabled(parsePatch(enabled2.text)), true)
  assert.equal(stripLockdownBlock(enabled2.text).text, noDisabled)
  // 再 enable → strip 仍稳定
  assert.equal(stripLockdownBlock(enableLockdownBlock(noDisabled).text).text, noDisabled)
})

test('B3.5:嵌套缩进(非直接子行 indent 2)的 disabled 不参与判定:必须真正停用终端', () => {
  // 旧 hasExplicitDisabledRow 会误匹配嵌套的 disabled: true 而跳过注入(假安全)
  const nestedTrue = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  config:\n    disabled: true\n`
  const enabled = enableLockdownBlock(nestedTrue)
  assert.equal(enabled.changed, true)
  const parsed = parsePatch(enabled.text)
  assert.equal(effectiveDisabled(parsed), true)
  assert.equal(parsed[1].config.disabled, true)
  assert.equal(stripLockdownBlock(enabled.text).text, nestedTrue)

  const nestedFalse = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  config:\n    disabled: false\n`
  const enabled2 = enableLockdownBlock(nestedFalse)
  assert.equal(enabled2.changed, true)
  assert.ok(enabled2.text.includes('restore=absent'))
  assert.equal(effectiveDisabled(parsePatch(enabled2.text)), true)
  assert.equal(parsePatch(enabled2.text)[1].config.disabled, false)
  assert.equal(stripLockdownBlock(enabled2.text).text, nestedFalse)
})

test('B3.5:重复条目块 / 重复 disabled 行 → 抛错(不静默选一个)', () => {
  const dupBlocks = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: false\n`
  assert.throws(() => enableLockdownBlock(dupBlocks), /多个|重复/)
  const dupDisabled = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: true\n  disabled: false\n`
  assert.throws(() => enableLockdownBlock(dupDisabled), /YAML|重复|disabled/)
  const weirdDisabled = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: 'yes'\n`
  assert.throws(() => enableLockdownBlock(weirdDisabled), /disabled/)
})

test('B3.3:原子写保留原文件权限且不残留临时文件;CLI 残缺 END 拒绝启动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lockdown-patch-atomic-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    writeFileSync(file, BASE)
    chmodSync(file, 0o640)
    const before = statSync(file).mode & 0o777
    assert.equal(main(['enable', file]).changed, true)
    assert.equal(statSync(file).mode & 0o777, before)
    assert.deepEqual(readdirSync(dir), ['cordis.patch.yml'])
    assert.equal(main(['strip', file]).changed, true)
    assert.equal(readFileSync(file, 'utf8'), BASE)
    assert.equal(statSync(file).mode & 0o777, before)
    assert.deepEqual(readdirSync(dir), ['cordis.patch.yml'])

    // CLI:只有 END 的半截 marker → enable/strip 均非 0 且不修改文件
    writeFileSync(file, `${BASE}${LOCKDOWN_TERMINAL_END}\n`)
    for (const command of ['enable', 'strip']) {
      const run = spawnSync(process.execPath, [SCRIPT, command, file], { encoding: 'utf8' })
      assert.notEqual(run.status, 0, command)
      assert.match(run.stderr, /FATAL/)
      assert.equal(readFileSync(file, 'utf8'), `${BASE}${LOCKDOWN_TERMINAL_END}\n`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B3:真实模板(cordis.patch.yml.template)enable → 解析合法且终端停用 → strip 精确还原', () => {
  const template = readFileSync(TEMPLATE, 'utf8')
  const enabled = enableLockdownBlock(template)
  assert.equal(enabled.changed, true)
  const parsed = parsePatch(enabled.text)
  assert.ok(Array.isArray(parsed))
  assert.equal(parsed.length, parsePatch(template).length + 1)
  assert.equal(effectiveDisabled(parsed), true)
  const stripped = stripLockdownBlock(enabled.text)
  assert.equal(stripped.text, template)
})

/** 复刻上游 writePluginEnabled(patch.js):setIn disabled / deleteIn + commentBefore 迁移。 */
function upstreamRewrite(text, { deleteRow = false, enabled = false } = {}) {
  const yaml = loadYaml()
  const doc = yaml.parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  if (doc.errors.length > 0) throw new Error(doc.errors[0].message)
  const items = doc.contents.items
  const index = items.findLastIndex(item => yaml.isMap(item) && item.get('id') === LOCKDOWN_TERMINAL_ROW_ID)
  assert.ok(index >= 0, 'row not found')
  const target = items[index]
  if (deleteRow) {
    const comment = target.commentBefore
    doc.deleteIn([index])
    if (comment) {
      const rest = doc.contents.items
      if (index < rest.length) {
        const next = rest[index]
        next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
      } else if (rest.length === 0) {
        doc.contents.commentBefore = doc.contents.commentBefore ? `${comment}\n${doc.contents.commentBefore}` : comment
      } else {
        doc.comment = doc.comment ? `${comment}\n${doc.comment}` : comment
      }
    }
  } else {
    doc.setIn([index, 'disabled'], enabled)
  }
  return String(doc)
}

test('B-2/m-5:上游插件页改写(setIn disabled:false)后 strip 不 FATAL,保留外部值并清 marker;可再次 enable→strip 往返', () => {
  const enabled = enableLockdownBlock(BASE).text
  const rewritten = upstreamRewrite(enabled, { enabled: false })
  assert.ok(rewritten.includes(LOCKDOWN_TERMINAL_BEGIN))
  const stripped = stripLockdownBlock(rewritten)
  assert.equal(stripped.changed, true)
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_END))
  const parsed = parsePatch(stripped.text)
  assert.equal(parsed.length, 2)
  assert.equal(effectiveDisabled(parsed), false)
  // 外部已把 UI 条目标成 disabled:false(接管):再次 enable 重新停用,strip 恢复外部 false
  const reEnabled = enableLockdownBlock(stripped.text)
  assert.equal(effectiveDisabled(parsePatch(reEnabled.text)), true)
  assert.ok(reEnabled.text.includes('restore=line:'))
  const reStripped = stripLockdownBlock(reEnabled.text)
  assert.equal(effectiveDisabled(parsePatch(reStripped.text)), false)
  assert.equal(reStripped.text, stripped.text)
})

test('B-2:上游插件页 deleteIn(条目删除并迁移注释)后 strip 不 FATAL,条目保持删除;可重新 enable→strip 往返', () => {
  const enabled = enableLockdownBlock(BASE).text
  const rewritten = upstreamRewrite(enabled, { deleteRow: true })
  const stripped = stripLockdownBlock(rewritten)
  assert.equal(stripped.changed, true)
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_END))
  const parsed = parsePatch(stripped.text)
  assert.deepEqual(parsed.map(x => x.id), ['eterna-access'])
  // 重新开启:追加 standalone 块 → strip 精确回到被接管后的文本
  const reEnabled = enableLockdownBlock(stripped.text)
  assert.equal(reEnabled.changed, true)
  assert.equal(effectiveDisabled(parsePatch(reEnabled.text)), true)
  const reStripped = stripLockdownBlock(reEnabled.text)
  assert.equal(reStripped.text, stripped.text)
  // 多轮往返稳定
  assert.equal(stripLockdownBlock(enableLockdownBlock(reStripped.text).text).text, reStripped.text)
})

test('B-2/m-5:外部 setIn disabled:false 改写显式行(在 marker 之间)时 strip 只清 marker,不恢复旧值', () => {
  const block = `${BASE}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\n  disabled: false\n`
  const enabled = enableLockdownBlock(block).text
  const rewritten = upstreamRewrite(enabled, { enabled: false })
  const stripped = stripLockdownBlock(rewritten)
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.equal(effectiveDisabled(parsePatch(stripped.text)), false)
  // 切回 true(仍保留 marker)时 strip 恢复原始行
  const rewrittenTrue = upstreamRewrite(enabled, { enabled: true })
  assert.equal(stripLockdownBlock(rewrittenTrue).text, block)
})

test('m-5:显式 disabled:False + 行尾注释 + CRLF 保存原行 base64url 并精确恢复', () => {
  const crlfBase = '# sample\r\n- id: eterna-access\r\n  name: \'@eterna/access\'\r\n'
  const originalLine = '  disabled: False   # keep me'
  const block = `${crlfBase}- id: ${LOCKDOWN_TERMINAL_ROW_ID}\r\n${originalLine}\r\n`
  const enabled = enableLockdownBlock(block)
  assert.equal(enabled.changed, true)
  assert.ok(enabled.text.includes('\r\n'))
  assert.ok(!/[^\r]\n/.test(enabled.text), '注入行也必须使用 CRLF')
  const markerLine = enabled.text.split('\r\n').find(l => l.includes('restore=line:'))
  const token = markerLine.slice(markerLine.indexOf('restore=line:') + 'restore=line:'.length).trim()
  assert.equal(Buffer.from(token, 'base64url').toString('utf8'), originalLine)
  const parsed = parsePatch(enabled.text)
  assert.equal(effectiveDisabled(parsed), true)
  assert.equal(enableLockdownBlock(enabled.text).changed, false)
  const stripped = stripLockdownBlock(enabled.text)
  assert.equal(stripped.text, block)
})

test('m-6:块标量/注释里的 marker 同文文本不被识别为 marker(不误报不成对/残留)', () => {
  const text = [
    '# sample',
    '- id: eterna-access',
    "  name: '@eterna/access'",
    '  config:',
    '    script: |',
    '      echo hi',
    `      ${LOCKDOWN_TERMINAL_BEGIN}`,
    `      ${LOCKDOWN_TERMINAL_END}`,
    '',
  ].join('\n')
  const enabled = enableLockdownBlock(text)
  assert.equal(enabled.changed, true)
  assert.equal(effectiveDisabled(parsePatch(enabled.text)), true)
  assert.equal(stripLockdownBlock(enabled.text).text, text)
  // 仅有块标量内同文文本、无真实 marker:strip 零写不抛错
  const plain = stripLockdownBlock(text)
  assert.equal(plain.changed, false)
  assert.equal(plain.text, text)
})

test('m-7:AST 判定接受 %YAML 指令、... 结束符、根缩进 block 序列;flow/[] 仍拒绝', () => {
  const inputs = [
    '%YAML 1.2\n---\n- id: eterna-access\n  name: x\n',
    '- id: eterna-access\n  name: x\n...\n',
    '  - id: eterna-access\n    name: x\n',
  ]
  for (const input of inputs) {
    const enabled = enableLockdownBlock(input)
    assert.equal(enabled.changed, true, JSON.stringify(input))
    assert.equal(effectiveDisabled(parsePatch(enabled.text)), true, JSON.stringify(input))
    const stripped = stripLockdownBlock(enabled.text)
    assert.equal(stripped.text, input, JSON.stringify(input))
  }
  for (const bad of ['[]\n', '[ { id: ui-sidebar-terminal } ]\n', 'id: x\n', 'plain\n']) {
    assert.throws(() => enableLockdownBlock(bad), /block 序列/, bad)
  }
})

/** 上游 setIn 其它条目(整文档 String(doc) 重写,会把根缩进归一成 0/2)。 */
function upstreamSetInRow(text, rowId, key, value) {
  const yaml = loadYaml()
  const doc = yaml.parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  if (doc.errors.length > 0) throw new Error(doc.errors[0].message)
  const items = doc.contents.items
  const index = items.findIndex(item => yaml.isMap(item) && item.get('id') === rowId)
  assert.ok(index >= 0, `row ${rowId} not found`)
  doc.setIn([index, key], value)
  return String(doc)
}

test('M-3:根缩进文件 + 上游 setIn 改写其它行归一缩进后 strip 按当前缩进重建原行,YAML 合法且 lockdown=0 不 FATAL', () => {
  const rootIndented = [
    '  - id: ui-sidebar-terminal',
    '    disabled: false',
    '  - id: eterna-access',
    '    disabled: true',
    '',
  ].join('\n')
  const enabled = enableLockdownBlock(rootIndented)
  assert.equal(enabled.changed, true)
  const markerLine = enabled.text.split('\n').find(l => l.includes('restore=line:'))
  assert.ok(markerLine !== undefined)
  const token = markerLine.slice(markerLine.indexOf('restore=line:') + 'restore=line:'.length).trim()
  assert.equal(Buffer.from(token, 'base64url').toString('utf8'), '    disabled: false')

  // 上游 writePluginEnabled 改写另一行 → 整文档被 String(doc) 归一成根缩进 0/子行 2
  const rewritten = upstreamSetInRow(enabled.text, 'eterna-access', 'disabled', false)
  assert.ok(rewritten.includes('- id: ui-sidebar-terminal\n'))
  const stripped = stripLockdownBlock(rewritten)
  assert.equal(stripped.changed, true)
  assert.ok(!stripped.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  const parsed = parsePatch(stripped.text)
  assert.deepEqual(parsed.map(x => x.id), ['ui-sidebar-terminal', 'eterna-access'])
  assert.equal(parsed[0].disabled, false)
  assert.equal(parsed[1].disabled, false)
  // 缩进为当前 2 空格而非旧 4 空格
  assert.ok(stripped.text.includes('\n  disabled: false\n'))
  assert.ok(!stripped.text.includes('\n    disabled: false\n'))

  // lockdown=0 启动路径:CLI strip 同样成功(不抛 YAML 错 / 不 exit 1)
  const dir = mkdtempSync(join(tmpdir(), 'lockdown-m3-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    writeFileSync(file, rewritten)
    const run = spawnSync(process.execPath, [SCRIPT, 'strip', file], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(readFileSync(file, 'utf8'), stripped.text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M-3/decodeOriginalLine:损坏 base64(截断/非规范/空/非法行形态)拒绝,不写回 null', () => {
  const valid = Buffer.from('  disabled: false', 'utf8').toString('base64url')
  const badTokens = [
    '',
    'A',
    valid.slice(0, -2),
    `${valid}A`,
    Buffer.from('  disabled: null', 'utf8').toString('base64url'),
    Buffer.from('  enabled: false', 'utf8').toString('base64url'),
  ]
  for (const token of badTokens) {
    const text = `${BASE}${LOCKDOWN_TERMINAL_BEGIN} restore=line:${token}\n  disabled: true\n${LOCKDOWN_TERMINAL_END}\n`
    assert.throws(() => stripLockdownBlock(text), /marker|原始行/, JSON.stringify(token))
  }
  // 合法 token 正常还原
  const ok = stripLockdownBlock(`${BASE}${LOCKDOWN_TERMINAL_BEGIN} restore=line:${valid}\n  disabled: true\n${LOCKDOWN_TERMINAL_END}\n`)
  assert.equal(ok.text, `${BASE}  disabled: false\n`)
})

test('m-5/m-6:旧 restore=disabled:false 兼容(按当前缩进重建);多行引号内 marker 不误判', () => {
  const legacy = `${BASE}${LOCKDOWN_TERMINAL_BEGIN} restore=disabled:false\n  disabled: true\n${LOCKDOWN_TERMINAL_END}\n`
  const strippedLegacy = stripLockdownBlock(legacy)
  assert.equal(strippedLegacy.changed, true)
  assert.equal(strippedLegacy.text, `${BASE}  disabled: false\n`)
  assert.equal(parsePatch(strippedLegacy.text)[0].disabled, false)

  // 多行双引号标量里出现成对 marker 文本:不算真实 marker,strip 零写、enable 追加外部块后可还原
  const quoted = [
    '# sample',
    '- id: eterna-access',
    "  name: '@eterna/access'",
    '  config:',
    '    script: "',
    `      ${LOCKDOWN_TERMINAL_BEGIN}`,
    `      ${LOCKDOWN_TERMINAL_END}`,
    '      "',
    '',
  ].join('\n')
  const plain = stripLockdownBlock(quoted)
  assert.equal(plain.changed, false)
  assert.equal(plain.text, quoted)
  const enabled = enableLockdownBlock(quoted)
  assert.equal(enabled.changed, true)
  assert.equal(stripLockdownBlock(enabled.text).text, quoted)
})

test('standalone:外部给注入条目追加键/嵌套块后 strip 按 mapping 结构整体删除,不残留失属键', () => {
  const enabled = enableLockdownBlock(BASE).text
  const endLine = `${LOCKDOWN_TERMINAL_END}\n`
  const idx = enabled.lastIndexOf(endLine)
  assert.ok(idx > 0)
  const augmented = `${enabled.slice(0, idx)}  note: external\n  config:\n    foo: bar\n${enabled.slice(idx)}`
  assert.equal(parsePatch(augmented).find(x => x.id === 'ui-sidebar-terminal').config.foo, 'bar')
  const stripped = stripLockdownBlock(augmented)
  assert.equal(stripped.changed, true)
  assert.equal(stripped.text, BASE)
  assert.deepEqual(parsePatch(stripped.text).map(x => x.id), ['eterna-access'])

  // 外部把 disabled 改成 false(接管)时保留其条目与追加键,只清 marker
  const tookOver = enabled.replace('  disabled: true\n', '  disabled: false\n  note: keep\n')
  const kept = stripLockdownBlock(tookOver)
  assert.ok(!kept.text.includes(LOCKDOWN_TERMINAL_BEGIN))
  assert.equal(effectiveDisabled(parsePatch(kept.text)), false)
  assert.equal(parsePatch(kept.text).find(x => x.id === 'ui-sidebar-terminal').note, 'keep')
})

test('B-2 脚本级:entrypoint 迁移 heredoc 不吞顶层注释/marker;enable 在迁移之后且 lockdown=0 只 strip', () => {
  const entrypoint = readFileSync(join(HERE, '..', 'entrypoint.sh'), 'utf8')
  const enableIdx = entrypoint.indexOf('apply-lockdown-patch.mjs enable')
  const migrationEndIdx = entrypoint.indexOf('\nKBADMIN_LEGACY_PATCH\n')
  const section4Idx = entrypoint.indexOf('# ── 4. @deepseek-ai')
  assert.ok(enableIdx > 0 && migrationEndIdx > 0 && section4Idx > 0)
  assert.ok(enableIdx > migrationEndIdx, 'enable 必须在 KBADMIN 迁移之后')
  assert.ok(enableIdx < section4Idx, 'enable 必须在第 4 步之前')
  // strip 必须无条件在 render_profile 开头(无 LOCKDOWN_SWITCH 条件),且早于 ensure_rendered
  const stripIdx = entrypoint.indexOf('apply-lockdown-patch.mjs strip')
  assert.ok(stripIdx > 0 && stripIdx < entrypoint.indexOf('ensure_rendered "$PATCH_TEMPLATE"'))
  const stripBlock = entrypoint.slice(entrypoint.lastIndexOf('\n  if ', stripIdx), stripIdx)
  assert.ok(!stripBlock.includes('LOCKDOWN_SWITCH'), 'strip 不能受 LOCKDOWN_SWITCH 条件限制')

  // 提取并执行 entrypoint 真实的 KBADMIN 迁移 heredoc:legacy 条目后的顶层注释/marker/条目必须保留
  const heredoc = /node - "\$PROFILE_DIR\/cordis\.patch\.yml" <<'KBADMIN_LEGACY_PATCH'\n([\s\S]*?)\nKBADMIN_LEGACY_PATCH/.exec(entrypoint)
  assert.ok(heredoc, '未找到 KBADMIN_LEGACY_PATCH heredoc')
  const dir = mkdtempSync(join(tmpdir(), 'lockdown-entrypoint-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    const migratedInput = [
      '# top comment',
      '- id: eterna-knowledge-admin',
      '  name: legacy',
      '- id: eterna-access',
      '  name: x',
      '# __ETERNA_LOCKDOWN_TERMINAL_BEGIN__',
      '- id: ui-sidebar-terminal',
      '  disabled: true',
      '# __ETERNA_LOCKDOWN_TERMINAL_END__',
      '',
    ].join('\n')
    writeFileSync(file, migratedInput)
    const run = spawnSync(process.execPath, ['-', file], { input: heredoc[1], encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const afterMigrate = readFileSync(file, 'utf8')
    assert.ok(!afterMigrate.includes('eterna-knowledge-admin'))
    assert.ok(afterMigrate.includes('# top comment'))
    assert.ok(afterMigrate.includes(LOCKDOWN_TERMINAL_BEGIN))
    assert.ok(afterMigrate.includes(LOCKDOWN_TERMINAL_END))
    assert.ok(afterMigrate.includes('- id: eterna-access'))

    // lockdown=0 启动路径:开头 strip 清掉上次 marker(无 enable),条目被清理且内容无损
    const stripRun = spawnSync(process.execPath, [SCRIPT, 'strip', file], { encoding: 'utf8' })
    assert.equal(stripRun.status, 0, stripRun.stderr)
    const clean = readFileSync(file, 'utf8')
    assert.ok(!clean.includes(LOCKDOWN_TERMINAL_BEGIN))
    assert.ok(!clean.includes(LOCKDOWN_TERMINAL_END))
    assert.ok(!clean.includes('ui-sidebar-terminal'))
    assert.ok(clean.includes('- id: eterna-access'))
    assert.ok(clean.includes('# top comment'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
