/**
 * 右侧「插件」页页签:我的插件(个人层发现/启停/安装/转内置)。
 * 数据走同源 /api/my-plugins/*;消息与审批、审批队列两个设置分区同在本文件
 * (NotificationsSection/ApprovalQueueSection),数据走 /api/notifications、
 * /api/approvals/*。
 *
 * 视觉(2026-11-30 用户要求「个人插件样式与内置/恒灵插件一致」):与「恒灵插件」
 * 页签同构——ea-group 分组 + ea-cards 行卡(48px 图标块 + 标题/徽标/说明 + 行尾
 * 开关与两击删除)。不再用设置面板式的 ea-list 裸行。
 * UI 纪律:ea-* 令牌类(styles.ts)/合并保存思路/两击确认/防重复点击。
 */
import { useCallback, useEffect, useState } from 'react'
import type { PluginTabProps, PluginTabUpdate } from '@deepseek-ai/dsh-client-ui-plugin-manager'
import { ArmedDelete } from './confirm-button.tsx'
import type { Translate } from './i18n.ts'
import { PluginDetailView, type PluginDetailSubject } from './plugin-detail.tsx'
import { PluginArt } from './plugin-meta.tsx'
import { postRpc } from './rpc.ts'
import { Switch } from './switch.tsx'
import { refreshTenantUi, tenantUiStatus } from './tenant-ui-host.ts'

interface MyPlugin {
  pluginId: string
  dir: string
  dirExists: boolean
  enabled: boolean
  promoted: boolean
  withinRoot: boolean
  mounted: boolean
  tools: string[]
  /** locale 标题(中文名,2026-12-01);缺席时回落 pluginId 名称段。 */
  title?: string
  /** manifest/locale description:卡片说明行;缺席时回落工具名/目录。 */
  description?: string
  /** manifest icon 的 data URL(2026-12-01;缺席回落通用拼图)。 */
  icon?: string
  mountError?: string
  /** 客户端半边(装载成功且 manifest 声明 dsh.client)。 */
  ui?: boolean
  /** 转内置申请审批中(2026-11-30):审批流 pending;卡片呈现待审态并收起入口。 */
  promotePending?: boolean
}

interface ScanItem {
  dirName: string
  dir: string
}

interface ApprovalItem {
  id: number
  type: string
  payload: { pluginId?: string; requesterAccount?: string }
  status: 'pending' | 'approved' | 'rejected'
  note: string | null
}

interface NotificationItem {
  id: number
  kind: string
  message: string
  read: number
}

/** 侧栏插件页页签形态(plugins.tab):owner props 按 rc.2 `PluginTabProps` 全量声明
 *  (install/update/openPackage 与 rc.2 新增 page/openPage/closePage 均必填)。
 *  本页签的个人层插件走自绘目录导入/转内置链路,不依赖页面的安装与 git 更新能力
 *  ——安装/更新/子页 props 只作契约对齐位,不渲染更新入口;`t` 由 slot inject 注入。 */
export function MyPluginsTab(props: PluginTabProps & { readonly t: Translate }): React.JSX.Element {
  return <MyPluginsSection t={props.t} />
}

/** 编译期断言(rc.2):页签 props 必须携带必填 `update(target: PluginTabUpdate)` 与
 *  `page`/`openPage`/`closePage`。契约影子若漏项/走形,此处先红;仅存在于类型层,不进 bundle。 */
export type MyPluginsTabCarriesUpdate =
  Parameters<typeof MyPluginsTab>[0]['update'] extends (target: PluginTabUpdate) => void ? true : false
export type MyPluginsTabCarriesPageProps =
  Parameters<typeof MyPluginsTab>[0]['page'] extends string | undefined
    ? Parameters<typeof MyPluginsTab>[0]['openPage'] extends (page: string) => void
      ? Parameters<typeof MyPluginsTab>[0]['closePage'] extends () => void ? true : false
      : false
    : false

export function MyPluginsSection(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [items, setItems] = useState<MyPlugin[]>([])
  const [scanned, setScanned] = useState<ScanItem[] | undefined>(undefined)
  const [name, setName] = useState('')
  const [dirName, setDirName] = useState('')
  // 操作回执带成败两态(与 ManageTab 的 note 同构):转内置提交成功也要说话,
  // 否则用户以为没点上、再点一次(2026-11-30 用户要求)。
  const [message, setMessage] = useState<{ ok: boolean; text: string }>({ ok: false, text: '' })
  const [busy, setBusy] = useState(false)
  /** 展开详情的 pluginId(undefined=列表视图;原地替换 + 返回面包屑)。 */
  const [opened, setOpened] = useState<string | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    const r = await postRpc('/api/my-plugins/list')
    if (r.ok && typeof r.value === 'object' && r.value !== null) {
      setItems((r.value as { items: MyPlugin[] }).items)
    }
    refreshTenantUi()
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const action = async (path: string, body: Record<string, unknown>): Promise<void> => {
    setBusy(true)
    setMessage({ ok: false, text: '' })
    try {
      const r = await postRpc(path, { request: body })
      if (!r.ok) setMessage({ ok: false, text: r.error?.message ?? t('plugins.actionFailed') })
      else {
        await refresh()
        // UI 半边随装/启停/移除即时装卸(浏览器宿主按清单对账;幂等)。
        refreshTenantUi()
      }
    } finally { setBusy(false) }
  }

  // 转内置申请:成功即回执「进入审批流程」;卡片随 refresh 呈现待审态并收起入口。
  const promote = async (item: MyPlugin): Promise<void> => {
    setBusy(true)
    setMessage({ ok: false, text: '' })
    try {
      const r = await postRpc('/api/my-plugins/promote-request', { request: { pluginId: item.pluginId } })
      if (!r.ok) setMessage({ ok: false, text: r.error?.message ?? t('plugins.actionFailed') })
      else {
        setMessage({ ok: true, text: t('plugins.promoteSubmitted') })
        await refresh()
        refreshTenantUi()
      }
    } finally { setBusy(false) }
  }

  const scan = async (): Promise<void> => {
    setBusy(true)
    setMessage({ ok: false, text: '' })
    try {
      const r = await postRpc('/api/my-plugins/scan')
      if (r.ok && typeof r.value === 'object' && r.value !== null) setScanned((r.value as { items: ScanItem[] }).items)
      else setMessage({ ok: false, text: r.error?.message ?? t('plugins.actionFailed') })
    } finally { setBusy(false) }
  }

  // 装载状态文案(T6 装载器):已启用=已装载 n 个工具/装载失败(+原因);
  // 已停用=未装载。UI 半边(含界面/界面已加载/界面加载失败)走标题行徽标
  // ——服务端只知有没有工件,加载真值在页面(tenant-ui-host)。
  const mountMeta = (item: MyPlugin): string => {
    if (!item.enabled) return t('plugins.disabled')
    if (item.mountError !== undefined && item.mountError !== '') return `${t('plugins.mountFailed')}(${item.mountError})`
    if (item.mounted) return t('plugins.mountedTools').replace('{count}', String(item.tools.length))
    return t('plugins.enabled')
  }
  // pluginId = user:<账号>:<名称>(user-plugins.ts personalPluginId);卡片标题优先取
  // locale 的中文 title,其次名称段——技术 id 不上卡片(2026-11-30 用户要求)。
  const titleOf = (item: MyPlugin): string => {
    if (item.title !== undefined && item.title !== '') return item.title
    const segments = item.pluginId.split(':')
    return segments.length >= 3 ? segments.slice(2).join(':') : item.pluginId
  }
  const descriptionOf = (item: MyPlugin): string => item.description
    ?? (item.tools.length > 0 ? item.tools.join(' · ') : item.dir)

  const card = (item: MyPlugin): React.JSX.Element => {
    const title = titleOf(item)
    const switchLabel = `${title}（${item.enabled ? t('plugins.pillEnabled') : t('plugins.pillDisabled')}）`
    const failed = item.mountError !== undefined && item.mountError !== ''
    const uiState = item.ui === true ? tenantUiStatus().find(row => row.pluginId === item.pluginId)?.state : undefined
    const promoted = item.promoted
    const pending = item.promotePending === true
    return <li className={promoted ? 'ea-pcard ea-act' : 'ea-pcard'} key={item.pluginId} data-eterna-plugin-row={item.pluginId} data-eterna-plugin-promoted={promoted ? 'true' : undefined} data-eterna-plugin-promote-pending={pending ? 'true' : undefined}>
      <div className="ea-phead">
        {/* 2026-12-01:manifest icon 优先,缺席回落通用拼图——三类卡片兜底同源。 */}
        <span className="ea-picon" aria-hidden="true">
          {item.icon === undefined
            ? <PluginArt name="plugin" size={36} />
            : <img className="ea-picon-img" src={item.icon} alt="" width={36} height={36} />}
        </span>
        <div className="ea-pmain">
          {/* 三行结构与「恒灵插件」卡片同构:标题+徽标行 / 一句话说明 / 轻量元信息
              (装载状态 + 低频「转内置」文字动作)。技术 id 不上卡片——分组头与
              data-eterna-plugin-row 已足以定位,恒灵插件卡片同样不显示 id。 */}
          <div className="ea-ptitle-row">
            <button type="button" className="ea-ptitle-btn"
              aria-label={`${t('plugins.viewDetail')}:${title}`}
              onClick={() => { setOpened(item.pluginId) }}>{title}</button>
            {/* 已转内置是终态,不再叠加「已停用」徽标:个人副本本就是被共享版
                接管后退场的,两个徽标并列会让用户以为插件坏了。 */}
            {promoted
              ? <span className="ea-pill neutral">{t('plugins.promoted')}</span>
              : <>
                {pending && <span className="ea-pill neutral" data-eterna-plugin-pending-pill>{t('plugins.promotePending')}</span>}
                {!item.enabled && <span className="ea-pill neutral">{t('plugins.pillDisabled')}</span>}
                {item.enabled && failed && <span className="ea-pill warn">{t('plugins.mountFailed')}</span>}
                {item.ui === true && <span className="ea-pill neutral">{uiState === 'loaded' ? t('plugins.uiLoaded') : uiState === 'error' ? t('plugins.uiFailed') : t('plugins.ui')}</span>}
              </>}
          </div>
          <span className="ea-pdesc">{promoted ? t('plugins.promotedDesc') : descriptionOf(item)}</span>
          <span className="ea-skill-meta" data-eterna-plugin-mount={promoted ? 'promoted' : pending ? 'promote-pending' : item.enabled ? (item.mounted ? 'mounted' : failed ? 'failed' : 'recorded') : 'disabled'} data-eterna-plugin-ui={item.ui === true ? 'true' : undefined}>
            <span>{promoted ? t('plugins.promotedHint') : pending ? t('plugins.promotePendingHint') : mountMeta(item)}</span>
            {/* 转内置是低频的团队动作:收进元信息行做三级文字动作,卡片行尾只留
                开关与两击删除(与「恒灵插件」卡片同构,v4「动作 ≤2」)。
                已转内置的行不再给入口——共享版已在「恒灵插件」接管;
                待审批的行同样收起入口——已有请求在途,重复提交只会撞去重拒绝。 */}
            {!promoted && !pending && <>
              <span>·</span>
              <button type="button" className="ea-textbtn" disabled={busy}
                onClick={() => { void promote(item) }}>
                {t('plugins.promote')}</button>
            </>}
          </span>
        </div>
        <div className="ea-pend">
          <ArmedDelete busy={busy} label={t('plugins.delete')} confirmLabel={t('plugins.deleteConfirm')}
            onConfirm={() => { void action('/api/my-plugins/remove', { pluginId: item.pluginId }) }} />
          {/* own:个人层开关由本人操作,插件页只读守卫(plugin-page-guard)按
              data-eterna-personal-control 显式放行——页签内容渲染在
              [data-plugin-panel] 内,不加标记会被按「上游写控件」拦掉。
              已转内置:开关锁死。个人副本已被共享版接管,再打开会个人+共享
              双挂载、同一插件贡献两套工具(2026-11-30 修正)。 */}
          <Switch checked={promoted ? true : item.enabled} disabled={busy || promoted}
            label={promoted ? `${title}（${t('plugins.promoted')}）` : switchLabel} own
            onToggle={() => {
              if (promoted) return
              void action(item.enabled ? '/api/my-plugins/disable' : '/api/my-plugins/enable', { pluginId: item.pluginId })
            }} />
        </div>
      </div>
    </li>
  }

  const openedItem = opened === undefined ? undefined : items.find(item => item.pluginId === opened)
  if (openedItem !== undefined) {
    const promoted = openedItem.promoted
    const failed = openedItem.mountError !== undefined && openedItem.mountError !== ''
    const subject: PluginDetailSubject = {
      pluginId: openedItem.pluginId,
      title: titleOf(openedItem),
      description: promoted ? t('plugins.promotedDesc') : descriptionOf(openedItem),
      icon: openedItem.icon,
      badges: <>
        {promoted
          ? <span className="ea-pill neutral">{t('plugins.promoted')}</span>
          : <>
            {!openedItem.enabled && <span className="ea-pill neutral">{t('plugins.pillDisabled')}</span>}
            {openedItem.enabled && failed && <span className="ea-pill warn">{t('plugins.mountFailed')}</span>}
            {openedItem.ui === true && <span className="ea-pill neutral">{t('plugins.ui')}</span>}
          </>}
      </>,
      actions: <>
        <ArmedDelete busy={busy} label={t('plugins.delete')} confirmLabel={t('plugins.deleteConfirm')}
          onConfirm={() => { void action('/api/my-plugins/remove', { pluginId: openedItem.pluginId }) }} />
        <Switch checked={promoted ? true : openedItem.enabled} disabled={busy || promoted}
          label={promoted ? `${titleOf(openedItem)}（${t('plugins.promoted')}）` : `${titleOf(openedItem)}（${openedItem.enabled ? t('plugins.pillEnabled') : t('plugins.pillDisabled')}）`}
          own
          onToggle={() => {
            if (promoted) return
            void action(openedItem.enabled ? '/api/my-plugins/disable' : '/api/my-plugins/enable', { pluginId: openedItem.pluginId })
          }} />
      </>,
    }
    return <div data-eterna-access-root data-eterna-my-plugins>
      {message.text !== '' && <p className={message.ok ? 'ea-ok' : 'ea-error'} role={message.ok ? 'status' : 'alert'}>{message.text}</p>}
      <PluginDetailView subject={subject} onBack={() => { setOpened(undefined) }} backLabel={t('plugins.backToList')} />
    </div>
  }

  return <div data-eterna-access-root data-eterna-my-plugins>
    <p className="ea-lead">{t('plugins.hint')}</p>
    {message.text !== '' && <p className={message.ok ? 'ea-ok' : 'ea-error'} role={message.ok ? 'status' : 'alert'}>{message.text}</p>}
    <section className="ea-group">
      <div className="ea-group-head">
        <h3 className="ea-group-title">{t('plugins.groupInstalled')}</h3>
        <span className="ea-group-hint">{t('plugins.count').replace('{count}', String(items.length))}</span>
      </div>
      {items.length === 0
        ? <p className="ea-hint">{t('plugins.empty')}</p>
        : <ul className="ea-cards">{items.map(card)}</ul>}
    </section>
    <section className="ea-group">
      <div className="ea-group-head">
        <h3 className="ea-group-title">{t('plugins.groupInstall')}</h3>
        <span className="ea-group-hint">{t('plugins.groupInstallHint')}</span>
      </div>
      {/* T6 发现性:扫描 plugins 根下未登记目录,一键导入(替代手填表单) */}
      <div className="ea-row">
        <button type="button" className="ea-btn ghost" disabled={busy} data-eterna-plugin-scan
          onClick={() => { void scan() }}>
          {t('plugins.scan')}
        </button>
        {scanned !== undefined && (scanned.length === 0
          ? <span className="ea-hint">{t('plugins.scanEmpty')}</span>
          : <span className="ea-row-actions">
            {scanned.map(entry => <button key={entry.dirName} type="button" className="ea-btn ghost" disabled={busy}
              onClick={() => { void action('/api/my-plugins/install', { name: entry.dirName, dir: entry.dirName }) }}>
              {`${t('plugins.install')}: ${entry.dirName}`}
            </button>)}
          </span>)}
      </div>
      <div className="ea-row">
        <input className="ea-input" placeholder={t('plugins.namePlaceholder')} aria-label={t('plugins.nameLabel')}
          value={name} onChange={e => { setName(e.target.value) }} />
        <input className="ea-input" placeholder={t('plugins.dirPlaceholder')} aria-label={t('plugins.dirLabel')}
          value={dirName} onChange={e => { setDirName(e.target.value) }} />
        <button type="button" className="ea-btn" disabled={busy || name === '' || dirName === ''}
          onClick={() => { void action('/api/my-plugins/install', { name, dir: dirName }).then(() => { setName(''); setDirName('') }) }}>
          {t('plugins.install')}</button>
      </div>
    </section>
  </div>
}

export function NotificationsSection(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [notifications, setNotifications] = useState<NotificationItem[]>([])
  const [unread, setUnread] = useState(0)
  const [mine, setMine] = useState<ApprovalItem[]>([])

  const refresh = useCallback(async (): Promise<void> => {
    const [notif, myApprovals] = await Promise.all([
      postRpc('/api/notifications'),
      postRpc('/api/approvals/mine'),
    ])
    if (notif.ok && typeof notif.value === 'object' && notif.value !== null) {
      const v = notif.value as { items: NotificationItem[]; unread: number }
      setNotifications(v.items); setUnread(v.unread)
    }
    if (myApprovals.ok && typeof myApprovals.value === 'object' && myApprovals.value !== null) {
      setMine((myApprovals.value as { items: ApprovalItem[] }).items)
    }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  return <section className="ea-section" data-eterna-access-root data-eterna-notifications data-eterna-settings-section="notifications">
    <h3>{t('notifications.title')}{unread > 0 ? t('notifications.unread').replace('{count}', String(unread)) : ''}</h3>
    <div className="ea-list">
      {notifications.length === 0 && <p className="ea-hint">{t('notifications.empty')}</p>}
      {notifications.map(n => <div key={n.id} className="ea-row" style={n.read === 0 ? { fontWeight: 'var(--et-weight-display)' } : undefined}>
        <span>{n.message}</span>
      </div>)}
    </div>
    {mine.length > 0 && <>
      <h4 style={{ margin: '8px 0 4px' }}>{t('notifications.mine')}</h4>
      <div className="ea-list">
        {mine.map(a => <div key={a.id} className="ea-row" data-eterna-approval-mine={a.id}>
          <span>#{a.id} {a.type}({a.payload.pluginId ?? ''})</span>
          <span className="ea-row-meta">{a.status === 'pending' ? t('notifications.pending') : a.status === 'approved' ? t('notifications.approved') : t('notifications.rejected')}</span>
        </div>)}
      </div>
    </>}
    {unread > 0 && <button type="button" className="ea-btn ghost" onClick={() => { void postRpc('/api/notifications/read-all').then(() => refresh()) }}>
      {t('notifications.readAll')}</button>}
  </section>
}

export function ApprovalQueueSection(props: { readonly t: Translate }): React.JSX.Element {
  const { t } = props
  const [items, setItems] = useState<ApprovalItem[]>([])
  const [busy, setBusy] = useState(false)
  const [notes, setNotes] = useState<Record<number, string>>({})

  const refresh = useCallback(async (): Promise<void> => {
    const r = await postRpc('/api/approvals/pending')
    if (r.ok && typeof r.value === 'object' && r.value !== null) {
      setItems((r.value as { items: ApprovalItem[] }).items)
    }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const decide = async (id: number, approve: boolean, note: string): Promise<void> => {
    setBusy(true)
    try {
      await postRpc('/api/my-plugins/promote-decide', { request: { requestId: id, approve, note } })
      await refresh()
    } finally { setBusy(false) }
  }

  return <section className="ea-section" data-eterna-access-root data-eterna-approval-queue data-eterna-settings-section="approval-queue">
    <h3>{t('approval.title')}</h3>
    {items.length === 0 && <p className="ea-hint">{t('approval.empty')}</p>}
    <div className="ea-list">
      {items.map(a => <div key={a.id} className="ea-row" data-eterna-approval-queue={a.id}>
        <span>#{a.id} {a.type} · {a.payload.pluginId ?? ''}({t('approval.applicant')} {a.payload.requesterAccount ?? '?'})</span>
        <span className="ea-row-actions">
          <input className="ea-input" placeholder={t('approval.notePlaceholder')} aria-label={t('approval.noteLabel')} value={notes[a.id] ?? ''}
            onChange={e => { setNotes(prev => ({ ...prev, [a.id]: e.target.value })) }} />
          <button type="button" className="ea-btn" disabled={busy} onClick={() => { void decide(a.id, true, notes[a.id] ?? '') }}>{t('approval.approve')}</button>
          <button type="button" className="ea-btn ea-btn-danger" disabled={busy} onClick={() => { void decide(a.id, false, notes[a.id] ?? '') }}>{t('approval.reject')}</button>
        </span>
      </div>)}
    </div>
  </section>
}
