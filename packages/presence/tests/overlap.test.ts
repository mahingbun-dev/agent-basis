/**
 * 重叠判定单测:分词/相似度/路径重叠/加权合并。
 *
 * 重点覆盖两类**误报**场景(设计时就用它们选定了加权方案):
 * 1. 同一模块的两件不同的事(topic 共享词但语义不同)→ 不该告警;
 * 2. 两人先后读同一个公共文件(paths 相同但 topic 无关)→ 不该告警。
 */
import { describe, expect, it } from 'vitest'
import {
  findOverlaps,
  normalizePath,
  overlapScore,
  pathOverlap,
  tokenizeTopic,
  topicSimilarity,
  type OverlapCandidate,
} from '../src/overlap.ts'

describe('tokenizeTopic(中文二元组 + 英文整词)', () => {
  it('中文按二元组切分', () => {
    expect(tokenizeTopic('登录鉴权')).toEqual(['登录', '录鉴', '鉴权'])
  })

  it('英文按词切分,单字母丢弃', () => {
    expect(tokenizeTopic('fix Login Timeout a b')).toEqual(['fix', 'login', 'timeout'])
  })

  it('中英混排:中文二元组 + 内嵌 ASCII 段不丢', () => {
    // 初版按整块处理时 'api' 会被 CJK 分支吞掉——这条是回归钉。
    expect(tokenizeTopic('修登录api超时')).toEqual(['修登', '登录', 'api', '超时'])
  })

  it('去中文虚词:多一个「的」不该让同一件事变得不相似', () => {
    expect(tokenizeTopic('重构会话投递的持久化层')).toEqual(tokenizeTopic('重构会话投递持久化层'))
  })

  it('纯标点/空白产出空集(不会把「没说」算成相似)', () => {
    expect(tokenizeTopic('   ，。  ')).toEqual([])
  })
})

describe('topicSimilarity', () => {
  it('同句 = 1', () => {
    expect(topicSimilarity('重构会话投递', '重构会话投递')).toBe(1)
  })

  it('无关句 = 0', () => {
    expect(topicSimilarity('重构会话投递', '更新部署文档')).toBe(0)
  })

  it('任一方为空 = 0', () => {
    expect(topicSimilarity('', '重构会话投递')).toBe(0)
  })

  it('共享关键字但语义不同的两件事:分数停留在中段(靠 paths 决定)', () => {
    const a = topicSimilarity('修登录超时', '加登录审计')
    expect(a).toBeGreaterThan(0)
    expect(a).toBeLessThan(0.6)
  })
})

describe('normalizePath', () => {
  it('去 ./、折叠分隔符、去尾斜杠、反斜杠转正斜杠', () => {
    expect(normalizePath('./packages//presence/')).toBe('packages/presence')
    expect(normalizePath('.\\src\\index.ts')).toBe('src/index.ts')
  })
})

describe('pathOverlap(以较小集合为分母)', () => {
  it('相同文件 = 1', () => {
    expect(pathOverlap(['src/a.ts'], ['src/a.ts'])).toBe(1)
  })

  it('目录与其内文件算相关', () => {
    expect(pathOverlap(['packages/presence'], ['packages/presence/src/a.ts'])).toBe(1)
  })

  it('一条只涉及 1 文件、另一条涉及 20 文件,那 1 个重叠不被稀释', () => {
    const many = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`)
    expect(pathOverlap(['src/f3.ts'], [...many, 'src/f3.ts'])).toBe(1)
  })

  it('无交集 = 0;任一方空 = 0', () => {
    expect(pathOverlap(['src/a.ts'], ['src/b.ts'])).toBe(0)
    expect(pathOverlap([], ['src/b.ts'])).toBe(0)
  })

  it('不同目录前缀不算相关(不做子串匹配)', () => {
    expect(pathOverlap(['packages/presence-a'], ['packages/presence-ab/x.ts'])).toBe(0)
  })
})

describe('overlapScore(加权合并)', () => {
  const base: OverlapCandidate = { sessionId: 'a', topic: '重构会话投递', paths: ['packages/presence'] }

  it('两路全中是 1', () => {
    expect(overlapScore(base, base)).toBe(1)
  })

  it('只有 topic 相似(paths 无关)时不超过 topicWeight', () => {
    const other: OverlapCandidate = { sessionId: 'b', topic: '重构会话投递', paths: ['docs/design'] }
    expect(overlapScore(base, other, { topicWeight: 0.6 })).toBeCloseTo(0.6, 5)
  })

  it('只有 paths 重叠时不超过 1-topicWeight', () => {
    const other: OverlapCandidate = { sessionId: 'b', topic: '更新部署文档', paths: ['packages/presence'] }
    expect(overlapScore(base, other, { topicWeight: 0.6 })).toBeCloseTo(0.4, 5)
  })
})

describe('findOverlaps', () => {
  const subject: OverlapCandidate = {
    sessionId: 's-a',
    claimId: 'c-a',
    topic: '重构会话投递的持久化层',
    paths: ['packages/presence/src/store'],
  }

  it('同会话的其它声明不互相告警', () => {
    const same = { ...subject, claimId: 'c-a2', topic: '重构会话投递的持久化层' }
    expect(findOverlaps(subject, [same]).warnings).toEqual([])
  })

  it('已标记 inactive 的声明不参与比对', () => {
    const done = { ...subject, sessionId: 's-b', claimId: 'c-b', active: false }
    const report = findOverlaps(subject, [done])
    expect(report.warnings).toEqual([])
    expect(report.comparedAgainst).toBe(0)
  })

  it('comparedAgainst 区分「没人声明」与「有声明但没重叠」', () => {
    const unrelated = { sessionId: 's-b', claimId: 'c-b', topic: '更新部署文档', paths: ['docs'] }
    const report = findOverlaps(subject, [unrelated])
    expect(report.comparedAgainst).toBe(1)
    expect(report.warnings).toEqual([])
  })

  it('真重叠:告警带成因、分数与中文说明,并降序排列', () => {
    const near = { sessionId: 's-b', claimId: 'c-b', topic: '重构会话投递持久化层', paths: ['packages/presence/src/store'] }
    const weaker = { sessionId: 's-c', claimId: 'c-c', topic: '重构会话投递持久化层', paths: ['docs'] }
    const report = findOverlaps(subject, [weaker, near])
    expect(report.warnings).toHaveLength(2)
    expect(report.warnings[0]?.withSessionId).toBe('s-b')
    expect(report.warnings[0]?.reasons.length).toBeGreaterThan(0)
    expect(report.warnings[0]?.summary).toContain('主题相似')
    expect(report.warnings[0]?.score).toBeGreaterThan(report.warnings[1]?.score ?? 0)
  })

  it('「同一模块两件不同的事」不告警(只看 topic 会误报的场景)', () => {
    const other = { sessionId: 's-b', claimId: 'c-b', topic: '加登录审计日志', paths: ['packages/access/src'] }
    const mine = { sessionId: 's-a', claimId: 'c-a', topic: '修登录超时', paths: ['packages/access/src'] }
    // 同目录但不同事:paths 满分 0.4,不到 0.5 阈值 → 不告警。
    expect(findOverlaps(mine, [other]).warnings).toEqual([])
  })

  it('「同一件事换措辞」仍能告警(topic 阈值判断用未加权分量)', () => {
    const mine = { sessionId: 's-a', claimId: 'c-a', topic: '给会话加消息投递能力', paths: ['packages/presence'] }
    const other = { sessionId: 's-b', claimId: 'c-b', topic: '给会话加消息投递能力', paths: ['packages/presence'] }
    const report = findOverlaps(mine, [other])
    expect(report.warnings).toHaveLength(1)
    expect(report.warnings[0]?.reasons).toContain('topic')
  })

  it('阈值可调:调高到 0.9 时中等重叠被滤掉', () => {
    const mid = { sessionId: 's-b', claimId: 'c-b', topic: '重构会话投递', paths: ['docs'] }
    expect(findOverlaps(subject, [mid], { threshold: 0.3 }).warnings).toHaveLength(1)
    expect(findOverlaps(subject, [mid], { threshold: 0.9 }).warnings).toHaveLength(0)
  })

  it('maxCandidates 截断(热路径防护)', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...subject, sessionId: `s-${i}`, claimId: `c-${i}` }))
    const report = findOverlaps(subject, many, { maxCandidates: 5 })
    expect(report.comparedAgainst).toBe(5)
  })

  it('重复分(round 到两位)且成因永不为空', () => {
    const barely = { sessionId: 's-b', claimId: 'c-b', topic: '重构会话投递', paths: ['docs'] }
    const report = findOverlaps(subject, [barely], { threshold: 0.45, topicWeight: 0.9 })
    for (const warning of report.warnings) {
      expect(warning.reasons.length).toBeGreaterThan(0)
      expect(warning.score).toBe(Math.round(warning.score * 100) / 100)
    }
  })
})
