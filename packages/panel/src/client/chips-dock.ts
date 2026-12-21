/**
 * 流程启动条 Dock 的纯几何(2026-12-21):拖拽排序的目标下标与让位位移。
 * 不依赖 react/DOM,供 vitest 直测——组件只负责测量与套用这些结果。
 */

/** 标签的测量盒(相对滚动容器内容区;left/width 取 offsetLeft/offsetWidth)。 */
export interface ChipBox {
  readonly left: number
  readonly width: number
}

/**
 * 指针横坐标 → 被拖标签应落到的下标:扫描各标签,指针在其中心右侧即可继续后移。
 * boxes 为空 → 0。
 */
export function dragTargetIndex(boxes: readonly ChipBox[], pointerX: number): number {
  let index = 0
  for (const [position, box] of boxes.entries()) {
    if (pointerX >= box.left + box.width / 2) index = position
  }
  return index
}

/**
 * 让位位移:被拖标签从 from 拖到 to 时,其余标签各自横移多少(px)。
 * 向右拖:区间 (from, to] 内的标签左移一个"被拖标签宽 + 间距";
 * 向左拖:区间 [to, from) 内的标签右移同样距离。被拖标签自身为 0(跟手)。
 * 越界下标一律全 0。
 */
export function dragShifts(boxes: readonly ChipBox[], from: number, to: number, gutter: number): number[] {
  const dragged = boxes[from]
  if (dragged === undefined || from === to || to < 0 || to >= boxes.length) return boxes.map(() => 0)
  const step = dragged.width + gutter
  return boxes.map((_box, index) => {
    if (index === from) return 0
    if (from < to && index > from && index <= to) return -step
    if (from > to && index >= to && index < from) return step
    return 0
  })
}

/**
 * 重新排列:把 from 下标的元素移到 to 下标,返回新数组(输入不变)。
 * 越界或原地 → 原样副本。
 */
export function reorderItems<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items]
  const next = [...items]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved as T)
  return next
}

/**
 * 滚动一屏的步长(点击左右箭头):不小于 180px,否则取容器可视宽度的 72%
 * (文档口径 max(180, 容器宽 × 0.72))。
 */
export function scrollStep(viewportWidth: number): number {
  return Math.max(180, Math.round(viewportWidth * 0.72))
}

/** 是否存在横向溢出(左右箭头/渐隐遮罩的显示依据)。 */
export function scrollEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { left: boolean; right: boolean } {
  if (scrollWidth <= clientWidth) return { left: false, right: false }
  return { left: scrollLeft > 0, right: scrollLeft + clientWidth < scrollWidth - 1 }
}
