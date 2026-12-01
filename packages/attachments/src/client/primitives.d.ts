/**
 * ui-primitives 本地类型面(基线模块;只声明本包消费的组件)。
 *
 * 与 dsh-client-ui-primitives 的 Toast 契约逐字一致(顶部中央、portal 到 body、
 * 淡出后回调卸载)。声明本地副本而不 import 上游类型,理由同 client-types.ts:
 * 客户端 bundle 靠 external + 运行时模块表注入,编译期不引跨包类型依赖。
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  /** 顶部中央瞬时横幅(v4 规范:不新建 toast 系统,一律用这个原子)。 */
  export const Toast: (props: {
    /** 已本地化的横幅文案。 */
    text: string
    tone?: 'success'
    /** 全不透明保持时长(毫秒),默认 3000。 */
    holdMs?: number
    /** 淡出完成回调;所有者在此卸载。 */
    onDone: () => void
  }) => import('react').ReactElement | null
}
