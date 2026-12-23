import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackup, listBackups, readerBackupRoot, restoreBackup, snapshotBeforeTool } from '../src/backup.ts'
import type { ReaderSessionState } from '../src/state.ts'

const dirs: string[] = []
function tempWorkspace(): { ws: string; file: string; state: ReaderSessionState } {
  const ws = mkdtempSync(join(tmpdir(), 'reader-backup-'))
  dirs.push(ws)
  mkdirSync(join(ws, 'docs'), { recursive: true })
  const file = join(ws, 'docs', 'a.md')
  writeFileSync(file, 'v1\n')
  const state: ReaderSessionState = {
    childSessionId: 'parent--reader-1',
    parentSessionId: 'parent',
    filePath: file,
    workspaceRoot: ws,
    modify: true,
  }
  return { ws, file, state }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('共读自动备份', () => {
  it('createBackup 落盘到 <workspace>/.eterna/reader-backups/<child>/ 且内容未变去重', async () => {
    const { state } = tempWorkspace()
    const root = readerBackupRoot(state)
    expect(root.endsWith(join('.eterna', 'reader-backups', 'parent--reader-1'))).toBe(true)
    const first = await createBackup(state, state.filePath, 'edit')
    expect(first).toBeDefined()
    const again = await createBackup(state, state.filePath, 'edit')
    expect(again?.id).toBe(first?.id)
    expect(await listBackups(state)).toHaveLength(1)
    const entries = await listBackups(state)
    expect(entries[0]?.fileName).toBe('a.md')
    expect(entries[0]?.reason).toBe('edit')
  })

  it('snapshotBeforeTool:write/edit 按 file_path(相对路径按工作区根解析),bash 用当前文件', async () => {
    const { ws, file, state } = tempWorkspace()
    writeFileSync(file, 'v1\n')
    const relative = await snapshotBeforeTool(state, 'edit', { file_path: 'docs/a.md' })
    expect(relative?.originalPath).toBe(file)
    writeFileSync(file, 'v2\n')
    const absolute = await snapshotBeforeTool(state, 'write', { file_path: file })
    expect(absolute?.id).not.toBe(relative?.id)
    writeFileSync(file, 'v3\n')
    const shell = await snapshotBeforeTool(state, 'bash', { command: 'python3 x.py' })
    expect(shell?.reason).toBe('bash')
    const entries = await listBackups(state)
    expect(entries).toHaveLength(3)
    expect(entries[0]?.sha256).not.toBe(entries[1]?.sha256)
    void ws
  })

  it('restoreBackup 写回原路径;非法/不存在 id 返回错误', async () => {
    const { file, state } = tempWorkspace()
    const first = await createBackup(state, file, 'edit')
    if (first === undefined) throw new Error('backup failed')
    writeFileSync(file, 'changed\n')
    const restored = await restoreBackup(state, first.id)
    expect(restored.ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('v1\n')
    expect(await restoreBackup(state, '../evil')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await restoreBackup(state, 'missing-id')).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('备份超过 20 份淘汰最旧', async () => {
    const { file, state } = tempWorkspace()
    for (let i = 0; i < 23; i++) {
      writeFileSync(file, `v${i}\n`)
      await createBackup(state, file, 'edit')
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const entries = await listBackups(state)
    expect(entries.length).toBeLessThanOrEqual(20)
    expect(entries.length).toBeGreaterThanOrEqual(20)
  })
})
