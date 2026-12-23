import { afterEach, describe, expect, it } from 'vitest'
import { createReaderToolGuard } from '../src/tool-guard.ts'
import type { GuardContext, GuardExecLike } from '../src/tool-guard.ts'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readerStateOf, registerReaderState, resetReaderStates, setReaderModify } from '../src/state.ts'
import { listBackups } from '../src/backup.ts'

type PreListener = (exec: GuardExecLike, next: () => Promise<{ kind: 'allow' }>) => Promise<{ kind: string; reason?: string }>

const capturedListeners = new WeakMap<GuardContext, PreListener[]>()

function setup(globalTools: string[]) {
  const restrictions: Array<{ allow?: readonly string[]; deny?: readonly string[] }> = []
  const listeners: PreListener[] = []
  const ctx: GuardContext = {
    tools: {
      getAll: () => globalTools.map(name => ({ name })),
      restrict: (filter) => {
        restrictions.push(filter)
        return () => { /* lifted by scope */ }
      },
    },
    on: (event, listener) => {
      if (event === 'tools/pre-execute') listeners.push(listener as unknown as PreListener)
      return () => { /* dispose */ }
    },
  }
  capturedListeners.set(ctx, listeners)
  const guard = createReaderToolGuard(ctx)
  return { ctx, guard, restrictions, listeners }
}

async function fire(ctx: GuardContext, name: string, sessionId: string, args?: unknown) {
  const listener = capturedListeners.get(ctx)?.[0]
  if (listener === undefined) throw new Error('no pre-execute listener')
  return listener({ name, arguments: args, agent: { session: { id: sessionId } } }, async () => ({ kind: 'allow' }))
}

afterEach(() => { resetReaderStates() })

describe('共读守门:全局工具动态 deny', () => {
  it('除只读白名单外的全局工具全部 restrict deny', () => {
    const { guard, restrictions } = setup([
      'knowledge_search', 'knowledge_read', 'knowledge_status', 'knowledge_propose',
      'memory_write', 'install_personal_plugin', 'read',
    ])
    expect(restrictions).toHaveLength(1)
    expect(restrictions[0]?.deny).toEqual(['knowledge_propose', 'memory_write', 'install_personal_plugin', 'read'])
    guard.dispose()
  })
})

describe('共读守门:按会话修改开关', () => {
  const textChild = 'parent-1--reader-md'
  const sheetChild = 'parent-1--reader-xlsx'

  function seed() {
    registerReaderState({ childSessionId: textChild, parentSessionId: 'parent-1', filePath: '/w/a.md' })
    registerReaderState({ childSessionId: sheetChild, parentSessionId: 'parent-1', filePath: '/w/a.xlsx' })
  }

  it('修改关:只读工具放行,write/edit/bash 拒绝', async () => {
    seed()
    const { ctx, guard } = setup([])
    expect((await fire(ctx, 'read', textChild)).kind).toBe('allow')
    expect((await fire(ctx, 'write', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'edit', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'bash', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'bash', sheetChild)).kind).toBe('deny')
    guard.dispose()
  })

  it('修改开:write/edit 放行;bash 只对 Office 文件放行', async () => {
    seed()
    setReaderModify(textChild, true)
    setReaderModify(sheetChild, true)
    const { ctx, guard } = setup([])
    expect((await fire(ctx, 'write', textChild)).kind).toBe('allow')
    expect((await fire(ctx, 'edit', textChild)).kind).toBe('allow')
    expect((await fire(ctx, 'bash', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'bash', sheetChild)).kind).toBe('allow')
    guard.dispose()
  })

  it('修改开时放行前自动备份目标文件(edit 按 file_path;bash 备份当前文件)', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'reader-guard-'))
    try {
      const file = join(ws, 'a.md')
      writeFileSync(file, 'before\n')
      registerReaderState({ childSessionId: textChild, parentSessionId: 'parent-1', filePath: file, workspaceRoot: ws, modify: true })
      const { ctx, guard } = setup([])
      void textChild
      expect((await fire(ctx, 'edit', textChild, { file_path: file, old_string: 'before', new_string: 'after' })).kind).toBe('allow')
      const state = readerStateOf(textChild)
      if (state === undefined) throw new Error('state missing')
      const backups = await listBackups(state)
      expect(backups).toHaveLength(1)
      expect(backups[0]?.fileName).toBe('a.md')
      expect(readFileSync(file, 'utf8')).toBe('before\n')
      guard.dispose()
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('未知工具 fail-closed;未登记会话只读工具放行、写与命令拒绝', async () => {
    seed()
    const { ctx, guard } = setup([])
    setReaderModify(textChild, true)
    expect((await fire(ctx, 'apply_patch', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'install_personal_plugin', textChild)).kind).toBe('deny')
    expect((await fire(ctx, 'read', 'unknown-child')).kind).toBe('allow')
    expect((await fire(ctx, 'write', 'unknown-child')).kind).toBe('deny')
    expect((await fire(ctx, 'bash', 'unknown-child')).kind).toBe('deny')
    guard.dispose()
  })
})
