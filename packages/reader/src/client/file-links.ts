/**
 * 聊天消息里文件链接的解析(纯函数,单测可钉)。
 *
 * 聊天里的文件引用来自上游 Markdown 链接,形态可能是:
 * - `dsh-resource://file/absolute/<path>` / `dsh-resource://file/session/<id>/<path>`
 * - 原始绝对路径 `/a/b/c.md`(可能带 `#L23` 或末尾 `:23`)
 * - 相对路径 `./b.md`、`review/b.md`(相对当前文件目录)
 * - `file:///...`
 * 外链(http/https/mailto/data/blob 等)与页内锚点不拦截。
 */

/** 解析结果。 */
export interface ChatFileLinkTarget {
  /** 文件绝对路径(或相对当前目录规范后的路径)。 */
  readonly path: string
  /** 行号(1 起;无则 undefined)。 */
  readonly line?: number
}

const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/** 从地址尾部取 `#L23` / `#L23-L30` 片段。 */
function lineFromHash(hash: string): number | undefined {
  const match = /^#?L(\d+)(?:-L?\d+)?$/i.exec(hash.trim())
  if (match === null) return undefined
  const line = Number.parseInt(match[1] ?? '', 10)
  return Number.isFinite(line) && line > 0 ? line : undefined
}

/** 从地址字符串里分离 path 与 `#L…` / `?query` 后缀。 */
function splitSuffix(raw: string): { readonly path: string; readonly line?: number } {
  let value = raw.trim()
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1)
  let line: number | undefined
  const hashIndex = value.indexOf('#')
  if (hashIndex >= 0) {
    line = lineFromHash(value.slice(hashIndex))
    value = value.slice(0, hashIndex)
  }
  const queryIndex = value.indexOf('?')
  if (queryIndex >= 0) value = value.slice(0, queryIndex)
  return { path: value, ...line === undefined ? {} : { line } }
}

/** 规范化路径(去掉 `.` / 折叠 `..`;保留前导 `/`)。 */
export function normalizePath(input: string): string {
  const posix = input.replace(/\\/g, '/')
  const drive = /^([A-Za-z]:)\//.exec(posix)
  const prefix = drive !== null ? `${drive[1] as string}/` : posix.startsWith('/') ? '/' : ''
  const rest = posix.slice(prefix.length).split('/')
  const out: string[] = []
  for (const part of rest) {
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

/** 相对 `fromFile` 所在目录解析相对路径。 */
function resolveRelative(fromFile: string, target: string): string {
  const normalized = fromFile.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? normalized.slice(0, slash) : ''
  return normalizePath(`${dir}/${target}`)
}

/** 解析 `dsh-resource://file/…` 地址。 */
function parseFileAddress(address: string, line: number | undefined): ChatFileLinkTarget | undefined {
  const rest = address.slice(FILE_ADDRESS_PREFIX.length)
  const segments = rest.split('/')
  const scope = segments.shift()
  try {
    if (scope === 'session') {
      const id = segments.shift()
      if (id === undefined || id === '' || segments.length === 0) return undefined
      void decodeURIComponent(id)
      const path = segments.map(segment => decodeURIComponent(segment)).join('/')
      if (path === '') return undefined
      return { path, ...line === undefined ? {} : { line } }
    }
    if (scope === 'absolute') {
      const unc = segments[0] === '' && segments.length > 1
      const decoded = (unc ? segments.slice(1) : segments).map(segment => decodeURIComponent(segment))
      if (decoded.length === 0 || decoded[0] === '') return undefined
      const path = unc ? `//${decoded.join('/')}` : decoded[0]?.endsWith(':') ? decoded.join('/') : `/${decoded.join('/')}`
      return { path, ...line === undefined ? {} : { line } }
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * 把一个聊天链接 href(以及可选的链接文本)解析成目标文件与行号。
 * @param href - 锚点 href(已由浏览器解析或原始地址)。
 * @param currentFilePath - 当前共读文件绝对路径(用于相对路径解析)。
 * @param linkText - 可选链接文字(用于补 `:23` 行号)。
 */
export function parseChatFileLink(
  href: string,
  currentFilePath: string,
  linkText?: string,
  workspaceRoot?: string,
): ChatFileLinkTarget | undefined {
  const raw = href.trim()
  if (raw === '') return undefined
  // 页内锚点 / 外链 / 脚本协议不拦截。
  if (raw.startsWith('#')) return undefined
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase() ?? ''
  if (scheme !== '' && scheme !== 'file' && scheme !== 'dsh-resource') return undefined

  let lineFromText: number | undefined
  if (linkText !== undefined) {
    const match = /:(\d+)\s*$/.exec(linkText.trim())
    if (match !== null) {
      const parsed = Number.parseInt(match[1] ?? '', 10)
      if (Number.isFinite(parsed) && parsed > 0) lineFromText = parsed
    }
  }

  const split = splitSuffix(raw)
  const line = split.line ?? lineFromText

  if (split.path.startsWith(FILE_ADDRESS_PREFIX)) {
    const target = parseFileAddress(split.path, line)
    if (target === undefined) return undefined
    if (target.path.startsWith('/') || /^[A-Za-z]:\//.test(target.path)) return target
    // session 地址里的相对路径相对会话工作区根(已知时),否则退回当前文件目录。
    const baseRoot = workspaceRoot !== undefined && workspaceRoot !== '' ? `${workspaceRoot.replace(/\/+$/, '')}/` : ''
    if (baseRoot !== '') return { path: normalizePath(`${baseRoot}${target.path}`), ...line === undefined ? {} : { line } }
    return { path: resolveRelative(currentFilePath, target.path), ...line === undefined ? {} : { line } }
  }

  if (scheme === 'file') {
    try {
      const url = new URL(split.path)
      const path = decodeURIComponent(url.pathname)
      return { path: normalizePath(path), ...line === undefined ? {} : { line } }
    } catch {
      return undefined
    }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(split.path)
  } catch {
    decoded = split.path
  }
  if (decoded === '') return undefined
  if (decoded.startsWith('/') || /^[A-Za-z]:[/\\]/.test(decoded)) {
    return { path: normalizePath(decoded), ...line === undefined ? {} : { line } }
  }
  // 相对路径:按当前共读文件所在目录解析。
  if (currentFilePath === '') return undefined
  return { path: resolveRelative(currentFilePath, decoded), ...line === undefined ? {} : { line } }
}
