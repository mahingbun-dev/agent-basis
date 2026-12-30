/**
 * 81/82 全局附件库租户隔离:纯函数判定模块(不依赖 cordis,不注册监听)。
 *
 * 覆盖附件库两类根:
 * - store: `<DSH_HOME>/attachments/v1`(含 `objects/`、`file-objects/`、`files/` 别名目录)
 * - cache: `<DSH_HOME>/cache/attachments`(request-images 缓存;O9 已定纳入本次覆盖)
 *
 * 同一物理对象路径可能经 `file-objects/<2>/<64>` 与 `files/<2>/<64>/<name>`
 * 两种形态出现,解析出的 objectId 统一为 `sha256:<64hex>`,归属索引按内容哈希判定。
 *
 * 供 81 守卫(`attachment-guard.ts`)与 83 读工具钳制(`installToolClamp`)共用的
 * 纯判定函数是 `attachmentPathDecision`(§3.6),不依赖 83 的代码,也不依赖钳制是否存在。
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'

/** 附件库相关根目录(plugin.ts 从 DSH_HOME 推导,可 realpath 规范化传入)。 */
export interface AttachmentRoots {
  /** `<DSH_HOME>/attachments/v1` */
  store: string
  /** `<DSH_HOME>/cache/attachments`(request-images 缓存;O9 已定:纳入本次覆盖) */
  cache: string
  /** 其他账号根(仅保留字段兼容;库内归属判定不使用。账号根限制:read/read_image/glob/grep 由 83 钳制负责,
   *  document_* / office_* / present 由 81 守卫按 ACCOUNT_SCOPED_TOOL_NAMES 负责,见 81 §2.6) */
  otherAccountRoots?: readonly string[]
}

export type AttachmentPathVerdict =
  | { kind: 'not-in-store' }
  | { kind: 'in-store'; objectId?: string; rootKind: 'store' | 'cache'; subpath: string; directory?: boolean }
  | { kind: 'suspicious'; reason: 'unresolvable' | 'symlink-escape' }

export interface ExtractedPath {
  readonly path: string
  readonly arg: string
}

export type OwnershipLookup = (objectId: string) => { readonly owners: readonly string[]; readonly known: boolean }

export interface AccessPolicy {
  readonly unknownOwner: 'deny' | 'allow'
}

export interface AccessDecision {
  readonly allow: boolean
  readonly reason?: 'other-account' | 'unknown-owner' | 'unresolvable' | 'symlink-escape' | 'lookup-failed'
}

/** 审计 detail.reason 值域(81 守卫 + 补充的账号目录限制 + 第二轮修复)。 */
export type AttachmentAccessReason =
  | 'other-account'
  | 'unknown-owner'
  | 'unresolvable'
  | 'symlink-escape'
  | 'outside-account-root'
  | 'guard-error'
  | 'lookup-failed'
  | 'malformed'
  | 'terminal-limit'
  | 'attachment-store'
  | 'outside-tenant'
  | 'admin-only'

/** 供 81 读工具守卫与 83 的 installToolClamp 共用的纯判定结果(§3.6)。 */
export type AttachmentPathDecision = 'not-in-store' | 'own' | 'other' | 'unknown' | 'directory' | 'lookup-failed'

/** 读类工具白名单(与上游 0.3.0-rc.2 工具名核对;白名单外工具放行,O13)。 */
export const READ_TOOL_NAMES: readonly string[] = [
  'read',
  'read_image',
  'glob',
  'grep',
  'document_render',
  'document_convert',
  'document_recalculate',
  'office_render',
  'office_convert',
  'office_recalculate',
  'present',
]

/**
 * 账号目录受限工具白名单(架构设计师补充,81 §2.6):
 * document_* / office_* / present 的路径参数除库内归属判定外,非库路径须在账号目录之内。
 * read/read_image/glob/grep 的账号目录限制仍由文档 83 的钳制负责(本守卫只做库内归属判定)。
 */
export const ACCOUNT_SCOPED_TOOL_NAMES: readonly string[] = [
  'document_render',
  'document_convert',
  'document_recalculate',
  'office_render',
  'office_convert',
  'office_recalculate',
  'present',
]

/** 终端类工具白名单(字面量路径拦截;可绕过,设计 §3.6)。m-4:纳入 terminal_open 以校验 cwd。 */
export const TERMINAL_TOOL_NAMES: readonly string[] = ['bash', 'pwsh', 'terminal_send', 'terminal_open']

/** 读工具拒绝文案(中文,模型可见;统一中性文案,不透露归属账号名,并给出可执行的下一步)。 */
export const READ_DENY_REASON = (tool: string): string =>
  `该路径不可读取：可能是其他账号的附件、尚未登记归属的附件或附件库目录；请改用会话上传或选择的文件，或联系管理员处理（${tool}）`

/** 账号目录外非库路径拒绝文案(不透露其他账号根路径,并给出下一步)。 */
export const ACCOUNT_ROOT_DENY_REASON = (tool: string): string =>
  `路径必须在你的账号目录之内，不能读取；请将文件放入你的工作区目录后重试（${tool}）`

/** 终端字面量拒绝文案(不透露归属账号名,并给出下一步)。 */
export const TERMINAL_DENY_REASON = (tool: string): string =>
  `命令中引用了不可访问的附件路径或超出检查上限，已拒绝；请改用工作区内的文件，或通过上传接口重新上传（${tool}）`

/** RPC 拒绝文案(不透露对象是否存在)。 */
export const RPC_DENY_REASON = '附件不存在或不属于你'

const SHA256_HEX = /^[a-f0-9]{64}$/
const HEX2 = /^[a-f0-9]{2}$/
const ATTACHMENT_ID_RE = /^sha256:[a-f0-9]{64}$/

/** 校验规范对象 id(`sha256:<64 小写 hex>`);非法/畸形返回 false。 */
export function isAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && ATTACHMENT_ID_RE.test(value)
}

export interface HomeExpansion {
  readonly path: string
  readonly expanded: boolean
}

function homeDirectory(home: string | undefined): string | undefined {
  if (typeof home === 'string' && home !== '') return home
  try {
    const dir = homedir()
    return dir === '' ? undefined : dir
  } catch {
    return undefined
  }
}

/**
 * 与上游 `dsh-fs-local` 的 `expandHomePrefix` 一致的家目录前缀展开(B-2):
 * `~`、`~/`(win32 亦含 `~\`)→ home;顺带 `$HOME/`、`${HOME}/`。
 * home 缺省时回退 `os.homedir()`;无法展开(无 home)时原样返回 expanded:false。
 * 保留 `~/../...` 后续拼写(后续由 resolve 归一,与上游一致)。
 */
export function expandHomePrefix(
  rawPath: string,
  home: string | undefined,
  platform: string = process.platform,
): HomeExpansion {
  if (typeof rawPath !== 'string') return { path: rawPath, expanded: false }
  const resolvedHome = homeDirectory(home)
  if (resolvedHome === undefined) return { path: rawPath, expanded: false }
  if (rawPath === '~') return { path: resolvedHome, expanded: true }
  if (rawPath.startsWith('~/') || (platform === 'win32' && rawPath.startsWith('~\\'))) {
    return { path: `${resolvedHome}${rawPath.slice(1)}`, expanded: true }
  }
  if (rawPath.startsWith('$HOME/')) {
    return { path: `${resolvedHome}${rawPath.slice('$HOME'.length)}`, expanded: true }
  }
  if (rawPath.startsWith('${HOME}/')) {
    return { path: `${resolvedHome}${rawPath.slice('${HOME}'.length)}`, expanded: true }
  }
  return { path: rawPath, expanded: false }
}

/**
 * 求真实路径:与 `within-root.ts` 同款「最近存在祖先 realpath + 尾部拼接」策略。
 * 路径不存在(ENOENT/ENOTDIR)时沿父目录向上找最近存在的祖先做实解析后拼回尾段;
 * 其他错误(循环符号链接 ELOOP、权限不足等)返回 undefined → 调用方判 `unresolvable`。
 */
function resolveRealPath(input: string): string | undefined {
  let cur = resolve(input)
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      tail.push(basename(cur))
      const parent = dirname(cur)
      if (parent === cur) return undefined
      cur = parent
    }
  }
}

/** 根目录实解析:根尚不存在时沿祖先解析;异常(如循环)回退词法 resolve。 */
function resolveRealRoot(root: string): string {
  return resolveRealPath(root) ?? resolve(root)
}

interface RootEntry {
  readonly kind: 'store' | 'cache'
  readonly root: string
}

/** 把已解析的绝对路径相对某个 root 求 POSIX 子路径;不在根内返回 undefined。 */
function relativeSubpath(p: string, root: string): string | undefined {
  if (p === root) return ''
  if (!p.startsWith(root + sep)) return undefined
  return p.slice(root.length + 1).split(sep).join('/')
}

/**
 * 解析子路径中的 objectId 与目录标记(§3.1 表;m-5 增目录识别):
 * - `objects/<2hex>/<64hex>` → `sha256:<64hex>`(非目录)
 * - `file-objects/<2hex>/<64hex>` → `sha256:<64hex>`(非目录)
 * - `files/<2hex>/<64hex>/<name>`(单个非空文件名段)→ `sha256:<64hex>`(非目录)
 * - `files/<2hex>/<64hex>`(3 段目录)→ `sha256:<64hex>` + `directory:true`(交归属后仍按目录拒绝,中性文案)
 * - `request-images/<2hex>/<64hex>` → `sha256:<64hex>`(非目录)
 * 其余(库根、`objects/`、`files/<2>/`、未知 bucket、缺 `<name>` 等)返回 `directory:true` 且无 objectId。
 */
function parseSubpath(subpath: string, rootKind: 'store' | 'cache'): { objectId?: string; directory: boolean } {
  if (subpath === '') return { directory: true }
  const segments = subpath.split('/')
  const [bucket, prefix, hash, leaf] = segments
  if (bucket === undefined || prefix === undefined || hash === undefined) return { directory: true }
  if (!HEX2.test(prefix) || !SHA256_HEX.test(hash)) return { directory: true }
  const objectId = `sha256:${hash}`
  if (rootKind === 'store') {
    if (bucket === 'objects' || bucket === 'file-objects') {
      return segments.length === 3 ? { objectId, directory: false } : { directory: true }
    }
    if (bucket === 'files') {
      // files/<2hex>/<64hex>/<name>:恰好 4 段且 <name> 为非空单段文件名 → 对象;
      // files/<2hex>/<64hex>:3 段目录 → 识别 objectId 供归属审计,仍标记 directory
      if (segments.length === 4 && leaf !== undefined && leaf !== '') return { objectId, directory: false }
      if (segments.length === 3) return { objectId, directory: true }
      return { directory: true }
    }
    return { directory: true }
  }
  // cache 根:仅 request-images/<2hex>/<64hex>
  if (bucket === 'request-images') {
    return segments.length === 3 ? { objectId, directory: false } : { directory: true }
  }
  return { directory: true }
}

function locateInRoot(absolutePath: string, roots: readonly RootEntry[]): { kind: 'store' | 'cache'; subpath: string } | undefined {
  for (const candidate of roots) {
    const subpath = relativeSubpath(absolutePath, candidate.root)
    if (subpath !== undefined) return { kind: candidate.kind, subpath }
  }
  return undefined
}

/**
 * 附件库路径分类(纯函数)。
 * - 空/非字符串 → `{kind:'suspicious', reason:'unresolvable'}`
 * - 相对路径按 cwd 解析;`..` 由 `resolve` 处理;重复/尾部斜杠由 `normalize` 处理
 * - 以最近存在祖先 realpath 后的真实路径比对 realpath 后的 roots(roots.store / roots.cache)
 * - 词法在库内但真实路径在库外 → `suspicious:symlink-escape`
 * - 真实路径在库内 → `in-store` + `objectId?` + `rootKind` + `subpath`
 */
export function classifyAttachmentPath(rawPath: string, cwd: string, roots: AttachmentRoots): AttachmentPathVerdict {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { kind: 'suspicious', reason: 'unresolvable' }
  }
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : '/'
  let lexical: string
  try {
    lexical = normalize(resolve(base, rawPath))
  } catch {
    return { kind: 'suspicious', reason: 'unresolvable' }
  }
  const realPath = resolveRealPath(lexical)
  if (realPath === undefined) return { kind: 'suspicious', reason: 'unresolvable' }

  const realRoots: readonly RootEntry[] = [
    { kind: 'store', root: resolveRealRoot(roots.store) },
    { kind: 'cache', root: resolveRealRoot(roots.cache) },
  ]
  const locatedReal = locateInRoot(realPath, realRoots)
  if (locatedReal === undefined) {
    // 真实路径在库外:若词法路径在库内 → 符号链接逃逸(库内链接指向库外)
    const lexicalRoots: readonly RootEntry[] = [
      { kind: 'store', root: normalize(resolve(roots.store)) },
      { kind: 'cache', root: normalize(resolve(roots.cache)) },
    ]
    if (locateInRoot(lexical, lexicalRoots) !== undefined) return { kind: 'suspicious', reason: 'symlink-escape' }
    return { kind: 'not-in-store' }
  }
  const subpath = locatedReal.subpath
  const parsed = parseSubpath(subpath, locatedReal.kind)
  return {
    kind: 'in-store',
    ...(parsed.objectId === undefined ? {} : { objectId: parsed.objectId }),
    rootKind: locatedReal.kind,
    subpath,
    ...(parsed.directory ? { directory: true } : {}),
  }
}

const READ_TOOL_PATH_FIELDS: Readonly<Record<string, string>> = {
  read: 'file_path',
  read_image: 'file_path',
  glob: 'path',
  grep: 'path',
  document_render: 'input',
  document_convert: 'input',
  document_recalculate: 'input',
  office_render: 'input',
  office_convert: 'input',
  office_recalculate: 'input',
}

/**
 * 读类工具参数路径抽取(§3.1 参数映射表)。
 * args 为 lossless-JSON 深冻结对象:只读不写;字段缺失/类型不对跳过,绝不抛错;未知工具返回 []。
 */
export function extractReadToolPaths(tool: string, args: unknown): ExtractedPath[] {
  if (typeof tool !== 'string') return []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
  const record = args as Record<string, unknown>
  if (tool === 'present') {
    const files = record.files
    if (!Array.isArray(files)) return []
    const out: ExtractedPath[] = []
    for (const item of files) {
      if (item === null || typeof item !== 'object') continue
      const path = (item as { path?: unknown }).path
      if (typeof path === 'string' && path !== '') out.push({ path, arg: 'files[].path' })
    }
    return out
  }
  const field = READ_TOOL_PATH_FIELDS[tool]
  if (field === undefined) return []
  const value = record[field]
  return typeof value === 'string' && value !== '' ? [{ path: value, arg: field }] : []
}

/** 单条命令 token 上限(防超长/大量 token 拖慢工具管线)。超限由 extractTerminalPaths 抛 limit 错误。 */
const TERMINAL_TOKEN_LIMIT = 512
/** 单条命令命中路径上限。第 65 个不重复命中抛 limit 错误(m-2:不再静默截断)。 */
const TERMINAL_HIT_LIMIT = 64

/** m-2:命令超出静态检查上限(token 超 512 或命中超 64)。守卫据此整条拒绝并审计 terminal-limit。 */
export class TerminalLimitExceededError extends Error {
  constructor(message = 'terminal command exceeds inspection limits') {
    super(message)
    this.name = 'TerminalLimitExceededError'
  }
}

/** raw 预扫候选的终止字符(引号/反斜杠/空白/shell 元字符与常见标点)。 */
const RAW_TERMINATOR = /[\s'"`\\;|&()<>*?,:{}]/

/**
 * 终端命令字面量路径抽取(尽力而为;设计 §3.6)。
 * token 化(空白 + shell 元字符 `;|&()<>` 与引号,处理 `\` 转义、`#` 注释与换行重置引号),
 * 每个 token 尝试展开:
 * - 绝对路径 `/...`
 * - `~/` → env.HOME(缺省回退 os.homedir())
 * - `$HOME/`、`${HOME}/` → env.HOME
 * - `$DSH_HOME/`、`${DSH_HOME}/` → env.DSH_HOME(缺省回退 `~/.dsh`)
 * - 相对路径 → resolve(cwd, token),仅当 classifyAttachmentPath 为 `in-store` 才收
 * 额外对命令原文做库根前缀预扫(m-6),捕获嵌在引号/脚本字符串中的库路径字面量。
 * m-2:token 超过 512 或命中超过 64 → 抛 TerminalLimitExceededError(不再静默截断)。
 * m-8:优先使用 rootsOverride(plugin 传入的 deps.roots),否则由 env 推导(展开 `~`)。
 * 不解析变量拼接(`$p/...`)、命令替换、编码、脚本语言。
 */
export function extractTerminalPaths(
  command: string,
  cwd: string,
  env: { DSH_HOME?: string; HOME?: string },
  rootsOverride?: AttachmentRoots,
): ExtractedPath[] {
  if (typeof command !== 'string' || command.trim() === '') return []
  const roots = rootsOverride ?? terminalRootsOf(env)
  if (roots === undefined) return []
  const { tokens, truncated } = tokenizeCommand(command)
  if (truncated) throw new TerminalLimitExceededError('command token limit exceeded')
  const out: ExtractedPath[] = []
  const seen = new Set<string>()
  const lexicalRoots: readonly RootEntry[] = [
    { kind: 'store', root: normalize(resolve(roots.store)) },
    { kind: 'cache', root: normalize(resolve(roots.cache)) },
  ]
  const consume = (rawToken: string): void => {
    const expanded = expandTerminalToken(rawToken, env)
    if (expanded === undefined) return
    const candidate = expanded.startsWith('/') ? expanded : resolve(cwd, expanded)
    let verdict: AttachmentPathVerdict
    try {
      verdict = classifyAttachmentPath(candidate, cwd, roots)
    } catch {
      return
    }
    // 评审 S1:词法位于附件库内的 suspicious(symlink-escape/unresolvable)也纳入命中,
    // 由守卫按 other 拒绝(管理员放行),不再静默跳过。
    if (verdict.kind === 'not-in-store') return
    let normalized: string
    try {
      normalized = normalize(candidate)
    } catch {
      return
    }
    if (verdict.kind === 'suspicious') {
      if (locateInRoot(normalized, lexicalRoots) === undefined) return
    }
    if (seen.has(normalized)) return
    if (out.length >= TERMINAL_HIT_LIMIT) throw new TerminalLimitExceededError('command hit limit exceeded')
    seen.add(normalized)
    out.push({ path: normalized, arg: 'command' })
  }
  for (const token of tokens) {
    for (const rawToken of terminalTokenForms(token)) consume(rawToken)
  }
  for (const candidate of rawTerminalCandidates(command, roots, env)) consume(candidate)
  return out
}

/** 评审 S1:`--opt=/abs/path`、`-o=/abs/path` 形态拆出 `=` 右侧值一并检查。 */
function terminalTokenForms(token: string): string[] {
  if (!token.startsWith('-')) return [token]
  const eq = token.indexOf('=')
  if (eq <= 0 || eq === token.length - 1) return [token]
  return [token, token.slice(eq + 1)]
}

function homeOfEnv(env: { HOME?: string }): string | undefined {
  if (typeof env.HOME === 'string' && env.HOME !== '') return env.HOME
  return homeDirectory(undefined)
}

function dshHomeOf(env: { DSH_HOME?: string; HOME?: string }): string | undefined {
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '') {
    return expandHomePrefix(env.DSH_HOME, homeOfEnv(env)).path
  }
  const home = homeOfEnv(env)
  return home === undefined ? undefined : join(home, '.dsh')
}

function terminalRootsOf(env: { DSH_HOME?: string; HOME?: string }): AttachmentRoots | undefined {
  const dshHome = dshHomeOf(env)
  if (dshHome === undefined) return undefined
  return {
    store: join(dshHome, 'attachments', 'v1'),
    cache: join(dshHome, 'cache', 'attachments'),
  }
}

/** 库根前缀形态(绝对路径 + `~/` + `$HOME/` + `$DSH_HOME/`),按长度降序。 */
function rawPathPrefixes(roots: AttachmentRoots, env: { DSH_HOME?: string; HOME?: string }): string[] {
  const prefixes = new Set<string>()
  const storeAbs = normalize(resolve(roots.store))
  const cacheAbs = normalize(resolve(roots.cache))
  const home = homeOfEnv(env)
  const dshHome = dshHomeOf(env)
  for (const abs of [storeAbs, cacheAbs]) {
    prefixes.add(abs)
    if (home !== undefined) {
      const relHome = relativeSubpath(abs, normalize(resolve(home)))
      if (relHome !== undefined && relHome !== '') {
        prefixes.add(`~/${relHome}`)
        prefixes.add(`$HOME/${relHome}`)
        prefixes.add(`\${HOME}/${relHome}`)
      }
    }
    if (dshHome !== undefined) {
      const relDsh = relativeSubpath(abs, normalize(resolve(dshHome)))
      if (relDsh !== undefined && relDsh !== '') {
        prefixes.add(`$DSH_HOME/${relDsh}`)
        prefixes.add(`\${DSH_HOME}/${relDsh}`)
      }
    }
  }
  return [...prefixes].sort((a, b) => b.length - a.length)
}

/** m-6:在命令原文中定位库根前缀并截取到分隔符,捕获嵌在引号/脚本字符串中的库路径。 */
function rawTerminalCandidates(
  command: string,
  roots: AttachmentRoots,
  env: { DSH_HOME?: string; HOME?: string },
): string[] {
  const prefixes = rawPathPrefixes(roots, env)
  if (prefixes.length === 0) return []
  const candidates: string[] = []
  for (const prefix of prefixes) {
    let from = 0
    for (;;) {
      const idx = command.indexOf(prefix, from)
      if (idx < 0) break
      let end = idx + prefix.length
      while (end < command.length && !RAW_TERMINATOR.test(command[end] ?? '')) end += 1
      candidates.push(command.slice(idx, end))
      from = idx + prefix.length
    }
  }
  return candidates
}

/**
 * 按空白与 shell 元字符(;|&()<>` 与引号)切分命令文本;引号内保持为一个 token。
 * m-6:处理 `\` 转义(单引号内不转义)、token 起始处 `#` 到行尾注释、换行重置引号。
 * m-2:token 数超过上限时返回 truncated:true,由调用方抛 TerminalLimitExceededError。
 */
function tokenizeCommand(command: string): { tokens: string[]; truncated: boolean } {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let hasToken = false
  const push = (): boolean => {
    if (!hasToken) return true
    if (tokens.length >= TERMINAL_TOKEN_LIMIT) return false
    tokens.push(current)
    current = ''
    hasToken = false
    return true
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? ''
    // 换行在任何引号状态下都结束当前行并重置引号,避免未闭合引号吞掉后续命令
    if (ch === '\n' || ch === '\r') {
      if (!push()) return { tokens, truncated: true }
      quote = undefined
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined
      else current += ch
      hasToken = true
      continue
    }
    if (ch === '\\') {
      const next = command[i + 1]
      if (next === undefined) {
        current += ch
        hasToken = true
        continue
      }
      if (next === '\n') continue
      current += next
      hasToken = true
      i += 1
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined
      else current += ch
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    // token 起始处的 `#` 到行尾为注释(注释里的撇号不再开启引号吞掉后续命令)
    if (ch === '#' && !hasToken) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ';|&()<>`'.includes(ch)) {
      if (!push()) return { tokens, truncated: true }
      continue
    }
    current += ch
    hasToken = true
  }
  if (!push()) return { tokens, truncated: true }
  return { tokens, truncated: false }
}

/** 展开一个 token 的字面量前缀形式;无法展开(变量拼接/命令替换等)返回 undefined。 */
function expandTerminalToken(token: string, env: { DSH_HOME?: string; HOME?: string }): string | undefined {
  if (token === '') return undefined
  if (token.startsWith('$HOME/') || token.startsWith('${HOME}/')) {
    const home = homeOfEnv(env)
    if (home === undefined) return undefined
    const sliceAt = token.startsWith('$HOME/') ? '$HOME/'.length : '${HOME}/'.length
    return join(home, token.slice(sliceAt))
  }
  if (token.startsWith('$DSH_HOME/') || token.startsWith('${DSH_HOME}/')) {
    const dshHome = dshHomeOf(env)
    if (dshHome === undefined) return undefined
    const sliceAt = token.startsWith('$DSH_HOME/') ? '$DSH_HOME/'.length : '${DSH_HOME}/'.length
    return join(dshHome, token.slice(sliceAt))
  }
  if (token.startsWith('~/')) {
    const home = homeOfEnv(env)
    return home === undefined ? undefined : join(home, token.slice(2))
  }
  // 未展开变量/命令替换的 token 不解析(诚实边界:不猜)
  if (token.includes('$') || token.includes('`')) return undefined
  return token
}

/**
 * 归属判定(设计 §4.4 第 4 步;m-3 增 lookup 失败 fail-closed):
 * - not-in-store → 放行
 * - suspicious → 拒绝并带 reason
 * - in-store 目录(含 files/<2>/<64>)或解析不出 objectId → 拒绝 unresolvable
 * - lookup 抛错或 known:false → 拒绝 lookup-failed(无论 unknownOwner 配置)
 * - lookup: owners 含当前账号 → 放行;owners 非空不含 → 拒绝 other-account;
 *   owners 为空 → 按 policy.unknownOwner(deny → 拒绝 unknown-owner)
 */
export function decideAttachmentAccess(
  verdict: AttachmentPathVerdict,
  account: string,
  lookup: OwnershipLookup,
  policy: AccessPolicy,
): AccessDecision {
  if (verdict.kind === 'not-in-store') return { allow: true }
  if (verdict.kind === 'suspicious') return { allow: false, reason: verdict.reason }
  if (verdict.directory === true || verdict.objectId === undefined) return { allow: false, reason: 'unresolvable' }
  let result: unknown
  try {
    result = lookup(verdict.objectId)
  } catch {
    return { allow: false, reason: 'lookup-failed' }
  }
  if (result === null || typeof result !== 'object') {
    return { allow: false, reason: 'lookup-failed' }
  }
  const record = result as { owners?: unknown; known?: unknown }
  if (!Array.isArray(record.owners) || record.known !== true) {
    return { allow: false, reason: 'lookup-failed' }
  }
  const owners = record.owners as readonly string[]
  if (owners.includes(account)) return { allow: true }
  if (owners.length > 0) return { allow: false, reason: 'other-account' }
  if (policy.unknownOwner === 'deny') return { allow: false, reason: 'unknown-owner' }
  return { allow: true }
}

/**
 * 供 81 读工具守卫与 83 的 installToolClamp 共用的纯判定函数(§3.1/§3.6)。
 * 输入当前账号与绝对路径(调用方负责相对路径解析),返回:
 * - 空/非法路径或不在库内(含指向库外的符号链接)→ `'not-in-store'`
 * - 库内目录(库根/objects/等,含 `files/<2>/<64>` 目录)→ `'directory'`(拒绝,中性文案)
 * - lookup 抛错或 known:false → `'lookup-failed'`(fail-closed,管理员沿用 O7 放行)
 * - 库内可解析 objectId 且 owners 含当前账号 → `'own'`
 * - 库内可解析 objectId 且 owners 非空不含当前账号 → `'other'`
 * - 库内可解析 objectId 且无归属记录 → `'unknown'`
 * - 符号链接逃逸/realpath 不可解析 → `'other'`
 * 纯函数:不注册监听、不依赖 cordis、不依赖 83 的代码。
 */
export function attachmentPathDecision(
  account: string,
  absPath: string,
  deps: { roots: AttachmentRoots; lookup: OwnershipLookup },
): AttachmentPathDecision {
  if (typeof absPath !== 'string' || absPath.trim() === '') return 'not-in-store'
  // 只接受绝对路径:相对路径由调用方按会话工作区解析后传入(§3.1/U35)
  if (!isAbsolute(absPath)) return 'not-in-store'
  let verdict: AttachmentPathVerdict
  try {
    verdict = classifyAttachmentPath(absPath, '/', deps.roots)
  } catch {
    return 'other'
  }
  if (verdict.kind === 'not-in-store') return 'not-in-store'
  if (verdict.kind === 'suspicious') return 'other'
  if (verdict.directory === true || verdict.objectId === undefined) return 'directory'
  let lookupResult: unknown
  try {
    lookupResult = deps.lookup(verdict.objectId)
  } catch {
    return 'lookup-failed'
  }
  if (lookupResult === null || typeof lookupResult !== 'object') {
    return 'lookup-failed'
  }
  const record = lookupResult as { owners?: unknown; known?: unknown }
  if (!Array.isArray(record.owners) || record.known !== true) {
    return 'lookup-failed'
  }
  const owners = record.owners as readonly string[]
  if (owners.includes(account)) return 'own'
  if (owners.length > 0) return 'other'
  return 'unknown'
}
