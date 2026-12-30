/**
 * P4-T6/T7(2026-11-11):双层插件空间——个人层记账端点+审批流+转内置。
 *
 * 架构(隔离计划 §6.4-6.5,落地形态):
 * - 公共层=现有 bundle/profile patch/TOGGLEABLE(现状不动);
 * - 个人层=$DSH_HOME/workspaces/<账号>/plugins/<plugin-dir>(DSH_HOME 语义 T1 铁律),
 *   记账=user_plugins 表(激活清单,运行时合并不复制);
 * - 命名强制 user:<account>:<name>(禁 shadow 公共 id,MCP 整体替换陷阱);
 * - 堵洞(T6.1):plugin-manager/plugin-market RPC 与 detail-file 路由 admin-only
 *   (2026-11-19 落地于 mux.ts 的 MARKET_ADMIN_PREFIXES admit 门,本文件仅留史注);
 * - 转内置(T7B)=个人发起→admin 审批(可缺席降级)/admin 直转即时;拷贝制,
 *   通过后个人原件停用标记「已转内置」(避免同码双装载);
 * - 消息提醒(T7A)=站内 notifications(不出内网);审批模型 type+payload 泛化。
 *
 * T6 装载器接入(2026-11-18,闭合原一期边界「mount 面留后续任务」):
 * - 装载面=tenant-plugins.ts(进程内 tools.register 打 scope,免重启);
 *   loader 可缺席(降级为纯记账,启停只改行——测试/降级部署同构);
 * - install/enable/disable/remove 即刻 mount/unmount;list 下发 mounted/tools/error;
 * - scan=扫描 plugins 根下未登记目录(创造模式产物发现性:一键导入替代手填表单);
 * - 转内置补完=审批通过/直转后共享行记账+全局 mount(即刻全员可用,零重启)。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { TenantDeps } from './tenant.ts'
import { userRootFor } from './tenant.ts'
import type { ApprovalFlow } from './approvals.ts'
import { withinRoot } from './within-root.ts'

/** 个人插件登记端点前缀(access 守卫路由,cookie 判归属)。 */
export const USER_PLUGINS_PREFIX = '/api/my-plugins'

interface GuardContextLike {
  readonly deps: TenantDeps
  readonly userId: number
  readonly account: string
}

type SyncGuardHandler = (
  rpcId: string, args: Record<string, unknown>, ctx: GuardContextLike, signal: AbortSignal,
) => Response | Promise<Response>

interface RegisterFn {
  (path: string, handler: SyncGuardHandler): void
}

/** T6 装载器结构面(tenant-plugins.ts 返回值的窄子集;可缺席=纯记账降级)。
 *  层:个人副本与共享副本按层独立挂载(unmount 不传=个人层)。 */
export interface UserPluginLoader {
  mount(pluginId: string, opts: { readonly dir: string; readonly ownerUserId?: number }): Promise<{
    readonly ok: boolean
    readonly tools?: readonly string[]
    readonly ui?: { readonly rev: string }
    readonly presets?: readonly string[]
    readonly skills?: readonly string[]
    readonly error?: string
  }>
  unmount(pluginId: string, layer?: 'personal' | 'shared'): void
  stateOf(pluginId: string, layer?: 'personal' | 'shared'): {
    readonly mounted: boolean
    readonly tools: readonly string[]
    readonly ui?: { readonly rev: string }
    readonly presets?: readonly string[]
    readonly skills?: readonly string[]
    readonly error?: string
  }
}

function frame(rpcId: string, result: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}

function deniedFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'tenant/denied', message, details: {} } })
}

function okFrame(rpcId: string, value: unknown): Response {
  return frame(rpcId, { ok: true, value })
}

/** 业务失败帧(带可判别的 code):调用方据 result.ok / code 判成败——**不得看
 *  HTTP 状态**,本文件所有帧(含失败)都是 200(2026-11-30 转内置事故根因)。 */
function failedFrame(rpcId: string, code: string, message: string, details: Record<string, unknown>): Response {
  return frame(rpcId, { ok: false, error: { code, message, details } })
}

/** 读帧 body 判 result.ok(promote-decide 判成败用;此帧只读一次)。 */
async function frameOk(res: Response): Promise<boolean> {
  const body = await res.clone().json().catch(() => null) as { result?: { ok?: boolean } } | null
  return body?.result?.ok === true
}

/** 递归复制插件目录(目录 0755 / 文件 0644)。
 *
 *  为什么不用 `cpSync`:在 virtiofs(Docker Desktop / Synology 共享卷)上,
 *  cpSync 遇到带子目录的源会在目标子目录上尝试换权限并抛 EACCES,留下一堆
 *  半成品 —— 生产实测 /data/plugins-promoted/ 里只剩一个 0 字节文件,而
 *  「审批已通过」,插件既没转成也没法重试(2026-11-30 事故)。逐项
 *  mkdir/copyFile/chmod 在同一卷上实测 11/11 文件全成。
 *  顺带归一权限:转内置产物是团队共享件,不继承属主的 -rw------- 私有位。 */
function copyPluginTree(src: string, dst: string): void {
  const stat = statSync(src)
  if (stat.isDirectory()) {
    mkdirSync(dst, { recursive: true })
    for (const dirent of readdirSync(src)) copyPluginTree(join(src, dirent), join(dst, dirent))
    chmodSync(dst, 0o755)
    return
  }
  if (stat.isFile()) {
    copyFileSync(src, dst)
    chmodSync(dst, 0o644)
  }
}

/** 个人插件 id 强制:user:<account>:<name>(禁 shadow 公共 id)。 */
export function personalPluginId(account: string, name: string): string | undefined {
  if (!/^[\w][\w.-]{0,63}$/u.test(name)) return undefined
  return `user:${account}:${name}`
}

/** dir 必须在 <userRoot>/plugins/ 之下(发布工具 market-publish 复用同一钳制口径)。 */
export function personalPluginDir(userRoot: string, dirName: string): string | undefined {
  if (!/^[\w][\w.-]{0,63}$/u.test(dirName)) return undefined
  const dir = resolve(userRoot, 'plugins', dirName)
  const pluginsRoot = resolve(userRoot, 'plugins')
  if (!dir.startsWith(pluginsRoot + sep)) return undefined
  return dir
}

/** 展示元数据上限与允许的图标类型(与上游 dsh-app-boot 的 readPluginMeta 同口径)。 */
const MAX_ICON_BYTES = 256 * 1024
const MAX_DETAIL_BYTES = 64 * 1024
const ICON_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
])

/** 个人插件的显示元数据:卡片标题/说明行 + 图标 + 详情正文的文件名。 */
export interface PluginDisplayMeta {
  readonly title?: string
  readonly description?: string
  /** manifest `icon` 的 data URL(绝对/越界/超限/类型不符时省略)。 */
  readonly icon?: string
  /** `locale/<lang>.json` 的 `meta.detail`,相对包根(`/` 分隔,不得越界)。 */
  readonly detail?: string
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** `locale/<lang>.json` 的 `meta` 面(与上游导出形状一致:`{ meta: { title, description, detail } }`)。 */
function localeMeta(dir: string, language: string): { title?: string; description?: string; detail?: string } | undefined {
  const parsed = readJsonObject(join(dir, 'locale', `${language}.json`))
  if (parsed === undefined) return undefined
  const meta = parsed.meta
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const fields = meta as Record<string, unknown>
  const title = nonEmptyString(fields.title)
  const description = nonEmptyString(fields.description)
  const detail = nonEmptyString(fields.detail)
  if (title === undefined && description === undefined && detail === undefined) return undefined
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(detail === undefined ? {} : { detail }),
  }
}

/**
 * 读 manifest `icon` 成 data URL(2026-12-01:三渠道插件都要有图标)。
 *
 * 与上游 `readPluginMeta` 同口径:相对 manifest 目录、真实路径必须仍在插件目录内
 * (防 `../` 与 symlink 逃逸)、仅 svg/png/jpeg/webp、≤256 KiB。任一不符即省略
 * ——卡片回落通用拼图,**不抛错**(图标缺失不该让插件不可用)。
 */
function manifestIcon(dir: string, value: unknown): string | undefined {
  const icon = nonEmptyString(value)
  if (icon === undefined) return undefined
  // 绝对路径与带 scheme 的值一律拒(上游同款判定)。
  if (icon.startsWith('/') || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(icon)) return undefined
  const target = resolve(dir, icon)
  // realpath 双解析:插件目录内指向外部(或反之)的 symlink 都按真实位置判归属。
  if (!withinRoot(target, dir)) return undefined
  const mediaType = ICON_MEDIA_TYPES.get(extname(target).toLowerCase())
  if (mediaType === undefined) return undefined
  try {
    const stat = statSync(target)
    if (!stat.isFile() || stat.size > MAX_ICON_BYTES) return undefined
    const bytes = readFileSync(target)
    if (bytes.length > MAX_ICON_BYTES) return undefined
    return `data:${mediaType};base64,${bytes.toString('base64')}`
  } catch {
    return undefined
  }
}

/**
 * 读插件的显示元数据(2026-12-01)。
 *
 * 字段优先级与上游 `readPluginMeta` 同形状,保证个人插件日后转内置/发布成 bundle
 * 时同一份 locale 直接被上游消费:
 *   ① `locale/zh.json` → `locale/en.json` 的 `meta.{title,description}`;
 *   ② 回落 `package.json` 的 `description`(title 无 manifest 字段,故只在 locale 里有);
 *   ③ icon 只认 `package.json` 的 `icon`(不猜 `./icon` 导出,个人插件无 exports 面)。
 *
 * 读不到就省略对应字段——卡片回落工具名/目录,不编造。
 */
export function pluginDisplayMeta(dir: string): PluginDisplayMeta {
  const manifest = readJsonObject(join(dir, 'package.json')) ?? {}
  const zh = localeMeta(dir, 'zh')
  const en = localeMeta(dir, 'en')
  const title = zh?.title ?? en?.title
  const description = zh?.description ?? en?.description ?? nonEmptyString(manifest.description)
  const detail = zh?.detail ?? en?.detail
  const icon = manifestIcon(dir, manifest.icon)
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(icon === undefined ? {} : { icon }),
    ...(detail === undefined ? {} : { detail }),
  }
}

/** 详情正文的读取结果(origin 标明正文来自哪个文件,便于界面提示如何补全)。 */
export interface PluginDetailRead {
  readonly title?: string
  readonly description?: string
  readonly markdown: string
  /** `detail` = locale 的 meta.detail 指向的文件;`convention` = docs/DETAIL.md 等;`readme`;`manifest`。 */
  readonly origin: 'detail' | 'convention' | 'readme' | 'manifest'
}

/** 读一个目录里的 Markdown(限 MAX_DETAIL_BYTES;越界/缺失/不可读一律 undefined)。 */
function readMarkdownFile(dir: string, rel: string): string | undefined {
  const target = resolve(dir, rel)
  if (!withinRoot(target, dir)) return undefined
  try {
    const stat = statSync(target)
    if (!stat.isFile() || stat.size > MAX_DETAIL_BYTES) return undefined
    return readFileSync(target, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 读插件的详情正文(2026-12-01)。
 *
 * 查找顺序刻意与上游 `readPackageDocument` 对齐,使个人插件日后转内置/发布成
 * bundle 时同一份文件直接被上游消费:
 *   ① locale 的 `meta.detail` 指向的文件(非法/越界则跳过,不报错)
 *   ② `docs/DETAIL.md` → `DETAIL.md`(本部署给个人插件的约定位置)
 *   ③ `README.md` / `readme.md`
 *   ④ 都没有 → `markdown: ''`,界面回落 manifest 的 description
 */
export function readPluginDetail(dir: string): PluginDetailRead {
  const meta = pluginDisplayMeta(dir)
  const base = {
    ...(meta.title === undefined ? {} : { title: meta.title }),
    ...(meta.description === undefined ? {} : { description: meta.description }),
  }
  if (meta.detail !== undefined) {
    const markdown = readMarkdownFile(dir, meta.detail)
    if (markdown !== undefined) return { ...base, markdown, origin: 'detail' }
  }
  for (const rel of ['docs/DETAIL.md', 'docs/DETAIL.zh.md', 'DETAIL.md']) {
    const markdown = readMarkdownFile(dir, rel)
    if (markdown !== undefined) return { ...base, markdown, origin: 'convention' }
  }
  for (const rel of ['README.md', 'readme.md']) {
    const markdown = readMarkdownFile(dir, rel)
    if (markdown !== undefined) return { ...base, markdown, origin: 'readme' }
  }
  return { ...base, markdown: '', origin: 'manifest' }
}

/** 审批流依赖(T7;可选——缺席降级:转内置申请不可用,个人插件不受影响)。 */
export interface ApprovalDeps {
  readonly flow: ApprovalFlow
  readonly isAdmin: (userId: number) => boolean
}

/** 安装结果(路由与 install_personal_plugin 工具共用;mount 段=装载器缺席时 undefined)。 */
export interface InstallOutcome {
  readonly ok: boolean
  readonly pluginId?: string
  readonly dir?: string
  readonly error?: string
  readonly mount?: {
    readonly ok: boolean
    readonly tools?: readonly string[]
    readonly ui?: { readonly rev: string }
    readonly presets?: readonly string[]
    readonly skills?: readonly string[]
    readonly error?: string
  }
}

/**
 * 安装助手:校验→记账→装载(路径钳制/归属判定/upsert 与工具、路由共用同一份逻辑)。
 */
export async function installPersonalPlugin(
  deps: TenantDeps,
  loader: UserPluginLoader | undefined,
  session: { readonly userId: number; readonly account: string },
  name: string,
  dirName: string,
): Promise<InstallOutcome> {
  const pluginId = personalPluginId(session.account, name)
  const userRoot = userRootFor(deps.tenantRoot, session.account, { guard: true })
  const dir = dirName === '' ? undefined : personalPluginDir(userRoot, dirName)
  if (pluginId === undefined || dir === undefined) {
    return { ok: false, error: '插件名或目录名非法(仅限字母数字.-_,不含 /)' }
  }
  if (!existsSync(dir)) {
    return { ok: false, error: `插件目录不存在:${dir}(先把插件放入你的 plugins 目录)` }
  }
  const existingOwner = deps.store.userPluginOwner(pluginId)
  if (existingOwner !== undefined && existingOwner !== session.userId) {
    return { ok: false, error: '插件 id 已被其他用户占用' }
  }
  deps.store.recordUserPlugin(session.userId, pluginId, dir, true)
  deps.audit({ kind: 'access.tenant', account: session.account, detail: { action: 'plugin.install', pluginId, dir } })
  const mount = loader === undefined ? undefined : await loader.mount(pluginId, { dir, ownerUserId: session.userId })
  return { ok: true, pluginId, dir, ...(mount !== undefined ? { mount } : {}) }
}

/**
 * 注册个人插件端点(list/install/enable/disable/remove/scan/promote*+shared/审批/通知;
 * 仅本人;shared 段 admin)。loader 可缺席=纯记账降级(装配见 plugin.ts)。
 */
export function registerUserPluginRoutes(
  deps: TenantDeps,
  register: RegisterFn,
  approvalDeps?: ApprovalDeps,
  loader?: UserPluginLoader,
): void {
  const store = deps.store
  const sharedPluginsRoot = resolve(deps.tenantRoot, '..', 'plugins-promoted')

  const list = (rpcId: string, ctx: GuardContextLike): Response => {
    const rows = store.userPluginsOfOwner(ctx.userId)
    const userRoot = userRootFor(deps.tenantRoot, ctx.account, { guard: true })
    // 转内置待审态(2026-11-30 用户要求:提交后卡片即时呈现「审批中」,不再给
    // 第二次点击的机会):审批流里 plugin-promote 的 pending pluginId 集合。
    const pendingPromotes = new Set(approvalDeps?.flow.listPending()
      .filter(a => a.type === 'plugin-promote')
      .map(a => (a.payload as { pluginId?: string } | null)?.pluginId ?? '') ?? [])
    const items = rows.map((row) => {
      const state = loader?.stateOf(row.pluginId)
      // 2026-12-01:title/description/icon 一并下发——卡片标题用 locale 里的中文名
      // (缺席才回落 pluginId 名称段),图标走 manifest icon,说明行走 description。
      const meta = pluginDisplayMeta(row.dir)
      return {
        pluginId: row.pluginId,
        dir: row.dir,
        dirExists: existsSync(row.dir),
        enabled: row.enabled,
        promoted: row.promoted,
        withinRoot: row.dir.startsWith(resolve(userRoot, 'plugins') + sep),
        mounted: state?.mounted ?? false,
        tools: state?.tools ?? [],
        ...meta,
        ...(state?.presets === undefined ? {} : { presets: state.presets }),
        ...(state?.skills === undefined ? {} : { skills: state.skills }),
        mountError: state?.error,
        // 客户端半边(2026-11-30):「我的插件」行内「含界面」徽标的数据源。
        ui: state?.ui !== undefined,
        ...(pendingPromotes.has(row.pluginId) ? { promotePending: true } : {}),
      }
    })
    return okFrame(rpcId, { items })
  }

  const install = async (rpcId: string, ctx: GuardContextLike, args: Record<string, unknown>): Promise<Response> => {
    const request = args.request as { name?: string; dir?: string } | undefined
    const outcome = await installPersonalPlugin(
      deps, loader, { userId: ctx.userId, account: ctx.account },
      typeof request?.name === 'string' ? request.name : '',
      typeof request?.dir === 'string' ? request.dir : '',
    )
    if (!outcome.ok) return deniedFrame(rpcId, outcome.error ?? '安装失败')
    return okFrame(rpcId, {
      pluginId: outcome.pluginId, dir: outcome.dir, enabled: true,
      ...(outcome.mount !== undefined ? { mount: outcome.mount } : {}),
    })
  }

  const setEnabled = async (rpcId: string, ctx: GuardContextLike, args: Record<string, unknown>, enabled: boolean): Promise<Response> => {
    const request = args.request as { pluginId?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    if (store.userPluginOwner(pluginId) !== ctx.userId) {
      return deniedFrame(rpcId, '插件不存在或不属于你')
    }
    // 已转内置 = 个人副本已退场(共享版接管)。再启用会个人+共享双挂载,
    // 同一插件贡献两套工具(2026-11-30 修正;前端开关已锁,此处防直打端点)。
    const current = store.userPluginsOfOwner(ctx.userId).find(r => r.pluginId === pluginId)
    if (enabled && current?.promoted === true) {
      return failedFrame(rpcId, 'plugin/already-promoted',
        '该插件已转内置,由共享版接管;如需停用请到「恒灵插件 → 共享工具」', { pluginId })
    }
    store.setUserPluginEnabled(ctx.userId, pluginId, enabled)
    // T6:启停即时生效(mount/unmount;装载器缺席=纯记账降级)
    let mount: InstallOutcome['mount']
    if (loader !== undefined) {
      if (enabled) {
        const row = store.userPluginsOfOwner(ctx.userId).find(r => r.pluginId === pluginId)
        mount = row === undefined ? undefined : await loader.mount(pluginId, { dir: row.dir, ownerUserId: ctx.userId })
      } else {
        loader.unmount(pluginId)
      }
    }
    deps.audit({ kind: 'access.tenant', account: ctx.account, detail: { action: enabled ? 'plugin.enable' : 'plugin.disable', pluginId } })
    return okFrame(rpcId, { pluginId, enabled, ...(mount !== undefined ? { mount } : {}) })
  }

  const remove = (rpcId: string, ctx: GuardContextLike, args: Record<string, unknown>): Response => {
    const request = args.request as { pluginId?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    if (store.userPluginOwner(pluginId) !== ctx.userId) {
      return deniedFrame(rpcId, '插件不存在或不属于你')
    }
    loader?.unmount(pluginId)
    store.forgetUserPlugin(pluginId)
    deps.audit({ kind: 'access.tenant', account: ctx.account, detail: { action: 'plugin.remove', pluginId } })
    return okFrame(rpcId, { pluginId })
  }

  // T6 发现性:扫描 plugins 根下未登记目录(创造模式产物一键导入,替代手填表单)。
  const scan = (rpcId: string, ctx: GuardContextLike): Response => {
    const userRoot = userRootFor(deps.tenantRoot, ctx.account, { guard: true })
    const pluginsRoot = join(userRoot, 'plugins')
    if (!existsSync(pluginsRoot)) return okFrame(rpcId, { items: [] })
    const known = new Set(store.userPluginsOfOwner(ctx.userId).map(row => row.dir))
    try {
      const dirents = readdirSync(pluginsRoot, { withFileTypes: true })
      const items = dirents
        .filter(dirent => dirent.isDirectory())
        .map(dirent => join(pluginsRoot, dirent.name))
        .filter(dir => !known.has(dir))
        .map(dir => ({ dirName: basename(dir), dir }))
      return okFrame(rpcId, { items })
    } catch {
      return okFrame(rpcId, { items: [] })
    }
  }

  /**
   * 转内置执行:暂存拷贝 → 原子替换 → 记账 → 全局 mount(即刻全员可用,零重启)。
   *
   * 2026-11-30 生产事故(用户报「审批过了但我的插件里还在、还有转内置入口」):
   * 旧实现直接 `cpSync(dir, dest)` 进正式目录,失败时留下半成品
   * (实测 /data/plugins-promoted/user_X_name/ 只剩一个 0 字节文件),且
   * 调用方 promote-decide 用 `exec.status === 200` 判成败——而 deniedFrame 同样
   * 返回 200(tenant.ts:frame 成功失败同状态),于是**拷贝失败被记成审批通过**:
   * approvals=approved / user_plugins.promoted=0 / shared_plugins=空,
   * 前端照旧渲染个人插件与转内置入口,共享区也没有可用副本。
   *
   * 现在的语义:
   * - 先拷到同级暂存目录,成功后才 rename 就位(跨 attempts 不留半成品);
   * - 拷贝用 `preserveTimestamps:false` 且逐项 `mode` 归一,规避 virtiofs 上
   *   保留源权限(-rw-------)导致的 EACCES 半途失败(实测可复现);
   * - 任一步失败 → 清暂存 + 返回 { ok:false };调用方据**结构化结果**判成败,
   *   不再看 HTTP 状态码;
   * - 记账顺序:拷贝成功 → 共享行 → mount → 成功后才 markPromoted;
   *   mount 失败时回滚共享行,保持「个人副本仍可用」的既有降级语义。
   */
  const promoteExecute = async (rpcId: string, pluginId: string, dir: string): Promise<Response> => {
    const owner = store.userPluginOwner(pluginId)
    if (owner === undefined) return deniedFrame(rpcId, '插件不存在')
    const dest = join(sharedPluginsRoot, pluginId.replaceAll(':', '_'))
    const staging = `${dest}.promoting-${Date.now().toString(36)}`
    try {
      copyPluginTree(dir, staging)
      rmSync(dest, { recursive: true, force: true })
      renameSync(staging, dest)
    } catch (error) {
      rmSync(staging, { recursive: true, force: true })
      const message = error instanceof Error ? error.message : String(error)
      deps.audit({
        kind: 'access.tenant', account: 'system',
        detail: { action: 'plugin.promote.failed', pluginId, reason: message },
      })
      return failedFrame(rpcId, 'plugin/promote-copy-failed', `转内置拷贝失败:${message}`, { pluginId })
    }
    // 共享行记账 + 全局 mount(原实现止步于拷贝,共享区无装载器读取)
    store.recordSharedPlugin(pluginId, dest, true)
    const mount = loader === undefined ? undefined : await loader.mount(pluginId, { dir: dest })
    if (mount !== undefined && !mount.ok) {
      // 共享装载失败:回滚共享行,保留个人副本 —— 否则前端会显示「已转内置」
      // 却既没有共享产物也没有个人插件(用户实际遇到的半死状态)。
      store.setSharedPluginEnabled(pluginId, false)
      deps.audit({
        kind: 'access.tenant', account: 'system',
        detail: { action: 'plugin.promote.mount-failed', pluginId, reason: mount.error ?? '' },
      })
      return failedFrame(rpcId, 'plugin/promote-mount-failed', `转内置装载失败:${mount.error ?? '未知原因'}`, { pluginId })
    }
    store.markUserPluginPromoted(owner, pluginId)
    // 共享装载成功后个人副本退场(转内置语义 = 全员版接管):否则个人行+共享行
    // 同时挂载、同一插件贡献两套工具。
    if (mount?.ok === true) {
      loader?.unmount(pluginId, 'personal')
      store.setUserPluginEnabled(owner, pluginId, false)
    }
    deps.audit({ kind: 'access.tenant', account: 'system', detail: { action: 'plugin.promoted', pluginId, dest, mounted: mount?.ok === true } })
    return okFrame(rpcId, { pluginId, promoted: true, sharedDir: dest, ...(mount !== undefined ? { mount } : {}) })
  }

  register(`${USER_PLUGINS_PREFIX}/list`, (rpcId, _args, ctx) => list(rpcId, ctx))
  register(`${USER_PLUGINS_PREFIX}/install`, (rpcId, args, ctx) => install(rpcId, ctx, args))
  register(`${USER_PLUGINS_PREFIX}/enable`, (rpcId, args, ctx) => setEnabled(rpcId, ctx, args, true))
  register(`${USER_PLUGINS_PREFIX}/disable`, (rpcId, args, ctx) => setEnabled(rpcId, ctx, args, false))
  register(`${USER_PLUGINS_PREFIX}/remove`, (rpcId, args, ctx) => remove(rpcId, ctx, args))
  register(`${USER_PLUGINS_PREFIX}/scan`, (rpcId, _args, ctx) => scan(rpcId, ctx))
  // 详情正文(2026-12-01):与上游 bundle 详情同一份文件约定,读插件目录里的
  // docs/DETAIL.md → DETAIL.md → README.md,回落 manifest 的 description。
  // 权限沿用现有语义:个人=仅属主;共享=admin(与 shared/list 同一守卫)。
  register(`${USER_PLUGINS_PREFIX}/detail`, (rpcId, args, ctx) => {
    const request = args.request as { pluginId?: string; scope?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    if (pluginId === '') return deniedFrame(rpcId, '缺少插件 id')
    const shared = request?.scope === 'shared'
    let dir: string | undefined
    if (shared) {
      if (approvalDeps === undefined || !approvalDeps.isAdmin(ctx.userId)) return deniedFrame(rpcId, '仅管理员可查看共享插件详情')
      dir = store.sharedPlugins().find(row => row.pluginId === pluginId)?.dir
    } else {
      if (store.userPluginOwner(pluginId) !== ctx.userId) return deniedFrame(rpcId, '插件不存在或不属于你')
      dir = store.userPluginsOfOwner(ctx.userId).find(row => row.pluginId === pluginId)?.dir
    }
    if (dir === undefined || !existsSync(dir)) return deniedFrame(rpcId, '插件目录不存在')
    return okFrame(rpcId, readPluginDetail(dir))
  })

  // ── T6 共享层(转内置产物;admin 启停,热生效)──
  register(`${USER_PLUGINS_PREFIX}/shared/list`, (rpcId, _args, ctx) => {
    if (approvalDeps === undefined || !approvalDeps.isAdmin(ctx.userId)) return deniedFrame(rpcId, '仅管理员可查看共享插件')
    const items = store.sharedPlugins().map((row) => {
      const state = loader?.stateOf(row.pluginId, 'shared')
      const meta = pluginDisplayMeta(row.dir)
      return {
        ...row,
        mounted: state?.mounted ?? false,
        tools: state?.tools ?? [],
        ...meta,
        ...(state?.presets === undefined ? {} : { presets: state.presets }),
        ...(state?.skills === undefined ? {} : { skills: state.skills }),
        mountError: state?.error,
      }
    })
    return okFrame(rpcId, { items })
  })

  const setSharedEnabled = async (
    rpcId: string, ctx: GuardContextLike, args: Record<string, unknown>, enabled: boolean,
  ): Promise<Response> => {
    if (approvalDeps === undefined || !approvalDeps.isAdmin(ctx.userId)) return deniedFrame(rpcId, '仅管理员可启停共享插件')
    const request = args.request as { pluginId?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    const row = store.sharedPlugins().find(r => r.pluginId === pluginId)
    if (row === undefined) return deniedFrame(rpcId, '共享插件不存在')
    store.setSharedPluginEnabled(pluginId, enabled)
    let mount: InstallOutcome['mount']
    if (loader !== undefined) {
      if (enabled) mount = await loader.mount(pluginId, { dir: row.dir })
      else loader.unmount(pluginId, 'shared')
    }
    deps.audit({ kind: 'access.tenant', account: ctx.account, detail: { action: enabled ? 'shared.enable' : 'shared.disable', pluginId } })
    return okFrame(rpcId, { pluginId, enabled, ...(mount !== undefined ? { mount } : {}) })
  }
  register(`${USER_PLUGINS_PREFIX}/shared/enable`, (rpcId, args, ctx) => setSharedEnabled(rpcId, ctx, args, true))
  register(`${USER_PLUGINS_PREFIX}/shared/disable`, (rpcId, args, ctx) => setSharedEnabled(rpcId, ctx, args, false))

  // ── T7B:转内置(个人发起→审批;admin 直转即时)──
  register(`${USER_PLUGINS_PREFIX}/promote-request`, (rpcId, args, ctx) => {
    if (approvalDeps === undefined) {
      return deniedFrame(rpcId, '审批流未启用,转内置暂不可用(个人插件不受影响)')
    }
    const request = args.request as { pluginId?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    if (store.userPluginOwner(pluginId) !== ctx.userId) return deniedFrame(rpcId, '插件不存在或不属于你')
    const row = store.userPluginsOfOwner(ctx.userId).find(r => r.pluginId === pluginId)
    if (row === undefined || !existsSync(row.dir)) return deniedFrame(rpcId, '插件目录不存在')
    const id = approvalDeps.flow.register('plugin-promote', { pluginId, dir: row.dir, requesterAccount: ctx.account }, ctx.userId)
    if (id === undefined) return deniedFrame(rpcId, '已有同插件待审请求,请等待处理')
    return okFrame(rpcId, { requestId: id, pluginId })
  })

  register(`${USER_PLUGINS_PREFIX}/promote-decide`, async (rpcId, args, ctx) => {
    if (approvalDeps === undefined) return deniedFrame(rpcId, '审批流未启用')
    if (!approvalDeps.isAdmin(ctx.userId)) return deniedFrame(rpcId, '仅管理员可审批')
    const request = args.request as { requestId?: number; approve?: boolean; note?: string } | undefined
    const requestId = typeof request?.requestId === 'number' ? request.requestId : 0
    const approve = request?.approve === true
    const note = typeof request?.note === 'string' ? request.note : ''
    const pending = approvalDeps.flow.listPending().find(a => a.id === requestId)
    if (pending === undefined) return deniedFrame(rpcId, '审批请求不存在或已处理')
    if (!approve) {
      approvalDeps.flow.decide(requestId, ctx.userId, false, note)
      return okFrame(rpcId, { requestId, approved: false })
    }
    const payload = pending.payload as { pluginId?: string; dir?: string }
    const pluginId = typeof payload.pluginId === 'string' ? payload.pluginId : ''
    const dir = typeof payload.dir === 'string' ? payload.dir : ''
    if (pluginId === '' || dir === '' || !existsSync(dir)) return deniedFrame(rpcId, '待审插件目录不存在')
    const exec = await promoteExecute(rpcId, pluginId, dir)
    // 判成败必须看结构化结果,不能看 HTTP 状态:本文件所有帧(含 deniedFrame)
    // 都是 200,旧写法 `exec.status === 200` 恒真 → 拷贝/装载失败也被记成
    // 「审批通过」(2026-11-30 生产事故:approvals=approved 但 promoted=0、
    // shared_plugins 空、共享目录只剩半成品)。失败则保持 pending 供重试。
    if (await frameOk(exec)) approvalDeps.flow.decide(requestId, ctx.userId, true, note)
    return exec
  })

  register(`${USER_PLUGINS_PREFIX}/promote-direct`, (rpcId, args, ctx) => {
    if (approvalDeps === undefined) return deniedFrame(rpcId, '审批流未启用')
    if (!approvalDeps.isAdmin(ctx.userId)) return deniedFrame(rpcId, '仅管理员可直转')
    const request = args.request as { pluginId?: string } | undefined
    const pluginId = typeof request?.pluginId === 'string' ? request.pluginId : ''
    const owner = store.userPluginOwner(pluginId)
    if (owner === undefined) return deniedFrame(rpcId, '插件不存在')
    const row = store.userPluginsOfOwner(owner).find(r => r.pluginId === pluginId)
    if (row === undefined || !existsSync(row.dir)) return deniedFrame(rpcId, '插件目录不存在')
    return promoteExecute(rpcId, pluginId, row.dir)
  })

  // ── T7A:审批队列(admin)/我的请求/站内通知(全员)──
  register('/api/approvals/pending', (rpcId, _args, ctx) => {
    if (approvalDeps === undefined || !approvalDeps.isAdmin(ctx.userId)) return okFrame(rpcId, { items: [] })
    return okFrame(rpcId, { items: approvalDeps.flow.listPending() })
  })
  register('/api/approvals/mine', (rpcId, _args, ctx) => {
    if (approvalDeps === undefined) return okFrame(rpcId, { items: [] })
    return okFrame(rpcId, { items: approvalDeps.flow.listMine(ctx.userId) })
  })
  register('/api/notifications', (rpcId, _args, ctx) => {
    if (approvalDeps === undefined) return okFrame(rpcId, { items: [], unread: 0 })
    return okFrame(rpcId, { items: approvalDeps.flow.notifications(ctx.userId), unread: approvalDeps.flow.unreadCount(ctx.userId) })
  })
  register('/api/notifications/read-all', (rpcId, _args, ctx) => {
    if (approvalDeps !== undefined) approvalDeps.flow.markAllRead(ctx.userId)
    return okFrame(rpcId, { ok: true })
  })
}
