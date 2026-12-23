/**
 * 共读对话的共用件:上下文标签模型、发送(把消息写入子会话输入机并提交)、
 * 以及消息列表渲染(上游 conversation.content Factory 的 embedded 变体,
 * 自带输入区由样式隐藏,输入条由本包 Dock 承担)。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { ReaderSessionStandardProps } from './client-types.ts'
import type { ActiveReading } from './state.ts'
import { fileNameOf } from '../file-kind.ts'

/** 一个上下文标签:当前文件或选中的文字。 */
export interface ReaderChip {
  readonly id: string
  readonly kind: 'file' | 'sel'
  readonly label: string
  readonly text: string
}

/** 当前文件的固定标签。 */
export function fileChipOf(active: ActiveReading): ReaderChip {
  return {
    id: `file:${active.filePath}`,
    kind: 'file',
    label: active.fileName === '' ? fileNameOf(active.filePath) : active.fileName,
    text: active.filePath,
  }
}

/** 选区标签(取自选中文字与小节标题)。 */
export function selectionChip(text: string, title: string): ReaderChip {
  const normalized = text.trim().replace(/\s+/g, ' ')
  return {
    id: `sel:${normalized}`,
    kind: 'sel',
    label: title === '' ? '选区' : title,
    text: text.trim(),
  }
}

/** 拼出发给共读会话的消息正文(有选区标签时附引用块)。 */
export function composeOutgoing(text: string, chips: readonly ReaderChip[]): string {
  const sels = chips.filter(chip => chip.kind === 'sel')
  if (sels.length === 0) return text
  const blocks = sels.map(chip => `> 「${chip.label}」:\n> ${chip.text.split('\n').join('\n> ')}`).join('\n\n')
  return `${text}\n\n[共读上下文]\n${blocks}`
}

/** 共读对话的本地状态:上下文标签、最近选区、发送。 */
export interface ReaderChatState {
  readonly chips: readonly ReaderChip[]
  readonly lastSelection: ReaderChip | undefined
  addChip(chip: ReaderChip): void
  removeChip(id: string): void
  setLastSelection(chip: ReaderChip | undefined): void
  /** 发送一条消息;extra 用于同拍新增的标签(避免闭包读到旧 chips)。 */
  send(text: string, extra?: readonly ReaderChip[]): boolean
}

export function useReaderChat(session: ReaderSessionStandardProps, active: ActiveReading): ReaderChatState {
  const [chips, setChips] = useState<ReaderChip[]>(() => [fileChipOf(active)])
  const [lastSelection, setLastSelection] = useState<ReaderChip | undefined>(undefined)
  // 切换文件时重置为当前文件标签。
  useEffect(() => {
    setChips([fileChipOf(active)])
    setLastSelection(undefined)
  }, [active.filePath])
  const addChip = useCallback((chip: ReaderChip): void => {
    setChips(previous => previous.some(existing => existing.id === chip.id) ? previous : [...previous, chip])
  }, [])
  const removeChip = useCallback((id: string): void => {
    setChips(previous => previous.filter(chip => chip.id !== id))
  }, [])
  const send = useCallback((text: string, extra: readonly ReaderChip[] = []): boolean => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    const actions = session.inputActions
    if (actions === undefined) return false
    const merged = [...chips]
    for (const chip of extra) if (!merged.some(existing => existing.id === chip.id)) merged.push(chip)
    actions.setDraft(composeOutgoing(trimmed, merged))
    // setDraft 经编辑器状态更新,投影(draft 文本)在下一拍才落稳;同一拍 submit 会
    // 读到空草稿而被输入机忽略(2026-12-23 隔离实例实测)。延后一拍提交。
    setTimeout(() => { actions.submit() }, 30)
    return true
  }, [chips, session.inputActions])
  return { chips, lastSelection, addChip, removeChip, setLastSelection, send }
}

/** 固定的会话视图选择:只选 chat 视图(与 adviser AdviserConversation 同一手法)。 */
function FixedChatConversationView(props: {
  readonly renderSlot?: (key: string, owner: object) => ReactNode
}): ReactNode {
  return props.renderSlot?.('conversation.session', { view: 'chat' })
}

/**
 * 消息列表:上游 conversation.content Factory 的 embedded 变体。
 * 输入区由本包 Dock 承担(样式隐藏 embedded 内的 composer seat)。
 */
export function ChatConversation({ session }: { readonly session: ReaderSessionStandardProps }): ReactNode {
  const snapshot = session.useSession?.(value => value)
  const conversation = session.useConversation?.(value => value)
  const activeTargets = conversation?.activeTargets
  const active = (activeTargets !== undefined && activeTargets.size > 0)
    || (snapshot !== undefined && !snapshot.blank && !snapshot.awaitingFirstTurn)
    || snapshot?.running === true
  const shellPhase = active ? 'active' : (snapshot?.promptAttempted === true) ? 'engaging' : 'blank'
  const settling = shellPhase === 'blank' && snapshot?.openState === 'loading'
  const phase = settling ? 'settling' : (active ? 'active' : 'blank')
  return (
    <>
      {session.renderFactorySlot?.(
        'conversation.content',
        { variant: 'embedded', phase, hero: false },
        { slots: { views: FixedChatConversationView as never } },
      )}
    </>
  )
}
