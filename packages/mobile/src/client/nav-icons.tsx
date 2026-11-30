/**
 * 侧栏入口图标（56 号 §11.2）。
 *
 * 独立 .tsx：`index.ts` 里写 JSX 会被 esbuild 按 TypeScript 解析成类型断言
 * （`<Icon name=...>` → `Expected ">" but found "name"`）。board / prompt-studio
 * 的侧栏图标也都是单独文件，同因。
 */
import { Icon } from '@eterna/ui/icons'
import type { JSX } from 'react'

export function DownloadNavIcon(): JSX.Element {
  return <Icon name="smartphone" size={18} />
}
