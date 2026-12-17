/**
 * model-catalog 纯函数层:llm-pi-ai 配置行→「视觉」索引提取;catalog 不可变富化。
 * 配置形状对构 pi-ai config(modelFields.input / modelOverrides / defaultInput)。
 */
import { describe, expect, it } from 'vitest'
import {
  IMAGE_GEN_BADGE,
  IMAGE_GEN_PRESET_ID,
  VIDEO_GEN_BADGE,
  VIDEO_GEN_PRESET_ID,
  VISION_BADGE,
  classifyModelCapability,
  enrichModelCatalog,
  filterModelCatalogForPreset,
  isModelAllowedForPreset,
  presetFromProjections,
  readHostModelCatalog,
  visionIndexFromConfigEditor,
} from '../src/model-catalog.ts'

describe('visionIndexFromConfigEditor', () => {
  it('提取:显式 input 胜、defaultInput 只兜真未知、非 pi-ai 行不采', () => {
    const index = visionIndexFromConfigEditor({
      entries: [
        // 非承载行:同形状配置也不采(只认 llm-pi-ai)
        { entry: { options: { id: 'other-row' } }, override: { providers: { rogue: { models: [{ id: 'x', input: ['image'] }] } } } },
        { entry: { options: { id: 'llm-pi-ai' } }, override: { providers: {
          litellm: {
            defaultInput: ['text'],
            models: [
              { id: 'm-text', input: ['text'] },
              { id: 'm-vision', input: ['text', 'image'] },
              { id: 'm-inherit' }, // 缺 input=schemastery 物化 [] 的「继承目录」语义 → 落 defaultInput
            ],
            modelOverrides: { 'm-catalog': { input: ['image'] }, 'm-catalog-empty': { input: [] } },
          },
          other: { models: [{ id: 'o-vision', input: ['image'] }] },
        } } },
      ],
    })
    expect([...index.keys()].sort()).toEqual(['litellm', 'other'])
    expect(index.get('litellm')!).toEqual(new Set(['m-vision', 'm-catalog']))
    expect(index.get('other')!).toEqual(new Set(['o-vision']))
  })

  it('defaultInput 含 image 时未知面打标;畸形配置逐级容忍不炸', () => {
    const index = visionIndexFromConfigEditor({
      entries: [{ entry: { options: { id: 'llm-pi-ai' } }, override: { providers: {
        route: { defaultInput: ['text', 'image'], models: [{ id: 'a' }, { id: 'b', input: [] }] },
      } } }],
    })
    // a 缺 input 继承路由声明;b 显式空=「继承」同语义,一并落 defaultInput
    expect(index.get('route')!).toEqual(new Set(['a', 'b']))
    expect(visionIndexFromConfigEditor(null).size).toBe(0)
    expect(visionIndexFromConfigEditor(undefined).size).toBe(0)
    expect(visionIndexFromConfigEditor({ entries: 'junk' }).size).toBe(0)
    expect(visionIndexFromConfigEditor({ entries: [{ entry: { options: { id: 'llm-pi-ai' } }, override: {} }] }).size).toBe(0)
    expect(visionIndexFromConfigEditor({ entries: [{ entry: { options: { id: 'llm-pi-ai' } }, override: { providers: { broken: null, ghost: 'x' } } }] }).size).toBe(0)
  })
})

describe('enrichModelCatalog', () => {
  interface SpecModel { readonly id: string; readonly name: string; readonly badge?: unknown }
  interface SpecCatalog {
    readonly default: { readonly provider: string; readonly model: string }
    readonly routableProviders: readonly string[]
    readonly failures: readonly { readonly id: string; readonly name: string; readonly message: string }[]
    readonly groups: readonly { readonly id: string; readonly name: string; readonly models: readonly SpecModel[] }[]
  }

  it('只补缺;provider 自带 badge/failures/default 未触字段原样;上游值不被变异', () => {
    const catalog: SpecCatalog = {
      default: { provider: 'litellm', model: 'v1' },
      routableProviders: ['litellm'],
      failures: [{ id: 'ghost', name: 'ghost', message: 'no key' }],
      groups: [{ id: 'litellm', name: 'gw', models: [
        { id: 'v1', name: 'Vision One' },
        { id: 't1', name: 'Text One' },
        { id: 'p1', name: 'Provider Badged', badge: { text: '官方', tone: 'info' } },
      ] }],
    }
    const index = new Map([['litellm', new Set(['v1', 'p1'])]])
    const out = enrichModelCatalog(catalog, index)
    expect(out).not.toBe(catalog) // 触路径有拷贝
    expect(out.groups[0]!.models[0]!.badge).toEqual(VISION_BADGE)
    expect(out.groups[0]!.models[1]!.badge).toBeUndefined()
    // provider 自带 badge(官方 listing 来源)不覆盖
    expect(out.groups[0]!.models[2]!.badge).toEqual({ text: '官方', tone: 'info' })
    // 未触容器引用原样(结构性共享,不深拷贝)
    expect(out.failures).toBe(catalog.failures)
    expect(out.default).toBe(catalog.default)
    expect(out.groups[0]!.models).not.toBe(catalog.groups[0]!.models)
    // 输入对象永不变异
    expect(catalog.groups[0]!.models[0]!).not.toHaveProperty('badge')
  })

  it('空索引/缺 groups=引用原样返回(纯透传退化)', () => {
    const catalog = { groups: [{ id: 'g', models: [{ id: 'm' }] }] }
    expect(enrichModelCatalog(catalog, new Map())).toBe(catalog)
    expect(enrichModelCatalog({}, new Map([['g', new Set(['m'])]]))).toEqual({})
  })

  it('为图片生成/视频生成模型自动补「图片生成」与「视频生成」badge', () => {
    const catalog = {
      groups: [{
        id: 'opendesign-media',
        models: [
          { id: 'nano-banana-2', name: 'Nano Banana 2' },
          { id: 'wan-2.7', name: 'Wan 2.7' },
          { id: 'gpt-5.4', name: 'GPT 5.4' },
        ],
      }],
    }
    const out = enrichModelCatalog(catalog, new Map([['opendesign-media', new Set(['gpt-5.4'])]]))
    expect(out.groups[0]!.models[0]!).toMatchObject({ badge: IMAGE_GEN_BADGE })
    expect(out.groups[0]!.models[1]!).toMatchObject({ badge: VIDEO_GEN_BADGE })
    expect(out.groups[0]!.models[2]!).toMatchObject({ badge: VISION_BADGE })
  })
})

describe('多模态能力分类与按预设过滤', () => {
  const fullCatalog = {
    groups: [
      {
        id: 'opendesign',
        name: 'OpenDesign',
        models: [
          { id: 'gpt-5.4', name: 'GPT 5.4', badge: VISION_BADGE },
          { id: 'deepseek-v3.2', name: 'DeepSeek V3.2' },
        ],
      },
      {
        id: 'opendesign-media',
        name: 'OpenDesign 多模态',
        models: [
          { id: 'nano-banana-2', name: 'Nano Banana 2', badge: IMAGE_GEN_BADGE },
          { id: 'seedream-5.5', name: 'Seedream 5.5', badge: IMAGE_GEN_BADGE },
          { id: 'wan-2.7', name: 'Wan 2.7', badge: VIDEO_GEN_BADGE },
          { id: 'doubao-seedance-2-5-260628', name: 'Doubao Seedance 2.5', badge: VIDEO_GEN_BADGE },
        ],
      },
    ],
  }

  it('classifyModelCapability 识别 badge 与已知模型 id', () => {
    expect(classifyModelCapability({ id: 'custom-img', badge: IMAGE_GEN_BADGE })).toBe('image-gen')
    expect(classifyModelCapability({ id: 'custom-vid', badge: VIDEO_GEN_BADGE })).toBe('video-gen')
    expect(classifyModelCapability({ id: 'nano-banana-2' })).toBe('image-gen')
    expect(classifyModelCapability({ id: 'wan-2.7' })).toBe('video-gen')
    expect(classifyModelCapability({ id: 'gpt-5.4', badge: VISION_BADGE })).toBe('chat')
  })

  it('2026-12-10 网关新增条目的无 badge 兜底分类(id 集合已同步)', () => {
    expect(classifyModelCapability({ id: 'nano-banana-3' })).toBe('image-gen')
    expect(classifyModelCapability({ id: 'nano-banana-3-lite' })).toBe('image-gen')
    expect(classifyModelCapability({ id: 'happywan' })).toBe('video-gen')
    expect(classifyModelCapability({ id: 'happywan-lite' })).toBe('video-gen')
    expect(classifyModelCapability({ id: 'magi-2' })).toBe('video-gen')
    // 用户在设置里新增的自定义模型:无 badge、不在集合内 → 按对话处理(不会误入生成预设);
    // 适配器自带 badge 时(实际运行路径)按 badge 分类,见上一用例。
    expect(classifyModelCapability({ id: 'user-added-image' })).toBe('chat')
  })

  it('文生图预设仅保留图片生成模型并剔除非多模态供应商', () => {
    const out = filterModelCatalogForPreset(fullCatalog, IMAGE_GEN_PRESET_ID)
    expect(out.groups.map(g => g.id)).toEqual(['opendesign-media'])
    expect(out.groups[0]!.models.map(m => m.id)).toEqual(['nano-banana-2', 'seedream-5.5'])
  })

  it('视频生成预设仅保留视频生成模型并剔除非多模态与图片模型', () => {
    const out = filterModelCatalogForPreset(fullCatalog, VIDEO_GEN_PRESET_ID)
    expect(out.groups.map(g => g.id)).toEqual(['opendesign-media'])
    expect(out.groups[0]!.models.map(m => m.id)).toEqual(['wan-2.7', 'doubao-seedance-2-5-260628'])
  })

  it('普通预设隐藏图片/视频生成模型，保留对话与视觉模型', () => {
    const out = filterModelCatalogForPreset(fullCatalog, 'standard')
    expect(out.groups.map(g => g.id)).toEqual(['opendesign'])
    expect(out.groups[0]!.models.map(m => m.id)).toEqual(['gpt-5.4', 'deepseek-v3.2'])
  })

  it('isModelAllowedForPreset 拒绝跨预设选模', () => {
    expect(isModelAllowedForPreset(IMAGE_GEN_PRESET_ID, { id: 'nano-banana-2' })).toBe(true)
    expect(isModelAllowedForPreset(IMAGE_GEN_PRESET_ID, { id: 'gpt-5.4' })).toBe(false)
    expect(isModelAllowedForPreset(IMAGE_GEN_PRESET_ID, { id: 'wan-2.7' })).toBe(false)
    expect(isModelAllowedForPreset(VIDEO_GEN_PRESET_ID, { id: 'wan-2.7' })).toBe(true)
    expect(isModelAllowedForPreset(VIDEO_GEN_PRESET_ID, { id: 'nano-banana-2' })).toBe(false)
    expect(isModelAllowedForPreset('standard', { id: 'gpt-5.4' })).toBe(true)
    expect(isModelAllowedForPreset('standard', { id: 'nano-banana-2' })).toBe(false)
    expect(isModelAllowedForPreset(undefined, { id: 'wan-2.7' })).toBe(false)
  })
})

describe('readHostModelCatalog(rc.2 modelController.catalog 回退)', () => {
  const rc2Catalog = { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] }] }

  it('rc.2:sessionController 无 modelCatalog 时读 modelController.catalog()', async () => {
    let called = 0
    const reflect = {
      get(name: string): unknown {
        if (name === 'sessionController') return {}
        if (name === 'modelController') {
          return {
            catalog: async () => {
              called += 1
              return rc2Catalog
            },
          }
        }
        return undefined
      },
    }
    expect(await readHostModelCatalog(reflect)).toEqual(rc2Catalog)
    expect(called).toBe(1)
  })

  it('旧桩:sessionController.modelCatalog 存在时优先使用(rc.5 兼容)', async () => {
    const legacy = { groups: [{ id: 'legacy', models: [] }] }
    let rc2Called = 0
    const reflect = {
      get(name: string): unknown {
        if (name === 'sessionController') return { modelCatalog: async () => legacy }
        if (name === 'modelController') return { catalog: async () => { rc2Called += 1; return rc2Catalog } }
        return undefined
      },
    }
    expect(await readHostModelCatalog(reflect)).toEqual(legacy)
    expect(rc2Called).toBe(0)
  })

  it('缺席/抛错 → undefined(调用方按空目录处理)', async () => {
    expect(await readHostModelCatalog(undefined)).toBeUndefined()
    expect(await readHostModelCatalog({ get: () => undefined })).toBeUndefined()
    expect(await readHostModelCatalog({ get: () => ({ catalog: async () => { throw new Error('boom') } }) })).toBeUndefined()
  })
})

describe('presetFromProjections', () => {
  it('按上游 SessionProjectionsValue 真形状读 values.agentPreset', () => {
    // 活会话 / 冷会话:sequenced + values
    expect(presetFromProjections({ kind: 'sequenced', asOfSeq: 7, values: { agentPreset: IMAGE_GEN_PRESET_ID } }))
      .toBe(IMAGE_GEN_PRESET_ID)
    // 需迁移分支同样把值放在 values 下
    expect(presetFromProjections({ kind: 'migration-required', values: { agentPreset: VIDEO_GEN_PRESET_ID } }))
      .toBe(VIDEO_GEN_PRESET_ID)
  })

  it('空/畸形/缺席一律 undefined,且不认「错层级」的包裹形状', () => {
    expect(presetFromProjections(null)).toBeUndefined()
    expect(presetFromProjections(undefined)).toBeUndefined()
    expect(presetFromProjections({ kind: 'sequenced', asOfSeq: 3, values: {} })).toBeUndefined()
    // agentPreset 投影的 state 可为 null(未选预设)
    expect(presetFromProjections({ kind: 'sequenced', asOfSeq: 3, values: { agentPreset: null } })).toBeUndefined()
    expect(presetFromProjections({ kind: 'sequenced', asOfSeq: 3, values: { agentPreset: '' } })).toBeUndefined()
    expect(presetFromProjections({ values: 'junk' })).toBeUndefined()
    // 回归锚点:这层包裹是上下游都不存在的错形状——曾导致文生图/视频生成
    // 预设下选任何生成模型都被按普通对话拒绝(红字提示)。
    expect(presetFromProjections({ projections: { agentPreset: IMAGE_GEN_PRESET_ID } })).toBeUndefined()
    expect(presetFromProjections({ agentPreset: IMAGE_GEN_PRESET_ID })).toBeUndefined()
  })
})
