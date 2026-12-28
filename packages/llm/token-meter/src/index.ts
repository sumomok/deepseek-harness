/**
 * Single replay-aware token-meter service for request and surface pressure.
 *
 * @module @deepseek-ai/dsh-token-meter
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import z from '@deepseek-ai/schemastery'
import type { LlmImageRequestPricing, LlmRuntime, Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  EpochHeader,
  Session,
  SessionEvent,
  SessionSeq as SessionSeqType,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import {
  isReplacementSurfaceEvent,
  isSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {
  ContextPressureProjection,
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeterConfig,
  UpstreamCompactionStatus,
} from './types.ts'
import { contextBreakdownProjectionDefinition } from './breakdown-projection.ts'
import { contextPressureProjectionDefinition, tokenUsageProjectionDefinition } from './usage-projection.ts'
import { estimateMessage, estimateToolsTokens } from './estimate.ts'
import { advanceMeasurement, measurementProjectionDefinition } from './measurement-projection.ts'
import type { MeasurementState } from './measurement-projection.ts'
import { commitSurfaceTokens, planSurfaceTokens } from './surface-fold.ts'
import type { MeterSurfaceNode } from './surface-fold.ts'
import { priceSurface } from './route-pricing.ts'
import {
  createUpstreamCompactionState,
  recordAssistantMessage,
  recordCompactionEnd,
  recordCompactionSummary,
  recordHeaderChange,
  recordLocalReduction,
  recordModelSelection,
  resolveUpstreamCompaction,
} from './upstream-compaction.ts'
import type { UpstreamCompactionState } from './upstream-compaction.ts'

export type * from './types.ts'
// Module-edge re-exports keep the projection SessionProjectionStateMap augmentations
// visible to aggregate programs that import only the package root.
export type * from './usage-projection.ts'
export type * from './breakdown-projection.ts'

/** Rebuildable positional prices, excluded from projection checkpoints. */
interface ReplayState {
  consumedEvents: SessionLogOffsetType
  surface: MeterSurfaceNode[]
  /** Running O(1) heuristic token sum across `surface`. */
  surfaceHeuristicTokens: number
  /** Running O(1) assistant-reasoning heuristic token sum across `surface`. */
  surfaceReasoningTokens: number
  /** Cached tool-schema token estimate from the latest `request/header`. */
  headerToolsTokens: number
  /** Current-surface system/message seqs, including empty system nodes. */
  systemSeqs: Set<SessionSeqType>
  /** Open step used to validate assistant and step boundaries. */
  stepStart: { turn: number; step: number } | undefined
  header: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorHeader: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorNodes: readonly MeterSurfaceNode[]
  /** Preserve synchronous construction-time reads before registration completes. */
  pendingMeasurement: MeasurementState
  /** Per-session upstream-managed compaction evidence and route states. */
  upstream: UpstreamCompactionState
}

/** Sum disjoint provider usage buckets without double-counting reasoning output. */
function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/** Compare optional envelopes so a headerless estimate can track later surface deltas. */
function optionalHeaderEquals(
  left: EpochHeader | undefined,
  right: EpochHeader | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return headerEquals(left, right)
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateConfigKeys(config: TokenMeterConfig): void {
  for (const key of Object.keys(config)) {
    throw new Error(`TokenMeterConfig: unknown key "${key}" (no settings are supported)`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenMeter: TokenMeter
  }
}

/** Replay owner for one service-wide estimator and isolated per-session folds. */
export class TokenMeter extends Service {
  // Schemastery preserves untrusted loader keys on an empty object schema;
  // the public type excludes settings while validateConfigKeys rejects them.
  static Config: z<TokenMeterConfig> = z.object({}) as unknown as z<TokenMeterConfig>

  static inject = ['sessionProjections']

  private readonly states = new WeakMap<Session, ReplayState>()
  private measurementProjectionHandle: ProjectionHandle<MeasurementState> | undefined

  constructor(ctx: Context, config: TokenMeterConfig = {}) {
    super(ctx, 'tokenMeter')
    validateConfigKeys(config)

    // These units are needed by synchronous pressure and breakdown reads made
    // immediately after the service is constructed. The measurement unit is
    // registered during async initialization below.
    void ctx.sessionProjections.register(tokenUsageProjectionDefinition)
    void ctx.sessionProjections.register(contextPressureProjectionDefinition)
    void ctx.sessionProjections.register(contextBreakdownProjectionDefinition)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.measurementProjectionHandle = await ctx.sessionProjections.register(measurementProjectionDefinition)

    // Readers catch up independently, while eager observation bounds ordinary
    // read latency without creating state for sessions no consumer has read.
    ctx.on('session/event', (session) => {
      if (this.states.has(session)) this._sync(session)
    })
  }

  /**
   * Read the latest logged provider prompt size and route capacity.
   * @param session - Session whose committed usage and request capacity are read.
   * @returns context pressure; fields remain absent until their source events are recorded.
   */
  contextPressure(session: Session): Pick<ContextPressureProjection, 'pressureTokens' | 'contextWindow'> {
    const snapshot = this.ctx.sessionProjections.getProjections(session, ['contextPressure'])
    if ('error' in snapshot) throw snapshot.error
    const pressure = snapshot.values.contextPressure
    return {
      ...pressure?.pressureTokens === undefined ? {} : { pressureTokens: pressure.pressureTokens },
      ...pressure?.contextWindow === undefined ? {} : { contextWindow: pressure.contextWindow },
    }
  }

  /**
   * Measure current request pressure and surface through the durable tail.
   *
   * The effective envelope's routed provider/model selects the request-image
   * pricing every node is priced under: a route whose adapter declares image
   * pricing charges each retained image its visual tokens plus its
   * model-visible text, while other routes keep the fixed heuristic. Provider
   * usage is reused only when the latest successful call's canonical request
   * envelope matches `requestHeader` and either its total is no lower than that
   * call's full route-priced anchor or the route is upstream-managed with
   * positive prompt usage; otherwise the complete envelope and surface are
   * repriced. The anchor includes all surface nodes immediately before the
   * assistant message, including inputs admitted after step/start.
   *
   * `requestHeader` replaces the latest logged envelope for pressure and node
   * pricing; the node set always describes the current session surface. Every
   * call clones those positional nodes, so measurement is O(surface).
   *
   * @param session - session to replay through its current durable tail.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns a detached deeply immutable pressure and surface measurement.
   */
  measure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    const { prices: state, measurement } = this._sync(session)
    const header = requestHeader === undefined
      ? this._cachedHeader(state, measurement.headerSeq)
      : canonicalHeader(requestHeader)
    const pricing = this._routeImagePricing(header)
    const fileText = this._fileRequestText()
    const surface = priceSurface(state.surface, pricing, fileText)
    const anchor = measurement.anchor

    let baseline: TokenMeasurementBaseline
    let surfaceDeltaTokens: number
    if (anchor !== null && optionalHeaderEquals(this._cachedHeader(state, anchor.headerSeq), header)) {
      // Matching headers share one route, so the anchored snapshot reprices
      // under the same pricing as the current surface and the signed delta
      // compares like with like.
      const anchorSurfaceTokens = priceSurface(state.anchorNodes, pricing, fileText).surfaceTokens
        + anchor.assistantTokens
      const estimatedAnchorTokens = estimateToolsTokens(header) + anchorSurfaceTokens
      const usage = anchor.usage
      // Signed heuristic deltas remain conservative only from an anchor
      // that is at least as large as the matching full heuristic price, unless
      // the route is upstream-managed and the anchor carries positive prompt usage.
      const upstreamActive = header !== undefined && resolveUpstreamCompaction(state.upstream, header.config).active
      const hasPositivePrompt = usage !== null
        && (usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)) > 0
      baseline = usage !== null && (usageTokens(usage) >= estimatedAnchorTokens || (upstreamActive && hasPositivePrompt))
        ? { kind: 'usage', tokens: usageTokens(usage), usage }
        : { kind: 'estimated', tokens: estimatedAnchorTokens }
      surfaceDeltaTokens = surface.surfaceTokens - anchorSurfaceTokens
    } else if (header === undefined && surface.surfaceTokens === 0) {
      baseline = { kind: 'none', tokens: 0 }
      surfaceDeltaTokens = 0
    } else {
      baseline = {
        kind: 'estimated',
        tokens: estimateToolsTokens(header) + surface.surfaceTokens,
      }
      surfaceDeltaTokens = 0
    }

    return deepFreeze(structuredClone({
      logRevision: state.consumedEvents,
      baseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens),
      surfaceTokens: surface.surfaceTokens,
      nodes: surface.nodes,
    }))
  }

  /**
   * Whether the current surface contains any `system/message` node, including
   * an empty system node, using the same replay state as `measure`.
   * @param session - session whose current durable tail is synchronized.
   * @returns true when a system/message is on the current surface.
   */
  hasSystemMessage(session: Session): boolean {
    return this._sync(session).prices.systemSeqs.size > 0
  }

  /**
   * Report whether an upstream gateway or provider is managing context
   * compaction for the target route or the session's active route.
   * @param session - session whose durable tail is synchronized.
   * @param target - optional explicit provider/model route to query.
   * @returns active status with evidence reason and scope, or `{ active: false }`.
   */
  upstreamCompaction(
    session: Session,
    target?: { readonly provider: string; readonly model: string },
  ): UpstreamCompactionStatus {
    return resolveUpstreamCompaction(this._sync(session).prices.upstream, target)
  }

  /** Resolve the routed model's image pricing, when the llm service and route declare one. */
  private _routeImagePricing(header: EpochHeader | undefined): LlmImageRequestPricing | undefined {
    const config = header?.config
    if (config === undefined) return undefined
    return this.ctx.get('llm')?.imageRequestPricing(config.provider, config.model)
  }

  /** Resolve request-time file projection when an LLM service is mounted. */
  private _fileRequestText(): (
    (ref: Parameters<LlmRuntime['fileRequestText']>[0]) => string
  ) | undefined {
    const llm = this.ctx.get('llm')
    return llm === undefined ? undefined : ref => llm.fileRequestText(ref)
  }

  /**
   * Heuristically price one model-visible message (instance face of the pure
   * `estimateMessage` export from `estimate.ts`).
   * @param message - message to price without mutation.
   * @returns content and role-framing tokens under the fixed service heuristic.
   */
  estimateMessage(message: Message): number {
    return estimateMessage(message)
  }

  /** Resolve one of the two header payloads retained by the rebuildable price cache. */
  private _cachedHeader(state: ReplayState, seq: SessionSeqType | null): EpochHeader | undefined {
    if (seq === null) return undefined
    if (state.header?.seq === seq) return state.header.value
    return state.anchorHeader?.value
  }

  /** Catch rebuildable prices up to the current durable tail. */
  private _sync(session: Session, useProjection = true): { prices: ReplayState; measurement: MeasurementState } {
    let state = this.states.get(session)
    if (state === undefined) {
      state = {
        consumedEvents: SessionLogOffset(0),
        surface: [],
        surfaceHeuristicTokens: 0,
        surfaceReasoningTokens: 0,
        headerToolsTokens: 0,
        systemSeqs: new Set(),
        stepStart: undefined,
        header: undefined,
        anchorHeader: undefined,
        anchorNodes: [],
        pendingMeasurement: measurementProjectionDefinition.init(),
        upstream: createUpstreamCompactionState(),
      }
      this.states.set(session, state)
    }
    const projected = useProjection ? this.measurementProjectionHandle?.stateOf(session) : undefined
    while (state.consumedEvents < session.seq) {
      // Cold price caches may replay resident history.
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      const event = session.eventAt(SessionSeq(state.consumedEvents))!
      const next = projected !== undefined
        ? undefined
        : measurementProjectionDefinition.apply(state.pendingMeasurement, event)
      const measurement = next ?? projected
      if (measurement?.invalidSeq === event.seq) {
        // Match the original assistant validation order before committing any prices.
        if (event.type === 'assistant/message') planSurfaceTokens(state.surface, event)
        advanceMeasurement(measurement, event)
      }
      this._foldEvent(state, event)
      if (next !== undefined) state.pendingMeasurement = next
      state.consumedEvents = SessionLogOffset(state.consumedEvents + 1)
    }
    if (projected !== undefined && (projected.headerSeq !== (state.header?.seq ?? null)
      || (projected.anchor !== null && projected.anchor.headerSeq !== (state.anchorHeader?.seq ?? null)))) {
      // A checkpoint reference must match the original journal. Discard the
      // rebuildable cache and use the same calculation from the beginning.
      this.states.delete(session)
      return this._sync(session, false)
    }
    // An initialized registration supplies `projected`; earlier reads keep the same pure fold locally.
    return { prices: state, measurement: projected ?? state.pendingMeasurement }
  }

  /** Update only discardable positional prices and the pre-assistant view. */
  private _foldEvent(state: ReplayState, event: SessionEvent): void {
    let nextHeader = state.header
    let nextStepStart = state.stepStart
    let headerTransition: { readonly value: EpochHeader; readonly changed: boolean } | undefined

    switch (event.type) {
      case 'image/offload': {
        const offloaded = new Map(event.data.targets.map(target => [target.seq, new Set(target.imageIndexes)]))
        state.surface = state.surface.map((node) => {
          const indexes = offloaded.get(node.seq)
          if (indexes === undefined) return node
          return {
            ...node,
            images: node.images.map((image, index) => (indexes.has(index) ? { ...image, offloaded: true as const } : image)),
          }
        })
        recordLocalReduction(state.upstream)
        break
      }
      case 'request/header': {
        const canonical = canonicalHeader(event.data.header)
        headerTransition = {
          value: canonical,
          changed: state.header !== undefined && !optionalHeaderEquals(state.header.value, canonical),
        }
        nextHeader = { seq: event.seq, value: canonical }
        break
      }
      case 'compaction/summary':
        recordCompactionSummary(state.upstream, event.data.provider, event.data.model)
        break
      case 'compaction/prune':
        recordLocalReduction(state.upstream)
        break
      case 'compaction/end':
        recordCompactionEnd(state.upstream, event.data.error)
        break
      case 'step/start':
        if (state.stepStart !== undefined) {
          throw /* plain-error: durable log step-boundary invariant violation during replay */ new Error(
            `token meter: step/start at seq ${event.seq} arrived before turn ${state.stepStart.turn}/step ${state.stepStart.step} ended`,
          )
        }
        nextStepStart = { ...event.data }
        break
      case 'step/end':
        if (state.stepStart === undefined
          || state.stepStart.turn !== event.data.turn
          || state.stepStart.step !== event.data.step) {
          throw /* plain-error: durable log step-boundary invariant violation during replay */ new Error(`token meter: step/end at seq ${event.seq} has no matching step/start event`)
        }
        nextStepStart = undefined
        break
      default: {
        const eventType: string = event.type
        if (eventType === 'model/selection') {
          recordModelSelection(state.upstream, event.data)
        }
        break
      }
    }

    const plan = isSurfaceEvent(event) ? planSurfaceTokens(state.surface, event) : undefined
    if (event.type === 'assistant/message') {
      const stepStart = state.stepStart
      if (stepStart === undefined
        || stepStart.turn !== event.data.turn
        || stepStart.step !== event.data.step) {
        throw /* plain-error: durable log step-boundary invariant violation during replay */ new Error(`token meter: assistant/message at seq ${event.seq} has no matching step/start event`)
      }
      recordAssistantMessage(
        state.upstream,
        event,
        state.surface,
        state.surfaceHeuristicTokens,
        state.surfaceReasoningTokens,
        state.headerToolsTokens,
      )
      state.anchorNodes = [...state.surface]
      state.anchorHeader = nextHeader
    }

    if (headerTransition !== undefined) {
      recordHeaderChange(state.upstream, headerTransition.value, headerTransition.changed)
      state.headerToolsTokens = estimateToolsTokens(headerTransition.value)
    }
    if (isReplacementSurfaceEvent(event)) {
      recordLocalReduction(state.upstream)
    }

    state.header = nextHeader
    state.stepStart = nextStepStart
    if (plan !== undefined) {
      if (plan.target !== 'append') {
        for (let index = plan.target.startIdx; index <= plan.target.endIdx; index += 1) {
          const removed = state.surface[index]
          if (removed !== undefined) state.systemSeqs.delete(removed.seq)
        }
      }
      if (event.type === 'system/message') state.systemSeqs.add(event.seq)
      commitSurfaceTokens(state.surface, plan)
      state.surfaceHeuristicTokens += plan.deltaTokens
      state.surfaceReasoningTokens += plan.deltaReasoningTokens
    }
  }
}

export default TokenMeter
