# 会话附件「点开右侧预览」实测记录（2026-12-01）

隔离实例：`DSH_HOME=/tmp/attach-home`，`ETERNA_TENANT_ROOT=/tmp/attach-home/workspaces`，
`ETERNA_ACCESS_SECURE=0`，`node node_modules/@deepseek-ai/dsh/lib/bin.js --profile eterna-web --no-open --port 3131`。
账号 `gui`。测试会话 `session-6bbb2eae-02e7-42ed-9c44-e079766d63c6`，真实上传并随 `session/prompt` 提交五个附件。

## 一、附件落在哪（回答最初的问题）

内容寻址存储，**不在工作区**：

```
/tmp/attach-home/attachments/v1/files/<sha2 前2位>/<sha256>/<原文件名>
```

实测样本（宿主路由返回的 `path`，与磁盘一致）：

| 附件 | 字节 | 解析出的宿主路径 |
|---|---|---|
| real.pdf | 29,273,534 | `…/files/3a/3a4aa8ef…/real.pdf` |
| doc.docx | 957 | `…/files/1d/1dc5396f…/doc.docx` |
| sheet.xlsx | 1,908 | `…/files/08/08398422…/sheet.xlsx` |
| pixel.png | 69 | `…/files/c4/c47dd946…/pixel.png` |
| note.txt | 44 | `…/files/5a/5a7d76b3…/note.txt` |

## 二、五个格式全部在右栏渲染成功

真点击（`element.click()` 命中 `[data-eterna-previewable="true"]`）+ 右栏断言：

| 附件 | 右栏渲染证据 |
|---|---|
| real.pdf | `data-pdf-preview="true"`，24 个 `[data-pdf-page]`，pdf.js canvas |
| doc.docx | `data-pdf-preview="true"`（office→pdf 通道），正文「附件预览回归测试文档」 |
| sheet.xlsx | `data-excel-preview="true"`，正文含快捷键表内容 |
| pixel.png | 图片文档帧，`1` 个 `<img>` |
| note.txt | `data-textpreview-plain="true"`，正文「这是一个纯文本附件。第二行。」 |

## 三、寻址与点击的两个真实缺陷（实测发现并修复）

1. **类名不可依赖**：上游是 CSS Modules，产物里是 `Sixlwa_fileCard` / `gSkjMW_card`
   这类构建期哈希前缀。原实现用 `.fileCard` 选择器，实测 `querySelectorAll('.fileCard')`
   返回 **0**，而同一时刻 `[data-message-attachments]` 内有 5 张卡——界面看得见、
   代码摸不到。改为结构锚点：`[data-message-attachments]` 与
   `[data-slot="conversation.input.attachments"]`（DSH slot 注入，无哈希），
   卡根 =「最近的带 `title` 的非按钮元素」。
2. **每次点击新开一个页签**：`sidebarRight.openResource(address)` 不带 `destination`
   时上游走 `place()`，每次 `openContent` 新建页签；实测连点五个附件后出现 5 个
   document 页签。带 `{ destination: 'sidebar' }` 后走 `placeIn()` →
   `findHostContentTab`，同一文件复用页签（实测重复点 `real.pdf` 仍为 5 个，未新增第 6 个）。

另：`[data-composer-card]` 是**输入卡容器**，内含模型选择按钮
（`button[title="MiMo V2.6 Pro · Low"]`），按 `title` 找卡会误命中它；已由
「命中 `button` 一律放行」先行拦截，并有单测。

## 四、草稿附件的真实边界（设计取舍，非缺陷）

草稿卡里的附件虽已落盘，但**尚未随 prompt 进入会话历史**，而宿主按
「本人会话 × 该会话历史」定位，必然找不到它；staged 回执是 Agent 私有
`WeakMap`、`receiptId` 又不出现在 DOM 里，没有可安全使用的寻址通道。

因此草稿卡：**不补手型光标、不设 `role=button`/`tabindex`**（避免把用户导向
一个必然失败的操作），点击时给出准确文案「草稿附件发送后就能在右侧预览」
（顶部中央 Toast，符合 v4 叠层纪律）。实测该文案双主题均正常渲染。

## 五、反例（真实路由，非桩）

| 场景 | HTTP | 帧内 code | 文案 |
|---|---|---|---|
| 伪造/他人会话 | 200 | `tenant/denied` | 会话不存在或不属于你 |
| 会话里没有该附件 | 200 | `attachment/not-found` | 该会话中没有这个附件 |
| 缺附件标识 | 200 | `attachment/bad-request` | 缺少会话或附件标识 |
| 未登录 | 401（dsh 层拦） | — | — |
| 裸 body（无信封） | 400 | — | — |

> 失败帧仍是 HTTP 200 是上游约定，判成败只看 `result.ok`。

## 六、可访问性与响应式（实测计算样式）

- 卡：`cursor: pointer`、`role="button"`、`tabindex="0"`、
  `aria-label="预览 real.pdf"`。
- 键盘：`Tab` 聚焦后 `:focus-visible` 命中，`box-shadow` 为
  `0 0 0 3px color-mix(in oklab, #2b6272, transparent 74%)`（= `--et-focus-ring`）。
- 三视口：1440 / 900 / 390，位置规则不变、形态收缩（900 侧栏成图标条；
  390 右栏全屏覆盖、底部导航保留）。

## 七、质量门禁

- `pnpm --filter @eterna/attachments verify`：build 88.9kb、oxlint 0/0、tsc 干净、vitest 20/20。
- `packages/access` vitest：**912/912**（含新增 18 例）。
- access 类型检查：仅因另一并行会话的未完成文件报错，排除后我的改动 `EXIT=0`。
- `node scripts/lint-ui-tokens.mjs`：25 目录 / 462 文件 / 81 令牌，全绿。

## 八、明确不在本次范围

- `workspaceFiles` 读面的参数级路径围栏（上游既有语义，非本功能引入）。
- 上游补 `conversation.chat.user.files` 槽位（当前以 DOM 委托绕开）。
- 交付物 present 卡：走 `openFile`/`fileAddressFor` 工作区路径，与本次改动零交叉，未改码。
