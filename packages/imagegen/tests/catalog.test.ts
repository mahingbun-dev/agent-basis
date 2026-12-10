/**
 * 目录纯逻辑 + 文件桥测试(2026-12-10「模型列表可在配置中查看修改」)。
 *
 * 覆盖:
 * - 种子表不变量(默认模型指向可用项;不可用条目必须有原因);
 * - resolveCatalog 的合成与默认回落(用户目录覆盖、用户默认失效回落种子/首个可用);
 * - normalizeCatalogConfig 的校验(重复 id、不可用无原因、默认模型类型、端点协议);
 * - discoverMediaModels / mergeDiscoveredCatalog(网关形状解析、kind 纠正、新条目保留用户编辑);
 * - 文件桥读写(原子替换、mtime 热读、损坏回退种子、空目录拒绝)。
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_CATALOG,
  CatalogError,
  catalogConfigOf,
  catalogKindOf,
  discoverMediaModels,
  findCatalogEntry,
  mergeDiscoveredCatalog,
  normalizeCatalogConfig,
  normalizeCatalogEntry,
  resolveCatalog,
} from '../src/catalog.ts'
import {
  CATALOG_FILE,
  catalogPath,
  readCatalogConfig,
  readEffectiveCatalog,
  resetCatalogCache,
  writeCatalogConfig,
} from '../src/catalog-bridge.ts'

let home: string | undefined
const savedHome = process.env['DSH_HOME']

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'eterna-imagegen-catalog-'))
  process.env['DSH_HOME'] = home
  resetCatalogCache()
})

afterEach(() => {
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
  resetCatalogCache()
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
})

describe('种子目录不变量', () => {
  it('默认模型指向可用条目', () => {
    expect(findCatalogEntry(DEFAULT_CATALOG, DEFAULT_CATALOG.defaultImageModel)?.available).toBe(true)
    expect(findCatalogEntry(DEFAULT_CATALOG, DEFAULT_CATALOG.defaultVideoModel)?.available).toBe(true)
  })

  it('不可用条目必须带原因', () => {
    for (const entry of [...DEFAULT_CATALOG.image, ...DEFAULT_CATALOG.video].filter(item => !item.available)) {
      expect(entry.note, `${entry.id} 缺 note`).toBeTruthy()
    }
  })

  it('种子表覆盖网关实测的 11 图 + 6 视频', () => {
    expect(DEFAULT_CATALOG.image).toHaveLength(11)
    expect(DEFAULT_CATALOG.video).toHaveLength(6)
    expect(DEFAULT_CATALOG.video.map(entry => entry.id)).toEqual([
      'doubao-seedance-2-5-260628',
      'doubao-seedance-2-5-flash-261115',
      'happywan',
      'happywan-lite',
      'magi-2',
      'wan-2.7',
    ])
    expect(DEFAULT_CATALOG.image.map(entry => entry.id)).toContain('nano-banana-3')
    expect(DEFAULT_CATALOG.image.map(entry => entry.id)).toContain('nano-banana-3-lite')
  })
})

describe('resolveCatalog', () => {
  it('未配置时返回种子表', () => {
    expect(resolveCatalog(undefined)).toEqual(DEFAULT_CATALOG)
  })

  it('用户整份目录覆盖种子(按 kind 分列)', () => {
    const catalog = resolveCatalog({
      models: [
        { id: 'a', name: 'A', kind: 'image', available: true },
        { id: 'b', name: 'B', kind: 'video', available: true },
      ],
      defaultImageModel: 'a',
      defaultVideoModel: 'b',
    })
    expect(catalog.image.map(entry => entry.id)).toEqual(['a'])
    expect(catalog.video.map(entry => entry.id)).toEqual(['b'])
    expect(catalog.defaultImageModel).toBe('a')
    expect(catalog.defaultVideoModel).toBe('b')
  })

  it('用户默认模型失效时回落种子默认 → 首个可用 → 首个条目 → 空串', () => {
    const seeded = resolveCatalog({
      models: [DEFAULT_CATALOG.image[0]!, DEFAULT_CATALOG.image[1]!],
    })
    expect(seeded.defaultImageModel).toBe(DEFAULT_CATALOG.image[0]!.id)

    const fallbackFirst = resolveCatalog({
      models: [
        { id: 'gone', name: 'Gone', kind: 'image', available: false, note: 'x' },
        { id: 'live', name: 'Live', kind: 'image', available: true },
      ],
      defaultImageModel: 'gone',
    })
    expect(fallbackFirst.defaultImageModel).toBe('live')

    const empty = resolveCatalog({ models: [] })
    expect(empty.defaultImageModel).toBe('')
    expect(empty.defaultVideoModel).toBe('')
  })

  it('default 指向不存在或不可用条目时不被采纳', () => {
    const catalog = resolveCatalog({
      models: [{ id: 'live', name: 'Live', kind: 'image', available: true }],
      defaultImageModel: 'no-such',
    })
    expect(catalog.defaultImageModel).toBe('live')
  })
})

describe('normalizeCatalogConfig', () => {
  it('拒绝重复 id', () => {
    expect(() => normalizeCatalogConfig({
      models: [
        { id: 'x', kind: 'image', available: true },
        { id: 'x', kind: 'video', available: true },
      ],
    })).toThrow(CatalogError)
  })

  it('拒绝不可用但没写原因的条目', () => {
    expect(() => normalizeCatalogConfig({
      models: [{ id: 'x', kind: 'image', available: false }],
    })).toThrow(/必须填写原因/)
  })

  it('视频端点必须是 http(s) 完整地址;空串视为未配置', () => {
    expect(() => normalizeCatalogConfig({ videoEndpoint: 'ftp://x' })).toThrow(/http/)
    expect(normalizeCatalogConfig({ videoEndpoint: '  ' })).toEqual({})
    expect(normalizeCatalogConfig({ videoEndpoint: ' https://v.example/x ' })).toEqual({ videoEndpoint: 'https://v.example/x' })
  })

  it('normalizeCatalogEntry 对畸形输入返回 undefined', () => {
    expect(normalizeCatalogEntry({ id: '' })).toBeUndefined()
    expect(normalizeCatalogEntry({ id: 'x', kind: 'chat' })).toBeUndefined()
    expect(normalizeCatalogEntry({ id: 'x', kind: 'image' })).toEqual({ id: 'x', name: 'x', kind: 'image', available: true })
  })
})

describe('网关发现', () => {
  const payload = {
    data: [
      { id: 'chat-model', architecture: { output_modalities: ['text'] } },
      { id: 'img-a', architecture: { output_modalities: ['image'] } },
      { id: 'vid-a', architecture: { output_modalities: ['video'] } },
      { id: 'both', architecture: { output_modalities: ['image', 'video'] } },
      { id: 'broken' },
      { id: 'img-a', architecture: { output_modalities: ['image'] } },
    ],
  }

  it('只挑 image/video,同条多模态按 video 记,去重,畸形跳过', () => {
    expect(discoverMediaModels(payload)).toEqual([
      { id: 'img-a', kind: 'image' },
      { id: 'vid-a', kind: 'video' },
      { id: 'both', kind: 'video' },
    ])
  })

  it('非对象/缺 data 返回空数组(不抛)', () => {
    expect(discoverMediaModels(null)).toEqual([])
    expect(discoverMediaModels({})).toEqual([])
  })

  it('merge 保留用户对已有条目的编辑,新增缺失条目,kind 以网关为准', () => {
    const current = resolveCatalog({
      models: [
        { id: 'img-a', name: '我的名字', kind: 'image', available: false, note: '我改的' },
        { id: 'old', name: 'Old', kind: 'video', available: true },
      ],
    })
    const merged = mergeDiscoveredCatalog(current, [
      { id: 'img-a', kind: 'image' },
      { id: 'vid-new', kind: 'video' },
    ])
    expect(merged.image).toEqual([{ id: 'img-a', name: '我的名字', kind: 'image', available: false, note: '我改的' }])
    expect(merged.video.map(entry => entry.id)).toEqual(['vid-new'])
    // 网关已不再列出的 old 被移除(整份目录=网关为准),默认模型回落到可用项。
    expect(merged.defaultVideoModel).toBe('vid-new')
  })

  it('kind 纠正:已有条目被网关改判为另一类', () => {
    const current = resolveCatalog({ models: [{ id: 'x', name: 'X', kind: 'image', available: true }] })
    const merged = mergeDiscoveredCatalog(current, [{ id: 'x', kind: 'video' }])
    expect(merged.image).toEqual([])
    expect(merged.video.map(entry => entry.id)).toEqual(['x'])
  })
})

describe('文件桥', () => {
  it('写后立即可读(缓存失效),整份配置往返一致', () => {
    const saved = writeCatalogConfig({
      models: [{ id: 'n1', name: 'N1', kind: 'image', available: true }],
      defaultImageModel: 'n1',
      videoEndpoint: 'https://v.example/gen',
    })
    expect(saved.image.map(entry => entry.id)).toEqual(['n1'])
    expect(readCatalogConfig()?.videoEndpoint).toBe('https://v.example/gen')
    expect(catalogPath()).toBe(join(home!, '.eterna', CATALOG_FILE))
    expect(readEffectiveCatalog().defaultImageModel).toBe('n1')
  })

  it('文件损坏时回退种子目录(生成不中断)', () => {
    const path = catalogPath()
    mkdirSync(join(home!, '.eterna'), { recursive: true })
    writeFileSync(path, '{not json')
    expect(readCatalogConfig()).toBeUndefined()
    expect(readEffectiveCatalog().image).toHaveLength(DEFAULT_CATALOG.image.length)
  })

  it('空目录被拒绝(模型选择器整组消失属破坏性状态)', () => {
    expect(() => writeCatalogConfig({ models: [] })).toThrow(/目录不能为空/)
  })

  it('catalogConfigOf 落盘整份生效目录(供端点整份保存)', () => {
    const config = catalogConfigOf(DEFAULT_CATALOG, { videoEndpoint: 'https://v.example/gen' })
    expect(config.models?.length).toBe(DEFAULT_CATALOG.image.length + DEFAULT_CATALOG.video.length)
    expect(config.videoEndpoint).toBe('https://v.example/gen')
  })

  it('catalogKindOf 按目录判定类别', () => {
    expect(catalogKindOf(DEFAULT_CATALOG, 'nano-banana-3')).toBe('image')
    expect(catalogKindOf(DEFAULT_CATALOG, 'magi-2')).toBe('video')
    expect(catalogKindOf(DEFAULT_CATALOG, 'chat-x')).toBeUndefined()
  })
})
