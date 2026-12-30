#!/usr/bin/env node
/**
 * 临时止血(2026-12-30 负责人临时处置;设计文档 85):在渲染后的 profile patch 里
 * 动态追加/移除「隐藏网页终端 UI」的覆盖行(不改静态模板,避免破坏模板默认校验;
 * 关闭时语义级还原:marker 移除、原值恢复;不保证逐字节——无末尾换行文件会补换行,
 * 上游整文档改写后可能残留分隔空行)。
 *
 * 用法:
 *   node apply-lockdown-patch.mjs strip <cordis.patch.yml>
 *   node apply-lockdown-patch.mjs enable <cordis.patch.yml>
 *
 * 约束(与 transplant-profile.mjs 配合;2026-12-30 PR #261 第二轮评审 B-2/m-5/m-6/m-7):
 * - 注入块必须带成对 BEGIN/END marker,并在 entrypoint 每次 render_profile 开头、
 *   PREV_PATCH 复制与 ensure_rendered 之前先 strip——否则 marker 块会被当成用户行
 *   移植或显式停用标记保留,关闭措施后删不掉;
 * - **对外部改写健壮(B-2)**:插件页开关 `ui-sidebar-terminal` 会经上游
 *   `dsh-plugin-manager` 的 `writePluginEnabled` 整文档重写(deleteIn 删除条目并把
 *   commentBefore 迁移到下一项/文末,或 setIn disabled:false|true)。strip 只移除
 *   marker 自身;若 marker 之间仍是本工具注入的形态则精确还原/移除,若已被外部改写
 *   (条目被删、disabled 被改成 false、或追加了别的条目)则按「已被外部接管」处理:
 *   **仅清理 marker 行,保留外部写入的条目/值,不 throw**;仅 marker 自身不成对/
 *   重复/顺序错误/附带无法识别的恢复信息才抛错(enable/strip 双向校验);
 * - marker 恢复信息(m-5/M-3):改写已有 disabled 行时在 BEGIN 行保存**原始行**
 *   base64url(`restore=line:<b64url>`),strip 写回时保留原值/大小写/行尾注释并取
 *   当前 `disabled` 行的前导缩进重建(上游 writePluginEnabled 整文档重写会把根缩进
 *   归一成 0/2,原样写回 4 空格原行会产出非法 YAML);严格校验 base64url 往返与
 *   值行形态,损坏 marker 拒绝而非写回 null;向后兼容旧 `restore=disabled:false`
 *   (按当前缩进重建 `disabled: false`);无显式行则 `restore=absent`;无条目块追加
 *   的整块为无负载 standalone,strip 按 mapping 结构删除整个注入条目(含外部追加
 *   的键),不留下失属/dangling 键行。CRLF 文件按原行尾处理,不把 `\r` 误当内容/注释;
 * - marker 识别(m-6):只认**独立注释行**(行首空白后 `# __ETERNA...`),并用 YAML AST
 *   的标量区段排除块标量/多行引号字符串内出现的同文文本;strip 后残留检查同样走
 *   结构化识别(块标量里的 marker 文本不算残留);
 * - 顶层结构(m-7)按 YAML 解析结果判定:空/仅注释文档可追加;必须是 block 序列
 *   (`doc.contents` 为 YAMLSeq 且非 flow),`[]`/flow 序列/映射/标量/FATAL 拒绝;
 *   `%YAML` 指令、文档结束符 `...` 与根缩进 block 序列(如 `  - id:`)合法,追加
 *   新块时尊重根缩进并插在 `...` 之前;
 * - 显式 `disabled: false`(或 `False`/行尾注释)条目直接子行:覆盖为 true 并在
 *   marker 记录原行,strip 时恢复原值;无显式行则在 `- id:` 后插入并记录
 *   `restore=absent`;已有显式 `disabled: true` 则幂等不追加;嵌套块里的 disabled
 *   (更深缩进)不参与判定;重复 ui-sidebar-terminal 条目块 → FATAL;
 * - enable 幂等(已有 marker 块且有效则零写入;marker 残留但外部已接管时先清理再
 *   重新注入);strip 幂等(无 marker 块则零写入);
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

/** 无显式条目块时追加的 marker 块(顶层 block 序列,根缩进 0)。 */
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

function requireYaml() {
  const yaml = loadYaml()
  if (yaml === null || yaml === undefined) {
    throw new Error('找不到 yaml 解析库,无法校验 cordis.patch.yml 结构(拒绝写入)')
  }
  return yaml
}

function parsePatchDocument(text) {
  const yaml = requireYaml()
  const doc = yaml.parseDocument(text, { customTags: YAML_JS_TAG })
  if (doc.errors.length > 0) {
    throw new Error(`cordis.patch.yml YAML 解析失败: ${doc.errors[0].message}`)
  }
  return { yaml, doc }
}

function parsePatchYaml(text) {
  return parsePatchDocument(text).doc.toJS()
}

/** 去掉 CRLF 文件行尾的 `\r`,用于内容比较/正则(保留原数组行不改写)。 */
function bodyOf(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** 行尾后缀:按文件是否含 CRLF 决定新插入行是否带 `\r`(split('\n') 语义)。 */
function crlfSuffix(text) {
  return text.includes('\r\n') ? '\r' : ''
}

/**
 * 顶层为 block 序列(或空/仅注释文档)的 AST 判定(m-7),并返回根条目缩进。
 * `[]`/`[ ... ]` 解析为 flow YAMLSeq;映射/标量等非 YAMLSeq;空文档/仅注释/仅指令
 * `doc.contents` 为 null/undefined。`%YAML`、`...` 由 yaml 解析器正常处理。
 */
function assertBlockSequence(text, action) {
  const { yaml, doc } = parsePatchDocument(text)
  const value = doc.toJS()
  const contents = doc.contents
  if (contents === null || contents === undefined) {
    return { value, rootIndent: 0, empty: true }
  }
  if (!yaml.isSeq(contents) || contents.flow === true) {
    throw new Error(
      `cordis.patch.yml 顶层不是 block 序列(block array;[] / flow 序列 / 映射 / 标量均不支持),无法安全${action};` +
      '请使用逐项 "- id: ..." 的 block 序列写法',
    )
  }
  const rangeStart = Array.isArray(contents.range) ? contents.range[0] : undefined
  let rootIndent = 0
  if (typeof rangeStart === 'number' && rangeStart >= 0) {
    const lineStart = text.lastIndexOf('\n', rangeStart - 1) + 1
    const prefix = text.slice(lineStart, rangeStart)
    if (/^ *$/.test(prefix)) rootIndent = prefix.length
  }
  return { value, rootIndent, empty: false }
}

/**
 * 收集多行 Scalar(块标量/多行引号字符串)的文本区间,用于 m-6 排除其内部的
 * 伪 marker 文本(如 config.script 的块标量里写了 `# __ETERNA...` 示例)。
 */
function multilineScalarRanges(text) {
  const ranges = []
  let doc
  try {
    doc = requireYaml().parseDocument(text, { customTags: YAML_JS_TAG })
  } catch {
    return ranges
  }
  if (doc.errors.length > 0) return ranges
  const visit = node => {
    if (node === null || node === undefined) return
    const yaml = requireYaml()
    if (yaml.isScalar(node)) {
      const range = node.range
      if (Array.isArray(range) && typeof range[0] === 'number' && typeof range[1] === 'number') {
        const start = range[0]
        const end = range[1]
        if (end > start && text.slice(start, end).includes('\n')) ranges.push([start, end])
      }
      return
    }
    if (yaml.isMap(node)) {
      for (const pair of node.items) {
        visit(pair.key)
        visit(pair.value)
      }
      return
    }
    if (yaml.isSeq(node)) {
      for (const item of node.items) visit(item)
    }
  }
  visit(doc.contents)
  return ranges
}

/** 行首字符偏移表(不含行尾换行),对应 lines = text.split('\n')。 */
function lineStartOffsets(lines) {
  const offsets = []
  let offset = 0
  for (const line of lines) {
    offsets.push(offset)
    offset += line.length + 1
  }
  return offsets
}

function excludedLineSet(text, lines) {
  const ranges = multilineScalarRanges(text)
  if (ranges.length === 0) return new Set()
  const offsets = lineStartOffsets(lines)
  const excluded = new Set()
  for (let i = 0; i < lines.length; i++) {
    const start = offsets[i]
    if (ranges.some(([from, to]) => start > from && start < to)) excluded.add(i)
  }
  return excluded
}

const BEGIN_SINGLE_PREFIX = `${LOCKDOWN_TERMINAL_BEGIN} `
const BEGIN_TAB_PREFIX = `${LOCKDOWN_TERMINAL_BEGIN}\t`

function isBeginLine(body) {
  const trimmedStart = body.replace(/^[ \t]+/, '')
  return trimmedStart === LOCKDOWN_TERMINAL_BEGIN
    || trimmedStart.startsWith(BEGIN_SINGLE_PREFIX)
    || trimmedStart.startsWith(BEGIN_TAB_PREFIX)
}

function isEndLine(body) {
  return body.replace(/^[ \t]+/, '') === LOCKDOWN_TERMINAL_END
}

function decodeOriginalLine(token) {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error(`lockdown marker 的原始行编码损坏: ${token.slice(0, 24)}`)
  }
  let decoded
  try {
    const bytes = Buffer.from(token, 'base64url')
    // base64url 严格往返:截断/非法尾位会被 Buffer.from 静默接受,往返不等即损坏。
    if (bytes.toString('base64url') !== token) {
      throw new Error('non-canonical')
    }
    decoded = bytes.toString('utf8')
  } catch {
    throw new Error('lockdown marker 的原始行无法解码(可能已损坏)')
  }
  if (decoded === '' || decoded.includes('\n') || decoded.includes('\r') || decoded.includes('\0')
    || !/^\s*disabled:\s*(?:true|false)\s*(?:#.*)?$/i.test(decoded)) {
    throw new Error('lockdown marker 的原始行解码结果不是合法 disabled 行(可能已损坏)')
  }
  return decoded
}

/**
 * 解析 marker 行:必须严格成对且唯一(半截/重复/顺序错误均抛错,enable/strip 双向)。
 * 结构化识别:只认独立注释行且不在块标量/多行字符串内(m-6)。
 * 返回 null(无 marker)或 { beginIdx, endIdx, restore, originalLine, beginIndent }。
 */
function analyzeMarkers(lines, text) {
  const excluded = excludedLineSet(text, lines)
  const begins = []
  const ends = []
  for (let i = 0; i < lines.length; i++) {
    if (excluded.has(i)) continue
    const body = bodyOf(lines[i])
    if (isBeginLine(body)) begins.push(i)
    else if (isEndLine(body)) ends.push(i)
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
  const beginBody = bodyOf(lines[beginIdx])
  const indentMatch = /^( *)/.exec(beginBody)
  const beginIndent = indentMatch === null ? 0 : indentMatch[1].length
  const trimmed = beginBody.replace(/^[ \t]+/, '')
  const rest = trimmed.slice(LOCKDOWN_TERMINAL_BEGIN.length).trim()
  let restore
  let originalLine
  if (rest === '') {
    restore = 'standalone'
  } else if (rest === 'restore=absent') {
    restore = 'absent'
  } else if (rest === 'restore=disabled:false') {
    // 向后兼容旧 marker(未保存原行);按标准两空格缩进还原。
    restore = 'line'
    originalLine = '  disabled: false'
  } else if (rest.startsWith('restore=line:')) {
    restore = 'line'
    originalLine = decodeOriginalLine(rest.slice('restore=line:'.length))
  } else {
    throw new Error(`lockdown marker 附带无法识别的信息: ${rest}`)
  }
  return { beginIdx, endIdx, restore, originalLine, beginIndent }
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

/** 条目块内直接子行的常见缩进(取块内首个子行的缩进;无则 rootIndent+2)。 */
function directChildIndent(lines, block, rootIndent) {
  for (let i = block.start + 1; i < block.end; i++) {
    const body = bodyOf(lines[i])
    if (body.trim() === '' || body.trimStart().startsWith('#')) continue
    const m = /^( *)/.exec(body)
    if (m !== null && m[1].length > rootIndent) return m[1].length
    break
  }
  return rootIndent + 2
}

function splitBlocks(lines, rootIndent) {
  const prefix = ' '.repeat(rootIndent)
  const itemRe = new RegExp(`^${prefix}-(?: |$)`)
  const out = []
  let start = -1
  for (let i = 0; i <= lines.length; i++) {
    const body = i < lines.length ? bodyOf(lines[i]) : `${prefix}- `
    if (itemRe.test(body) && start >= 0) {
      out.push({ lines: lines.slice(start, i), start, end: i })
      start = -1
    }
    if (i < lines.length && itemRe.test(body)) start = i
  }
  return out
}

function blockIdOf(blockLines, rootIndent) {
  const prefix = ' '.repeat(rootIndent)
  const first = bodyOf(blockLines[0] ?? '')
  const m = new RegExp(`^${prefix}- id:\\s*(.*?)\\s*$`).exec(first)
  if (m === null) return null
  let id = m[1]
  if ((id.startsWith('"') && id.endsWith('"')) || (id.startsWith("'") && id.endsWith("'"))) {
    id = id.slice(1, -1)
  }
  return id
}

/**
 * 移除本工具注入的精确内容并恢复被改写/插入的显式行;marker 之间其它行必须保留。
 * B-2:外部改写(插件页开关导致条目被删/值被改)时按「已被外部接管」仅清理 marker,
 * 保留外部写入内容,不 throw。返回 { text, changed }。无 marker 原样返回;
 * 残缺/损坏 marker 抛错。
 */
export function stripLockdownBlock(text) {
  const lines = text.split('\n')
  const markers = analyzeMarkers(lines, text)
  if (markers === null) return { text, changed: false }
  const { beginIdx, endIdx, restore, originalLine } = markers
  const inner = lines.slice(beginIdx + 1, endIdx)
  let kept = inner
  if (restore === 'standalone') {
    // 注入形态:BEGIN / `<indent>- id: ui-sidebar-terminal` / `<indent+2>disabled: true` / END。
    // 按 mapping 结构删除整个注入条目:外部给该条目追加的键(更深缩进/嵌套块)一并移除,
    // 不留下失属键行挂到上一插件;仅当该条目仍为我们的注入态(直接子键 disabled: true)
    // 时删除,外部把 disabled 改成 false 或改了 id 视为已接管,保留其内容只清 marker。
    const idRe = /^( *)- id:\s*(?:"ui-sidebar-terminal"|'ui-sidebar-terminal'|ui-sidebar-terminal)\s*(?:#.*)?$/
    const candidates = []
    for (let i = 0; i < inner.length; i++) {
      const m = idRe.exec(bodyOf(inner[i]))
      if (m !== null) candidates.push({ index: i, indent: m[1].length })
    }
    if (candidates.length === 1) {
      const { index, indent } = candidates[0]
      let end = index + 1
      let mappingIndent
      let directDisabled = false
      while (end < inner.length) {
        const body = bodyOf(inner[end])
        if (body.trim() === '') break
        const lead = /^( *)/.exec(body)[1].length
        const trimmed = body.trimStart()
        if (lead <= indent) break
        if (trimmed.startsWith('#')) { end++; continue }
        if (mappingIndent === undefined) mappingIndent = lead
        if (lead === mappingIndent) {
          const dm = /^disabled:(.*)$/.exec(trimmed)
          if (dm !== null) {
            const vm = /^\s*(true|false)\s*(?:#.*)?$/i.exec(dm[1])
            directDisabled = vm !== null && vm[1].toLowerCase() === 'true'
          }
        }
        // 更深缩进(嵌套映射/块标量)属该条目 mapping,一并吸收。
        end++
      }
      kept = directDisabled
        ? inner.filter((_, i) => i < index || i >= end)
        : inner
    } else {
      // 条目被删 / 改了 id / 重复候选 → 只清理 marker。
      kept = inner
    }
  } else if (restore === 'line') {
    const target = originalLine ?? 'disabled: false'
    const nonblank = inner.flatMap((line, i) => (bodyOf(line).trim() !== '' ? [i] : []))
    if (nonblank.length === 1) {
      const idx = nonblank[0]
      const body = bodyOf(inner[idx])
      if (/^ *disabled:\s*true\s*(?:#.*)?$/i.test(body)) {
        // M-3:按当前行的前导缩进重建原行(保留原值/大小写/行尾注释),避免上游
        // 整文档改写归一根缩进后把旧绝对缩进写回产出非法 YAML。
        const currentIndent = /^ */.exec(body)[0]
        const rebuilt = `${currentIndent}${target.replace(/^[ \t]+/, '')}`
        const suffix = inner[idx].endsWith('\r') ? '\r' : (crlfSuffix(text))
        kept = inner.map((line, i) => (i === idx ? `${rebuilt}${suffix}` : line))
      } else {
        // 外部把 disabled 改成 false 或其它值 → 已被外部接管,保留其值只清理 marker。
        kept = inner
      }
    } else {
      kept = inner
    }
  } else {
    // restore === 'absent'
    const nonblank = inner.flatMap((line, i) => (bodyOf(line).trim() !== '' ? [i] : []))
    if (nonblank.length === 1) {
      const body = bodyOf(inner[nonblank[0]])
      if (/^ *disabled:\s*true\s*(?:#.*)?$/i.test(body)) {
        kept = inner.filter((_, i) => i !== nonblank[0])
      }
    } else if (nonblank.length > 0) {
      // 外部追加了其它内容 → 保留,不猜哪一行是本工具插入的。
      kept = inner
    }
  }
  const next = [
    ...lines.slice(0, beginIdx),
    ...kept,
    ...lines.slice(endIdx + 1),
  ].join('\n')
  // m-6:残留检查按结构化 marker 识别(块标量内的同文文本不算残留)。
  const nextLines = next.split('\n')
  if (analyzeMarkers(nextLines, next) !== null) {
    throw new Error('strip 后仍残留 lockdown marker,拒绝写入')
  }
  parsePatchYaml(next)
  return { text: next, changed: true }
}

/**
 * 在文末追加 block 序列块;若文档存在显式结束行 `...`,插在其之前(否则 yaml 会把
 * `...` 之后的内容解析成第二个文档并报错)。尊重根缩进/CRLF。
 */
function appendBlockLines(text, blockBodies, rootIndent) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const indented = blockBodies.map(body => (rootIndent === 0 || body === '' ? body : `${' '.repeat(rootIndent)}${body}`))
  const blockText = indented.join(eol) + eol
  const lines = text.split('\n')
  let endMarkerIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const body = bodyOf(lines[i])
    if (body.trim() === '') continue
    if (/^\.\.\.\s*(?:#.*)?$/.test(body)) { endMarkerIdx = i; break }
    if (body.trimStart().startsWith('#')) continue
    break
  }
  if (endMarkerIdx >= 0) {
    const before = lines.slice(0, endMarkerIdx)
    const after = lines.slice(endMarkerIdx)
    const beforeText = before.length > 0 ? `${before.join('\n')}\n` : ''
    return `${beforeText}${blockText}${after.join('\n')}`
  }
  if (text === '') return blockText
  const separator = text.endsWith('\n') ? '' : eol
  return `${text}${separator}${blockText}`
}

/**
 * 启用:保证最终渲染中 ui-sidebar-terminal 为 disabled: true。
 * - 已有完整 marker 块且生效:幂等返回;
 * - marker 残留但已被外部改写(如插件页把 disabled 改为 false):先清理 marker 再重装;
 * - 无 marker:解析顶层形态(AST),定位顶层 `- id: ui-sidebar-terminal` 条目块
 *   (重复→FATAL),按显式 disabled 直接子行覆盖/插入并写 marker(原行 base64url);
 *   无条目块则末尾追加(插在 `...` 之前)。
 * 返回 { text, changed }。
 */
export function enableLockdownBlock(text) {
  const initialMarkers = analyzeMarkers(text.split('\n'), text)
  const initial = assertBlockSequence(text, '启用临时限制')
  if (initialMarkers !== null) {
    if (effectiveTerminalDisabled(initial.value) === true) {
      return { text, changed: false }
    }
    // 外部改写留下 stale marker(如插件页 setIn disabled:false 但注释仍在):
    // 清理 marker(外部值保留)后按正常流程重新注入。
    const stripped = stripLockdownBlock(text)
    if (!stripped.changed) {
      throw new Error('lockdown marker 存在但无法清理,拒绝启用')
    }
    const retried = enableLockdownBlock(stripped.text)
    return { text: retried.text, changed: true }
  }

  const lines = text.split('\n')
  const rootIndent = initial.rootIndent
  const suffix = crlfSuffix(text)
  const rowBlocks = splitBlocks(lines, rootIndent)
    .filter(block => blockIdOf(block.lines, rootIndent) === LOCKDOWN_TERMINAL_ROW_ID)
  if (rowBlocks.length > 1) {
    throw new Error(
      `cordis.patch.yml 存在多个 ${LOCKDOWN_TERMINAL_ROW_ID} 条目块(${rowBlocks.length} 个),请先消除重复后再启用临时限制`,
    )
  }
  let next
  if (rowBlocks.length === 0) {
    const blockBodies = [
      LOCKDOWN_TERMINAL_BEGIN,
      `- id: ${LOCKDOWN_TERMINAL_ROW_ID}`,
      '  disabled: true',
      LOCKDOWN_TERMINAL_END,
    ]
    next = appendBlockLines(text, blockBodies, rootIndent)
  } else {
    const block = rowBlocks[0]
    const childIndent = directChildIndent(lines, block, rootIndent)
    const childPrefix = ' '.repeat(childIndent)
    const directDisabledRe = new RegExp(`^ {${childIndent}}disabled:(.*)$`)
    const directDisabled = []
    for (let i = block.start + 1; i < block.end; i++) {
      const body = bodyOf(lines[i])
      const dm = directDisabledRe.exec(body)
      if (dm === null) continue
      const m = /^\s*(true|false)\s*(?:#.*)?$/i.exec(dm[1])
      if (m === null) {
        throw new Error(`cordis.patch.yml 中 ${LOCKDOWN_TERMINAL_ROW_ID} 的 disabled 值无法识别: ${body.trim()}`)
      }
      directDisabled.push({ index: i, value: m[1].toLowerCase() })
    }
    if (directDisabled.length > 1) {
      throw new Error(`cordis.patch.yml 中 ${LOCKDOWN_TERMINAL_ROW_ID} 存在重复的 disabled 行,请先消除重复`)
    }
    if (directDisabled.length === 1 && directDisabled[0].value === 'true') {
      // 已有显式 disabled: true → 幂等不追加
      if (effectiveTerminalDisabled(initial.value) !== true) {
        throw new Error('无法确认 ui-sidebar-terminal 已停用(存在后续覆盖条目),拒绝启用')
      }
      return { text, changed: false }
    }
    const mk = body => `${body}${suffix}`
    if (directDisabled.length === 1) {
      // 显式 disabled: false(可含行尾注释/大小写)→ 覆盖为 true 并在 marker 保存原行
      const target = directDisabled[0].index
      const originalBody = bodyOf(lines[target])
      const token = Buffer.from(originalBody, 'utf8').toString('base64url')
      const replacement = [
        mk(`${childPrefix}${LOCKDOWN_TERMINAL_BEGIN} restore=line:${token}`),
        mk(`${childPrefix}disabled: true`),
        mk(`${childPrefix}${LOCKDOWN_TERMINAL_END}`),
      ]
      next = [
        ...lines.slice(0, target),
        ...replacement,
        ...lines.slice(target + 1),
      ].join('\n')
    } else {
      // 无显式 disabled 行 → 在 `- id:` 行后插入并记录 restore=absent
      const replacement = [
        mk(`${childPrefix}${LOCKDOWN_TERMINAL_BEGIN} restore=absent`),
        mk(`${childPrefix}disabled: true`),
        mk(`${childPrefix}${LOCKDOWN_TERMINAL_END}`),
      ]
      next = [
        ...lines.slice(0, block.start + 1),
        ...replacement,
        ...lines.slice(block.start + 1),
      ].join('\n')
    }
  }
  const nextValue = assertBlockSequence(next, '启用临时限制').value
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
