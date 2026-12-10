/**
 * 设置分区草稿纯逻辑测试(2026-12-10「模型列表可在配置中查看修改」)。
 *
 * 验证:端点视图 → 草稿、草稿 → 载荷(与宿主 normalizeCatalogConfig 同形且被其接受)、
 * 脏检查、删除/置不可用后默认模型就学校正、就地校验规则与服务端一致。
 */
import { describe, expect, it } from 'vitest'
import {
  draftError,
  draftFromState,
  healDefault,
  isDraftDirty,
  payloadOf,
  type CatalogDraft,
} from '../src/client/catalog-draft.ts'
import { normalizeCatalogConfig, resolveCatalog } from '../src/catalog.ts'

function draftOf(overrides: Partial<CatalogDraft> = {}): CatalogDraft {
  return {
    image: [
      { id: 'img-a', name: 'Image A', available: true, note: '' },
      { id: 'img-b', name: 'Image B', available: false, note: '网关 400' },
    ],
    video: [{ id: 'vid-a', name: 'Video A', available: true, note: '' }],
    defaultImageModel: 'img-a',
    defaultVideoModel: 'vid-a',
    videoEndpoint: '',
    ...overrides,
  }
}

describe('草稿:视图 ↔ 载荷', () => {
  it('端点视图转草稿(缺席字段回落空值)', () => {
    const draft = draftFromState({
      catalog: {
        image: [{ id: 'i', name: 'I', kind: 'image', available: true }],
        video: [{ id: 'v', name: 'V', kind: 'video', available: false, note: '下线' }],
        defaultImageModel: 'i',
        defaultVideoModel: 'v',
      },
      config: { videoEndpoint: 'https://v.example/gen' },
    })
    expect(draft.image).toEqual([{ id: 'i', name: 'I', available: true, note: '' }])
    expect(draft.video).toEqual([{ id: 'v', name: 'V', available: false, note: '下线' }])
    expect(draft.videoEndpoint).toBe('https://v.example/gen')

    const empty = draftFromState({})
    expect(empty).toEqual({ image: [], video: [], defaultImageModel: '', defaultVideoModel: '', videoEndpoint: '' })
  })

  it('草稿载荷被宿主同一套校验接受(前后端规则不漂移)', () => {
    const payload = payloadOf(draftOf({ videoEndpoint: ' https://v.example/gen ' }))
    expect(payload['videoEndpoint']).toBe('https://v.example/gen')
    const config = normalizeCatalogConfig(payload)
    const catalog = resolveCatalog(config)
    expect(catalog.image.map(entry => entry.id)).toEqual(['img-a', 'img-b'])
    expect(catalog.image[1]?.note).toBe('网关 400')
    expect(catalog.defaultImageModel).toBe('img-a')
  })

  it('脏检查:改展示名/默认模型/端点都算脏;重新序列化同值不算脏', () => {
    const saved = draftOf()
    expect(isDraftDirty(draftOf(), saved)).toBe(false)
    expect(isDraftDirty(draftOf({ videoEndpoint: 'https://v.example/x' }), saved)).toBe(true)
    expect(isDraftDirty(draftOf({ image: [{ id: 'img-a', name: '改名', available: true, note: '' }] }), saved)).toBe(true)
    expect(isDraftDirty(draftOf({ defaultImageModel: 'img-a' }), draftOf({ defaultImageModel: 'img-a' }))).toBe(false)
  })
})

describe('草稿:就学校正与校验', () => {
  it('删除当前默认模型后回落到首个可用项', () => {
    const healed = healDefault(draftOf({
      image: [{ id: 'img-b', name: 'Image B', available: true, note: '' }],
      defaultImageModel: 'img-a',
    }))
    expect(healed.defaultImageModel).toBe('img-b')
  })

  it('默认模型被置为不可用后回落到其它可用项;全不可用则回退首条', () => {
    const toOther = healDefault(draftOf({
      image: [
        { id: 'img-a', name: 'A', available: false, note: '停' },
        { id: 'img-b', name: 'B', available: true, note: '' },
      ],
      defaultImageModel: 'img-a',
    }))
    expect(toOther.defaultImageModel).toBe('img-b')

    const allDead = healDefault(draftOf({
      image: [{ id: 'img-a', name: 'A', available: false, note: '停' }],
      defaultImageModel: 'img-a',
    }))
    expect(allDead.defaultImageModel).toBe('img-a')
  })

  it('校验:跨类别重复 id / 不可用无原因 / 默认不可用 / 端点协议', () => {
    expect(draftError(draftOf({
      video: [{ id: 'img-a', name: '撞号', available: true, note: '' }],
    }))).toBe('模型 id 重复:img-a')
    expect(draftError(draftOf({
      image: [{ id: 'x', name: 'X', available: false, note: '  ' }],
    }))).toBe('模型 x 标记为不可用时必须填写原因')
    expect(draftError(draftOf({
      image: [{ id: 'img-a', name: 'A', available: false, note: '停' }],
      defaultImageModel: 'img-a',
    }))).toBe('默认图片模型不能是不可用条目')
    expect(draftError(draftOf({ videoEndpoint: 'ftp://v' }))).toBe('视频端点必须是以 http:// 或 https:// 开头的完整地址')
    expect(draftError(draftOf())).toBe('')
  })
})
