# `@eterna/app-mobile` — 移动端原生壳（Capacitor）

56 号 §10 的原生壳实现。**内部分发**，不上架商店。

## 形态：WebView 直接加载产品源

壳里不打包 Web 客户端，WebView 直接打开产品地址（默认 `https://eternity-electricity.cn:3210`）。

这不是偷懒，是「功能完全一致」的唯一实现路径：

- 产品是同一套 Web 客户端——约 50 个上游 DSH UI 插件 + 本仓库 13 个自研插件面，全部经上游 slot 渲染，
  还有个人插件与插件市场。原生重写承载不了这些界面。
- 把客户端打进壳里就变成两套部署物：服务端升级、插件装卸、个人插件安装，壳都得跟着重发，内部分发下
  等于每次更新都要重装 App。
- 同源加载让 Cookie 是第一方上下文，WebSocket 与鉴权链路与浏览器完全一致，零改造。若改成「本地资源 +
  API 跨域」，服务端没有 CORS 配置，需要另开一套鉴权面。

代价是离线不可用（产品本身的实时性要求也决定了这点）。

## 为什么不进 pnpm workspace

`packages/mobile`（`@eterna/mobile`，Web 层适配插件）与本文所在的 `apps/mobile`（原生壳）是两件事：

- `packages/mobile` 是**产品功能**，走 dsh 插件体系，随服务端部署。
- `apps/mobile` 是**分发容器**，走 Gradle / CocoaPods / Xcode，只在本机构建安装包。

Capacitor 的 iOS 侧用 SPM 引用 `node_modules` 里的本地包（`Package.swift` 里是相对路径），
Android 侧 Gradle 也需要真实目录。pnpm 的符号链接布局会让这两套构建系统解析错乱，因此本目录
**刻意不列入** `pnpm-workspace.yaml`，用独立的 npm 与自己的 `package-lock.json`。

## 构建

```bash
cd apps/mobile
npm install

# 校验服务器地址(改地址只改环境变量,不改代码)
ETERNA_APP_SERVER_URL=https://your.host:3210 npm run config:check

# Android(需要 JDK 17–21 与 Android SDK)
export JAVA_HOME=<jdk21>
export ANDROID_HOME=$HOME/Library/Android/sdk
npm run build:android        # → android/app/build/outputs/apk/debug/app-debug.apk

# iOS(需要完整 Xcode + iOS 运行时)
npm run build:ios            # → build/Build/Products/Debug-iphonesimulator/App.app
```

### 本机实测踩到的三个坑

1. **JDK 必须是 17–21**。Android Studio 自带的 JBR 是 JDK 25（class file 69），Gradle 8.14.3 的
   Groovy 不支持，报 `Unsupported class file major version 69`。装 Temurin 21 后通过。
2. **`~/.gradle` 目录必须存在**。首次构建时该目录不存在会让 Gradle wrapper 在锁文件时抛
   `IOException: Operation not supported`（错误的报错信息，实际是父目录缺失）。
3. **iOS 首次构建的 SPM 解析会长时间卡在 `Resolve Package Graph`**（网络下包慢）。预热办法：

   ```bash
   git clone --branch 8.6.3 https://github.com/ionic-team/capacitor-swift-pm.git /tmp/cap-swift-full
   git clone --bare /tmp/cap-swift-full \
     ~/Library/org.swift.swiftpm/repositories/capacitor-swift-pm-e2c1be47d0dfe249c2f1659a54c9dc0875beaf64
   xcodebuild -resolvePackageDependencies -project ios/App/App.xcodeproj -scheme App
   ```

   之后构建加 `-onlyUsePackageVersionsFromResolvedFile -skipPackageUpdates` 可避免再次联网确认。

## 配置要点

| 项 | 值 | 理由 |
| --- | --- | --- |
| `server.url` | 产品源地址 | 同源加载，见上 |
| `server.androidScheme` | `https` | http 下 WebView 拒 secure cookie，混合内容策略拦 wss |
| `ios.contentInset` | `never` | 键盘处理交给原生 `resize: native` + Web 层 `--et-kb-overlap` 双保险 |
| `Keyboard.resize` | `native` | WebView 随键盘收缩，光标跟随交给系统 |
| `StatusBar.overlaysWebView` | `false` | 内容在状态栏下方开始，安全区由 `env(safe-area-inset-top)` 承担 |
| `android.webContentsDebuggingEnabled` | **不设** | 缺省值即 `isDebug`；显式 `false` 会连 debug 包也关掉远程调试 |
| `allowMixedContent` | `false` | 生产全 https；本地联调改 `ETERNA_APP_ALLOW_CLEARTEXT=1` |

服务器地址、App ID、显示名都可由环境变量覆盖，见 `scripts/check-config.mjs`。
校验只拦「打进安装包就白屏且现场无法自救」的错误（非 https、带路径、内嵌凭据），
不做网络探活——构建机可达性与安装后可达性不是一回事，构建期探活会造出假绿。

## 与 Web 层的接缝

壳本身不实现任何产品功能（铁律：功能一律走 dsh 插件）。它只提供三样东西：

1. **承载**：WebView + 同源会话。
2. **返回键**：`@capacitor/app` 的 `backButton` 事件由 `packages/mobile/src/client/back.ts`
   的 `installBackArbiter` 接管（`window.__eternaBack`），顺序是「模态 → 全屏右栏 → 抽屉 → 交还系统」。
3. **原生能力**：状态栏、键盘、触觉反馈。文件选择与相机走 WebView 原生 `<input type=file>`，
   不需要额外插件。

安全区、软键盘、44px 命中区、`hover` 门控全部在 Web 层（`packages/mobile`）实现，
原生壳不做任何布局干预——这样浏览器、PWA、App 三处是同一套适配逻辑。

## 验收状态

| 项 | 状态 |
| --- | --- |
| Android Debug APK 构建 | ✅ 实测通过（4.5 MB） |
| iOS 模拟器构建 | 见下 |
| 图标与启动图 | ✅ `npx capacitor-assets` 生成（iOS 1024²，Android 全档） |
| 真机 / 模拟器启动验收 | 待真机（键盘、安全区、返回键需实机验证） |
| 推送通知 | 未实现（56 号列为待决定的后续项） |
