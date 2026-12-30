/**
 * 设置弹窗分区(React):账号(资料合并保存+密码独立)/用户管理/插件启停。
 * 官方语义令牌渲染,弹窗内与产品风格天然统一。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '@eterna/ui/icons'
import { api, cleanupIssueReason, fileToAvatarDataUrl, type CompanionView, type DeleteUserResult, type Me, type UserRowView } from './api.ts'
import { ArmedDelete, DeleteButton, TwoClickButton } from './confirm-button.tsx'
import { relayBaseFromGuideUrl } from './link-opening.ts'
import type { UserRole } from '../store.ts'
import type { Translate } from './i18n.ts'

function Avatar(props: { url: string | null; nickname: string; size?: number }): React.JSX.Element {
  const size = props.size ?? 40
  if (props.url !== null) {
    return <span className="ea-avatar" style={{ width: size, height: size }}><img src={props.url} alt="" /></span>
  }
  return <span className="ea-avatar" style={{ width: size, height: size }}>{props.nickname.slice(0, 1) || '?'}</span>
}

/** 密码输入(右缘可见性切换,与登录页同交互;MCP 分区复用为 write-only 密钥输入)。 */
export function PasswordInput(props: {
  readonly id: string
  readonly value: string
  readonly placeholder?: string
  readonly autoComplete?: string
  /** 无可见 label 的场景(行内 header 密钥)提供可访问名。 */
  readonly ariaLabel?: string
  readonly onChange: (value: string) => void
  readonly t: Translate
}): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  return <div style={{ position: 'relative', display: 'block' }}>
    <input id={props.id} className='ea-input' type={visible ? 'text' : 'password'}
      autoComplete={props.autoComplete} placeholder={props.placeholder} value={props.value}
      aria-label={props.ariaLabel}
      onChange={event => { props.onChange(event.target.value) }} style={{ paddingRight: 46 }} />
    <button type="button" aria-label={props.t('account.passwordToggle')} title={props.t('account.passwordToggleTitle')}
      onClick={() => { setVisible(v => !v) }}
      style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', width: 36, height: 36,
        margin: 0, minWidth: 0, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        background: 'none', border: 0, borderRadius: 'var(--et-radius-xs)', color: 'var(--et-muted, currentColor)', cursor: 'pointer' }}>
      <Icon name={visible ? 'eye-off' : 'eye'} size={18} />
    </button>
  </div>
}

/** 一键复制文本（clipboard API 优先，execCommand 兜底）；返回复制动作与是否成功反馈。 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

/** 本机默认设备名（添加设备时的预填值；只用 UA，不采集任何机器指纹）。 */
function localDeviceName(): string {
  const ua = navigator.userAgent
  const platform =
    /Windows/u.test(ua) ? 'Windows'
      : /Macintosh|Mac OS X/u.test(ua) ? 'macOS'
        : /CrOS/u.test(ua) ? 'ChromeOS'
          : /Android/u.test(ua) ? 'Android'
            : /iPad|iPhone|iPod/u.test(ua) ? 'iOS'
              : /Linux/u.test(ua) ? 'Linux'
                : '浏览器'
  return `${platform}（这台电脑）`
}

/** 在线状态轮询间隔（设置分区挂载期间）。 */
const COMPANION_PROBE_MS = 15_000

interface CompanionDeviceRow {
  readonly id: string
  readonly name: string
  readonly token: string
  readonly createdAt: string
  readonly selected: boolean
}

/**
 * 浏览器执行面卡（2026-12-02 每设备令牌）：一台电脑一条令牌——同账号多台电脑
 * 各自接入、互不抢座；工具按「当前执行设备」严格路由（选定设备离线即报错，
 * 不自动回退，避免任务莫名其妙跑到另一台电脑上）。
 */
export function CompanionCard(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [view, setView] = useState<CompanionView | null>(null)
  const [online, setOnline] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>({ ok: true, text: '' })

  const reload = useCallback(async (): Promise<void> => {
    const next = await api.companion()
    setView(next)
  }, [])

  useEffect(() => {
    void reload().catch((error: unknown) => {
      setMsg({ ok: false, text: error instanceof Error ? error.message : t('companion.readFailed') })
    })
  }, [reload])

  // 在线状态：逐设备用 /api/status?token= 探测（relay 的 tokenConnected 语义，
  // CORS 已开）。卸载即停；失败静默（探测失败不等于离线之外的信息）。
  useEffect(() => {
    if (view === null || view.devices.length === 0) return
    const relayBase = relayBaseFromGuideUrl(view.guideUrl)
    if (relayBase === '' || relayBase === view.guideUrl) return
    let cancelled = false
    const probe = async (): Promise<void> => {
      const entries = await Promise.all(view.devices.map(async (device) => {
        try {
          const res = await fetch(`${relayBase}/api/status?token=${encodeURIComponent(device.token)}`, { credentials: 'omit' })
          const body = await res.json() as { tokenConnected?: boolean }
          return [device.id, body.tokenConnected === true] as const
        } catch {
          return [device.id, false] as const
        }
      }))
      if (!cancelled) setOnline(Object.fromEntries(entries))
    }
    void probe()
    const timer = window.setInterval(() => { void probe() }, COMPANION_PROBE_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [view])

  const run = async (action: () => Promise<void>, okText: string, failText: string): Promise<void> => {
    setBusy(true)
    try {
      await action()
      setMsg({ ok: true, text: okText })
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : failText })
    } finally {
      setBusy(false)
    }
  }

  const addDevice = (): Promise<void> => run(async () => {
    await api.addCompanionDevice(localDeviceName())
    await reload()
  }, t('companion.added'), t('companion.addFailed'))

  const selectDevice = (deviceId: string): void => {
    void run(async () => {
      await api.selectCompanionDevice(deviceId)
      await reload()
    }, t('companion.selectedOk'), t('companion.selectFailed'))
  }

  const removeDevice = (deviceId: string): void => {
    void run(async () => {
      await api.removeCompanionDevice(deviceId)
      await reload()
    }, t('companion.removed'), t('companion.removeFailed'))
  }

  const rotateDevice = (deviceId: string): void => {
    void run(async () => {
      await api.rotateCompanionDevice(deviceId)
      await reload()
    }, t('companion.rotated'), t('companion.rotateFailed'))
  }

  const copy = async (device: CompanionDeviceRow): Promise<void> => {
    const ok = await copyText(device.token)
    if (!ok) return
    setCopiedId(device.id)
    window.setTimeout(() => { setCopiedId(prev => (prev === device.id ? null : prev)) }, 2000)
  }

  const devices = view?.devices ?? []

  return <div className="ea-card ea-card-wide">
    <h3 style={{ margin: '0 0 12px' }}>{t('companion.title')}</h3>
    <p className="ea-hint" style={{ margin: '0 0 8px' }}>{t('companion.desc')}</p>
    {view === null
      ? <p className="ea-hint">{t('companion.loading')}</p>
      : <>
          {devices.length === 0
            ? <p className="ea-hint">{t('companion.empty')}</p>
            : <ul className="ea-list" style={{ margin: '4px 0 0', padding: 0, listStyle: 'none' }}>
                {devices.map(device => <li key={device.id} className="ea-row" style={{ gap: 10 }}>
                  <span
                    aria-hidden="true"
                    title={online[device.id] === true ? t('companion.online') : t('companion.offline')}
                    style={{
                      flex: 'none', width: 8, height: 8, borderRadius: 'var(--et-radius-pill)',
                      background: online[device.id] === true ? 'var(--et-success)' : 'var(--et-border)',
                    }}
                  />
                  <span className="ea-row-title">
                    {device.name}
                    {device.selected && <span className="ea-row-meta" style={{ marginLeft: 8 }}>{t('companion.executing')}</span>}
                  </span>
                  <span className="ea-row-meta">
                    {online[device.id] === true ? t('companion.online') : t('companion.offline')}
                  </span>
                  <span className="ea-row-actions">
                    <button type="button" className="ea-btn ghost" style={{ height: 36, minHeight: 36, padding: '0 10px' }}
                      onClick={() => { void copy(device) }}>
                      {copiedId === device.id ? t('companion.copied') : t('companion.copy')}
                    </button>
                    {!device.selected && <button type="button" className="ea-btn ghost" style={{ height: 36, minHeight: 36, padding: '0 10px' }}
                      disabled={busy} onClick={() => { selectDevice(device.id) }}>
                      {t('companion.setExecuting')}
                    </button>}
                    <TwoClickButton
                      label={t('companion.rotate')}
                      confirmLabel={t('companion.rotateConfirm')}
                      className="ea-btn ghost"
                      armedClassName="ea-btn ea-btn-danger"
                      disabled={busy}
                      ariaLabel={t('companion.rotateAria')}
                      onConfirm={() => { rotateDevice(device.id) }}
                    />
                    <ArmedDelete
                      busy={busy}
                      label={t('companion.remove')}
                      confirmLabel={t('companion.removeConfirm')}
                      onConfirm={() => { removeDevice(device.id) }}
                    />
                  </span>
                </li>)}
              </ul>}
          <div className="ea-row between" style={{ marginTop: 14 }}>
            <button type="button" className="ea-btn" disabled={busy} onClick={() => { void addDevice() }}>
              {t('companion.add')}
            </button>
            <a href={view.guideUrl} target="_blank" rel="noopener noreferrer" style={{
              fontSize: 'var(--et-text-caption)', color: 'var(--et-accent)', textDecoration: 'none',
              // 行内链接默认只有文字高(22px),触屏上够不到 44。加高自身而非加伪元素:
              // 链接内就是文本,伪元素会盖住可点文字。加高不改变横向布局。
              display: 'inline-flex', alignItems: 'center', minHeight: 44,
            }}>{t('companion.guide')}</a>
          </div>
        </>}
    <p className={msg.ok ? 'ea-ok' : 'ea-err'}>{msg.text}</p>
  </div>
}

/** 账号分区:资料卡(合并保存,脏检查)+密码卡(独立,确认输入)+浏览器执行面卡。 */
export function AccountSection(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [me, setMe] = useState<Me | null>(null)
  const [nick, setNick] = useState('')
  const [savedNick, setSavedNick] = useState('')
  const [pendingAvatar, setPendingAvatar] = useState<'RESET' | string | null>(null)
  const [avatarBust, setAvatarBust] = useState(0)
  const [profileMsg, setProfileMsg] = useState<{ ok: boolean; text: string }>({ ok: true, text: '' })
  const [oldPw, setOldPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [newPw2, setNewPw2] = useState('')
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string }>({ ok: true, text: '' })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.me().then((value) => {
      setMe(value)
      const stored = sessionStorage.getItem(`eterna.account.nick.${value.id}`)
      setNick(stored ?? value.nickname)
      setSavedNick(value.nickname)
    }).catch(() => {})
  }, [])

  const dirty = (nick !== savedNick && nick.trim() !== '') || pendingAvatar !== null
  const hint = !dirty
    ? t('account.unchanged')
    : pendingAvatar !== null && nick !== savedNick ? t('account.willUpdateBoth') : pendingAvatar !== null ? t('account.willUpdateAvatar') : t('account.willUpdateNick')
  const avatarUrl = pendingAvatar !== null && pendingAvatar !== 'RESET'
    ? pendingAvatar
    : me?.avatarUrl !== undefined && me.avatarUrl !== null ? `${me.avatarUrl}?v=${avatarBust}` : null

  const saveProfile = useCallback(() => {
    setBusy(true)
    setProfileMsg({ ok: true, text: '' })
    const jobs: Array<Promise<unknown>> = []
    if (nick !== savedNick && nick.trim() !== '') jobs.push(api.setNickname(nick))
    if (pendingAvatar === 'RESET') jobs.push(api.resetAvatar())
    else if (pendingAvatar !== null) jobs.push(api.setAvatar(pendingAvatar))
    Promise.all(jobs).then((results) => {
      setBusy(false)
      setSavedNick(nick)
      if (me !== null) sessionStorage.removeItem(`eterna.account.nick.${me.id}`)
      setPendingAvatar(null)
      setAvatarBust(value => value + 1)
      setMe(previous => previous === null ? previous : { ...previous, nickname: nick })
      void results
      setProfileMsg({ ok: true, text: t('account.saved') })
    }).catch((error: unknown) => {
      setBusy(false)
      setProfileMsg({ ok: false, text: error instanceof Error ? error.message : t('account.saveFailed') })
    })
  }, [me, nick, pendingAvatar, savedNick, t])

  const savePassword = useCallback(() => {
    if (newPw !== newPw2) {
      setPwMsg({ ok: false, text: t('account.passwordMismatch') })
      return
    }
    setBusy(true)
    setPwMsg({ ok: true, text: '' })
    api.setPassword(oldPw, newPw).then(() => {
      setBusy(false)
      setPwMsg({ ok: true, text: t('account.passwordChanged') })
      setOldPw('')
      setNewPw('')
      setNewPw2('')
    }).catch((error: unknown) => {
      setBusy(false)
      setPwMsg({ ok: false, text: error instanceof Error ? error.message : t('account.passwordChangeFailed') })
    })
  }, [oldPw, newPw, newPw2, t])

  if (me === null) return <div data-eterna-access-root><p className="ea-lead">{t('account.loading')}</p></div>

  return <div data-eterna-access-root data-eterna-settings-section="account">
    <div className="ea-grid">
      <div className="ea-card">
        <h3 style={{ margin: '0 0 12px' }}>{t('account.profile')}</h3>
        <div className="ea-row" style={{ margin: '0 0 12px' }}>
          <Avatar url={avatarUrl} nickname={nick || me.account} />
          <input id="ea-file" className="ea-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" style={{ flex: 1 }}
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file === undefined) return
              fileToAvatarDataUrl(file).then((dataUrl) => {
                setPendingAvatar(dataUrl)
              }).catch((error: unknown) => {
                setProfileMsg({ ok: false, text: error instanceof Error ? error.message : t('account.avatarReadFailed') })
              })
            }} />
        </div>
        <label className="ea-label" htmlFor="ea-nick">{t('account.nickname')}</label>
        <input id="ea-nick" className="ea-input" value={nick} maxLength={32} onChange={event => {
          const value = event.target.value
          setNick(value)
          if (me !== null) {
            if (value === savedNick) sessionStorage.removeItem(`eterna.account.nick.${me.id}`)
            else sessionStorage.setItem(`eterna.account.nick.${me.id}`, value)
          }
        }} />
        <div className="ea-row between" style={{ marginTop: 16 }}>
          <button className="ea-btn" disabled={!dirty || busy} onClick={saveProfile}>{t('account.save')}</button>
          <span className="ea-hint">{busy ? t('account.saving') : hint}</span>
        </div>
        <p className={profileMsg.ok ? 'ea-ok' : 'ea-err'}>{profileMsg.text}</p>
      </div>
      <div className="ea-card">
        <h3 style={{ margin: '0 0 12px' }}>{t('account.passwordCard')}</h3>
        <p className="ea-hint" style={{ margin: '0 0 8px' }}>{t('account.passwordNote')}</p>
        <label className="ea-label" htmlFor="ea-oldPw">{t('account.oldPassword')}</label>
        <PasswordInput id="ea-oldPw" autoComplete="current-password" value={oldPw} onChange={setOldPw} t={t} />
        <label className="ea-label" htmlFor="ea-newPw">{t('account.newPassword')}</label>
        <PasswordInput id="ea-newPw" autoComplete="new-password" placeholder={t('account.newPasswordPlaceholder')} value={newPw} onChange={setNewPw} t={t} />
        <label className="ea-label" htmlFor="ea-newPw2">{t('account.confirmPassword')}</label>
        <PasswordInput id="ea-newPw2" autoComplete="new-password" placeholder={t('account.confirmPlaceholder')} value={newPw2} onChange={setNewPw2} t={t} />
        <div className="ea-row" style={{ marginTop: 14 }}>
          <button className="ea-btn" disabled={busy || oldPw === '' || newPw === ''} onClick={savePassword}>{t('account.changePassword')}</button>
        </div>
        <p className={pwMsg.ok ? 'ea-ok' : 'ea-err'}>{pwMsg.text}</p>
      </div>
      <CompanionCard t={t} />
    </div>
  </div>
}

/** 用户管理分区(admin):添加(重名自动后缀)+两击删除+行内角色变更(分配/收回审批人)。
 *  M-3(37 号 §3):审批人档=默认 ea-tag 不新增视觉语言;非本人且非 admin 的行提供
 *  角色 select(当前角色预选,即选即改,失败行内提示+回落服务端值——非破坏性,权限
 *  收回可逆,不加两击确认,37 号 §7 缺口 5);admin 行不可在线变更(§7 缺口 7)。 */
export function UsersSection(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [users, setUsers] = useState<UserRowView[]>([])
  const [selfId, setSelfId] = useState<number | null>(null)
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('user')
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err' | 'warn'; text: string }>({ tone: 'ok', text: '' })
  const [busy, setBusy] = useState(false)
  // 删除主体已成功但关联清理失败(或删除请求整体失败)时保留的重试目标。
  const [pendingRetry, setPendingRetry] = useState<
    { kind: 'delete' | 'cleanup'; id: number; account: string } | null
  >(null)

  useEffect(() => {
    api.users().then(value => { setUsers(value.users) }).catch(() => {})
    api.me().then(me => { setSelfId(me.id) }).catch(() => {})
  }, [])

  const cleanupReason = useCallback((result: DeleteUserResult): string => {
    // 空字符串/缺省不算异常:只有 cleanupFailed===true 或非空 warning/cleanupError
    // 才提示警示级反馈(不把 `warning: ''` 误判成清理失败)。
    const issue = cleanupIssueReason(result)
    if (!issue.failed) return ''
    return issue.reason !== '' ? issue.reason : t('users.cleanupUnknown')
  }, [t])

  const create = useCallback(() => {
    setBusy(true)
    setMsg({ tone: 'ok', text: '' })
    api.createUser(account, password, role).then((result) => {
      setBusy(false)
      setMsg({ tone: 'ok', text: (result.finalAccount === account ? t('users.created') : t('users.createdSuffix')).replace('{account}', result.finalAccount) })
      setAccount('')
      setPassword('')
      return api.users().then(value => { setUsers(value.users) })
    }).catch((error: unknown) => {
      setBusy(false)
      setMsg({ tone: 'err', text: error instanceof Error ? error.message : t('users.createFailed') })
    })
  }, [account, password, role, t])

  // 行内删除和两种重试共享反馈区，ref 同步拦截渲染前的重复提交。
  const deleting = useRef(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const finishDelete = useCallback(() => {
    deleting.current = false
    setDeleteBusy(false)
  }, [])

  const remove = useCallback((target: { id: number; account: string }) => {
    if (deleting.current) return
    deleting.current = true
    setDeleteBusy(true)
    api.deleteUser(target.id).then((result) => {
      setUsers(previous => previous.filter(user => user.id !== target.id))
      const reason = cleanupReason(result)
      if (reason !== '') {
        // 主体已移除但清理未完成:绝不显示为干净成功,警示并给出重试入口。
        setMsg({ tone: 'warn', text: t('users.cleanupPartial').replace('{reason}', reason) })
        setPendingRetry({ kind: 'cleanup', id: target.id, account: target.account })
      } else {
        setMsg({ tone: 'ok', text: t('users.deleted') })
        setPendingRetry(null)
      }
    }).catch((error: unknown) => {
      // 整体失败(非 2xx/抛错):不显示成功,保留重试入口。
      setMsg({ tone: 'err', text: error instanceof Error ? error.message : t('users.deleteFailed') })
      setPendingRetry({ kind: 'delete', id: target.id, account: target.account })
    }).finally(finishDelete)
  }, [cleanupReason, finishDelete, t])

  const retry = useCallback(() => {
    if (pendingRetry === null) return
    if (pendingRetry.kind === 'delete') {
      remove(pendingRetry)
      return
    }
    const target = pendingRetry
    if (deleting.current) return
    deleting.current = true
    setDeleteBusy(true)
    api.retryUserCleanup(target.id, target.account).then((result) => {
      const reason = cleanupReason(result)
      if (reason !== '') {
        setMsg({ tone: 'warn', text: t('users.cleanupPartial').replace('{reason}', reason) })
        setPendingRetry(target)
      } else {
        setMsg({ tone: 'ok', text: t('users.cleanupRetrySuccess') })
        setPendingRetry(null)
      }
    }).catch((error: unknown) => {
      setMsg({ tone: 'err', text: error instanceof Error ? error.message : t('users.deleteFailed') })
      setPendingRetry(target)
    }).finally(finishDelete)
  }, [cleanupReason, finishDelete, pendingRetry, remove, t])

  const changeRole = useCallback((user: UserRowView, nextRole: 'approver' | 'user') => {
    if (nextRole === user.role) return
    api.setUserRole(user.id, nextRole).then(result => {
      setUsers(previous => previous.map(row => row.id === user.id ? result.user : row))
    }).catch((error: unknown) => {
      // 失败行内提示;select 值由 users 状态驱动,服务端值即回滚(§4 对照表 S2)
      setMsg({ tone: 'err', text: error instanceof Error ? error.message : t('users.roleChangeFailed') })
    })
  }, [t])

  return <div data-eterna-access-root data-eterna-settings-section="users">
    <p className="ea-lead">{t('users.lead')}</p>
    {/* 不写行内 flex:1:它会覆盖 .ea-input 的 `flex:1 1 160px`,使输入框失去
        160px 的换行基准,三个控件挤在一行(320 宽实测各 42px)。让 class 决定。 */}
    <div className="ea-row" style={{ margin: '0 0 6px' }}>
      <input className="ea-input" placeholder={t('users.account')} value={account} onChange={event => { setAccount(event.target.value) }} />
      <input className="ea-input" type="password" placeholder={t('users.password')} value={password} onChange={event => { setPassword(event.target.value) }} />
      <select className="ea-input" value={role} aria-label={t('users.role')} onChange={event => { setRole(event.target.value as UserRole) }} style={{ width: 110, flex: '0 0 auto' }}>
        <option value="user">{t('users.roleUser')}</option>
        <option value="approver">{t('users.roleApprover')}</option>
        <option value="admin">{t('users.roleAdmin')}</option>
      </select>
      <button className="ea-btn" disabled={busy || account === '' || password === ''} onClick={create}>{t('users.add')}</button>
    </div>
    <div className="ea-table-wrap">
      <table className="ea-table">
        <thead><tr><th></th><th>{t('users.account')}</th><th>{t('users.nickname')}</th><th>{t('users.role')}</th><th>{t('users.createdAt')}</th><th></th></tr></thead>
        <tbody>
          {users.map(user => <tr key={user.id}>
            <td><Avatar url={user.hasAvatar ? `/access/api/avatar/${user.id}` : null} nickname={user.nickname} size={24} /></td>
            <td>{user.account}</td>
            <td>{user.nickname}</td>
            <td>{user.role === 'admin'
              ? <span className="ea-tag brand">{t('users.roleAdmin')}</span>
              : user.id === selfId
                ? <span className="ea-tag">{user.role === 'approver' ? t('users.roleApprover') : t('users.roleUser')}</span>
                : <select className="ea-input" value={user.role} aria-label={t('users.role')}
                  onChange={event => { changeRole(user, event.target.value as 'approver' | 'user') }} style={{ width: 110 }}>
                    <option value="user">{t('users.roleUser')}</option>
                    <option value="approver">{t('users.roleApprover')}</option>
                  </select>}</td>
            <td className="ea-hint">{user.createdAt}</td>
            <td>{user.id === selfId
              ? <span className="ea-hint">{t('users.current')}</span>
              : <DeleteButton disabled={deleteBusy} onConfirm={() => { remove({ id: user.id, account: user.account }) }} label={t('users.delete')} confirmLabel={t('users.deleteConfirm')} />}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
    <p className={msg.tone === 'ok' ? 'ea-ok' : msg.tone === 'warn' ? 'ea-warn' : 'ea-err'}>{msg.text}</p>
    {pendingRetry?.kind === 'delete' && <DeleteButton
      key={pendingRetry.id}
      disabled={deleteBusy}
      label={t('users.deleteRetry')}
      confirmLabel={t('users.deleteConfirm')}
      onConfirm={retry}
    />}
    {pendingRetry?.kind === 'cleanup' && <button type="button" className="ea-btn" disabled={deleteBusy} onClick={retry}>
      {t('users.cleanupRetry')}
    </button>}
  </div>
}
