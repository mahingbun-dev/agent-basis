#!/usr/bin/env node
/**
 * danger-full-access 预设块渲染开关（开发 84 §2.6 / V-ISO-11）。
 *
 * 模板把 danger-full-access 预设包在起止标记注释里；entrypoint 每次渲染后按
 * 有效 `ETERNA_ALLOW_FULL_ACCESS`（默认 0；降级/自检失败强制 0）调用本脚本：
 * - 允许：保留/补回标记块（`sandbox: danger-full-access` + `approval: never`）；
 * - 禁止：删除标记块（以及防御性删除未标记的 permission 内 danger 预设块）。
 *
 * 该后处理不依赖模板哈希门控：env 切换时即使模板未变，每次启动都会修正目标
 * 文件（满足 V-ISO-11 的“env 变化需允许重渲染或每次按当前 env 后处理”）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BEGIN_MARKER = '__ETERNA_FULL_ACCESS_PRESET_BEGIN__'
const END_MARKER = '__ETERNA_FULL_ACCESS_PRESET_END__'

function hasMarkerBlock(lines) {
  let inBlock = false
  for (const line of lines) {
    if (line.includes(BEGIN_MARKER)) inBlock = true
    else if (line.includes(END_MARKER) && inBlock) return true
  }
  return false
}

function stripMarkerBlock(text) {
  const lines = text.split('\n')
  const out = []
  let inBlock = false
  let changed = false
  for (const line of lines) {
    if (line.includes(BEGIN_MARKER)) {
      inBlock = true
      changed = true
      continue
    }
    if (inBlock) {
      if (line.includes(END_MARKER)) inBlock = false
      continue
    }
    out.push(line)
  }
  return { text: out.join('\n'), changed }
}

/** 定位 permission 顶层行块范围 [start, end) 及其中是否有 presets/danger 预设。 */
function findPermissionRange(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*-\s+id:\s*permission\s*$/u.test(lines[i])) continue
    let end = lines.length
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^-\s+/u.test(lines[j]) || /^#/u.test(lines[j])) {
        end = j
        break
      }
    }
    return { start: i, end }
  }
  return undefined
}

function hasActiveDangerPreset(lines, range) {
  if (!range) return false
  for (let i = range.start; i < range.end; i += 1) {
    if (/^\s*danger-full-access:\s*$/u.test(lines[i])) return true
  }
  return false
}

function stripUnmarkedDangerPreset(text) {
  const lines = text.split('\n')
  const range = findPermissionRange(lines)
  if (!range) return { text, changed: false }
  const out = []
  let changed = false
  let skipping = false
  let skipIndent = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (i >= range.start && i < range.end) {
      if (skipping) {
        const trimmed = line.trim()
        const indent = (/^\s*/u.exec(line) ?? [''])[0].length
        if (trimmed === '' || indent > skipIndent) continue
        skipping = false
      }
      const match = /^(\s*)danger-full-access:\s*$/u.exec(line)
      if (match) {
        skipping = true
        skipIndent = match[1].length
        changed = true
        continue
      }
    }
    out.push(line)
  }
  return { text: out.join('\n'), changed }
}

function insertMarkerBlock(text) {
  const lines = text.split('\n')
  const range = findPermissionRange(lines)
  if (!range) return { text, changed: false, inserted: false }
  // 已有未标记的 active danger 预设：保持现状（视为已启用）。
  if (hasActiveDangerPreset(lines, range)) return { text, changed: false, inserted: false }
  let wsStart = -1
  let wsIndent = 0
  for (let i = range.start; i < range.end; i += 1) {
    const match = /^(\s*)workspace-write:\s*$/u.exec(lines[i])
    if (match) {
      wsStart = i
      wsIndent = match[1].length
      break
    }
  }
  if (wsStart < 0) return { text, changed: false, inserted: false }
  // workspace-write 子块结束于下一条缩进 <= wsIndent 的非空行之前。
  let insertAfter = wsStart
  for (let i = wsStart + 1; i < range.end; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = (/^\s*/u.exec(line) ?? [''])[0].length
    if (indent <= wsIndent) break
    insertAfter = i
  }
  const pad = ' '.repeat(wsIndent)
  const block = [
    `${pad}# ${BEGIN_MARKER}`,
    `${pad}danger-full-access:`,
    `${pad}  sandbox: danger-full-access`,
    `${pad}  approval: never`,
    `${pad}# ${END_MARKER}`,
  ]
  lines.splice(insertAfter + 1, 0, ...block)
  return { text: lines.join('\n'), changed: true, inserted: true }
}

/**
 * 纯变换：返回处理后的文本与结果元信息。
 * @param {string} text
 * @param {boolean} allow
 */
function applyFullAccessPreset(text, allow) {
  if (allow === true) {
    if (hasMarkerBlock(text.split('\n'))) {
      return { text, changed: false, present: true, mode: 'enabled' }
    }
    const inserted = insertMarkerBlock(text)
    if (!inserted.changed) {
      const range = findPermissionRange(text.split('\n'))
      const active = hasActiveDangerPreset(text.split('\n'), range)
      return { text, changed: false, present: active, mode: active ? 'enabled' : 'no-preset' }
    }
    return { text: inserted.text, changed: true, present: true, mode: 'enabled' }
  }
  const stripped = stripMarkerBlock(text)
  let next = stripped.text
  let changed = stripped.changed
  const unmarked = stripUnmarkedDangerPreset(next)
  if (unmarked.changed) {
    next = unmarked.text
    changed = true
  }
  const range = findPermissionRange(next.split('\n'))
  if (!range) return { text: next, changed, present: false, mode: 'no-preset' }
  return { text: next, changed, present: false, mode: 'disabled' }
}

function parseArgs(argv) {
  let file
  let allow = false
  for (const arg of argv) {
    if (arg === '--allow-full-access' || arg === '--allow=1') allow = true
    else if (arg === '--disable-full-access' || arg === '--allow=0') allow = false
    else if (arg === '--help' || arg === '-h') return { help: true }
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`)
    else if (file === undefined) file = arg
    else throw new Error(`多余参数：${arg}`)
  }
  if (file === undefined) throw new Error('缺少目标文件路径')
  return { help: false, file, allow }
}

function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`[full-access-preset] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    process.stdout.write('usage: full-access-preset.mjs <file> [--allow-full-access|--disable-full-access]\n')
    return
  }
  const original = readFileSync(parsed.file, 'utf8')
  const result = applyFullAccessPreset(original, parsed.allow)
  if (result.changed) writeFileSync(parsed.file, result.text)
  process.stdout.write(`${JSON.stringify({ allow: parsed.allow, changed: result.changed, present: result.present, mode: result.mode })}\n`)
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main()
}

export { applyFullAccessPreset, stripMarkerBlock, insertMarkerBlock, parseArgs, BEGIN_MARKER, END_MARKER }
