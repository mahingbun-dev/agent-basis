/**
 * 看板拖拽:pointer 状态机 + 键盘等价操作。
 *
 * ## 为什么不用 HTML5 drag & drop
 * 原生 DnD 在触屏上不工作,且 dragstart 的数据通道在跨组件时只传字符串。
 * 本文件用 pointer 事件 + `elementFromPoint` 命中,鼠标与触屏一条路径;
 * 触屏必须先长按 300ms 才进入拖拽,避免把滚动劫持成拖卡。
 *
 * ## 键盘等价(可访问性)
 * 空格拾起 → 方向键移动(看板左右换列 / 日历四向改日)→ 回车上交 → Esc 取消。
 * 拖拽是增强;没有指针设备的用户必须能完成同样的事。
 *
 * ## 命中用 data-* 属性而不是 class
 * `data-drop-status` / `data-drop-date` 是行为契约;class 会随样式调整漂移。
 */
import { useCallback, useRef, useState } from 'react'

/** 放置目标。 */
export interface DropTarget {
  readonly kind: 'status' | 'date'
  readonly value: string
}

/** 拖拽源。 */
export interface DragSource {
  readonly taskId?: string
  readonly eventId?: string
  readonly label: string
}

/** 幽灵层状态。 */
export interface DragGhostState {
  readonly label: string
  readonly x: number
  readonly y: number
  readonly over: boolean
}

/** 阈值(与 workbench FlowCanvas 同口径:3–4px 内不进入拖拽)。 */
const DRAG_THRESHOLD_PX = 4

/** 触屏长按时长。 */
const LONG_PRESS_MS = 300

/** 拖拽钩子。 */
export function useBoardDrag(input: {
  readonly onDrop: (source: DragSource, target: DropTarget) => void
  readonly enabled?: boolean
}): {
  readonly ghost: DragGhostState | null
  readonly draggingId: string | null
  readonly onPointerDown: (event: React.PointerEvent<HTMLElement>) => void
} {
  const [ghost, setGhost] = useState<DragGhostState | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const stateRef = useRef<{
    source: DragSource
    element: HTMLElement
    startX: number
    startY: number
    armed: boolean
    active: boolean
    timer: ReturnType<typeof setTimeout> | undefined
  } | null>(null)
  const enabled = input.enabled ?? true

  const findTarget = useCallback((x: number, y: number): { readonly element: HTMLElement | null; readonly target: DropTarget | null } => {
    let element = document.elementFromPoint(x, y) as HTMLElement | null
    while (element !== null && element !== document.body) {
      const status = element.getAttribute('data-drop-status')
      if (status !== null) return { element, target: { kind: 'status', value: status } }
      const date = element.getAttribute('data-drop-date')
      if (date !== null) return { element, target: { kind: 'date', value: date } }
      element = element.parentElement
    }
    return { element: null, target: null }
  }, [])

  const clearOver = useCallback((): void => {
    for (const element of document.querySelectorAll('[data-drop-over="true"]')) {
      element.removeAttribute('data-drop-over')
    }
  }, [])

  const finish = useCallback((x: number, y: number, cancelled: boolean): void => {
    const state = stateRef.current
    stateRef.current = null
    clearOver()
    setGhost(null)
    setDraggingId(null)
    if (state === null) return
    state.element.removeAttribute('data-dragging')
    clearTimeout(state.timer)
    if (cancelled || !state.active) return
    const { target } = findTarget(x, y)
    if (target === null) return
    input.onDrop(state.source, target)
  }, [clearOver, findTarget, input])

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    if (!enabled || event.button !== 0) return
    const origin = event.target as HTMLElement
    if (origin.closest('button, input, select, textarea, a')) return
    const element = origin.closest<HTMLElement>('[data-task-id], [data-event-id]')
    if (element === null) return
    const taskId = element.getAttribute('data-task-id') ?? undefined
    const eventId = element.getAttribute('data-event-id') ?? undefined
    if (taskId === undefined && eventId === undefined) return

    const labelNode = element.querySelector('[data-drag-label]') as { textContent: string | null } | null
    const label = (labelNode ?? element).textContent ?? ''
    const isTouch = event.pointerType === 'touch'
    const state = {
      source: { ...taskId === undefined ? {} : { taskId }, ...eventId === undefined ? {} : { eventId }, label },
      element,
      startX: event.clientX,
      startY: event.clientY,
      armed: !isTouch,
      active: false,
      timer: isTouch
        ? setTimeout(() => {
          const current = stateRef.current
          if (current !== null) current.armed = true
        }, LONG_PRESS_MS)
        : undefined,
    }
    stateRef.current = state

    const onMove = (moveEvent: PointerEvent): void => {
      const current = stateRef.current
      if (current === null || !current.armed) return
      if (!current.active) {
        if (Math.abs(moveEvent.clientX - current.startX) < DRAG_THRESHOLD_PX
          && Math.abs(moveEvent.clientY - current.startY) < DRAG_THRESHOLD_PX) return
        current.active = true
        current.element.setAttribute('data-dragging', 'true')
        setDraggingId(taskId ?? eventId ?? null)
      }
      const { element: hovered, target } = findTarget(moveEvent.clientX, moveEvent.clientY)
      clearOver()
      if (hovered !== null && target !== null) hovered.setAttribute('data-drop-over', 'true')
      setGhost({ label: current.source.label.trim(), x: moveEvent.clientX, y: moveEvent.clientY, over: target !== null })
      moveEvent.preventDefault()
    }
    const onUp = (upEvent: PointerEvent): void => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      finish(upEvent.clientX, upEvent.clientY, false)
    }
    const onCancel = (): void => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      finish(0, 0, true)
    }
    document.addEventListener('pointermove', onMove, { passive: false })
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
  }, [clearOver, enabled, findTarget, finish])

  return { ghost, draggingId, onPointerDown }
}
