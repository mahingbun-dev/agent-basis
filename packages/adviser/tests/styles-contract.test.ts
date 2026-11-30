import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 桥接契约(2026-11-30 契约化,56 号 §8.7):injectAdviserStyles 必须以
 * `bridge:true` 调用 injectDesignTokens。
 *
 * 为什么是硬契约:共享令牌节点 #eterna-ui-tokens 只有一份——无参调用会把节点内容
 * 换成独立页令牌(WEBFLOW_TOKENS_CSS),disposer 还会整个删掉该节点。本包若先于其它
 * 包物化,暖玉桥接(DSH_BRIDGE_CSS)与 [data-eterna-ui] 共享基础件全产品丢失,而
 * advisor 自己只需要令牌、不需要独立页面——这是纯写入错误,不是设计取舍。
 * 历史反证:releases/0.2.2/assets/01-adviser.webp 那次装载顺序恰好没踩中,属侥幸。
 *
 * 本包不需要落 body 标识:标识由任一 bridge 调用方落一次即可(injectDesignTokens
 * 自身保证幂等),删掉本包时共享节点由最后一次注入方管理。
 */
const source = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')

describe('adviser 令牌注入桥接契约', () => {
  it('injectDesignTokens 必须带 bridge:true;不得存在无参调用', () => {
    expect(source).toContain('injectDesignTokens({ bridge: true })')
    expect(source).not.toMatch(/injectDesignTokens\(\s*\)/)
  })

  it('契约注释在位(防后人当冗余参数删掉)', () => {
    expect(source).toContain('bridge:true 是硬契约')
  })
})
