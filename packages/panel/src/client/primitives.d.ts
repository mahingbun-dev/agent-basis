/**
 * ui-primitives 本地类型面(基线模块;只声明本包消费的组件)。不新增依赖、
 * 不动锁文件——llm-doctor/src/client/primitives.d.ts 同款先例。运行时经包根名
 * require(宿主模块表登记的就是包根名,解析到浏览器半边 lib/client.js)。
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  /**
   * 官方 Toast 原子(经 portal 渲染到顶部中央;规范禁止自建 toast 系统)。
   * onDone 在淡出后触发,持有方在此卸载;同文案再次提示需换 key 重新挂载。
   */
  export const Toast: (props: {
    text: string
    tone?: 'success'
    holdMs?: number
    onDone: () => void
  }) => import('react').ReactPortal
}
