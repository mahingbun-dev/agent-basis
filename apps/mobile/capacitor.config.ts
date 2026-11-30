/**
 * Capacitor 原生壳配置(56 号 §10)。
 *
 * 形态:**WebView 直接加载产品源**,不做本地打包。理由是「功能完全一致」——
 * 产品是同一套 Web 客户端(约 50 个上游 UI 插件 + 13 个自研插件面全经上游 slot 渲染),
 * 原生重写无法承载;而把客户端打进壳里就变成两套部署物,服务端一升级壳就过期。
 *
 * 同源收益:加载远端 URL 时 Cookie 是第一方上下文,WebSocket 与鉴权链路与浏览器
 * 完全一致,零改造(这也是不选「本地资源 + API 跨域」方案的原因——服务端没有 CORS)。
 *
 * 服务器地址构建期内置(内部分发,不分发到商店)。改地址不改代码:
 *   ETERNA_APP_SERVER_URL=https://host:port npm run build:android
 * 校验见 scripts/check-config.mjs(https 强制,除非显式 ETERNA_APP_ALLOW_CLEARTEXT=1)。
 */

/** @type {import('@capacitor/cli').CapacitorConfig} */
const config = {
  appId: process.env.ETERNA_APP_ID ?? 'cn.eternity.electricity.eterna',
  appName: process.env.ETERNA_APP_NAME ?? '恒灵',
  webDir: 'web-dist',

  server: {
    // 产品源:App 打开即登录页/会话页,与浏览器访问同一地址。
    url: process.env.ETERNA_APP_SERVER_URL ?? 'https://eternity-electricity.cn:3210',
    // 保持 https scheme:Android WebView 在 http 下会拒 secure cookie,
    // 且混合内容策略会拦 wss。
    androidScheme: 'https',
    // 仅本地联调时设置(ETERNA_APP_ALLOW_CLEARTEXT=1)。生产为 https,不需要。
    cleartext: process.env.ETERNA_APP_ALLOW_CLEARTEXT === '1',
  },

  android: {
    // 允许 http 明文仅当显式开启(同上);生产 false。
    allowMixedContent: false,
    // webContentsDebuggingEnabled 刻意不写:Capacitor 的缺省值是 isDebug
    // (CapConfig.java:286),显式 false 会把 debug 包的远程调试也关掉。
  },

  ios: {
    // 内容内距由 Web 层(--et-kb-overlap + safe-area)统一处理时用 none;
    // 这里选 native:native 让 WebView 随键盘收缩,滚动与光标跟随交给系统,
    // 手感最好。Web 层同时监听 Keyboard 插件事件(env.ts),两种模式自适应。
    contentInset: 'never',
    // 允许访问的导航域:只放产品源本身,站外链接交系统浏览器(share/open)。
    limitsNavigationsToAppBoundDomains: false,
  },

  plugins: {
    Keyboard: {
      // 键盘弹出时 WebView 收缩(native)。Web 层据此隐藏底部导航,
      // 避免导航条压在键盘上方吃掉 52px 消息区。
      resize: 'native',
      resizeOnFullScreen: true,
    },
    StatusBar: {
      // 状态栏跟随页面主题;overlay=false 让内容在状态栏下方开始,
      // 安全区仍由 env(safe-area-inset-top) 承担。
      overlaysWebView: false,
      style: 'DEFAULT',
    },
  },
}

export default config
