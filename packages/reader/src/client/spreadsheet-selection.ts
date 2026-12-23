/**
 * Excel 全屏预览(FortuneSheet)里的选中单元格读取(2026-12-23 增补)。
 *
 * 上游预览器把选区状态渲染在 DOM 上:
 * - `.fortune-name-box`:当前选区范围文本(如 `A1` 或 `A1:B2`);
 * - `#luckysheet-functionbox-cell`:公式栏内容(当前单元格显示值);
 * - `.luckysheet-sheets-item-active`:活动工作表页签(名称在其内部 `.luckysheet-sheets-item-name`)。
 * 这里轮询这三个 DOM 节点,把「选中哪个单元格」变成浮层输入条的上下文入口。
 */
import { useEffect, useState } from 'react'

/** 浮层输入条用的选区快照。 */
export interface SpreadsheetCellSelection {
  readonly address: string
  readonly sheet: string
  readonly value?: string
}

const ADDRESS_PATTERN = /^[A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?$/

/** 从文档 DOM 解析当前选区(纯读取;非 Excel 预览/无选区返回 undefined)。 */
export function parseSpreadsheetSelection(doc: Document): SpreadsheetCellSelection | undefined {
  const nameBox = doc.querySelector('.fortune-name-box')
  if (nameBox === null) return undefined
  const address = nameBox.textContent.replace(/\s+/g, '').toUpperCase()
  if (!ADDRESS_PATTERN.test(address)) return undefined
  const activeSheet = doc.querySelector('.luckysheet-sheets-item-active')
  let sheetName = ''
  if (activeSheet !== null) {
    const nameEl = activeSheet.querySelector('.luckysheet-sheets-item-name')
    sheetName = (nameEl !== null ? nameEl.textContent : activeSheet.textContent).trim()
  }
  const valueRaw = doc.querySelector('#luckysheet-functionbox-cell')?.textContent ?? ''
  const value = valueRaw.trim().slice(0, 200)
  return {
    address,
    sheet: sheetName,
    ...value === '' ? {} : { value },
  }
}

/**
 * 轮询读取 Excel 选区(仅 enabled 时运行;400ms 一次,变化才更新状态)。
 * @param enabled - 当前共读是 Excel 浮层模式时为 true。
 */
export function useSpreadsheetSelection(enabled: boolean): SpreadsheetCellSelection | undefined {
  const [selection, setSelection] = useState<SpreadsheetCellSelection | undefined>(undefined)
  useEffect(() => {
    if (!enabled) {
      setSelection(undefined)
      return
    }
    let alive = true
    const read = (): void => {
      if (!alive) return
      const next = parseSpreadsheetSelection(document)
      setSelection((previous) => {
        if (next === undefined) return undefined
        if (previous !== undefined && previous.address === next.address
          && previous.sheet === next.sheet && previous.value === next.value) return previous
        return next
      })
    }
    read()
    const timer = setInterval(read, 400)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [enabled])
  return selection
}
