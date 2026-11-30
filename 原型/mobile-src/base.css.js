'use strict'
/**
 * 移动端原型的屏幕样式。全部规则限定在 .m-screen 之下,不外泄到画布或页面外壳。
 * 颜色、字族、间距、圆角、阴影、动效只引用 --et-* 令牌;移动端新增的两个变量定义在 .m-screen 上。
 * 布局不设手机档内的断点:<768 一档内靠弹性与换行自适应;768 / 1024 两个容器查询阈值
 * 与上游壳的抽屉阈值、自动折叠阈值一致。
 */
export const SCREEN_CSS = `
.m-screen{--et-tap-min:44px;position:relative;width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;
  background:var(--et-bg);color:var(--et-fg);font-family:var(--et-font-body);font-size:var(--et-text-body);line-height:var(--et-leading-body);
  font-weight:var(--et-weight-body);-webkit-font-smoothing:antialiased;text-align:left;container-type:inline-size;container-name:m}
.m-screen *,.m-screen *::before,.m-screen *::after{box-sizing:border-box}
.m-screen :is(h1,h2,h3,p,ul,ol,figure,fieldset,legend){margin:0}
.m-screen :is(ul,ol){padding:0;list-style:none}
.m-screen :where(button,input,textarea,select){font:inherit;color:inherit;letter-spacing:inherit}
/* 重置用 :where() 把特化度压到 0:否则 (0,1,1) 会压掉组件自己的 padding/border
   (实测:两字按钮被压到 30px 宽——文字宽度即按钮宽度)。 */
.m-screen :where(button,input,textarea,select){padding:0;border:0;background:none;margin:0}
.m-screen button{cursor:pointer;-webkit-tap-highlight-color:transparent}
.m-screen :is(a,button,[role="button"]){touch-action:manipulation}
.m-screen :is(button,a,input,textarea,select,[tabindex]):focus-visible{outline:0;box-shadow:var(--et-focus-ring)}
.m-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.m-ic{display:block;flex:none}
.m-num{font-family:var(--et-font-mono);font-variant-numeric:tabular-nums}
.m-display{font-family:var(--et-font-display);font-weight:var(--et-weight-display);line-height:var(--et-leading-snug);letter-spacing:var(--et-tracking-display)}
.m-small{font-size:var(--et-text-caption);color:var(--et-muted)}
.m-meta{font-size:var(--et-text-meta);letter-spacing:.02em;color:var(--et-muted)}
.m-mono{font-family:var(--et-font-mono)}

/* ─── 系统栏与底部横条指示器 ─── */
.m-status{flex:none;height:47px;padding:14px 28px 0;display:flex;justify-content:space-between;align-items:flex-start;font-size:15px;font-weight:600;letter-spacing:-.01em}
.m-status-glyphs{display:inline-flex;align-items:center;gap:6px;padding-top:3px}
.m-status svg{display:block;fill:currentColor}
.m-home{flex:none;height:34px;position:relative}
.m-home::after{content:"";position:absolute;left:50%;bottom:8px;width:134px;height:5px;border-radius:999px;background:var(--et-fg);opacity:.85;transform:translateX(-50%)}

/* ─── 应用壳 ─── */
.m-app{flex:1 1 auto;position:relative;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;min-height:0}
.m-main{grid-column:1;grid-row:1;position:relative;display:flex;flex-direction:column;min-height:0;min-width:0}
.m-nav{grid-column:1;grid-row:2;z-index:10;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:var(--et-space-1) var(--et-space-2) 0;
  background:color-mix(in oklab,var(--et-surface) 94%,transparent);border-top:1px solid var(--et-border-soft);backdrop-filter:blur(20px)}
.m-nav-item{min-height:52px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;color:var(--et-muted);
  font-size:var(--et-text-meta);letter-spacing:.02em;font-weight:var(--et-weight-emphasis)}
.m-nav-item.is-active{color:var(--et-accent)}
.m-side{position:absolute;inset:0 auto 0 0;z-index:71;width:min(280px,calc(100% - 48px));display:flex;flex-direction:column;min-height:0;
  background:var(--et-surface);border-right:1px solid var(--et-border-soft);box-shadow:var(--et-shadow-r3);
  transform:translateX(-100%);visibility:hidden;transition:transform var(--et-motion-enter) var(--et-ease),visibility 0s linear var(--et-motion-enter)}
.m-app[data-sidebar="open"] .m-side{transform:none;visibility:visible;transition:transform var(--et-motion-enter) var(--et-ease)}
.m-mask{position:absolute;inset:0;z-index:70;background:var(--et-scrim);opacity:0;pointer-events:none;transition:opacity var(--et-motion-base) var(--et-ease)}
.m-app[data-sidebar="open"] .m-mask{opacity:1;pointer-events:auto}
.m-app[data-sidebar="open"] .m-main,.m-app[data-sidebar="open"] .m-nav{visibility:hidden}
.m-right{position:absolute;inset:0;z-index:40;display:flex;flex-direction:column;min-height:0;background:var(--et-bg);
  transform:translateX(100%);visibility:hidden;transition:transform var(--et-motion-enter) var(--et-ease),visibility 0s linear var(--et-motion-enter)}
.m-app[data-right="fullscreen"] .m-right,.m-app[data-right="track"] .m-right{transform:none;visibility:visible;transition:transform var(--et-motion-enter) var(--et-ease)}

/* ─── 顶栏与图标按钮 ─── */
.m-top{flex:none;display:flex;align-items:center;gap:var(--et-space-1);height:52px;padding:0 var(--et-space-2)}
.m-top-title{flex:1 1 auto;min-width:0;font-size:var(--et-text-body);font-weight:var(--et-weight-emphasis);text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.m-ibtn{flex:none;width:var(--et-tap-min);height:var(--et-tap-min);display:grid;place-items:center;border-radius:var(--et-radius-pill);color:var(--et-fg-2)}

/* ─── 左栏内容 ─── */
.m-side-head{flex:none;display:flex;align-items:center;gap:var(--et-space-2);padding:var(--et-space-2) var(--et-space-2) 0 var(--et-space-4)}
.m-brand{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:var(--et-space-2);font-weight:600;white-space:nowrap}
.m-brand .m-ic{color:var(--et-accent)}
.m-side-mark{display:none}
.m-side-actions{flex:none;display:flex;gap:var(--et-space-2);padding:var(--et-space-3) var(--et-space-3) 0}
.m-side-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:var(--et-space-3) var(--et-space-2);overscroll-behavior:contain}
.m-rowitem{width:100%;display:flex;align-items:center;gap:var(--et-space-3);min-height:48px;padding:0 var(--et-space-2);border-radius:var(--et-radius-md);text-align:left}
.m-rowitem .m-ic{color:var(--et-fg-2)}
.m-rowitem-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.m-rowitem small{flex:none;font-size:var(--et-text-meta);color:var(--et-muted)}
.m-rowitem[aria-current="page"]{background:var(--et-surface-2)}
.m-subhead{display:flex;align-items:center;gap:var(--et-space-1);min-height:var(--et-tap-min);margin-top:var(--et-space-2);padding:0 var(--et-space-2) 0 var(--et-space-4);color:var(--et-muted);font-size:var(--et-text-caption)}
.m-subhead > span:first-child{flex:1 1:auto}
.m-side-foot{flex:none;display:flex;align-items:center;gap:var(--et-space-2);padding:var(--et-space-2) var(--et-space-2) var(--et-space-3) var(--et-space-3);border-top:1px solid var(--et-border-soft)}
.m-account{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:var(--et-space-3);min-height:var(--et-tap-min);padding:0 var(--et-space-2);border-radius:var(--et-radius-md);text-align:left}
.m-account small{display:block;font-size:var(--et-text-meta);color:var(--et-muted)}
.m-avatar{flex:none;width:32px;height:32px;display:grid;place-items:center;border-radius:var(--et-radius-pill);background:var(--et-surface-3);font-weight:600;font-size:var(--et-text-caption)}
.m-role{flex:none;padding:0 var(--et-space-3);border-radius:var(--et-radius-pill);background:var(--et-surface-3);color:var(--et-fg-2);font-size:var(--et-text-meta);line-height:24px}
.m-pin{flex:none;color:var(--et-muted)}

/* ─── 首屏 ─── */
.m-hero{position:relative;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:safe center;gap:var(--et-space-5);padding:var(--et-space-4) var(--et-space-5);overflow:hidden}
.m-hero-arc{position:absolute;left:50%;top:50%;width:560px;height:560px;border:1px solid var(--et-border-soft);border-radius:50%;transform:translate(-50%,-50%);pointer-events:none}
.m-hero-arc.is-inner{width:420px;height:420px;border-color:var(--et-border)}
.m-hero-slogan{position:relative;display:flex;align-items:center;gap:var(--et-space-3);font-size:28px}
.m-pickers{position:relative;display:flex;flex-wrap:wrap;justify-content:center;gap:var(--et-space-2) var(--et-space-3)}
.m-picker{min-height:var(--et-tap-min);display:inline-flex;align-items:center;gap:var(--et-space-2);padding:0 var(--et-space-2);border-radius:var(--et-radius-md);font-weight:var(--et-weight-emphasis)}

/* ─── 输入卡 ─── */
.m-composer-wrap{flex:none;padding:0 var(--et-space-3) var(--et-space-3)}
.m-dock{display:flex;flex-wrap:wrap;align-items:center;gap:var(--et-space-2);padding:0 var(--et-space-1) var(--et-space-2)}
.m-dock-label{flex:1 1 100%;font-size:var(--et-text-caption);color:var(--et-muted)}
.m-chip{min-height:var(--et-tap-min);display:inline-flex;align-items:center;gap:var(--et-space-2);padding:0 var(--et-space-3);border:1px solid var(--et-border);
  border-radius:var(--et-radius-pill);background:var(--et-surface);color:var(--et-fg);font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);white-space:nowrap}
.m-chip.is-soft{border-color:var(--et-border-soft)}
.m-composer{background:var(--et-surface);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-xl);box-shadow:var(--et-shadow-r1);padding:var(--et-space-4) var(--et-space-4) var(--et-space-2)}
.m-input{display:block;width:100%;min-height:var(--et-tap-min);max-height:140px;resize:none;border:0;background:transparent;font-size:16px;line-height:1.55}
.m-input::placeholder{color:var(--et-fg-2)}
.m-input:focus-visible{box-shadow:none}
.m-composer-bar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--et-space-1);margin-top:var(--et-space-2)}
.m-tool{flex:none;min-height:var(--et-tap-min);display:inline-flex;align-items:center;justify-content:center;gap:var(--et-space-2);padding:0 var(--et-space-3);border-radius:var(--et-radius-pill);color:var(--et-fg-2);font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);white-space:nowrap}
.m-tool.is-icon{min-width:var(--et-tap-min);padding:0}
.m-tool.is-grow{flex:1 1 auto;min-width:0;max-width:100%;overflow:hidden}
.m-tool.is-grow > span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.m-send{flex:none;margin-left:auto;width:var(--et-tap-min);height:var(--et-tap-min);display:grid;place-items:center;border-radius:var(--et-radius-pill);background:var(--et-accent-fill);color:var(--et-accent-on)}
.m-send[disabled]{background:var(--et-surface-3);color:var(--et-muted)}
.m-attach-strip{display:flex;gap:var(--et-space-2);margin-bottom:var(--et-space-3);overflow-x:auto}
.m-attach{position:relative;flex:none;display:flex;align-items:center;gap:var(--et-space-2);height:64px;padding:0 44px 0 var(--et-space-2);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-md);background:var(--et-surface-2);font-size:var(--et-text-caption)}
.m-attach img{width:48px;height:48px;border-radius:var(--et-radius-xs);object-fit:cover;display:block}
.m-attach .m-ibtn{position:absolute;right:0;top:10px}
.m-suggest{margin-bottom:var(--et-space-2);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-surface);box-shadow:var(--et-shadow-r2);overflow:hidden}
.m-suggest-head{min-height:36px;display:flex;align-items:center;padding:0 var(--et-space-4);font-size:var(--et-text-meta);letter-spacing:.02em;color:var(--et-muted);border-bottom:1px solid var(--et-border-soft)}

/* ─── 对话流 ─── */
.m-thread{flex:1 1 0;min-height:0;overflow-y:auto;padding:var(--et-space-2) var(--et-space-4) var(--et-space-4);display:flex;flex-direction:column;gap:var(--et-space-4);overscroll-behavior:contain}
.m-msg-user{align-self:flex-end;max-width:88%;padding:var(--et-space-3) var(--et-space-4);background:var(--et-surface-2);border-radius:var(--et-radius-lg) var(--et-radius-lg) var(--et-radius-xs) var(--et-radius-lg)}
.m-msg-agent{display:flex;flex-direction:column;gap:var(--et-space-3);max-width:100%}
.m-candidate{align-self:flex-start;display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--et-space-2);margin:0 0 var(--et-space-2);padding:var(--et-space-1) var(--et-space-3);border:1px solid var(--et-border);border-radius:var(--et-radius-pill);font-size:var(--et-text-meta);color:var(--et-fg-2)}
.m-candidate .m-ic{color:var(--et-jade)}
.m-steps{border:1px solid var(--et-border-soft);border-radius:var(--et-radius-md);background:var(--et-surface);overflow:hidden}
.m-steps-head{width:100%;min-height:var(--et-tap-min);display:flex;align-items:center;gap:var(--et-space-3);padding:0 var(--et-space-4);text-align:left;font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);color:var(--et-fg-2)}
.m-steps-head .m-meta{margin-left:auto}
.m-step{display:flex;align-items:center;gap:var(--et-space-3);min-height:44px;padding:var(--et-space-2) var(--et-space-4);border-top:1px solid var(--et-border-soft);font-size:var(--et-text-caption)}
.m-step-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--et-font-mono)}
.m-step-state{flex:none;color:var(--et-muted)}
.m-step-state.is-done{color:var(--et-success)}
.m-code{border:1px solid var(--et-border-soft);border-radius:var(--et-radius-sm);background:var(--et-surface-2);overflow:hidden}
.m-code-head{display:flex;align-items:center;justify-content:space-between;min-height:var(--et-tap-min);padding:0 var(--et-space-2) 0 var(--et-space-4);font-size:var(--et-text-meta);color:var(--et-muted)}
.m-code pre{margin:0;padding:0 var(--et-space-4) var(--et-space-3);overflow-x:auto;font-family:var(--et-font-mono);font-size:14px;line-height:1.6}
.m-caret{display:inline-block;width:2px;height:1.1em;margin-left:2px;vertical-align:-.2em;background:var(--et-accent);animation:m-blink 1.1s steps(1) infinite}
@keyframes m-blink{50%{opacity:0}}
.m-load-earlier{align-self:center}
.m-thread.is-bottom{justify-content:flex-end;overflow:hidden}
.m-sources{display:flex;flex-wrap:wrap;align-items:center;gap:var(--et-space-2);font-size:var(--et-text-meta);color:var(--et-muted)}
.m-sources .m-chip{min-height:32px;font-size:var(--et-text-meta)}
.m-banner{flex:none;display:flex;align-items:center;gap:var(--et-space-2);min-height:var(--et-tap-min);padding:var(--et-space-2) var(--et-space-2) var(--et-space-2) var(--et-space-4);background:var(--et-warn-soft);color:color-mix(in oklab,var(--et-warn) 62%,var(--et-fg));font-size:var(--et-text-caption)}
.m-banner > span{flex:1 1 auto;min-width:0}
.m-banner strong{flex:none;white-space:nowrap}
.m-banner strong{font-weight:600}
.m-banner .m-chip{min-height:var(--et-tap-min);background:transparent;border-color:color-mix(in oklab,var(--et-warn) 30%,transparent);color:color-mix(in oklab,var(--et-warn) 62%,var(--et-fg))}
.m-toast{position:absolute;top:60px;left:50%;z-index:1500;transform:translateX(-50%);display:flex;align-items:center;gap:var(--et-space-2);max-width:calc(100% - 24px);min-height:var(--et-tap-min);padding:var(--et-space-1) var(--et-space-1) var(--et-space-1) var(--et-space-4);
  border-radius:var(--et-radius-lg);background:var(--et-surface);border:1px solid var(--et-border-soft);box-shadow:var(--et-shadow-r3);font-size:var(--et-text-caption);white-space:nowrap}
.m-toast > span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.m-toast .m-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--et-warn)}
.m-toast .m-btn{min-height:36px;padding:0 var(--et-space-3);color:var(--et-accent)}

/* ─── 决策层(贴输入卡顶边向上浮出) ─── */
.m-decision{flex:none;position:relative;z-index:40;padding:0 var(--et-space-3) var(--et-space-2)}
.m-queue{width:max-content;max-width:100%;min-height:var(--et-tap-min);margin:0 auto var(--et-space-2);display:flex;align-items:center;justify-content:center;gap:var(--et-space-1);padding:0 var(--et-space-1);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-pill);background:var(--et-surface);font-size:var(--et-text-meta);color:var(--et-muted)}
.m-queue .m-ibtn{color:var(--et-fg-2)}
.m-card{position:relative;overflow:hidden;padding:var(--et-space-4);background:var(--et-surface);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);box-shadow:var(--et-shadow-r2)}
.m-card-track{position:absolute;inset:0 0 auto 0;height:2px;background:var(--et-warn-soft)}
.m-card-track i{display:block;height:100%;background:var(--et-warn)}
.m-card-head{display:flex;align-items:center;gap:var(--et-space-2);flex-wrap:wrap}
.m-badge{display:inline-flex;align-items:center;min-height:24px;padding:0 var(--et-space-3);border-radius:var(--et-radius-pill);font-size:var(--et-text-meta);font-weight:600}
.m-badge[data-tone="warn"]{background:var(--et-surface);color:var(--et-warn);box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--et-warn) 32%,transparent)}
.m-card-title{font-size:var(--et-text-body);font-weight:600;line-height:var(--et-leading-snug)}
.m-card-code{display:block;margin-top:var(--et-space-3);padding:var(--et-space-3);border-radius:var(--et-radius-sm);background:var(--et-surface-2);font-family:var(--et-font-mono);font-size:var(--et-text-caption);overflow-wrap:anywhere}
.m-card-meta{margin-top:var(--et-space-3);font-size:var(--et-text-meta);color:var(--et-muted)}
.m-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--et-space-2);margin-top:var(--et-space-4)}
.m-btn{min-height:var(--et-tap-min);display:inline-flex;align-items:center;justify-content:center;gap:var(--et-space-2);padding:0 var(--et-space-5);border-radius:var(--et-radius-md);font-size:var(--et-text-body);font-weight:var(--et-weight-emphasis);letter-spacing:.02em}
.m-btn--primary{background:var(--et-accent-fill);color:var(--et-accent-on)}
.m-btn--primary[disabled]{background:var(--et-surface-3);color:var(--et-muted)}
.m-btn--secondary{border:1px solid var(--et-border);color:var(--et-fg)}
.m-btn--ghost{padding:0 var(--et-space-4);color:var(--et-fg-2)}
.m-btn--block{flex:1 1 100%}
.m-options{display:flex;flex-direction:column;gap:var(--et-space-2);margin-top:var(--et-space-3)}
.m-option{display:flex;align-items:flex-start;gap:var(--et-space-3);min-height:var(--et-tap-min);padding:var(--et-space-3) var(--et-space-4);border:1px solid var(--et-border);border-radius:var(--et-radius-md);cursor:pointer}
.m-option :is(input){flex:none;width:24px;height:24px;margin:2px 0 0;accent-color:var(--et-accent-fill)}
.m-option > span:last-child{min-width:0}
.m-option small{display:block;font-size:var(--et-text-caption);color:var(--et-muted)}
.m-card-field{margin-top:var(--et-space-3)}

/* ─── 表单 ─── */
.m-field{display:flex;flex-direction:column;gap:var(--et-space-1)}
.m-field > label,.m-field > legend{font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);color:var(--et-fg-2)}
.m-field-box{display:flex;align-items:center;gap:var(--et-space-1);padding-right:var(--et-space-1);border:1px solid var(--et-border);border-radius:var(--et-radius-sm);background:var(--et-surface-2)}
.m-field-box input{flex:1 1 auto;min-width:0;height:var(--et-tap-min);padding:0 var(--et-space-3);border:0;background:transparent;font-size:16px}
.m-field-box input::placeholder{color:var(--et-fg-2)}
.m-field-box input:focus-visible{box-shadow:none}
.m-field-box:focus-within{border-color:var(--et-accent);box-shadow:var(--et-focus-ring)}
.m-field-hint{display:flex;align-items:center;gap:var(--et-space-2);min-height:24px;font-size:var(--et-text-caption);color:var(--et-muted)}
.m-field-hint.is-error{color:var(--et-danger)}
.m-card-title-row{display:flex;align-items:center;justify-content:space-between;gap:var(--et-space-3);margin-bottom:var(--et-space-3)}
.m-card-title-row h3{font-size:var(--et-text-body);font-weight:600}

/* ─── 右栏 ─── */
.m-rp-head{flex:none;display:flex;align-items:center;gap:var(--et-space-1);height:52px;padding:0 var(--et-space-2)}
.m-rp-title{flex:1 1 auto;min-width:0;padding-left:var(--et-space-2);font-size:var(--et-text-body);font-weight:600}
.m-rp-tabs{flex:none;display:flex;align-items:center;gap:var(--et-space-2);padding:0 var(--et-space-3) var(--et-space-2);overflow-x:auto}
.m-rp-tab{flex:none;min-height:var(--et-tap-min);display:inline-flex;align-items:center;gap:var(--et-space-1);padding:0 var(--et-space-1) 0 var(--et-space-4);border-radius:var(--et-radius-md);background:var(--et-surface-2);font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis)}
.m-rp-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:var(--et-space-3) var(--et-space-4) var(--et-space-5);display:flex;flex-direction:column;gap:var(--et-space-3)}
.m-guide{display:flex;flex-direction:column;gap:var(--et-space-3)}
.m-guide-card{display:flex;align-items:center;gap:var(--et-space-4);min-height:76px;padding:var(--et-space-3) var(--et-space-4);text-align:left;border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-surface)}
.m-guide-card .m-guide-icon{flex:none;width:40px;height:40px;display:grid;place-items:center;border-radius:var(--et-radius-md);background:var(--et-surface-2);color:var(--et-fg-2)}
.m-guide-card strong{display:block;font-weight:600}
.m-guide-card small{display:block;font-size:var(--et-text-caption);color:var(--et-muted)}
.m-empty{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:safe center;gap:var(--et-space-4);padding:var(--et-space-6) var(--et-space-5);text-align:center;overflow-y:auto}
.m-empty-icon{width:76px;height:76px;display:grid;place-items:center;border-radius:var(--et-radius-pill);background:var(--et-surface-2);color:var(--et-muted)}
.m-empty h2{font-size:var(--et-text-lead);font-weight:600;line-height:var(--et-leading-snug)}
.m-empty p{max-width:30ch;color:var(--et-muted)}
.m-feedback{flex:none;padding:var(--et-space-3) var(--et-space-4) var(--et-space-4);border-top:1px solid var(--et-border-soft);background:var(--et-surface)}
.m-feedback h3{font-size:var(--et-text-caption);font-weight:600}
.m-feedback textarea{display:block;width:100%;height:76px;margin-top:var(--et-space-2);padding:var(--et-space-3);resize:none;border:1px solid var(--et-border);border-radius:var(--et-radius-sm);background:var(--et-surface-2);font-size:16px;line-height:1.55}
.m-feedback textarea::placeholder{color:var(--et-fg-2)}
.m-feedback textarea:focus-visible{border-color:var(--et-accent)}
.m-feedback-hints{display:flex;flex-direction:column;gap:2px;margin-top:var(--et-space-2);font-size:var(--et-text-meta);color:var(--et-muted)}
.m-armed{background:var(--et-warn-soft);color:var(--et-warn)}

/* ─── 底部抽屉(面板 / 模型) ─── */
.m-sheet-layer{position:absolute;inset:0;z-index:1000}
.m-sheet-layer[hidden]{display:none}
.m-scrim{position:absolute;inset:0;background:var(--et-scrim)}
.m-sheet{position:absolute;inset:auto 0 0 0;z-index:1100;display:flex;flex-direction:column;max-height:calc(100% - 60px);background:var(--et-surface);border-radius:var(--et-radius-2xl) var(--et-radius-2xl) 0 0;box-shadow:var(--et-shadow-r4)}
.m-sheet::before{content:"";flex:none;width:36px;height:5px;margin:var(--et-space-2) auto 0;border-radius:999px;background:var(--et-border)}
.m-sheet-head{flex:none;display:flex;align-items:center;gap:var(--et-space-2);padding:var(--et-space-1) var(--et-space-2) var(--et-space-1) var(--et-space-5)}
.m-sheet-head h2{flex:1 1 auto;font-size:var(--et-text-lead);font-weight:600}
.m-sheet-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:var(--et-space-2) var(--et-space-4) var(--et-space-6);overscroll-behavior:contain}
.m-panel-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:var(--et-space-3)}
.m-panel-tile{display:flex;flex-direction:column;align-items:flex-start;gap:var(--et-space-2);min-height:96px;padding:var(--et-space-4);text-align:left;border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-bg)}
.m-panel-tile .m-ic{color:var(--et-fg-2)}
.m-panel-tile strong{font-weight:600}
.m-panel-tile small{font-size:var(--et-text-meta);color:var(--et-muted)}
.m-provider{margin-top:var(--et-space-4);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-bg);overflow:hidden}
.m-provider > summary{display:flex;align-items:center;gap:var(--et-space-3);min-height:var(--et-tap-min);padding:0 var(--et-space-4);font-weight:600;cursor:pointer;list-style:none}
.m-provider > summary::-webkit-details-marker{display:none}
.m-provider > summary .m-ic:last-child{margin-left:auto;transition:transform var(--et-motion-fast) var(--et-ease)}
.m-provider[open] > summary .m-ic:last-child{transform:rotate(90deg)}
.m-model{display:flex;align-items:center;gap:var(--et-space-3);width:100%;min-height:52px;padding:0 var(--et-space-4);border-top:1px solid var(--et-border-soft);text-align:left}
.m-model input{flex:none;width:20px;height:20px;accent-color:var(--et-accent-fill)}
.m-model small{margin-left:auto;font-size:var(--et-text-meta);color:var(--et-muted)}
.m-reason{display:flex;align-items:center;gap:var(--et-space-3);padding:var(--et-space-3) var(--et-space-4);border-top:1px solid var(--et-border-soft);font-size:var(--et-text-caption);color:var(--et-muted)}

/* ─── 设置(全屏) ─── */
.m-modal{position:absolute;inset:0;z-index:1000;display:flex;flex-direction:column;background:var(--et-bg)}
.m-modal-head{flex:none;display:flex;align-items:center;gap:var(--et-space-2);padding:var(--et-space-2) var(--et-space-2) var(--et-space-2) var(--et-space-5)}
.m-modal-head h2{flex:1 1 auto;min-width:0;font-size:22px}
.m-tabs{position:relative;flex:none;display:flex;gap:var(--et-space-1);padding:0 var(--et-space-4);overflow-x:auto;scrollbar-width:none;
  mask-image:linear-gradient(to right,var(--et-fg) calc(100% - 36px),transparent);-webkit-mask-image:linear-gradient(to right,var(--et-fg) calc(100% - 36px),transparent)}
.m-tabs::-webkit-scrollbar{display:none}
.m-tab{flex:none;min-width:var(--et-tap-min);min-height:var(--et-tap-min);display:inline-flex;align-items:center;gap:var(--et-space-2);padding:0 var(--et-space-2);border-bottom:2px solid transparent;font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis);color:var(--et-muted);white-space:nowrap}
.m-tab[aria-selected="true"]{color:var(--et-fg);border-bottom-color:var(--et-accent)}
.m-section-title{flex:none;padding:var(--et-space-4) var(--et-space-5) var(--et-space-2);font-size:var(--et-text-lead);font-weight:600;line-height:var(--et-leading-snug)}
.m-rows{flex:1 1 auto;min-height:0;overflow-y:auto;padding:0 var(--et-space-5) var(--et-space-6)}
.m-row{display:flex;flex-wrap:wrap;align-items:center;gap:var(--et-space-3) var(--et-space-4);min-height:64px;padding:var(--et-space-3) 0;border-bottom:1px solid var(--et-border-soft)}
.m-row:last-child{border-bottom:0}
.m-row-label{flex:1 1 160px;min-width:0}
.m-row-label strong{display:block;font-weight:var(--et-weight-emphasis)}
.m-row-label small{display:block;font-size:var(--et-text-caption);color:var(--et-muted)}
.m-value{flex:none;min-height:var(--et-tap-min);display:inline-flex;align-items:center;gap:var(--et-space-1);font-weight:var(--et-weight-emphasis)}
.m-seg{flex:none;display:inline-flex;flex-wrap:wrap;padding:2px;border:1px solid var(--et-border);border-radius:var(--et-radius-md)}
.m-seg button{min-height:var(--et-tap-min);padding:0 var(--et-space-4);border-radius:calc(var(--et-radius-md) - 2px);font-size:var(--et-text-caption);color:var(--et-fg-2)}
.m-seg button[aria-pressed="true"]{background:var(--et-surface-2);color:var(--et-fg);font-weight:var(--et-weight-emphasis)}
.m-switch{position:relative;flex:none;width:52px;height:var(--et-tap-min);display:grid;place-items:center;border-radius:var(--et-radius-pill)}
.m-switch::before{content:"";position:absolute;left:0;width:52px;height:32px;border-radius:999px;background:var(--et-surface-3);transition:background var(--et-motion-fast)}
.m-switch::after{content:"";position:absolute;left:3px;width:26px;height:26px;border-radius:999px;background:var(--et-surface);box-shadow:var(--et-shadow-r1);transition:transform var(--et-motion-fast) var(--et-ease)}
.m-switch[aria-checked="true"]::before{background:var(--et-accent-fill)}
.m-switch[aria-checked="true"]::after{transform:translateX(20px)}
.m-stepper{flex:none;display:inline-flex;align-items:center;border:1px solid var(--et-border);border-radius:var(--et-radius-md)}
.m-stepper button{width:var(--et-tap-min);height:var(--et-tap-min);display:grid;place-items:center;color:var(--et-fg-2)}
.m-stepper output{min-width:44px;text-align:center;font-family:var(--et-font-mono);font-weight:600}
.m-form-card{margin-bottom:var(--et-space-4);padding:var(--et-space-5);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-surface);box-shadow:var(--et-shadow-r1)}
.m-form-card > h3{font-size:var(--et-text-body);font-weight:600}
.m-form-card .m-field + .m-field{margin-top:var(--et-space-4)}
.m-form-card .m-actions{margin-top:var(--et-space-4)}
.m-form-card .m-field-hint{margin-top:var(--et-space-2)}

/* ─── 登录与版本更新介绍 ─── */
.m-login{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:var(--et-space-6);padding:var(--et-space-2) var(--et-space-5) var(--et-space-6)}
.m-eyebrow{display:flex;align-items:center;gap:var(--et-space-2);color:var(--et-accent);font-size:var(--et-text-meta);font-weight:600;letter-spacing:.08em;text-transform:uppercase}
.m-login h2.m-display{font-size:32px;letter-spacing:-.01em}
.m-login-lead{color:var(--et-fg-2)}
.m-points{display:flex;flex-direction:column;gap:var(--et-space-2)}
.m-points li{display:flex;align-items:center;gap:var(--et-space-3);font-size:var(--et-text-caption);color:var(--et-fg-2)}
.m-points li::before{content:"";flex:none;width:10px;height:10px;border-radius:50%;background:var(--et-jade)}
.m-points + .m-meta{margin-top:var(--et-space-2)}
.m-release{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.m-release-head{flex:none;display:flex;align-items:center;gap:var(--et-space-3);padding:var(--et-space-1) var(--et-space-2) var(--et-space-1) var(--et-space-5)}
.m-release-version{padding:0 var(--et-space-3);border-radius:var(--et-radius-pill);background:var(--et-surface-2);font-family:var(--et-font-mono);font-size:var(--et-text-caption);line-height:30px}
.m-release-body{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:var(--et-space-4);padding:var(--et-space-4) var(--et-space-5)}
.m-release-body img{display:block;width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:var(--et-radius-lg);border:1px solid var(--et-border-soft)}
.m-release-body h2.m-display{font-size:28px}
.m-release-dots{display:flex;align-items:center;gap:6px}
.m-release-dots i{display:block;width:6px;height:6px;border-radius:999px;background:var(--et-border)}
.m-release-dots i[aria-current="true"]{width:22px;background:var(--et-fg)}
.m-release-foot{flex:none;display:flex;align-items:center;gap:var(--et-space-3);padding:var(--et-space-3) var(--et-space-5) var(--et-space-3)}
.m-release-foot .m-btn{flex:1 1 0}

/* ─── 软键盘(键盘弹起态) ─── */
.m-screen[data-keyboard="on"] > .m-home{display:none}
.m-screen[data-keyboard="on"] .m-nav{display:none}
/* ─── 软键盘(只在 data-keyboard="on" 时出现;系统键盘不可绘制,这里只表达让位) ─── */
.m-keyboard{display:none;flex:none;grid-template-rows:min-content repeat(3,44px) 44px;gap:8px 6px;padding:var(--et-space-2) var(--et-space-1);background:color-mix(in oklab,var(--et-surface-3) 55%,var(--et-bg));user-select:none}
.m-screen[data-keyboard="on"] .m-keyboard{display:grid}
.m-kb-row{display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:6px;padding:0 3px}
.m-kb-row.is-shift{grid-template-columns:44px repeat(9,minmax(0,1fr)) 44px}
.m-kb-row.is-bottom{grid-template-columns:64px 64px minmax(0,1fr) 88px 72px}
.m-key{display:grid;place-items:center;min-height:44px;border-radius:var(--et-radius-xs);background:var(--et-surface);box-shadow:0 1px 0 var(--et-border);font-size:var(--et-text-caption);color:var(--et-fg)}
.m-key.is-util{background:var(--et-surface-2);color:var(--et-fg-2)}
.m-key.is-send{color:var(--et-accent);font-weight:600}
.m-kb-suggest{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;height:44px;flex:none}
.m-kb-suggest span{display:grid;place-items:center;min-height:44px;font-size:15px}
.m-kb-suggest span:first-child{justify-content:start;padding-left:var(--et-space-3);color:var(--et-muted);font-size:var(--et-text-caption)}

/* ─── 工作台看板 / 统计 / 终端 / 文档 ─── */
.m-wb-state{flex:none;display:flex;align-items:center;gap:var(--et-space-2);min-height:36px;padding:0 var(--et-space-4);font-size:var(--et-text-caption);color:var(--et-muted)}
.m-dot-ok{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--et-success)}
.m-dot-warn{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--et-danger)}
.m-wb-desc{flex:none;padding:0 var(--et-space-4) var(--et-space-2);font-size:var(--et-text-caption);color:var(--et-muted)}
.m-kanban{flex:1 1 0;min-height:0;display:flex;gap:var(--et-space-3);overflow-x:auto;padding:var(--et-space-2) var(--et-space-4) var(--et-space-4);scrollbar-width:none;overscroll-behavior-x:contain}
.m-kanban::-webkit-scrollbar{display:none}
.m-kcol{flex:none;width:250px;display:flex;flex-direction:column;gap:var(--et-space-2);min-height:0}
.m-kcol-head{display:flex;align-items:center;gap:var(--et-space-2);min-height:40px;font-weight:var(--et-weight-emphasis)}
.m-ticket{display:flex;flex-direction:column;gap:var(--et-space-1);padding:var(--et-space-3) var(--et-space-4);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-md);background:var(--et-surface)}
.m-ticket strong{font-size:var(--et-text-caption);font-weight:var(--et-weight-emphasis)}
.m-stats{flex:none;display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:var(--et-space-3);padding:0 var(--et-space-4)}
.m-stat{display:flex;flex-direction:column;gap:var(--et-space-1);padding:var(--et-space-4);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-lg);background:var(--et-surface)}
.m-dist{height:8px;border-radius:999px;background:var(--et-surface-3);overflow:hidden}
.m-dist i{display:block;height:100%;border-radius:999px;background:var(--et-accent-fill)}
.m-term{flex:1 1 auto;min-height:0;margin:0 var(--et-space-4);border:1px solid var(--et-border-soft);border-radius:var(--et-radius-md);background:var(--et-surface-2);overflow:auto}
.m-term pre{margin:0;padding:var(--et-space-4);font-family:var(--et-font-mono);font-size:14px;line-height:1.6}
.m-md{margin:0;padding:0;font-family:var(--et-font-body);font-size:14px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere}
.m-range{width:100%;height:44px;accent-color:var(--et-accent-fill);background:transparent}
.m-banner.is-danger{background:var(--et-danger-soft);color:color-mix(in oklab,var(--et-danger) 62%,var(--et-fg))}
.m-banner.is-danger .m-chip{border-color:color-mix(in oklab,var(--et-danger) 30%,transparent);color:color-mix(in oklab,var(--et-danger) 62%,var(--et-fg));background:transparent}

/* ─── 触屏纪律:悬停只在支持悬停的设备下生效 ─── */
@media (hover:hover) and (pointer:fine) {
  .m-ibtn:hover{background:var(--et-surface-2);color:var(--et-fg)}
  .m-rowitem:hover,.m-account:hover{background:var(--et-surface-2)}
  .m-btn--primary:hover{background:var(--et-accent-fill-hover)}
  .m-tool:hover{color:var(--et-fg)}
  .m-pin{display:none}
  .m-rowitem:hover .m-pin{display:block}
}
@media (hover:none) {
  .m-pin{display:none}
}

/* ─── 平板竖屏(768–1023):图标栏 + 推开式右栏,底部导航退场 ─── */
@container m (width >= 768px) {
  .m-nav{display:none}
  .m-app{grid-template-columns:auto minmax(0,1fr)}
  .m-side{grid-column:1;grid-row:1;position:relative;inset:auto;z-index:auto;width:280px;box-shadow:none;transform:none;visibility:visible;transition:none}
  .m-main{grid-column:2;grid-row:1}
  .m-side:not(:has(.m-side-wide)),.m-app[data-sidebar="closed"] .m-side{width:56px}
  .m-app[data-sidebar="closed"] .m-side :is(.m-side-wide){display:none}
  .m-app[data-sidebar="closed"] .m-side-mark{display:grid}
  .m-app[data-sidebar="closed"] .m-side-head{justify-content:center;padding:var(--et-space-2) var(--et-space-1) 0}
  .m-app[data-sidebar="closed"] .m-side-scroll{padding:var(--et-space-3) 0}
  .m-app[data-sidebar="closed"] .m-rowitem{justify-content:center;padding:0;border-radius:0}
  .m-app[data-sidebar="closed"] .m-side-foot{justify-content:center;padding:var(--et-space-2) 0}
  .m-app[data-sidebar="closed"] .m-side-foot .m-account{display:none}
  .m-mask{display:none}
  .m-app[data-sidebar="open"] .m-main{visibility:visible}
  /* 768–1023:右栏即使声明 track 也按覆盖处理——上游在这个区间是「侧栏先收起,右栏才占轨道」,
     原型简化为覆盖,避免把中栏压到 400 以下(与上游 CENTER_MIN 一致)。 */
  .m-app[data-right="fullscreen"] .m-right{box-shadow:var(--et-shadow-r3)}
  .m-hero-slogan{font-size:32px}
}

/* ─── 平板横屏起(≥1024):三栏 ─── */
@container m (width >= 1024px) {
  .m-app{grid-template-columns:280px minmax(0,1fr) minmax(300px,360px)}
  .m-side{grid-column:1;grid-row:1}
  .m-main{grid-column:2;grid-row:1}
  .m-app[data-sidebar="closed"] .m-side{width:56px}
  .m-app[data-right="track"] .m-right{position:relative;inset:auto;grid-column:3;grid-row:1;z-index:auto;transform:none;visibility:visible;border-left:1px solid var(--et-border-soft);box-shadow:none}
  .m-app[data-right="fullscreen"] .m-right{grid-column:2 / -1}
  .m-app[data-right="none"]{grid-template-columns:280px minmax(0,1fr)}
  .m-app[data-sidebar="closed"][data-right="none"]{grid-template-columns:56px minmax(0,1fr)}
  .m-app[data-sidebar="open"] .m-opener{visibility:hidden}
  .m-thread{padding-left:max(var(--et-space-4),12%);padding-right:max(var(--et-space-4),12%)}
  .m-composer-wrap{padding-left:max(var(--et-space-3),14%);padding-right:max(var(--et-space-3),14%)}
}

/* ─── 减弱动效:去掉位移与循环,只留透明度 ─── */
@media (prefers-reduced-motion:reduce) {
  .m-screen *,.m-screen *::before,.m-screen *::after{animation:none !important;transition-duration:120ms !important}
  .m-side,.m-right{transition:opacity 120ms !important;transform:none !important}
  .m-app:not([data-sidebar="open"]) .m-side{opacity:0;visibility:hidden}
  .m-app[data-right="none"] .m-right{opacity:0;visibility:hidden}
  .m-caret{animation:none !important}
}
`
