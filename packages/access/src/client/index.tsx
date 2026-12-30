/**
 * access 客户端半边:产品内功能走原生扩展点。
 * - 设置弹窗分区(settings.section):「账号」(所有人:资料合并保存+密码独立)、
 *   「用户管理」(仅 admin)
 * - 右侧「插件」页(plugins.tab slot):「我的插件」(全员可操作) +「恒灵插件」
 *   (全员可见;T6.2 起非 admin 只读——服务端写端点仍 admin 强制)
 * - 上游设计宣言:adding a setting never means editing the shell
 *   (dsh-client-ui-settings contract/slots.d.ts);AGENTS.md 前端与产品形态铁律
 * - 数据走同源 /access/api/*(Host 半边提供,eterna_session cookie 自动携带)
 */
import { FileActions, type FileMenus } from './file-actions.tsx'
import { AccountSection, UsersSection } from './sections.tsx'
import { MyPluginsTab, NotificationsSection, ApprovalQueueSection } from './my-plugins-section.tsx'
import { ManageTab } from './plugins-manager.tsx'
import { DirectoryTreeFlow } from './directory-tree.tsx'
import { ModelMenu } from './model-menu.tsx'
import { findModelTrigger } from './model-trigger.ts'
import { ThinkingFeedbackActions, type ThinkingFeedbackInjected } from './thinking-feedback.tsx'
import { SessionBindingProbe, type SessionProbeProps } from './session-probe.tsx'
import { activeSessionId, isSubagentSession } from './session-bridge.ts'
import { AccountLauncher, type AccountLauncherInjected } from './account-menu.tsx'
import { installLinkOpeningDefault } from './link-opening.ts'
import { applyPluginPageRole } from './plugin-page-guard.ts'
import { ApprovalCards } from './approval-card.tsx'
import { QuestionCards } from './question-card.tsx'
import { McpNavIcon, McpServersPage } from './mcp-servers-section.tsx'
import { MCP_LOCALES } from './mcp-servers-locales.ts'
import { SkillsNavIcon, SkillsPage } from './skills-section.tsx'
import { SKILL_LOCALES } from './skills-locales.ts'
import { openSettingsSection } from './settings-nav.ts'
import { startTenantUi, type TenantUiContext } from './tenant-ui-host.ts'
import { createTenantRunBridgeFor, TENANT_RUN_SERVICE_ID } from './tenant-run.ts'
import { RELEASE_NOTES_SECTION_ID, ReleaseNotesOverlay, ReleaseNotesSection, type ReleaseNotesInjected } from './release-notes.tsx'
import { VersionUpdateBanner, type VersionWatchInjected } from './version-watch.tsx'
/* React 基础件走 /react 子路径：根入口必须留纯 .ts（服务端 strip-only） */
import { DecisionLayer } from '@eterna/ui/react'
import { injectAccessStyles } from './styles.ts'
import { api } from './api.ts'

/** 「使用统计」面板 id(与 @eterna/usage-stats 的 main/sidebar key 一致)。 */
const USAGE_PANEL_ID = 'eterna-usage-stats'

// 'sessions'=api-session-controller 的 ClientSessions(reflect.provide('sessions')):
// 模型抽屉回显的投影写面(projectionStore(sessionId).apply)。2026-11-11 曾连同
// 'remote' 一起加导致 entry 静默不激活——根因在 'remote' 键(未定位),单独 'sessions'
// 由本轮构建验证;若激活回归失败先撤此项。
// 'configForms'=设置域基础服务(dsh-client-ui-settings ConfigForms):网页链接默认
// 打开方式联动(link-opening.ts)经它读写 ui-chat 命名空间,与设置行同一写面。
export const inject = ['slots', 'locale', 'theme', 'layout', 'uiWorkspace', 'sessions', 'configForms']

const NS = 'eterna-access'

/**
 * 「技能」/「MCP 服务器」页 id(sidebar.panellist 条目 id = main keyed 槽 key)。
 * 2026-11-26 用户裁定:两页从设置分区迁到左侧入口(与「插件」同级的整页形态)。
 */
const SKILLS_PANEL_ID = `${NS}.skills`
const MCP_PANEL_ID = `${NS}.mcp-servers`
const LOCALES: Record<string, Record<string, string>> = {
  zh: {
    'section.account': '账号',
    'section.users': '用户管理',
    'tab.manage': '恒灵插件',
    'section.myPlugins': '我的插件',
    'section.notifications': '消息与审批',
    'section.releaseNotes': '更新记录',
    'releaseNotes.released': ' 发布',
    'releaseNotes.review': '回看',
    'releaseNotes.close': '关闭更新说明',
    'releaseNotes.lead': '本次更新共 {count} 页，可用左右方向键翻页。',
    'releaseNotes.pageOf': '第 {page} 页，共 {total} 页：{title}',
    'releaseNotes.pager': '幻灯片进度',
    'releaseNotes.goPage': '跳到第 {page} 页',
    'releaseNotes.skip': '以后再看',
    'releaseNotes.prev': '上一页',
    'releaseNotes.next': '下一页',
    'releaseNotes.done': '知道了',
    'releaseNotes.skipToast': '可在 设置 → 更新记录 重新查看',
    'releaseNotes.imageUnavailable': '图片暂不可用，文字说明仍完整',
    'releaseNotes.sectionHint': '每次发布后在此保留完整记录；点任意版本可回看。',
    'releaseNotes.sectionEmpty': '暂无更新记录',
    'releaseNotes.sectionFailed': '更新记录读取失败，请稍后重试',
    'releaseNotes.unread': '本版未读',
    'releaseNotes.view': '查看',
    // 服务更新提示(2026-12-01):服务端部署后旧标签页的远程通道失效,提示刷新。
    'version.updated': '服务已更新到',
    'version.refresh': '刷新页面',
    'version.dismiss': '关闭更新提示',
    'section.approvalQueue': '审批队列',
    // 思考强度显式反馈(2026-11-18 V2):assistant 动作条两枚轻按钮
    'thinking.less': '想浅点',
    'thinking.more': '想深点',
    'thinking.lessDone': '已调浅',
    'thinking.moreDone': '已调深',
    'thinking.failed': '提交失败',
    'thinking.lessAria': '这条回答思考过多，下一轮想浅一点',
    'thinking.moreAria': '这条回答思考不足，下一轮想深一点',
    'account.loading': '加载中…',
    'account.passwordToggle': '切换密码可见性',
    'account.passwordToggleTitle': '显示/隐藏密码',
    'account.profile': '个人资料',
    'account.nickname': '昵称',
    'account.save': '保存更改',
    'account.saving': '保存中…',
    'account.unchanged': '资料未改动',
    'account.willUpdateBoth': '将更新昵称与头像',
    'account.willUpdateAvatar': '将更新头像',
    'account.willUpdateNick': '将更新昵称',
    'account.saved': '已保存',
    'account.saveFailed': '保存失败',
    'account.avatarReadFailed': '图片读取失败',
    'account.passwordCard': '修改密码',
    'account.passwordNote': '修改后本机保持登录，其他设备需重新登录。',
    'account.oldPassword': '旧密码',
    'account.newPassword': '新密码',
    'account.newPasswordPlaceholder': '至少 8 位',
    'account.confirmPassword': '确认新密码',
    'account.confirmPlaceholder': '再次输入新密码',
    'account.changePassword': '修改密码',
    'account.passwordMismatch': '两次输入的新密码不一致',
    'account.passwordChanged': '密码已修改，其他设备需重新登录',
    'account.passwordChangeFailed': '修改失败',
    'companion.title': '浏览器执行面',
    'companion.desc': '让你的浏览器成为 Agent 的执行面：安装扩展后，Agent 可在你登录过的页面上代你操作（数据与登录态都不离开你的浏览器）。一台电脑一条令牌——多台电脑各加一次，互不抢座。',
    'companion.loading': '读取中…',
    'companion.empty': '还没有添加设备。点「添加这台电脑」为本机生成令牌，再把令牌填进扩展。',
    'companion.copied': '已复制',
    'companion.copy': '复制令牌',
    'companion.guide': '安装指引 ↗',
    'companion.readFailed': '读取失败',
    'companion.add': '添加这台电脑',
    'companion.added': '设备已添加，请把令牌填入这台电脑的扩展',
    'companion.addFailed': '添加失败',
    'companion.executing': '执行设备',
    'companion.online': '在线',
    'companion.offline': '离线',
    'companion.setExecuting': '设为执行设备',
    'companion.selectedOk': '已切换执行设备',
    'companion.selectFailed': '切换失败',
    'companion.rotate': '重置令牌',
    'companion.rotateConfirm': '再点一次确认',
    'companion.rotateAria': '重置这台设备的令牌',
    'companion.rotated': '令牌已重置，该设备需重新填写',
    'companion.rotateFailed': '重置失败',
    'companion.remove': '移除',
    'companion.removeConfirm': '确认移除?',
    'companion.removed': '设备已移除',
    'companion.removeFailed': '移除失败',
    'users.lead': '添加用户（重名自动追加数字后缀；默认昵称=账号、头像=昵称首字母）。',
    'users.account': '账号',
    'users.password': '密码（至少 8 位）',
    'users.roleUser': '普通用户',
    'users.roleApprover': '审批人',
    'users.roleAdmin': '管理员',
    'users.add': '添加',
    'users.nickname': '昵称',
    'users.role': '角色',
    'users.createdAt': '创建时间',
    'users.current': '当前登录',
    'users.delete': '删除',
    'users.deleteConfirm': '确认删除?',
    'users.created': '用户 {account} 已创建',
    'users.createdSuffix': '用户已创建，账号为 {account}（重名自动后缀）',
    'users.createFailed': '创建失败',
    'users.roleChangeFailed': '角色变更失败',
    'users.deleted': '用户已删除，其会话已失效',
    'users.deleteFailed': '删除失败',
    'users.cleanupPartial': '主体已移除，部分清理未完成：{reason}。请重试清理',
    'users.cleanupUnknown': '关联数据残留（个人技能或 companion 令牌）',
    'users.cleanupRetry': '重试清理',
    'users.cleanupRetrySuccess': '清理重试完成',
    'users.deleteRetry': '重试删除',
    'plugins.hint': '个人插件仅本人可见可用;启停与安装即时生效,无需重启。创造模式里开发的插件,点「扫描 plugins 目录」即可导入;好用的插件可发起「转内置」给全团队使用(管理员审批,即刻生效)。',
    'plugins.empty': '还没有安装个人插件',
    'plugins.groupInstalled': '已安装',
    'plugins.groupInstall': '安装新插件',
    'plugins.groupInstallHint': '扫描个人目录,或按名称安装',
    'plugins.count': '{count} 个',
    'plugins.enabled': '已启用',
    'plugins.disabled': '已停用(未装载)',
    'plugins.pillEnabled': '已启用',
    'plugins.pillDisabled': '已停用',
    'plugins.promoted': '已转内置',
    'plugins.promote': '转内置',
    'plugins.promotedDesc': '团队共享版已接管,全员可用',
    'plugins.promotedHint': '个人副本已退场 · 到「恒灵插件 → 共享工具」管理',
    'plugins.promoteSubmitted': '已提交转内置申请,进入管理员审批流程;通过后自动生效,无需重复提交。',
    'plugins.promotePending': '转内置待审批',
    'plugins.promotePendingHint': '转内置申请审批中,通过后自动全员生效',
    'plugins.delete': '删除',
    'plugins.deleteConfirm': '确认删除?',
    'plugins.namePlaceholder': '插件名(如 hello)',
    'plugins.nameLabel': '插件名',
    'plugins.dirPlaceholder': 'plugins 下的目录名',
    'plugins.dirLabel': '插件目录名',
    'plugins.install': '安装',
    'plugins.actionFailed': '操作失败',
    'plugins.mountedTools': '已装载 {count} 个工具',
    'plugins.mountFailed': '装载失败',
    'plugins.ui': '含界面',
    'plugins.uiLoaded': '界面已加载',
    'plugins.uiFailed': '界面加载失败',
    'plugins.scan': '扫描 plugins 目录',
    'plugins.scanEmpty': '未发现待安装的插件目录',
    'plugins.viewDetail': '查看详情',
    'plugins.backToList': '返回插件列表',
    'notifications.title': '消息与审批',
    'notifications.unread': '({count} 未读)',
    'notifications.empty': '暂无消息',
    'notifications.mine': '我的申请',
    'notifications.pending': '待审批',
    'notifications.approved': '已通过',
    'notifications.rejected': '已驳回',
    'notifications.readAll': '全部标为已读',
    'approval.title': '审批队列',
    'approval.empty': '暂无待审批请求',
    'approval.notePlaceholder': '意见(可选)',
    'approval.noteLabel': '审批意见',
    'approval.applicant': '申请人',
    'approval.approve': '通过',
    'approval.reject': '驳回',
    'menu.open': '账户菜单',
    'menu.label': '账户菜单',
    'menu.account': '账户',
    'menu.settings': '偏好设置',
    'menu.language': '界面语言',
    'menu.theme': '界面主题',
    'menu.theme.dark': '深色',
    'menu.theme.light': '浅色',
    'menu.theme.system': '跟随系统',
    'menu.usage': '使用统计',
    'menu.signOut': '断开连接',
    'menu.signingOut': '正在断开…',
    'menu.confirmTitle': '断开当前连接？',
    'menu.confirmText': '断开后需要重新登录才能继续使用工作区，本地文件不会被删除。',
    'menu.cancel': '取消',
    'menu.copyId': '复制账户 ID',
    'menu.copied': '已复制',
    'menu.admin': '管理员',
    ...MCP_LOCALES.zh,
    ...SKILL_LOCALES.zh,
  },
  en: {
    'section.account': 'Account',
    'section.users': 'Users',
    'tab.manage': 'Eterna Plugins',
    'section.myPlugins': 'My Plugins',
    'section.notifications': 'Notifications',
    'section.releaseNotes': 'Release notes',
    'releaseNotes.released': ' released',
    'releaseNotes.review': 'Reviewing',
    'releaseNotes.close': 'Close release notes',
    'releaseNotes.lead': 'This release note has {count} pages; use the left and right arrow keys to page.',
    'releaseNotes.pageOf': 'Page {page} of {total}: {title}',
    'releaseNotes.pager': 'Slide progress',
    'releaseNotes.goPage': 'Go to page {page}',
    'releaseNotes.skip': 'Later',
    'releaseNotes.prev': 'Previous',
    'releaseNotes.next': 'Next',
    'releaseNotes.done': 'Got it',
    'releaseNotes.skipToast': 'You can revisit it in Settings → Release notes',
    'releaseNotes.imageUnavailable': 'Image unavailable; the text description is complete',
    'releaseNotes.sectionHint': 'Every release is kept here; click any version to review it.',
    'releaseNotes.sectionEmpty': 'No release notes yet',
    'releaseNotes.sectionFailed': 'Failed to load release notes; try again later',
    'releaseNotes.unread': 'Unread',
    'releaseNotes.view': 'View',
    'version.updated': 'Server updated to',
    'version.refresh': 'Refresh page',
    'version.dismiss': 'Dismiss update notice',
    'section.approvalQueue': 'Approvals',
    'account.loading': 'Loading…',
    'account.passwordToggle': 'Toggle password visibility',
    'account.passwordToggleTitle': 'Show or hide password',
    'account.profile': 'Profile',
    'account.nickname': 'Nickname',
    'account.save': 'Save changes',
    'account.saving': 'Saving…',
    'account.unchanged': 'No changes',
    'account.willUpdateBoth': 'Nickname and avatar will be updated',
    'account.willUpdateAvatar': 'Avatar will be updated',
    'account.willUpdateNick': 'Nickname will be updated',
    'account.saved': 'Saved',
    'account.saveFailed': 'Save failed',
    'account.avatarReadFailed': 'Could not read image',
    'account.passwordCard': 'Change password',
    'account.passwordNote': 'This device stays signed in; other devices will need to sign in again.',
    'account.oldPassword': 'Current password',
    'account.newPassword': 'New password',
    'account.newPasswordPlaceholder': 'At least 8 characters',
    'account.confirmPassword': 'Confirm new password',
    'account.confirmPlaceholder': 'Re-enter new password',
    'account.changePassword': 'Change password',
    'account.passwordMismatch': 'The new passwords do not match',
    'account.passwordChanged': 'Password changed; other devices must sign in again',
    'account.passwordChangeFailed': 'Could not change password',
    'companion.title': 'Browser executor',
    'companion.desc': 'Turn your browser into the Agent executor. After installing the extension, the Agent can act on pages where you are signed in without moving your data or session out of the browser. One token per computer — add each computer separately; they no longer compete for the same slot.',
    'companion.loading': 'Loading…',
    'companion.empty': 'No devices yet. Choose "Add this computer" to generate a token for it, then paste the token into the extension.',
    'companion.copied': 'Copied',
    'companion.copy': 'Copy token',
    'companion.guide': 'Install guide ↗',
    'companion.readFailed': 'Could not load',
    'companion.add': 'Add this computer',
    'companion.added': 'Device added — paste the token into the extension on this computer',
    'companion.addFailed': 'Could not add device',
    'companion.executing': 'Executor',
    'companion.online': 'Online',
    'companion.offline': 'Offline',
    'companion.setExecuting': 'Set as executor',
    'companion.selectedOk': 'Executor switched',
    'companion.selectFailed': 'Could not switch',
    'companion.rotate': 'Reset token',
    'companion.rotateConfirm': 'Click again to confirm',
    'companion.rotateAria': 'Reset the token of this device',
    'companion.rotated': 'Token reset — this device must be reconfigured',
    'companion.rotateFailed': 'Could not reset token',
    'companion.remove': 'Remove',
    'companion.removeConfirm': 'Confirm remove?',
    'companion.removed': 'Device removed',
    'companion.removeFailed': 'Could not remove device',
    'users.lead': 'Add a user (duplicate accounts get a numeric suffix; nickname defaults to the account and avatar to its first letter).',
    'users.account': 'Account',
    'users.password': 'Password (at least 8 characters)',
    'users.roleUser': 'User',
    'users.roleApprover': 'Approver',
    'users.roleAdmin': 'Admin',
    'users.add': 'Add',
    'users.nickname': 'Nickname',
    'users.role': 'Role',
    'users.createdAt': 'Created',
    'users.current': 'Current session',
    'users.delete': 'Delete',
    'users.deleteConfirm': 'Confirm delete?',
    'users.created': 'User {account} created',
    'users.createdSuffix': 'User created as {account} (suffix added for duplicate)',
    'users.createFailed': 'Could not create user',
    'users.roleChangeFailed': 'Could not change role',
    'users.deleted': 'User deleted; their sessions were revoked',
    'users.deleteFailed': 'Could not delete user',
    'users.cleanupPartial': 'User removed, but some cleanup did not finish: {reason}. Please retry cleanup',
    'users.cleanupUnknown': 'leftover related data (personal skills or companion tokens)',
    'users.cleanupRetry': 'Retry cleanup',
    'users.cleanupRetrySuccess': 'Cleanup retry finished',
    'users.deleteRetry': 'Retry delete',
    'plugins.hint': 'Personal plugins are visible only to you; install, enable and disable take effect immediately without restart. Plugins developed in creator mode can be imported via "Scan plugins directory"; useful ones can be promoted for the whole team (admin approval, immediate).',
    'plugins.empty': 'No personal plugins installed',
    'plugins.groupInstalled': 'Installed',
    'plugins.groupInstall': 'Install a plugin',
    'plugins.groupInstallHint': 'Scan your plugins directory or install by name',
    'plugins.count': '{count}',
    'plugins.enabled': 'Enabled',
    'plugins.disabled': 'Disabled (not mounted)',
    'plugins.pillEnabled': 'Enabled',
    'plugins.pillDisabled': 'Disabled',
    'plugins.promoted': 'Promoted',
    'plugins.promote': 'Promote',
    'plugins.promotedDesc': 'Taken over by the team-wide shared copy',
    'plugins.promotedHint': 'Personal copy retired · manage under Plugins → Shared tools',
    'plugins.delete': 'Delete',
    'plugins.deleteConfirm': 'Confirm delete?',
    'plugins.namePlaceholder': 'Plugin name (e.g. hello)',
    'plugins.nameLabel': 'Plugin name',
    'plugins.dirPlaceholder': 'Directory under plugins',
    'plugins.dirLabel': 'Plugin directory',
    'plugins.install': 'Install',
    'plugins.actionFailed': 'Action failed',
    'plugins.mountedTools': '{count} tools mounted',
    'plugins.mountFailed': 'Mount failed',
    'plugins.ui': 'With UI',
    'plugins.uiLoaded': 'UI loaded',
    'plugins.uiFailed': 'UI failed to load',
    'plugins.scan': 'Scan plugins directory',
    'plugins.scanEmpty': 'No unregistered plugin directories found',
    'plugins.viewDetail': 'View details for',
    'plugins.backToList': 'Back to plugin list',
    'notifications.title': 'Notifications & approvals',
    'notifications.unread': ' ({count} unread)',
    'notifications.empty': 'No notifications',
    'notifications.mine': 'My requests',
    'notifications.pending': 'Pending',
    'notifications.approved': 'Approved',
    'notifications.rejected': 'Rejected',
    'notifications.readAll': 'Mark all as read',
    'approval.title': 'Approval queue',
    'approval.empty': 'No pending requests',
    'approval.notePlaceholder': 'Note (optional)',
    'approval.noteLabel': 'Approval note',
    'approval.applicant': 'Requester',
    'approval.approve': 'Approve',
    'approval.reject': 'Reject',
    'menu.open': 'Account menu',
    'menu.label': 'Account menu',
    'menu.account': 'Account',
    'menu.settings': 'Preferences',
    'menu.language': 'Language',
    'menu.theme': 'Appearance',
    'menu.theme.dark': 'Dark',
    'menu.theme.light': 'Light',
    'menu.theme.system': 'System',
    'menu.usage': 'Usage',
    'menu.signOut': 'Disconnect',
    'menu.signingOut': 'Disconnecting…',
    'menu.confirmTitle': 'Disconnect this session?',
    'menu.confirmText': 'You will need to sign in again to use this workspace. Local files are not deleted.',
    'menu.cancel': 'Cancel',
    'menu.copyId': 'Copy account ID',
    'menu.copied': 'Copied',
    'menu.admin': 'Admin',
    ...MCP_LOCALES.en,
    ...SKILL_LOCALES.en,
  },
}


interface AccessClientContext {
  inject?(services: string[], callback: (child: { contextMenus?: FileMenus; slots: AccessClientContext['slots'] }) => void): unknown
  readonly slots: {
    inject(slot: string, contribute: () => (() => void) | Generator<() => void>): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
    /** 已注册条目读面(slot registry 公开 API;用于取设置壳 store 座位)。 */
    entries?(slot: string): readonly { readonly store?: unknown }[]
  }
  readonly locale: {
    register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(ns: string): (key: string) => string
    getLocale(): { readonly active: string; readonly locales: readonly { readonly id: string; readonly label: string }[] }
    setLocale(id: string): void
  }
  /** 官方主题服务(浅/深/跟随系统;设置行同一写面)。 */
  readonly theme: {
    getTheme(): { readonly preference: string }
    setTheme(id: string): void
  }
  /** 主面板切换(「使用统计」跳转既有用量面板;rc.5 ILayout 真名 selectPanel)。 */
  readonly layout: {
    selectPanel(key: string | null): void
  }
  /** P1-T5:目录数据面(listDirectory/createDirectory → /api/directoryPicker/*,守卫钳根)。 */
  readonly uiWorkspace?: {
    listDirectory(path: string | undefined, signal?: AbortSignal): Promise<unknown>
    createDirectory(path: string, name: string): Promise<string>
    /** 会话导航(上游 UiWorkspace;个人插件「在对话里执行」后切回对话用)。 */
    openSession?(sessionId: string): void
  }
  /** 模型抽屉回显写面(ClientSessions 结构子集;服务端投影 store 单键 apply)。 */
  readonly sessions?: {
    projectionStore?(sessionId: string): {
      apply?(key: string, value: unknown, seq: number): void
    } | undefined
    /** 会话列表快照(读取当前会话的 agentPreset 投影,供模型菜单按预设过滤)。 */
    readonly list?: {
      getSnapshot?(): {
        readonly byId?: Readonly<Record<string, { readonly projectionValues?: { readonly agentPreset?: unknown } } | undefined>>
      } | undefined
    }
    /**
     * 上游 ClientSessions:解析 subagent 地址(参谋/子代理子会话非普通会话)。
     * 与 ui-model-selection 的可用性门同源;旧壳缺席=不判。
     */
    subagentAddress?(sessionId: string): unknown
  }
  /** 设置域基础服务结构子集(link-opening.ts 消费面;服务缺席=联动跳过)。 */
  readonly configForms?: {
    get<T>(entryId: string): T
  }
  /** cordis 服务注册面(个人 UI 插件经它取「在对话里执行」桥;旧壳/测试可缺席)。 */
  provide?(name: string, value: unknown): () => void
}

export function apply(ctx: AccessClientContext): () => void {
  injectAccessStyles()
  const disposeLocale = ctx.locale.register(NS, LOCALES)
  const t = ctx.locale.bind(NS)

  // 账户区(原型):右上角身份胶囊迁到侧栏底部设置席位,头像+昵称入口向上展开
  // 账户菜单。settings.launcher 由 ui-settings-general 的 sidebar.settings 声明
  // (上游 ui-settings-account 在本仓库 profile 裁切,席位空置);注册后替代回落
  // 设置按钮,组件自带齿轮。语言/主题走官方服务,使用统计切既有主面板。
  const registerAccountLauncher = (): void => {
    ctx.slots.inject('settings.launcher', () => ctx.slots.register({
      name: 'settings.launcher',
      locale: NS,
      inject: (): AccountLauncherInjected => ({
        t,
        getLocale: () => ctx.locale.getLocale(),
        setLocale: (id: string) => { ctx.locale.setLocale(id) },
        getTheme: () => ctx.theme.getTheme(),
        setTheme: (id: string) => { ctx.theme.setTheme(id) },
        openUsage: () => {
          ctx.layout.selectPanel(USAGE_PANEL_ID)
          return true
        },
      }),
    }, AccountLauncher))
  }
  registerAccountLauncher()

  ctx.inject?.(['contextMenus', 'slots'], child => {
    const menus = child.contextMenus
    if (!menus) return
    child.slots.inject('sidebar.right.tab.files.actions', () => child.slots.register({
      name: 'sidebar.right.tab.files.actions',
      id: 'eterna-workspace-files',
      order: 10,
      inject: (sessionId: string) => ({ menus, sessionId }),
    }, FileActions))
  })

  // 思考强度显式反馈(2026-11-18 V2):assistant 消息动作条追加「想浅点/想深点」。
  // 原生 list slot(ui-chat 声明,scope=session,props=messageId);产品内不新开入口。
  // 会话 id 取自 slot 标准席位(ui-session 会话绑定下发的 props.sessionId,即渲染该条
  // 消息的会话),组件内才回退 localStorage 导航快照——两处不同源,勿各自换源。
  const registerThinkingFeedback = (): void => {
    ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
      name: 'conversation.chat.assistant-actions',
      id: `${NS}.thinking-feedback`,
      order: 60,
      locale: NS,
      inject: (): ThinkingFeedbackInjected => ({ t }),
    }, ThinkingFeedbackActions))
  }
  registerThinkingFeedback()

  // 会话绑定探针(2026-11-18 收尾):conversation.input.overlay(session 作用域 list)
  // 渲染 null,只把标准席位的 sessionId 写入会话桥——模型菜单/动作条据此取
  // 「真正渲染当前对话」的会话,不再只依赖 localStorage 导航快照。
  // 2026-11-25:按上游 subagentAddress 注入子会话判定——参谋面板等**子会话**
  // 的输入区同样渲染本槽位,若让它覆盖桥,主会话切模型会被宿主以
  // `session/agent-busy`(owned by subagent routing)拒绝。
  const registerSessionProbe = (): void => {
    ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
      name: 'conversation.input.overlay',
      id: `${NS}.session-probe`,
      order: 70,
      inject: (sessionId?: string): Pick<SessionProbeProps, 'subagent'> => ({
        subagent: isSubagentSession(ctx.sessions, sessionId),
      }),
    }, SessionBindingProbe))
  }
  registerSessionProbe()

  // 版本更新介绍(55 号):注册进 `shell.overlay`(layout 声明的 list/root 框级浮层槽,
  // 上游已有真对话框占用者)。槽只给席位,弹不弹由服务端数据决定——组件不弹时
  // 零尺寸常驻(关闭通知订阅不能随渲染消失)。读面失败/未登录一律静默。
  const registerReleaseNotes = (): void => {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: `${NS}.release-notes`,
      order: 80,
      locale: NS,
      inject: (): ReleaseNotesInjected => ({
        t,
        openSettingsSection: (id: string) => openSettingsSection(ctx.slots, id),
      }),
    }, ReleaseNotesOverlay))
  }
  registerReleaseNotes()

  // 服务更新提示(2026-12-01):同一 `shell.overlay` 席位的常驻轮询器。服务端部署后
  // 旧标签页的远程通道失效(Office 预览报「主机未启用文档预览服务」),这里以本页
  // 启动时的版本为基线,变了才弹「服务已更新到 vX」;不自动刷新,避免丢草稿。
  const registerVersionWatch = (): void => {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: `${NS}.version-watch`,
      order: 95,
      locale: NS,
      inject: (): VersionWatchInjected => ({ t }),
    }, VersionUpdateBanner))
  }
  registerVersionWatch()

  // 网页链接默认打开方式联动:自己的浏览器扩展在线且用户未显式选择过 → 默认走
  // 系统默认浏览器(见 link-opening.ts 头注;全程静默,失败不影响主流程)。
  void installLinkOpeningDefault({
    companion: () => api.companion(),
    status: async (relayBase, token) => {
      const res = await fetch(`${relayBase}/api/status?token=${encodeURIComponent(token)}`, { credentials: 'omit' })
      return await res.json() as { tokenConnected?: boolean }
    },
    chatSettings: ctx.configForms?.get<{ getSnapshot(): { value?: { linkOpening?: unknown } | undefined } | undefined; set(field: string, value: unknown): Promise<boolean> }>('ui-chat'),
  })

  // 决策层(2026-11-19,v4 §7a.2):工具审批 + 用户提问共用「贴输入卡顶边向上浮出」
  // 的席位——注册在 `conversation.input.overlay`(session 作用域 list),渲染在宿主
  // 输入卡的零高度锚点(.overlayAnchor)内。不再自挂 document.body + fixed top:16px
  // + z-index:10000:两张卡同屏必然重叠,且会压住宿主原生 toast(top:40px/1100)。
  // 数据仍走各自桥的浏览器半边(approval-bridge / question-bridge),因为多租户 mux
  // 下 waterfall 只发给 owner peer,上游卡片收不到请求。
  const registerDecisionLayer = (): void => {
    ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
      name: 'conversation.input.overlay',
      id: `${NS}.decision-layer`,
      order: 80,
      inject: () => ({ sessionId: undefined as string | undefined }),
    }, DecisionLayerSlot))
  }
  registerDecisionLayer()

  const registerSections = (role: 'admin' | 'user'): void => {
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: `${NS}.account`,
      order: 40,
      locale: NS,
      inject: () => ({ t }),
      label: () => t('section.account'),
    }, AccountSection))
    // 「更新记录」(55 号):全员可见、只读;点任意版本打开同一个遮罩。
    // 座位序取 45:origin/main 的 MCP 分区已占 42,不挪别人的序。
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: RELEASE_NOTES_SECTION_ID,
      order: 45,
      locale: NS,
      inject: () => ({ t }),
      label: () => t('section.releaseNotes'),
    }, ReleaseNotesSection))
    // T28(B14 个人层 UI):MCP 服务器页——admin 见「全局/管理员目录/我的服务器」,
    // 普通用户只见「我的服务器」;密钥 write-only。2026-11-26 用户裁定从设置分区
    // 迁到左侧入口(main + sidebar.panellist 同 key),页面形态与插件页一致。
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: MCP_PANEL_ID,
      locale: NS,
      inject: () => ({ t, role, configForms: ctx.configForms }),
    }, McpServersPage))
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: MCP_PANEL_ID,
      order: 26,
      locale: NS,
      label: () => t('section.mcpServers'),
    }, McpNavIcon))
    // 技能页(个人/共享):全员可见;个人可写,共享仅 admin 可写。同批复用左侧入口。
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: SKILLS_PANEL_ID,
      locale: NS,
      inject: () => ({ t, role }),
    }, SkillsPage))
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: SKILLS_PANEL_ID,
      order: 25,
      locale: NS,
      label: () => t('section.skills'),
    }, SkillsNavIcon))
    // P4-T6.4/T7A(2026-11-11):消息与审批(全员);审批队列(admin)。
    // 「我的插件」(2026-11-11 第三轮)移入侧栏插件页 plugins.tab——插件管理统一入口。
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: `${NS}.notifications`,
      order: 43,
      locale: NS,
      inject: () => ({ t }),
      label: () => t('section.notifications'),
    }, NotificationsSection))
    // 侧栏「插件」页:「我的插件」页签(全员——个人层发现/启停/安装/转内置)
    ctx.slots.inject('plugins.tab', () => ctx.slots.register({
      name: 'plugins.tab',
      id: `${NS}.my-plugins`,
      order: 30,
      locale: NS,
      inject: () => ({ t }),
      label: () => t('section.myPlugins'),
    }, MyPluginsTab))
    // 侧栏「插件」页:「恒灵插件」管理页签(T6.2 起全员注册——非 admin 只读)。
    // plugins.tab=upstream ui-plugin-manager 主面板声明的 list slot
    // (index.ts:140)。2026-11-11 第一轮曾误判 slot 名不匹配改注 settings.plugins.tab
    // ——实际当时整页被 pluginManager/listBundles 门控隐藏;mux 补授权后页面可达,
    // 本名即正确挂载。
    // T6.2(2026-11-24,用户裁定「任何角色都能进插件页、看到全部页签,只有『我的
    // 插件』可操作」):移出 admin 分支——读方法已对非 admin 放行(mux.ts
    // MARKET_MEMBER_METHODS),服务端写端点仍 admin 强制;本页签按角色注入
    // readOnly 决定给不给写控件。
    ctx.slots.inject('plugins.tab', () => ctx.slots.register({
      name: 'plugins.tab',
      id: `${NS}.manage`,
      order: 20,
      locale: NS,
      inject: () => ({ readOnly: role !== 'admin' }),
      label: () => t('tab.manage'),
    }, ManageTab))
    if (role === 'admin') {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: `${NS}.users`,
        order: 41,
        locale: NS,
        inject: () => ({ t }),
        label: () => t('section.users'),
      }, UsersSection))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: `${NS}.approval-queue`,
        order: 44,
        locale: NS,
        inject: () => ({ t }),
        label: () => t('section.approvalQueue'),
      }, ApprovalQueueSection))
    }
  }

  // 角色判定:未登录(401)不注册分区(登录页场景 client 不在应用壳内);admin 追加管理面。
  // T6.2:同时把角色写到 <html data-eterna-access-role> 并对非 admin 装只读守卫
  // (plugin-page-guard.ts:插件页写控件置灰+拦截;真正边界在服务端 403)。
  let disposePluginPageRole: (() => void) | undefined
  void fetch('/access/api/me', { credentials: 'same-origin' }).then(res => {
    if (!res.ok) return
    return res.json().then((me: { role?: string }) => {
      const role: 'admin' | 'user' = me.role === 'admin' ? 'admin' : 'user'
      disposePluginPageRole = applyPluginPageRole(role)
      registerSections(role)
    }).catch(() => {})
  }).catch(() => {})

  // P1-T5(2026-11-11):目录树工作区选择器——双洞 directoryFlow slot 同构注册
  // (沿上游 browse 注册形态:nested inject + generator;单洞无竞争——上游 browse
  // 客户端已由 patch 裁掉:禁 directory-picker auto 行 + insert host-browse 仅路由)。
  if (ctx.uiWorkspace !== undefined) {
    const uiWorkspace = ctx.uiWorkspace
    const injected = () => ({
      listDirectory: (path: string | undefined, signal?: AbortSignal) => uiWorkspace.listDirectory(path, signal),
      createDirectory: (path: string, name: string) => uiWorkspace.createDirectory(path, name),
    })
    ctx.slots.inject('conversation.hero.workspace.directoryFlow', () => ctx.slots.inject('sidebar.workspaces.directoryFlow', function* () {
      yield ctx.slots.register({
        name: 'conversation.hero.workspace.directoryFlow',
        inject: injected,
      }, DirectoryTreeFlow)
      yield ctx.slots.register({
        name: 'sidebar.workspaces.directoryFlow',
        inject: injected,
      }, DirectoryTreeFlow)
    }))
  }

  // 模型选择抽屉(2026-11-12 用户裁定:抽屉二级展开):
  // - 拦截模型触发按钮 click → 开自绘抽屉(供应商→模型二级;shift+click 保留上游菜单)
  // - 提交走同窗 RPC(信封同构上游 typert);回显=ctx.sessions 投影单键本地写
  //   (rename 先例;control 流投影帧在多用户 mux 环境不达=上游实时回显缺口根因)
  // - 「+ 新建会话」常驻可见(上游 hover-only CSS;access 全局样式强制)
  registerModelDrawer(ctx)

  // 个人/共享 UI 插件宿主(2026-11-30):惰性等 loader/modules 服务,再拉清单热加载。
  // 不写进静态 inject——服务缺席会让本插件整体等待激活(L10 教训)。
  const disposeTenantUi = startTenantUi(ctx as unknown as TenantUiContext)

  // 「在对话里执行」桥(2026-12-02):个人/共享 UI 插件拿它把一条指令当**用户消息**
  // 发进当前对话,由模型调用真工具——页面因此能「点一下就跑」,不必转内置(转内置
  // 只改可见范围,不改执行能力;生产会话曾把这点讲错)。桥本身不解释身份,会话归属
  // 由服务端 mux 策略按 `session/prompt` 资源绑定判定。旧壳缺 provide 时静默跳过。
  const disposeTenantRun = typeof ctx.provide === 'function'
    ? ctx.provide(TENANT_RUN_SERVICE_ID, createTenantRunBridgeFor({
        ...(ctx.sessions === undefined ? {} : { sessions: ctx.sessions }),
        ...(ctx.uiWorkspace === undefined ? {} : { uiWorkspace: ctx.uiWorkspace }),
        layout: ctx.layout,
      }))
    : undefined

  const disposeLocaleOriginal = disposeLocale
  return () => {
    try { disposeTenantUi() } catch { /* 尽力而为 */ }
    try { disposeTenantRun?.() } catch { /* 尽力而为 */ }
    try { disposePluginPageRole?.() } catch { /* 尽力而为 */ }
    disposeLocaleOriginal()
  }
}

/**
 * 决策层槽位（v4 §7a.2）：把审批卡与提问卡合成同一叠层。
 *
 * 顺序 = 到达顺序的近似：审批优先（阻塞工具执行），提问其次（阻塞模型继续）。
 * 队列折叠与信息流补偿由 `DecisionLayer` 负责（宽屏 2 张 / 窄屏 1 张 + 切换条）。
 */
function DecisionLayerSlot(props: { readonly sessionId?: string | undefined }): React.JSX.Element {
  const items = [
    <ApprovalCards key='approval' sessionId={props.sessionId} />,
    <QuestionCards key='question' sessionId={props.sessionId} />,
  ]
  return (
    <DecisionLayer
      items={items}
      moreLabel={n => `另有 ${String(n)} 项待拍板`}
      switchLabel={(index, total) => `第 ${String(index)}/${String(total)} 项 · 点击切换`}
    />
  )
}

/** 模型双面板菜单装配。React 渲染走壳注入的 react-dom/client(CJS external)。 */
function registerModelDrawer(ctx: AccessClientContext): void {
  // CJS 闭包 require(esbuild external 运行时由浏览器壳 PLATFORM_MODULES 供给);
  // 类型侧 react-dom/client 不在包 devDeps,局部面声明。
  const requireShim = require as unknown as (id: 'react-dom/client') => { createRoot(container: Element): { render(node: React.ReactElement): void; unmount(): void } }
  const { createRoot } = requireShim('react-dom/client')

  /**
   * 打开设置弹窗「模型」分区(2026-11-12:「管理模型」点击此前只 dismiss=空按钮)。
   *
   * 原生扩展点通路,不改壳:ui-settings-general 注册 `sidebar.settings` 时把设置壳
   * 的 store 座位钉成单例(index.ts:210-212 `create: () => shellInstance`),其
   * actions.openSection(id) 语义=「切换分区 + 打开面板」——正是上游给 onboarding
   * 协调器用的同一个动作(SettingsOnboardingOwnerProps.openSection)。
   * 分区 id='models' 由 ui-settings-models 注册(index.ts:138 settings.section)。
   * 返回 false=设置壳尚未注册(极早期或授权未到),调用方据此提示而非静默。
   */
  const openModelsSettings = (): boolean => {
    return openSettingsSection(ctx.slots, 'models')
  }

  let menuHost: HTMLDivElement | null = null
  let menuRoot: { render(node: React.ReactElement): void; unmount(): void } | null = null
  const closeMenu = (reason = 'unknown'): void => {
    // 取证(2026-11-12 用户报「点面板任意位置即消失」):记录关闭原因与调用栈。
    try {
      const w = window as unknown as { __menuCloseLog?: Array<{ reason: string; stack: string }> }
      w.__menuCloseLog = [...(w.__menuCloseLog ?? []), {
        reason,
        stack: (new Error().stack ?? '').split('\n').slice(1, 5).join(' | ').slice(0, 500),
      }]
    } catch { /* ignore */ }
    // 必须先 unmount(2026-11-12「一点面板就消失」根因):只 remove 宿主节点不卸载
    // React 树,组件 useEffect 清理永不执行→document 级 mousedown/keydown 监听器
    // 泄漏;残留监听器 rootRef 指向脱离文档的旧节点,contains 恒 false→下次面板
    // 一打开就被它在 mousedown 捕获阶段误判「点在外部」关掉(刷新后第一次正常、
    // 之后全坏=页面级累积泄漏的指纹)。
    try { menuRoot?.unmount() } catch { /* 宿主已移除等场景:尽力而为 */ }
    menuRoot = null
    menuHost?.remove(); menuHost = null
  }

  const readSessionPreset = (sessionId: string): string | undefined => {
    try {
      const raw = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.projectionValues?.agentPreset
      return typeof raw === 'string' && raw !== '' ? raw : undefined
    } catch { return undefined }
  }

  const openMenu = (sessionId: string, anchor: { x: number; y: number; width: number; top: number }): void => {
    closeMenu('reopen')
    menuHost = document.createElement('div')
    menuHost.setAttribute('data-eterna-model-menu-root', '')
    document.body.appendChild(menuHost)
    menuRoot = createRoot(menuHost)
    const agentPreset = readSessionPreset(sessionId)
    menuRoot.render(<ModelMenu
      sessionId={sessionId}
      {...(agentPreset === undefined ? {} : { agentPreset })}
      anchor={anchor}
      dismiss={closeMenu}
      openModelsSettings={openModelsSettings}
      applySelection={(sid, selected) => {
        try {
          const store = ctx.sessions?.projectionStore?.(sid)
          store?.apply?.('modelSelection', { lastUsed: selected, next: selected }, 2 ** 40)
        } catch { /* 回显尽力而为:服务端切换本身不受影响 */ }
      }}
    />)
  }

  const readCurrentSession = (): string | null => {
    try {
      const raw = localStorage.getItem('dsh.sessions.current')
      const parsed = raw === null ? null : JSON.parse(raw) as { sessionId?: string }
      return typeof parsed?.sessionId === 'string' ? parsed.sessionId : null
    } catch { return null }
  }

  /**
   * 取触发按钮**自己所属对话**的会话 id(2026-11-25):
   * 上游 ConversationContent 在每段对话的 body 上带 `data-conversation-session`,
   * 模型按钮就在该 body 的 composer 里。按 DOM 最近祖先解析,参谋面板/子代理聊天
   * 这类**嵌在同一页里的第二段对话**再怎么挂载都不会让主会话菜单拿错会话
   * (只靠会话桥的「最后写入者」时,子会话会把桥覆盖成 `…--adviser-N`)。
   * @param btn - 被劫持的模型触发按钮。
   * @returns 按钮所属对话的会话 id;结构不符(旧壳/浮层外挂)时 null。
   */
  const sessionIdOfComposer = (btn: Element): string | null => {
    const owner = btn.closest('[data-conversation-session]')
    const id = owner?.getAttribute('data-conversation-session') ?? null
    return id === '' ? null : id
  }

  const attach = (): void => {
    // 谓词收敛到 model-trigger.ts：空会话的触发按钮 aria 是「请选择模型」(未选模型),
    // 只匹配「选择模型」会让劫持装不上 → 点开的是上游原生菜单(不带 agentPreset,
    // 文生图预设下菜单里全是对话模型)。2026-12-01 生产实测。
    const btn = findModelTrigger()
    if (btn === undefined || btn.getAttribute('data-eterna-drawer-bound') === '1') return
    btn.setAttribute('data-eterna-drawer-bound', '1')
    btn.addEventListener('click', (e: MouseEvent) => {
      if (e.shiftKey) return // shift+click 保留上游菜单
      const sessionId = sessionIdOfComposer(btn) ?? activeSessionId() ?? readCurrentSession()
      if (sessionId === null) return
      e.stopImmediatePropagation()
      e.preventDefault()
      const r = btn.getBoundingClientRect()
      openMenu(sessionId, { x: r.x, y: r.y, width: r.width, top: r.y })
    }, true) // capture:先于上游 menu-open 处理器
  }
  attach()
  new MutationObserver(() => { attach() }).observe(document.body, { childList: true, subtree: true })
}
