/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError, isCompactCheckpointSource, isUpstreamCompactionRefusal } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger, ManualCompactionWhileBusy } from '@deepseek-ai/dsh-compaction'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, errorChain, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
// Type-only: the `ctx.systemPrompt` Context merge behind the declared injection.
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { PrunePreview } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveQuoteTokens,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  selectCompactableRange,
  selectCompactableRangeAtTurnBoundary,
  SummaryRejectedError,
} from './region.ts'
import { pendingSelection, pressureTarget } from './route.ts'
import { classifyCompactionError, scanCompactionSession } from './scan.ts'
import { isSummaryInputFailure, isSummarySizeFailure, minimumSummaryTokens, summarizeWithLlm } from './summarizer.ts'
import { WaitingCompactions } from './waiting.ts'
import type { WaitingCompaction } from './waiting.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  CompactionPolicy,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicy,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    compactionPolicy: CompactionPolicy
  }
}

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/** Read the agent's currently selected route when its model accessor is present. */
function selectedRoute(agent: { readonly model?: Agent['model'] }): SummaryRoute | undefined {
  return completeRoute(agent.model?.current())
}

/** Whether two resolved routes differ in provider or model. */
function routesDiffer(left: SummaryRoute, right: SummaryRoute): boolean {
  return left.provider !== right.provider || left.model !== right.model
}

/**
 * The header a step on a newly selected route will request under, or undefined
 * when the selection keeps the latest durable route. The previous reasoning
 * effort never carries over; a previous output cap carries over only when the
 * caller set it, so the destination adapter materializes its own defaults.
 */
function switchedHeader(previous: EpochHeader | undefined, selection: Readonly<ModelSelection>): EpochHeader | undefined {
  if (previous === undefined || completeRoute(previous.config) === undefined) return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config: LlmCallConfig = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header: EpochHeader = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/** Reserve output tokens from a proposed header, including its explicit cap. */
function reservedCompletionTokensForHeader(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(
  agent: Agent,
  target: Pick<LlmCallConfig, 'provider' | 'model'>,
  defaultMaxTokens: number | undefined,
): number {
  const header = agent.session.requestHeader()?.config
  const current = header?.provider === target.provider && header.model === target.model
    ? header.maxTokens
    : undefined
  return current ?? agent.options.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Resolve the route that summarizes the conversation and selects its policy
 * override. The route that last answered already accepted this history; the
 * latest header may name a route whose only request overflowed. Before any
 * assistant message answers, a newer pending selection outranks the stale
 * header, falling back to the latest header and then the agent options.
 * @param agent - supplies the latest header and the live fallback options.
 * @param answered - route recorded on the latest assistant message; `null` before the first one.
 * @returns the first complete route among `answered`, a pending selection, the latest header, and the agent options.
 */
function conversationTarget(
  agent: Agent,
  answered: AnsweredRoute,
): SummaryRoute | undefined {
  return completeRoute(answered ?? undefined)
    ?? pendingSelection(agent.session)
    ?? routedTarget(agent.session)
    ?? completeRoute(agent.options)
}
/** Schemas of the policy fields shared by the default policy and exact model overrides. */
const policySchemas = {
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  retainTail: z.boolean(),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  quoteRatio: z.number(),
  quoteTokens: z.number().step(1).min(0),
  quoteBeforeSummary: z.boolean(),
  includeFailedToolCalls: z.boolean(),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  compactionRetries: z.number().step(1).min(0),
  maxConsecutiveFailures: z.number().step(1).min(0),
  minSummaryTokens: z.number().step(1).min(1),
  maxSummaryOmissions: z.number().step(1).min(0),
  summaryToolResultLimits: z.object({
    thresholdChars: z.number().step(1).min(1),
    headChars: z.number().step(1).min(0),
    tailChars: z.number().step(1).min(0),
  }),
  maxPressureFailures: z.number().step(1).min(1),
  maxOverflowRetries: z.number().step(1).min(0),
  summaryMaxRatio: z.number(),
}

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  ...policySchemas,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * recent-dialogue budgets, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
/**
 * Standing guidance about checkpoints, independent of this engine's own
 * configuration: a summary indexes the conversation, so anything it points at
 * still has to be read before it is relied on.
 */
const CHECKPOINT_REFERENCE_TEXT =
  'A checkpoint or summary is a lossy index, not the record. When one names a file, a line, or a session event '
  + 'that governs the current question, read it before answering; if it cannot be read, say so rather than '
  + 'reconstructing it from the summary.'

/**
 * The compaction engine this preset runs: it measures a conversation against
 * the configured ratios and, when it crosses the threshold, replaces the older
 * span with a checkpoint summary the model reads as an index.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    ...policySchemas,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    checkpointReadback: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly warnedPolicyThresholdTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly waiting = new WaitingCompactions()
  private readonly summaryFailures = new Map<string, { count: number; errorClass: string }>()
  /** Consecutive failed step-boundary compactions per agent, counted for one routed provider/model. */
  private readonly pressureFailures = new WeakMap<Agent, { target: string; count: number }>()
  /** Registered at construction; `summarize()` awaits it, so no read precedes readiness. */
  private readonly answeredRoute: Promise<ProjectionHandle<AnsweredRoute>>
  private answeredRouteHandle: ProjectionHandle<AnsweredRoute> | undefined

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    // Optional sibling: a deployment without the prompt registry still compacts.
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      ctx.effect(() => systemPrompt.section({
        name: 'compaction:checkpoint-reference',
        order: systemPrompt.getSectionOrder('CHECKPOINT_REFERENCE'),
        text: CHECKPOINT_REFERENCE_TEXT,
      }), 'compaction-basic: checkpoint reference guidance')
    }
    this.answeredRoute = this.ctx.sessionProjections.register(answeredRouteProjectionDefinition)
      .then((handle) => {
        this.answeredRouteHandle = handle
        return handle
      })
    this._registerUpstreamOutputCapHint()
    this._registerWaitingCompaction()
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /**
   * Supply authoritative upstream prompt measurements to `LlmRuntime`
   * output-cap fitting so uncompressed local history does not collapse
   * `maxTokens` on an upstream-managed route.
   */
  private _registerUpstreamOutputCapHint(): void {
    this.ctx.on('llm/input-tokens', (options) => {
      if (options.purpose !== undefined
        || !isAgentLoopRequest(options)
        || options.sessionId === undefined
        || options.measuredInputTokens !== undefined) {
        return undefined
      }
      const session = this.ctx.get('sessions')?.get(options.sessionId)
      if (session === undefined) return undefined
      if (!this.ctx.tokenMeter.upstreamCompaction(session, {
        provider: options.provider,
        model: options.model,
      }).active) {
        return undefined
      }
      return this.measuredUpstreamInputTokens(session)
    })
  }

  /**
   * Resolve the authoritative prompt token count for an upstream-managed
   * session: the usage-anchored measurement total first, falling back to
   * `contextPressure`'s projected tokens when a header change dropped the
   * measurement anchor.
   * @param session - live session whose upstream prompt measurement is read.
   * @returns a positive finite token count, or `undefined` when none is recorded.
   */
  private measuredUpstreamInputTokens(session: Session): number | undefined {
    const measurement = this.ctx.tokenMeter.measure(session)
    if (measurement.baseline.kind === 'usage'
      && Number.isFinite(measurement.totalTokens)
      && measurement.totalTokens > 0) {
      return measurement.totalTokens
    }
    const snapshot = this.ctx.sessionProjections.getProjections(session, ['contextPressure'])
    if ('error' in snapshot) return undefined
    const projected = snapshot.values.contextPressure?.projectedTokens
    return typeof projected === 'number' && Number.isFinite(projected) && projected > 0
      ? projected
      : undefined
  }

  /** Fail plugin activation when the answered-route projection cannot register. */
  protected async [Service.init](): Promise<void> {
    await this.answeredRoute
  }

  /**
   * Serve manual requests that wait for a running turn. These listeners are
   * independent of `auto`: they run only what a person asked for. The
   * step-boundary listener is registered before the automatic pressure
   * listener, so a waiting request compacts first and pressure is measured
   * on its result.
   */
  private _registerWaitingCompaction(): void {
    const { ctx } = this
    ctx.effect(() => () => { this.waiting.cancelAll() }, 'compaction-basic: waiting manual requests')

    ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
      const request = this.waiting.peek(agent)
      if (request !== undefined && !signal.aborted
        && (request.whileBusy === 'next-step' || request.turnEnded)) {
        // Settles the request and never rejects, so the chain always continues.
        await this.waiting.serve(agent, waiting => this.compactAtStep(waiting, signal))
      }
      return next()
    })

    ctx.on('session/event', (session, event) => {
      switch (event.type) {
        case 'turn/start':
          this.waiting.turnStarted(session)
          return
        case 'step/start':
          this.waiting.stepStarted(session)
          return
        case 'turn/end':
          this.waiting.turnEnded(session, event.data.reason.kind === 'aborted')
          return
        // Other events do not move a waiting request's boundary.
        default:
      }
    })

    // A turn that ends without a later step boundary reaches here; the
    // listener starts the idle task synchronously, before a queued prompt
    // can open the next turn.
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      void this.waiting.serve(agent, waiting => this.compactIdle(agent, waiting.signal, waiting.sourceCommandId))
    })
  }

  /**
   * Register automatic between-step pressure, model-switch pressure, and
   * request-overflow recovery. Pressure and overflow dispatch through
   * `compactIfNeeded` (kept dynamically dispatched so subclass overrides are
   * honored at event time); a model switch prices the step's selected route
   * at pre-step, before the claimed input is committed to the step.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal, modelSelection },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        // The step's route is fixed here, and the claimed input is still
        // recoverable: a failure returns it to the queue instead of losing it
        // behind `step/start`. The previous route summarizes the history.
        try {
          const result = await this.compactForModelSwitch(agent, switched, signal)
          if (result !== null) logResult(result, 'model switch')
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          throw new LlmError(
            `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context compaction failed: ${message}. `
            + 'The previous request model is preserved; retry or select a model with a larger context window.',
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: error },
          )
        }
        return next()
      }
      // The live switch gates only this pressure path: overflow recovery is
      // the last defense against a request the provider already refused, and
      // a user who turned automatic compaction off did not ask to lose it.
      if (ctx.get('compactionPolicy')?.isEnabled() !== false) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-finish', async (
      { agent, reason, signal },
      next,
    ) => {
      // LlmRuntime lowers a request's output cap to the room its input leaves and reports that cap
      // on a reply cut there; the reply is sent again.
      const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflowed = (reason.kind === 'error' || reason.kind === 'aborted')
        && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
      if ((!cut && !overflowed) || signal.aborted) return next()
      const target = pressureTarget(agent)
      if (target === undefined) return next()
      if (cut && !overflowed && this.ctx.tokenMeter.upstreamCompaction(agent.session, target).active) {
        return next()
      }
      this.overflowAgents.set(agent.session, agent)
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      // Resolves whether the compaction replaced the surface the retry is built from.
      const recover = async (): Promise<boolean> => {
        const generation = agent.session.surface.replaceGeneration
        let result: CompactionResult | null
        try {
          result = await this.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (recoveryError: unknown) {
          const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
          // A model-free prune can land before later summary work fails. That
          // durable reduction is sufficient retry proof; do not discard it just
          // because the optional second phase threw. Cancellation still wins.
          if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
            ctx.logger.warn(
              `context-overflow compaction failed after durable surface progress: ${message}; `
              + 'retrying from the replacement surface',
            )
            return true
          }
          const unrecovered = cut ? 'sending the request again unchanged' : 'preserving the original request error'
          ctx.logger.warn(
            `context-overflow compaction failed: ${message}; ${signal.aborted
              ? 'cancellation prevents retry'
              : unrecovered}`,
          )
          return false
        }
        if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return false
        if (result !== null) logResult(result, 'context overflow recovery')
        return true
      }

      if (cut) {
        if (selectCompactableRange(agent.session, this.ctx.tokenMeter.measure(agent.session), 0, false) === null) {
          return next()
        }
        // A reply cut at a lowered output cap is sent again once, whether or not the compaction succeeds.
        this.overflowRetries.set(agent, retries + 1)
        return { kind: 'retry', beforeResend: async () => { await recover() } }
      }
      if (!await recover()) return next()
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Plan the optional prune pass without touching the session. A pruner
   * without the preview entry returns undefined; the caller then summarizes
   * first and runs the legacy prune after the commit, accepting one extra
   * summary when pruning alone would have cleared pressure.
   * @param agent - agent whose session is previewed.
   * @param prune - the resolved optional pruner service.
   * @returns the read-only plan, or undefined for an older pruner.
   */
  private previewToolResultPruning(agent: Agent, prune: ToolResultPruner): PrunePreview | undefined {
    const previewer = (prune as {
      previewSessionPrune?: (session: Session) => PrunePreview
    }).previewSessionPrune
    return typeof previewer === 'function' ? previewer.call(prune, agent.session) : undefined
  }

  /**
   * Apply a preview only after the summary transaction commits. A failure here
   * leaves the committed summary in place and is reported without rewriting it.
   * @param agent - agent whose session is pruned.
   * @param prune - the resolved optional pruner service.
   * @param preview - plan produced before summarization.
   */
  private async applyToolResultPreview(
    agent: Agent,
    prune: ToolResultPruner,
    preview: PrunePreview,
  ): Promise<void> {
    if (preview.entries.length === 0) return
    const apply = (prune as {
      applyPrunePreview?: (session: Session, plan: PrunePreview) => Promise<unknown>
    }).applyPrunePreview
    if (typeof apply !== 'function') return
    try {
      await apply.call(prune, agent.session, preview)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'compaction: summary committed but tool-result preview apply failed: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Price a surface as if the preview had landed, without appending anything.
   * @param measurement - live measurement to adjust.
   * @param preview - read-only prune plan.
   * @returns the virtual measurement and its replacement messages/prices.
   */
  private previewMeasurement(
    measurement: TokenMeasurement,
    preview: PrunePreview,
  ): {
    measurement: TokenMeasurement
    messages: ReadonlyMap<SessionSeq, Message>
    tokens: ReadonlyMap<SessionSeq, { tokens: number; heuristicTokens: number }>
    savings: number
  } {
    const bySeq = new Map(preview.entries.map(entry => [entry.originalSeq, entry]))
    let savings = 0
    const messages = new Map<SessionSeq, Message>()
    const tokens = new Map<SessionSeq, { tokens: number; heuristicTokens: number }>()
    const nodes = measurement.nodes.map((node) => {
      const entry = bySeq.get(node.seq)
      if (entry === undefined) return node
      const delta = entry.projectedTokensAfter - entry.tokensBefore
      savings += -delta
      messages.set(node.seq, entry.message)
      const priced = {
        tokens: Math.max(0, node.tokens + delta),
        heuristicTokens: Math.max(0, node.heuristicTokens + delta),
      }
      tokens.set(node.seq, priced)
      return { ...node, ...priced }
    })
    return {
      measurement: {
        ...measurement,
        nodes,
        surfaceTokens: Math.max(0, measurement.surfaceTokens - savings),
        totalTokens: Math.max(0, measurement.totalTokens - savings),
      },
      messages,
      tokens,
      savings,
    }
  }

  /**
   * Occupancy after a virtual preview, anchored the same way as the live path.
   * @param session - session whose projection is read.
   * @param measurement - live or virtual measurement.
   * @param savings - preview token savings.
   * @returns projected occupancy after the preview.
   */
  private previewOccupancy(session: Session, measurement: TokenMeasurement, savings: number): number {
    if (measurement.baseline.kind !== 'usage') return measurement.totalTokens
    return Math.max(0, this.occupancyTokens(session, measurement) - savings)
  }

  /**
   * Tools the summary request may carry for its route. A route different from
   * the durable header omits the header's tool schemas instead of replaying a
   * schema the new provider may reject.
   * @param agent - agent owning the durable header.
   * @param target - summary route.
   * @returns header tools for a matching route, null to omit, undefined to inherit.
   */
  private summaryTools(
    agent: Agent,
    target: { readonly provider: string; readonly model: string },
  ): readonly ToolSchema[] | null | undefined {
    const header = agent.session.requestHeader()
    if (header === undefined) return undefined
    return header.config.provider === target.provider && header.config.model === target.model
      ? undefined
      : null
  }

  /**
   * Land the optional model-free prune pass, preferring the recovery-aware
   * entry that leaves each replacement addressable. An older pruner that lacks
   * the async entry keeps its synchronous behavior; a missing pruner is a
   * no-op.
   * @param agent - agent whose session is pruned.
   * @param prune - the resolved optional pruner service.
   */
  private async applyToolResultPruning(
    agent: Agent,
    prune: ToolResultPruner,
  ): Promise<void> {
    const recovery = (prune as { pruneSessionWithRecovery?: (session: Session) => Promise<unknown> })
      .pruneSessionWithRecovery
    if (typeof recovery === 'function') {
      await recovery.call(prune, agent.session)
      return
    }
    prune.pruneSession(agent.session)
  }

  /** Whether `route` itself has already refused compaction on `session`. */
  private isRouteRefused(session: Session, route: SummaryRoute): boolean {
    const status = this.ctx.tokenMeter.upstreamCompaction(session, route)
    return status.active && status.reason === 'refused' && status.scope === 'route'
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Without a configured summary target the call goes to the route recorded
   * on the latest assistant message, then the latest request header, then the
   * agent options. When that route fails for a reason other than the request's
   * input or cancellation, the call is repeated once on the model currently
   * selected for the next request, under that model's policy.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies the session history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent, (await this.answeredRoute).stateOf(agent.session))
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    const selected = selectedRoute(agent)
    if (target !== undefined && selected !== undefined
      && config.summarizationProvider.length === 0
      && routesDiffer(target, selected)
      && this.isRouteRefused(agent.session, target)
      && !this.isRouteRefused(agent.session, selected)) {
      this.ctx.logger.info(
        `compaction summary: skipping refused route ${target.provider}/${target.model}; `
        + `summarizing directly on selected model ${selected.provider}/${selected.model}`,
      )
      return summarizeWithLlm(this.ctx, resolveTargetPolicy(this.config, selected), input, agent, selected, signal)
    }
    try {
      return await summarizeWithLlm(this.ctx, config, input, agent, target, signal)
    } catch (error: unknown) {
      if (signal?.aborted === true || target === undefined
        || config.summarizationProvider.length > 0 || isSummaryInputFailure(error)) throw error
      if (selected === undefined || !routesDiffer(target, selected)) throw error
      if (isUpstreamCompactionRefusal(error)) {
        if (selected.provider === target.provider || this.isRouteRefused(agent.session, selected)) {
          throw error
        }
      }
      this.ctx.logger.warn(
        `compaction summary on ${target.provider}/${target.model} failed: ${errorChain(error)}; `
        + `retrying on the selected model ${selected.provider}/${selected.model}`,
      )
      return summarizeWithLlm(this.ctx, resolveTargetPolicy(this.config, selected), input, agent, selected, signal)
    }
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold so it can force one useful balanced
   * reduction. Either way the answered history becomes one checkpoint. Pressure
   * leaves tool results no assistant message has followed after the checkpoint;
   * overflow recovery replaces them too.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    if (agent.session.requestHeader() === undefined || routedTarget(agent.session) === undefined) return null
    const scan = scanCompactionSession(agent.session)
    const target = scan.pending ?? scan.durable
    if (target === undefined) return null
    const policy = resolveTargetPolicy(this.config, target)
    const upstream = this.ctx.tokenMeter.upstreamCompaction(agent.session, target)
    const breakerKey = `${String(agent.session.id)}:${target.provider}/${target.model}`
    switch (trigger) {
      case 'context-overflow':
        break
      case 'pressure':
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
    if (trigger === 'pressure') {
      if (upstream.active) {
        this.ctx.logger.info(
          'compaction (pressure): skipping %s/%s; upstream-managed compaction is active (%s, %s)',
          target.provider, target.model, upstream.reason, upstream.scope,
        )
        return null
      }
      let breaker = this.summaryFailures.get(breakerKey)
      if (breaker === undefined) {
        breaker = scan.latestRoute?.provider === target.provider
          && scan.latestRoute.model === target.model
          ? scan.seededFailure
          : undefined
        if (breaker !== undefined) this.summaryFailures.set(breakerKey, breaker)
      }
      if (policy.maxConsecutiveFailures > 0 && breaker !== undefined
        && breaker.count >= policy.maxConsecutiveFailures) {
        this.ctx.logger.info(
          'compaction (pressure): circuit open for %s after %d consecutive %s failures; skipping',
          breakerKey, breaker.count, breaker.errorClass,
        )
        return null
      }
    }

    // Pruning is optional so compaction-basic remains independently composable.
    // Overflow always qualifies; pressure first resolves the routed model's
    // capacity and checks its target-specific threshold.
    const meter = this.ctx.tokenMeter
    const prune = this.ctx.get('toolResultPruner')

    if (trigger === 'context-overflow') {
      if (upstream.active && upstream.reason === 'refused' && upstream.scope === 'route') {
        this.ctx.logger.info(
          'compaction (context-overflow): skipping %s/%s; route already refused compaction',
          target.provider, target.model,
        )
        return null
      }
      let measurement = meter.measure(agent.session, agent.session.requestHeader())
      let preview: PrunePreview | undefined
      let previewData: ReturnType<BasicCompactionEngine['previewMeasurement']> | undefined
      let legacyPrune = false
      if (prune !== undefined) {
        preview = this.previewToolResultPruning(agent, prune)
        if (preview !== undefined) {
          previewData = this.previewMeasurement(measurement, preview)
          measurement = previewData.measurement
        } else {
          legacyPrune = true
        }
      }
      const range = selectCompactableRange(agent.session, measurement, 0, false)
      if (range === null) {
        if (!upstream.active) {
          if (preview !== undefined && prune !== undefined) await this.applyToolResultPreview(agent, prune, preview)
          else if (legacyPrune && prune !== undefined) await this.applyToolResultPruning(agent, prune)
        }
        return null
      }
      const tools = this.summaryToolsForAgent(agent)
      // Forced overflow recovery uses its retry budget, not the step-pressure
      // summary-size guard, to decide whether another attempt is useful.
      const result = await this.compactPressureRegion(range.start, range.end, agent, signal,
        Number.POSITIVE_INFINITY,
        previewData === undefined ? undefined : { messages: previewData.messages, tokens: previewData.tokens },
        tools)
      this.summaryFailures.delete(breakerKey)
      if (preview !== undefined && prune !== undefined) await this.applyToolResultPreview(agent, prune, preview)
      else if (legacyPrune && prune !== undefined) await this.applyToolResultPruning(agent, prune)
      return result
    }

    let measurement = meter.measure(agent.session, agent.session.requestHeader())

    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (info.context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = this.pressureSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokens(agent, target, info.defaultMaxTokens),
      targetKey,
    )
    const prefix = this.fixedPrefixTokens(agent.session)
    if (prefix !== undefined && prefix.total >= spec.thresholdTokens) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: ${targetKey} fixed prefix (system ${prefix.system} + tools ${prefix.tools} `
        + `= ${prefix.total} estimated tokens) is already at or above the pressure threshold `
        + `${spec.thresholdTokens}; compaction cannot reduce it. Configure a larger model window, `
        + 'a smaller tool catalog, or turn automatic compaction off',
      )
    }
    let occupancy = this.occupancyTokens(agent.session, measurement)
    if (occupancy < spec.thresholdTokens) return null

    // Preview the model-free pass before choosing a range. The preview is
    // read-only: it becomes a virtual measurement for the trigger/retention
    // decisions and is applied only after a summary commits.
    let preview: PrunePreview | undefined
    let previewData: ReturnType<BasicCompactionEngine['previewMeasurement']> | undefined
    let legacyPrune = false
    if (prune !== undefined) {
      preview = this.previewToolResultPruning(agent, prune)
      if (preview !== undefined) {
        previewData = this.previewMeasurement(measurement, preview)
        measurement = previewData.measurement
        occupancy = this.previewOccupancy(agent.session, measurement, previewData.savings)
      } else {
        legacyPrune = true
      }
    }
    if (occupancy < spec.thresholdTokens) {
      if (preview !== undefined && prune !== undefined) await this.applyToolResultPreview(agent, prune, preview)
      return null
    }
    const recordedPressure = this.pressureFailures.get(agent)
    const pressureCount = recordedPressure?.target === targetKey ? recordedPressure.count : 0
    if (pressureCount >= policy.maxPressureFailures) {
      if (preview !== undefined && prune !== undefined) await this.applyToolResultPreview(agent, prune, preview)
      else if (legacyPrune && prune !== undefined) await this.applyToolResultPruning(agent, prune)
      return null
    }

    // A single pressure attempt can continue below the threshold only if the
    // surface outside the retained tail can cover the gap at all; the 40-token
    // case has a 44-token compactable surface against a 79-token gap, so no
    // summary request can help. The check prices the whole compactable surface,
    // not just the first selected range, because later attempts can consume an
    // earlier attempt's checkpoint and retained turn.
    const needed = occupancy - spec.thresholdTokens
    const reclaimable = Math.max(0, measurement.surfaceTokens - spec.retainTokens)
    if (reclaimable < needed) {
      this.ctx.logger.info(
        'compaction (pressure): skipping; the compactable surface (~%d route tokens) is below '
        + 'the %d-token pressure gap, so the summary cannot restore the threshold',
        reclaimable, needed,
      )
      if (preview !== undefined && prune !== undefined) await this.applyToolResultPreview(agent, prune, preview)
      return null
    }

    const summaryTools = this.summaryToolsForAgent(agent)
    let previewApplied = false
    let result: CompactionResult | null = null
    let stoppedForFloor = false
    let stoppedForCheckpoint = false
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = spec.retainTail
        ? selectCompactableRangeAtTurnBoundary(agent.session, measurement, spec.retainTokens, scan.boundaries)
        : selectCompactableRange(agent.session, measurement, spec.retainTokens, true)
      if (range === null) {
        this.ctx.logger.info(
          'compaction (pressure): no selectable span remains that keeps a complete user turn '
          + 'or a balanced step group; skipping',
        )
        if (!previewApplied && preview !== undefined && prune !== undefined) {
          await this.applyToolResultPreview(agent, prune, preview)
        } else if (!previewApplied && legacyPrune && prune !== undefined) {
          await this.applyToolResultPruning(agent, prune)
        }
        if (result !== null && !spec.retainTail && occupancy >= spec.thresholdTokens) break
        return result
      }
      if (await this.isOnlyCheckpointRange(agent.session, range)) {
        this.ctx.logger.info(
          'compaction (pressure): skipping; the selected span is only the previous checkpoint, '
          + 'so another summary would be a summary of a summary',
        )
        stoppedForCheckpoint = true
        break
      }
      const rangeTokens = this.rangeTokenPrice(measurement, range)
      // The selected span must be able to pay for the smallest replacement the
      // shrink guard would accept: the framing floor, under the configured
      // share of the span. Anything smaller can only spend a request to fail.
      const summaryFloor = minimumSummaryTokens(meter, this.config.checkpointReadback)
      if (Math.floor(rangeTokens * spec.summaryMaxRatio) < summaryFloor) {
        this.ctx.logger.info(
          'compaction (pressure): skipping; selected span is ~%d route tokens, below the '
          + '%d-token replacement ceiling at summaryMaxRatio %s',
          rangeTokens, summaryFloor, String(spec.summaryMaxRatio),
        )
        if (result === null) {
          if (preview !== undefined && prune !== undefined) {
            await this.applyToolResultPreview(agent, prune, preview)
          } else if (legacyPrune && prune !== undefined) {
            await this.applyToolResultPruning(agent, prune)
          }
          return null
        }
        stoppedForFloor = true
        break
      }
      this.ctx.logger.info(
        'compaction (pressure): route=%s/%s occupancy=%d threshold=%d fixedPrefix=%s '
        + 'reclaimable=%d needed=%d retain=%d',
        target.provider, target.model, occupancy, spec.thresholdTokens,
        prefix === undefined ? 'unknown' : String(prefix.total), reclaimable, needed, spec.retainTokens,
      )
      const started = performance.now()
      try {
        const committed = await this.compactPressureRegion(range.start, range.end, agent, signal,
          spec.summaryMaxRatio,
          previewData === undefined ? undefined : { messages: previewData.messages, tokens: previewData.tokens },
          summaryTools,
          spec.thresholdTokens - (measurement.totalTokens - rangeTokens))
        result = committed
      } catch (error: unknown) {
        if (isUpstreamCompactionRefusal(error)) {
          this.ctx.logger.info(
            'compaction (pressure): upstream service manages compaction for %s/%s; deferring automatic compaction',
            target.provider, target.model,
          )
          return result
        }
        const errorClass = error instanceof SummaryRejectedError
          ? 'review-rejected'
          : classifyCompactionError(error)
        if (!signal.aborted && !(error instanceof SummaryRejectedError) && errorClass !== 'config') {
          const previous = this.summaryFailures.get(breakerKey)
          this.summaryFailures.set(breakerKey, { count: (previous?.count ?? 0) + 1, errorClass })
        }
        if (!(error instanceof TargetPressureConfigError) && !signal.aborted) {
          const tooLarge = isSummarySizeFailure(error)
          const count = tooLarge ? policy.maxPressureFailures : pressureCount + 1
          this.pressureFailures.set(agent, { target: targetKey, count })
          if (count >= policy.maxPressureFailures) {
            this.ctx.logger.warn(
              `step compaction is paused ${tooLarge
                ? 'because the summary request does not fit the context window'
                : `after ${count} consecutive failures`} `
              + 'until a compaction succeeds or the model changes',
            )
          }
        }
        this.ctx.logger.info(
          'compaction (pressure): failed after %dms (%s, %d consecutive): %s',
          Math.round(performance.now() - started), errorClass,
          this.summaryFailures.get(breakerKey)?.count ?? 0,
          error instanceof Error ? error.message : String(error),
        )
        throw error
      }
      this.summaryFailures.delete(breakerKey)
      if (!previewApplied && preview !== undefined && prune !== undefined) {
        await this.applyToolResultPreview(agent, prune, preview)
        previewApplied = true
      } else if (!previewApplied && legacyPrune && prune !== undefined) {
        await this.applyToolResultPruning(agent, prune)
        previewApplied = true
      }
      const committed = result
      const [summaryEvent] = await agent.session.readEvents(
        SessionLogOffset(committed.summarySeq),
        SessionLogOffset(committed.summarySeq + 1),
      )
      const usage = summaryEvent?.type === 'compaction/summary' ? summaryEvent.data.usage : undefined
      this.ctx.logger.info(
        'compaction (pressure): committed %d shadowed nodes (~%d tokens) in %dms; route=%s/%s usage=%s',
        committed.shadowedSeqs.length, committed.shadowedTokenCount,
        Math.round(performance.now() - started), target.provider, target.model,
        usage === undefined ? 'none' : JSON.stringify(usage),
      )
      measurement = meter.measure(agent.session, agent.session.requestHeader())
      occupancy = this.occupancyTokens(agent.session, measurement)
      if (occupancy < spec.thresholdTokens) return result
    }

    if (!previewApplied && preview !== undefined && prune !== undefined) {
      await this.applyToolResultPreview(agent, prune, preview)
      previewApplied = true
    } else if (!previewApplied && legacyPrune && prune !== undefined) {
      await this.applyToolResultPruning(agent, prune)
      previewApplied = true
    }
    if (stoppedForCheckpoint && (spec.retainTail || result === null)) return result
    if (stoppedForFloor && result !== null) {
      this.ctx.logger.info(
        'compaction (pressure): threshold not reached (%d >= %d) but only a sub-envelope '
        + 'span remains; keeping the committed checkpoint and the retained turn',
        occupancy, spec.thresholdTokens,
      )
      return result
    }
    throw /* plain-error: automatic compaction retry exhaustion caught by pre-step and request-error listeners */ new Error(
      !spec.retainTail
        ? `compaction still above threshold (${occupancy} estimated tokens >= threshold ${spec.thresholdTokens})`
        : `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
          + `(${occupancy} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * The occupancy numerator: whenever the measurement anchors on provider
   * usage, the exact value the context meter divides — `contextPressure`'s
   * published `projectedTokens`, read off the same wire object the browser
   * reads, not derived a second time from anything else.
   *
   * No arithmetic relation to `totalTokens` is claimed or relied on. The two
   * price the anchored call's own output differently — the meter with the
   * provider's `outputTokens`, the projection with the fixed heuristic applied
   * to the recorded stream — so their difference varies with the response and
   * can fall either way. The guarantee is the shared source, not a formula.
   *
   * Any other baseline means no provider figure is anchoring the measurement.
   * The projection is the weaker reading there: it prices everything after its
   * last sample with the route-independent heuristic, so it cannot see a routed
   * adapter's declared image pricing for history the provider has not billed.
   * `totalTokens` prices the whole surface under the route instead, and its
   * estimated baseline charges the anchored output only the heuristic price,
   * not the provider's — so it is both the figure that sees such pressure and
   * the one closer to the next request there.
   *
   * The same image blind spot survives inside the usage branch, on a smaller
   * scale: images admitted after the last sample ride the projection's fixed
   * heuristic until a request bills them.
   *
   * @param session - session whose published occupancy is read.
   * @param measurement - the same call's meter measurement, and the numerator whenever it does not anchor on usage.
   * @returns non-negative request-pressure tokens for the next request.
   */
  private occupancyTokens(session: Session, measurement: TokenMeasurement): number {
    if (measurement.baseline.kind !== 'usage') return measurement.totalTokens
    const snapshot = this.ctx.sessionProjections.getProjections(session, ['contextPressure'])
    if ('error' in snapshot) throw snapshot.error
    const pressure = snapshot.values.contextPressure
    /* v8 ignore next -- a usage-anchored meter implies a folded usage sample, so the projected figure is present here */
    return pressure?.projectedTokens ?? measurement.totalTokens
  }

  /**
   * Route-priced total of the selected surface span.
   * @param measurement - current priced surface.
   * @param range - selected inclusive positional span.
   * @returns summed route tokens of the span, or zero when it is not found.
   */
  private rangeTokenPrice(
    measurement: TokenMeasurement,
    range: { readonly start: SessionSeq; readonly end: SessionSeq },
  ): number {
    const nodes = measurement.nodes
    const start = nodes.findIndex(node => node.seq === range.start)
    const end = nodes.findIndex(node => node.seq === range.end)
    if (start < 0 || end < start) return 0
    return nodes.slice(start, end + 1).reduce((total, node) => total + node.tokens, 0)
  }

  /**
   * Clear every in-process breaker entry for one Session. Manual success is
   * authoritative input to the live process, not just for its current route.
   * @param session - Session whose route entries are removed.
   */
  private clearSessionSummaryFailures(session: Session): void {
    const prefix = `${String(session.id)}:`
    for (const key of [...this.summaryFailures.keys()]) {
      if (key.startsWith(prefix)) this.summaryFailures.delete(key)
    }
  }

  /**
   * Whether every node in the selected span is a prior compaction checkpoint;
   * summarizing such a span again would replace a summary with a summary.
   * @param session - session owning the surface.
   * @param range - selected inclusive positional span.
   * @returns true when the whole span is checkpoint user messages.
   */
  private async isOnlyCheckpointRange(
    session: Session,
    range: { readonly start: SessionSeq; readonly end: SessionSeq },
  ): Promise<boolean> {
    const surface = session.surface.nodes
    const start = surface.indexOf(range.start)
    const end = surface.indexOf(range.end)
    if (start < 0 || end < start) return false
    const seqs = surface.slice(start, end + 1)
    let minSeq = seqs[0]
    let maxSeq = seqs[0]
    if (minSeq === undefined || maxSeq === undefined) return false
    for (const seq of seqs) {
      if (seq < minSeq) minSeq = seq
      if (seq > maxSeq) maxSeq = seq
    }
    const events = await session.readEvents(SessionLogOffset(minSeq), SessionLogOffset(maxSeq + 1))
    const bySeq = new Map(events.map(event => [event.seq, event]))
    for (const seq of seqs) {
      const event = bySeq.get(seq)
      if (event?.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) return false
    }
    return true
  }

  /**
   * Price the system prompt and tool catalog that no surface compaction can
   * reduce. The breakdown is heuristic and may be absent when no projection
   * registry is mounted; absence leaves the precheck off rather than treating
   * an unknown prefix as zero.
   * @param session - session whose latest request envelope is measured.
   * @returns the system and tools prices, or undefined without a breakdown.
   */
  private fixedPrefixTokens(
    session: Session,
  ): { readonly system: number; readonly tools: number; readonly total: number } | undefined {
    // A session without a request tool catalog or a surface system prompt has
    // no fixed prefix. Avoid folding the breakdown projection for that common
    // case; the zero result is compared exactly like a materialized zero.
    const tools = session.requestHeader()?.tools
    const hasTools = tools !== undefined && tools.length > 0
    if (!hasTools && !this.ctx.tokenMeter.hasSystemMessage(session)) {
      return { system: 0, tools: 0, total: 0 }
    }
    const snapshot = this.ctx.sessionProjections.getProjections(session, ['contextBreakdown'])
    if ('error' in snapshot) throw snapshot.error
    const breakdown = snapshot.values.contextBreakdown
    if (breakdown === undefined) return undefined
    return {
      system: breakdown.systemTokens,
      tools: breakdown.toolsTokens,
      total: breakdown.systemTokens + breakdown.toolsTokens,
    }
  }

  /**
   * Scale the routed policy into token budgets, letting a mounted
   * `compactionPolicy` replace the configured `thresholdRatio` — including a
   * `modelPolicies` override of it, which one live user setting outranks. The
   * rest of that per-model override, retention and headroom included, still
   * applies, so the replaced ratio sets only the window-fraction term of the
   * trigger `floor(min(W × ratio, W − O − headroomTokens))`. A ratio outside
   * `(0, 1]`, or one whose trigger would not clear the retained tail, warns
   * once per routed target and keeps the configured value.
   * @param policy - merged policy for the exact routed target.
   * @param contextWindow - adapter-owned capacity for that target.
   * @param reservedCompletionTokens - output tokens one routed request reserves.
   * @param targetKey - `provider/model` route used as the warning key.
   * @returns this step's concrete pressure and retention budget.
   */
  private pressureSpec(
    policy: ResolvedTargetPolicy,
    contextWindow: number,
    reservedCompletionTokens: number,
    targetKey: string,
  ): ResolvedCompactSpec {
    const live = this.ctx.get('compactionPolicy')
    if (live === undefined) return resolveCompactSpec(policy, contextWindow, reservedCompletionTokens)
    const ratio = live.thresholdRatio()
    const trigger = Math.floor(Math.min(
      contextWindow * ratio,
      contextWindow - policy.headroomTokens,
    ))
    const retain = policy.retainTail
      ? (policy.retainTokens ?? Math.floor(Math.max(0, contextWindow - reservedCompletionTokens) * policy.retainRatio))
      : 0
    if (ratio > 0 && ratio <= 1 && retain < trigger) {
      try {
        return resolveCompactSpec({ ...policy, thresholdRatio: ratio }, contextWindow, reservedCompletionTokens)
      } catch (error) {
        if (!(error instanceof TargetPressureConfigError)) throw error
      }
    }
    const spec = resolveCompactSpec(policy, contextWindow, reservedCompletionTokens)
    if (!this.warnedPolicyThresholdTargets.has(targetKey)) {
      this.warnedPolicyThresholdTargets.add(targetKey)
      this.ctx.logger.warn(
        `compaction policy threshold ratio ${ratio} is unusable for ${targetKey} `
        + `(retained tail ${spec.retainTokens} of context window ${contextWindow}); `
        + `keeping the configured ratio ${spec.thresholdRatio}`,
      )
    }
    return spec
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  /**
   * Tools for a summary request: resolved against the exact route `summarize()`
   * uses (explicit summarizer, else the route that last answered, then a
   * pending selection, then the latest header, then AgentOptions).
   * @param agent - agent owning the session.
   * @returns header tools for a matching route, null to omit, undefined to inherit.
   */
  private summaryToolsForAgent(agent: Agent): readonly ToolSchema[] | null | undefined {
    const conversation = conversationTarget(agent, this.answeredRouteHandle?.stateOf(agent.session) ?? null)
    if (conversation === undefined) return undefined
    const policy = resolveTargetPolicy(this.config, conversation)
    let summaryTarget = policy.summarizationProvider.length === 0
      ? conversation
      : { provider: policy.summarizationProvider, model: policy.summarizationModel }
    if (policy.summarizationProvider.length === 0) {
      const selected = selectedRoute(agent)
      if (selected !== undefined
        && routesDiffer(conversation, selected)
        && this.isRouteRefused(agent.session, conversation)
        && !this.isRouteRefused(agent.session, selected)) {
        const selectedPolicy = resolveTargetPolicy(this.config, selected)
        summaryTarget = selectedPolicy.summarizationProvider.length === 0
          ? selected
          : { provider: selectedPolicy.summarizationProvider, model: selectedPolicy.summarizationModel }
      }
    }
    return this.summaryTools(agent, summaryTarget)
  }

  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const manualTools = this.summaryToolsForAgent(agent)
    return this.compactRange(
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        manual: false,
        summaryMaxRatio: this.config.summaryMaxRatio,
        checkpointReadback: this.config.checkpointReadback,
        ...this.routedBudgets(agent.session),
        ...manualTools === undefined ? {} : { tools: manualTools },
      },
      signal,
    )
  }

  /**
   * Run one pressure/overflow transaction with a read-only prune preview and
   * the summary tools chosen for its route. Preview application happens in the
   * caller only after this promise commits.
   * @param start - first selected surface seq.
   * @param end - last selected surface seq.
   * @param agent - agent whose session is compacted.
   * @param signal - cancellation signal.
   * @param summaryMaxRatio - shrink-guard fraction.
   * @param preview - read-only pruned messages/prices.
   * @param tools - tools for the summary route, or null to omit.
   * @param checkpointLimitTokens - optional target limit for recent dialogue quoting.
   * @returns the committed compaction result.
   */
  private compactPressureRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal: AbortSignal,
    summaryMaxRatio: number,
    preview?: {
      readonly messages: ReadonlyMap<SessionSeq, Message>
      readonly tokens: ReadonlyMap<SessionSeq, { readonly tokens: number; readonly heuristicTokens: number }>
    },
    tools?: readonly ToolSchema[] | null,
    checkpointLimitTokens?: number,
  ): Promise<CompactionResult> {
    return this.compactRange(
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        manual: false,
        summaryMaxRatio,
        checkpointReadback: this.config.checkpointReadback,
        ...this.routedBudgets(agent.session),
        ...checkpointLimitTokens === undefined ? {} : { checkpointLimitTokens },
        ...preview === undefined ? {} : { preview },
        ...tools === undefined ? {} : { tools },
      },
      signal,
    )
  }

  /** Run one region transaction; a committed checkpoint ends a pause of step-boundary summaries. */
  private async compactRange(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    options: Parameters<typeof compactSurfaceRegion>[5],
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const result = await compactSurfaceRegion(
      this.regionDependencies(), agent.session, start, end, agent, options, signal,
    )
    this.pressureFailures.delete(agent)
    return result
  }

  /**
   * Price a proposed model-switch header and compact until the destination's
   * threshold is met. Unlike step pressure, failing to reach it is an error.
   * @param agent - agent whose history is measured and compacted.
   * @param header - previous header with the proposed destination config.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  private async compactForModelSwitch(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const source = agent.session.requestHeader()?.config
    const destination = header.config
    const sameProvider = source !== undefined && source.provider === destination.provider
    if (sameProvider) {
      const upstream = this.ctx.tokenMeter.upstreamCompaction(agent.session, destination)
      if (upstream.active) {
        this.ctx.logger.info(
          'compaction (model switch): skipping %s/%s -> %s/%s; upstream-managed compaction is active (%s, %s)',
          source.provider, source.model, destination.provider, destination.model,
          upstream.reason, upstream.scope,
        )
        return null
      }
    }
    const target = destination
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session, header)
    const prune = this.ctx.get('toolResultPruner')
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    assertNoActiveCompaction(agent.session, 'model-switch compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (info.context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = this.pressureSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokensForHeader(header, info.defaultMaxTokens),
      targetKey,
    )
    let occupancy = this.occupancyTokens(agent.session, measurement)
    if (occupancy < spec.thresholdTokens) return null

    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session, header)
      occupancy = this.occupancyTokens(agent.session, measurement)
    }
    if (occupancy < spec.thresholdTokens) return null

    let result: CompactionResult | null = null
    const summaryTools = this.summaryToolsForAgent(agent)
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens, true)
      if (range === null) {
        if (result !== null) break
        throw /* plain-error: internal model-switch failure cause wrapped into LlmError('MODEL_SWITCH_COMPACTION_FAILED') */ new Error(
          'no safe compaction range can reduce context below threshold '
          + `(${occupancy} estimated tokens >= threshold ${spec.thresholdTokens})`,
        )
      }
      // Model switching likewise terminates on its retry budget rather than
      // rejecting a summary before that budget has a chance to recover.
      try {
        result = await this.compactRange(
          range.start,
          range.end,
          agent,
          {
            owner: 'current-turn',
            stability: 'whole-surface',
            manual: false,
            summaryMaxRatio: Number.POSITIVE_INFINITY,
            checkpointReadback: this.config.checkpointReadback,
            quoteTokens: spec.quoteTokens,
            quoteBeforeSummary: spec.quoteBeforeSummary,
            includeFailedToolCalls: spec.includeFailedToolCalls,
            maxSummaryOmissions: spec.maxSummaryOmissions,
            toolResultLimits: spec.summaryToolResultLimits,
            ...(summaryTools === undefined ? {} : { tools: summaryTools }),
          },
          signal,
        )
      } catch (error: unknown) {
        if (sameProvider && isUpstreamCompactionRefusal(error)) {
          this.ctx.logger.info(
            'compaction (model switch): upstream service refused pre-switch compaction for %s/%s -> %s/%s; allowing switch',
            source.provider, source.model, destination.provider, destination.model,
          )
          return null
        }
        throw error
      }
      measurement = meter.measure(agent.session, header)
      occupancy = this.occupancyTokens(agent.session, measurement)
      if (occupancy < spec.thresholdTokens) return result
    }

    throw /* plain-error: internal model-switch retry exhaustion cause wrapped into LlmError('MODEL_SWITCH_COMPACTION_FAILED') */ new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${occupancy} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Force one useful compaction below the pressure threshold. An idle agent
   * compacts now as agent maintenance with a standalone bracket; a running
   * agent with `whileBusy` waits for the requested boundary. Either way the
   * call resolves only after the closed bracket is durably checkpointed.
   * Tool results no assistant message has followed stay after the checkpoint.
   * @param agent - agent whose history is compacted and whose next-turn admission an idle compaction reserves.
   * @param signal - cancellation scoped to this compaction request, including its wait.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @param whileBusy - timing for a running agent; omitted refuses it as `busy`.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
    whileBusy?: ManualCompactionWhileBusy,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    if (whileBusy === undefined || agent.status === 'idle') return this.compactIdle(agent, signal, sourceCommandId)
    return this.waiting.add(agent, whileBusy, signal, sourceCommandId)
  }

  /**
   * Run one manual compaction as idle-agent maintenance with a standalone bracket.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity.
   * @returns the committed result, or `null` when no safe useful range exists.
   * @throws {@link ManualCompactionError} `busy`, synchronously, when the agent is not idle.
   */
  private compactIdle(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId: CommandId | undefined,
  ): Promise<CompactionResult | null> {
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          return await this.compactManualRange(agent, null, sourceCommandId, operationSignal)
        } catch (error: unknown) {
          throw manualCancellation(error, agentSignal, operationSignal)
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /**
   * Run one waiting manual request at a step boundary of the open turn, with
   * a bracket that turn owns. Stop aborts the turn signal and cancels it.
   * @param request - the request being served.
   * @param turnSignal - the open turn's cancellation signal.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  private async compactAtStep(request: WaitingCompaction, turnSignal: AbortSignal): Promise<CompactionResult | null> {
    const operationSignal = AbortSignal.any([turnSignal, request.signal])
    try {
      return await this.compactManualRange(request.agent, 'current-turn', request.sourceCommandId, operationSignal)
    } catch (error: unknown) {
      throw manualCancellation(error, turnSignal, operationSignal)
    }
  }

  /**
   * Select every compactable node and replace it through one manual
   * transaction that is checkpointed before it settles.
   * @param agent - agent whose Session is compacted.
   * @param owner - `null` for a standalone bracket, `current-turn` for one the open turn owns.
   * @param sourceCommandId - initiating command identity.
   * @param signal - cancellation of this compaction.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  private async compactManualRange(
    agent: Agent,
    owner: 'current-turn' | null,
    sourceCommandId: CommandId | undefined,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const range = selectCompactableRange(
      agent.session,
      this.ctx.tokenMeter.measure(agent.session),
      0,
      true,
    )
    if (range === null) {
      assertNoActiveCompaction(agent.session, 'manual compaction')
      return null
    }
    const manualTools = this.summaryToolsForAgent(agent)
    const result = await this.compactRange(
      range.start,
      range.end,
      agent,
      {
        owner,
        stability: owner === null ? 'selected-span' : 'whole-surface',
        manual: true,
        summaryMaxRatio: this.config.summaryMaxRatio,
        checkpointReadback: this.config.checkpointReadback,
        ...this.routedBudgets(agent.session),
        ...sourceCommandId === undefined ? {} : { sourceCommandId },
        ...manualTools === undefined ? {} : { tools: manualTools },
        flush: async () => {
          await this.ctx.sessions.flush(agent.session)
        },
      },
      signal,
    )
    this.clearSessionSummaryFailures(agent.session)
    return result
  }

  /** Recent-dialogue settings and summary retry limits under the latest routed request's policy and context window. */
  private routedBudgets(session: Session): Pick<
    Parameters<typeof compactSurfaceRegion>[5],
    'quoteTokens' | 'quoteBeforeSummary' | 'includeFailedToolCalls' | 'maxSummaryOmissions' | 'toolResultLimits'
  > {
    const target = routedTarget(session)
    const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
    return {
      quoteTokens: resolveQuoteTokens(policy, session.requestContext()?.contextWindow),
      quoteBeforeSummary: policy.quoteBeforeSummary,
      includeFailedToolCalls: policy.includeFailedToolCalls,
      maxSummaryOmissions: policy.maxSummaryOmissions,
      toolResultLimits: policy.summaryToolResultLimits,
    }
  }

  /** Bind the effective token meter, dynamically dispatched summary hooks, and the review waterfall. */
  private regionDependencies(): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      fileText: ref => this.ctx.llm.fileRequestText(ref),
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      review: review => this.ctx.waterfall('compaction/summary-review', review, () => true),
      shorten: (content, limits) => this.ctx.get('toolResultPruner')?.pruneContent(content, limits) ?? null,
    }
  }
}

/**
 * Map a failed manual compaction to its reported error: cancellation by the
 * agent's own signal is `cancelled`, the request's own abort keeps its reason.
 * @param error - the failure.
 * @param agentSignal - the maintenance or turn signal the agent owns.
 * @param operationSignal - that signal combined with the request's own.
 * @returns the error to reject with.
 */
function manualCancellation(error: unknown, agentSignal: AbortSignal, operationSignal: AbortSignal): unknown {
  if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
    return new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: error })
  }
  return operationSignal.aborted ? operationSignal.reason : error
}

/**
 * Stable failure class for one grouped compaction attempt.
 * @param error - failure thrown by the transaction.
 * @returns a small class name for logs and the consecutive-failure ledger.
 */
export default BasicCompactionEngine
