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
  | { kind: 'in-store'; objectId?: string; rootKind: 'store' | 'cache'; subpath: string }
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
  readonly reason?: 'other-account' | 'unknown-owner' | 'unresolvable' | 'symlink-escape'
}

/** 审计 detail.reason 值域(81 守卫 + 补充的账号目录限制)。 */
export type AttachmentAccessReason =
  | 'other-account'
  | 'unknown-owner'
  | 'unresolvable'
  | 'symlink-escape'
  | 'outside-account-root'
  | 'guard-error'

/** 供 81 读工具守卫与 83 的 installToolClamp 共用的纯判定结果(§3.6)。 */
export type AttachmentPathDecision = 'not-in-store' | 'own' | 'other' | 'unknown'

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

/** 终端类工具白名单(字面量路径拦截;可绕过,设计 §3.6)。 */
export const TERMINAL_TOOL_NAMES: readonly string[] = ['bash', 'pwsh', 'terminal_send']

/** 读工具拒绝文案(中文,模型可见;统一文案不区分 other-account/unknown-owner,不透露归属账号名)。 */
export const READ_DENY_REASON = (tool: string): string => `该附件属于其他账号或未登记，不能读取（${tool}）`

/** 账号目录外非库路径拒绝文案(不透露其他账号根路径)。 */
export const ACCOUNT_ROOT_DENY_REASON = (tool: string): string => `路径必须在你的账号目录之内，不能读取（${tool}）`

/** 终端字面量拒绝文案(不透露归属账号名)。 */
export const TERMINAL_DENY_REASON = (tool: string): string => `命令中引用了其他账号的附件路径，已拒绝（${tool}）`

/** RPC 拒绝文案(不透露对象是否存在)。 */
export const RPC_DENY_REASON = '附件不存在或不属于你'

const SHA256_HEX = /^[a-f0-9]{64}$/
const HEX2 = /^[a-f0-9]{2}$/
const ATTACHMENT_ID_RE = /^sha256:[a-f0-9]{64}$/

/** 校验规范对象 id(`sha256:<64 小写 hex>`);非法/畸形返回 false。 */
export function isAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && ATTACHMENT_ID_RE.test(value)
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
 * 解析子路径中的 objectId(§3.1 表):
 * - `objects/<2hex>/<64hex>` → `sha256:<64hex>`
 * - `file-objects/<2hex>/<64hex>` → `sha256:<64hex>`
 * - `files/<2hex>/<64hex>/<name>`(单个非空文件名段)→ `sha256:<64hex>`
 * - `request-images/<2hex>/<64hex>` → `sha256:<64hex>`
 * 其余(库根、`objects/`、`files/<2>/`、`files/<2>/<64>/` 目录本身、缺 `<name>` 等)返回 undefined。
 */
function parseObjectId(subpath: string, rootKind: 'store' | 'cache'): string | undefined {
  if (subpath === '') return undefined
  const segments = subpath.split('/')
  const [bucket, prefix, hash, leaf] = segments
  if (bucket === undefined || prefix === undefined || hash === undefined) return undefined
  if (!HEX2.test(prefix) || !SHA256_HEX.test(hash)) return undefined
  const objectId = `sha256:${hash}`
  if (rootKind === 'store') {
    if (bucket === 'objects' || bucket === 'file-objects') {
      return segments.length === 3 ? objectId : undefined
    }
    if (bucket === 'files') {
      // files/<2hex>/<64hex>/<name>:恰好 4 段,<name> 为非空单段文件名
      return segments.length === 4 && leaf !== undefined && leaf !== '' ? objectId : undefined
    }
    return undefined
  }
  // cache 根:仅 request-images/<2hex>/<64hex>
  if (bucket === 'request-images') {
    return segments.length === 3 ? objectId : undefined
  }
  return undefined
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
  const objectId = parseObjectId(subpath, locatedReal.kind)
  return {
    kind: 'in-store',
    ...(objectId === undefined ? {} : { objectId }),
    rootKind: locatedReal.kind,
    subpath,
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

/** 单条命令 token 上限(防超长/大量 token 拖慢工具管线)。 */
const TERMINAL_TOKEN_LIMIT = 512
/** 单条命令命中路径上限。 */
const TERMINAL_HIT_LIMIT = 64

/**
 * 终端命令字面量路径抽取(尽力而为;设计 §3.6)。
 * token 化(空白 + shell 元字符 `;|&()<>` 与引号),每个 token 尝试展开:
 * - 绝对路径 `/...`
 * - `~/` → env.HOME
 * - `$HOME/`、`${HOME}/` → env.HOME
 * - `$DSH_HOME/`、`${DSH_HOME}/` → env.DSH_HOME
 * - 相对路径 → resolve(cwd, token),仅当 classifyAttachmentPath 为 `in-store` 才收
 * 不解析变量拼接(`$p/...`)、命令替换、编码、脚本语言。
 */
export function extractTerminalPaths(
  command: string,
  cwd: string,
  env: { DSH_HOME?: string; HOME?: string },
): ExtractedPath[] {
  if (typeof command !== 'string' || command.trim() === '') return []
  const roots = terminalRootsOf(env)
  if (roots === undefined) return []
  const tokens = tokenizeCommand(command)
  const out: ExtractedPath[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (out.length >= TERMINAL_HIT_LIMIT) break
    for (const rawToken of terminalTokenForms(token)) {
      if (out.length >= TERMINAL_HIT_LIMIT) break
      const expanded = expandTerminalToken(rawToken, env)
      if (expanded === undefined) continue
      const candidate = expanded.startsWith('/') ? expanded : resolve(cwd, expanded)
      let verdict: AttachmentPathVerdict
      try {
        verdict = classifyAttachmentPath(candidate, cwd, roots)
      } catch {
        continue
      }
      // 评审 S1:词法位于附件库内的 suspicious(symlink-escape/unresolvable)也纳入命中,
      // 由守卫按 other 拒绝(管理员放行),不再静默跳过。
      if (verdict.kind === 'not-in-store') continue
      let normalized: string
      try {
        normalized = normalize(candidate)
      } catch {
        continue
      }
      if (verdict.kind === 'suspicious') {
        const lexicalRoots: readonly RootEntry[] = [
          { kind: 'store', root: normalize(resolve(roots.store)) },
          { kind: 'cache', root: normalize(resolve(roots.cache)) },
        ]
        if (locateInRoot(normalized, lexicalRoots) === undefined) continue
      }
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push({ path: normalized, arg: 'command' })
    }
  }
  return out
}

/** 评审 S1:`--opt=/abs/path`、`-o=/abs/path` 形态拆出 `=` 右侧值一并检查。 */
function terminalTokenForms(token: string): string[] {
  if (!token.startsWith('-')) return [token]
  const eq = token.indexOf('=')
  if (eq <= 0 || eq === token.length - 1) return [token]
  return [token, token.slice(eq + 1)]
}

function terminalRootsOf(env: { DSH_HOME?: string; HOME?: string }): AttachmentRoots | undefined {
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : typeof env.HOME === 'string' && env.HOME !== ''
      ? join(env.HOME, '.dsh')
      : undefined
  if (dshHome === undefined) return undefined
  return {
    store: join(dshHome, 'attachments', 'v1'),
    cache: join(dshHome, 'cache', 'attachments'),
  }
}

/** 按空白与 shell 元字符(;|&()<>` 与引号)切分命令文本;引号内保持为一个 token。 */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let hasToken = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? ''
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else current += ch
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ';|&()<>`'.includes(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
        if (tokens.length >= TERMINAL_TOKEN_LIMIT) return tokens
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken && tokens.length < TERMINAL_TOKEN_LIMIT) tokens.push(current)
  return tokens
}

/** 展开一个 token 的字面量前缀形式;无法展开(变量拼接/命令替换等)返回 undefined。 */
function expandTerminalToken(token: string, env: { DSH_HOME?: string; HOME?: string }): string | undefined {
  if (token === '') return undefined
  if (token.startsWith('$HOME/')) {
    return typeof env.HOME === 'string' && env.HOME !== '' ? join(env.HOME, token.slice('$HOME/'.length)) : undefined
  }
  if (token.startsWith('${HOME}/')) {
    return typeof env.HOME === 'string' && env.HOME !== '' ? join(env.HOME, token.slice('${HOME}/'.length)) : undefined
  }
  if (token.startsWith('$DSH_HOME/')) {
    return typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? join(env.DSH_HOME, token.slice('$DSH_HOME/'.length)) : undefined
  }
  if (token.startsWith('${DSH_HOME}/')) {
    return typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? join(env.DSH_HOME, token.slice('${DSH_HOME}/'.length)) : undefined
  }
  if (token.startsWith('~/')) {
    return typeof env.HOME === 'string' && env.HOME !== '' ? join(env.HOME, token.slice(2)) : undefined
  }
  // 未展开变量/命令替换的 token 不解析(诚实边界:不猜)
  if (token.includes('$') || token.includes('`')) return undefined
  return token
}

/**
 * 归属判定(设计 §4.4 第 4 步):
 * - not-in-store → 放行
 * - suspicious → 拒绝并带 reason
 * - in-store 且无 objectId(目录列举/库根)→ 拒绝 unresolvable
 * - lookup: owners 含当前账号 → 放行;owners 非空不含 → 拒绝 other-account;
 *   owners 为空(或 !known)→ 按 policy.unknownOwner(deny → 拒绝 unknown-owner)
 */
export function decideAttachmentAccess(
  verdict: AttachmentPathVerdict,
  account: string,
  lookup: OwnershipLookup,
  policy: AccessPolicy,
): AccessDecision {
  if (verdict.kind === 'not-in-store') return { allow: true }
  if (verdict.kind === 'suspicious') return { allow: false, reason: verdict.reason }
  if (verdict.objectId === undefined) return { allow: false, reason: 'unresolvable' }
  let result: { readonly owners: readonly string[]; readonly known: boolean }
  try {
    result = lookup(verdict.objectId)
  } catch {
    result = { owners: [], known: false }
  }
  if (result.owners.includes(account)) return { allow: true }
  if (result.owners.length > 0) return { allow: false, reason: 'other-account' }
  if (policy.unknownOwner === 'deny') return { allow: false, reason: 'unknown-owner' }
  return { allow: true }
}

/**
 * 供 81 读工具守卫与 83 的 installToolClamp 共用的纯判定函数(§3.1/§3.6)。
 * 输入当前账号与绝对路径(调用方负责相对路径解析),返回四态:
 * - 空/非法路径或不在库内(含指向库外的符号链接)→ `'not-in-store'`
 * - 库内可解析 objectId 且 owners 含当前账号 → `'own'`
 * - 库内可解析 objectId 且 owners 非空不含当前账号 → `'other'`
 * - 库内可解析 objectId 且无归属记录 → `'unknown'`
 * - 库内解析不出 objectId(目录列举、库根等)或符号链接逃逸/realpath 不可解析 → `'other'`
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
  if (verdict.objectId === undefined) return 'other'
  let lookupResult: { readonly owners: readonly string[]; readonly known: boolean }
  try {
    lookupResult = deps.lookup(verdict.objectId)
  } catch {
    lookupResult = { owners: [], known: false }
  }
  if (lookupResult.owners.includes(account)) return 'own'
  if (lookupResult.owners.length > 0) return 'other'
  return 'unknown'
}
