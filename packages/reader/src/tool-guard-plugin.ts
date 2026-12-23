/**
 * 预设内守门行的插件入口(DSH preset plugins 行)。
 *
 * `eterna-reader` preset 的 `plugins` 列表末尾挂本包(`@eterna/reader/tool-guard`),
 * 于是预设每被一次子会话绑定时,守门都作用在那条 scope 链上——见 `tool-guard.ts` 头注。
 * 本文件是**独立导出**(不是 preset 内的主插件),与 host 半边各自缺席、各自降级。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createReaderToolGuard } from './tool-guard.ts'

/** DSH bundle loader 取 default export 插件实例。 */
export default {
  name: 'eterna-reader-tool-guard',
  // `tools` 必须显式 inject:cordis 的过滤上下文对未声明服务直读会抛
  // (实机实证:该 throw 发生在预设挂载期,表现为 create 恒失败 preset-missing)。
  inject: { tools: true },
  apply(ctx: Context): () => void {
    const guard = createReaderToolGuard(ctx as unknown as Parameters<typeof createReaderToolGuard>[0])
    return () => { guard.dispose() }
  },
}
