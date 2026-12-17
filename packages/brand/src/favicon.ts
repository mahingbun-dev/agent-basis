/**
 * 恒灵品牌 favicon(服务端 index.html 与 /eterna-brand/icon.svg 路由共用)。
 *
 * 规范:Webflow Blue 圆角底 + 白色闪电,16px 可辨;assets/icon.svg 是带恒环的
 * 完整标(更大尺寸使用),favicon 采用纯闪电变体。
 */
export const FAVICON_SVG = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' rx='5.25' fill='#146ef5'/><path d='M13 2L4.5 13.5H11L9.5 22 19 10.5h-6.5L13 2Z' fill='#ffffff'/></svg>"

/** 品牌 favicon 的稳定公开路由路径(brand 插件 exact 路由;不随上游静态文件变化)。 */
export const FAVICON_ROUTE_PATH = '/eterna-brand/icon.svg'
