/**
 * 隔离 B2 回归：共享根 0711 钉版补丁（@deepseek-ai/dsh-attachment-local@0.3.0-rc.2）。
 *
 * 覆盖：
 * - 补丁应用脚本：原始/补丁后 sha256 校验、确定性输出、幂等、--check、错误 sha 失败且不改文件；
 * - 补丁工件与 pnpm patch 接线：patch 文件 sha256 == lockfile patch_hash，工作区 pnpm 副本已是补丁字节；
 * - Dockerfile 接线：全局 dsh 副本在 npm i -g 后应用补丁，构建探针 --check 断言，HEALTHCHECK 未改动；
 * - 行为：已存在 home(0711) 首笔/重复上传后保持 0711，私有目录 0700、对象 0400；新建 home 仍 0700；
 *   祖先目录仍被遍历同步（同步失败可见且不 chmod home）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ORIGINAL_FUNCTION,
  ORIGINAL_SHA256,
  PATCHED_FUNCTION,
  PATCHED_SHA256,
  PATCH_MARKER,
  buildPatchedContent,
  verifyPatchedContent,
} from '../../patches/apply-dsh-attachment-local-shared-root.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const patchScript = join(root, 'patches', 'apply-dsh-attachment-local-shared-root.mjs')
const patchFile = join(root, 'patches', '@deepseek-ai__dsh-attachment-local@0.3.0-rc.2.patch')
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const modeOf = (path) => statSync(path).mode & 0o777

function resolvePatchedLib() {
  const candidates = []
  const pnpmDir = join(root, 'node_modules', '.pnpm')
  candidates.push(join(pnpmDir, 'node_modules', '@deepseek-ai', 'dsh-attachment-local', 'lib', 'index.js'))
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir)) {
      if (!entry.startsWith('@deepseek-ai+dsh-attachment-local@0.3.0-rc.2')) continue
      candidates.push(join(pnpmDir, entry, 'node_modules', '@deepseek-ai', 'dsh-attachment-local', 'lib', 'index.js'))
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    if (sha256(readFileSync(candidate)) === PATCHED_SHA256) return realpathSync(candidate)
  }
  assert.fail('找不到已打 B2 共享根补丁的工作区 dsh-attachment-local 副本（需先 pnpm install 应用 patchedDependencies）')
}

let storeModulesPromise
function loadStoreModules() {
  if (!storeModulesPromise) {
    const libPath = resolvePatchedLib()
    const cordisPath = join(root, 'node_modules', '.pnpm', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
    assert.ok(existsSync(cordisPath), `找不到 cordis 副本：${cordisPath}`)
    storeModulesPromise = Promise.all([
      import(pathToFileURL(libPath).href),
      import(pathToFileURL(cordisPath).href),
    ]).then(([attachmentLocal, cordis]) => ({ LocalAttachmentStore: attachmentLocal.LocalAttachmentStore, Context: cordis.Context }))
  }
  return storeModulesPromise
}

function runPatchScript(args) {
  return spawnSync(process.execPath, [patchScript, ...args], { encoding: 'utf8' })
}

function originalFromPatched(patched) {
  assert.equal(sha256(patched), PATCHED_SHA256, '工作区副本应为补丁后字节')
  const original = patched.replace(PATCHED_FUNCTION, ORIGINAL_FUNCTION)
  assert.equal(sha256(original), ORIGINAL_SHA256, '反推的原始字节应与上游 sha256 一致')
  assert.ok(!original.includes(PATCH_MARKER))
  return original
}

function collectTree(base) {
  const dirs = []
  const files = []
  const walk = (path) => {
    const stat = statSync(path)
    if (stat.isDirectory()) {
      dirs.push(path)
      for (const entry of readdirSync(path)) walk(join(path, entry))
    } else {
      files.push(path)
    }
  }
  walk(base)
  return { dirs, files }
}

function assertPrivateAttachmentTree(home) {
  const attachments = join(home, 'attachments')
  assert.ok(existsSync(attachments), 'attachments 目录应存在')
  const { dirs, files } = collectTree(attachments)
  for (const dir of dirs) {
    assert.equal(modeOf(dir), 0o700, `附件私有目录应为 0700：${dir}`)
  }
  for (const file of files) {
    assert.equal(modeOf(file), 0o400, `全局附件对象应为 0400：${file}`)
  }
  assert.ok(dirs.length >= 5, '应包含 attachments/v1 及其私有子目录')
  assert.ok(files.length >= 1, '应至少包含一个全局对象')
}

async function withStore(home, fn) {
  const { LocalAttachmentStore, Context } = await loadStoreModules()
  const ctx = new Context()
  const store = new LocalAttachmentStore(ctx, { dshHome: home })
  try {
    return await fn(store)
  } finally {
    await ctx.fiber.dispose()
  }
}

test('B2 补丁脚本：原始 sha 校验、确定性应用、幂等与 --check', () => {
  const patchedInstalled = readFileSync(resolvePatchedLib(), 'utf8')
  const original = originalFromPatched(patchedInstalled)
  const dir = mkdtempSync(join(tmpdir(), 'eterna-b2-script-'))
  try {
    const firstPath = join(dir, 'first.js')
    writeFileSync(firstPath, original)
    chmodSync(firstPath, 0o644)

    const applied = runPatchScript([firstPath])
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, new RegExp(ORIGINAL_SHA256))
    assert.match(applied.stdout, new RegExp(PATCHED_SHA256))
    assert.equal(sha256(readFileSync(firstPath)), PATCHED_SHA256)
    assert.equal(readFileSync(firstPath, 'utf8'), patchedInstalled)
    assert.equal(modeOf(firstPath), 0o644, '应用补丁不应改变文件权限')

    const again = runPatchScript([firstPath])
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, /already applied/)
    assert.match(again.stdout, new RegExp(PATCHED_SHA256))
    assert.equal(sha256(readFileSync(firstPath)), PATCHED_SHA256)

    const checked = runPatchScript([firstPath, '--check'])
    assert.equal(checked.status, 0, checked.stderr)
    assert.match(checked.stdout, /check OK/)

    const secondPath = join(dir, 'second.js')
    writeFileSync(secondPath, original)
    const second = runPatchScript([secondPath])
    assert.equal(second.status, 0, second.stderr)
    assert.equal(readFileSync(firstPath, 'utf8'), readFileSync(secondPath, 'utf8'), '两次应用应逐字节一致')

    assert.equal(verifyPatchedContent(readFileSync(secondPath, 'utf8')).ok, true)
    assert.equal(verifyPatchedContent(original).ok, false)
    assert.throws(() => buildPatchedContent('// not upstream\n'), /unexpected original sha256/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B2 补丁脚本：错误 sha/未打补丁 --check 失败且不改文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-b2-reject-'))
  try {
    const wrongPath = join(dir, 'wrong.js')
    writeFileSync(wrongPath, '// synthetic wrong content\n')
    const wrong = runPatchScript([wrongPath])
    assert.equal(wrong.status, 1)
    assert.match(wrong.stderr, /FATAL/)
    assert.match(wrong.stderr, /unexpected original sha256/)
    assert.equal(readFileSync(wrongPath, 'utf8'), '// synthetic wrong content\n')
    assert.equal(runPatchScript([wrongPath, '--check']).status, 1)

    const original = originalFromPatched(readFileSync(resolvePatchedLib(), 'utf8'))
    const originalPath = join(dir, 'original.js')
    writeFileSync(originalPath, original)
    const checkOriginal = runPatchScript([originalPath, '--check'])
    assert.equal(checkOriginal.status, 1)
    assert.match(checkOriginal.stderr, /original \(unpatched\)/)
    assert.equal(readFileSync(originalPath, 'utf8'), original)

    const missing = runPatchScript([join(dir, 'absent.js')])
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /not readable/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B2 补丁工件与 pnpm patch / Dockerfile 接线一致', () => {
  assert.ok(existsSync(patchFile), '缺少 pnpm patch 文件')
  const patchText = readFileSync(patchFile, 'utf8')
  assert.ok(patchText.includes('ETERNA-B2-PATCH'), 'patch 文件应含补丁标记')
  const patchHash = sha256(patchText)
  const lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
  const workspaceYaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(
    workspaceYaml,
    /patchedDependencies:\n {2}'@deepseek-ai\/dsh-attachment-local@0\.3\.0-rc\.2': patches\/@deepseek-ai__dsh-attachment-local@0\.3\.0-rc\.2\.patch/,
  )
  assert.match(lockfile, new RegExp(`patchedDependencies:\\n  '@deepseek-ai/dsh-attachment-local@0\\.3\\.0-rc\\.2': ${patchHash}`))
  assert.match(lockfile, new RegExp(`dsh-attachment-local@0\\.3\\.0-rc\\.2\\(patch_hash=${patchHash}\\)`))
  assert.equal(sha256(readFileSync(resolvePatchedLib())), PATCHED_SHA256)

  const npmInstallIndex = dockerfile.indexOf('npm i -g --fetch-retries=5 --fetch-retry-maxtimeout=120000 @deepseek-ai/dsh@${DSH_VERSION}')
  const copyScriptIndex = dockerfile.indexOf(
    'COPY patches/apply-dsh-attachment-local-shared-root.mjs /usr/local/libexec/eterna/apply-dsh-attachment-local-shared-root.mjs',
  )
  assert.ok(npmInstallIndex > 0, 'Dockerfile 应保留全局 dsh 安装命令')
  assert.ok(copyScriptIndex > npmInstallIndex, '补丁脚本 COPY 应位于全局 dsh 安装之后')
  assert.match(
    dockerfile,
    /node \/usr\/local\/libexec\/eterna\/apply-dsh-attachment-local-shared-root\.mjs "\$TARGET"/,
    'Dockerfile 应对全局副本执行补丁脚本',
  )
  assert.match(
    dockerfile,
    /node \/usr\/local\/libexec\/eterna\/apply-dsh-attachment-local-shared-root\.mjs "\$DSH_PKG\/node_modules\/@deepseek-ai\/dsh-attachment-local\/lib\/index\.js" --check/,
    '构建探针应 --check 断言全局副本补丁已生效',
  )
  // 叠加整合（R-B2-1）：B1 在 HEALTHCHECK 追加 readiness 校验；B2 不得改动原有 HTTP 探活部分。
  const healthcheckHeader = 'HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \\'
  const healthcheckProbe = 'CMD curl -s -o /dev/null "http://$(hostname -i | awk \'{print $1}\'):8080/"'
  const healthcheckStart = dockerfile.indexOf('\nHEALTHCHECK ')
  const healthcheckEnd = dockerfile.indexOf('\nENTRYPOINT', healthcheckStart)
  assert.ok(healthcheckStart >= 0 && healthcheckEnd > healthcheckStart, '缺少 HEALTHCHECK')
  const healthcheckBlock = dockerfile.slice(healthcheckStart, healthcheckEnd)
  assert.ok(healthcheckBlock.includes(healthcheckHeader), 'B2 不应改动 HEALTHCHECK 的探活头')
  assert.ok(healthcheckBlock.includes(healthcheckProbe), 'B2 不应改动 HEALTHCHECK 的 HTTP 探活命令')
  assert.match(healthcheckBlock, /isolation-readiness\.json/, 'HEALTHCHECK 应保留 B1 readiness 校验')
  assert.match(healthcheckBlock, /ready===true/, 'HEALTHCHECK 应保留 B1 ready===true 门禁')
  assert.match(healthcheckBlock, /\|\| exit 1/, 'HEALTHCHECK 失败路径应保留 exit 1')
})

test('B2 行为：已存在 home(0711) 首笔/重复/别名/图片上传后仍 0711，私有目录 0700、对象 0400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-b2-existing-'))
  const home = join(dir, 'shared')
  mkdirSync(home, { recursive: true })
  chmodSync(home, 0o711)
  try {
    await withStore(home, async (store) => {
      assert.equal(modeOf(home), 0o711, '构造后共享根应保持 0711')

      const payload = Buffer.from('synthetic upload\n')
      const ref = await store.saveFileStream({
        name: 'normal.txt',
        data: (async function* () {
          yield payload
        })(),
      })
      assert.equal(modeOf(home), 0o711, '首笔上传后共享根应保持 0711')
      assertPrivateAttachmentTree(home)
      const objectPath = store.fileHostPath(ref)
      assert.equal(modeOf(objectPath), 0o400)
      assert.ok(readFileSync(objectPath).equals(payload))
      const objectInode = statSync(objectPath).ino

      const repeat = await store.saveFileStream({
        name: 'normal.txt',
        data: (async function* () {
          yield payload
        })(),
      })
      assert.equal(repeat.attachmentId, ref.attachmentId)
      assert.equal(modeOf(home), 0o711, '重复上传后共享根应保持 0711')
      assertPrivateAttachmentTree(home)
      assert.equal(statSync(objectPath).ino, objectInode, '重复上传复用同一全局对象')
      assert.equal(modeOf(join(home, 'attachments', 'v1', 'tmp')), 0o700)

      const alias = await store.saveFile({ name: 'renamed.txt', data: payload })
      assert.equal(alias.attachmentId, ref.attachmentId)
      assert.equal(modeOf(home), 0o711, '已存在对象 + 新别名后共享根应保持 0711')
      assertPrivateAttachmentTree(home)
      const aliasPath = store.fileHostPath(alias)
      assert.equal(modeOf(aliasPath), 0o400)
      assert.ok(readFileSync(aliasPath).equals(payload))

      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      )
      const image = await store.saveImage({ name: 'dot.png', data: new Uint8Array(png), mediaType: 'image/png' })
      assert.equal(modeOf(home), 0o711, '图片上传后共享根应保持 0711')
      assertPrivateAttachmentTree(home)
      assert.equal(modeOf(store.imageHostPath(image)), 0o400)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B2 行为：本进程新建 home 仍设 0700；已存在 0755 home 不被 chmod', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-b2-created-'))
  try {
    const fresh = join(dir, 'fresh-home')
    await withStore(fresh, async (store) => {
      const payload = Buffer.from('fresh upload\n')
      const ref = await store.saveFileStream({
        name: 'fresh.txt',
        data: (async function* () {
          yield payload
        })(),
      })
      assert.equal(modeOf(fresh), 0o700, '本进程新建的 home 应设为 0700')
      assertPrivateAttachmentTree(fresh)
      assert.equal(modeOf(store.fileHostPath(ref)), 0o400)
    })

    const preexisting = join(dir, 'preexisting-0755')
    mkdirSync(preexisting)
    chmodSync(preexisting, 0o755)
    await withStore(preexisting, async (store) => {
      const payload = Buffer.from('preexisting upload\n')
      await store.saveFileStream({
        name: 'p.txt',
        data: (async function* () {
          yield payload
        })(),
      })
      assert.equal(modeOf(preexisting), 0o755, '已存在的 home 不应被补丁 chmod')
      assertPrivateAttachmentTree(preexisting)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B2 行为：仍遍历同步祖先目录（父目录不可读时 syncDirectory 失败且不 chmod home）', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root 会绕过目录读权限，无法用 EACCES 观察 syncDirectory')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'eterna-b2-sync-'))
  const parent = join(dir, 'parent')
  const home = join(parent, 'home')
  mkdirSync(parent, { mode: 0o711 })
  mkdirSync(home, { mode: 0o711 })
  chmodSync(home, 0o711)
  chmodSync(parent, 0o311)
  try {
    const { LocalAttachmentStore, Context } = await loadStoreModules()
    const ctx = new Context()
    try {
      const store = new LocalAttachmentStore(ctx, { dshHome: home })
      await assert.rejects(
        store.saveFileStream({
          name: 'blocked.txt',
          data: (async function* () {
            yield Buffer.from('blocked\n')
          })(),
        }),
        (error) => {
          const code = error?.code ?? error?.cause?.code
          assert.equal(code, 'EACCES', `应因祖先目录 syncDirectory 打开失败而拒绝：${error}`)
          return true
        },
      )
    } finally {
      await ctx.fiber.dispose()
    }
    assert.equal(modeOf(home), 0o711, '同步失败时也不应 chmod 已存在 home')
    assert.equal(existsSync(join(home, 'attachments')), false, '应在创建私有目录前失败')
  } finally {
    chmodSync(parent, 0o711)
    rmSync(dir, { recursive: true, force: true })
  }
})
