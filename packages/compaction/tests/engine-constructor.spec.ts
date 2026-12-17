/**
 * WP2.1 适配层真实 Cordis 装配单测:插件构造 → 官方基类自动监听器注册 →
 * 产品 answered-route projection 二次注册 → [Service.init] → 热覆盖文件/状态文件 →
 * fiber dispose 清理。区别于其余用 makeEngine 绕过构造器的单测。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { EternaCompactionEngine } from '../src/engine/index.ts'
import { createFakeMeter } from './helpers/fakes.ts'

let homeDir = ''

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'eterna-compaction-boot-'))
  process.env.DSH_HOME = homeDir
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(homeDir, { recursive: true, force: true })
})

function makeCtx(registrations: string[]): Context {
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      model,
      context: { contextWindow: 100_000 },
    }),
    stream: async function* () {},
  } as never)
  ctx.provide('tokenMeter', createFakeMeter() as never)
  ctx.provide('sessions', { flush: async () => {} } as never)
  ctx.provide('sessionProjections', {
    register: (definition: { key: string }) => {
      registrations.push(definition.key)
      const handle = {
        stateOf: () => null,
        readerFor: () => () => null,
        dispose: async () => {},
      }
      return Promise.resolve(handle) as never
    },
  } as never)
  return ctx
}

describe('EternaCompactionEngine 真实构造/装配', () => {
  it('插件构造提供 compaction service、注册官方监听器与 answered-route projection、写状态文件并随 fiber 释放', async () => {
    const registrations: string[] = []
    const ctx = makeCtx(registrations)
    const fiber = await ctx.plugin(EternaCompactionEngine, { thresholdRatio: 0.7, attachments: true })
    try {
      const engine = ctx.get('compaction') as EternaCompactionEngine
      expect(engine).toBeInstanceOf(EternaCompactionEngine)
      expect(engine.config.thresholdRatio).toBe(0.7)
      expect(engine.config.auto).toBe(true)
      // 官方基类构造器注册一次;适配层为绕过 private 读取 answered-route 再共享注册一次(ref-counted)。
      expect(registrations).toEqual(['compactionAnsweredRoute'])
      const state = JSON.parse(readFileSync(join(homeDir, '.eterna', 'compaction.state.json'), 'utf8')) as {
        thresholdRatio: number
        auto: boolean
      }
      expect(state.thresholdRatio).toBe(0.7)
      expect(state.auto).toBe(true)
    } finally {
      await fiber.dispose()
    }
    // fiber 释放后 compaction service 与监听器注销。
    expect(ctx.get('compaction')).toBeUndefined()
  })

  it('构造期读取 DSH_HOME/.eterna/compaction.config.json 白名单覆盖(auto/ratio)', async () => {
    mkdirSync(join(homeDir, '.eterna'), { recursive: true })
    writeFileSync(
      join(homeDir, '.eterna', 'compaction.config.json'),
      JSON.stringify({ auto: false, thresholdRatio: 0.6, retainRatio: 0.1, bogus: 1 }),
    )
    const registrations: string[] = []
    const ctx = makeCtx(registrations)
    const fiber = await ctx.plugin(EternaCompactionEngine, { thresholdRatio: 0.8, retainRatio: 0.16 })
    try {
      const engine = ctx.get('compaction') as EternaCompactionEngine
      expect(engine.config.auto).toBe(false)
      expect(engine.config.thresholdRatio).toBe(0.6)
      expect(engine.config.retainRatio).toBe(0.1)
      const state = JSON.parse(readFileSync(join(homeDir, '.eterna', 'compaction.state.json'), 'utf8')) as {
        auto: boolean
        thresholdRatio: number
        retainRatio: number
      }
      expect(state).toMatchObject({ auto: false, thresholdRatio: 0.6, retainRatio: 0.1 })
    } finally {
      await fiber.dispose()
    }
  })
})
