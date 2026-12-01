/**
 * 60 号 WP6:账号模型策略设置面(读/保存/CAS/能力校验/损坏文件)。
 *
 * 核心断言:
 * - 空策略不落盘也能读(未配置 = 所有 primary 为 null);
 * - 保存是「脏字段合并 + 整份校验 + revision+1」,CAS 冲突不覆盖;
 * - 目录能力硬失败**先于落盘**被拒(§7.3 保存层),非阻断项只给提示;
 * - 坏文件不改写、不静默清空(§7 纪律)。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createModelPolicyFace, previewModelPolicySave } from '../src/policy/model-policy-face.ts'
import { emptyModelPolicy, MODEL_POLICY_FILE, modelPolicyPath, type ModelCapabilities, type ModelCatalogPort } from '../src/index.ts'

const dirs: string[] = []
const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-mp-face-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }) })

/** 目录夹具:只认列出的模型;caps 缺省带文本输出 + 工具。 */
function catalogOf(entries: ReadonlyArray<{ provider: string; model: string } & Partial<ModelCapabilities>>): ModelCatalogPort {
  const byKey = new Map(entries.map(entry => [`${entry.provider}/${entry.model}`, entry]))
  return {
    capabilitiesOf: (provider, model) => {
      const entry = byKey.get(`${provider}/${model}`)
      if (entry === undefined) return undefined
      const caps: ModelCapabilities = { outputModality: 'text', toolCalling: true, ...entry, provider, model, enabled: entry.enabled ?? true }
      return caps
    },
  }
}

/** 读面结果收窄(测试里断言 ok 后再取 revisions)。 */
function revisionOf(face: ReturnType<typeof createModelPolicyFace>, root?: string): number {
  const read = face.read(root)
  return read.ok ? read.revision : -1
}
const choice = (provider: string, model: string): { provider: string; model: string } => ({ provider, model })

describe('读面:未配置 → 空策略(不猜模型)', () => {
  it('文件不存在返回七角色齐备的 primary=null 文档,revision=0', () => {
    const face = createModelPolicyFace({ workspaceRoot: workspace() })
    const read = face.read()
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.revision).toBe(0)
    for (const role of ['orchestrator', 'simple', 'code', 'research', 'reviewer', 'image', 'video'] as const) {
      expect(read.document[role].primary, role).toBeNull()
    }
  })

  it('坏文件读面报 corrupt(不静默当空策略)', () => {
    const root = workspace()
    mkdirSync(dirname(modelPolicyPath(root)), { recursive: true })
    writeFileSync(modelPolicyPath(root), '{ 不是 JSON', 'utf8')
    const read = createModelPolicyFace({ workspaceRoot: root }).read()
    expect(read.ok).toBe(false)
    if (read.ok) return
    expect(read.code).toBe('corrupt')
  })
})

describe('保存:脏字段合并 + CAS + 原子写', () => {
  it('只提交 orchestrator → 其它角色保持原值,revision 递增', () => {
    const root = workspace()
    const face = createModelPolicyFace({ workspaceRoot: root })
    const catalog = catalogOf([{ provider: 'pi', model: 'big' }])
    const saved = face.save(root, 0, { orchestrator: { primary: choice('pi', 'big'), fallbacks: [] } }, catalog)
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.revision).toBe(1)
    expect(saved.document.orchestrator.primary).toEqual({ provider: 'pi', model: 'big' })
    expect(saved.document.simple.primary).toBeNull()
    expect(face.read().ok).toBe(true)
  })

  it('落盘文件就是内存文档(读者看到的版本一致)', () => {
    const root = workspace()
    const face = createModelPolicyFace({ workspaceRoot: root })
    face.save(root, 0, { simple: { primary: choice('pi', 'small'), fallbacks: [] } })
    const onDisk = JSON.parse(readFileSync(modelPolicyPath(root), 'utf8')) as { revision: number; simple: { primary: { model: string } } }
    expect(onDisk.revision).toBe(1)
    expect(onDisk.simple.primary.model).toBe('small')
    expect(modelPolicyPath(root)).toBe(join(root, MODEL_POLICY_FILE))
  })

  it('revision 过期 → conflict,不覆盖磁盘', () => {
    const root = workspace()
    const face = createModelPolicyFace({ workspaceRoot: root })
    face.save(root, 0, { simple: { primary: choice('pi', 'a'), fallbacks: [] } })
    const stale = face.save(root, 0, { simple: { primary: choice('pi', 'b'), fallbacks: [] } })
    expect(stale.ok).toBe(false)
    if (stale.ok) return
    expect(stale.code).toBe('conflict')
    if (stale.code !== 'conflict') return
    expect(stale.currentRevision).toBe(1)
    const read = face.read()
    expect(read.ok ? read.document.simple.primary : undefined).toEqual({ provider: 'pi', model: 'a' })
  })

  it('未知角色键被点名拒(拼错不静默落盘)', () => {
    const root = workspace()
    const saved = createModelPolicyFace({ workspaceRoot: root }).save(root, 0, { orchesterator: {} })
    expect(saved.ok).toBe(false)
    if (saved.ok) return
    expect(saved.code).toBe('invalid')
    expect(saved.message).toContain('未知角色')
  })

  it('结构非法(primary 缺 model)→ invalid,且指针可定位', () => {
    const root = workspace()
    const saved = createModelPolicyFace({ workspaceRoot: root }).save(root, 0, { simple: { primary: { provider: 'pi' }, fallbacks: [] } })
    expect(saved.ok).toBe(false)
    if (saved.ok) return
    expect(saved.code).toBe('invalid')
  })
})

describe('§7.3 保存层能力校验', () => {
  it('模型不在目录 → invalid,且**不落盘**', () => {
    const root = workspace()
    const face = createModelPolicyFace({ workspaceRoot: root })
    const catalog = catalogOf([{ provider: 'pi', model: 'known' }])
    const saved = face.save(root, 0, { orchestrator: { primary: choice('pi', 'ghost'), fallbacks: [] } }, catalog)
    expect(saved.ok).toBe(false)
    if (saved.ok) return
    expect(saved.code).toBe('invalid')
    expect(saved.message).toContain('模型能力不符')
    expect(revisionOf(face)).toBe(0)
  })

  it('媒体角色模态不符 → invalid(图片角色不能选文本模型)', () => {
    const root = workspace()
    const catalog = catalogOf([{ provider: 'pi', model: 'chatty', outputModality: 'text' }])
    const saved = createModelPolicyFace({ workspaceRoot: root })
      .save(root, 0, { image: { primary: choice('pi', 'chatty'), fallbacks: [] } }, catalog)
    expect(saved.ok).toBe(false)
    if (saved.ok) return
    expect(saved.message).toContain('图片')
  })

  it('能力未知只给警告,不阻断保存(不误标支持也不误拒)', () => {
    const root = workspace()
    const catalog: ModelCatalogPort = {
      capabilitiesOf: (provider, model) => ({ provider, model, enabled: true }),
    }
    const saved = createModelPolicyFace({ workspaceRoot: root })
      .save(root, 0, { code: { primary: choice('pi', 'coder'), fallbacks: [] } }, catalog)
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.warnings.length).toBeGreaterThan(0)
  })

  it('不给目录时不校验能力(纯结构保存;单账号旧部署形态)', () => {
    const root = workspace()
    const saved = createModelPolicyFace({ workspaceRoot: root }).save(root, 0, { simple: { primary: choice('x', 'y'), fallbacks: [] } })
    expect(saved.ok).toBe(true)
  })
})

describe('多账号:同面按工作区根隔离', () => {
  it('A/B 各自保存互不影响', () => {
    const face = createModelPolicyFace({ workspaceRoot: workspace() })
    const a = workspace()
    const b = workspace()
    face.save(a, 0, { simple: { primary: choice('pi', 'a-model'), fallbacks: [] } })
    face.save(b, 0, { simple: { primary: choice('pi', 'b-model'), fallbacks: [] } })
    const readA = face.read(a)
    const readB = face.read(b)
    expect(readA.ok ? readA.document.simple.primary : undefined).toEqual({ provider: 'pi', model: 'a-model' })
    expect(readB.ok ? readB.document.simple.primary : undefined).toEqual({ provider: 'pi', model: 'b-model' })
    expect(revisionOf(face, a)).toBe(1)
    expect(revisionOf(face, b)).toBe(1)
  })

  it('缺省根 = 装配工作区(不传参即旧形态)', () => {
    const root = workspace()
    const face = createModelPolicyFace({ workspaceRoot: root })
    face.save(root, 0, { simple: { primary: choice('pi', 'x'), fallbacks: [] } })
    expect(face.defaultWorkspaceRoot).toBe(root)
    const read = face.read()
    expect(read.ok ? read.document.revision : -1).toBe(1)
  })
})

describe('previewModelPolicySave(纯函数,写盘前校验)', () => {
  it('revision 不符 → conflict;结构不符 → invalid;合规 → revision+1', () => {
    const document = emptyModelPolicy()
    expect(previewModelPolicySave(document, 5, {}).ok).toBe(false)
    const bad = previewModelPolicySave(document, 0, { simple: { primary: { provider: '' }, fallbacks: [] } })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.code).toBe('invalid')
    const good = previewModelPolicySave(document, 0, { reviewer: { primary: null, fallbacks: [], requireDifferentProvider: true } })
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(good.document.revision).toBe(1)
    expect(good.document.reviewer.requireDifferentProvider).toBe(true)
  })
})
