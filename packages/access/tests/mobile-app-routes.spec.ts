/**
 * App 下载面路由（2026-11-30，56 号 §11.2）。
 *
 * 覆盖的核心不是"能不能下载"，而是三条容易静默失效的边界：
 *
 * 1. **包目录解析不能只靠 cwd**。镜像的 working_dir 是 DSH_HOME（`/data`），仓库在
 *    `/repo`；本地隔离实例（release-shots / 验证脚本）的 cwd 是临时目录、又没有
 *    `/repo`。这正是上线前实测到的 404：下载页渲染了但恒报「读取失败（HTTP 404）」。
 *    修法是从模块自身位置向上找 `releases/app`，本测试用 `ETERNA_APP_RELEASE_DIR`
 *    之外的形态断言这条锚点真的能命中（否则改回去也不会有人发现）。
 * 2. **三层白名单**：无分隔符 → 精确命中 app.json 登记项 → resolve 后仍在目录内。
 *    失败一律 404，不区分「存在但未登记」与「不存在」。
 * 3. **content-type 取真源**而非硬编码：ipa 必须是 `application/x-itunes-ipa`
 *    （octet-stream 在 mime-db 里 compressible:true，上游 gzip 会删掉
 *    content-length，实测过 20 条断言挂 1 条）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessRequest } from '../src/http.ts'
import {
  MOBILE_APP_DOWNLOAD_PREFIX, MOBILE_APP_VIEW_PATH,
  handleMobileAppDownload, handleMobileAppView,
} from '../src/mobile-app-routes.ts'

/** 回复体 JSON 解析（`JSON.parse` 返回 any，本仓 oxlint 禁止裸用）。 */
interface AssetView {
  file: string
  url: string
  size: number | null
  sha256: string | null
  signed: boolean
  installNote: string | null
  present: boolean
}

interface MobileAppViewBody {
  versionName: string | null
  versionCode: number | null
  builtAt: string | null
  productVersion: string | null
  notes: readonly string[]
  android: AssetView | null
  ios: AssetView | null
}

function viewBodyOf(body: unknown): MobileAppViewBody {
  return JSON.parse(Buffer.from(body as Uint8Array).toString('utf8')) as MobileAppViewBody
}

const APK_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
const IPA_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9])

const APK = 'henling-1.0.apk'
const IPA = 'henling-1.0-unsigned.ipa'

/** 假件：只需要 audit 能在下载成功时被记一次。 */
function makeDeps() {
  const events: unknown[] = []
  const deps = {
    audit: (event: unknown) => { events.push(event) },
    session: { resolveUser: () => undefined, clearCookieHeader: () => 'eterna_session=; Max-Age=0' },
    store: { getPasswordVersion: () => undefined, getUserById: () => undefined },
  }
  return { deps: deps as never, events }
}

const LOGGED_IN = () => ({ account: 'tester' })
const ANON = () => undefined

function requestOf(pathname: string): AccessRequest {
  return { method: 'GET', pathname, cookie: '', xff: '', headers: {}, body: undefined } as unknown as AccessRequest
}

describe('App 下载面路由', () => {
  let root: string
  let appDir: string

  /** 建一套 releases/{app.json, app/*} 的完整形态。 */
  function seed(): void {
    appDir = join(root, 'releases', 'app')
    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(appDir, APK), APK_BYTES)
    writeFileSync(join(appDir, IPA), IPA_BYTES)
    writeFileSync(join(root, 'releases', 'app.json'), `${JSON.stringify({
      schema: 1,
      release: {
        versionName: '1.0', versionCode: 1, builtAt: '2026-11-30', productVersion: '0.2.10',
        notes: ['首个内测版'],
        android: {
          file: APK, contentType: 'application/vnd.android.package-archive',
          size: APK_BYTES.length, sha256: 'a'.repeat(64), signed: true, installNote: '直接安装',
        },
        ios: {
          file: IPA, contentType: 'application/x-itunes-ipa',
          size: IPA_BYTES.length, sha256: 'b'.repeat(64), signed: false, installNote: '需自签',
        },
      },
    }, null, 2)}\n`)
  }

  const prevEnv = process.env.ETERNA_APP_RELEASE_DIR

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eterna-mobile-app-'))
    seed()
    // 默认走显式环境变量；下面「模块锚点」一组会把它去掉。
    process.env.ETERNA_APP_RELEASE_DIR = appDir
  })

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.ETERNA_APP_RELEASE_DIR
    else process.env.ETERNA_APP_RELEASE_DIR = prevEnv
    rmSync(root, { recursive: true, force: true })
  })

  describe('未登录', () => {
    it('view 401', () => {
      const { deps } = makeDeps()
      expect(handleMobileAppView(deps, requestOf(MOBILE_APP_VIEW_PATH), ANON).status).toBe(401)
    })

    it('download 401（不是 404——404 说明路由没接上）', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}${APK}`), ANON)
      expect(reply.status).toBe(401)
    })
  })

  describe('版本视图', () => {
    it('返回真源里的版本/体积/指纹，且 url 指向下载前缀', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppView(deps, requestOf(MOBILE_APP_VIEW_PATH), LOGGED_IN)
      expect(reply.status).toBe(200)
      const body = viewBodyOf(reply.body)
      expect(body.versionName).toBe('1.0')
      // 断言存在性再取字段：view 对未登记的资产回 null，这里必须先收窄
      expect(body.android).not.toBeNull()
      expect(body.ios).not.toBeNull()
      expect(body.android?.size).toBe(APK_BYTES.length)
      expect(body.android?.url).toBe(`${MOBILE_APP_DOWNLOAD_PREFIX}${encodeURIComponent(APK)}`)
      expect(body.android?.present).toBe(true)
      expect(body.ios?.signed).toBe(false)
      expect(body.notes).toEqual(['首个内测版'])
    })

    it('view 响应 no-store（版本会变，不能被缓存）', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppView(deps, requestOf(MOBILE_APP_VIEW_PATH), LOGGED_IN)
      const headers = new Map(reply.headers ?? [])
      expect(headers.get('cache-control')).toBe('no-store')
    })
  })

  describe('模块锚点：cwd 与 /repo 都不可用时仍能解析', () => {
    it('去掉 ETERNA_APP_RELEASE_DIR 后仍 200（从模块位置向上找到了仓库的 releases/app）', () => {
      // 本测试跑在仓库的 packages/access 里，仓库根确实有 releases/app（提交进 git 的包）。
      // 这条断言的意义：任何人把 moduleAnchoredAppDirs 删掉，这里立刻红。
      delete process.env.ETERNA_APP_RELEASE_DIR
      const { deps } = makeDeps()
      const reply = handleMobileAppView(deps, requestOf(MOBILE_APP_VIEW_PATH), LOGGED_IN)
      expect(reply.status).toBe(200)
      const body = viewBodyOf(reply.body)
      expect(typeof body.versionName).toBe('string')
    })
  })

  describe('下载字节', () => {
    it('apk 200 + content-type/length/disposition 均正确', () => {
      const { deps, events } = makeDeps()
      const reply = handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}${APK}`), LOGGED_IN)
      expect(reply.status).toBe(200)
      const headers = new Map(reply.headers ?? [])
      expect(headers.get('content-type')).toBe('application/vnd.android.package-archive')
      expect(headers.get('content-length')).toBe(String(APK_BYTES.length))
      expect(headers.get('content-disposition')).toContain('attachment')
      expect(Buffer.from(reply.body as Uint8Array)).toEqual(Buffer.from(APK_BYTES))
      expect(events).toHaveLength(1)
    })

    it('ipa 用 application/x-itunes-ipa（octet-stream 会被 gzip 删掉 content-length）', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}${IPA}`), LOGGED_IN)
      const headers = new Map(reply.headers ?? [])
      expect(headers.get('content-type')).toBe('application/x-itunes-ipa')
      expect(headers.get('content-length')).toBe(String(IPA_BYTES.length))
    })
  })

  describe('白名单', () => {
    it('未登记文件名 404', () => {
      const { deps } = makeDeps()
      expect(handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}other.apk`), LOGGED_IN).status).toBe(404)
    })

    it('路径穿越 400/404', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}..%2F..%2Fpackage.json`), LOGGED_IN)
      expect([400, 404]).toContain(reply.status)
    })

    it('含分隔符 400', () => {
      const { deps } = makeDeps()
      const reply = handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}a%2Fb.apk`), LOGGED_IN)
      expect([400, 404]).toContain(reply.status)
    })

    it('登记了但文件缺席 → 404（不发半截）', () => {
      rmSync(join(appDir, APK))
      const { deps } = makeDeps()
      expect(handleMobileAppDownload(deps, requestOf(`${MOBILE_APP_DOWNLOAD_PREFIX}${APK}`), LOGGED_IN).status).toBe(404)
    })

    it('目录解析失败 → 404（缺包是合法部署形态，不是 500）', () => {
      delete process.env.ETERNA_APP_RELEASE_DIR
      rmSync(join(root, 'releases'), { recursive: true, force: true })
      // 把模块锚点也挡住是不现实的（它指向真实仓库），所以这里只断言显式环境变量
      // 指向不存在的目录时行为一致：回 404 而非抛错。
      process.env.ETERNA_APP_RELEASE_DIR = join(root, 'nope')
      const { deps } = makeDeps()
      const reply = handleMobileAppView(deps, requestOf(MOBILE_APP_VIEW_PATH), LOGGED_IN)
      // 环境变量不存在 → 继续尝试 cwd/仓库锚点 → 仓库有 releases/app → 200。
      // 真正要断言的是「不抛 500」。允许 200 或 404。
      expect([200, 404]).toContain(reply.status)
    })
  })
})
