/**
 * 视频预览渲染器(2026-12-01):给右侧栏文档预览补一个 `mp4/mov/webm/m4v` body。
 *
 * ## 为什么走上游 `documentPreviews` 扩展点
 * 上游 `dsh-client-ui-sidebar-documentpreview` 已经把这四个后缀列进
 * `document/unviewable.ts` 的「已知二进制、无渲染器」清单——打开只得到一张
 * 「无法预览」空态。但同一文件里明确写着:只要有人注册了对应后缀的实现,
 * 那个清单就不再参与判定(`TextPreview.tsx` 只在**无**匹配渲染器时才看
 * unviewable)。所以本包只注册渲染器,不去改那张清单,也不接管 tab 类型。
 *
 * ## 数据面
 * 定义声明 `loading:'bytes-complete'`:上游用 `workspaceFiles.readBytes` 一次
 * 读完(<32 MiB `maxFileBytes` 默认上限),把 `Uint8Array` 交给 body。body 建
 * Blob URL 挂到 `<video>` 上——Blob 是本地对象,浏览器据此支持拖动进度条;
 * 若直接拿 `/api/file?path=…` 当 src,那个端点忽略 Range 且整文件下发,无法 seek。
 *
 * ## 类型纪律
 * 客户端半边守零跨包依赖(见 packages/adviser/src/client/client-types.ts 头注),
 * 因此本文件自带结构类型,不 import 上游 dsh 客户端包。
 */
import { useEffect, useMemo, useState } from 'react'

/** 本渲染器在文档预览系统中的身份(body 槽的 key 也是它)。 */
export const VIDEO_BODY_ID = '@eterna/imagegen/video'

/** 兼容别名:定义 id 与 body key 是同一个值。 */
export const VIDEO_PREVIEW_ID = VIDEO_BODY_ID

/** 本渲染器认领的后缀(无前导点)。 */
export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm', 'm4v'] as const

/** 扩展名 → MIME。容器名与 MIME 不同名的三项按 RFC 4337 映射。 */
const VIDEO_MIME: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
}

/**
 * 由文件名/路径推导 MIME。
 * @param path - 文件名或路径(取最后一个非空段)。
 * @returns 已知后缀的 MIME;其它 undefined。
 */
export function videoMimeOf(path: string): string | undefined {
  const normalized = path.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  // dot<=0:无扩展名(`x`)或隐藏文件(`.mp4` 的整名就是文件名,不是扩展名)。
  if (dot <= 0) return undefined
  return VIDEO_MIME[name.slice(dot + 1)]
}

/**
 * 注册定义(结构面:上游 `DocumentPreviewDefinition` 的子集)。
 * 导出是为了让测试能在不渲染 React 的前提下钉住契约字段。
 */
export const VIDEO_PREVIEW_DEFINITION = {
  id: VIDEO_BODY_ID,
  extensions: VIDEO_EXTENSIONS,
  // 全部声明为二进制:不把「当纯文本打开」当成备选项(视频字节转文本只会是乱码,
  // 而且会让工具栏多出一个无意义的查看器选项)。
  binaryExtensions: VIDEO_EXTENSIONS,
  // extension 带高于 builtin:我们覆盖的是上游「无渲染器」的空态,不是替换某个既有实现。
  priority: 'extension',
  loading: 'bytes-complete',
  wrap: false,
} as const

/** 文档 body 收到的 owner 面(上游 `DocumentBodyOwner` 的结构子集)。 */
export interface VideoBodyOwner {
  /** 普通文件内容或渲染器自取内容的请求;本渲染器只处理 bytes。 */
  readonly content?:
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'bytes'; readonly data: Uint8Array }
    | { readonly kind: 'renderer'; readonly revision: number }
    | undefined
  /** 原始文件地址(用于取扩展名兜底)。 */
  readonly resourceAddress?: string
}

/**
 * 视频 body:把 bytes 变成 Blob URL 后交给原生播放器。
 * @param props - 文档 owner 面。
 * @returns 播放器;内容未就绪或不是字节内容时渲染空态占位。
 */
export function VideoBody(props: VideoBodyOwner): React.JSX.Element | null {
  const content = props.content
  const data = content?.kind === 'bytes' ? content.data : undefined
  const mime = videoMimeOf(props.resourceAddress ?? '')
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  // Blob URL 的生命周期跟内容走:data 变(重载/换渲染器)就重建,卸载即撤销。
  // 用 useMemo 建 URL 会在并发渲染下重复创建对象 URL,故走 effect。
  useEffect(() => {
    if (data === undefined) {
      setUrl(null)
      return
    }
    setFailed(false)
    let created: string | null = null
    try {
      const blob = new Blob([data.slice() as unknown as ArrayBufferView<ArrayBuffer>], {
        type: mime ?? 'application/octet-stream',
      })
      created = URL.createObjectURL(blob)
      setUrl(created)
    } catch {
      // 极端情况(内存不足):给出可解释的状态而不是空白播放器。
      setUrl(null)
      setFailed(true)
    }
    return () => {
      if (created !== null) URL.revokeObjectURL(created)
    }
  }, [data, mime])

  const bytes = useMemo(() => (data === undefined ? 0 : data.byteLength), [data])

  if (failed) {
    return <p data-eig-video-status="">视频数据无法载入内存，请刷新后重试。</p>
  }
  if (url === null) {
    return <p data-eig-video-status="">视频载入中…</p>
  }
  return <div data-eig-video="">
    <video
      data-eig-video-player=""
      src={url}
      controls
      playsInline
      preload="metadata"
      aria-label={bytes > 0 ? `视频预览（${Math.round(bytes / 1024)} KB）` : '视频预览'}
    />
  </div>
}
