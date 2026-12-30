/**
 * P1-T3(2026-11-11):沙箱写边界钉死=账号目录 + 工具参数逃逸钳制。
 *
 * 背景(隔离计划 §6.3):上游沙箱可写边界=session cwd,若 cwd 可挪到任意目录 → 边界跟着
 * 漂移;danger-full-access 预设 + ui-permission 未裁 → 用户自助切档后写全宿主(多租户共享
 * 一个 OS 用户=跨租户互写)。
 *
 * rc.2 适配(WP1.11):上游已移除 `working_directory` 模型工具(`@deepseek-ai/dsh-working-directory`
 * 现在只存目录、不再注册工具);当前目录由 `working-directory-context` 以必需运行时上下文
 * `Current working directory: ...` 提供给模型;会话目录只能经 Host 操作变更(rc.2 升级指南
 * 列举 enter_worktree/exit_worktree、forge、SDK、recovery),产品 profile 未挂载
 * tool-worktree 与 forge 入口,模型面没有改目录工具。
 * 因此 pre-execute 钳制清单按 rc.2 实际工具形态改写:去掉已不存在的 `working_directory(cd)`,
 * 保底覆盖 `bash`/`pwsh` 的 `workdir`、`write`/`edit` 的 `file_path`、以及产品已挂载的
 * `terminal_open` 的 `cwd`。产品所有 profile/preset 显式 `tool-fs.applyPatch:false`(禁
 * `apply_patch`),`str_replace_editor`/`tool-worktree`/`tool-exec-host` 未挂载;若将来放行
 * `apply_patch`,必须同步评估其内嵌路径参数或依赖下面第 1 层 workspaceRoot 钳制兜底。
 *
 * 防线（与 clampMode 及模板 danger-full-access marker 块现状同步）:
 *
 * 1. resolve wrap:ctx.sandboxPolicy.resolve 的 workspaceRoot 若越出会话归属账号根 →
 *    钳回账号根(sandboxPolicy 经 reflect 可得,惰性安装同 mux)。
 * 2. 权限档裁剪（模板 + 运行时两道）:profile patch 覆写 `permission` 行只留
 *    read-only/workspace-write + `ui-permission` 行 disabled；模板中
 *    `__ETERNA_FULL_ACCESS_PRESET_BEGIN__` marker 块内保留的 danger-full-access
 *    条目由运行时 `clampMode`（clamp 第 4 层）在未获 `ETERNA_ALLOW_FULL_ACCESS=1`
 *    （降级模式强制视为 0）时钳为 workspace-write；只有显式允许完全访问且非降级
 *    时才放行 danger-full-access。
 * 3. pre-execute 钳制:bash/pwsh(workdir)/write/edit(file_path)/terminal_open(cwd) 的
 *    绝对路径参数必须 withinRoot(会话归属账号根),realpath 后比对(沿 T1 withinRoot)。
 * 4. resolve 返回值档位钳制（clampMode）:对上游返回的 mode 做最终裁决，封住模板
 *    marker 块/preset 残留或其它来源的 danger-full-access。
 */
import { sep } from 'node:path'
import { isFullAccessAllowed } from './isolation-state.ts'
import { userRootFor } from './tenant.ts'
import { withinRoot } from './within-root.ts'

export interface SandboxDeps {
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
  readonly tenantRoot: string
  /**
   * 会话 cwd 解析(相对路径基准;设计文档 85 / 83 §10.11.3)。缺席时退回
   * `exec.agent.session.header.cwd`;取不到则相对路径一律拒绝。
   */
  readonly sessionCwd?: (exec: ToolExecLike) => string | undefined
  /** 允许读取的只读资源目录(测试注入用;缺席 = READ_ONLY_ALLOWED_DIRS)。 */
  readonly readOnlyDirs?: readonly string[]
}

interface ServiceHandle {
  resolve?: (request?: unknown) => unknown
  on?: never
}

export interface ToolExecLike {
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: {
    readonly session?: {
      readonly id?: string
      readonly header?: { readonly cwd?: string }
    }
  }
}

export type PreExecDecision = { kind: 'deny'; reason: string } | { kind: 'allow' }
export type PreExecNext = () => Promise<PreExecDecision>

/**
 * 只读类工具(设计文档 83 §10.11.3 / 85):允许读「账号目录 + 只读资源目录清单」;
 * 其它工具(含 write/edit)永远只允许账号目录。
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  // 模板 tool-document 行挂载的 Office 文档工具(load office skill 后对 Agent 开放),
  // 入参 input 经 fs.readFile 读取任意路径的 doc/docx/pdf/表格文件;与 read 同类,
  // 只读放行「账号目录 + 只读资源目录」,覆盖跨账号读面(设计文档 85 §4.1 工具清点)。
  'document_render',
  'document_convert',
  'document_recalculate',
])

/** `~` 前缀拒绝文案中的说明(设计文档 85 §4.2 / PR #261 评审 A1)。 */
export const HOME_PREFIX_DENIED_REASON = '路径不支持 ~（家目录）写法，请改用你的目录内的绝对路径或相对路径'

/**
 * 家目录前缀判定:以 `~` 开头的路径一律拒绝。
 *
 * 上游 dsh-fs-local `expandHomePrefix`(src/fsio.ts)在**执行层**才把 `~`/`~/`(Windows 另含
 * `~\`)替换为 homedir——`~/..` 会跳到 homedir 的上级,可读写账号根外任意路径。
 * 钳制若把它当普通相对路径按会话 cwd 解析,会判成账号根内而放行原参数(评审 A1 阻塞项)。
 * 这里比上游更严:`~user` 等以 `~` 开头的写法上游暂按字面处理,一并拒绝,防未来上游扩展。
 */
export function hasHomePrefix(path: string): boolean {
  return path.startsWith('~')
}

/**
 * 允许只读类工具读取的账号目录外只读资源目录(设计文档 83 §10.11.4 核实结果、85 号
 * 设计文档逐项依据)。代码内常量,改动需评审并经测试固定(不得放宽成账号目录外任意读):
 * 1. `/repo/packages/brand/skills/dsh-doc`:内置技能 dsh-doc 基目录,`dsh-doc/SKILL.md`
 *    指示 Agent 用 read 读 references/*.md 与 templates/**(容器内路径由 entrypoint
 *    把 @eterna/creation-skills 链到 /repo/packages/brand 解析得到)。
 * 2. `/usr/local/lib/node_modules/@deepseek-ai/dsh`:`DSH_INSTALL_DIR`(dsh-doc
 *    `references/locate-docs.md` 要求 read 其 package.json/docs/README 与同锚点包
 *    源码;容器内路径按 Dockerfile 全局 `npm i -g` 与 node:24-bookworm-slim 前缀
 *    `/usr/local` 推导,部署前按设计文档 85 复核)。
 */
export const READ_ONLY_ALLOWED_DIRS: readonly string[] = [
  '/repo/packages/brand/skills/dsh-doc',
  '/usr/local/lib/node_modules/@deepseek-ai/dsh',
] as const

/**
 * 提取一个工具调用的全部路径参数(按钳制清单;含相对路径,由 installToolClamp
 * 按会话 cwd 解析后再判定)。空串/缺省不提取(glob/grep 省略 path = 上游默认会话工作区)。
 */
export function extractClampPaths(tool: string, args: unknown): string[] {
  if (args === undefined || args === null || typeof args !== 'object') return []
  const a = args as Record<string, unknown>
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v !== '' ? v : undefined
  switch (tool) {
    case 'bash':
    case 'pwsh': {
      const p = str(a.workdir)
      return p === undefined ? [] : [p]
    }
    case 'write':
    case 'edit':
    case 'read':
    case 'read_image': {
      const p = str(a.file_path)
      return p === undefined ? [] : [p]
    }
    case 'glob':
    case 'grep': {
      const p = str(a.path)
      return p === undefined ? [] : [p]
    }
    case 'document_render':
    case 'document_convert':
    case 'document_recalculate': {
      const p = str(a.input)
      return p === undefined ? [] : [p]
    }
    case 'terminal_open': {
      const p = str(a.cwd)
      return p === undefined ? [] : [p]
    }
    default:
      return []
  }
}

/** 3. pre-execute 钳制监听(返回 disposer)。 */
export function installToolClamp(
  deps: SandboxDeps,
  on: (event: 'tools/pre-execute', listener: (exec: ToolExecLike, next: PreExecNext) => Promise<PreExecDecision>) => () => void,
  audit: (detail: Record<string, unknown>) => void,
): () => void {
  const readOnlyDirs = deps.readOnlyDirs ?? READ_ONLY_ALLOWED_DIRS
  const cwdOf = deps.sessionCwd
    ?? ((exec: ToolExecLike): string | undefined => exec.agent?.session?.header?.cwd)
  return on('tools/pre-execute', async (exec, next) => {
    const paths = extractClampPaths(exec.name, exec.arguments)
    if (paths.length === 0) return next()
    const sessionId = exec.agent?.session?.id
    const ownerId = sessionId === undefined ? undefined : deps.sessionOwner(sessionId)
    if (ownerId === undefined) return next()
    const account = deps.accountOf(ownerId)
    if (account === undefined) return next()
    const root = userRootFor(deps.tenantRoot, account, { guard: true })
    const readOnlyTool = READ_ONLY_TOOLS.has(exec.name)
    for (const raw of paths) {
      // `~` 前缀先于相对/绝对判定拒绝(见 hasHomePrefix 注)。
      if (hasHomePrefix(raw)) {
        audit({ tool: exec.name, path: raw, decision: 'deny' })
        return { kind: 'deny', reason: `${HOME_PREFIX_DENIED_REASON}（${exec.name}）` }
      }
      let resolved = raw
      if (!raw.startsWith('/')) {
        const cwd = cwdOf(exec)
        if (typeof cwd !== 'string' || !cwd.startsWith('/')) {
          audit({ tool: exec.name, path: raw, decision: 'deny' })
          return { kind: 'deny', reason: `无法解析会话工作目录，相对路径已拒绝（${exec.name}）` }
        }
        if (!withinRoot(cwd, root)) {
          audit({ tool: exec.name, path: raw, decision: 'deny' })
          return { kind: 'deny', reason: `路径必须在你的目录 ${root} 之内（${exec.name}）` }
        }
        // 只拼接、不做词法折叠:相对路径里的 `link/../x` 必须按物理语义判定(withinRoot
        // 逐段解析符号链接),`path.resolve(cwd, raw)` 会把它折成 cwd/x 而漏判。
        resolved = `${cwd}${sep}${raw}`
      }
      const inRoot = withinRoot(resolved, root)
      const inReadOnly = readOnlyTool && readOnlyDirs.some(dir => withinRoot(resolved, dir))
      if (!inRoot && !inReadOnly) {
        audit({ tool: exec.name, path: raw, decision: 'deny' })
        return {
          kind: 'deny',
          reason: `路径必须在你的目录 ${root} 之内${readOnlyTool ? '或只读资源目录' : ''}（${exec.name}）`,
        }
      }
    }
    return next()
  })
}

/** 1. resolve wrap(返回 disposer;sandboxPolicy 服务缺席返回 undefined)。 */
export function installSandboxBoundary(
  deps: SandboxDeps,
  sandboxPolicy: ServiceHandle | undefined,
): (() => void) | undefined {
  if (sandboxPolicy === undefined || typeof sandboxPolicy.resolve !== 'function') return undefined
  const original = sandboxPolicy.resolve.bind(sandboxPolicy)
  // 活会话判定:上游 resolve 会读 session.header 并做 projection 快照
  // (sandboxPolicy.overrideOf → sessionProjections.cellFor → session.snapshotEvents),
  // 只带 {id} 的伪会话会 TypeError(TERM-006 实证)。防御面:伪会话先剥掉再
  // resolve,归属仍按 id 从账本解析,workspaceRoot 直接钳到账号根。
  const liveSession = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false
    const s = value as { snapshotEvents?: unknown }
    return typeof s.snapshotEvents === 'function'
  }
  const clampMode = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (isFullAccessAllowed(process.env)) return value
    const shape = value as { mode?: unknown }
    if (shape.mode !== 'danger-full-access') return value
    return { ...shape, mode: 'workspace-write' }
  }
  const wrapped = (request?: unknown): unknown => {
    const requestRecord = request as { session?: { id?: string } } | undefined
    // 边界面对的是运行期任意值：类型上 session 可空，调用方也可能真传 null。
    const session = requestRecord?.session as { id?: string } | null | undefined
    const synthetic = session !== undefined && session !== null && typeof session === 'object' && !liveSession(session)
    const sessionId = synthetic ? session.id : session?.id
    // 伪会话 → 以无 session 形态解析(默认 mode + 配置根),随后强制钳到账号根
    const effective = synthetic ? { ...(requestRecord ?? {}), session: undefined } : request
    const resolved: unknown = original(effective)
    if (resolved === null || typeof resolved !== 'object') return resolved
    const shape = resolved as { workspaceRoot?: unknown; sessionId?: unknown }
    const resolvedSessionId = typeof shape.sessionId === 'string' ? shape.sessionId : sessionId
    const ownerId = resolvedSessionId === undefined ? undefined : deps.sessionOwner(resolvedSessionId)
    const account = ownerId === undefined ? undefined : deps.accountOf(ownerId)
    if (account === undefined) return clampMode(resolved)
    const root = userRootFor(deps.tenantRoot, account, { guard: true })
    // 伪会话无真实 cwd/档位可读:直接落账号根(不可越界)
    if (synthetic) {
      return clampMode({
        ...resolved,
        workspaceRoot: root,
        ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
      })
    }
    const boundary = typeof shape.workspaceRoot === 'string' ? shape.workspaceRoot : undefined
    // 边界越出账号根 → 钳回;边界在账号根内(session cwd 归属目录) → 保持
    if (boundary !== undefined && !withinRoot(boundary, root)) {
      return clampMode({ ...resolved, workspaceRoot: root })
    }
    return clampMode(resolved)
  }
  ;(sandboxPolicy as { resolve: unknown }).resolve = wrapped
  return () => {
    ;(sandboxPolicy as { resolve: unknown }).resolve = original
  }
}
