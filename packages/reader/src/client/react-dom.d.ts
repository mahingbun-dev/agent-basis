/**
 * `react-dom` 的最小类型声明:运行期由 dsh web 壳基线模块表注入(build-client.mjs
 * 的 BASELINE_EXTERNALS 含 'react-dom'),本包不装 @types/react-dom 以免再改锁文件。
 */
declare module 'react-dom' {
  import type { ReactElement, ReactNode } from 'react'
  export function createPortal(
    children: ReactNode,
    container: Element | DocumentFragment,
    key?: string | null,
  ): ReactElement
}
