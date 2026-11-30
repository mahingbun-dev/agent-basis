'use strict'
/**
 * 移动端原型生成器。一次运行产出两份交付物:
 *   原型/恒灵EternaAgent移动端-无限画布.html   (三层画布:项目背景/设计系统/屏幕)
 *   原型/恒灵EternaAgent移动端-可交互原型.html (单框流程演示,拖宽即变平板形态)
 *
 * 令牌与图标不手抄:--et-* 来自 packages/ui/src/tokens.ts,tokens 的深色块原生支持
 * data-eterna-theme="dark";图标内层标记来自 packages/ui/src/icon-data.ts(含本次新增的
 * chevron-left/more/grid/list/panel-left/panel-right)。
 *
 * 用法: node 原型/mobile-src/build.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const OUT_CANVAS = join(REPO, '原型', '恒灵EternaAgent移动端-无限画布.html')
const OUT_PROTO = join(REPO, '原型', '恒灵EternaAgent移动端-可交互原型.html')
const TEMPLATE = join(HERE, 'canvas-template.html')

const uiTokens = await import(join(REPO, 'packages/ui/src/tokens.ts'))
const iconData = await import(join(REPO, 'packages/ui/src/icon-data.ts'))
import * as base from './base.js'
import { SCREEN_CSS } from './base.css.js'
import { build as buildScreens, canvasScene, vars } from './screens.js'

base.setBolt(iconData.BRAND_BOLT_PATH)
base.setIcons(Object.fromEntries(iconData.ICON_NAMES.map((name) => [name, iconData.iconInner(name)])))

const { WEBFLOW_TOKENS_CSS } = uiTokens
const list = buildScreens(base)

/* ═══════════════════════════════════════════════════════════════
   1. 可交互原型:一个画框,屏幕随 data-go 切换;画框可拖宽,容器查询自动变形态
   ═══════════════════════════════════════════════════════════════ */
const protoScreens = list
  .filter((screen) => screen.inProto !== false)
  .map((screen) => `<div class="p-screen" data-screen="${screen.id}" data-frame-w="${screen.width ?? 390}" data-frame-h="${screen.height ?? 844}"${screen.id === (vars.protoStart ?? 'login') ? '' : ' hidden'}>${screen.html}</div>`)
  .join('\n')

const protoOptions = list
  .filter((screen) => screen.inProto !== false)
  .map((screen) => `<option value="${screen.id}">${screen.label}</option>`)
  .join('')

const PROTO_RUNTIME = `
(() => {
  const root = document.getElementById('proto');
  const stage = document.getElementById('stage');
  const picker = document.getElementById('screens');
  const widthInput = document.getElementById('frameW');
  const widthOut = document.getElementById('frameWOut');
  const screens = [...root.querySelectorAll('.p-screen')];
  /** 画框高度按宽度档取该档典型比例(手机 2.164 / 平板竖 1.42 / 平板横 0.78)。 */
  const heightFor = (width) => Math.round(width * (width >= 1024 ? 0.78 : width >= 768 ? 1.42 : 2.164));
  const fit = () => {
    const width = Math.max(320, Math.min(1280, Number(widthInput.value), window.innerWidth - 24));
    widthOut.textContent = width + 'px';
    stage.style.width = width + 'px';
    stage.style.height = heightFor(width) + 'px';
  };
  /** 选屏时套用该屏的目标画框(平板屏 768/834/1024/678,手机屏 390/320/430)。 */
  const applyFrame = (id) => {
    const node = root.querySelector('.p-screen[data-screen="' + id + '"]');
    if (node === null) return;
    const width = Number(node.dataset.frameW ?? 390);
    const height = Number(node.dataset.frameH ?? 844);
    widthInput.value = String(width);
    const clamped = Math.max(320, Math.min(1280, width, window.innerWidth - 24));
    widthOut.textContent = width + 'px';
    stage.style.width = clamped + 'px';
    stage.style.height = Math.round(clamped * (height / width)) + 'px';
  };
  const show = (id) => {
    for (const node of screens) node.hidden = node.dataset.screen !== id;
    picker.value = id;
    applyFrame(id);
    const active = root.querySelector('.p-screen:not([hidden]) .m-screen');
    if (active !== null) root.style.setProperty('--proto-theme', active.dataset.eternaTheme === 'dark' ? 'dark' : 'light');
  };
  picker.addEventListener('change', () => show(picker.value));
  widthInput.addEventListener('input', fit);
  window.addEventListener('resize', fit);
  fit();
  // 流程跳转 / 开关:代理到当前可见屏
  root.addEventListener('click', (event) => {
    const host = event.target.closest('[data-go],[data-toggle],[data-close]');
    if (host === null) return;
    const visible = root.querySelector('.p-screen:not([hidden]) .m-screen');
    if (visible === null) return;
    if (host.hasAttribute('data-go')) { show(host.getAttribute('data-go')); return; }
    if (host.hasAttribute('data-close')) {
      const app = host.closest('.m-app');
      if (app !== null) { app.dataset.sidebar = 'closed'; app.dataset.right = 'none'; }
      host.closest('.m-sheet-layer, .m-modal, .m-sheet')?.setAttribute('hidden', '');
      return;
    }
    const what = host.getAttribute('data-toggle');
    const app = visible.querySelector('.m-app');
    if (app === null) return;
    if (what === 'sidebar') app.dataset.sidebar = app.dataset.sidebar === 'open' ? 'closed' : 'open';
    if (what === 'right') app.dataset.right = app.dataset.right === 'none' ? 'fullscreen' : 'none';
    if (what === 'keyboard') visible.dataset.keyboard = visible.dataset.keyboard === 'on' ? '' : 'on';
    if (what === 'keyboard-on') visible.dataset.keyboard = 'on';
    if (what === 'keyboard-off') visible.dataset.keyboard = '';
    if (what === 'sheet-panels' || what === 'sheet-models') {
      const sheet = visible.querySelector('[data-sheet="' + what.slice(6) + '"]');
      if (sheet !== null) sheet.hidden = !sheet.hidden;
    }
  });
  // 输入框聚焦 = 键盘弹起;失焦 = 收起
  root.addEventListener('focusin', (event) => {
    if (event.target.matches('.m-input, .m-feedback textarea, .m-field-box input')) {
      event.target.closest('.m-screen')?.setAttribute('data-keyboard', 'on');
    }
  }, true);
  root.addEventListener('focusout', (event) => {
    if (event.target.matches('.m-input, .m-feedback textarea, .m-field-box input')) {
      event.target.closest('.m-screen')?.removeAttribute('data-keyboard');
    }
  }, true);
})();
`

const protoHtml = `<!doctype html>
<html lang="zh-CN" data-zcode-design>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>恒灵 EternaAgent · 移动端可交互原型</title>
<style>
${WEBFLOW_TOKENS_CSS}
</style>
<style>
${SCREEN_CSS}
/* 原型外壳:评审工具条与画框;不进入任何屏幕内容 */
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;gap:16px;padding:20px 16px 32px;
  background:radial-gradient(80% 60% at 50% 0%,color-mix(in oklab,var(--et-jade) 8%,var(--et-bg)) 0%,var(--et-bg) 60%);
  color:var(--et-fg);font-family:var(--et-font-body);font-size:var(--et-text-caption)}
.p-bar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;width:min(1280px,100%);padding:10px 14px;border:1px solid var(--et-border-soft);
  border-radius:var(--et-radius-lg);background:var(--et-surface);box-shadow:var(--et-shadow-r1)}
.p-bar strong{font-family:var(--et-font-display);font-size:17px;font-weight:600}
.p-bar label{display:inline-flex;align-items:center;gap:6px;color:var(--et-muted)}
.p-bar select,.p-bar input{height:32px;border:1px solid var(--et-border);border-radius:var(--et-radius-xs);background:var(--et-bg);font:inherit;color:var(--et-fg);padding:0 8px}
.p-bar input[type=range]{width:180px;padding:0}
#stage{position:relative;width:390px;height:844px;flex:none;border-radius:var(--et-radius-2xl);overflow:hidden;background:var(--et-fg);box-shadow:var(--et-shadow-r4)}
#proto{width:100%;height:100%}
.p-screen{width:100%;height:100%}
.p-screen[hidden]{display:none}
.p-screen .m-screen{height:100%}
.p-note{width:min(1280px,100%);color:var(--et-muted);line-height:1.7}
.p-note code{font-family:var(--et-font-mono);font-size:12px}
</style>
</head>
<body>
<div class="p-bar">
  <strong>恒灵 EternaAgent · 移动端原型</strong>
  <label>屏幕 <select id="screens">${protoOptions}</select></label>
  <label>画框宽度 <input id="frameW" type="range" min="320" max="1280" step="2" value="390" /><output id="frameWOut">390px</output></label>
  <span>选屏自动套用该屏画框；拖宽滑块看同一屏在 768 / 1024 下的形态（容器查询切换）</span>
</div>
<div id="stage"><div id="proto">
${protoScreens}
</div></div>
<p class="p-note">可点的位置：登录页「登录」；首屏左上开侧栏、右上开右栏、底部四个入口、输入卡的「/」与模型；面板列表里的各行；设置里的分区标签；对话里的审批卡按钮；参谋的回写条。输入框聚焦会弹起键盘并收起底部导航。</p>
<script>
${PROTO_RUNTIME}
</script>
</body>
</html>
`

writeFileSync(OUT_PROTO, protoHtml)

/* ═══════════════════════════════════════════════════════════════
   2. 无限画布:沿用模板的平移/缩放/拖拽/撤销,替换文案与内容
   ═══════════════════════════════════════════════════════════════ */
let canvas = readFileSync(TEMPLATE, 'utf8')

/** 把模板的界面文案整体换成中文(不出现任何模板英文)。 */
const UI_STRINGS_ZH = `const UI_STRINGS = {
    projectDescription: '恒灵 EternaAgent 的移动端设计稿交付。\\n同一套 Web 客户端:手机是抽屉 + 全屏面板 + 底部导航,平板竖屏是图标栏 + 推开式右栏,平板横屏起是三栏。',
    tags: ['移动端 App', '手机 / 平板适配', '功能与 Web 一致', '三点触控纪律'],
    contextCards: {
      coreFeatures: { title: '本稿解决什么', items: ['窄屏下一级入口落在拇指区', '安全区、软键盘、44px 触控目标', '平板竖屏 / 横屏 / 分屏三形态', '每屏深浅两套可用'] },
      techHighlights: { title: '实现底座', items: ['复用同一套 Web 客户端(不做原生重写)', '新包 @eterna/mobile 承载适配层', '底部导航挂空闲的 shell.bottom 席位', '上游锚点:data-sidebar-drawer 等稳定属性'] },
      deliveryStandards: { title: '验收口径', items: ['320–430 宽流式适配,不新增断点', '768 / 1024 与上游壳阈值一致', '功能对等矩阵逐行验收', '触控目标 ≥ 44×44'] },
    },
    notes: {
      designPhilosophy: { tag: '设计取向', body: '沿用 v4 温润如玉:宣纸底、黛青单强调色、宋体标题配黑体正文。移动端只改形态,不改位置语义与信息层级。' },
      remark: { tag: '边界', body: '自研 13 个插件面可 1:1 照稿实现;上游壳面受上游结构限制,原型里标注了可达性分级。' },
    },
    typeSamples: {
      heading: '方寸灵台',
      subheading: '会话旁边，多个参谋',
      bodyText: '正文十五像素，行高一点七。企业 Agent 基座，把模型、工具、知识与审批收进一个可控的工作台。',
      caption: '说明文字 / 元信息十二像素',
    },
    pages: {},
    docTitle: '恒灵 EternaAgent · 移动端原型画布',
    zoom: { zoomIn: '放大', zoomOut: '缩小', reset: '复位' },
    kbdHints: [['滚动', '平移'], ['Ctrl / ⌘ + 滚动', '缩放'], ['Ctrl / ⌘ + Z', '撤销']],
    sections: { context: '01 项目背景', designSystem: '02 设计系统', deliverables: '03 屏幕设计稿' },
    demoTitle: '恒灵 EternaAgent',
    designSystemCards: {
      colorTitle: '色板（浅 / 深）',
      typographyTitle: '字体阶梯',
      componentsTitle: '组件样例',
      swatchNames: ['画布', '卡片', '凹槽', '正文'],
      typeMeta: { h1: '标题', h2: '分区', body: '正文', caption: '说明' },
      componentSamples: { primary: '主按钮', secondary: '次按钮', inputPlaceholder: '输入占位…' },
    },
    hello: '你好',
  };`

canvas = canvas.replace(/const UI_STRINGS = \{[\s\S]*?\n  \};\n/.exec(canvas)[0], `  ${UI_STRINGS_ZH}\n`)

/** 模板的 <html lang> 与标题。 */
canvas = canvas.replace(/<html lang="en">/u, '<html lang="zh-CN" data-zcode-design>')

/** 设计令牌 + 屏幕样式注入模板的 <style> 末尾(页面内容之外的一切仍用画布自身主题)。 */
canvas = canvas.replace(/<\/style>/u, `
  /* ─── 产品设计令牌(源自 packages/ui/src/tokens.ts,机械注入) ─── */
${WEBFLOW_TOKENS_CSS}
  /* ─── 屏幕样式(仅 .m-screen 之下生效) ─── */
${SCREEN_CSS}
</style>`)

/** 用真实屏幕替换模板示例内容。 */
const rows = canvasScene(base, list)
canvas = canvas.replace(/  function initDemo\(\) \{[\s\S]*?\n  \}\n\n  initDemo\(\);/u, `  function initDemo() {\n${rows}\n  }\n\n  initDemo();`)

writeFileSync(OUT_CANVAS, canvas)

console.log(`canvas: ${OUT_CANVAS}`)
console.log(`proto : ${OUT_PROTO}`)
console.log(`screens: ${list.length} (画布) / ${list.filter((s) => s.inProto !== false).length} (可交互)`)
