/**
 * 侧栏入口图标。
 *
 * 图标统一走 `@eterna/ui/icons`(禁止上游图标、一次性手写 SVG 与 emoji 功能图标)。
 * 单独成文件是因为 `index.ts` 是 .ts —— 里面写 JSX 会让 esbuild 按 TS(非 TSX)解析。
 */
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'

/** 侧栏入口图标(18 = 侧栏图标档位)。 */
export function BoardNavIcon(): ReactElement {
  return <Icon name="kanban" size={18} />
}
