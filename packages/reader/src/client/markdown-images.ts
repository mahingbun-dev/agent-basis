/**
 * Markdown 本地图片路径解析(与上游预览器同一口径:走鉴权 `api/file` 路由)。
 *
 * 上游 `MarkdownText` 的 `pathImages.resolve(value)` 只接受同步返回的可显示
 * URL;外部 http(s)/data 图片由渲染器自己处理,本地相对/绝对路径必须由
 * 调用方换算成 `api/file?path=<绝对路径>`(与 documentpreview 的
 * markdownImageUrl 同规则)。服务端路由负责鉴权与路径边界。
 */

/** 拆分并规范化路径(与 file-links.ts 同规则;独立实现避免循环依赖)。 */
function normalize(path: string): string {
  const posix = path.replace(/\\/g, '/')
  const drive = /^([A-Za-z]:)\//.exec(posix)
  const prefix = drive !== null ? `${drive[1] as string}/` : posix.startsWith('/') ? '/' : ''
  const parts = posix.slice(prefix.length).split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (prefix === '') out.push('..')
      continue
    }
    out.push(part)
  }
  return `${prefix}${out.join('/')}`
}

function dirnameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '/' : normalized.slice(0, slash)
}

function isAbsolute(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path)
}

/**
 * 解析一个 Markdown 图片目标为鉴权文件 URL。
 * @param baseUri - 文档 baseURI(拼 api/file 用)。
 * @param documentPath - 当前 Markdown 文件绝对路径(解析相对路径)。
 * @param destination - Markdown 里书写的图片地址。
 * @returns 可显示 URL;外部地址/不合法/空路径返回 undefined(渲染器自行处理)。
 */
export function resolveMarkdownImageUrl(
  baseUri: string,
  documentPath: string,
  destination: string,
): string | undefined {
  if (!/^https?:/u.test(baseUri) && !baseUri.startsWith('dsh-app://app/')) return undefined
  const suffix = destination.search(/[?#]/u)
  let raw: string
  try {
    raw = decodeURIComponent(suffix === -1 ? destination : destination.slice(0, suffix))
  } catch {
    return undefined
  }
  if (raw === '') return undefined
  // 外部地址(协议/scheme/data/blob)交给渲染器;只处理本地路径。
  if (/^[a-z][a-z\d+.-]*:/iu.test(raw)) return undefined
  if (raw.startsWith('//')) return undefined
  const absolute = isAbsolute(raw) ? normalize(raw) : normalize(`${dirnameOf(documentPath)}/${raw}`)
  if (!isAbsolute(absolute) || /^[/\\]{2}/u.test(absolute) || /[\u0000-\u001f\u007f]/u.test(absolute)) return undefined
  try {
    return new URL(`api/file?path=${encodeURIComponent(absolute)}`, baseUri).href
  } catch {
    return undefined
  }
}
