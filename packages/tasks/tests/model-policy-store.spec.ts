/**
 * 60 号 WP5 存储门禁:账号模型策略的落盘、CAS、损坏保护与热换。
 *
 * 对应 60 号 §7.1(真值在账号工作区)、§9.1(目录契约)、§10.3(revision 乐观并发)、
 * §13(坏配置不静默降级)。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AccountModelPolicy, MODEL_POLICY_FILE, emptyModelPolicy, executionModelResolver, loadModelPolicy,
  modelPolicyPath, readModelPolicy, saveModelPolicy, type ModelCatalogPort,
} from '../src/index.ts'

const dirs: string[] = []
const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-policy-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }) })

const simple = { primary: { provider: 'p', model: 'cheap' }, fallbacks: [] }

describe('策略文件位置与读取(60 号 §7.1/§9.1)', () => {
  it('路径是 <账号工作区>/.eterna/model-policy.json', () => {
    expect(MODEL_POLICY_FILE).toBe(join('.eterna', 'model-policy.json'))
    expect(modelPolicyPath('/w/alice')).toBe('/w/alice/.eterna/model-policy.json')
  })

  it('文件不存在 = 尚未配置:返回空策略(不创建文件、不发明模型)', () => {
    const root = workspace()
    const document = readModelPolicy(root)
    expect(document).toEqual(emptyModelPolicy())
    expect(document.revision).toBe(0)
    expect(loadModelPolicy(root)).toMatchObject({ ok: true })
  })

  it('文件损坏:读取抛错、loadModelPolicy 给 corrupt(不静默换成空策略)', () => {
    const root = workspace()
    mkdirSync(join(root, '.eterna'), { recursive: true })
    writeFileSync(modelPolicyPath(root), '{ not json')
    expect(() => readModelPolicy(root)).toThrow(/不是合法 JSON/)
    const loaded = loadModelPolicy(root)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.reason).toBe('corrupt')
  })

  it('文件结构不合 schema(未知键):同样按损坏处理,不部分采信', () => {
    const root = workspace()
    mkdirSync(join(root, '.eterna'), { recursive: true })
    writeFileSync(modelPolicyPath(root), JSON.stringify({ ...emptyModelPolicy(), mystery: 1 }))
    expect(loadModelPolicy(root)).toMatchObject({ ok: false, reason: 'corrupt' })
  })
})

describe('保存契约:CAS + 原子写(60 号 §10.3)', () => {
  it('保存成功 → revision 递增、落盘内容与返回值一致', () => {
    const root = workspace()
    const result = saveModelPolicy(root, { revision: 0, changes: { simple } })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.revision).toBe(1)
    const onDisk = JSON.parse(readFileSync(modelPolicyPath(root), 'utf8')) as { revision: number }
    expect(onDisk.revision).toBe(1)
    expect(readModelPolicy(root).revision).toBe(1)
  })

  it('revision 不匹配 → conflict 带当前修订,磁盘不变(后写不覆盖前写)', () => {
    const root = workspace()
    saveModelPolicy(root, { revision: 0, changes: { simple } })
    const stale = saveModelPolicy(root, { revision: 0, changes: { simple: { primary: { provider: 'p', model: 'other' }, fallbacks: [] } } })
    expect(stale).toEqual({ ok: false, reason: 'conflict', currentRevision: 1 })
    expect(readModelPolicy(root).simple.primary).toEqual({ provider: 'p', model: 'cheap' })
  })

  it('合并后不合法 → invalid 指出路径,磁盘不变', () => {
    const root = workspace()
    const bad = saveModelPolicy(root, { revision: 0, changes: { image: { primary: null, fallbacks: [], preference: 'cheapest' } } })
    expect(bad).toMatchObject({ ok: false, reason: 'invalid' })
    if (!bad.ok && bad.reason === 'invalid') expect(bad.detail).toContain('image')
    expect(readModelPolicy(root).revision).toBe(0)
  })

  it('未知角色键 → invalid(strict schema 挡住拼错的字段名)', () => {
    const root = workspace()
    expect(saveModelPolicy(root, { revision: 0, changes: { simpel: simple } }))
      .toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('写入是原子的:同目录临时文件 rename,不留下半截 JSON', () => {
    const root = workspace()
    saveModelPolicy(root, { revision: 0, changes: { simple } })
    saveModelPolicy(root, { revision: 1, changes: { code: { primary: { provider: 'p', model: 'c' }, fallbacks: [], byEffort: {} } } })
    // 目录里只剩正式文件(临时名已被 rename 消费)。
    expect(readdirSync(join(root, '.eterna'))).toEqual(['model-policy.json'])
  })

  it('文件权限 0600(账号私有,不随 umask 放宽)', () => {
    const root = workspace()
    saveModelPolicy(root, { revision: 0, changes: { simple } })
    expect(statSync(modelPolicyPath(root)).mode & 0o777).toBe(0o600)
  })

  it('损坏文件在场时保存被拒(corrupt),不覆盖人的数据', () => {
    const root = workspace()
    mkdirSync(join(root, '.eterna'), { recursive: true })
    writeFileSync(modelPolicyPath(root), 'broken')
    expect(saveModelPolicy(root, { revision: 0, changes: { simple } })).toMatchObject({ ok: false, reason: 'corrupt' })
    expect(readFileSync(modelPolicyPath(root), 'utf8')).toBe('broken')
  })
})

describe('AccountModelPolicy:内存快照与热换(60 号 §7.1 同步执行约束)', () => {
  it('构造即载入;save 成功后内存文档就地更新(新工单立即按新策略)', () => {
    const root = workspace()
    const policy = new AccountModelPolicy(root)
    expect(policy.revision).toBe(0)
    expect(policy.document.simple.primary).toBeNull()
    const saved = policy.save({ revision: 0, changes: { simple } })
    expect(saved.ok).toBe(true)
    expect(policy.revision).toBe(1)
    expect(policy.document.simple.primary).toEqual({ provider: 'p', model: 'cheap' })
  })

  it('save 失败不改内存文档(冲突时正在跑的解析面不受影响)', () => {
    const root = workspace()
    const policy = new AccountModelPolicy(root)
    policy.save({ revision: 0, changes: { simple } })
    expect(policy.save({ revision: 0, changes: { simple: { primary: null, fallbacks: [] } } })).toMatchObject({ ok: false, reason: 'conflict' })
    expect(policy.document.simple.primary).toEqual({ provider: 'p', model: 'cheap' })
  })

  it('外部写入后 reload 生效;坏文件 reload 抛错并保留旧文档', () => {
    const root = workspace()
    const policy = new AccountModelPolicy(root)
    policy.save({ revision: 0, changes: { simple } })
    // 模拟另一进程直接写盘(revision 前进到 5)。
    writeFileSync(modelPolicyPath(root), JSON.stringify({ ...emptyModelPolicy(), revision: 5,
      simple: { primary: { provider: 'q', model: 'new' }, fallbacks: [] } }))
    policy.reload()
    expect(policy.revision).toBe(5)
    expect(policy.document.simple.primary).toEqual({ provider: 'q', model: 'new' })
    // 坏文件:抛错,旧文档仍在(运行中的解析面不被清空)。
    writeFileSync(modelPolicyPath(root), 'garbage')
    expect(() => { policy.reload() }).toThrow()
    expect(policy.document.simple.primary).toEqual({ provider: 'q', model: 'new' })
  })

  it('构造遇坏文件直接抛错(装配面据此把账号标成配置需修复,不带病上岗)', () => {
    const root = workspace()
    mkdirSync(join(root, '.eterna'), { recursive: true })
    writeFileSync(modelPolicyPath(root), 'garbage')
    expect(() => new AccountModelPolicy(root)).toThrow()
  })
})

describe('executionModelResolver:装配面端口的现成实现(60 号 §8.2/§13)', () => {
  const catalog: ModelCatalogPort = {
    capabilitiesOf: (provider, model) => ({ provider, model, enabled: true, outputModality: 'text', toolCalling: true }),
  }

  it('已配置 → 返回冻结快照(selectedAt 取自注入时钟,可重放)', () => {
    const root = workspace()
    const policy = new AccountModelPolicy(root)
    policy.save({ revision: 0, changes: { code: { primary: { provider: 'p', model: 'coder' }, fallbacks: [] } } })
    const resolve = executionModelResolver(policy, catalog, () => '2026-12-01T08:00:00.000Z')
    const resolved = resolve('code', 'complex')
    expect('error' in resolved).toBe(false)
    if (!('error' in resolved)) {
      expect(resolved).toMatchObject({ workType: 'code', effort: 'complex', policyRevision: 1,
        primary: { provider: 'p', model: 'coder' }, selectedAt: '2026-12-01T08:00:00.000Z' })
    }
  })

  it('未配置 → 返回可行动错误而不抛(accept 事务不能因模型缺失炸掉)', () => {
    const policy = new AccountModelPolicy(workspace())
    const resolve = executionModelResolver(policy, catalog)
    const resolved = resolve('simple', undefined)
    expect('error' in resolved).toBe(true)
    if ('error' in resolved) expect(resolved.error).toContain('请先在设置')
  })

  it('未知工作类型 → 错误(不落到某个角色的默认策略)', () => {
    const policy = new AccountModelPolicy(workspace())
    const resolved = executionModelResolver(policy, catalog)('bolt-on', undefined)
    expect('error' in resolved).toBe(true)
    if ('error' in resolved) expect(resolved.error).toContain('未知工作类型')
  })
})
