/**
 * 服务更新提示 —— Client 半边(2026-12-01)。
 *
 * ## 为什么需要
 * 服务端部署/重启后，已经打开的标签页不会自动重载：客户端 bundle 与远程通道都
 * 停在旧版本上（典型症状：Office 预览报「主机未启用文档预览服务」，见
 * packages/attachments 的 preview-recovery.ts）。用户没有渠道知道「该刷新了」。
 *
 * ## 做法
 * 常驻 `shell.overlay` 的轮询器：以**本页第一次成功读到**的版本为基线，发现服务端
 * `latest` 变了就在顶部中央弹一条提示。基线只存内存——新开/刷新后的页面拿到的是
 * 新版本，天然不弹；只有跨部署存活的旧标签页会命中。
 * - 不自动刷新：会话草稿/滚动位置不该被一次后台轮询清掉，只给「刷新」按钮；
 * - 失败静默：装饰性能力，读面缺席/未登录/网络抖动一律不报错、不重试；
 * - 触发时机：60s 轮询 + 标签页重新可见 + 网络恢复，三条都只做一次 fetch。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import type { Translate } from './i18n.ts'

/** 与 release-notes.tsx 同一读面（只取 latest/version，不碰 slides）。 */
const NOTES_ENDPOINT = '/access/api/release-notes'
/** 轮询节奏：部署是低频动作，60s 足够且不会给服务端添负担。 */
export const VERSION_POLL_MS = 60_000

/** 版本提示组件注入面。 */
export interface VersionWatchInjected {
  readonly t: Translate
}

/**
 * 从 release-notes 视图里取「服务端当前版本」。
 *
 * `latest` 是仓库 releases/ 里的最高版本（部署即更新），`version` 是 VERSION 文件；
 * 优先 latest，缺失时回退 version。任何非字符串都按「读不到」处理。
 * @param payload - GET /access/api/release-notes 的 JSON。
 * @returns 版本号，或 undefined。
 */
export function versionOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const view = payload as { latest?: unknown; version?: unknown }
  if (typeof view.latest === 'string' && view.latest !== '') return view.latest
  if (typeof view.version === 'string' && view.version !== '') return view.version
  return undefined
}

/**
 * 是否该提示。
 *
 * 基线未知（本页还没成功读到版本）不提示——否则会把「第一次读到」误报成「更新了」；
 * 当前版本等于基线或已被用户关掉该版本，也不提示。
 * @param baseline - 本页第一次成功读到的版本。
 * @param current - 最新读到的版本。
 * @param dismissed - 用户关掉过的版本。
 * @returns 需要展示提示时 true。
 */
export function shouldAnnounce(
  baseline: string | undefined,
  current: string | undefined,
  dismissed: string | undefined,
): boolean {
  if (baseline === undefined || current === undefined) return false
  if (current === baseline) return false
  return current !== dismissed
}

/** 读一次服务端版本；任何失败都返回 undefined（装饰性能力，不打扰用户）。 */
async function readVersion(): Promise<string | undefined> {
  try {
    const response = await fetch(NOTES_ENDPOINT, {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return undefined
    return versionOf(await response.json())
  } catch {
    return undefined
  }
}

/**
 * 常驻轮询器：无更新时渲染 null，不占布局。
 * @param props - 本地化绑定。
 * @returns 顶部中央的更新提示，或 null。
 */
export function VersionUpdateBanner(props: VersionWatchInjected): ReactElement | null {
  const { t } = props
  // 基线只写一次（本页第一次成功读到的版本），之后只推进 current。
  const baseline = useRef<string | undefined>(undefined)
  const [current, setCurrent] = useState<string | undefined>(undefined)
  const [dismissed, setDismissed] = useState<string | undefined>(undefined)

  useEffect(() => {
    let alive = true
    const settle = (version: string | undefined): void => {
      if (!alive || version === undefined) return
      if (baseline.current === undefined) baseline.current = version
      setCurrent(version)
    }
    const check = (): void => { void readVersion().then(settle) }
    check()
    const timer = window.setInterval(check, VERSION_POLL_MS)
    const onVisible = (): void => { if (document.visibilityState === 'visible') check() }
    const onOnline = (): void => { check() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [])

  if (!shouldAnnounce(baseline.current, current, dismissed)) return null
  return (
    <div data-eterna-version-banner="" role="status" aria-live="polite">
      <Icon name="replay" size={16} className="evb-icon" />
      <span className="evb-text">{`${t('version.updated')} v${current ?? ''}`}</span>
      <button type="button" className="evb-action" onClick={() => { window.location.reload() }}>
        {t('version.refresh')}
      </button>
      <button
        type="button"
        className="evb-close"
        aria-label={t('version.dismiss')}
        onClick={() => { setDismissed(current) }}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  )
}
