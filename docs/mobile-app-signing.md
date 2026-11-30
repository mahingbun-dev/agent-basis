# iOS 签名与分发：三条路怎么选、各自怎么走

> 面向：要把恒灵 App 装到自己/同事 iPhone 上的人。
> Android 不需要看本文——APK 已正式签名，下载页直接装。
> 相关：[56 号 §11.1/§11.2](design/56-移动端App-手机与平板适配.md)、[apps/mobile/README](../apps/mobile/README.md)。

## 0. 为什么绕不开签名

iOS 没有"允许安装未知来源"这个开关。系统内核在安装时校验 `codesign` 签名链，
未签名的 `.app` 只能在模拟器里跑。我们把未签名包做出来了
（`releases/app/henling-1.0-unsigned.ipa`，arm64 device 构建、结构合法），
但它**装不进任何非越狱 iPhone**——差的就是这一步。

签名不是给"上架"用的，是给"设备愿意运行这段二进制"用的。内部分发同样需要。

## 1. 三条路对比

| | 免费 Apple ID 自签 | Ad Hoc（付费） | TestFlight（付费） |
| --- | --- | --- | --- |
| 费用 | 0 | ¥688/年 ¹ | ¥688/年 ¹ |
| 有效期 | **7 天**，到期需重签 | 1 年（证书 1 年，profile 1 年） | 每个构建 90 天 |
| 设备数 | 你自己的设备（每台各自签） | 100 台/产品/年，需登记 UDID | 内部测试员 100 人，无需 UDID |
| 需要电脑 | **每次安装/续期都要** | 只需发一次 ipa 链接 | 不需要，App 内更新 |
| 需要审核 | 否 | 否 | 内部测试员不需要；外部（1 万人）需要 |
| 换人装 | 各自用自己的 Apple ID 签 | 给对方 ipa，对方电脑装（凭 profile） | 发邀请邮件，手机点开即装 |
| 适合 | 自己先试用、验证功能 | 固定几个人的小团队 | 稍大的内测、长期用 |

¹ Apple 中国区个人开发者计划报价，以开发者官网结算页为准。

**建议**：先用路 A 把 App 装到自己手机上验一遍功能（今天就能做，零成本）；
确认可用后走路 B 或 C。团队 5 人以内、要长期装 → **Ad Hoc**；
不想管 UDID、希望手机端自己更新 → **TestFlight 内部测试**。

## 2. 路 A：免费 Apple ID 自签（今天就能用）

前提：一台 Mac 或 Windows 电脑 + 一条数据线 + 你的 Apple ID（免费账号即可，不用开发者计划）。

### A.1 用 Sideloadly（推荐，最省事）

1. 电脑上装 [Sideloadly](https://sideloadly.io/)（Windows / macOS 都有，免费）。
2. 手机连电脑，首次需在手机上点「信任此电脑」。
3. 打开 Sideloadly，把 `henling-1.0-unsigned.ipa` 拖进窗口。
4. `Apple account` 填你的 Apple ID，`Start`。它会向苹果请求一个 7 天开发证书并重签名。
   - 免费账号会要求开启双重认证，按提示在手机上确认 6 位码。
   - 如果提示 `Unable to register bundle identifier`，把 `Bundle ID` 改成带随机后缀的，
     例如 `cn.eterna.henling.sideload1`（免费账号的 App ID 数量有限，重名会冲突）。
5. 装完后到手机：「设置 → 通用 → VPN 与设备管理 → 开发者 App」里点你的 Apple ID → 「信任」。
6. 回桌面打开 App。

### A.2 用 AltStore（可以自动续期）

1. 电脑装 AltServer，手机装 AltStore（官网 altstore.io，按引导走）。
2. AltStore 里 `My Apps → +` 选 ipa，用 Apple ID 登录后安装。
3. 手机与电脑在同一 Wi-Fi 且 AltServer 在跑时，AltStore 会在后台自动续签，
   不用每周手动重来——这是它相对 Sideloadly 的唯一优势。
4. 信任证书的步骤同上（A.1 第 5 步）。

### A.3 免费账号的硬限制（这几条改变不了）

- **7 天失效**：到期 App 打不开，重连电脑再签一次即可，数据不丢（App 容器保留）。
- 同时最多 3 个自签 App。
- 每 7 天最多注册 10 个 App ID。
- 推送通知、后台常驻等能力不可用（我们用不到：App 是 WebView 壳，加载远端产品）。
- 换手机要重新签。

### A.4 装完之后验什么

登录页能出、登录后会话列表在、底部导航四个页签可切、发一条消息能收到回复。
这几条过了就说明壳与产品链路都通，剩下的就是签名有效期管理。

## 3. 路 B：Ad Hoc（¥688/年，1 年有效期）

Ad Hoc 的 ipa 里内嵌一份 provisioning profile，里面**列明允许安装的设备 UDID**。
所以流程是：先收集设备 UDID → 生成 profile → 重签名 → 把 ipa 发出去，对方用电脑装。

### B.1 申请流程（你要做的）

1. **注册 Apple Developer Program**
   - 打开 <https://developer.apple.com/programs/enroll/>，用你的 Apple ID 登录。
   - 选 `Individual`（个人）或 `Organization`（公司）。
     个人：需要身份证实名 + 人脸识别，1–2 天通过，开发者名称显示你的姓名。
     公司：需要 D-U-N-S 编号（免费申请，约 5 个工作日）+ 营业执照，2 周左右。
     **只给自己和同事装 → 个人即可**，别为了显示公司名多等两周。
   - 付费 ¥688/年（个人/公司同价）。
2. **拿到 Team ID**
   登录 <https://developer.apple.com/account> → Membership details → `Team ID`（10 位，如 `A1B2C3D4E5`）。
3. **收集设备 UDID**
   - 手机连 Mac → 访达选中设备 → 点设备信息行（「序列号」会循环变成「UDID」）→ 右键拷贝。
   - 或让同事访问 <https://udid.tech/> 用 Safari 装描述文件读取（不装 App）。
   - 每台设备的 UDID 是 40 位十六进制（iPhone X 之后是 24 位 + 连字符）。
4. **告诉我要签什么**
   把 `Team ID` + 设备 UDID 列表给我，剩下的证书/App ID/profile/重签名我来做
   （见 §5）。你也可以自己走，命令在 §6。
5. **（可选）自己留一份证书**
   如果希望以后不依赖我，用 Xcode 的 `Settings → Accounts → Manage Certificates → +`
   生成 `Apple Development` 证书，导出 `.p12`（设口令），这是你自己的私钥备份。

### B.2 我会交回什么

- `henling-1.0-adhoc.ipa`（已重签名，内嵌含你设备 UDID 的 profile）
- 更新 `releases/app.json` 的 `ios` 段：`signed: true`、`fileName`、新 sha256、安装说明改为
  「下载后用 Apple Configurator / iMazing / Xcode Devices 拖入安装」
- 下载页 iOS 卡片的「未签名」橙色提示条与自签指引自动消失（页面按 `signed` 字段渲染）

### B.3 加设备

新设备要装 → 在开发者后台 `Devices` 加 UDID → 重新生成 profile → 重签名 → 重新发布。
profile 一年内可无限次重新生成，`100 台/年` 的额度按设备计，删掉的设备不退还额度。

## 4. 路 C：TestFlight 内部测试（同样 ¥688/年）

不想管 UDID、希望手机端自己更新，选这条。

1. 走完 §3 B.1 第 1–2 步（同一个开发者计划账号）。
2. App Store Connect 建一个 App 记录（`我的 App → +`），Bundle ID 用 `cn.eterna.henling`。
3. 用 Xcode 归档并上传构建：`Product → Archive → Distribute App → App Store Connect → Upload`。
   （我可以用命令行做，需要你的 App Store Connect API Key，见 §5。）
4. 构建处理完后，在 `TestFlight` 页把同事的 Apple ID 加为**内部测试员**
   （`用户和访问 → 用户` 里先邀请，角色给 `Developer` 或 `App Manager`）。
5. 对方手机装 TestFlight App，收邀请邮件 → 点开 → 安装。
6. **每个构建 90 天**。到期前重新上传一个新构建（版本号 +1），测试员自动收到更新。

内部测试员（≤100 人）**不需要 App Review**，构建上传后几分钟就能装。
外部测试员（≤1 万人）需要审核，最少 1 天。

## 5. 我这边需要的三样凭据

无论 B 还是 C，重签名需要的东西只有这些。**全部放 `.secrets/`，不进 git、不进镜像、不写日志。**

| 凭据 | 从哪来 | 放哪 |
| --- | --- | --- |
| 分发证书 + 私钥（`.p12` + 口令） | 开发者后台 `Certificates → +` → 选 `Apple Distribution`（Ad Hoc）或 `Apple Development` → 下载后用钥匙串导出 `.p12` | `.secrets/ios-signing/dist.p12` + `pass.txt` |
| Provisioning Profile | 后台 `Profiles → +` → 选 `Ad Hoc` → 绑 App ID + 证书 + 设备 → 下载 `.mobileprovision` | `.secrets/ios-signing/profile.mobileprovision` |
| Team ID / App Store Connect API Key（仅 TestFlight 需要） | 后台 Membership / `Users and Access → Integrations → App Store Connect API` | `.secrets/ios-signing/team.txt` / `AuthKey_XXXX.p8` |

`.secrets/` 已被根 `.gitignore` 忽略；`scripts/lint-no-runtime-home.mjs` 与
`packctl tenant-scan` 都会拦这类文件进仓库。

## 6. 拿到凭据后的重签名命令（我自己走，也供你复核）

```bash
# 1) 解包（ipa 就是 zip，保留符号链接）
rm -rf /tmp/sign && mkdir -p /tmp/sign && cd /tmp/sign
unzip -q ~/code/agent-basis/releases/app/henling-1.0-unsigned.ipa

# 2) 放入 profile（文件名必须是 embedded.mobileprovision）
cp .secrets/ios-signing/profile.mobileprovision Payload/App.app/embedded.mobileprovision
#    顺手取 profile 里的 entitlements，重签必须与它一致，否则装上去闪退
security cms -D -i Payload/App.app/embedded.mobileprovision > /tmp/profile.plist
plutil -extract Entitlements xml1 -o /tmp/entitlements.plist /tmp/profile.plist

# 3) 用分发证书重签（先签内嵌 framework，再签 App 本体）
security unlock-keychain -p "$(cat .secrets/ios-signing/pass.txt)" login.keychain
IDENTITY=$(security find-identity -v -p codesigning | grep -m1 'Apple Distribution' | awk '{print $2}')
for fw in Payload/App.app/Frameworks/*.framework; do
  codesign -f -s "$IDENTITY" --timestamp=none "$fw"
done
codesign -f -s "$IDENTITY" --timestamp=none \
  --entitlements /tmp/entitlements.plist \
  Payload/App.app

# 4) 校验并重新打包
codesign -dv --verbose=2 Payload/App.app     # 应显示 Authority=Apple Distribution: ...
rm -f henling-1.0-adhoc.ipa
zip -qry henling-1.0-adhoc.ipa Payload

# 5) 发布（改 app.json 的 ios 段：signed=true、新文件名、新 sha256）
node scripts/publish-mobile-app.mjs --ios-signed=adhoc
```

> `--ios-signed` 这一档还没接进发布脚本——现脚本只按文件是否存在决定 `signed` 字段，
> 重签名流程落地时会补上「读 ipa 里有无 `embedded.mobileprovision` 与证书主体」的判定，
> 而不是靠人手工改 json（避免「登记成已签名，实际是未签名包」这种发错包事故）。

## 7. 常见报错

| 现象 | 原因 |
| --- | --- |
| 安装时 `Unable to Install`，无更多信息 | 设备 UDID 不在 profile 里，或 profile 过期 |
| 装完点开闪退 | entitlements 与 profile 不匹配（常见于 `application-identifier` 前缀错） |
| `A valid provisioning profile for this executable was not found` | profile 里的 App ID 与二进制 Bundle ID 不一致（后缀要完全一致） |
| 免费账号签完 7 天后图标变灰、点开提示不受信任 | 正常，重签即可；数据不丢 |
| 手机上找不到「信任」入口 | iOS 16+ 在「设置 → 通用 → VPN 与设备管理」；iOS 18 同位置，需先点开一次 App 才会出现 |

## 8. 现状（2026-11-30 实测）

| 项 | 状态 |
| --- | --- |
| 未签名 ipa | `releases/app/henling-1.0-unsigned.ipa`，527018 字节，sha256 `9757b079…8942` |
| 架构 | `Mach-O 64-bit executable arm64`（真机架构，非模拟器 x86_64） |
| 签名 | `code object is not signed at all`（`codesign -dv` 实测） |
| 结构 | `Payload/App.app/App` 在（`unzip -l` 实测） |
| 本机证书 | 只有 `Developer ID Application: Local Dev`（macOS 本地开发用），无 Apple Development |
| 本机 profile | `~/Library/MobileDevice/Provisioning Profiles/` 为空 |
| 下载页 | 已上线，登录后可见，iOS 卡显示「未签名」+ 五步自签指引 |

真机安装验证**未做**——本机没有 iOS 设备，也还没有开发者账号。这一步只能由你完成：
按 §2 走一遍 Sideloadly，装到手机上看看能不能登录、能不能发消息。
