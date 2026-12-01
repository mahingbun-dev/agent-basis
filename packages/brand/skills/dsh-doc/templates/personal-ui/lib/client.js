// EternaAgent 个人 UI 插件最小模板 · 客户端半边(手写工件,免构建)。
//
// 契约(2026-11-30;2026-12-02 补「在对话里执行」):
// - 整份文件是宿主壳的闭包工厂工件:执行时只注册 factory,不产生副作用;
//   apply 由 access 的 UI 宿主在 loader.create 时调用。
// - id 必须是 "__ETERNA_TENANT_MODULE_ID__":个人/共享层服务时改写为
//   eterna-tenant/<pluginId>;一键发布时改写为市场包名。
// - 业务自引用用 "__ETERNA_TENANT_PLUGIN_ID__"(调自家数据面时要用)。
// - 只 allowlist 平台基线模块可 require:react / react-dom / cordis / zod /
//   @deepseek-ai/dsh-client-{store,ui-slots,ui-primitives,ui-dockkit} 等;
//   其它依赖请自行打包进本文件。设置类功能一律 settings.section(铁律,不建独立页)。
//
// ⚠️ 页面能力边界(2026-12-02 定谳;不要再对用户说「纯前端不能执行,只能转内置」):
//   个人插件的 UI 半边是**完整客户端插件**,有两条真执行通路——
//   ① 自己写数据:callHttp() → 宿主半边 ctx.http(属主鉴权,直接读写,不经模型);
//   ② 用会话能力:runInChat() → access 提供的「在对话里执行」桥,把一句指令当作
//      用户消息发进当前对话,模型随即调用真工具——按钮因此能「点一下就跑」。
//   两条都不需要转内置:转内置只改变**谁看得见**,不改变能不能执行。
//   只有需要用户本人拍板的动作(审批、不可逆删除)才应停在确认这一步。
window.__ModuleLoader__.load({
  id: '__ETERNA_TENANT_MODULE_ID__',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')

    const PLUGIN_ID = '__ETERNA_TENANT_PLUGIN_ID__'
    const h = React.createElement

    /** 调插件自己的数据面(同源;会话 cookie 自动携带)。 */
    async function callHttp(path, args) {
      const response = await fetch('/access/api/my-plugins/http', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plugin: PLUGIN_ID, path, args }),
      })
      const payload = await response.json().catch(() => null)
      if (response.ok && payload !== null && payload.ok === true) return payload.value
      const message = payload !== null && typeof payload.error === 'string' ? payload.error : ''
      throw new Error(message !== '' ? message : `请求失败(${response.status})`)
    }

    // 「在对话里执行」桥:access 客户端 provide('eternaTenantRun', …),apply 时
    // ctx.get 取(缺席=旧壳/未装载:按钮降级报错,页面其余部分照常)。
    let runBridge
    /** 把一条指令当作用户消息发进当前对话,由模型调用真工具。 */
    async function runInChat(text) {
      if (runBridge === undefined) throw new Error('执行桥不可用:请刷新页面后重试')
      const result = await runBridge.run(text)
      if (result.ok !== true) throw new Error(result.message ?? '执行失败')
      return result
    }

    // 样式用 v4 令牌 + 阶梯圆角(子 = 父 − 内距);禁字面色值。
    const boxStyle = {
      display: 'grid',
      gap: 8,
      padding: 12,
      borderRadius: 'var(--et-radius-md, 12px)',
      background: 'var(--et-surface-2, transparent)',
      color: 'var(--et-text-default, inherit)',
    }
    const buttonStyle = {
      justifySelf: 'start',
      padding: '6px 12px',
      borderRadius: 'var(--et-radius-sm, 8px)',
      border: '1px solid var(--et-border-default, currentColor)',
      background: 'var(--et-surface-1, transparent)',
      color: 'var(--et-text-default, inherit)',
      cursor: 'pointer',
      font: 'inherit',
    }

    function ExampleSection() {
      const [text, setText] = React.useState('加载中…')
      const [running, setRunning] = React.useState(false)
      const [note, setNote] = React.useState('')
      const [failed, setFailed] = React.useState(false)
      React.useEffect(() => {
        let alive = true
        callHttp('hello', { name: '世界' })
          .then((value) => { if (alive) setText(value && value.message ? value.message : '已连通') })
          .catch((error) => { if (alive) setText(`加载失败:${error instanceof Error ? error.message : String(error)}`) })
        return () => { alive = false }
      }, [])

      // 点一下就在对话里跑:不复制、不粘贴、不用转内置。
      const onRun = () => {
        setRunning(true)
        setNote('')
        setFailed(false)
        runInChat('给世界打个招呼')
          .then(() => { setNote('已发送到对话,模型正在执行') })
          .catch((error) => { setFailed(true); setNote(error instanceof Error ? error.message : String(error)) })
          .finally(() => { setRunning(false) })
      }

      return h('section', { style: boxStyle, 'data-eterna-personal-ui': PLUGIN_ID },
        h('h3', { style: { margin: 0, fontWeight: 600 } }, '个人 UI 插件示例'),
        h('p', { style: { margin: 0 } }, text),
        h('button', {
          type: 'button',
          style: buttonStyle,
          'data-eterna-personal-run': '',
          disabled: running,
          onClick: onRun,
        }, running ? '执行中…' : '在对话里执行'),
        note === '' ? null : h('p', {
          style: { margin: 0, color: failed ? 'var(--et-danger, inherit)' : 'var(--et-text-weak, inherit)' },
        }, note),
        h('p', { style: { margin: 0, color: 'var(--et-text-weak, inherit)' } }, '改 lib/client.js 刷新页面即生效;改 index.js 需重新安装。'))
    }

    function apply(ctx) {
      // 执行桥惰性取:宿主与 access 的装载先后不定,取不到时按钮会报「刷新页面」。
      runBridge = typeof ctx.get === 'function' ? ctx.get('eternaTenantRun') : undefined
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'personal-ui-example.section',
        order: 90,
        label: () => '示例界面',
      }, ExampleSection))
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
