/**
 * schema v1 → v2 迁移:用**真的 v1 库**(旧 DDL + 物化实例行)验证收敛口径。
 *
 * 为什么必须用手工造的旧库而不是"旧代码跑一遍":迁移的输入是历史数据形态,
 * 只有把 v1 的 DDL 与典型行照抄进测试,才能钉住"未动过的实例删、动过的保留"
 * 这条唯一的取舍原则——用当前代码造数据永远造不出旧的形状。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateV1ToV2, openBoardDb, SCHEMA_VERSION } from '../src/store/schema.ts'

/** v1 的 task DDL(照抄 v1 源码;不能在测试里引用当前 CORE_DDL)。 */
const V1_TASK_DDL = `
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE task (
  id TEXT PRIMARY KEY,
  board_id TEXT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  priority INTEGER NOT NULL,
  scheduled_on TEXT,
  due_on TEXT,
  repeat TEXT NOT NULL,
  repeat_until TEXT,
  repeat_of TEXT,
  done_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL,
  source TEXT NOT NULL,
  capture_text TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  assignee TEXT,
  created_by TEXT
);
CREATE UNIQUE INDEX task_repeat_once
  ON task (IFNULL(board_id, ''), repeat_of, scheduled_on) WHERE repeat_of IS NOT NULL;
`

let dir: string
let path: string

/** 造一个 v1 库(版本号写 1),并塞入模板 + 两种实例。 */
function makeV1(): void {
  // node:sqlite 不会自建父目录(全新卷首启炸库事故的同款前提)
  mkdirSync(join(dir, '.eterna'), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(V1_TASK_DDL)
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('board/schema', '1')
  const insert = db.prepare(
    `INSERT INTO task (id, board_id, title, notes, status, priority, scheduled_on, due_on,
       repeat, repeat_until, repeat_of, done_at, created_at, updated_at, rev, source,
       capture_text, sort_order, assignee, created_by)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 'manual', NULL, 0, ?, ?)`,
  )
  const stamp = '2026-11-20T00:00:00.000Z'
  // 模板:每周重复,种子 11-20
  insert.run('tpl', '复盘周进度', '', 'todo', 0, '2026-11-20', null, 'weekly', null, stamp, stamp, 1, 'alice', 'alice')
  // 未动过的物化实例(与模板同标题/同说明/同优先级、todo、rev=1)→ 应删
  insert.run('occ-1', '复盘周进度', '', 'todo', 0, '2026-11-27', null, 'none', 'tpl', stamp, stamp, 1, 'alice', 'alice')
  // 动过的实例(改过标题、rev>1)→ 降级为独立任务保留
  insert.run('occ-2', '复盘周进度(补做)', '', 'todo', 0, '2026-12-04', null, 'none', 'tpl', stamp, stamp, 3, 'alice', 'alice')
  db.close()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-migrate-'))
  path = join(dir, '.eterna', 'board.sqlite3')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('schema v1 → v2', () => {
  it('打开 v1 库:补 v2 列、删未动过的实例、保留改过的实例、种子锚点、删旧索引', () => {
    makeV1()
    const db = openBoardDb(path, 'personal')

    const columns = (db.prepare('PRAGMA table_info(task)').all() as unknown as { name: string }[]).map(row => row.name)
    for (const name of ['scheduled_time', 'due_time', 'repeat_anchor_on', 'repeat_done_count', 'repeat_last_done']) {
      expect(columns, `缺列 ${name}`).toContain(name)
    }
    expect(columns).not.toContain('repeat_of')

    const version = (db.prepare('SELECT value FROM kv WHERE key = ?').get('board/schema') as { value: string }).value
    expect(version).toBe(String(SCHEMA_VERSION))

    const titles = (db.prepare('SELECT title FROM task ORDER BY id').all() as unknown as { title: string }[])
      .map(row => row.title)
    expect(titles.sort()).toEqual(['复盘周进度', '复盘周进度(补做)'].sort())

    const template = db.prepare('SELECT * FROM task WHERE id = ?').get('tpl') as Record<string, unknown>
    expect(template.repeat_anchor_on).toBe('2026-11-20')
    expect(template.repeat_done_count).toBe(0)
    expect(template.scheduled_time).toBeNull()

    const survivors = db.prepare("SELECT * FROM task WHERE id LIKE 'occ-%'").all() as unknown as Record<string, unknown>[]
    expect(survivors).toHaveLength(1)
    expect(survivors[0]?.id).toBe('occ-2')

    const indexes = (db.prepare('PRAGMA index_list(task)').all() as unknown as { name: string }[]).map(row => row.name)
    expect(indexes).not.toContain('task_repeat_once')
    db.close()
  })

  it('迁移幂等:对已是 v2 的库再跑一次不报错、不改数据', () => {
    makeV1()
    openBoardDb(path, 'personal').close()
    const db = openBoardDb(path, 'personal')
    const report = migrateV1ToV2(db)
    expect(report.addedColumns).toEqual([])
    expect(report.droppedInstances).toBe(0)
    expect(report.orphanedInstances).toBe(0)
    db.close()
  })

  it('全新库直接是 v2(不需要迁移)', () => {
    const db = openBoardDb(path, 'personal')
    expect(db.prepare('SELECT value FROM kv WHERE key = ?').get('board/schema')).toEqual({ value: '2' })
    expect(migrateV1ToV2(db).addedColumns).toEqual([])
    db.close()
  })
})
