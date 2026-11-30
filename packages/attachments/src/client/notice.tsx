/**
 * 附件预览失败提示:宿主 Toast 原子的常驻宿主。
 *
 * v4「叠层位置即语义」:toast 只在顶部中央、一律走宿主 `ui-primitives` 的 `Toast`
 * 原子,禁止自建 toast 系统。`Toast` 是受控的(自己淡出后回调 `onDone`),所以
 * 这里只负责「什么时候有、显示什么」:
 * - 同一时刻只显示一条(新消息顶掉旧的);
 * - 只承载错误(预览失败/超限/无权限),成功不打扰;
 * - 常驻 `shell.overlay` 席位(无提示时渲染 null),不新建浮层容器。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'

/** 一条待显示的错误(seq 用作 key,同样文案重复触发也重放动画)。 */
interface Notice {
  readonly text: string
  readonly seq: number
}

/** 进程内单例的显示函数(由常驻宿主在挂载时登记)。 */
let showNotice: ((text: string) => void) | undefined

/**
 * 从任何地方显示一条预览错误。
 * @param text - 已本地化的文案。
 */
export function notifyPreviewFailure(text: string): void {
  if (showNotice !== undefined) {
    showNotice(text)
    return
  }
  // 宿主还没挂上(首帧/席位缺席):退化为控制台,不丢线索也不阻塞主流程。
  console.warn('[eterna-attachments]', text)
}

/**
 * 常驻宿主:自己不出现在界面上,只在有提示时渲染一条 Toast。
 * 挂在 `shell.overlay` 这个 list/root 框级槽上(与版本更新介绍同一席位族)。
 * @returns 提示横幅或 null。
 */
export function AttachmentNoticeOverlay(): unknown {
  const [notice, setNotice] = useState<Notice | null>(null)
  const seq = useRef(0)
  const show = useCallback((text: string): void => {
    seq.current += 1
    setNotice({ text, seq: seq.current })
  }, [])
  useEffect(() => {
    showNotice = show
    return () => {
      if (showNotice === show) showNotice = undefined
      setNotice(null)
    }
  }, [show])
  if (notice === null) return null
  return <Toast
    key={notice.seq}
    text={notice.text}
    onDone={() => { setNotice(current => (current?.seq === notice.seq ? null : current)) }}
  />
}
