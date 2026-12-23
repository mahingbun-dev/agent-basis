/**
 * 文本行级改动摘要(改动卡片用):新增/删除行数与少量变更样例。
 * 纯函数、无依赖;超大文档退化为首尾公共前缀裁剪后的计数,保证 O(n)。
 */

/** 一行变更样例。 */
export interface DiffSampleLine {
  readonly type: 'add' | 'del'
  readonly text: string
}

/** 改动摘要。 */
export interface LineDiffSummary {
  readonly added: number
  readonly removed: number
  readonly samples: readonly DiffSampleLine[]
}

/** 枚举 diff 操作的中间形态。 */
type DiffOp = { readonly type: 'equal' | 'add' | 'del'; readonly text: string }

/** 大文档阈值:超过即走快速近似(只统计首尾公共部分之外的行)。 */
const MAX_DP_CELLS = 4_000_000

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n?/g, '\n').split('\n')
}

/** 经典 LCS 行 diff(小文本)。 */
function lcsOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  const n = before.length
  const m = after.length
  const cols = m + 1
  const table = new Uint32Array((n + 1) * cols)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * cols + j] = before[i] === after[j]
        ? (table[(i + 1) * cols + (j + 1)] ?? 0) + 1
        : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + (j + 1)] ?? 0)
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: 'equal', text: before[i] ?? '' })
      i++
      j++
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + (j + 1)] ?? 0)) {
      ops.push({ type: 'del', text: before[i] ?? '' })
      i++
    } else {
      ops.push({ type: 'add', text: after[j] ?? '' })
      j++
    }
  }
  while (i < n) ops.push({ type: 'del', text: before[i++] ?? '' })
  while (j < m) ops.push({ type: 'add', text: after[j++] ?? '' })
  return ops
}

/** 大文本快速近似:裁掉公共前缀/后缀,中间段按整段增删计。 */
function fastOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--
    endAfter--
  }
  const ops: DiffOp[] = []
  for (let i = 0; i < start; i++) ops.push({ type: 'equal', text: before[i] ?? '' })
  for (let i = start; i < endBefore; i++) ops.push({ type: 'del', text: before[i] ?? '' })
  for (let i = start; i < endAfter; i++) ops.push({ type: 'add', text: after[i] ?? '' })
  for (let i = endBefore; i < before.length; i++) ops.push({ type: 'equal', text: before[i] ?? '' })
  void endAfter
  return ops
}

/**
 * 计算两次文本快照之间的行级改动摘要。
 * @returns 无改动返回 undefined。
 */
export function lineDiffSummary(before: string, after: string): LineDiffSummary | undefined {
  if (before === after) return undefined
  const a = splitLines(before)
  const b = splitLines(after)
  const ops = a.length * b.length <= MAX_DP_CELLS ? lcsOps(a, b) : fastOps(a, b)
  let added = 0
  let removed = 0
  const samples: DiffSampleLine[] = []
  for (const op of ops) {
    if (op.type === 'add') added++
    else if (op.type === 'del') removed++
    if (op.type !== 'equal' && samples.length < 6 && op.text.trim() !== '') {
      samples.push({ type: op.type, text: op.text.length > 120 ? `${op.text.slice(0, 117)}…` : op.text })
    }
  }
  if (added === 0 && removed === 0) return undefined
  return { added, removed, samples }
}
