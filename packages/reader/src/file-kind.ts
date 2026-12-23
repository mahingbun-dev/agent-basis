/**
 * 共读文件类型判定(客户端与服务端共用;零 Node 依赖,浏览器 bundle 可打包)。
 *
 * 类型决定三件事:
 * - 阅读页怎么呈现(文本类自带阅读页;Office/PDF 走宿主全屏预览 + 悬浮输入条);
 * - 修改开关是否可用(PDF/图片/未知二进制只能讨论——上游无任何改写工具);
 * - 守门是否放行命令行(只有 Office 文件需要 Python 脚本改写)。
 */

/** 共读文件大类。 */
export type ReaderFileKind =
  | 'markdown'
  | 'json'
  | 'csv'
  | 'text'
  | 'excel'
  | 'word'
  | 'ppt'
  | 'pdf'
  | 'image'
  | 'binary'

/** 取小写扩展名(不含点;无扩展名返回空串)。 */
export function extensionOf(path: string): string {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** 文件名(路径最后一段)。 */
export function fileNameOf(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path
}

const MARKDOWN = new Set(['md', 'markdown', 'mdx'])
const JSON_EXT = new Set(['json', 'jsonc', 'json5'])
const CSV = new Set(['csv', 'tsv'])
const TEXT = new Set([
  'txt', 'text', 'log', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'graphql', 'proto', 'diff', 'patch',
])
const EXCEL = new Set(['xlsx', 'xls', 'xlsm', 'xlsb', 'ods'])
const WORD = new Set(['docx', 'doc', 'rtf', 'odt'])
const PPT = new Set(['pptx', 'ppt', 'odp'])
const PDF = new Set(['pdf'])
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'tif', 'tiff'])

/** 判定文件大类。 */
export function kindOf(path: string): ReaderFileKind {
  const ext = extensionOf(path)
  if (MARKDOWN.has(ext)) return 'markdown'
  if (JSON_EXT.has(ext)) return 'json'
  if (CSV.has(ext)) return 'csv'
  if (EXCEL.has(ext)) return 'excel'
  if (WORD.has(ext)) return 'word'
  if (PPT.has(ext)) return 'ppt'
  if (PDF.has(ext)) return 'pdf'
  if (IMAGE.has(ext)) return 'image'
  if (TEXT.has(ext)) return 'text'
  return 'binary'
}

/** 文本类:可走自研阅读页(自带目录/字号/划词)。 */
export function isTextKind(kind: ReaderFileKind, path?: string): boolean {
  if (kind === 'markdown' || kind === 'json' || kind === 'csv' || kind === 'text') return true
  // 无扩展名但有内容的文件:按文本读(扩展名未知时保守当 binary,仅明确扩展名才放任)。
  void path
  return false
}

/** Office 类:改写需要命令行运行 Python 脚本。 */
export function isOfficeKind(kind: ReaderFileKind): boolean {
  return kind === 'excel' || kind === 'word' || kind === 'ppt'
}

/** 修改开关是否可用:PDF/图片与未知二进制只能讨论。 */
export function modifySupported(kind: ReaderFileKind): boolean {
  return kind === 'markdown' || kind === 'json' || kind === 'csv' || kind === 'text' || isOfficeKind(kind)
}

/**
 * 共读是否走宿主全屏预览(而非自研阅读页)。
 * 只有文本类进自研阅读页;Office/PDF/图片/未知二进制都交给上游预览器全屏显示,
 * 输入条与聊天窗以 shell.overlay 浮在上层(探针结论:上游文档渲染件不可在其它
 * entry 复用,见计划书 §三「实施步骤 1」备选)。
 */
export function usesHostPreview(kind: ReaderFileKind): boolean {
  return !isTextKind(kind)
}
