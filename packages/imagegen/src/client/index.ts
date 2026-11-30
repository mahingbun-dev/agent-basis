/**
 * @eterna/imagegen 浏览器半边装配:官方 `settings.section` 槽注册「多模态生成」分区。
 * 展示图片生成/视频生成两类多模态模型目录、对应预设说明与默认偏好,
 * 不另造独立页面(AGENTS.md:设置类功能 = 设置弹窗分区)。
 */
import { ImageGenSection } from './ImageGenSection.tsx'
import { installImageGenStyles } from './styles.ts'

export const inject = ['slots']

/** 本插件的分区 id(宿主按它去重/排序)。 */
export const SECTION_ID = 'eterna-imagegen.settings'

interface SlotsFace {
  inject(name: string, fn: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

/**
 * 浏览器插件体:注册「多模态生成」设置分区。
 * @param ctx - 浏览器插件上下文。
 * @returns 撤销函数(分区贡献随插件 fiber 自撤)。
 */
export function apply(ctx: { slots: SlotsFace }): () => void {
  installImageGenStyles()
  return ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SECTION_ID,
    order: 60,
    label: () => '多模态生成',
  }, ImageGenSection))
}
