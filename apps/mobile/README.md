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
npm run build:android         # 联调包 → android/app/build/outputs/apk/debug/app-debug.apk
npm run build:android:release # 可分发包 → android/app/build/outputs/apk/release/app-release.apk

# iOS(需要完整 Xcode + iOS 运行时)
npm run build:ios            # → build/Build/Products/Debug-iphonesimulator/App.app
```

### 可分发包与联调包

**两者的差别只在内嵌 `capacitor.config.json` 的一行 `server.url`**，文件大小与外观都一样，
极易发错。`build:android:release` 先跑 `config:check --release`，明文、回环与模拟器专用
地址（`10.0.2.2` 等）一律拦下——发错的后果是用户装完白屏且无法自救（内部分发无 OTA）。

release 签名读 `.secrets/eterna-android-signing/{eterna-release.jks,pass.txt}`（主仓库根的
`.secrets/`，gitignored）。口令以**文件**形式交给 Gradle，不进命令行。缺密钥时 release 变体
退回无签名，CI 不受影响。**该密钥是内部分发的根信任：丢失后已装设备无法覆盖升级**（签名
不同只能卸载重装），需单独备份。

### 本机实测踩到的坑

1. **JDK 必须是 17–21**。Android Studio 自带的 JBR 是 JDK 25（class file 69），Gradle 8.14.3 的
   Groovy 不支持，报 `Unsupported class file major version 69`。装 Temurin 21 后通过。
2. **`GRADLE_USER_HOME` 不能指向不支持文件锁的文件系统**。若指向 SMB/NFS 网络卷，
   `GradleWrapperMain` 会在启动时抛 `IOException: Operation not supported`
   （`FileChannel.tryLock` 的 `UnixFileDispatcherImpl.lock0`）——看起来像磁盘问题，实为网络卷。
   处置：`export GRADLE_USER_HOME=$HOME/.gradle`。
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
校验只拦「打进安装包就白屏且现场无法自救」的错误（非 https、带路径、内嵌凭据；
`--release` 另拦明文与回环/模拟器地址），**不做网络探活**——构建机可达性与安装后可达性
不是一回事，构建期探活会造出假绿。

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
| Android Debug APK 构建 | ✅ 实测通过（4.5 MB，联调地址） |
| Android 签名 Release APK | ✅ 实测通过（3.2 MB，v2 签名，生产 https） |
| iOS 模拟器构建 | ✅ 见下；**可装机 IPA 尚缺开发者证书** |
| 图标与启动图 | ✅ `npx capacitor-assets` 生成（iOS 1024²，Android 全档） |
| 模拟器启动渲染 | ✅ v4 登录页完整渲染（Android medium_phone / iOS 18 Pro） |
| 真机验收 | 待真机（键盘、安全区、返回键需实机验证） |
| 推送通知 | 未实现（56 号列为待决定的后续项） |

### 分发状态（2026-11-30）

- **Android**：可分发。`app-release.apk` 已签名、指向生产 https，侧载安装即可
  （设置里需允许「安装未知来源应用」）。
- **iOS**：**不可分发**。现有 `App.app` 是 `-sdk iphonesimulator` + `adhoc,linker-signed`，
  只能跑模拟器。本机只有 `Developer ID Application: Local Dev`（macOS 开发证书），
  无 Apple Development 证书、无 provisioning profile。产出可装机 IPA 需：Apple Developer
  Program 账号 → Apple Development 证书 → 含目标设备 UDID 的 profile →
  `xcodebuild -sdk iphoneos archive` → 导出 IPA。
- **生产源可达性**：服务器 IPv4 完全正常（`302 → /login`，证书链验证通过）。构建时测到的
  TLS 失败是本机 clash TUN 代理的 IPv6 路径问题，不是服务端缺陷；若用户终端也在代理
  环境，需为 `eternity-electricity.cn` 配直连或强制 IPv4。
