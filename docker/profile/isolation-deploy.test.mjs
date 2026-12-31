/**
 * 隔离部署静态/执行级回归（B-1 / B-5 / M-1 / M-3 / m-5 / m-7 / m-9 / m-11 / m-13）：
 * - init-data-dirs.sh：真实执行，实例根/workspaces 0711，其余 SUBDIRS 全部 0700，
 *   含备份目录；拒绝真实符号链接数据根与非法实例名；
 * - entrypoint.sh：按函数边界切片断言时序（preflight → launcher → prepare → selfcheck
 *   → full → 管理面收紧），并执行提取出的真实 prepare_runtime / render_profile 函数验证：
 *   空 $DSH_HOME 首次启动后全部管理面目录 0700、cordis.patch.yml 0600、prepare 先于自检且 full 后于自检、
 *   降级横幅准确（m-6/m-13）、单账号隔离不降级与全局失败才降级；
 * - check-accounts.mjs：真实 SQLite 扫描，旧 `.` 开头账号输出改名 SQL 并 exit 1；
 * - Dockerfile：launcher 源限定 linux 平台、安装后 --probe、不重复工具检查。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const entrypoint = readFileSync(join(root, 'docker/entrypoint.sh'), 'utf8')
const initScript = readFileSync(join(root, 'deploy/init-data-dirs.sh'), 'utf8')
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
const realNode = process.execPath

const mode = (path) => statSync(path).mode & 0o777

function subdirsOfInitScript() {
  const match = initScript.match(/^SUBDIRS="([^"]+)"$/m)
  assert.ok(match, 'init-data-dirs.sh 缺少 SUBDIRS 定义')
  return match[1].trim().split(/\s+/)
}

/** m-5：按函数边界（顶层行首 `}`，跳过 heredoc 正文）切片，避免切到 EOF 或 heredoc 内的 JS `}`。 */
function extractFunction(name) {
  const lines = entrypoint.split('\n')
  const start = lines.findIndex((line) => line === `${name}() {`)
  assert.ok(start >= 0, `找不到函数 ${name}`)
  const out = [lines[start]]
  let heredoc = null
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (heredoc) {
      out.push(line)
      if (line === heredoc) heredoc = null
      continue
    }
    if (!/^\s*#/.test(line)) {
      const match = line.match(/(?:^|[^<])<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
      if (match) heredoc = match[1]
    }
    out.push(line)
    if (line === '}') return `${out.join('\n')}\n`
  }
  assert.fail(`找不到函数 ${name} 的顶层结束花括号`)
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function makeFakeNode(binDir) {
  writeExecutable(
    join(binDir, 'node'),
    `#!/bin/sh
case "\${1-}" in
  -e|-|--*) exec "${realNode}" "$@" ;;
esac
case "\${2-}" in
  --*) printf '%s %s\\n' "$(basename "$1")" "$2" >> "$ORDER_LOG" ;;
  *) printf '%s\\n' "$(basename "$1")" >> "$ORDER_LOG" ;;
esac
case "$1" in
  *migrate-isolation.mjs)
    if [ "\${2-}" = "--prepare" ]; then
      if [ "\${FAKE_MIGRATE_PREPARE_FAIL:-0}" = "1" ]; then
        printf '%s\\n' '{"ok":false,"ready":false,"prepare":true,"accounts":[],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":["fake prepare fatal"]}'
        exit 2
      fi
      if [ "\${FAKE_MIGRATE_PREPARE_NOT_READY:-0}" = "1" ]; then
        printf '%s\\n' '{"ok":true,"ready":false,"prepare":true,"accounts":[{"account":"bob","userId":2,"osUser":"eterna-u2","uid":999,"gid":999,"identity":"existing","quarantined":true,"errors":["孤立账号"]}],"errors":["bob：孤立账号"],"identityErrors":[],"warnings":[],"quarantined":["bob"],"fatalErrors":[],"permNormalize":false}'
        exit 0
      fi
      if [ "\${FAKE_MIGRATE_IDENTITY_MERGE:-0}" = "1" ]; then
        printf '%s\\n' '{"ok":true,"ready":true,"prepare":true,"accounts":[{"account":"alice","userId":2,"osUser":"eterna-u2","uid":999,"gid":999,"identity":"created","quarantined":false},{"account":"dave","userId":3,"osUser":"eterna-u3","uid":998,"gid":998,"identity":"existing","quarantined":false}],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":[],"permNormalize":false}'
        exit 0
      fi
      if [ "\${FAKE_MIGRATE_PREP_ERROR_ONLY:-0}" = "1" ]; then
        printf '%s\\n' '{"ok":true,"ready":false,"prepare":true,"accounts":[],"errors":["prepare err"],"identityErrors":["prepare identity err"],"warnings":[],"quarantined":[],"fatalErrors":[],"permNormalize":false}'
        exit 0
      fi
      printf '%s\\n' '{"ok":true,"ready":true,"prepare":true,"accounts":[],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":[],"permNormalize":false}'
      exit 0
    fi
    if [ "\${FAKE_MIGRATE_FAIL:-0}" = "1" ]; then
      printf '%s\\n' '{"ok":false,"ready":false,"accounts":[],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":["fake fatal"]}'
      exit 2
    fi
    if [ "\${FAKE_MIGRATE_FULL_NOT_READY:-0}" = "1" ]; then
      printf '%s\\n' '{"ok":true,"ready":false,"accounts":[{"account":"bob","userId":2,"osUser":"eterna-u2","uid":999,"gid":999,"identity":"existing","quarantined":true,"errors":["孤立账号"]}],"errors":["bob：孤立账号"],"identityErrors":[],"warnings":[],"quarantined":["bob"],"fatalErrors":[],"permNormalize":false}'
      exit 0
    fi
    if [ "\${FAKE_MIGRATE_IDENTITY_MERGE:-0}" = "1" ]; then
      printf '%s\\n' '{"ok":true,"ready":true,"accounts":[{"account":"alice","userId":2,"osUser":"eterna-u2","uid":999,"gid":999,"identity":"existing","quarantined":false},{"account":"dave","userId":3,"osUser":"eterna-u3","uid":998,"gid":998,"identity":"existing","quarantined":false}],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":[],"permNormalize":false}'
      exit 0
    fi
    printf '%s\\n' '{"ok":true,"ready":true,"accounts":[],"errors":[],"identityErrors":[],"warnings":[],"quarantined":[],"fatalErrors":[],"permNormalize":false}'
    ;;
  *isolation-selfcheck.mjs)
    if [ "\${FAKE_SELFCHECK_FAIL:-0}" = "1" ]; then
      printf '%s\\n' '{"ok":false,"ready":false,"degraded":true,"isolatedAccounts":[],"skippedQuarantinedAccounts":[],"warnings":["fake warn"],"checks":[{"name":"drop-privileges","ok":false,"detail":"fake fail"}]}'
      exit 1
    fi
    if [ "\${FAKE_SELFCHECK_PARTIAL:-0}" = "1" ]; then
      printf '%s\\n' '{"ok":true,"ready":false,"degraded":false,"isolatedAccounts":["bob"],"skippedQuarantinedAccounts":["bob"],"warnings":[],"checks":[{"name":"drop-privileges","ok":true,"detail":"ok"}]}'
      exit 0
    fi
    printf '%s\\n' '{"ok":true,"ready":true,"degraded":false,"isolatedAccounts":[],"skippedQuarantinedAccounts":[],"warnings":[],"checks":[{"name":"drop-privileges","ok":true,"detail":"ok"}]}'
    ;;
  *) exit 0 ;;
esac
`,
  )
}

function makeBin({ repoRoot, fakeDsh = false }) {
  const binDir = mkdtempSync(join(tmpdir(), 'eterna-bin-'))
  makeFakeNode(binDir)
  for (const name of ['setpriv', 'useradd', 'sleep']) {
    writeExecutable(join(binDir, name), '#!/bin/sh\nexit 0\n')
  }
  if (fakeDsh) {
    const fakeDshDir = mkdtempSync(join(tmpdir(), 'eterna-fake-dsh-'))
    mkdirSync(join(fakeDshDir, 'bin'), { recursive: true })
    writeFileSync(join(fakeDshDir, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.0.0-test"}\n')
    writeExecutable(join(fakeDshDir, 'bin', 'dsh'), '#!/bin/sh\nexit 0\n')
    symlinkSync(join(fakeDshDir, 'bin', 'dsh'), join(binDir, 'dsh'))
  } else {
    writeExecutable(join(binDir, 'dsh'), '#!/bin/sh\nexit 0\n')
  }
  // 将字面量 /repo 路径在源不存在时映射到测试仓库根（仅用于 governance 规则 cp）。
  writeExecutable(
    join(binDir, 'cp'),
    `#!/bin/sh
first="$1"
case "$first" in
  /repo/*)
    if [ ! -e "$first" ] && [ -e "${repoRoot}\${first#/repo}" ]; then
      shift
      exec /bin/cp "${repoRoot}\${first#/repo}" "$@"
    fi
    ;;
esac
exec /bin/cp "$@"
`,
  )
  return binDir
}

function runBash(script, envExtra, binDir) {
  return spawnSync('bash', ['-c', script], {
    env: {
      ...process.env,
      LC_ALL: 'en_US.UTF-8',
      PATH: `${binDir}:${process.env.PATH ?? ''}:/sbin:/usr/sbin`,
      ...envExtra,
    },
    encoding: 'utf8',
  })
}

test('init-data-dirs.sh：实例根/workspaces 0711，SUBDIRS 其余管理面全部 0700，重复运行稳定', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-init-data-'))
  try {
    const dataRoot = join(base, 'eterna-data')
    const result = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(mode(dataRoot), 0o700)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
    assert.equal(mode(join(dataRoot, 'super', 'workspaces')), 0o711)
    for (const sub of subdirsOfInitScript()) {
      const expected = sub === 'workspaces' ? 0o711 : 0o700
      assert.equal(mode(join(dataRoot, 'super', sub)), expected, `${sub} mode`)
    }
    for (const extra of ['backups', 'exports']) {
      assert.equal(mode(join(dataRoot, extra)), 0o700, extra)
    }
    // 重复执行（幂等）不回退 0711
    const again = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(again.status, 0, again.stderr + again.stdout)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
    assert.equal(mode(join(dataRoot, 'super', 'workspaces')), 0o711)
    // 旧版脚本遗留的 0700 实例根会被纠正为 0711
    chmodSync(join(dataRoot, 'super'), 0o700)
    const fixed = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('init-data-dirs.sh：拒绝真实符号链接数据根与非法实例名（m-9）', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-init-data-bad-'))
  try {
    const bad = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), '../evil'], {
      env: { ...process.env, ETERNA_DATA_ROOT: join(base, 'data') },
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /非法实例名/)

    // m-9：真实符号链接数据根命中 [ -L "$ROOT" ] 分支，且目标目录不被写入。
    const target = join(base, 'real-target')
    mkdirSync(target, { mode: 0o700 })
    const link = join(base, 'data-link')
    symlinkSync(target, link, 'dir')
    const symlinked = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: link },
      encoding: 'utf8',
    })
    assert.notEqual(symlinked.status, 0)
    assert.match(symlinked.stderr, /符号链接/)
    assert.deepEqual(readDirSorted(target), [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

function readDirSorted(path) {
  // 延迟加载避免顶部长列表：仅用于断言空目录。
  return spawnSync('ls', ['-A', path], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
}

test('entrypoint B-1/B-5/m-5/m-6：函数边界切片、preflight→launcher→prepare→自检→full→收紧顺序', () => {
  const body = extractFunction('prepare_runtime')
  const helper = extractFunction('run_isolation_migration')
  assert.ok(!body.includes('emit_degraded_banner() {'), 'prepare_runtime 切片越界到下一个函数（m-5）')
  const idxPre = body.indexOf('chmod 711 "$DSH_HOME" "$TENANT_ROOT"')
  const idxLauncher = body.indexOf('ensure_landlock_launcher ||')
  const idxPrepare = body.indexOf('run_isolation_migration prepare')
  const idxSelfcheck = body.indexOf('isolation-selfcheck.mjs --json')
  const idxFull = body.indexOf('run_isolation_migration full')
  const idxTighten = body.indexOf('for sub in $DATA_MGMT_SUBDIRS')
  assert.ok(idxPre >= 0, '缺少 0711 自检前置')
  assert.ok(idxLauncher > idxPre, 'launcher 校验应在 0711 前置之后')
  assert.ok(idxPrepare > idxLauncher, '自检前最小修复应晚于 launcher 校验（B-5）')
  assert.ok(idxSelfcheck > idxPrepare, '自检必须在自检前最小修复之后（B-5/m-6）')
  assert.ok(idxFull > idxSelfcheck, '全量迁移必须在自检通过之后（m-6）')
  assert.ok(idxTighten > idxFull, '管理面收紧应在自检与全量迁移之后')
  assert.match(helper, /migrate-isolation\.mjs --prepare 2>>"\$MIGRATE_LOG"/)
  assert.match(helper, /migrate-isolation\.mjs 2>>"\$MIGRATE_LOG"/)
  assert.match(helper, /migration-prepare failed \(exit=/)
  assert.match(helper, /migration failed \(exit=/)
  const beforeSelfcheck = body.slice(0, idxSelfcheck)
  assert.ok(!/chmod 700 "\$DSH_HOME"/.test(beforeSelfcheck))
  assert.ok(!/chmod 700 "\$TENANT_ROOT"/.test(beforeSelfcheck))
  assert.ok(!/chmod 700 \/repo/.test(beforeSelfcheck))
  assert.match(body, /isolation-selfcheck\.mjs --json 2>>"\$SELFCHECK_LOG"/)
  assert.match(body, /SELFCHECK_WARNINGS/)
  assert.match(body, /\[entrypoint\] isolation selfcheck WARNING/)
  // 降级横幅（m-6/m-13）不得再声称读文件工具钳制降级仍生效。
  const banner = extractFunction('emit_degraded_banner')
  assert.match(banner, /读文件工具路径限制仍生效，不能替代子进程隔离/)
  assert.match(banner, /保留已完成的前置目录权限收紧/)
  assert.doesNotMatch(banner, /读文件工具路径限制（独立项）仍生效/)
})

test('entrypoint M-1：单一来源 SUBDIRS + 回退完整清单 + 管理面循环覆盖全部目录', () => {
  const body = extractFunction('prepare_runtime')
  const fallback = body.match(/^\s*DATA_MGMT_SUBDIRS="(\.eterna[^"]*)"/m)
  assert.ok(fallback, '缺少管理面目录回退清单')
  const fallbackList = fallback[1].trim().split(/\s+/).sort()
  assert.deepEqual(fallbackList, [...subdirsOfInitScript()].sort())
  assert.match(body, /sed -n 's\/\^SUBDIRS="\\\(\.\*\\\)"\$\/\\1\/p' "\$REPO\/deploy\/init-data-dirs\.sh"/)
  assert.match(body, /for sub in \$DATA_MGMT_SUBDIRS; do/)
  assert.match(body, /mkdir -p "\$d"/)
  assert.match(body, /chmod 700 "\$d"/)
  const render = extractFunction('render_profile')
  assert.match(render, /umask 077/)
  assert.match(render, /chmod 600 "\$PROFILE_DIR\/cordis\.patch\.yml"/)
})

test('entrypoint 执行级（B-5/M-1/m-6/m-13）：空 /data 首启 prepare→自检→full，全部管理面 0700，降级文案准确', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-entry-exec-'))
  const binDir = makeBin({ repoRoot: root })
  try {
    const functions = [
      extractFunction('find_landlock_launcher_src'),
      extractFunction('ensure_landlock_launcher'),
      extractFunction('emit_degraded_banner'),
      extractFunction('run_isolation_migration'),
      extractFunction('write_isolation_readiness'),
      extractFunction('prepare_runtime'),
    ].join('\n')
    const launcher = join(base, 'landlock-run')
    writeExecutable(launcher, '#!/bin/sh\nexit 0\n')

    const runPrepare = (name, envExtra = {}, setup = () => {}) => {
      const tmp = join(base, name)
      const data = join(tmp, 'data')
      mkdirSync(data, { recursive: true, mode: 0o700 })
      chmodSync(data, 0o700)
      setup(data)
      const orderLog = join(tmp, 'order.log')
      writeFileSync(orderLog, '')
      const script = `set -eu
log() { printf '%s\\n' "$*"; }
LAUNCHER_DEFAULT="${launcher}"
${functions}
prepare_runtime
printf 'STATE=%s|%s|%s\\n' "\${DEGRADED:-}" "\${ETERNA_ALLOW_FULL_ACCESS:-}" "\${ETERNA_DEGRADED_MODE:-}"
`
      const result = runBash(script, {
        DSH_HOME: data,
        DSH_AGENTS_HOME: join(data, 'agents'),
        PROFILE_DIR: join(data, 'profiles', 'eterna-web'),
        ETERNA_LANDLOCK_LAUNCHER: launcher,
        ORDER_LOG: orderLog,
        ...envExtra,
      }, binDir)
      assert.equal(result.status, 0, `${name} failed: ${result.stderr}\n${result.stdout}`)
      return {
        result,
        data,
        order: readFileSync(orderLog, 'utf8').trim().split('\n').filter(Boolean),
      }
    }

    // 非降级：自检前最小修复（--prepare）→ 自检 → 全量迁移，空实例的全部管理面目录 0700，workspaces 0711。
    const normal = runPrepare('normal')
    assert.match(normal.result.stdout, /STATE=0\|0\|0/)
    assert.deepEqual(normal.order, ['migrate-isolation.mjs --prepare', 'isolation-selfcheck.mjs --json', 'migrate-isolation.mjs'])
    assert.equal(mode(normal.data), 0o711)
    assert.equal(mode(join(normal.data, 'workspaces')), 0o711)
    for (const sub of subdirsOfInitScript()) {
      const path = join(normal.data, sub)
      assert.ok(existsSync(path), `缺少管理面目录 ${sub}`)
      assert.equal(mode(path), sub === 'workspaces' ? 0o711 : 0o700, `${sub} mode`)
    }
    assert.equal(mode(join(normal.data, 'agents')), 0o700)
    assert.match(normal.result.stdout, /isolation runtime: 非降级模式/)
    assert.match(normal.result.stdout, /migrate-isolation\(prepare\): OK/)
    assert.match(normal.result.stdout, /migrate-isolation\(full\): OK/)
    // B1：就绪文件原子写入（0600），正常路径 ready:true 且字段齐全。
    const readinessPath = join(normal.data, 'access', 'isolation-readiness.json')
    assert.equal(mode(readinessPath), 0o600)
    const readiness = JSON.parse(readFileSync(readinessPath, 'utf8'))
    assert.equal(readiness.ready, true)
    assert.equal(readiness.degraded, false)
    assert.deepEqual(readiness.accounts, [])
    assert.deepEqual(readiness.quarantined, [])
    assert.deepEqual(readiness.errors, [])
    assert.deepEqual(readiness.identityErrors, [])
    assert.equal(readiness.selfcheck.ok, true)
    assert.equal(readiness.selfcheck.ready, true)
    assert.ok(existsSync(join(normal.data, 'access')))
    assert.deepEqual(
      readDirSorted(join(normal.data, 'access')).filter((name) => name.includes('.tmp-')),
      [],
      '就绪文件临时文件不应残留',
    )

    // B1：迁移 rc=0 但 ready=false → 日志改写「完成但不就绪」且不再出现 OK；就绪文件 ready:false。
    const notReady = runPrepare('prepare-not-ready', { FAKE_MIGRATE_PREPARE_NOT_READY: '1' })
    assert.match(notReady.result.stdout, /STATE=0\|0\|0/)
    assert.match(notReady.result.stdout, /migrate-isolation\(prepare\): 完成但不就绪 accounts=1 errors=1 .*quarantined=1/)
    assert.doesNotMatch(notReady.result.stdout, /migrate-isolation\(prepare\): OK/)
    const notReadyFile = JSON.parse(readFileSync(join(notReady.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(notReadyFile.ready, false)
    assert.deepEqual(notReadyFile.quarantined, ['bob'])
    assert.deepEqual(notReadyFile.accounts, [
      { account: 'bob', userId: 2, osUser: 'eterna-u2', uid: 999, gid: 999, identity: 'existing', quarantined: true },
    ])

    // B1：prepare created/restored 不被 full 的 existing 覆盖；prepare 的 errors/identityErrors 与 full 取并集。
    const identityMerge = runPrepare('identity-merge', { FAKE_MIGRATE_IDENTITY_MERGE: '1' })
    const identityMergeFile = JSON.parse(readFileSync(join(identityMerge.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(identityMergeFile.ready, true)
    assert.deepEqual(identityMergeFile.accounts.map((a) => `${a.account}:${a.identity}`), ['alice:created', 'dave:existing'])
    const prepErrorOnly = runPrepare('prep-error-only', { FAKE_MIGRATE_PREP_ERROR_ONLY: '1' })
    const prepErrorFile = JSON.parse(readFileSync(join(prepErrorOnly.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(prepErrorFile.ready, false)
    assert.deepEqual(prepErrorFile.errors, ['prepare err'])
    assert.deepEqual(prepErrorFile.identityErrors, ['prepare identity err'])

    // B1：自检部分账号隔离（rc=0、ready=false）→ PASS(部分账号隔离)，就绪文件 ready:false。
    const partial = runPrepare('selfcheck-partial', { FAKE_SELFCHECK_PARTIAL: '1' })
    assert.match(partial.result.stdout, /STATE=0\|0\|0/)
    assert.match(partial.result.stdout, /isolation selfcheck: PASS\(部分账号隔离\).*isolated=bob/)
    const partialFile = JSON.parse(readFileSync(join(partial.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(partialFile.ready, false)
    assert.equal(partialFile.selfcheck.ready, false)
    assert.deepEqual(partialFile.selfcheck.isolatedAccounts, ['bob'])
    assert.deepEqual(partialFile.selfcheck.skippedQuarantinedAccounts, ['bob'])

    // 显式降级：横幅准确（m-6/m-13），不做后续目录动作。
    const degraded = runPrepare('degraded', { ETERNA_DEGRADED_MODE: '1' })
    assert.match(degraded.result.stdout, /STATE=1\|0\|1/)
    assert.match(degraded.result.stdout, /读文件工具路径限制仍生效，不能替代子进程隔离/)
    assert.match(degraded.result.stdout, /保留已完成的前置目录权限收紧/)
    assert.deepEqual(degraded.order, [])
    assert.ok(!existsSync(join(degraded.data, 'workspaces')))
    assert.equal(mode(degraded.data), 0o700)
    const degradedFile = JSON.parse(readFileSync(join(degraded.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(degradedFile.ready, false)
    assert.equal(degradedFile.degraded, true)
    assert.equal(degradedFile.selfcheck, null)

    // 自检前准备全局失败：重试后降级，不跑自检/全量迁移/管理面收紧。
    const prepareFail = runPrepare('prepare-fail', { FAKE_MIGRATE_PREPARE_FAIL: '1' })
    assert.match(prepareFail.result.stdout, /STATE=1\|0\|1/)
    assert.deepEqual(prepareFail.order, ['migrate-isolation.mjs --prepare', 'migrate-isolation.mjs --prepare'])
    assert.match(prepareFail.result.stdout, /migration-prepare failed \(exit=2\)/)
    assert.ok(!existsSync(join(prepareFail.data, 'cache')))
    assert.equal(mode(prepareFail.data), 0o711)
    const prepareFailFile = JSON.parse(readFileSync(join(prepareFail.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(prepareFailFile.ready, false)
    assert.equal(prepareFailFile.degraded, true)

    // 全量迁移全局失败：prepare 与自检已通过，全量重试后降级，不做管理面收紧。
    const migrateFail = runPrepare('migrate-fail', { FAKE_MIGRATE_FAIL: '1' })
    assert.match(migrateFail.result.stdout, /STATE=1\|0\|1/)
    assert.deepEqual(migrateFail.order, [
      'migrate-isolation.mjs --prepare',
      'isolation-selfcheck.mjs --json',
      'migrate-isolation.mjs',
      'migrate-isolation.mjs',
    ])
    assert.match(migrateFail.result.stdout, /migration failed \(exit=2\)/)
    assert.ok(!existsSync(join(migrateFail.data, 'cache')))
    assert.equal(mode(migrateFail.data), 0o711)

    // 自检失败：降级且跳过后续管理面收紧（预置 0755 cache 保持原样）。
    const selfcheckFail = runPrepare(
      'selfcheck-fail',
      { FAKE_SELFCHECK_FAIL: '1' },
      (data) => {
        mkdirSync(join(data, 'cache'), { recursive: true })
        chmodSync(join(data, 'cache'), 0o755)
      },
    )
    assert.match(selfcheckFail.result.stdout, /STATE=1\|0\|1/)
    assert.equal(mode(join(selfcheckFail.data, 'cache')), 0o755)
    assert.equal(mode(join(selfcheckFail.data, 'workspaces')), 0o711)
    assert.match(selfcheckFail.result.stdout, /selfcheck failed \(exit=1\)/)
    assert.deepEqual(selfcheckFail.order, ['migrate-isolation.mjs --prepare', 'isolation-selfcheck.mjs --json'])
    const selfcheckFailFile = JSON.parse(readFileSync(join(selfcheckFail.data, 'access', 'isolation-readiness.json'), 'utf8'))
    assert.equal(selfcheckFailFile.ready, false)
    assert.equal(selfcheckFailFile.degraded, true)
    assert.equal(selfcheckFailFile.selfcheck.ok, false)
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(binDir, { recursive: true, force: true })
  }
})

test('entrypoint 执行级（M-1）：空 /data 首启 render_profile 后管理面 profile 目录 0700、cordis.patch.yml 0600', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-render-exec-'))
  const binDir = makeBin({ repoRoot: root, fakeDsh: true })
  try {
    const data = join(base, 'data')
    mkdirSync(data, { recursive: true, mode: 0o711 })
    chmodSync(data, 0o711)
    const orderLog = join(base, 'order.log')
    writeFileSync(orderLog, '')
    const functions = [
      extractFunction('ensure_rendered'),
      extractFunction('apply_full_access_preset'),
      extractFunction('render_profile'),
    ].join('\n')
    const script = `set -eu
log() { printf '%s\\n' "$*"; }
DSH_HOME="${data}"
REPO="${root}"
PROFILE_DIR="$DSH_HOME/profiles/eterna-web"
ETERNA_FORM=base
PROFILE_NAME=eterna-web
PATCH_TEMPLATE="$REPO/docker/profile/cordis.patch.yml.template"
PROFILE_PACKAGE="$REPO/docker/profile/package.json"
DISABLED_FILE="$DSH_HOME/access/disabled-plugins.json"
REMOVED_FILE="$DSH_HOME/access/removed-plugins.json"
RENDER_SALT=""
PREV_PATCH=""
PREV_ARG="--"
ETERNA_ALLOW_FULL_ACCESS=0
LOCKDOWN_SWITCH=0
${functions}
mkdir -p "$DSH_HOME/access"
render_profile
`
    const result = runBash(script, { ORDER_LOG: orderLog }, binDir)
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
    const profileDir = join(data, 'profiles', 'eterna-web')
    assert.equal(mode(profileDir), 0o700)
    assert.equal(mode(join(profileDir, 'cordis.patch.yml')), 0o600)
    assert.equal(mode(join(profileDir, 'package.json')), 0o600)
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(binDir, { recursive: true, force: true })
  }
})

test('entrypoint m-2/m-14：flock 包住 prepare_runtime 与 run_render（M-1 收紧在内）', () => {
  const lockStart = entrypoint.indexOf('flock -x 9')
  const prepareIdx = entrypoint.indexOf('  prepare_runtime\n', lockStart)
  const renderIdx = entrypoint.indexOf('  run_render\n', lockStart)
  const unlockIdx = entrypoint.indexOf('flock -u 9', lockStart)
  assert.ok(lockStart > 0 && prepareIdx > lockStart && renderIdx > prepareIdx && unlockIdx > renderIdx)
  assert.match(entrypoint, /PROFILE_RENDER_LOCK="\$DSH_HOME\/\.profile-render\.lock"/)
})

test('entrypoint m-4：自检日志路径与 JSON warnings 透出', () => {
  assert.match(entrypoint, /SELFCHECK_LOG="\$DSH_HOME\/access\/isolation-selfcheck\.log"/)
  assert.match(entrypoint, /日志：\$\{?SELFCHECK_LOG\}?/)
})

test('check-accounts.mjs（M-3 严格规则）：_ops/-svc/.bot/.. 等遗留账号统一输出改名报告并 exit 1；合法账号 exit 0；非法路径 exit 2', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-check-accounts-'))
  try {
    const accessDir = join(base, 'access')
    mkdirSync(accessDir, { recursive: true })
    const dbPath = join(accessDir, 'users.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, account TEXT NOT NULL)')
    db.exec("INSERT INTO users (id, account) VALUES (1, '.admin'), (2, '_ops'), (3, '-svc'), (4, '.bot'), (5, '..'), (6, 'alice')")
    db.close()

    const bad = spawnSync(process.execPath, [join(root, 'deploy/check-accounts.mjs'), base], {
      encoding: 'utf8',
    })
    assert.equal(bad.status, 1, bad.stderr + bad.stdout)
    for (const name of ['.admin', '_ops', '-svc', '.bot', '..']) {
      assert.match(bad.stderr, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
    assert.match(bad.stderr, /UPDATE users SET account='admin' WHERE id=1;/)
    assert.match(bad.stderr, /mv <实例目录>\/workspaces\/"\.admin"/)
    assert.match(bad.stderr, /eterna-u1/)
    assert.match(bad.stderr, /旧规则合法遗留账号 5 个/)
    assert.doesNotMatch(bad.stderr, /alice/)

    const validBase = join(base, 'valid')
    mkdirSync(join(validBase, 'access'), { recursive: true })
    const validDb = new DatabaseSync(join(validBase, 'access', 'users.db'))
    validDb.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, account TEXT NOT NULL)')
    validDb.exec("INSERT INTO users (id, account) VALUES (1, 'alice'), (2, 'bob-2'), (3, 'Mr.Ma')")
    validDb.close()
    const good = spawnSync(process.execPath, [join(root, 'deploy/check-accounts.mjs'), join(validBase, 'access', 'users.db')], {
      encoding: 'utf8',
    })
    assert.equal(good.status, 0, good.stderr + good.stdout)
    assert.match(good.stdout, /OK：3 个账号/)

    const missing = spawnSync(process.execPath, [join(root, 'deploy/check-accounts.mjs'), join(base, 'nope')], {
      encoding: 'utf8',
    })
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /找不到 users\.db/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Dockerfile B1：HEALTHCHECK 同时校验 HTTP 探活与 isolation-readiness.json ready===true', () => {
  const start = dockerfile.indexOf('\nHEALTHCHECK ')
  const end = dockerfile.indexOf('\nENTRYPOINT', start)
  assert.ok(start >= 0 && end > start, '缺少 HEALTHCHECK')
  const block = dockerfile.slice(start, end)
  assert.match(block, /curl -s -o \/dev\/null "http:\/\/\$\(hostname -i/)
  assert.match(block, /isolation-readiness\.json/)
  assert.match(block, /ready===true/)
  assert.match(block, /process\.exit\(ok\?0:1\)/)
  assert.match(block, /\|\| exit 1/)
})

test('Dockerfile m-10/n-2：launcher 源限定 linux 平台、安装后 --probe、不重复工具检查', () => {
  const runStart = dockerfile.indexOf('COPY --from=build /repo /repo')
  assert.ok(runStart > 0)
  const tail = dockerfile.slice(runStart)
  assert.match(tail, /node-addon-system-linux-\*\/bin\/landlock-run/)
  assert.match(tail, /landlock-run --probe/)
  assert.doesNotMatch(tail, /command -v setpriv/)
  assert.doesNotMatch(tail, /command -v useradd/)
  assert.doesNotMatch(tail, /command -v userdel/)
})
