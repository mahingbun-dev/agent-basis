// EternaAgent 个人 UI 插件最小模板 · 客户端半边(手写工件,免构建)。
//
// 契约(2026-11-30):
// - 整份文件是宿主壳的闭包工厂工件:执行时只注册 factory,不产生副作用;
//   apply 由 access 的 UI 宿主在 loader.create 时调用。
// - id 必须是 "__ETERNA_TENANT_MODULE_ID__":个人/共享层服务时改写为
//   eterna-tenant/<pluginId>;一键发布时改写为市场包名。
// - 业务自引用用 "__ETERNA_TENANT_PLUGIN_ID__"(调自家数据面时要用)。
// - 只 allowlist 平台基线模块可 require:react / react-dom / cordis / zod /
//   @deepseek-ai/dsh-client-{store,ui-slots,ui-primitives,ui-dockkit} 等;
//   其它依赖请自行打包进本文件。设置类功能一律 settings.section(铁律,不建独立页)。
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

    // 样式用 v4 令牌 + 阶梯圆角(子 = 父 − 内距);禁字面色值。
    const boxStyle = {
      display: 'grid',
      gap: 8,
      padding: 12,
      borderRadius: 'var(--et-radius-md, 12px)',
      background: 'var(--et-surface-2, transparent)',
      color: 'var(--et-text-default, inherit)',
    }

    function ExampleSection() {
      const [text, setText] = React.useState('加载中…')
      React.useEffect(() => {
        let alive = true
        callHttp('hello', { name: '世界' })
          .then((value) => { if (alive) setText(value && value.message ? value.message : '已连通') })
          .catch((error) => { if (alive) setText(`加载失败:${error instanceof Error ? error.message : String(error)}`) })
        return () => { alive = false }
      }, [])
      return h('section', { style: boxStyle, 'data-eterna-personal-ui': PLUGIN_ID },
        h('h3', { style: { margin: 0, fontWeight: 600 } }, '个人 UI 插件示例'),
        h('p', { style: { margin: 0 } }, text),
        h('p', { style: { margin: 0, color: 'var(--et-text-weak, inherit)' } }, '改 lib/client.js 刷新页面即生效;改 index.js 需重新安装。'))
    }

    function apply(ctx) {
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
