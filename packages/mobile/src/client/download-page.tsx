/**
 * 「移动端 App」下载页（56 号 §11.2）。
 *
 * 数据面走同源 `fetch /access/api/mobile-app/view`（登录 cookie 自带），
 * 不依赖 connection RPC——与 board / presence 同款，最简单也最少依赖。
 *
 * 页面根自带滚动容器：宿主 main 槽的 `.centerCol` 是 `overflow:hidden`，不代滚
 * （2026-11-29 技能市场报障的教训）。五条与 access 的 `.ea-page` 同构。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'

const VIEW_URL = '/access/api/mobile-app/view'

export interface AppAssetView {
  readonly file: string
  readonly url: string
  readonly size: number | null
  readonly sha256: string | null
  readonly signed: boolean
  readonly installNote: string | null
  readonly present: boolean
}

export interface AppReleaseView {
  readonly versionName: string | null
  readonly versionCode: number | null
  readonly builtAt: string | null
  readonly productVersion: string | null
  readonly notes: readonly string[]
  readonly android: AppAssetView | null
  readonly ios: AppAssetView | null
}

type LoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly view: AppReleaseView }
  | { readonly kind: 'error'; readonly message: string }

/** 字节数转人话（页面只需要一个量级判断）。 */
function formatSize(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 指纹只显示前 12 位：够核对，不会把一行撑爆。完整值放 title 里供复制前查看。 */
function shortHash(sha: string | null): string {
  if (sha === null || sha.length < 12) return '—'
  return sha.slice(0, 12)
}

export function DownloadPage(): JSX.Element {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [iosHelpOpen, setIosHelpOpen] = useState(false)
  const alive = useRef(true)

  const load = useCallback((): void => {
    void (async (): Promise<void> => {
      try {
        const response = await fetch(VIEW_URL, { credentials: 'same-origin' })
        if (!response.ok) {
          if (alive.current) setState({ kind: 'error', message: response.status === 401 ? '登录后可见' : `读取失败（HTTP ${response.status}）` })
          return
        }
        const view = await response.json() as AppReleaseView
        if (alive.current) setState({ kind: 'ready', view })
      } catch (error) {
        if (alive.current) setState({ kind: 'error', message: `网络错误：${error instanceof Error ? error.message : String(error)}` })
      }
    })()
  }, [])

  useEffect(() => {
    alive.current = true
    load()
    return () => { alive.current = false }
  }, [load])

  return (
    <div className="et-m-page" data-eterna-mobile-app-page>
      <header className="et-m-page-head">
        <h1 className="et-m-page-title">移动端 App</h1>
        <p className="et-m-page-desc">
          装到手机上远程使用恒灵。App 加载的是同一套产品界面，功能与网页版一致；
          服务端升级后无需重装 App。
        </p>
      </header>

      {state.kind === 'loading' && <p className="et-m-hint">正在读取版本信息…</p>}
      {state.kind === 'error' && <p className="et-m-hint et-m-hint-error">{state.message}</p>}
      {state.kind === 'ready' && (
        <>
          <section className="et-m-verbar" aria-label="版本信息">
            <span className="et-m-ver">恒灵 {state.view.versionName ?? '—'}</span>
            {state.view.versionCode !== null && <span className="et-m-meta">构建 {state.view.versionCode}</span>}
            {state.view.builtAt !== null && <span className="et-m-meta">{state.view.builtAt}</span>}
            {state.view.productVersion !== null && <span className="et-m-meta">适配产品 {state.view.productVersion}</span>}
          </section>

          <div className="et-m-cards">
            <PlatformCard
              platform="android"
              title="Android"
              asset={state.view.android}
              emptyHint="尚未构建 Android 安装包。"
            />
            <PlatformCard
              platform="ios"
              title="iOS"
              asset={state.view.ios}
              emptyHint="尚未构建 iOS 安装包。"
              extra={state.view.ios !== null && !state.view.ios.signed
                ? (
                  <div className="et-m-ios-note">
                    <button
                      type="button"
                      className="et-m-disclosure"
                      aria-expanded={iosHelpOpen}
                      onClick={() => { setIosHelpOpen(v => !v) }}
                    >
                      {iosHelpOpen ? '收起' : '怎么安装未签名的 iOS 包？'}
                    </button>
                    {iosHelpOpen && (
                      <ol className="et-m-steps">
                        <li>在电脑上装 <strong>Sideloadly</strong>（Windows / macOS 都有）。</li>
                        <li>把 iPhone 用数据线连到电脑，打开 Sideloadly，拖入刚下载的 <code>.ipa</code>。</li>
                        <li>填你的 Apple ID（免费账号即可），点 Start，等它把包装到手机。</li>
                        <li>手机「设置 → 通用 → VPN 与设备管理」里信任你的开发者证书。</li>
                        <li>7 天后失效，重连电脑再点一次 Start 即可续期。</li>
                      </ol>
                    )}
                  </div>
                )
                : null}
            />
          </div>

          {state.view.notes.length > 0 && (
            <section className="et-m-notes" aria-label="更新日志">
              <h2 className="et-m-notes-title">本次更新</h2>
              <ul className="et-m-notes-list">
                {state.view.notes.map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}

function PlatformCard(props: {
  readonly platform: 'android' | 'ios'
  readonly title: string
  readonly asset: AppAssetView | null
  readonly emptyHint: string
  readonly extra?: JSX.Element | null
}): JSX.Element {
  const { platform, title, asset, emptyHint, extra } = props
  const signedBadge = asset === null
    ? null
    : asset.signed
      ? <span className="et-m-badge et-m-badge-ok">已签名</span>
      : <span className="et-m-badge et-m-badge-warn">未签名</span>

  return (
    <article className="et-m-card" data-platform={platform}>
      <header className="et-m-card-head">
        <h2 className="et-m-card-title">{title}</h2>
        {signedBadge}
      </header>

      {asset === null || !asset.present
        ? <p className="et-m-hint">{asset === null ? emptyHint : '包体缺失，请联系管理员。'}</p>
        : (
          <>
            <dl className="et-m-facts">
              <div><dt>体积</dt><dd>{formatSize(asset.size)}</dd></div>
              <div>
                <dt>校验</dt>
                <dd title={asset.sha256 ?? undefined}>
                  <code>{shortHash(asset.sha256)}</code>
                  <span className="et-m-meta">（SHA-256 前 12 位）</span>
                </dd>
              </div>
            </dl>

            <a className="et-m-download" href={asset.url} download={asset.file}>
              下载安装包
            </a>

            {asset.installNote !== null && <p className="et-m-install-note">{asset.installNote}</p>}
            {extra}
          </>
        )}
    </article>
  )
}
