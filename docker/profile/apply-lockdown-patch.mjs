#!/usr/bin/env node
/**
 * 临时止血(2026-12-30 负责人临时处置;设计文档 85):在渲染后的 profile patch 里
 * 动态追加/移除「隐藏网页终端 UI」的覆盖行(不改静态模板,避免破坏模板默认校验;
 * 关闭时恢复无痕)。
 *
 * 用法:
 *   node apply-lockdown-patch.mjs strip <cordis.patch.yml>
 *   node apply-lockdown-patch.mjs enable <cordis.patch.yml>
 *
 * 约束(与 transplant-profile.mjs 配合;2026-12-30 PR #261 评审 B3 加固):
 * - 注入块必须带成对 BEGIN/END marker,并在 entrypoint 每次 render_profile 开头、
 *   PREV_PATCH 复制与 ensure_rendered 之前先 strip——否则 marker 块会被当成用户行
 *   移植或显式停用标记保留,关闭措施后删不掉;
 * - strip 只移除本工具注入的精确内容(marker、注入的 `- id: ui-sidebar-terminal`
 *   与 `disabled: true`,或恢复被改写的显式行),marker 之间其它行(如插件管理器/
 *   用户追加的条目)原样保留;
 * - 半截/重复/顺序错误的 marker 一律抛错(enable/strip 双向校验),绝不静默叠加;
 * - 顶层必须是 block 序列(`- id: ...`);`[]`/flow 序列/映射/标量等无法安全追加
 *   block 条目 → FATAL 拒绝;
 * - 显式 `disabled: false` 条目块(直接子行 indent 2):覆盖为 true 并在 marker 记录
 *   `restore=disabled:false`,strip 时恢复原值;无显式行则在 `- id:` 后插入并记录
 *   `restore=absent`;已有显式 `disabled: true` 则幂等不追加;嵌套块里的 disabled
 *   (indent > 2)不参与判定;重复 ui-sidebar-terminal 条目块 → FATAL;
 * - enable 幂等(已有 marker 块且有效则零写入);strip 幂等(无 marker 块则零写入);
 * - 写盘走同目录临时文件 + rename + 保留原权限(崩溃不会留下半截文件致启动 FATAL);
 * - 最终渲染必须以 YAML 解析校验且 `ui-sidebar-terminal` 实际 disabled === true
 *   (安全优先);失败(文件缺失/读写失败/YAML 非法)非 0 退出,由 entrypoint 按 FATAL 拒启。
 */
import {
  closeSync, existsSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const LOCKDOWN_TERMINAL_BEGIN = '# __ETERNA_LOCKDOWN_TERMINAL_BEGIN__'
export const LOCKDOWN_TERMINAL_END = '# __ETERNA_LOCKDOWN_TERMINAL_END__'

/** 必须隐藏的客户端行(唯一终端 UI bundle;4 个槽位 + terminal.new 快捷键均在其中)。 */
export const LOCKDOWN_TERMINAL_ROW_ID = 'ui-sidebar-terminal'

/** 无显式条目块时追加的 marker 块(顶层 block 序列)。 */
export const LOCKDOWN_TERMINAL_BLOCK_LINES = [
  LOCKDOWN_TERMINAL_BEGIN,
  `- id: ${LOCKDOWN_TERMINAL_ROW_ID}`,
  '  disabled: true',
  LOCKDOWN_TERMINAL_END,
]

const YAML_JS_TAG = [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }]

let yamlModule
/** 同 transplant-profile.mjs 的 loadYaml:repo 依赖或 kernel 自带副本。 */
function loadYaml() {
  if (yamlModule !== undefined) return yamlModule
  const req = createRequire(import.meta.url)
  const attempt = fn => { try { return fn() } catch { return null } }
  yamlModule = attempt(() => req('yaml'))
    ?? attempt(() => createRequire(req.resolve('@deepseek-ai/dsh/package.json'))('yaml'))
    ?? attempt(() => createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json')('yaml'))
  return yamlModule
}

function parsePatchYaml(text) {
  const yaml = loadYaml()
  if (yaml === null || yaml === undefined) {
    throw new Error('找不到 yaml 解析库,无法校验 cordis.patch.yml 结构(拒绝写入)')
  }
  const doc = yaml.parseDocument(text, { customTags: YAML_JS_TAG })
  if (doc.errors.length > 0) {
    throw new Error(`cordis.patch.yml YAML 解析失败: ${doc.errors[0].message}`)
  }
  return doc.toJS()
}

/**
 * 校验顶层为 block 序列(或空文档),返回解析后的值。`[]`/`[ ... ]`、映射/标量等
 * 非 block 序列无法在末尾安全追加 `- id:` 条目 → 抛错(FATAL)。
 */
function assertBlockSequence(text, action) {
  const value = parsePatchYaml(text)
  if (value !== null && value !== undefined && !Array.isArray(value)) {
    throw new Error(`cordis.patch.yml 顶层不是序列(block array),拒绝${action}`)
  }
  const meaningful = text.split('\n').filter(line => {
    const trimmed = line.trim()
    return trimmed !== '' && !trimmed.startsWith('#') && trimmed !== '---' && trimmed !== '...'
  })
  if (meaningful.length === 0) return value
  const first = meaningful[0]
  if (!/^-(?:\s|$)/.test(first)) {
    throw new Error(
      `cordis.patch.yml 顶层不是 block 序列(如 [] / [ ... ] / 映射/标量),无法安全${action};` +
      '请使用逐项 "- id: ..." 的 block 序列写法',
    )
  }
  return value
}

function splitBlocks(lines) {
  const out = []
  let start = -1
  for (let i = 0; i <= lines.length; i++) {
    const line = i < lines.length ? lines[i] : '- '
    if (/^- /.test(line) && start >= 0) {
      out.push({ lines: lines.slice(start, i), start, end: i })
      start = -1
    }
    if (i < lines.length && /^- /.test(line)) start = i
  }
  return out
}

function blockIdOf(blockLines) {
  const m = /^- id:\s*(.*?)\s*$/.exec(blockLines[0] ?? '')
  if (m === null) return null
  let id = m[1]
  if ((id.startsWith('"') && id.endsWith('"')) || (id.startsWith("'") && id.endsWith("'"))) {
    id = id.slice(1, -1)
  }
  return id
}

/**
 * 解析 marker 行:必须严格成对且唯一(半截/重复/顺序错误均抛错,enable/strip 双向)。
 * 返回 null(无 marker)或 { beginIdx, endIdx, restore, indent }。
 */
function analyzeMarkers(lines) {
  const begins = []
  const ends = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === LOCKDOWN_TERMINAL_BEGIN
      || trimmed.startsWith(`${LOCKDOWN_TERMINAL_BEGIN} `)
      || trimmed.startsWith(`${LOCKDOWN_TERMINAL_BEGIN}\t`)) {
      begins.push(i)
    }
    if (trimmed === LOCKDOWN_TERMINAL_END) ends.push(i)
  }
  if (begins.length === 0 && ends.length === 0) return null
  if (begins.length !== 1 || ends.length !== 1) {
    throw new Error(
      `lockdown marker 不成对(BEGIN ${begins.length} 个, END ${ends.length} 个),拒绝处理(请人工检查 cordis.patch.yml)`,
    )
  }
  const beginIdx = begins[0]
  const endIdx = ends[0]
  if (beginIdx > endIdx) {
    throw new Error('lockdown marker 顺序错误(END 出现在 BEGIN 之前),拒绝处理')
  }
  const beginLine = lines[beginIdx]
  const indentMatch = /^( *)/.exec(beginLine)
  const indent = indentMatch === null ? 0 : indentMatch[1].length
  const rest = beginLine.trim().slice(LOCKDOWN_TERMINAL_BEGIN.length).trim()
  let restore
  if (rest === '') restore = 'standalone'
  else if (rest === 'restore=disabled:false') restore = 'disabled:false'
  else if (rest === 'restore=absent') restore = 'absent'
  else throw new Error(`lockdown marker 附带无法识别的信息: ${rest}`)
  return { beginIdx, endIdx, restore, indent }
}

function effectiveTerminalDisabled(value) {
  if (!Array.isArray(value)) return undefined
  let disabled
  for (const entry of value) {
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      && entry.id === LOCKDOWN_TERMINAL_ROW_ID) {
      disabled = entry.disabled === true
    }
  }
  return disabled
}

/** 原子写:同目录临时文件 + fsync + 保留原文件权限 + rename。 */
export function writeFileAtomic(file, text) {
  const info = statSync(file)
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  let fd
  try {
    fd = openSync(tmp, 'wx', info.mode & 0o777)
    writeSync(fd, text)
    try { fsyncSync(fd) } catch { /* 某些文件系统不支持 fsync,不阻断 */ }
    try { fchmodSync(fd, info.mode & 0o777) } catch { /* 保留权限尽力而为 */ }
    closeSync(fd)
    fd = undefined
    renameSync(tmp, file)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
}

/**
 * 移除本工具注入的精确内容并恢复被改写/插入的显式行;marker 之间其它行必须保留。
 * 返回 { text, changed }。无 marker 原样返回;残缺/损坏 marker 抛错。
 */
export function stripLockdownBlock(text) {
  const lines = text.split('\n')
  const markers = analyzeMarkers(lines)
  if (markers === null) return { text, changed: false }
  const { beginIdx, endIdx, restore } = markers
  const inner = lines.slice(beginIdx + 1, endIdx)
  let kept
  if (restore === 'standalone') {
    const isRow = line => /^- id:\s*ui-sidebar-terminal\s*$/.test(line)
    const isDisabledTrue = line => /^ {2}disabled:\s*true\s*$/.test(line)
    const pairs = []
    for (let i = 0; i + 1 < inner.length; i++) {
      if (isRow(inner[i]) && isDisabledTrue(inner[i + 1])) pairs.push(i)
    }
    if (pairs.length !== 1) {
      throw new Error(
        `lockdown marker 块内未找到唯一的注入行(- id: ${LOCKDOWN_TERMINAL_ROW_ID} / disabled: true),拒绝 strip`,
      )
    }
    const pairStart = pairs[0]
    kept = inner.filter((_, i) => i !== pairStart && i !== pairStart + 1)
  } else if (restore === 'disabled:false') {
    const indexes = inner.flatMap((line, i) => (/^ {2}disabled:\s*true\s*$/.test(line) ? [i] : []))
    if (indexes.length !== 1) {
      throw new Error('lockdown marker 块内未找到唯一的注入 disabled: true 行(restore=disabled:false),拒绝 strip')
    }
    const target = indexes[0]
    kept = inner.map((line, i) => {
      if (i !== target) return line
      const indent = /^( *)/.exec(line)?.[1] ?? '  '
      return `${indent}disabled: false`
    })
  } else {
    // restore === 'absent'
    const indexes = inner.flatMap((line, i) => (/^ {2}disabled:\s*true\s*$/.test(line) ? [i] : []))
    if (indexes.length !== 1) {
      throw new Error('lockdown marker 块内未找到唯一的注入 disabled: true 行(restore=absent),拒绝 strip')
    }
    const target = indexes[0]
    kept = inner.filter((_, i) => i !== target)
  }
  const next = [
    ...lines.slice(0, beginIdx),
    ...kept,
    ...lines.slice(endIdx + 1),
  ].join('\n')
  if (next.includes(LOCKDOWN_TERMINAL_BEGIN) || next.includes(LOCKDOWN_TERMINAL_END)) {
    throw new Error('strip 后仍残留 lockdown marker,拒绝写入')
  }
  parsePatchYaml(next)
  return { text: next, changed: true }
}

/**
 * 启用:保证最终渲染中 ui-sidebar-terminal 为 disabled: true。
 * - 已有完整 marker 块:校验其确实生效后幂等返回;
 * - 无 marker:解析顶层形态,定位顶层 `- id: ui-sidebar-terminal` 条目块(重复→FATAL),
 *   按显式 disabled 行(仅直接子行 indent 2)覆盖/插入并写 marker;无条目块则末尾追加。
 * 返回 { text, changed }。
 */
export function enableLockdownBlock(text) {
  const lines = text.split('\n')
  const markers = analyzeMarkers(lines)
  const value = assertBlockSequence(text, '启用临时限制')
  if (markers !== null) {
    if (effectiveTerminalDisabled(value) !== true) {
      throw new Error(
        'lockdown marker 块存在但 ui-sidebar-terminal 未处于 disabled: true(可能被手工改写),拒绝继续',
      )
    }
    return { text, changed: false }
  }

  const rowBlocks = splitBlocks(lines).filter(block => blockIdOf(block.lines) === LOCKDOWN_TERMINAL_ROW_ID)
  if (rowBlocks.length > 1) {
    throw new Error(
      `cordis.patch.yml 存在多个 ${LOCKDOWN_TERMINAL_ROW_ID} 条目块(${rowBlocks.length} 个),请先消除重复后再启用临时限制`,
    )
  }
  let next
  if (rowBlocks.length === 0) {
    const block = LOCKDOWN_TERMINAL_BLOCK_LINES.join('\n') + '\n'
    const separator = text === '' || text.endsWith('\n') ? '' : '\n'
    next = `${text}${separator}${block}`
  } else {
    const block = rowBlocks[0]
    const directDisabled = []
    for (let i = block.start + 1; i < block.end; i++) {
      const line = lines[i]
      // 只认该条目块的直接子行(indent 2);嵌套块(如 config 下)里的 disabled 不参与判定。
      if (!/^ {2}disabled:/.test(line)) continue
      const m = /^ {2}disabled:\s*(true|false)\s*(?:#.*)?$/i.exec(line)
      if (m === null) {
        throw new Error(`cordis.patch.yml 中 ${LOCKDOWN_TERMINAL_ROW_ID} 的 disabled 值无法识别: ${line.trim()}`)
      }
      directDisabled.push({ index: i, value: m[1].toLowerCase() })
    }
    if (directDisabled.length > 1) {
      throw new Error(`cordis.patch.yml 中 ${LOCKDOWN_TERMINAL_ROW_ID} 存在重复的 disabled 行,请先消除重复`)
    }
    if (directDisabled.length === 1 && directDisabled[0].value === 'true') {
      // 已有显式 disabled: true → 幂等不追加
      if (effectiveTerminalDisabled(value) !== true) {
        throw new Error('无法确认 ui-sidebar-terminal 已停用(存在后续覆盖条目),拒绝启用')
      }
      return { text, changed: false }
    }
    const indent = '  '
    const beginIndented = `${indent}${LOCKDOWN_TERMINAL_BEGIN}`
    const endIndented = `${indent}${LOCKDOWN_TERMINAL_END}`
    if (directDisabled.length === 1) {
      // 显式 disabled: false → 覆盖为 true 并记录原值,strip 时恢复
      const target = directDisabled[0].index
      const replacement = [
        `${beginIndented} restore=disabled:false`,
        `${indent}disabled: true`,
        endIndented,
      ]
      next = [
        ...lines.slice(0, target),
        ...replacement,
        ...lines.slice(target + 1),
      ].join('\n')
    } else {
      // 无显式 disabled 行 → 在 `- id:` 行后插入并记录 restore=absent
      const replacement = [
        `${beginIndented} restore=absent`,
        `${indent}disabled: true`,
        endIndented,
      ]
      next = [
        ...lines.slice(0, block.start + 1),
        ...replacement,
        ...lines.slice(block.start + 1),
      ].join('\n')
    }
  }
  const nextValue = assertBlockSequence(next, '启用临时限制')
  if (effectiveTerminalDisabled(nextValue) !== true) {
    throw new Error('启用后 YAML 校验未确认 ui-sidebar-terminal 为 disabled: true,拒绝写入')
  }
  return { text: next, changed: true }
}

export function main(argv = process.argv.slice(2)) {
  const [command, file] = argv
  if (command !== 'strip' && command !== 'enable') {
    throw new Error('用法: apply-lockdown-patch.mjs <strip|enable> <cordis.patch.yml>')
  }
  if (file === undefined || file === '') throw new Error('缺少 cordis.patch.yml 路径')
  if (!existsSync(file)) {
    if (command === 'strip') return { changed: false, skipped: 'missing' }
    throw new Error(`文件不存在: ${file}`)
  }
  const before = readFileSync(file, 'utf8')
  const result = command === 'strip' ? stripLockdownBlock(before) : enableLockdownBlock(before)
  if (result.changed) writeFileAtomic(file, result.text)
  return { changed: result.changed, skipped: undefined }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const result = main()
    if (result.changed) console.log('[lockdown-patch] updated')
    else console.log(`[lockdown-patch] no-op${result.skipped === 'missing' ? ' (missing file)' : ''}`)
  } catch (error) {
    console.error(`[lockdown-patch] FATAL ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
