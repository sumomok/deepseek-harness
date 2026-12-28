/**
 * Deterministic replay state machine detecting upstream-managed context
 * compaction per provider/model route from provider usage drops and terminal
 * compaction refusals.
 *
 * @module @deepseek-ai/dsh-token-meter/upstream-compaction
 */

import { isUpstreamCompactionRefusal } from '@deepseek-ai/dsh-compaction/refusal'
import type {} from '@deepseek-ai/dsh-compaction'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateDenseNonReasoningMessageTokens } from './estimate.ts'
import type { MeterSurfaceNode } from './surface-fold.ts'
import type { UpstreamCompactionStatus } from './types.ts'

/** Minimum absolute prompt-token drop required for Signal 1 usage-drop detection. */
const MIN_USAGE_DROP_TOKENS = 8_000

/** Minimum fractional prompt-token drop required for Signal 1 usage-drop detection. */
const MIN_USAGE_DROP_RATIO = 0.25

/** Maximum ratio of reported prompt tokens to estimated non-reasoning tokens on a same-turn drop. */
const SAME_TURN_CEILING_RATIO = 0.75

/** Maximum ratio of reported prompt tokens to estimated non-reasoning tokens on a cross-turn drop or switch verification. */
const CROSS_TURN_CEILING_RATIO = 0.65

/** Minimum dense non-reasoning prompt tokens before first-turn model-switch verification acts. */
const MIN_SWITCH_VERIFY_DENSE_TOKENS = 16_000

/** Minimum ratio of reported prompt tokens to dense non-reasoning estimate to clear an inherited route. */
const CLEAR_INHERITED_DENSE_RATIO = 0.75

/** Maximum qualifying turns checked against the dense profile per inherited route before stopping surface scans. */
const MAX_INHERITED_VERIFY_ATTEMPTS = 2

/** Exact provider and model route pair. */
export interface RoutePair {
  readonly provider: string
  readonly model: string
}

/** Observed evidence tier for a route or provider; `'refused'` dominates `'detected'`. */
export type UpstreamCompactionEvidence = 'refused' | 'detected'

/** Per-route upstream compaction state; `'cleared'` suppresses provider inheritance until new evidence arrives. */
export type UpstreamRouteState = UpstreamCompactionEvidence | 'cleared'

interface UpstreamUsageSample {
  readonly provider: string
  readonly model: string
  readonly turn: number
  readonly promptTokens: number
  readonly nonReasoningTokens: number
}

/** Per-session replay state tracking upstream-managed compaction across routes and providers. */
export interface UpstreamCompactionState {
  currentRoute: RoutePair | null
  pendingRoute: RoutePair | null
  lastAnsweredRoute: RoutePair | null
  prevSample: UpstreamUsageSample | null
  readonly routeStates: Map<string, UpstreamRouteState>
  readonly providerEvidence: Map<string, UpstreamCompactionEvidence>
  readonly inheritedVerifyAttempts: Map<string, number>
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function routeKey(route: RoutePair): string {
  return `${route.provider}\0${route.model}`
}

function routeEquals(left: RoutePair, right: RoutePair): boolean {
  return left.provider === right.provider && left.model === right.model
}

function extractRoute(value: unknown): RoutePair | null {
  if (typeof value !== 'object' || value === null) return null
  if (!('provider' in value) || !('model' in value)) return null
  if (!isNonEmptyString(value.provider) || !isNonEmptyString(value.model)) return null
  return { provider: value.provider, model: value.model }
}

/** Monotonic lattice upgrade: `'refused'` never downgrades to `'detected'`; `'cleared'` can re-activate. */
function upgradeRouteState(
  routeStates: Map<string, UpstreamRouteState>,
  route: RoutePair,
  evidence: UpstreamCompactionEvidence,
): void {
  const key = routeKey(route)
  if (routeStates.get(key) === 'refused') return
  routeStates.set(key, evidence)
}

/** Monotonic lattice upgrade at provider scope: `'refused'` never downgrades to `'detected'`. */
function upgradeProviderEvidence(
  providerEvidence: Map<string, UpstreamCompactionEvidence>,
  provider: string,
  evidence: UpstreamCompactionEvidence,
): void {
  if (providerEvidence.get(provider) === 'refused') return
  providerEvidence.set(provider, evidence)
}

/** Compute dense non-reasoning tokens across the surface; called only on inherited first-turn verification. */
function sumDenseNonReasoning(surface: readonly MeterSurfaceNode[]): number {
  let total = 0
  for (const node of surface) {
    if (node.message !== null) {
      total += estimateDenseNonReasoningMessageTokens(node.message)
    }
  }
  return total
}

/**
 * Create an empty per-session upstream compaction replay state.
 * @returns freshly initialized state with no active routes or evidence.
 */
export function createUpstreamCompactionState(): UpstreamCompactionState {
  return {
    currentRoute: null,
    pendingRoute: null,
    lastAnsweredRoute: null,
    prevSample: null,
    routeStates: new Map(),
    providerEvidence: new Map(),
    inheritedVerifyAttempts: new Map(),
  }
}

/**
 * Fold a committed `request/header` event into upstream compaction state.
 * @param state - mutable per-session upstream compaction state.
 * @param header - canonical request header recorded by the event.
 * @param headerChanged - true when a previous header existed and differs from `header`.
 */
export function recordHeaderChange(
  state: UpstreamCompactionState,
  header: EpochHeader,
  headerChanged: boolean,
): void {
  if (headerChanged) {
    state.prevSample = null
  }
  const nextRoute: RoutePair = { provider: header.config.provider, model: header.config.model }
  if (state.currentRoute !== null && !routeEquals(state.currentRoute, nextRoute)) {
    state.inheritedVerifyAttempts.delete(routeKey(state.currentRoute))
    state.inheritedVerifyAttempts.delete(routeKey(nextRoute))
  }
  state.currentRoute = nextRoute
  state.pendingRoute = null
}

/**
 * Fold a `model/selection` event payload into upstream compaction state.
 * @param state - mutable per-session upstream compaction state.
 * @param data - event payload carrying `{ provider, model }`.
 */
export function recordModelSelection(state: UpstreamCompactionState, data: unknown): void {
  const route = extractRoute(data)
  if (route !== null) {
    const active = state.pendingRoute ?? state.currentRoute ?? state.lastAnsweredRoute
    if (active !== null && !routeEquals(active, route)) {
      state.inheritedVerifyAttempts.delete(routeKey(active))
      state.inheritedVerifyAttempts.delete(routeKey(route))
    }
    state.pendingRoute = route
  }
}

/**
 * Record a local surface reduction (`image/offload`, `compaction/prune`, or
 * any surface replacement) so the next usage sample is not read as an upstream drop.
 * @param state - mutable per-session upstream compaction state.
 */
export function recordLocalReduction(state: UpstreamCompactionState): void {
  state.prevSample = null
}

/**
 * Fold a committed `compaction/summary` event, clearing the summarizing route
 * and marking local reduction for the next usage sample.
 * @param state - mutable per-session upstream compaction state.
 * @param provider - provider route recorded on `compaction/summary`.
 * @param model - model id recorded on `compaction/summary`.
 */
export function recordCompactionSummary(
  state: UpstreamCompactionState,
  provider: string,
  model: string,
): void {
  if (isNonEmptyString(provider) && isNonEmptyString(model)) {
    const key = routeKey({ provider, model })
    state.routeStates.set(key, 'cleared')
    state.inheritedVerifyAttempts.delete(key)
  }
  state.prevSample = null
}

/**
 * Fold a committed `compaction/end` event, recording terminal upstream refusal
 * against the route that actually served the refused summarization call.
 * @param state - mutable per-session upstream compaction state.
 * @param error - optional error string recorded on `compaction/end`.
 */
export function recordCompactionEnd(state: UpstreamCompactionState, error: string | undefined): void {
  if (!isUpstreamCompactionRefusal(error)) return
  const last = state.lastAnsweredRoute
  const nextRoute = state.pendingRoute ?? state.currentRoute
  let target: RoutePair | null
  if (
    last !== null
    && nextRoute !== null
    && !routeEquals(last, nextRoute)
    && state.routeStates.get(routeKey(last)) === 'refused'
  ) {
    target = nextRoute
  } else {
    target = last ?? state.pendingRoute ?? state.currentRoute
  }
  if (target === null) return
  upgradeRouteState(state.routeStates, target, 'refused')
  upgradeProviderEvidence(state.providerEvidence, target.provider, 'refused')
}

/**
 * Fold a committed `assistant/message` event BEFORE its node enters `surface`,
 * evaluating Signal 1 usage drops and same-provider first-turn verification.
 * @param state - mutable per-session upstream compaction state.
 * @param event - the committed `assistant/message` event.
 * @param surface - pre-assistant surface nodes.
 * @param surfaceHeuristicTokens - O(1) heuristic sum of `surface`.
 * @param surfaceReasoningTokens - O(1) assistant-reasoning heuristic sum of `surface`.
 * @param headerToolsTokens - cached tool-schema tokens from the latest `request/header`.
 */
export function recordAssistantMessage(
  state: UpstreamCompactionState,
  event: Extract<SessionEvent, { type: 'assistant/message' }>,
  surface: readonly MeterSurfaceNode[],
  surfaceHeuristicTokens: number,
  surfaceReasoningTokens: number,
  headerToolsTokens: number,
): void {
  const sourceRoute = extractRoute(event.data.message.source)
  const route = sourceRoute ?? state.currentRoute
  if (route !== null) {
    if (state.lastAnsweredRoute !== null && !routeEquals(state.lastAnsweredRoute, route)) {
      state.inheritedVerifyAttempts.delete(routeKey(state.lastAnsweredRoute))
      state.inheritedVerifyAttempts.delete(routeKey(route))
    }
    state.lastAnsweredRoute = route
  }

  const usage = event.data.usage ?? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
  const promptTokens = usage === undefined
    ? 0
    : usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (promptTokens <= 0) {
    state.prevSample = null
    return
  }
  if (route === null) return

  const preAssistantNonReasoningTokens = Math.max(0, surfaceHeuristicTokens - surfaceReasoningTokens)
  const estimatedNonReasoningPromptTokens = headerToolsTokens + preAssistantNonReasoningTokens

  const prev = state.prevSample
  if (
    prev !== null
    && prev.provider === route.provider
    && prev.model === route.model
    && preAssistantNonReasoningTokens >= prev.nonReasoningTokens
    && promptTokens < prev.promptTokens
  ) {
    const drop = prev.promptTokens - promptTokens
    const dropRatio = drop / prev.promptTokens
    const sameTurn = event.data.turn === prev.turn
    const ceilingRatio = sameTurn ? SAME_TURN_CEILING_RATIO : CROSS_TURN_CEILING_RATIO
    if (
      drop >= MIN_USAGE_DROP_TOKENS
      && dropRatio >= MIN_USAGE_DROP_RATIO
      && promptTokens < estimatedNonReasoningPromptTokens * ceilingRatio
    ) {
      upgradeRouteState(state.routeStates, route, 'detected')
      upgradeProviderEvidence(state.providerEvidence, route.provider, 'detected')
    }
  }

  const key = routeKey(route)
  if (state.routeStates.get(key) === undefined && state.providerEvidence.has(route.provider)) {
    const attempts = state.inheritedVerifyAttempts.get(key) ?? 0
    if (attempts < MAX_INHERITED_VERIFY_ATTEMPTS) {
      const denseNonReasoningPromptTokens = headerToolsTokens + sumDenseNonReasoning(surface)
      if (denseNonReasoningPromptTokens >= MIN_SWITCH_VERIFY_DENSE_TOKENS) {
        state.inheritedVerifyAttempts.set(key, attempts + 1)
        if (promptTokens < estimatedNonReasoningPromptTokens * CROSS_TURN_CEILING_RATIO) {
          upgradeRouteState(state.routeStates, route, 'detected')
          state.inheritedVerifyAttempts.delete(key)
        } else if (promptTokens >= denseNonReasoningPromptTokens * CLEAR_INHERITED_DENSE_RATIO) {
          state.routeStates.set(key, 'cleared')
          state.inheritedVerifyAttempts.delete(key)
        }
      }
    }
  }

  state.prevSample = {
    provider: route.provider,
    model: route.model,
    turn: event.data.turn,
    promptTokens,
    nonReasoningTokens: preAssistantNonReasoningTokens,
  }
}

/**
 * Resolve the active upstream compaction status for a target route or the session's active route.
 * @param state - per-session upstream compaction replay state.
 * @param target - optional explicit provider/model route overriding session route resolution.
 * @returns active status with reason and scope, or `{ active: false }`.
 */
export function resolveUpstreamCompaction(
  state: UpstreamCompactionState,
  target?: RoutePair,
): UpstreamCompactionStatus {
  const route = target ?? state.pendingRoute ?? state.currentRoute ?? state.lastAnsweredRoute
  if (route === null) return { active: false }

  const routeState = state.routeStates.get(routeKey(route))
  if (routeState === 'refused') return { active: true, reason: 'refused', scope: 'route' }
  if (routeState === 'detected') return { active: true, reason: 'usage-drop', scope: 'route' }
  if (routeState === 'cleared') return { active: false }

  const providerState = state.providerEvidence.get(route.provider)
  if (providerState === 'refused') return { active: true, reason: 'refused', scope: 'provider-inherited' }
  if (providerState === 'detected') return { active: true, reason: 'usage-drop', scope: 'provider-inherited' }
  return { active: false }
}
