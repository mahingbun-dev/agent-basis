/**
 * 产物目录解析——把 `agent/session → 目录` 收敛成唯一实现,解析失败 fail-closed
 * (60 号 WP3;§9.1 目录契约、§9.2 ArtifactResolver)。
 *
 * 为什么需要它:改造前 imagegen 的产物根是
 * `sessionId → agentsBySession.get(id)?.options?.cwd → 否则 process.cwd()/.eterna/images`
 * (`src/index.ts` 旧 resolveSessionDir)。两个问题:
 * 1. `options.cwd` 不是可靠事实——它由宿主内部的 agent 形状决定,跨版本/跨形态(直连工具
 *    vs 子代理 vs 被 tasks 管理的 worker)不保证存在,缺席时静默落到**共享进程 cwd**,
 *    多账号部署下就是「A 的图落到所有人可读的 /data/.eterna/images」;
 * 2. 兜底是 cwd 而非拒绝——归属不明时照样生成,只是落错地方(60 号 §9.2 第 4 条:
 *    任一环节失败必须拒绝生成并返回可见错误,不写文件)。
 *
 * 本文件把解析做成**显式输入 + 结构化失败**:调用方必须交出会话目录事实,缺席即拒绝;
 * 媒体类产物再追加 `.eterna/images|videos` 子目录(60 号 §9.1)。
 */

/** 一类媒体产物的子目录名(60 号 §9.1:`<dir>/.eterna/images|videos`)。 */
export type MediaKind = 'images' | 'videos'

/** 会话 → 目录的事实来源(端口;由装配面按宿主真实投影实现)。 */
export interface SessionDirectoryPort {
  /**
   * 某会话的工作目录绝对路径。
   * 返回 `undefined` = 未知(fail-closed:调用方拒绝生成,不猜、不回落到进程 cwd)。
   *
   * 异步:主机的真实投影(会话持久化 header 的不可变 `cwd`)本身就是异步读取面;
   * 让端口 async 可以避免「为了同步而退化到不可靠字段」——这正是旧实现的病根。
   */
  directoryOf(sessionId: string): Promise<string | undefined>
}

/** 解析结果:成功给绝对目录;失败给可展示的结构化原因。 */
export type MediaDirectoryResolution =
  | { readonly ok: true; readonly directory: string; readonly source: 'session' | 'configured' }
  | { readonly ok: false; readonly reason: MediaDirectoryFailure }

export type MediaDirectoryFailure =
  /** 调用方没有提供会话 id(直连工具在无会话上下文里被调用)。 */
  | { readonly code: 'noSession' }
  /** 会话 id 有,但目录未知(端口查不到,或宿主投影里没有 cwd)。 */
  | { readonly code: 'unknownDirectory'; readonly sessionId: string }
  /** 会话目录不是绝对路径(相对路径会随进程 cwd 漂移,等同不可信)。 */
  | { readonly code: 'relativeDirectory'; readonly directory: string }
  /** 部署显式配置的根目录同样必须是绝对路径。 */
  | { readonly code: 'relativeRoot'; readonly root: string }

/** 解析失败的中文可行动提示(工具面直接回给模型;不含路径细节以外的东西)。 */
export function mediaDirectoryFailureMessage(failure: MediaDirectoryFailure): string {
  switch (failure.code) {
    case 'noSession': return '无法确定产物目录:当前调用没有会话上下文,已拒绝生成(不写入共享目录)'
    case 'unknownDirectory': return `无法确定产物目录:会话 ${failure.sessionId} 的工作目录未知,已拒绝生成(不写入共享目录)`
    case 'relativeDirectory': return `无法确定产物目录:会话目录 ${failure.directory} 不是绝对路径,已拒绝生成`
    case 'relativeRoot': return `产物根目录 ${failure.root} 不是绝对路径,已拒绝生成`
  }
}

/** 路径是否绝对(两种分隔符都认;Windows 盘符形态同样视为绝对)。 */
const isAbsolute = (path: string): boolean => path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(path)

/** 规范化:去掉尾部多余的路径分隔符(保留根 `/`),避免拼出 `//.eterna`。 */
const trimTrailing = (path: string): string => path.length > 1 ? path.replace(/[\\/]+$/, '') : path

/**
 * 解析一次媒体生成的产物目录(60 号 §9.2 的解析顺序,去掉不可靠的来源):
 *
 * 1. 有会话 id → 经端口取会话目录(宿主真实投影;未知即拒绝);
 * 2. 无会话 id 但有显式配置根 → 用配置根(独立媒体会话/无会话工具的部署面);
 * 3. 两者都没有 → 拒绝(`noSession`),**不回落到 process.cwd()**。
 *
 * 结果目录恒为 `<根>/.eterna/<images|videos>`(60 号 §9.1 目录契约)。
 *
 * @param request.sessionId 当前执行的会话(直连工具取 ToolRunContext,子代理取父绑定)
 * @param request.kind 媒体类别
 * @param request.ports 会话目录端口(装配面按宿主投影实现)
 * @param request.configuredRoot 显式配置的产物根(可选;必须是绝对路径)
 */
export async function resolveMediaDirectory(request: {
  readonly sessionId: string | undefined
  readonly kind: MediaKind
  readonly ports: SessionDirectoryPort
  readonly configuredRoot?: string | undefined
}): Promise<MediaDirectoryResolution> {
  const { sessionId, kind, ports, configuredRoot } = request
  let root: string
  let source: 'session' | 'configured'
  if (sessionId !== undefined && sessionId !== '') {
    const directory = await ports.directoryOf(sessionId).catch(() => undefined)
    if (directory === undefined || directory === '') {
      return { ok: false, reason: { code: 'unknownDirectory', sessionId } }
    }
    if (!isAbsolute(directory)) return { ok: false, reason: { code: 'relativeDirectory', directory } }
    root = trimTrailing(directory)
    source = 'session'
  } else if (configuredRoot !== undefined && configuredRoot !== '') {
    if (!isAbsolute(configuredRoot)) return { ok: false, reason: { code: 'relativeRoot', root: configuredRoot } }
    root = trimTrailing(configuredRoot)
    source = 'configured'
  } else {
    return { ok: false, reason: { code: 'noSession' } }
  }
  return { ok: true, directory: `${root}/.eterna/${kind}`, source }
}
