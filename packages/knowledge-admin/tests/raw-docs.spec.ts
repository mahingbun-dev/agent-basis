/**
 * 文档库(原始文档)账号隔离回归:
 * - 每个账号只读 `<tenantRoot>/<account>/plugins/knowledge-reader/data/knowledge.db`;
 * - 普通账号只能看本人(显式指向他人 / `*` → forbidden),管理员缺省 `*` 不回退任何账号;
 * - 管理员显式切换账号才读目标账号;非法账号名 fail-closed;
 * - 未安装 / 未导入 → available=false 空清单;
 * - 检索只读原文并按页/行/块定位,不跨账号泄漏。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { KnowledgeAdminService } from '../src/service.ts'
import { resolveRawDocsDbPath } from '../src/paths.ts'
import { adminCaller, createRig, userCaller } from './rig.ts'

interface SeedDoc {
  readonly id: number
  readonly title: string
  readonly format: string
  readonly pages: number | null
  readonly blocks: readonly { readonly ord: number; readonly page: number | null; readonly style?: string; readonly text: string }[]
  readonly anchors?: number
}

function seedRawDb(tenantRoot: string, account: string, docs: readonly SeedDoc[]): string {
  const dbPath = join(tenantRoot, account, 'plugins', 'knowledge-reader', 'data', 'knowledge.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE sources (id INTEGER PRIMARY KEY, title TEXT NOT NULL, format TEXT NOT NULL,
        page_count INTEGER, block_count INTEGER NOT NULL, char_count INTEGER NOT NULL, imported_at TEXT NOT NULL);
      CREATE TABLE blocks (id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, ord INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text', page INTEGER, style TEXT, text TEXT NOT NULL);
      CREATE TABLE anchors (id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, block_id INTEGER NOT NULL);
    `)
    const insertSource = db.prepare(
      'INSERT INTO sources (id, title, format, page_count, block_count, char_count, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertBlock = db.prepare(
      'INSERT INTO blocks (id, source_id, ord, kind, page, style, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertAnchor = db.prepare('INSERT INTO anchors (id, source_id, block_id) VALUES (?, ?, ?)')
    let blockId = 1
    let anchorId = 1
    for (const doc of docs) {
      const chars = doc.blocks.reduce((sum, block) => sum + block.text.length, 0)
      insertSource.run(doc.id, doc.title, doc.format, doc.pages, doc.blocks.length, chars, '2026-12-01T00:00:00.000Z')
      for (const block of doc.blocks) {
        insertBlock.run(blockId, doc.id, block.ord, 'text', block.page, block.style ?? null, block.text)
        blockId += 1
      }
      for (let index = 0; index < (doc.anchors ?? 0); index += 1) {
        insertAnchor.run(anchorId, doc.id, blockId - 1)
        anchorId += 1
      }
    }
  } finally {
    db.close()
  }
  return dbPath
}

describe('文档库(原始文档)账号隔离', () => {
  it('路径严格派生在账号根目录下;全局哨兵与非法账号名返回 undefined', () => {
    const rig = createRig()
    try {
      const paths = { tenantRoot: rig.tenantRoot, env: rig.env, cwd: rig.cwd }
      expect(resolveRawDocsDbPath(paths, 'alice')).toBe(
        join(rig.tenantRoot, 'alice', 'plugins', 'knowledge-reader', 'data', 'knowledge.db'),
      )
      expect(resolveRawDocsDbPath(paths, '*')).toBeUndefined()
      expect(resolveRawDocsDbPath(paths, '../bob')).toBeUndefined()
      expect(resolveRawDocsDbPath(paths, 'a/b')).toBeUndefined()
    } finally {
      rig.cleanup()
    }
  })

  it('普通账号只列本人原始文档;跨账号与全局视图一律 forbidden', async () => {
    const rig = createRig()
    const service = new KnowledgeAdminService(rig.deps())
    try {
      seedRawDb(rig.tenantRoot, 'alice', [{
        id: 11, title: 'Alice 原始文档', format: 'pdf', pages: 3, anchors: 1,
        blocks: [
          { ord: 0, page: 1, text: 'Alice 的第 1 页原文' },
          { ord: 1, page: 2, text: '这里有秘密关键词' },
        ],
      }])
      seedRawDb(rig.tenantRoot, 'bob', [{
        id: 21, title: 'Bob 原始文档', format: 'md', pages: null,
        blocks: [{ ord: 0, page: null, style: '{"line":7}', text: 'Bob 的原文' }],
      }])

      const alice = await service.listRawDocs(userCaller('alice'), {})
      expect(alice.ok).toBe(true)
      if (!alice.ok) return
      expect(alice.value.global).toBe(false)
      expect(alice.value.available).toBe(true)
      expect(alice.value.database_path).toContain(join('alice', 'plugins', 'knowledge-reader'))
      expect(alice.value.totals).toEqual({ documents: 1, blocks: 2, anchors: 1 })
      expect(alice.value.items.map(item => item.title)).toEqual(['Alice 原始文档'])
      expect(alice.value.items[0]?.anchors).toBe(1)

      const bob = await service.listRawDocs(userCaller('bob'), {})
      expect(bob.ok).toBe(true)
      if (bob.ok) {
        expect(bob.value.items.map(item => item.title)).toEqual(['Bob 原始文档'])
        expect(bob.value.totals.documents).toBe(1)
      }

      const cross = await service.listRawDocs(userCaller('alice'), { account: 'bob' })
      expect(cross.ok).toBe(false)
      if (!cross.ok) expect(cross.code).toBe('forbidden')

      const star = await service.listRawDocs(userCaller('alice'), { account: '*' })
      expect(star.ok).toBe(false)
      if (!star.ok) expect(star.code).toBe('forbidden')
    } finally {
      service.dispose()
      rig.cleanup()
    }
  })

  it('管理员缺省全局视图不读任何账号;显式切换账号才读目标账号;非法账号名 invalid', async () => {
    const rig = createRig()
    const service = new KnowledgeAdminService(rig.deps())
    try {
      seedRawDb(rig.tenantRoot, 'alice', [{
        id: 11, title: 'Alice 原始文档', format: 'pdf', pages: 1,
        blocks: [{ ord: 0, page: 1, text: 'Alice 原文' }],
      }])

      const global = await service.listRawDocs(adminCaller('root'), {})
      expect(global.ok).toBe(true)
      if (global.ok) {
        expect(global.value.global).toBe(true)
        expect(global.value.available).toBe(false)
        expect(global.value.items).toEqual([])
        expect(global.value.database_path).toBeNull()
      }

      const explicit = await service.listRawDocs(adminCaller('root'), { account: 'alice' })
      expect(explicit.ok).toBe(true)
      if (explicit.ok) {
        expect(explicit.value.global).toBe(false)
        expect(explicit.value.items.map(item => item.title)).toEqual(['Alice 原始文档'])
      }

      const invalid = await service.listRawDocs(adminCaller('root'), { account: '../alice' })
      expect(invalid.ok).toBe(false)
      if (!invalid.ok) expect(invalid.code).toBe('invalid')
    } finally {
      service.dispose()
      rig.cleanup()
    }
  })

  it('未安装 knowledge-reader 的账号 available=false 空清单;绝不回落其他账号', async () => {
    const rig = createRig()
    const service = new KnowledgeAdminService(rig.deps())
    try {
      seedRawDb(rig.tenantRoot, 'alice', [{
        id: 11, title: 'Alice 原始文档', format: 'pdf', pages: 1,
        blocks: [{ ord: 0, page: 1, text: 'Alice 原文' }],
      }])
      const carol = await service.listRawDocs(userCaller('carol'), {})
      expect(carol.ok).toBe(true)
      if (carol.ok) {
        expect(carol.value.available).toBe(false)
        expect(carol.value.items).toEqual([])
        expect(carol.value.totals).toEqual({ documents: 0, blocks: 0, anchors: 0 })
        expect(carol.value.database_path).toContain(join('carol', 'plugins', 'knowledge-reader'))
      }
      const search = await service.searchRawDocs(userCaller('carol'), { query: 'Alice' })
      expect(search.ok).toBe(true)
      if (search.ok) {
        expect(search.value.available).toBe(false)
        expect(search.value.hits).toEqual([])
      }
    } finally {
      service.dispose()
      rig.cleanup()
    }
  })

  it('检索只命中本人原文并带定位/摘录;空查询 invalid;跨账号查询 forbidden', async () => {
    const rig = createRig()
    const service = new KnowledgeAdminService(rig.deps())
    try {
      seedRawDb(rig.tenantRoot, 'alice', [{
        id: 11, title: 'Alice 原始文档', format: 'pdf', pages: 3,
        blocks: [
          { ord: 0, page: 1, text: '这一页没有命中词' },
          { ord: 1, page: 2, text: '这一段包含关键词用于检索验证' },
          { ord: 2, page: 2, text: '同页另一块也有关键词' },
        ],
      }])
      seedRawDb(rig.tenantRoot, 'bob', [{
        id: 21, title: 'Bob 原始文档', format: 'md', pages: null,
        blocks: [{ ord: 0, page: null, style: '{"line":9}', text: 'Bob 也有关键词' }],
      }])

      const alice = await service.searchRawDocs(userCaller('alice'), { query: '关键词' })
      expect(alice.ok).toBe(true)
      if (!alice.ok) return
      expect(alice.value.available).toBe(true)
      expect(alice.value.documents).toBe(1)
      expect(alice.value.hits.map(hit => hit.id)).toEqual([11])
      expect(alice.value.hits[0]?.title).toBe('Alice 原始文档')
      expect(alice.value.hits[0]?.points).toHaveLength(1)
      expect(alice.value.hits[0]?.points[0]?.page).toBe(2)
      expect(alice.value.hits[0]?.points[0]?.excerpt).toContain('关键词')

      const bob = await service.searchRawDocs(userCaller('bob'), { query: '关键词' })
      expect(bob.ok).toBe(true)
      if (bob.ok) {
        expect(bob.value.hits.map(hit => hit.id)).toEqual([21])
        expect(bob.value.hits[0]?.points[0]?.line).toBe(9)
      }

      const bobTitle = await service.searchRawDocs(userCaller('bob'), { query: 'Alice' })
      expect(bobTitle.ok).toBe(true)
      if (bobTitle.ok) expect(bobTitle.value.hits).toEqual([])

      const empty = await service.searchRawDocs(userCaller('alice'), { query: '   ' })
      expect(empty.ok).toBe(false)
      if (!empty.ok) expect(empty.code).toBe('invalid')

      const cross = await service.searchRawDocs(userCaller('alice'), { query: '关键词', account: 'bob' })
      expect(cross.ok).toBe(false)
      if (!cross.ok) expect(cross.code).toBe('forbidden')

      const adminGlobal = await service.searchRawDocs(adminCaller('root'), { query: '关键词' })
      expect(adminGlobal.ok).toBe(true)
      if (adminGlobal.ok) {
        expect(adminGlobal.value.global).toBe(true)
        expect(adminGlobal.value.available).toBe(false)
        expect(adminGlobal.value.hits).toEqual([])
      }
      const adminAlice = await service.searchRawDocs(adminCaller('root'), { query: '关键词', account: 'alice' })
      expect(adminAlice.ok).toBe(true)
      if (adminAlice.ok) expect(adminAlice.value.hits.map(hit => hit.id)).toEqual([11])
    } finally {
      service.dispose()
      rig.cleanup()
    }
  })
})
