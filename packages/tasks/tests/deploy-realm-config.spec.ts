/**
 * 隔离② A2:任务 realm 路由部署配置断言。
 * - 两份标准 compose(docker-compose.yml / docker-compose.super.yml)必须把 ETERNA_TASKS_REALM
 *   与 ETERNA_TASKS_MAX_REALMS 透传进容器(缺省空字符串 = 多账号按登录账号路由);
 * - .env.example / deploy/env.production.example / deploy/README.md §7.1 同步说明;
 * - 有 docker compose CLI 时真实渲染 `docker compose config --format json` 断言容器环境值
 *   (覆盖空字符串缺省与显式单租户回退两种情形);无 CLI 时退化为文本断言。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const hasDockerCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0

function readRepo(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf8')
}

function renderCompose(file: string, env: Record<string, string>): Record<string, unknown> {
  const cwd = mkdtempSync(join(tmpdir(), 'compose-config-'))
  tempDirs.push(cwd)
  const cleanEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith('ETERNA_TASKS_')) continue
    cleanEnv[key] = value
  }
  const output = execFileSync(
    'docker',
    ['compose', '-f', join(REPO_ROOT, file), 'config', '--format', 'json'],
    { cwd, env: { ...cleanEnv, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return JSON.parse(output) as Record<string, unknown>
}

function serviceEnvironment(rendered: Record<string, unknown>, service: string): Record<string, string> {
  const services = rendered['services'] as Record<string, { environment?: Record<string, string> }>
  const environment = services[service]?.environment
  expect(environment, `compose 渲染缺少服务 ${service} 环境`).toBeDefined()
  return environment as Record<string, string>
}

describe('隔离② A2 部署透传任务 realm 配置', () => {
  it('两份 compose 与 env 样例/README §7.1 均声明 ETERNA_TASKS_REALM 与 ETERNA_TASKS_MAX_REALMS', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.super.yml']) {
      const text = readRepo(file)
      expect(text, file).toContain('ETERNA_TASKS_REALM: ${ETERNA_TASKS_REALM:-}')
      expect(text, file).toContain('ETERNA_TASKS_MAX_REALMS: ${ETERNA_TASKS_MAX_REALMS:-}')
    }
    for (const file of ['.env.example', 'deploy/env.production.example']) {
      const text = readRepo(file)
      expect(text, file).toMatch(/^ETERNA_TASKS_REALM=/m)
      expect(text, file).toMatch(/^ETERNA_TASKS_MAX_REALMS=/m)
    }
    const readme = readRepo('deploy/README.md')
    expect(readme).toContain('### 7.1 隔离②：任务 realm 路由（多账号默认 / 单租户回退）')
    expect(readme).toContain('ETERNA_TASKS_REALM')
    expect(readme).toContain('ETERNA_TASKS_MAX_REALMS')
    expect(readme).toMatch(/缺省 8/)
  })

  it.runIf(hasDockerCompose)('docker compose config 渲染:缺省空值走多账号,显式值透传单租户回退与池上限', () => {
    const targets: ReadonlyArray<readonly [string, string]> = [
      ['docker-compose.yml', 'eterna-agent'],
      ['docker-compose.super.yml', 'eterna-agent-super'],
    ]
    for (const [file, service] of targets) {
      const defaults = serviceEnvironment(renderCompose(file, {}), service)
      expect(defaults['ETERNA_TASKS_REALM'], `${file} 缺省`).toBe('')
      expect(defaults['ETERNA_TASKS_MAX_REALMS'], `${file} 缺省`).toBe('')

      const overridden = serviceEnvironment(renderCompose(file, {
        ETERNA_TASKS_REALM: 'Mr.Ma',
        ETERNA_TASKS_MAX_REALMS: '4',
      }), service)
      expect(overridden['ETERNA_TASKS_REALM'], `${file} 显式`).toBe('Mr.Ma')
      expect(overridden['ETERNA_TASKS_MAX_REALMS'], `${file} 显式`).toBe('4')
    }
  })
})
