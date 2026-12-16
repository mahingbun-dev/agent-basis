/**
 * 用户控制指令解析(PRD FR-W-10：incognito / withhold / scope_block)。
 *
 * 只识别明确表达，不猜测普通语句：解析失败返回 null，调用方按普通消息继续。
 * 指令从用户消息提取后由 glue 写入 memory_control_instruction 表（带 sessionId），
 * memory_search/memory_read/buildIndex/提取链路消费过滤。
 */
import type { MemoryControlInput } from './entity-store.ts'

const INCOGNITO_RE = /(?:本次|这个|当前|这次)?(?:会话)?\s*(?:不记录|不要记录|别记录|不记了|不记|开启隐身|隐身模式|incognito)/iu
const SCOPE_BLOCK_RE = /(?:忽略|屏蔽|暂时不用|本次不用|不要用|别用)\s*(?:主题|话题|领域|作用域)\s*[:：]?\s*([^\s，。；,.;]{1,40})/iu
const WITHHOLD_RE = /(?:本次|这个|当前|这次)?(?:会话)?\s*(?:先|暂时)?(?:不用|不要用|别用|不要提|别再提|忽略)\s*(?:关于|有关)?\s*[“"'「]?([^，。；,.;\s]{1,40})/iu

/** 解析用户消息中的控制指令；非控制语句返回 null。 */
export function parseControlInstruction(text: string): MemoryControlInput | null {
  const message = text.trim()
  if (message.length === 0) return null
  if (INCOGNITO_RE.test(message)) return { kind: 'incognito' }
  const scopeMatch = SCOPE_BLOCK_RE.exec(message)
  if (scopeMatch !== null) {
    const target = scopeMatch[1]?.trim()
    if (target !== undefined && target.length > 0) {
      return { kind: 'scope_block', keyword: target }
    }
  }
  const withholdMatch = WITHHOLD_RE.exec(message)
  if (withholdMatch !== null) {
    const target = withholdMatch[1]?.trim().replace(/(?:的|相关)?(?:记忆|内容|信息)$/u, '').trim()
    if (target !== undefined && target.length > 0) {
      return { kind: 'withhold', keyword: target }
    }
  }
  return null
}

/** 描述控制指令(回执/审计用中文短语)。 */
export function describeControlInstruction(instruction: MemoryControlInput): string {
  switch (instruction.kind) {
    case 'incognito': return '本次会话不记录新内容(incognito)'
    case 'scope_block': return `本次忽略主题/范围:${instruction.keyword ?? instruction.scope ?? ''}`
    case 'withhold': return `本次不使用相关记忆:${instruction.keyword ?? instruction.subject ?? instruction.key ?? ''}`
  }
}
