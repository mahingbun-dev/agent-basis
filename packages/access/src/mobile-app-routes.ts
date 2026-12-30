/**
 * App 安装包下载端点(铁律 T2:HTTP 面只在 access 登记)。
 *
 * ## 为什么在 access 而不是 packages/mobile
 * 路由面独占 access 是铁律:插件自注册 `webServer.register` 会被
 * `packctl tenant-scan` 判违规(`tenant/route-escapes-gate`)。`packages/mobile`
 * 只做 UI,数据面在这里。
 *
 * ## 为什么不是 `/api/*`
 * `/api` 前缀由 client-connection 注册,先过 `connection.admit`,且守卫只接管
 * POST 精确路由。下载要的是 GET + 登录 cookie 判定,放 `/access/api/*`
 * (webServer prefix handler)才是正位——`requireUser` 自己做,与 release-notes
 * 的资产路由同款。
 *
 * ## 为什么要严格白名单
 * 文件名来自 URL。即便做了 `resolve()` 边界检查,直接拼路径仍有符号链接与
 * 编码归一化的边角。这里改成**只认 app.json 里登记过的文件名**:请求必须
 * 精确等于 `android.file` 或 `ios.file`,文件名里不许有分隔符,解析后再断言
 * 落在 `releases/app/` 内。三层都过才发字节。
 *
 * ## content-type 不是随手挑的
 * `application/vnd.android.package-archive` 是 `compressible: false`
 * (mime-db 实测),所以上游 webserver 的 gzip 中间件不会压它——3.2MB 的包不会
 * 在传输时白烧 CPU，我设的 content-length 也不会被中间件删掉。
 * 反例:`application/octet-stream` 在 mime-db 里 `compressible: true`,会被压。
 * ipa 用 octet-stream 是因为它本来已是 zip,再压收益极小但会被压;这里保持
 * 与 app.json 登记的 contentType 一致,由发布脚本决定。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AccessDeps } from './routes.ts'
import type { AccessReply, AccessRequest } from './http.ts'
import { clientIp, errorReply, jsonResponse } from './http.ts'
import { unauthorizedReply } from './account-http.ts'

/** 端点前缀(唯一事实源;routes.ts 的分发与客户端都从这里取)。 */
export const MOBILE_APP_VIEW_PATH = '/access/api/mobile-app/view'
export const MOBILE_APP_DOWNLOAD_PREFIX = '/access/api/mobile-app/download/'

export type MobileAppReply = AccessReply

interface AssetEntry {
  readonly file: string | null
  readonly contentType?: string
  readonly size?: number | null
  readonly sha256?: string | null
  readonly signed?: boolean
  readonly installNote?: string
}

interface ReleaseManifest {
  readonly schema?: number
  readonly release?: {
    readonly versionName?: string
    readonly versionCode?: number
    readonly builtAt?: string
    readonly productVersion?: string
    readonly notes?: readonly string[]
    readonly android?: AssetEntry
    readonly ios?: AssetEntry
  }
}

/**
 * 包目录的解析。镜像里整仓在 `/repo`(Dockerfile `COPY --from=build /repo /repo`),
 * 但 `working_dir` 是 DSH_HOME,所以不能靠 cwd。顺序:
 *   1. `ETERNA_APP_RELEASE_DIR`(测试与特殊部署可覆盖)
 *   2. `<cwd>/releases/app`(本地开发:仓库根就是 cwd)
 *   3. `/repo/releases/app`(容器)
 *   4. 从本模块位置向上找 `releases/app`——本地隔离实例(release-shots / 验证脚本)
 *      的 cwd 是临时 DSH_HOME、又没有 `/repo`,前三条全落空,下载页就报 404。
 *      模块自身永远在仓库树里(远端起: cwd=/data、代码在 /repo;本地起:
 *      cwd=tmp、代码在仓库),顺着它找是唯一不依赖部署形态的锚点。
 * 都找不到返回 undefined —— 端点回 404 而不是 500(缺包是合法的部署形态)。
 */
function resolveAppDir(): string | undefined {
  const candidates = [
    process.env.ETERNA_APP_RELEASE_DIR,
    join(process.cwd(), 'releases', 'app'),
    '/repo/releases/app',
    ...moduleAnchoredAppDirs(),
  ].filter((v): v is string => typeof v === 'string' && v !== '')
  for (const dir of candidates) {
    if (existsSync(dir)) return resolve(dir)
  }
  return undefined
}

/**
 * 从本文件位置向上最多找 8 层,收集所有 `releases/app`。
 * `packages/access/src/mobile-app-routes.ts` → `packages/access` → `packages` → 仓库根,
 * 所以仓库根的 `<root>/releases/app` 一定在其中(源码直跑与打包副本都成立)。
 */
function moduleAnchoredAppDirs(): string[] {
  const found: string[] = []
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = join(dir, 'releases', 'app')
      if (existsSync(candidate)) found.push(candidate)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // import.meta.url 不可用(极端打包形态)→ 闭嘴,交给其它候选。
  }
  return found
}

function resolveManifestPath(appDir: string): string | undefined {
  // app.json 与 app/ 同级(releases/app.json / releases/app/)
  const candidate = resolve(appDir, '..', 'app.json')
  return existsSync(candidate) ? candidate : undefined
}

function readManifest(appDir: string): ReleaseManifest | undefined {
  const file = resolveManifestPath(appDir)
  if (file === undefined) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ReleaseManifest
  } catch {
    return undefined
  }
}

/** 登录态解析器（由 routes.ts 注入其私有 currentUser，避免复制密码版本校验逻辑）。 */
export type ResolveUser = (deps: AccessDeps, req: AccessRequest) => { readonly account: string } | undefined

/**
 * 版本视图(登录即可读)。不放租户数据——安装包对所有账号是一样的公开产物,
 * 这里要求登录只是为了「内部交付」,不是为了按账号差异化。
 */
export function handleMobileAppView(deps: AccessDeps, req: AccessRequest, resolveUser: ResolveUser): AccessReply {
  const user = resolveUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const appDir = resolveAppDir()
  if (appDir === undefined) return errorReply(404, '安装包目录不存在')
  const manifest = readManifest(appDir)
  if (manifest?.release === undefined) return errorReply(404, '未登记 App 版本')

  const release = manifest.release
  const view = (entry: AssetEntry | undefined) => {
    if (entry?.file == null) return null
    const file = resolve(appDir, entry.file)
    // 登记了但文件缺席(例如仓库里被清掉)→ 明确标出,避免页面给一个必然 404 的链接
    const present = existsSync(file) && file.startsWith(appDir + sep)
    return {
      file: entry.file,
      url: `${MOBILE_APP_DOWNLOAD_PREFIX}${encodeURIComponent(entry.file)}`,
      size: entry.size ?? (present ? statSync(file).size : null),
      sha256: entry.sha256 ?? null,
      signed: entry.signed === true,
      installNote: entry.installNote ?? null,
      present,
    }
  }

  return jsonResponse(200, {
    versionName: release.versionName ?? null,
    versionCode: release.versionCode ?? null,
    builtAt: release.builtAt ?? null,
    productVersion: release.productVersion ?? null,
    notes: release.notes ?? [],
    android: view(release.android),
    ios: view(release.ios),
  }, [['cache-control', 'no-store']])
}

/**
 * 字节流下载。三层白名单(缺一不发):
 *   ① 文件名里不含分隔符 → ② 精确等于 app.json 登记项 → ③ resolve 后仍在目录内。
 * 失败一律 404(不泄漏「文件存在但你没权限」这类信息;产物本身对所有登录用户一致)。
 */
export function handleMobileAppDownload(
  deps: AccessDeps,
  req: AccessRequest,
  resolveUser: ResolveUser,
): MobileAppReply {
  const user = resolveUser(deps, req)
  if (user === undefined) return unauthorizedReply(deps, req)
  const appDir = resolveAppDir()
  if (appDir === undefined) return errorReply(404, 'not found')
  const manifest = readManifest(appDir)
  const release = manifest?.release
  if (release === undefined) return errorReply(404, 'not found')

  const raw = req.pathname.slice(MOBILE_APP_DOWNLOAD_PREFIX.length)
  if (raw === '') return errorReply(404, 'not found')
  let name: string
  try {
    name = decodeURIComponent(raw)
  } catch {
    return errorReply(400, '路径不合法')
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return errorReply(400, '路径不合法')

  // ② 只认登记项
  const candidates = [release.android, release.ios]
  const entry = candidates.find(item => item !== undefined && item.file === name)
  if (entry === undefined) return errorReply(404, 'not found')

  // ③ 边界复核(防符号链接/编码归一化把路径带出目录)
  const file = resolve(appDir, name)
  if (!file.startsWith(appDir + sep)) return errorReply(404, 'not found')
  if (!existsSync(file)) return errorReply(404, 'not found')
  const stat = statSync(file)
  if (!stat.isFile()) return errorReply(404, 'not found')

  const contentType = entry.contentType ?? 'application/octet-stream'
  deps.audit({
    kind: 'access.mobile-app.download',
    account: user.account,
    ip: clientIp(req.xff),
    detail: { file: name, bytes: stat.size },
  })

  // 整包读进内存:与 release-notes 资产同款先例(那里上限 8MB)。3.2MB 的安装包
  // 一次读取无问题,换来的是不必改 createNodeHandler 的响应写入路径(它只认
  // AccessReply.body)。若将来包体大到需要流式,再在那里加 stream 分支。
  let bytes: Uint8Array
  try {
    bytes = readFileSync(file)
  } catch {
    return errorReply(500, '读取安装包失败')
  }

  return {
    status: 200,
    headers: [
      ['content-type', contentType],
      ['content-length', String(bytes.byteLength)],
      // 版本化文件名 = 内容不可变,可长缓存;换版就是换文件名。
      ['cache-control', 'public, max-age=31536000, immutable'],
      ['content-disposition', `attachment; filename="${name}"`],
      ['x-content-type-options', 'nosniff'],
    ],
    body: bytes,
  }
}
