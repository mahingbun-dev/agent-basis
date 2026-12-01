/**
 * 60 号 WP3(§9.3):产物路径守卫——owner + withinRoot,含 `../` 与软链。
 *
 * FS-04 的判据原文:「B 猜 A 的绝对路径/预览/下载 → 拒绝;`../`、软链和伪造 cwd 同样拒绝」。
 * 这组用例专门钉住「字符串看着合法但 realpath 越界」的情形——写入侧的 `withinTicket`
 * 挡不住它,必须由 realpath 断言兜住。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertOwner, assertWithinRoot, assertWritableWithinRoot, pathGuardMessage } from '../src/executor/path-guard.ts'

const root = mkdtempSync(join(tmpdir(), 'path-guard-'))
const alice = join(root, 'alice')
const bob = join(root, 'bob')
const shared = join(root, 'shared')
for (const dir of [alice, bob, shared]) mkdirSync(dir, { recursive: true })
writeFileSync(join(alice, 'ok.png'), 'x')
writeFileSync(join(shared, 'secret.png'), 's')
// 软链:<alice>/escape.png -> <shared>/secret.png(字符串在 alice 内,真实路径在外)
symlinkSync(join(shared, 'secret.png'), join(alice, 'escape.png'))
// 目录软链:<alice>/escape-dir -> <shared>
symlinkSync(shared, join(alice, 'escape-dir'))

describe('assertWithinRoot:读侧', () => {
  it('根内文件通过,并给出真实路径(realpath 语义:/var → /private/var 这类系统软链会被解开)', () => {
    const result = assertWithinRoot(alice, join(alice, 'ok.png'))
    expect(result.ok).toBe(true)
    expect(result.ok && result.real).toBe(realpathSync(join(alice, 'ok.png')))
  })

  it('根本身通过(目录读取)', () => {
    expect(assertWithinRoot(alice, alice).ok).toBe(true)
  })

  it('★软链指向根外 → outsideRoot(字符串检查抓不到,只有 realpath 能抓)', () => {
    const result = assertWithinRoot(alice, join(alice, 'escape.png'))
    expect(result.ok ? undefined : result.failure.code).toBe('outsideRoot')
  })

  it('★目录软链 + 子路径同样拒绝', () => {
    const result = assertWithinRoot(alice, join(alice, 'escape-dir', 'secret.png'))
    expect(result.ok ? undefined : result.failure.code).toBe('outsideRoot')
  })

  it('★../ 逃逸拒绝;B 的绝对路径也拒绝(§9.3)', () => {
    expect(assertWithinRoot(alice, join(alice, '..', 'bob', 'x.png')).ok).toBe(false)
    expect(assertWithinRoot(alice, join(bob, 'x.png')).ok).toBe(false)
  })

  it('★前缀相似目录不误判:/root/alice2 不在 /root/alice 内', () => {
    const sibling = `${alice}2`
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'x.png'), 'x')
    expect(assertWithinRoot(alice, join(sibling, 'x.png')).ok).toBe(false)
  })

  it('相对路径与不存在的目标都拒绝', () => {
    expect(assertWithinRoot(alice, 'ok.png').ok ? undefined : 'notAbsolute').toBe('notAbsolute')
    expect(assertWithinRoot(alice, join(alice, 'nope.png')).ok ? undefined : 'missing').toBe('missing')
  })

  it('根自身是软链时按真实根判(不误放行)', () => {
    const linkRoot = join(root, 'alice-link')
    symlinkSync(alice, linkRoot)
    // 经软链根访问其内部真实文件:真实根 = alice,目标真实路径也在 alice 内 → 通过。
    expect(assertWithinRoot(linkRoot, join(linkRoot, 'ok.png')).ok).toBe(true)
    // 但经软链根访问根外文件仍拒绝。
    expect(assertWithinRoot(linkRoot, join(shared, 'secret.png')).ok).toBe(false)
  })
})

describe('assertWritableWithinRoot:写侧', () => {
  it('父目录在根内、文件尚未创建 → 允许(新建产物的常态)', () => {
    const result = assertWritableWithinRoot(alice, join(alice, 'new.png'))
    expect(result.ok).toBe(true)
    expect(result.ok && result.real).toBe(join(realpathSync(alice), 'new.png'))
  })

  it('父目录不存在 → missing(不隐式建目录)', () => {
    const result = assertWritableWithinRoot(alice, join(alice, 'no-such-dir', 'x.png'))
    expect(result.ok ? undefined : result.failure.code).toBe('missing')
  })

  it('父目录是越界软链 → 拒绝(不能把产物写进共享目录)', () => {
    const result = assertWritableWithinRoot(alice, join(alice, 'escape-dir', 'new.png'))
    expect(result.ok ? undefined : result.failure.code).toBe('outsideRoot')
  })

  it('★覆盖写一个指向根外的软链 → 拒绝(否则是改写外部文件)', () => {
    const result = assertWritableWithinRoot(alice, join(alice, 'escape.png'))
    expect(result.ok ? undefined : result.failure.code).toBe('outsideRoot')
  })
})

describe('assertOwner:归属面', () => {
  it('一致通过;不一致/空值拒绝', () => {
    expect(assertOwner('alice', 'alice').ok).toBe(true)
    expect(assertOwner('alice', 'bob').ok).toBe(false)
    expect(assertOwner('', 'alice').ok).toBe(false)
    expect(assertOwner('alice', '').ok).toBe(false)
  })
})

describe('错误文案', () => {
  it('每种失败都有中文提示,且不泄露绝对路径', () => {
    const messages = [
      pathGuardMessage({ code: 'notAbsolute', target: 'x' }),
      pathGuardMessage({ code: 'outsideRoot', target: '/a/b/secret', root: '/a' }),
      pathGuardMessage({ code: 'missing', target: '/a/b' }),
      pathGuardMessage({ code: 'ownerMismatch', expected: 'alice', actual: 'bob' }),
    ]
    for (const message of messages) {
      expect(message.length).toBeGreaterThan(0)
      expect(message).not.toContain('/a/b')
      expect(message).not.toContain('bob')
    }
  })
})

// 清理(最后一组用例之后;vitest 同文件内按定义序执行,此处用 afterAll 更稳)。
import { afterAll } from 'vitest'
afterAll(() => { rmSync(root, { recursive: true, force: true }) })
