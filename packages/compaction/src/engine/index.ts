/**
 * Thin adapter over the official `@deepseek-ai/dsh-compaction-basic` engine.
 *
 * Official code owns the entire compaction transaction: range selection,
 * durable compaction/start|summary|end lifecycle, shrink pricing, overflow
 * recovery, model-switch pressure, and the answered-route projection. This
 * subclass only adds the product-owned seams that the official engine has no
 * configuration hook for:
 *
 * - `summarize()` customization hook: C2 structured 8-section prompt, C3
 *   structural summary validation, and C11 checkpoint attachments;
 * - admin file bridge: `$DSH_HOME/.eterna/compaction.config.json` hot overrides
 *   and `compaction.state.json` effective-config/rapid-refill snapshot;
 * - C7 rapid-refill breaker on automatic pre-step pressure;
 * - hot `auto` gating (official registers its listeners only when `auto` is
 *   true at construction; the adapter always registers them and gates dispatch
 *   on the live effective config so the admin switch stays live).
 *
 * @module @eterna/compaction/engine
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { resolveCompactSpec, resolveTargetPolicy, resolveEternaConfig, resolveEffectiveAttachments } from './config.ts'
import type { EternaCompactionConfig, EternaModelCompactPolicyConfig, ResolvedEternaConfig } from './config.ts'
import type { ResolvedConfig } from '@deepseek-ai/dsh-compaction-basic'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { buildCompactionAttachments, DEFAULT_ATTACHMENT_BUDGET, renderAttachmentSection } from './attachments.ts'
import type { FileAttachment } from './attachments.ts'
import { frameSummary, summarizeWithLlm, summaryToText, validateSummaryStructure } from './summarizer.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'

export type {
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from '@deepseek-ai/dsh-compaction-basic'
export type { EternaCompactionConfig, EternaModelCompactPolicyConfig, ResolvedEternaConfig } from './config.ts'
export { resolveEternaConfig } from './config.ts'

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const attachmentsSchema = z.boolean()

const modelPolicy: z<EternaModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
  attachments: attachmentsSchema,
})

/** Provider/model pair recorded on the latest assistant message, or null. */
type AnsweredRoute = { provider: string; model: string } | null

/** Per-agent rapid-refill breaker state, mirroring the overflow retry map. */
interface RefillState {
  stepsSinceCompaction: number
  rapidStreak: number
}

/** Detached resolved state used to seed the official engine constructor. */
interface InitialConfigState {
  readonly product: ResolvedEternaConfig
  readonly mtimeMs: number
  readonly warning?: string
}

function overridesPath(): string {
  return join(process.env.DSH_HOME ?? process.cwd(), '.eterna', 'compaction.config.json')
}

function statePath(): string {
  return join(process.env.DSH_HOME ?? process.cwd(), '.eterna', 'compaction.state.json')
}

interface OverrideFile {
  auto?: boolean
  thresholdRatio?: number
  retainRatio?: number
}

/** Read the three whitelisted admin override keys; malformed JSON is ignored. */
function readOverridesFile(): OverrideFile {
  if (!existsSync(overridesPath())) return {}
  try {
    const parsed = JSON.parse(readFileSync(overridesPath(), 'utf8')) as Record<string, unknown>
    const out: OverrideFile = {}
    if (typeof parsed.auto === 'boolean') out.auto = parsed.auto
    if (typeof parsed.thresholdRatio === 'number' && Number.isFinite(parsed.thresholdRatio)) {
      out.thresholdRatio = parsed.thresholdRatio
    }
    if (typeof parsed.retainRatio === 'number' && Number.isFinite(parsed.retainRatio)) {
      out.retainRatio = parsed.retainRatio
    }
    return out
  } catch {
    return {}
  }
}

function mtimeOfOverrides(): number {
  try {
    return statSync(overridesPath()).mtimeMs
  } catch {
    return -1
  }
}

/** Resolve baseline + whitelisted overrides; invalid merge falls back to baseline with a warning. */
function resolveWithOverrides(
  baseline: EternaCompactionConfig,
  overrides: OverrideFile,
): { product: ResolvedEternaConfig; warning?: string } {
  const baseProduct = resolveEternaConfig(baseline)
  const keys = Object.keys(overrides)
  if (keys.length === 0) return { product: baseProduct }
  try {
    return {
      product: resolveEternaConfig({
        ...baseline,
        ...overrides,
      }),
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      product: baseProduct,
      warning: `compaction overrides invalid, keeping baseline config: ${message}`,
    }
  }
}

function initialConfigState(config: EternaCompactionConfig): InitialConfigState {
  const mtimeMs = mtimeOfOverrides()
  const resolved = resolveWithOverrides(config, readOverridesFile())
  return {
    product: resolved.product,
    mtimeMs,
    ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
  }
}

/** Detach a route naming both provider and model. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Output tokens reserved by the routed request, matching the official pressure
 * calculation. The effective envelope cap wins; otherwise the adapter default.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Product compaction engine: official `BasicCompactionEngine` core plus thin
 * product seams. The adapter assigns the official resolved config through the
 * runtime-writable `config` field after construction and before each hot
 * refresh, mirroring the official engine's own config resolution.
 */
export class EternaCompactionEngine extends BasicCompactionEngine {
  static override inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static override Config: z<EternaCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    attachments: attachmentsSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  private readonly baselineConfig: EternaCompactionConfig
  private attachmentsConfig: ResolvedEternaConfig
  private appliedOverridesMtimeMs = -1
  private readonly refillStates = new WeakMap<Agent, RefillState>()
  private rapidRefillCount = 0
  private lastRapidRefillAt: string | null = null
  private readonly routeBudgets = new WeakMap<Session, number>()
  /** The official base projection handle (same `compactionAnsweredRoute` fold). */
  private readonly productAnsweredRoute: Promise<{ stateOf(session: Session): AnsweredRoute }>

  private static readonly REFILL_STEP_WINDOW = 3
  private static readonly REFILL_STREAK_LIMIT = 3

  constructor(ctx: Context, config: EternaCompactionConfig = {}) {
    const initial = initialConfigState(config)
    // Always register the official automatic listeners; dispatch gates on the
    // live effective `auto` value so the admin override switch stays hot.
    const official = initial.product.official
    super(ctx, {
      ...official,
      modelPolicies: official.modelPolicies.map(policy => ({ ...policy })),
      auto: true,
    })
    this.baselineConfig = config
    this.attachmentsConfig = initial.product
    this.appliedOverridesMtimeMs = initial.mtimeMs
    // super() was given auto:true so the official listeners are always
    // registered; restore the effective config (including hot auto=false).
    this.setResolvedConfig(initial.product.official)
    // The official root export does not expose its answered-route projection;
    // reuse the handle the base constructor already registered (rc.2 field).
    this.productAnsweredRoute = (this as unknown as {
      answeredRoute: Promise<{ stateOf(session: Session): AnsweredRoute }>
    }).answeredRoute
    this.installLiveAutoGate()
    if (initial.warning !== undefined) this.ctx.logger.warn(initial.warning)
    this.persistStateFile()
  }

  /**
   * The official model-switch listener calls the base-private
   * `compactPressure()` directly, bypassing `compactIfNeeded()` and therefore
   * the live auto gate. Shadow that instance method once so a hot `auto=false`
   * disables model-switch compaction too (fork parity: the fork listener
   * checked `this.config.auto` before switching), while still refreshing the
   * admin override file before each decision.
   */
  private installLiveAutoGate(): void {
    const self = this as unknown as {
      compactPressure(
        agent: Agent,
        header: EpochHeader,
        signal: AbortSignal,
        requireBelowThreshold: boolean,
      ): Promise<import('@deepseek-ai/dsh-compaction').CompactionResult | null>
    }
    const baseCompactPressure = self.compactPressure.bind(this)
    self.compactPressure = async (agent, header, signal, requireBelowThreshold) => {
      this.refreshOverridesFromFile()
      if (!this.config.auto) return null
      return baseCompactPressure(agent, header, signal, requireBelowThreshold)
    }
  }

  /** Assign the official resolved config (readonly only at the TypeScript surface). */
  private setResolvedConfig(config: ResolvedConfig): void {
    (this as unknown as { config: ResolvedConfig }).config = config
  }

  /**
   * Re-read the admin override file when its mtime changed; invalid values
   * fall back to the baseline config with a warning and never half-apply.
   */
  private refreshOverridesFromFile(force = false): void {
    let mtimeMs = -1
    try {
      mtimeMs = statSync(overridesPath()).mtimeMs
    } catch {
      if (!force) return
    }
    if (!force && mtimeMs === this.appliedOverridesMtimeMs) return
    this.appliedOverridesMtimeMs = mtimeMs
    const overrides = readOverridesFile()
    const resolved = resolveWithOverrides(this.baselineConfig, overrides)
    if (resolved.warning !== undefined) this.ctx.logger.warn(resolved.warning)
    this.attachmentsConfig = resolved.product
    this.setResolvedConfig(resolved.product.official)
    this.persistStateFile()
  }

  /** Write the effective config + rapid-refill snapshot read by admin-plugin. */
  private persistStateFile(): void {
    try {
      const dir = join(process.env.DSH_HOME ?? process.cwd(), '.eterna')
      mkdirSync(dir, { recursive: true })
      const {
        thresholdRatio, retainRatio, headroomTokens, maxTokens,
        compactionRetries, maxOverflowRetries, auto, summarizationProvider, summarizationModel,
      } = this.config
      writeFileSync(
        statePath(),
        JSON.stringify({
          thresholdRatio,
          retainRatio,
          headroomTokens,
          maxTokens,
          compactionRetries,
          maxOverflowRetries,
          auto,
          rapidRefillCount: this.rapidRefillCount,
          lastRapidRefillAt: this.lastRapidRefillAt,
          summarizationProvider,
          summarizationModel,
        }),
      )
    } catch { /* state snapshot failure does not affect compaction */ }
  }

  /** Same-realm hot update, retained for tests and in-process consumers. */
  updateConfig(partial: Partial<EternaCompactionConfig>): ResolvedConfig {
    const product = resolveEternaConfig({ ...this.baselineConfig, ...partial })
    this.attachmentsConfig = product
    this.setResolvedConfig(product.official)
    this.persistStateFile()
    return product.official
  }

  /** Effective C11 attachment switch for one routed target. */
  private attachmentsEnabledFor(target: SummaryRoute | undefined): boolean {
    return resolveEffectiveAttachments(this.attachmentsConfig, target)
  }

  private advanceRefillStep(agent: Agent): void {
    const state = this.refillStates.get(agent)
    if (state === undefined) {
      this.refillStates.set(agent, { stepsSinceCompaction: 1, rapidStreak: 0 })
      return
    }
    state.stepsSinceCompaction += 1
  }

  private enforceRapidRefillBreaker(agent: Agent): boolean {
    const state = this.refillStates.get(agent) ?? { stepsSinceCompaction: 0, rapidStreak: 0 }
    state.rapidStreak = state.stepsSinceCompaction >= EternaCompactionEngine.REFILL_STEP_WINDOW
      ? 0
      : state.rapidStreak + 1
    this.refillStates.set(agent, state)
    if (state.rapidStreak < EternaCompactionEngine.REFILL_STREAK_LIMIT) return false
    this.rapidRefillCount += 1
    this.lastRapidRefillAt = new Date().toISOString()
    this.ctx.logger.warn(
      'rapid-refill breaker: skipping automatic pressure compaction after '
      + `${EternaCompactionEngine.REFILL_STREAK_LIMIT} consecutive pressure triggers within `
      + `${EternaCompactionEngine.REFILL_STEP_WINDOW} step(s) of the last compaction `
      + `(trip #${this.rapidRefillCount}); the request proceeds and manual compaction `
      + 'stays available',
    )
    this.persistStateFile()
    return true
  }

  private resetRefillSteps(agent: Agent): void {
    const state = this.refillStates.get(agent)
    if (state !== undefined) state.stepsSinceCompaction = 0
  }

  /**
   * Mirror the official threshold qualification check without mutating state so
   * the C7 breaker trips only at real pressure crossings (silent steps do not
   * build a streak). Missing capacity is left for the official engine to report.
   */
  private async pressureQualifies(agent: Agent, header: EpochHeader, signal: AbortSignal): Promise<boolean> {
    const target = completeRoute(header.config)
    if (target === undefined) return false
    const policy = resolveTargetPolicy(this.config, target)
    const measurement = this.ctx.tokenMeter.measure(agent.session, header)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    if (info.context === undefined) return false
    const spec = resolveCompactSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokens(header, info.defaultMaxTokens),
    )
    return measurement.totalTokens >= spec.thresholdTokens
  }

  /**
   * Official pressure/overflow policy with product live-auto gating and the C7
   * rapid-refill breaker on the automatic pre-step pressure path.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: Parameters<BasicCompactionEngine['compactIfNeeded']>[1],
    signal: AbortSignal,
  ): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
    this.refreshOverridesFromFile()
    if (!this.config.auto) return null
    if (trigger !== 'pressure') return super.compactIfNeeded(agent, trigger, signal)
    this.advanceRefillStep(agent)
    const header = agent.session.requestHeader()
    if (header !== undefined) {
      const qualifies = await this.pressureQualifies(agent, header, signal)
      if (qualifies && this.enforceRapidRefillBreaker(agent)) return null
    }
    const result = await super.compactIfNeeded(agent, trigger, signal)
    if (result !== null) this.resetRefillSteps(agent)
    return result
  }

  /**
   * Capture the official route-price budget for the selected span so the
   * summarize hook can shrink C11 attachments against it, then delegate the
   * transaction to the official engine.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): ReturnType<BasicCompactionEngine['compactRegion']> {
    this.refreshOverridesFromFile()
    this.captureRouteBudget(agent.session, start, end)
    try {
      return await super.compactRegion(start, end, agent, signal)
    } finally {
      this.routeBudgets.delete(agent.session)
    }
  }

  override async compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): ReturnType<BasicCompactionEngine['compactNow']> {
    this.refreshOverridesFromFile()
    return super.compactNow(agent, signal, sourceCommandId)
  }

  private captureRouteBudget(session: Session, start: SessionSeq, end: SessionSeq): void {
    const nodes = session.surface.nodes
    const startIdx = nodes.indexOf(start)
    const endIdx = nodes.indexOf(end)
    if (startIdx < 0 || endIdx < startIdx) {
      this.routeBudgets.delete(session)
      return
    }
    const measurement = this.ctx.tokenMeter.measure(session)
    const selected = measurement.nodes.slice(startIdx, endIdx + 1)
    if (selected.length !== endIdx - startIdx + 1
      || selected.some((node, index) => node.seq !== nodes[startIdx + index])) {
      this.routeBudgets.delete(session)
      return
    }
    this.routeBudgets.set(session, selected.reduce((total, node) => total + node.tokens, 0))
  }

  /**
   * Custom summarization hook: product C2 prompt + C3 validation + C11
   * attachments over the official answered-route target resolution.
   */
  protected override async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const answered = (await this.productAnsweredRoute).stateOf(agent.session)
    const target = completeRoute(answered ?? undefined)
      ?? routedTarget(agent.session)
      ?? completeRoute(agent.options)
    const policy = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    const result = await summarizeWithLlm(this.ctx, policy, input, agent, target, signal)
    validateSummaryStructure(summaryToText(result.summary))
    if (!this.attachmentsEnabledFor(target)) return result
    const workspaceRoot = agent.session.header.cwd
    if (workspaceRoot === undefined) return result
    const attachments = await buildCompactionAttachments(input.messages, workspaceRoot, DEFAULT_ATTACHMENT_BUDGET)
    if (attachments.length === 0) return result
    return this.applyAttachments(result, attachments, agent.session)
  }

  /**
   * Append the C11 attachment section to the summary blocks and shrink from
   * the oldest attachment when the framed checkpoint would not beat the
   * shadowed span route price. With no captured budget (manual path), append
   * directly and let the official shrink check decide.
   */
  private applyAttachments(
    result: SummaryResult,
    attachments: FileAttachment[],
    session: Session,
  ): SummaryResult {
    const budget = this.routeBudgets.get(session)
    let remaining = attachments
    for (;;) {
      const section = renderAttachmentSection(remaining)
      const summary = section === ''
        ? [...result.summary]
        : [...result.summary, { type: 'text' as const, text: section }]
      const next: SummaryResult = { ...result, summary }
      if (budget === undefined) return next
      const framed = frameSummary(summary)
      const checkpoint = createUserMessage({
        content: framed,
        source: { kind: 'user' },
      })
      const framedTokens = this.ctx.tokenMeter.estimateMessage(checkpoint)
      if (framedTokens < budget) return next
      if (remaining.length === 0) return { ...result, summary: [...result.summary] }
      remaining = remaining.slice(1)
    }
  }
}

export default EternaCompactionEngine
