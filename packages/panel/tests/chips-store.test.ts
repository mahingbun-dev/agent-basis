/**
 * 流程启动条配置落盘测试(2026-11-20):缺文件 fail-closed、roundtrip、CAS
 * conflict、损坏 JSON、入参校验、原子写无残留。root 用 mkdtemp 隔离,不触碰
 * 真实用户根(守卫路径解析本身由 access 侧 panel-isolation.spec 覆盖)。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_CHIPS_CONFIG, chipsFilePath, readChipsConfig, saveChipsConfig } from '../src/chips-store.ts'

let root = ''
const created: string[] = []

function freshRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-panel-chips-'))
  created.push(dir)
  return dir
}

beforeAll(() => {
  root = freshRoot()
})

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

// 夹具 = 当前落盘形态(条目带 type;2026-12-21 之前的文件没有 type,见文末「旧格式迁移」)。
const chipA = { id: 'c-a', type: 'prompt', title: '知识检索', kickoff: '启动「知识检索」流程:请先和我确认主题与关键词。', enabled: true }
const chipB = { id: 'c-b', type: 'prompt', title: '预算计算', kickoff: '启动「预算计算」流程:请先确认总额与比例口径。', note: '每日复盘用', enabled: false }

describe('readChipsConfig(fail-closed)', () => {
  it('缺文件 → 默认空配置(触发条隐藏,不抛错)', () => {
    expect(readChipsConfig(root)).toEqual(DEFAULT_CHIPS_CONFIG)
  })

  it('损坏 JSON → 默认空配置(fail-closed,绝不炸 composer)', () => {
    const dir = freshRoot()
    mkdirSync(dirname(chipsFilePath(dir)), { recursive: true })
    writeFileSync(chipsFilePath(dir), '{not json', 'utf8')
    expect(readChipsConfig(dir)).toEqual(DEFAULT_CHIPS_CONFIG)
  })

  it('结构不符(坏 revision/坏条目/重复 id)→ 默认空配置', () => {
    const dir = freshRoot()
    mkdirSync(dirname(chipsFilePath(dir)), { recursive: true })
    writeFileSync(chipsFilePath(dir), JSON.stringify({ revision: -1, visible: true, chips: [] }), 'utf8')
    expect(readChipsConfig(dir)).toEqual(DEFAULT_CHIPS_CONFIG)
    // 名称留空不再是坏条目(读入时回退为启动语);缺启动语才是。
    writeFileSync(chipsFilePath(dir), JSON.stringify({ revision: 1, visible: true, chips: [{ id: 'c-x', type: 'prompt', title: 'x', kickoff: '', enabled: true }] }), 'utf8')
    expect(readChipsConfig(dir)).toEqual(DEFAULT_CHIPS_CONFIG)
    writeFileSync(chipsFilePath(dir), JSON.stringify({ revision: 1, visible: true, chips: [{ id: 'c-x', type: 'skill', title: 'x', skills: [], enabled: true }] }), 'utf8')
    expect(readChipsConfig(dir)).toEqual(DEFAULT_CHIPS_CONFIG)
    writeFileSync(chipsFilePath(dir), JSON.stringify({ revision: 1, visible: true, chips: [chipA, chipA] }), 'utf8')
    expect(readChipsConfig(dir)).toEqual(DEFAULT_CHIPS_CONFIG)
  })
})

describe('saveChipsConfig(CAS + 原子写)', () => {
  beforeEach(() => {
    root = freshRoot()
  })

  it('roundtrip:首存 revision 0 → 落盘 revision 1,读回一致;目录自动创建', () => {
    const outcome = saveChipsConfig(root, { revision: 0, visible: true, chips: [chipA, chipB] })
    expect(outcome).toMatchObject({ ok: true, config: { revision: 1, visible: true } })
    if (!outcome.ok) return
    expect(outcome.config.chips).toEqual([chipA, chipB])
    expect(readChipsConfig(root)).toEqual(outcome.config)
    // trim + note 保留:文件是可读 JSON(.eterna/panel/chips.json)
    const onDisk = JSON.parse(readFileSync(chipsFilePath(root), 'utf8')) as { revision: number; chips: unknown[] }
    expect(onDisk.revision).toBe(1)
    expect(onDisk.chips).toHaveLength(2)
  })

  it('CAS:旧 revision 再存 → conflict 附当前落盘配置,内容不被覆盖', () => {
    expect(saveChipsConfig(root, { revision: 0, visible: true, chips: [chipA] }).ok).toBe(true)
    const stale = saveChipsConfig(root, { revision: 0, visible: false, chips: [chipB] })
    expect(stale).toMatchObject({ ok: false, code: 'conflict' })
    if (stale.ok) return
    expect(stale.config).toEqual({ revision: 1, visible: true, chips: [chipA] })
    expect(readChipsConfig(root).chips).toEqual([chipA])
    // 以最新 revision 重存(last-writer-wins)→ 成功
    expect(saveChipsConfig(root, { revision: 1, visible: false, chips: [chipB] })).toMatchObject({
      ok: true, config: { revision: 2, visible: false },
    })
  })

  it('入参校验:非对象/坏 revision/坏条目/重复 id/超条目数 → invalid 且不落盘', () => {
    expect(saveChipsConfig(root, null)).toMatchObject({ code: 'invalid' })
    expect(saveChipsConfig(root, { revision: 1.5, visible: true, chips: [] })).toMatchObject({ code: 'invalid' })
    expect(saveChipsConfig(root, { revision: 0, visible: 'yes', chips: [] })).toMatchObject({ code: 'invalid' })
    // 名称留空 = 回退为启动语前 16 字(合法);缺启动语才是拒收理由
    expect(saveChipsConfig(root, { revision: 0, visible: true, chips: [{ ...chipA, title: '  ' }] })).toMatchObject({ ok: true })
    expect(saveChipsConfig(root, { revision: 0, visible: true, chips: [{ ...chipA, kickoff: '  ' }] })).toMatchObject({ code: 'invalid' })
    expect(saveChipsConfig(root, { revision: 0, visible: true, chips: [chipA, chipA] })).toMatchObject({ code: 'invalid' })
    const many = Array.from({ length: 13 }, (_, i) => ({ ...chipA, id: `c-${i}` }))
    // 13 条早已在 50 条上限之内(2026-12-21 对齐快捷词文档):不再是拒收理由
    // 上一条断言已成功写入一次(磁盘 revision=1),这里以最新 revision 保存
    expect(saveChipsConfig(root, { revision: 1, visible: true, chips: many })).toMatchObject({ ok: true, config: { revision: 2 } })
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ ...chipA, id: `c-${i}` }))
    expect(saveChipsConfig(root, { revision: 2, visible: true, chips: tooMany })).toMatchObject({ code: 'invalid' })
    // 51 条被拒后,磁盘上仍是上一条成功写入的 13 条
    expect(readChipsConfig(root).chips).toHaveLength(13)
  })

  it('原子写:保存后目录无 *.tmp 残留', () => {
    saveChipsConfig(root, { revision: 0, visible: true, chips: [chipA] })
    const dir = join(root, '.eterna', 'panel')
    expect(existsSync(dir)).toBe(true)
    const leftovers = readdirSync(dir).filter(name => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })
})

// 2026-12-02 用户要求「每个用户都应该有自己的启动条」:守卫按 cookie 身份解析
// userRoot(<tenantRoot>/<account>),本模块只认传入 root。这里把隔离钉在落盘层:
// 两个账号根互不可见,任一方写入绝不改变另一方的配置。
describe('每用户隔离(两个用户根互不可见)', () => {
  it('各自 root 独立:alice 写入不影响 bob,bob 首读仍为空', () => {
    const tenantRoot = freshRoot()
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')

    expect(saveChipsConfig(aliceRoot, { revision: 0, visible: true, chips: [chipA] })).toMatchObject({ ok: true })
    // bob 从未写过:读到默认空配置(不是 alice 的)
    expect(readChipsConfig(bobRoot)).toEqual(DEFAULT_CHIPS_CONFIG)

    const bobSave = saveChipsConfig(bobRoot, { revision: 0, visible: true, chips: [chipB] })
    expect(bobSave).toMatchObject({ ok: true, config: { revision: 1 } })

    // 回读:各归各,条目内容与 revision 都不串
    expect(readChipsConfig(aliceRoot).chips).toEqual([chipA])
    expect(readChipsConfig(bobRoot).chips).toEqual([chipB])
    expect(readChipsConfig(aliceRoot).revision).toBe(1)
    expect(readChipsConfig(bobRoot).revision).toBe(1)

    // 落盘位置在各自根下,且是两份不同文件
    expect(chipsFilePath(aliceRoot)).toBe(join(aliceRoot, '.eterna', 'panel', 'chips.json'))
    expect(chipsFilePath(bobRoot)).toBe(join(bobRoot, '.eterna', 'panel', 'chips.json'))
    expect(chipsFilePath(aliceRoot)).not.toBe(chipsFilePath(bobRoot))
    expect(existsSync(chipsFilePath(aliceRoot))).toBe(true)
    expect(existsSync(chipsFilePath(bobRoot))).toBe(true)
  })

  it('同一 revision 值在两个账号上互不构成 CAS 冲突(版本号各算各的)', () => {
    const tenantRoot = freshRoot()
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    // 两边都从 revision 0 起写:若共享一份配置,第二个必然 conflict
    expect(saveChipsConfig(aliceRoot, { revision: 0, visible: true, chips: [chipA] })).toMatchObject({ ok: true })
    expect(saveChipsConfig(bobRoot, { revision: 0, visible: true, chips: [chipB] })).toMatchObject({ ok: true })
    expect(readChipsConfig(aliceRoot).chips).toEqual([chipA])
    expect(readChipsConfig(bobRoot).chips).toEqual([chipB])
  })

  it('一个账号清空不影响另一个', () => {
    const tenantRoot = freshRoot()
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    saveChipsConfig(aliceRoot, { revision: 0, visible: true, chips: [chipA] })
    saveChipsConfig(bobRoot, { revision: 0, visible: true, chips: [chipB] })
    expect(saveChipsConfig(aliceRoot, { revision: 1, visible: false, chips: [] })).toMatchObject({ ok: true })
    expect(readChipsConfig(aliceRoot).chips).toEqual([])
    expect(readChipsConfig(aliceRoot).visible).toBe(false)
    // bob 毫发无损
    expect(readChipsConfig(bobRoot)).toMatchObject({ visible: true })
    expect(readChipsConfig(bobRoot).chips).toEqual([chipB])
  })
})

// 2026-12-21 对齐快捷词三态:升级前落盘的条目没有 type/skills(只有 title+kickoff)。
// 读入即视为常用提问,文件不迁移;下次保存自然带上 type。这条契约保证升级不丢数据。
describe('旧格式迁移(2026-12-21 之前的 chips.json)', () => {
  it('旧文件原样可读:条目读作常用提问;内容与 revision 不变', () => {
    const dir = freshRoot()
    mkdirSync(dirname(chipsFilePath(dir)), { recursive: true })
    const legacy = {
      revision: 4, visible: true,
      chips: [
        { id: 'c-1', title: '知识检索', kickoff: '启动「知识检索」流程', enabled: true },
        { id: 'c-2', title: '预算计算', kickoff: '启动「预算计算」流程', note: '复盘用', enabled: false },
      ],
    }
    writeFileSync(chipsFilePath(dir), JSON.stringify(legacy), 'utf8')
    const read = readChipsConfig(dir)
    expect(read.revision).toBe(4)
    expect(read.visible).toBe(true)
    expect(read.chips).toEqual([
      { id: 'c-1', type: 'prompt', title: '知识检索', kickoff: '启动「知识检索」流程', enabled: true },
      { id: 'c-2', type: 'prompt', title: '预算计算', kickoff: '启动「预算计算」流程', note: '复盘用', enabled: false },
    ])
  })

  it('在旧文件基础上保存:旧条目带上 type,新三态条目(技能/组合)一并落盘,往返一致', () => {
    const dir = freshRoot()
    mkdirSync(dirname(chipsFilePath(dir)), { recursive: true })
    writeFileSync(chipsFilePath(dir), JSON.stringify({ revision: 2, visible: true, chips: [
      { id: 'c-1', title: '旧条目', kickoff: '启动流程', enabled: true },
    ] }), 'utf8')
    const current = readChipsConfig(dir)
    const outcome = saveChipsConfig(dir, { revision: current.revision, visible: true, chips: [
      ...current.chips,
      { id: 'c-s', type: 'skill', title: '', skills: ['/pdf', 'pdf', 'docx'], kickoff: '', enabled: true },
      { id: 'c-c', type: 'prompt', title: '', kickoff: '  帮我总结\r\n这份文档 ', skills: ['pdf'], enabled: true },
    ] })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.config.revision).toBe(3)
    expect(outcome.config.chips.map(chip => chip.type)).toEqual(['prompt', 'skill', 'prompt'])
    // 名称留空 → 回退(技能名 / 启动语前 16 字);技能名去斜杠去重;换行归一
    expect(outcome.config.chips[1]).toMatchObject({ title: 'pdf docx', skills: ['pdf', 'docx'] })
    expect(outcome.config.chips[2]).toMatchObject({ title: '帮我总结 这份文档', kickoff: '帮我总结\n这份文档', skills: ['pdf'] })
    // 磁盘文件带上了 type;读回与保存结果一致
    const onDisk = JSON.parse(readFileSync(chipsFilePath(dir), 'utf8')) as { chips: { type?: string }[] }
    expect(onDisk.chips.every(chip => chip.type !== undefined)).toBe(true)
    expect(readChipsConfig(dir)).toEqual(outcome.config)
  })
})
