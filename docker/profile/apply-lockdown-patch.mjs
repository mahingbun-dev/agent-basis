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
 * 约束(与 transplant-profile.mjs 配合):
 * - 注入块必须带 BEGIN/END marker,并在 entrypoint 每次 render_profile 开头、PREV_PATCH
 *   复制与 ensure_rendered 之前先 strip——否则 marker 块会被当成用户行移植或显式停用
 *   标记保留,关闭措施后删不掉;
 * - enable 幂等(已有 marker 块则零写入);strip 幂等(无 marker 块则零写入);
 * - 失败(文件缺失/读写失败)非 0 退出,由 entrypoint 按 FATAL 拒启。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const LOCKDOWN_TERMINAL_BEGIN = '# __ETERNA_LOCKDOWN_TERMINAL_BEGIN__'
export const LOCKDOWN_TERMINAL_END = '# __ETERNA_LOCKDOWN_TERMINAL_END__'

/** 必须隐藏的客户端行(唯一终端 UI bundle;4 个槽位 + terminal.new 快捷键均在其中)。 */
export const LOCKDOWN_TERMINAL_ROW_ID = 'ui-sidebar-terminal'

export const LOCKDOWN_TERMINAL_BLOCK_LINES = [
  LOCKDOWN_TERMINAL_BEGIN,
  `- id: ${LOCKDOWN_TERMINAL_ROW_ID}`,
  '  disabled: true',
  LOCKDOWN_TERMINAL_END,
]

/** 移除 marker 块;返回 { text, changed }。未找到 marker 时原样返回。 */
export function stripLockdownBlock(text) {
  const lines = text.split('\n')
  const out = []
  let changed = false
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trimEnd()
    if (!inBlock && trimmed === LOCKDOWN_TERMINAL_BEGIN) {
      inBlock = true
      changed = true
      continue
    }
    if (inBlock) {
      if (trimmed === LOCKDOWN_TERMINAL_END) inBlock = false
      continue
    }
    out.push(line)
  }
  if (inBlock) throw new Error('lockdown marker 块缺少结束标记,拒绝处理(避免静默破坏 profile)')
  return { text: out.join('\n'), changed }
}

function hasExplicitDisabledRow(text) {
  // 已有同 id 且显式 disabled: true 的行块(用户/模板自定义):不必重复注入,
  // 也不应在其上叠加;但只在「无 marker 块」时走到这里。
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*- id: (\S+)\s*$/.exec(lines[i] ?? '')
    if (m?.[1] !== LOCKDOWN_TERMINAL_ROW_ID) continue
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? ''
      if (/^\s*- id: /.test(next)) break
      if (/^\s+disabled:\s*true\s*$/.test(next)) return true
    }
  }
  return false
}

/** 追加 marker 块(幂等);返回 { text, changed }。 */
export function enableLockdownBlock(text) {
  if (text.includes(LOCKDOWN_TERMINAL_BEGIN) || text.includes(LOCKDOWN_TERMINAL_END)) {
    // 半截 marker 视作损坏(不能悄悄叠加第二块)
    const hasBegin = text.includes(LOCKDOWN_TERMINAL_BEGIN)
    const hasEnd = text.includes(LOCKDOWN_TERMINAL_END)
    if (!(hasBegin && hasEnd)) throw new Error('lockdown marker 块不完整,请在 entrypoint 先执行 strip')
    return { text, changed: false }
  }
  if (hasExplicitDisabledRow(text)) return { text, changed: false }
  const suffix = text.endsWith('\n') ? '' : '\n'
  const block = `${LOCKDOWN_TERMINAL_BLOCK_LINES.join('\n')}\n`
  return { text: `${text}${suffix}${block}`, changed: true }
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
  if (result.changed) writeFileSync(file, result.text)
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
