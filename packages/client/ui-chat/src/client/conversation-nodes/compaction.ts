import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  CompactionSummaryNode, ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-compaction/types'
import { isUpstreamCompactionRefusal } from '@deepseek-ai/dsh-compaction/refusal'
import { chatNode } from './common.ts'
import { compactSource, compactSummary, updateCompactionState } from './command.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Automatic compaction progress or committed checkpoint. */
    compaction: CompactionSummaryNode | CompactionProgress
  }
}

/** Progress without a committed summary; terminal states never animate. */
export type CompactionProgress = {
  readonly kind: 'compaction-progress'
} & (
  | { readonly status: 'running' }
  | { readonly status: 'interrupted' }
  | { readonly status: 'ended'; readonly error?: string; readonly upstreamManaged?: true }
)

interface CompactionState {
  readonly summary?: ConversationMatch
  readonly checkpoint?: ConversationMatch
  readonly failure?: ConversationMatch
}

/**
 * Renderings `errorChain` produces for a cancelled compaction, as a lowercase
 * substring of the chain's leading segment. `compaction/end` records only that
 * text — the `ABORTED` code the summarizer carried is not on the event — so
 * this is the whole of the remaining evidence.
 *
 * Every shipped source of a cancelled summarization spells the word: the
 * DeepSeek and pi-ai adapters raise `… request aborted by caller`, the pi-ai
 * stream `pi-ai stream aborted`, and a bare `AbortSignal` reason renders as
 * `This operation was aborted` or, with an empty message, as `AbortError`.
 *
 * The accepted cost is that a genuine provider failure whose own wording
 * contains the word is read as a cancellation and shown to nobody. That is the
 * safer direction: a card the user's own Stop produced is worse than a missing
 * card for a rare upstream abort, which the host still logs.
 */
const CANCELLED_COMPACTION_MARKER = 'abort'

/**
 * Renderings that name no failure, so the card falls back to locale copy.
 * `errorChain` renders a thrown non-Error through `String(value)`, which turns
 * a plain object into `[object Object]`, and collapses a value with hostile
 * accessors into a fixed marker.
 *
 * These are failures, not cancellations: an `AgentCancelCause` does reach
 * `String(value)` the same way, but not on this path. The shipped adapters
 * rewrite an aborted request into `… request aborted by caller` before it can
 * propagate, so a cancelled summarization always arrives as text the marker
 * above catches, and what lands here is an opaque throw from somewhere else.
 */
const UNUSABLE_REASONS: readonly string[] = ['[object Object]', '<unrenderable value>']

/**
 * Read the failure text an errored `compaction/end` carries. A bracket that
 * commits its replacement closes cleanly, so this is the durable evidence that
 * a compaction ran and changed nothing.
 *
 * @returns `undefined` when the event is not an errored end or records a
 *   cancellation, `null` when it names no usable reason, otherwise the text.
 */
function failureReason(event: SessionEventLike): string | null | undefined {
  if (event.type !== 'compaction/end') return undefined
  const error: unknown = event.data.error
  if (error === undefined) return undefined
  if (typeof error !== 'string' || error.trim() === '') return null
  const leading = error.split(': ')[0] ?? error
  if (leading.toLowerCase().includes(CANCELLED_COMPACTION_MARKER)) return undefined
  return UNUSABLE_REASONS.includes(error.trim()) ? null : error
}

/**
 * Whether this bracket's `compaction/end` is in the loaded window. The other
 * fact an open bracket needs is the `compaction/start` the engine keeps as the
 * Context's start Match, so both are read from Matches rather than State.
 *
 * @param context - assembled business Context.
 * @returns whether the bracket has closed.
 */
function bracketClosed(context: ConversationNodeContext<CompactionState>): boolean {
  return context.matches.some(match => match.event.type === 'compaction/end')
}

/**
 * Whether the step or turn holding this bracket's `compaction/start` has
 * closed. The engine appends `turn/end` with an `interrupted` reason when a
 * resumed or cold-read log left a turn open, so a bracket the host never
 * closed is settled by its own location the way an unfinished tool call is.
 *
 * @param context - assembled business Context.
 * @returns whether the bracket outlived its own step or turn.
 */
function bracketAbandoned(context: ConversationNodeContext<CompactionState>): boolean {
  const location = context.start?.location
  if (location?.kind === 'step' && location.step.status === 'closed') return true
  return (location?.kind === 'step' || location?.kind === 'turn') && location.turn.status === 'closed'
}

/**
 * Derive evidence from the Matches of a Context the engine never started,
 * which is a window that did not load the `compaction/start`.
 *
 * @param context - assembled business Context with no State.
 * @returns the evidence its Matches carry.
 */
function fallbackState(context: ConversationNodeContext<CompactionState>): CompactionState {
  const summary = context.matches.find(match => match.event.type === 'compaction/summary')
  const checkpoint = context.matches.find(match => compactSource(match.event) !== undefined)
  const failure = context.matches.find(match => failureReason(match.event) !== undefined)
  return {
    ...summary === undefined ? {} : { summary },
    ...checkpoint === undefined ? {} : { checkpoint },
    ...failure === undefined ? {} : { failure },
  }
}

/**
 * Automatic compaction lifecycle Definition: an open bracket, its landed
 * checkpoint, and a failed bracket. A bracket whose start is outside the
 * loaded window shows only its checkpoint or its failure.
 *
 * The running row is anchored at the `compaction/start` seq and the landed
 * marker at the checkpoint's, so the node's `anchorSeq` moves forward when the
 * replacement commits. One compaction transaction appends no event another
 * Definition renders, so nothing sorts between the two positions.
 *
 * Known limitation: each compaction is its own Context, keyed by its
 * `compactionId`, so a summarizer that stays down puts one failure card in the
 * transcript per step it is retried. Collapsing them would need a Definition to
 * suppress another Context's node, which this framework does not offer, and
 * the engine applies no backoff of its own between steps.
 *
 * Known limitation: a bracket recorded outside any turn — `compaction/start`
 * with `turn: null`, which the idle path writes and which reaches this
 * Definition only when its caller names no source command — resolves to the
 * `session` Location, and that Location never closes. A host killed while such
 * a bracket ran leaves one `Compacting context…` row in the reopened session
 * until the log itself closes that bracket.
 */
export const compactionDefinition: ConversationNodeDefinition<CompactionState> = {
  kind: 'compaction',
  target: 'chat',
  match: (event) => {
    const checkpoint = compactSource(event)
    if (checkpoint !== undefined && checkpoint.sourceCommandId === undefined) {
      return { id: checkpoint.compactionId, role: 'update' }
    }
    if (event.type === 'compaction/start'
      || event.type === 'compaction/summary'
      || event.type === 'compaction/end') {
      if (event.data.sourceCommandId !== undefined) return null
      const compactionId: unknown = event.data.compactionId
      if (typeof compactionId !== 'string' || compactionId === '') return null
      return { id: compactionId, role: event.type === 'compaction/start' ? 'start' : 'update' }
    }
    return null
  },
  start: () => ({}),
  update: (context, match) => (
    failureReason(match.event) === undefined
      ? updateCompactionState(context.state, match)
      : { ...context.state, failure: match }
  ),
  buildViewNode: (context) => {
    const state = context.state ?? fallbackState(context)
    if (state.checkpoint !== undefined) {
      const marker = compactSummary(state.summary, state.checkpoint)
      return chatNode(context, 'compaction', marker.seq, marker)
    }
    if (state.failure !== undefined) {
      const event = state.failure.event
      const reason = failureReason(event) ?? ''
      const progress: CompactionProgress = {
        kind: 'compaction-progress',
        status: 'ended',
        error: reason,
        ...isUpstreamCompactionRefusal(reason) ? { upstreamManaged: true as const } : {},
      }
      // The notice stands outside both the step group and whole-Turn folding.
      return chatNode(context, 'compaction', event.seq, progress, { groupTree: 'turn' })
    }
    // A window without the start carries no evidence that a bracket is open,
    // and no Context in that state ever published a Node, so returning null
    // withdraws nothing.
    const start = context.start
    if (start === undefined) return null
    // A bracket that closed with neither a checkpoint nor a usable reason was
    // cancelled, and one whose own step or turn closed first was abandoned.
    // Both stop showing the row, and both keep publishing the same key hidden:
    // a live Context that already materialized the row may not withdraw it.
    const closed = bracketClosed(context)
    const settled = closed || bracketAbandoned(context)
    let status: CompactionProgress['status'] = 'running'
    if (closed) status = 'ended'
    else if (settled) status = 'interrupted'
    const progress: CompactionProgress = { kind: 'compaction-progress', status }
    // The row ends the step run before it, so a folded step group never hides
    // it; whole-Turn folding still includes it.
    return chatNode(context, 'compaction', start.event.seq, progress, {
      groupTree: 'process',
      ...settled ? { visibility: 'hidden' as const } : {},
    })
  },
}

/**
 * Register the automatic-compaction business contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerCompactionConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(compactionDefinition)
}
