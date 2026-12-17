/**
 * 账号记忆视图 × PRD 路线 A 治理字段(2026-12-16):
 * - 待审投影透出 reviewPriority/trustStatus/reasonCode/expiresAt/evidenceQuote;
 * - 活跃待审口径:排除过期 / deferred 未到期 / 已归档,按 P0→P2 排序;
 * - 旧 schema(无治理列)回落基础查询(panel snapshot 旧库用例另行钉住)。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildMemoryAccountView } from '../src/account-view.ts'
import { EntityMemoryStore } from '../src/entity-store.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('buildMemoryAccountView 待审治理字段与活跃口径', () => {
  it('透出优先级/证据;活跃待审按 P0→P2 排序,deferred/过期/到期条目不进面板队列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-account-view-'))
    dirs.push(dir)
    const dbPath = join(dir, 'memory.sqlite3')
    const now = Date.now()
    const store = new EntityMemoryStore(dbPath)
    store.write({
      subject: 'user', key: 'profile-pref', content: '周报用中文', scope: 'user', kind: 'semantic',
      reviewState: 'pending', trustStatus: 'candidate', trustLevel: 'background', reviewPriority: 'P1',
      reasonCode: 'user_layer_review', expiresAt: now + 86_400_000, evidenceQuote: '用户:以后周报用中文',
    })
    store.write({
      subject: 'domain:deploy', key: 'p2-low-conf', content: '可能周三发布', scope: 'domain', domainKey: 'deploy',
      kind: 'semantic', reviewState: 'pending', trustStatus: 'candidate', trustLevel: 'agent_tool',
      reviewPriority: 'P2', reasonCode: 'domain_fact_review', expiresAt: now + 86_400_000,
    })
    store.write({
      subject: 'domain:deploy', key: 'p0-compaction', content: '摘要来源断言', scope: 'domain', domainKey: 'deploy',
      kind: 'semantic', source: 'compaction', reviewState: 'pending', trustStatus: 'candidate',
      trustLevel: 'compact_summary', reviewPriority: 'P0', reasonCode: 'compaction_source',
      expiresAt: now + 86_400_000,
    })
    // deferred 未到期:不进行政面板活跃队列
    store.write({
      subject: 'domain:ops', key: 'deferred-item', content: '暂缓待审', scope: 'domain', domainKey: 'ops',
      kind: 'semantic', reviewState: 'pending', trustStatus: 'candidate', trustLevel: 'agent_tool',
      reviewPriority: 'P2', reasonCode: 'domain_fact_review', expiresAt: now + 86_400_000,
      deferredUntil: now + 3_600_000,
    })
    // 已过 TTL(expireDue 尚未跑):面板只读查询按 expires_at 过滤,不显示过期条目
    store.write({
      subject: 'domain:ops', key: 'ttl-expired', content: '过期待审', scope: 'domain', domainKey: 'ops',
      kind: 'semantic', reviewState: 'pending', trustStatus: 'candidate', trustLevel: 'agent_tool',
      reviewPriority: 'P2', reasonCode: 'domain_fact_review', expiresAt: now - 1000,
    })
    store.close()

    const view = buildMemoryAccountView(dbPath)
    expect(view.pendingCount).toBe(3)
    expect(view.pending.map(item => item.key)).toEqual(['p0-compaction', 'profile-pref', 'p2-low-conf'])
    expect(view.pending[0]).toMatchObject({
      key: 'p0-compaction', reviewPriority: 'P0', trustStatus: 'candidate',
      reasonCode: 'compaction_source', evidenceQuote: null,
    })
    expect(view.pending[1]).toMatchObject({
      key: 'profile-pref', reviewPriority: 'P1', evidenceQuote: '用户:以后周报用中文', scope: 'user',
    })
    expect(view.pending[2]).toMatchObject({ key: 'p2-low-conf', reviewPriority: 'P2', domainKey: 'deploy' })
    const deploy = view.domains.find(domain => domain.domainKey === 'deploy')
    // deploy 域:1 条 P2 活跃 + 1 条 P0 活跃 = 2(不含其他域)
    expect(deploy?.pendingCount).toBe(2)
    const ops = view.domains.find(domain => domain.domainKey === 'ops')
    // ops 域:deferred + 过期条目都不计入活跃待审
    expect(ops?.pendingCount ?? 0).toBe(0)
  })
})
