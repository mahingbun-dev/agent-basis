import { describe, expect, it } from 'vitest'
import { relativePath, targetDir, transferProblem } from '../src/client/file-model.ts'

describe('工作区文件树', () => {
  it('按路径段限定根目录，保留原始文件名', () => {
    expect(relativePath('/work/', '/work/资料/ a#%.txt')).toBe('资料/ a#%.txt')
    expect(relativePath('/', '/a')).toBe('a')
    for (const path of ['/work', '/work/', '/worker/a', '/work/../a', '/work//a', '/work/./a', '/work/a\\b', '/work/a\0']) {
      expect(relativePath('/work', path)).toBeUndefined()
    }
  })
  it('文件取父目录，目录取自身，空白区取根', () => {
    expect(targetDir({ kind: 'file', path: 'a/b' })).toBe('a')
    expect(targetDir({ kind: 'file', path: 'a' })).toBe('')
    expect(targetDir({ kind: 'directory', path: 'a' })).toBe('a')
    expect(targetDir()).toBe('')
  })
  it('禁止循环和无效移动，不误伤同前缀目录', () => {
    const clip = { kind: 'directory', path: 'a/b', mode: 'move' } as const
    for (const dir of ['a', 'a/b', 'a/b/c']) expect(transferProblem(clip, dir)).toBeTruthy()
    expect(transferProblem(clip, 'a/bb')).toBeUndefined()
    expect(transferProblem({ ...clip, mode: 'copy' }, 'a/b/c')).toBeTruthy()
  })
})
