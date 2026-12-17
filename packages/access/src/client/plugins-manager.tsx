/**
 * 右侧「插件」页贡献(plugins.tab slot):「恒灵插件」管理页签(admin)。
 * - 原生插件页同构呈现:分组(治理基座/恒灵功能插件)+行卡(图标块+名称+描述+开关)
 * - 开关=停用/启用(重启生效;enable 同时撤销删除恢复挂载);删除=两击确认
 *   (永久卸载语义——removed 清单,entrypoint 裁剪 patch 行)
 * - 红线(治理/审计/出网/门禁)锁定展示:checked+disabled 开关,不可停用
 * - 数据走 /access/api/plugins(服务端 admin 强制);仅 admin 注册本页签
 * 注:@eterna 插件为 profile 挂载,不进上游 Installed 清单,故用页签承载。
 * T6(2026-11-18):新增「共享工具」分区——转内置产物的进程内装载面
 * (/api/my-plugins/shared/*),启停即时生效(区别于上方 @eterna 插件的重启语义)。
 */
import { useCallback, useEffect, useState } from 'react'
import type { PluginTabProps, PluginTabUpdate } from '@deepseek-ai/dsh-client-ui-plugin-manager'
import { api, type PluginRowView } from './api.ts'
import { ArmedDelete } from './confirm-button.tsx'
import { PluginDetailView, type PluginDetailSubject } from './plugin-detail.tsx'
import { PLUGIN_META, PluginArt } from './plugin-meta.tsx'
import { postRpc } from './rpc.ts'
import { refreshTenantUi } from './tenant-ui-host.ts'
import { Switch } from './switch.tsx'

interface SharedPlugin {
  pluginId: string
  dir: string
  enabled: boolean
  mounted: boolean
  tools: string[]
  /** locale/manifest 标题(中文名);缺席时回落 pluginId 名称段。 */
  title?: string
  /** manifest description(服务端 shared/list 已带);缺席时回落工具名/目录。 */
  description?: string
  /** manifest icon 的 data URL(2026-12-01;缺席回落通用拼图)。 */
  icon?: string
  mountError?: string
}

/** 共享工具分区(转内置产物;admin 启停,进程内装载即刻生效)。 */
function SharedSection(): React.JSX.Element | null {
  const [items, setItems] = useState<SharedPlugin[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [note, setNote] = useState('')
  /** 展开详情的 pluginId(undefined=列表视图;原地替换 + 返回面包屑)。 */
  const [opened, setOpened] = useState<string | undefined>(undefined)

  // 共享行沿用个人层 pluginId(user:<账号>:<名称>,转内置不改名)。卡片标题优先取
  // locale 的中文 title,其次名称段——「user:Mr.Ma:」这类技术前缀不上界面
  // (2026-11-30 用户要求);启停 RPC 仍传完整 pluginId。
  const titleOf = (item: SharedPlugin): string => {
    if (item.title !== undefined && item.title !== '') return item.title
    const segments = item.pluginId.split(':')
    return segments.length >= 3 ? segments.slice(2).join(':') : item.pluginId
  }
  // 说明行=manifest description(中文一句话);缺席时回落工具名/目录,与「我的
  // 插件」descriptionOf 同口径。工具名退到轻量元信息行,装载失败原因优先占该行。
  const failed = (item: SharedPlugin): boolean => item.mountError !== undefined && item.mountError !== ''
  const descriptionOf = (item: SharedPlugin): string => item.description
    ?? (item.tools.length > 0 ? item.tools.join(' · ') : item.dir)
  const metaOf = (item: SharedPlugin): string => failed(item)
    ? `装载失败:${item.mountError ?? ''}`
    : item.description !== undefined && item.tools.length > 0 ? item.tools.join(' · ') : ''

  const refresh = useCallback(async (): Promise<void> => {
    const r = await postRpc('/api/my-plugins/shared/list')
    if (r.ok && typeof r.value === 'object' && r.value !== null) setItems((r.value as { items: SharedPlugin[] }).items)
    setLoaded(true)
    // 注意:这里**不**调 refreshTenantUi()。共享清单的读取会让宿主侧重新对账
    // 租户 UI 包(scripts 重挂),而租户 UI 的重挂会把整个 plugins.tab 面板卸载重建
    // ——详情页刚渲染就被收回,退回会话页(2026-12-01 GUI 实测:点击后 262ms
    // shared=1/detail=1 → shared=0/detail=0,无任何 JS 异常)。
    // 宿主对账只在「启停/转内置」这类真会改变 UI 包名单的操作后触发(toggle 里保留)。
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const toggle = useCallback((item: SharedPlugin): void => {
    const path = item.enabled ? '/api/my-plugins/shared/disable' : '/api/my-plugins/shared/enable'
    setBusyId(item.pluginId)
    setNote('')
    postRpc(path, { request: { pluginId: item.pluginId } })
      .then(r => {
        if (!r.ok) setNote(r.error?.message ?? '操作失败')
        else {
          refreshTenantUi()
          void refresh()
        }
      })
      .catch((error: unknown) => { setNote(error instanceof Error ? error.message : '操作失败') })
      .finally(() => { setBusyId('') })
  }, [refresh])

  if (!loaded || items.length === 0) return null

  const openedItem = items.find(item => item.pluginId === opened)
  if (openedItem !== undefined) {
    const subject: PluginDetailSubject = {
      pluginId: openedItem.pluginId,
      // 共享层必须显式声明 scope:服务端按它走 admin 守卫并查 shared_plugins 表。
      // 漏传会被当成个人插件按属主校验,admin 看自己的转内置产物也拿「插件不存在
      // 或不属于你」(2026-12-01 GUI 实测)。
      scope: 'shared',
      title: titleOf(openedItem),
      description: descriptionOf(openedItem),
      badges: <span className="ea-pill neutral">{openedItem.enabled ? (openedItem.mounted ? `已装载 ${openedItem.tools.length} 个工具` : '已启用(未装载)') : '已停用'}</span>,
      icon: openedItem.icon,
      actions: <Switch checked={openedItem.enabled} disabled={busyId === openedItem.pluginId}
        label={`${titleOf(openedItem)}(共享工具,${openedItem.enabled ? '已启用' : '已停用'})`}
        onToggle={() => { toggle(openedItem) }} />,
    }
    return <section className="ea-group" data-eterna-shared-plugins>
      <PluginDetailView subject={subject} onBack={() => { setOpened(undefined) }} backLabel="返回共享工具" />
      {note !== '' && <p className="ea-err" role="alert" aria-live="polite">{note}</p>}
    </section>
  }

  return <section className="ea-group" data-eterna-shared-plugins>
    <div className="ea-group-head">
      <h3 className="ea-group-title">共享工具(转内置)</h3>
      <span className="ea-group-hint">全员可用;启停即刻生效,无需重启</span>
    </div>
    <ul className="ea-cards">
      {items.map(item => <li className="ea-pcard ea-act" key={item.pluginId}>
        <div className="ea-phead">
          {/* 2026-12-01:补图标块——此前共享卡片完全没有 ea-picon,与另外两类不同构。 */}
          <span className="ea-picon" aria-hidden="true">
            {item.icon === undefined
              ? <PluginArt name="plugin" size={36} />
              : <img className="ea-picon-img" src={item.icon} alt="" width={36} height={36} />}
          </span>
          <div className="ea-pmain">
            <div className="ea-ptitle-row">
              <button type="button" className="ea-ptitle-btn"
                aria-label={`查看详情:${titleOf(item)}`}
                onClick={() => { setOpened(item.pluginId) }}>{titleOf(item)}</button>
              <span className="ea-pill neutral">{item.enabled ? (item.mounted ? `已装载 ${item.tools.length} 个工具` : '已启用(未装载)') : '已停用'}</span>
            </div>
            <span className="ea-pdesc">{descriptionOf(item)}</span>
            {metaOf(item) !== '' && <span className="ea-skill-meta" data-eterna-shared-meta>{metaOf(item)}</span>}
          </div>
          <div className="ea-pend">
            <Switch checked={item.enabled} disabled={busyId === item.pluginId}
              label={`${titleOf(item)}(共享工具,${item.enabled ? '已启用' : '已停用'})`}
              onToggle={() => { toggle(item) }} />
          </div>
        </div>
      </li>)}
    </ul>
    {note !== '' && <p className="ea-err" role="alert" aria-live="polite">{note}</p>}
  </section>
}

/** 开关(原生 Switch 同构):button[role=switch]+圆点,形态由 CSS 承担。 */

/** 编译期断言(rc.2):页签 props 必须携带必填 `update(target: PluginTabUpdate)` 与
 *  `page`/`openPage`/`closePage`。契约影子若漏项/走形,此处先红;仅存在于类型层,不进 bundle。 */
export type ManageTabCarriesUpdate =
  Parameters<typeof ManageTab>[0]['update'] extends (target: PluginTabUpdate) => void ? true : false
export type ManageTabCarriesPageProps =
  Parameters<typeof ManageTab>[0]['page'] extends string | undefined
    ? Parameters<typeof ManageTab>[0]['openPage'] extends (page: string) => void
      ? Parameters<typeof ManageTab>[0]['closePage'] extends () => void ? true : false
      : false
    : false

/** 恒灵插件管理页签(Plugins 页 tabs,原生插件页卡片形态)。
 *  owner props 按 rc.2 `PluginTabProps` 全量声明(install/update/openPackage 与
 *  rc.2 新增 page/openPage/closePage 均必填)。本页签自绘 @eterna 插件停用/删除链路,
 *  不消费页面的安装与 git 更新能力,owner props 只作契约对齐位。
 *
 *  T6.2(2026-11-24):本页签对全体角色注册,`readOnly` 由角色注入(非 admin=true)
 *  ——开关禁用、删除按钮不渲染、顶部文案改只读。服务端写端点仍 admin 强制,
 *  本参数只是体验层(不让非 admin 点了才报错)。 */
export function ManageTab(props: PluginTabProps & { readonly readOnly?: boolean | undefined }): React.JSX.Element {
  const readOnly = props.readOnly === true
  const [plugins, setPlugins] = useState<PluginRowView[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string }>({ ok: true, text: '' })
  /** 展开详情的登记 id(undefined=列表视图;原地替换 + 返回面包屑)。 */
  const [opened, setOpened] = useState<string | undefined>(undefined)

  useEffect(() => {
    api.plugins().then(value => {
      setPlugins(value.plugins)
      setLoaded(true)
    }).catch(() => { setLoaded(true) })
  }, [])

  const apply = useCallback((next: PluginRowView): void => {
    setPlugins(previous => previous.map(p => p.id === next.id ? next : p))
  }, [])

  const titleOf = useCallback((plugin: PluginRowView): string =>
    PLUGIN_META[plugin.id]?.title ?? plugin.label, [])

  const toggle = useCallback((plugin: PluginRowView): void => {
    const action = plugin.disabled ? 'enable' : 'disable'
    setBusyId(plugin.id)
    api.togglePlugin(plugin.id, action).then((result) => {
      apply({ ...plugin, disabled: result.disabled, removed: action === 'enable' ? false : plugin.removed === true })
      setNote({ ok: true, text: `${titleOf(plugin)} 已${action === 'disable' ? '停用' : '启用'}，重启容器后生效` })
    }).catch((error: unknown) => {
      setNote({ ok: false, text: error instanceof Error ? error.message : '操作失败' })
    }).finally(() => { setBusyId('') })
  }, [apply, titleOf])

  const remove = useCallback((plugin: PluginRowView): void => {
    setBusyId(plugin.id)
    api.removePlugin(plugin.id).then(() => {
      apply({ ...plugin, disabled: true, removed: true })
      setNote({ ok: true, text: `${titleOf(plugin)} 已标记删除，重启容器后卸载；打开开关可撤销删除恢复挂载` })
    }).catch((error: unknown) => {
      setNote({ ok: false, text: error instanceof Error ? error.message : '删除失败' })
    }).finally(() => { setBusyId('') })
  }, [apply, titleOf])

  const row = (plugin: PluginRowView): React.JSX.Element => {
    const meta = PLUGIN_META[plugin.id]
    const title = titleOf(plugin)
    const desc = meta?.desc ?? plugin.id
    const icon = meta === undefined ? <PluginArt name="plugin" size={36} /> : <meta.Artwork size={36} />
    // 标题可点进详情(2026-12-01):与上游 bundle 详情同构——原地替换 + 返回面包屑。
    // 红线行只读,同样可点(详情页里红线说明比卡片一句话更完整)。
    const titleButton = <button type="button" className="ea-ptitle-btn"
      aria-label={`查看详情:${title}`} onClick={() => { setOpened(plugin.id) }}>{title}</button>
    if (plugin.redLine) {
      return <li className="ea-pcard" key={plugin.id}>
        <div className="ea-phead">
          <span className="ea-picon" aria-hidden="true">{icon}</span>
          <div className="ea-pmain">
            <div className="ea-ptitle-row">{titleButton}<span className="ea-pill danger">红线</span></div>
            <span className="ea-pdesc">{desc}</span>
          </div>
          <div className="ea-pend">
            <Switch checked disabled label={`${title}（治理红线，不可停用）`} title="治理红线，不可停用"
              onToggle={() => {}} />
          </div>
        </div>
      </li>
    }
    const busy = busyId === plugin.id
    const pill = plugin.removed
      ? <span className="ea-pill warn">重启后卸载</span>
      : plugin.disabled ? <span className="ea-pill neutral">已停用</span> : null
    const switchTitle = readOnly
      ? '只读:仅管理员可启停内置插件'
      : plugin.removed
        ? '已标记删除，打开开关可撤销删除恢复挂载'
        : plugin.disabled ? '启用（重启容器后生效）' : '停用（重启容器后生效）'
    return <li className="ea-pcard ea-act" key={plugin.id}>
      <div className="ea-phead">
        <span className="ea-picon" aria-hidden="true">{icon}</span>
        <div className="ea-pmain">
          <div className="ea-ptitle-row">{titleButton}{pill}</div>
          <span className="ea-pdesc">{desc}</span>
        </div>
        <div className="ea-pend">
          {!plugin.removed && !readOnly ? <ArmedDelete busy={busy} onConfirm={() => { remove(plugin) }} /> : null}
          <Switch checked={!plugin.disabled} disabled={busy || readOnly} title={switchTitle}
            label={`${title}（${plugin.removed ? '已标记删除' : plugin.disabled ? '已停用' : '启用中'}）`}
            onToggle={() => { toggle(plugin) }} />
        </div>
      </div>
    </li>
  }

  /** 单条插件的详情页:行尾动作与列表视图完全一致(开关/两击删除),只是布局换成详情。 */
  const detailOf = (plugin: PluginRowView): React.JSX.Element => {
    const meta = PLUGIN_META[plugin.id]
    const title = titleOf(plugin)
    const busy = busyId === plugin.id
    const badges = plugin.redLine
      ? <span className="ea-pill danger">红线</span>
      : plugin.removed
        ? <span className="ea-pill warn">重启后卸载</span>
        : plugin.disabled ? <span className="ea-pill neutral">已停用</span> : null
    const actions = plugin.redLine
      ? <Switch checked disabled label={`${title}（治理红线，不可停用）`} title="治理红线，不可停用" onToggle={() => {}} />
      : <>
        {!plugin.removed && !readOnly ? <ArmedDelete busy={busy} onConfirm={() => { remove(plugin) }} /> : null}
        <Switch checked={!plugin.disabled} disabled={busy || readOnly}
          title={readOnly ? '只读:仅管理员可启停内置插件' : plugin.removed ? '已标记删除，打开开关可撤销删除恢复挂载' : plugin.disabled ? '启用（重启容器后生效）' : '停用（重启容器后生效）'}
          label={`${title}（${plugin.removed ? '已标记删除' : plugin.disabled ? '已停用' : '启用中'}）`}
          onToggle={() => { toggle(plugin) }} />
      </>
    const subject: PluginDetailSubject = {
      builtinId: plugin.id,
      title,
      description: meta?.desc ?? plugin.id,
      badges,
      actions,
    }
    return <PluginDetailView subject={subject} onBack={() => { setOpened(undefined) }} backLabel="返回插件列表" />
  }

  const redline = plugins.filter(p => p.redLine)
  const toggleable = plugins.filter(p => !p.redLine)
  const openedPlugin = opened === undefined ? undefined : plugins.find(p => p.id === opened)

  if (openedPlugin !== undefined) {
    return <div data-eterna-access-root>
      {detailOf(openedPlugin)}
      <p className={note.ok ? 'ea-ok' : 'ea-err'} aria-live="polite" style={{ marginTop: 10 }}>{note.text}</p>
    </div>
  }

  return <div data-eterna-access-root>
    <p className="ea-lead">{readOnly
      ? '恒灵 L1 插件清单(只读)。启停与卸载仅管理员可操作。治理/审计/出网/门禁为红线，任何人不可停用。'
      : '恒灵 L1 插件的停用与卸载（admin）。停用可随时恢复；删除为永久卸载，重启容器生效，重新打开开关可撤销。治理/审计/出网/门禁为红线，不可停用。'}</p>
    {!loaded ? <p className="ea-hint">加载中…</p> : <div>
      <section className="ea-group">
        <div className="ea-group-head">
          <h3 className="ea-group-title">治理基座</h3>
          <span className="ea-group-hint">红线插件不可停用</span>
        </div>
        <ul className="ea-cards">{redline.map(row)}</ul>
      </section>
      <section className="ea-group">
        <div className="ea-group-head">
          <h3 className="ea-group-title">恒灵功能插件</h3>
        </div>
        <ul className="ea-cards">{toggleable.map(row)}</ul>
      </section>
      <SharedSection />
    </div>}
    <p className={note.ok ? 'ea-ok' : 'ea-err'} aria-live="polite" style={{ marginTop: 10 }}>{note.text}</p>
  </div>
}
