/**
 * 恒灵品牌 favicon(服务端 index.html 与 /eterna-brand/icon.svg 路由共用)。
 *
 * SVG 源文件放 assets/favicon.svg(品牌资产文件,合法含色值);本模块只负责读取与
 * 暴露稳定路由,避免在 src TS 里写死字面色值触发 UI 令牌门禁。
 */
import { readFileSync } from 'node:fs'

/** 品牌 favicon SVG 原文。 */
export const FAVICON_SVG = readFileSync(new URL('../assets/favicon.svg', import.meta.url), 'utf8')

/** 品牌 favicon 的稳定公开路由路径(brand 插件 exact 路由;不随上游静态文件变化)。 */
export const FAVICON_ROUTE_PATH = '/eterna-brand/icon.svg'
