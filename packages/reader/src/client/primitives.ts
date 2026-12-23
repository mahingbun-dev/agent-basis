/**
 * 上游基线客户端的运行时取用:Markdown 渲染件(`MarkdownText`,与文件预览器同一份)。
 *
 * 为什么运行时间接 require:该包不在本仓依赖里(避免把上游客户端类型面拖进 tsc),
 * 且它由 dsh 客户端模块表装载、与本包同处 `window.__ModuleLoader__` 体系;上游
 * documentpreview 包自己就是以 `require("@deepseek-ai/dsh-client-ui-primitives/client")`
 * 取它的。这里用字符串拼接让 esbuild 不做静态解析,运行时由模块表解析。
 * 取不到时调用方降级为纯文本 <pre>(阅读页仍可用)。
 */
import type { ComponentType } from 'react'

/** MarkdownText 的最小 props 面(只传本页用到的)。 */
export interface HostMarkdownProps {
  readonly text: string
  readonly streaming?: boolean
  readonly labels: {
    readonly code: { readonly copyLabel: string; readonly copiedLabel: string }
    readonly footnotes: string
  }
  readonly variant?: 'body' | 'compact'
  /** 本地图片路径解析器(上游 MarkdownText 的 pathImages 面)。 */
  readonly pathImages?: {
    resolve(value: string): string | undefined
  } | undefined
}

declare const require: ((id: string) => unknown) | undefined

let cached: ComponentType<HostMarkdownProps> | null | undefined

/** 取上游 Markdown 渲染组件;不可用时返回 undefined。 */
export function getHostMarkdown(): ComponentType<HostMarkdownProps> | undefined {
  if (cached !== undefined) return cached ?? undefined
  try {
    if (typeof require !== 'function') {
      cached = null
      return undefined
    }
    const id = ['@deepseek-ai', 'dsh-client-ui-primitives/client'].join('/')
    const mod = require(id) as { MarkdownText?: ComponentType<HostMarkdownProps> } | undefined
    cached = mod?.MarkdownText === undefined ? null : mod.MarkdownText
  } catch {
    cached = null
  }
  return cached ?? undefined
}

/** 供单测/诊断重置缓存。 */
export function resetHostMarkdownCache(): void {
  cached = undefined
}
