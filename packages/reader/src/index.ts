/**
 * @eterna/reader Host 半边插件入口(DSH bundle loader 契约)。
 *
 * 职责边界:本包只提供**进程内服务面**(`ctx.eternaReader`),不注册任何
 * Web/fetch/RPC 路由——铁律 T2(`packctl tenant-scan` CI 强制)。HTTP 面由
 * eterna-access 的守卫路由登记(`/access/api/reader/*`),两端经结构面相遇。
 *
 * 装配细节见 `host.ts` 头注;文件类型判定见 `file-kind.ts`(客户端共用);
 * 修改开关状态见 `state.ts`(宿主与 preset 守门行共享)。
 */
import type { Context } from '@deepseek-ai/cordis'
import { mountReader } from './host.ts'

export { READER_SERVICE_ID } from './host.ts'
export {
  READER_LABEL,
  READER_PRESET_ID,
  READER_PROVIDER,
  ReaderService,
  mintReaderSessionId,
  readerSeedText,
  type ReaderActivationSpec,
  type ReaderFailureCode,
  type ReaderModelSelection,
  type ReaderModifyResult,
  type ReaderOpenResult,
  type ReaderPorts,
} from './service.ts'
export {
  extensionOf,
  fileNameOf,
  isOfficeKind,
  isTextKind,
  kindOf,
  modifySupported,
  usesHostPreview,
  type ReaderFileKind,
} from './file-kind.ts'
export {
  readerStateOf,
  registerReaderState,
  resetReaderStates,
  setReaderModify,
  unregisterReaderState,
  type ReaderSessionState,
} from './state.ts'

/** DSH bundle loader 取 default export 插件实例。 */
export default {
  name: 'eterna-reader',
  apply(ctx: Context): () => void {
    try {
      return mountReader(ctx)
    } catch {
      // 装配失败只降级(服务缺席 → access 端点 503 fail-closed),不炸整个 profile:
      // 共读是增强面,不该因宿主服务竞态把会话主流程拖垮。
      return () => { /* 未装成,无资源需要撤销 */ }
    }
  },
}
