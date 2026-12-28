# Compaction

English | [中文](compaction.zh.md)

The compaction seam — a [capability seam](../glossary.md#capability-seam) split like bash: Service Definition ([dsh-compaction](../../packages/compaction/compaction), `ctx.compaction`), Service Provider (a backend such as [dsh-compaction-basic](../../packages/compaction/compaction-basic)), and human Consumer ([dsh-command-compact](../../packages/compaction/command-compact)). Compaction is **one optional capability**, not part of the agent-loop spine — so its vocabulary lives here, not in [core.md](core.md). A tokenizer- or template-based backend is a sibling package implementing the same interface. Unlike bash, the interface necessarily depends on `dsh-session` and `dsh-llm`: its verbs act on an agent-owned `Session`, and its durable summary event uses the `ContentBlock` vocabulary (see the [compaction capability-seam reference](../../packages/compaction/compaction/README.md)).

Source: [`packages/compaction/compaction/src/types.ts`](../../packages/compaction/compaction/src/types.ts)

## The `compaction/*` session events

Compaction extends [`SessionEventMap`](session.md) with three event types via declaration merging. All three are **log-only** — they record the lock, summary, selected range, shadowed event seqs, token count, and model call without joining the surface. `SurfaceEventType` is deliberately NOT extended (only message-producing events reach the model), so the summary itself rides on a separate `user/message` with `surfaceOp: { op: 'replace', startSeq, endSeq }`. The next model attempt consolidates current system instructions through ordinary `system/message` replacements. The [historical Agent Note](../../.agents/notes/archived/feature/2026-06-18-compaction-capability-seam.md) records the rationale for reusing `user/message`.

| Event | Payload | Role |
|---|---|---|
| `compaction/start` | `{ turn }` | acquires the log-recorded lock; a number identifies the open automatic turn, while `null` identifies a standalone manual attempt |
| `compaction/summary` | `{ summary, rawOutput?, llmStreamCall?, shadowedRange, shadowedSeqs, omittedSeqs?, toolResultLimits?, shadowedTokenCount, provider, model, maxTokens?, usage? }` | the safe summary projection, optional complete provider output and usage, an `llmStreamCall: true` marker when producing the result consumed exactly one call through this context's `ctx.llm.stream()` (which requires complete `rawOutput`), the shadowed surface-boundary pair (`start`/`end` seqs — a position span, not a numeric interval), the shadowed seqs in surface order, the subset of them the summary request left out (`omittedSeqs`) and the character budgets its long tool results were cut to (`toolResultLimits`) when that request did not fit its model, the estimated token count, and the summarize call's envelope (`provider`, `model`, plus its generation cap when one applied) — logged so the one-shot request is reconstructable from log + code (the reconstructability Agent Note); unmarked `rawOutput` does not identify the call path |
| `compaction/end` | `{ turn, error? }` | releases the lock with the same numeric-or-null owner (`error` records an unsuccessful attempt) |

The lock brackets the **whole** operation: `compaction/start` is appended first, then summarization, the `compaction/summary` record, and the `user/message` replacement all land, and only then `compaction/end`. Releasing the lock last turns a crash mid-operation into a detectable orphaned lock (a `compaction/start` with no matching `compaction/end`) rather than a `compaction/end` that falsely claims compaction finished.

The markers are lock time points, not an exclusive container. An unrelated idle injection can appear between a standalone manual start and end while summarization is pending. The manual path revalidates only its selected positional span, so that injected context survives after the replacement checkpoint. A live unmatched start blocks every entry point; an unmatched start before a newer `session/end-seed` is stale evidence from a prior lifecycle and is ignored.

These variants are merged inside a `declare module '@deepseek-ai/dsh-session/types'` block, so — unlike the top-level types on the other subsystem pages — they are not pasted as a drift-checked ` ```ts type-equiv ` block (the `verify-type-equiv` extractor matches only top-level declarations by name). The payload table above is the catalog entry; follow the source link for the authoritative fields.

<a id="image-offload"></a>
## Image offload

`compaction-image-offload` owns the `image/offload` declaration and its pure message projection. Each target identifies a current input node and exact depth-first image occurrences. The event preserves node and message identities and carries no `surfaceOp`. The [package README](../../packages/compaction/compaction-image-offload/README.md) owns recovery policy, registration, and detached replay.

```ts type-equiv
/** Exact input-image occurrences selected by one durable offload decision. */
interface ImageOffloadTarget {
  /** Current message-producing event containing these occurrences. */
  seq: SessionSeq
  /** Zero-based depth-first image indexes within the immutable message. */
  imageIndexes: number[]
}
```

## `CompactionResult`

What a successful compaction returns to its caller: the bookkeeping-event seqs, safe summary projection, shadowed range and seqs, and estimated token count.

```ts type-equiv
/** Result of a successful compaction operation. */
interface CompactionResult {
  /** Stable identity shared by this compaction's complete durable lifecycle. */
  compactionId: CompactionId
  /** Human command that initiated this compaction, when it was manual. */
  sourceCommandId?: CommandId
  /** The seq of the appended `compaction/start` event. */
  startSeq: SessionSeq
  /** The seq of the appended `compaction/summary` event. */
  summarySeq: SessionSeq
  /** The seq of the appended `compaction/end` event. */
  endSeq: SessionSeq
  /** The summary content blocks produced by the backend. */
  summary: ContentBlock[]
  /**
   * The surface-boundary pair that was shadowed: the seqs of the first
   * (`start`) and last (`end`) surface nodes of the replaced range. A
   * surface-POSITION span, not a numeric seq interval — after a prior replace
   * lands a fresh high-seq summary node at an older range's position, `start`
   * can be GREATER than `end`. {@link CompactionResult.shadowedSeqs} is the
   * authoritative set of shadowed nodes, in surface order.
   */
  shadowedRange: { start: SessionSeq; end: SessionSeq }
  /** The seqs of all shadowed surface nodes, in surface order. */
  shadowedSeqs: SessionSeq[]
  /** Estimated token count of the shadowed content. */
  shadowedTokenCount: number
}
```

## The service

Automatic callers state why policy is running; implementations may treat confirmed overflow more aggressively than ordinary pressure.

```ts type-equiv
/** Why automatic policy is asking a backend to consider compaction. */
type CompactionTrigger = 'pressure' | 'context-overflow'
```

`CompactionEngine` exposes `compactIfNeeded(agent, trigger, signal)` for automatic `pressure` or `context-overflow` policy, `compactNow(agent, signal)` for one useful idle-session reduction even below pressure, and `compactRegion(...)` for an explicit inclusive balanced range that excludes the initial system message. `compactNow()` runs as agent maintenance between turns, returns `null` without writing when no useful range exists, records a standalone `turn: null` bracket before summarization, and flushes a closed attempt before later queued prompts may derive from the new surface. Its optional `whileBusy` argument lets a request for a running agent wait: `next-step` compacts at the turn's next step boundary inside a bracket that turn owns, and both `next-step` without a later boundary and `turn-end` compact once the turn ends — at the first step boundary of a turn the loop chains without going idle, else as the maintenance task above; a `turn-end` request made after a `turn/end` or `turn/start` and before that turn's first `step/start` compacts at the next step boundary; an aborted turn cancels the wait. A manual consumer reads `whileBusy` from the optional host-plane `ctx.manualCompactionTiming` service; the Web Chat plugin provides it from a user setting. Every backend creates its replacement `user/message` source with `compactCheckpointSource(compactionId, sourceCommandId?)`. Client programs name `CompactionCheckpointSource` and the compaction event vocabulary through the type-only `@deepseek-ai/dsh-compaction/types` subpath; the cordis-free `@deepseek-ai/dsh-compaction/checkpoint` subpath exports the constructor, `CompactionCheckpointSource`, and `isCompactCheckpointSource()` for wire and host consumers, and the package root re-exports them for host consumers. The required transaction identity correlates the replacement checkpoint, while the predicate keeps recognition independent of any one backend. Implementations must forward the supplied signal to summarization. The seam owns no pricing API: the singleton [`ctx.tokenMeter`](token-meter.md) directly owns estimation and replay, while `dsh-compaction-basic` owns retention, event sequencing, routed summarization calls, and their configuration.

Expected manual failures use `ManualCompactionErrorCode`:

```ts type-equiv
/** Expected failure classes for an explicit idle-session compaction request. */
type ManualCompactionErrorCode =
  | 'busy'
  | 'cancelled'
  | 'changed'
  | 'summary'
  | 'commit'
  | 'persistence'
  | 'upstream-managed'
```

`changed` and `summary` close and persist the failed attempt without a summary replacement; image omissions recorded during recovery remain effective. `commit` may follow partial mutation; `persistence` means the in-memory bracket closed but its flush failed. Cancellation remains separate and throws the exact abort reason after required cleanup.

Pressure compaction runs at the `agent/pre-step` waterfall before request derivation against the committed request header and on the occupancy the context meter displays: wherever provider usage anchors the measurement the backend reads the [`contextPressure` projection](token-meter.md)'s own published `projectedTokens`, so the automatic trigger and the on-screen percentage are one value rather than two calculations; any other baseline keeps the trigger on the meter's route-priced `totalTokens`, the only reading that sees unbilled image pressure. The capacity is unaffected either way: the backend divides by the adapter's `resolveModelInfo` window, never the projection's recorded `contextWindow`. compaction-basic reads an optional `ctx.compactionPolicy` on every such step — never cached — for a live enable switch and a threshold ratio that outranks its configured one; overflow recovery ignores that switch. A model switch also runs pressure compaction at `agent/request` against the changed destination before its header is logged. Unless an explicit summary target is configured, every summary in a session that holds an assistant message uses the route that produced the latest one, so a destination whose first request overflowed does not summarize its own overflow; when that route fails for a reason other than the request's input or cancellation, compaction-basic retries once on the currently selected model; a failed switch preserves that header and any completed reductions. Once pressure or canonical overflow qualifies, compaction-basic invokes optional [`ctx.toolResultPruner`](../../packages/compaction/compaction-tool-result-pruner/README.md) before range selection, remeasures through `ctx.tokenMeter`, and can advance the surface without a summary. Failed-request recovery runs through `agent/request-finish` after the failed step closes and returns a retry action only when the surface replacement generation advances, even if later summary work throws after pruning; cancellation still wins. `LlmRuntime` lowers the output cap of a request to the room its input leaves ([LLM service](../../packages/llm/llm/README.md#failures-and-recovery)). With `auto` on, when a reply stops with `max-tokens` and its finish reason carries the lowered cap as `maxTokens`, compaction-basic's `agent/request-finish` listener uses one overflow retry and returns a retry action whose `beforeResend` compacts after the loop logs the discarded attempt, so the request is sent again even when the generation does not advance ([behavior](../../packages/compaction/compaction-basic/README.md#use-this-package)). Region boundaries preserve tool-call/result pairing but not whole turns, allowing early closed steps of one oversized turn to compact. `dsh-compaction-basic` owns thresholds, the retention form and its budgets, overflow caps, and failure handling.

The pressure path keeps a complete user turn at the retained edge; when the budget falls inside a single long user turn it keeps that user message and the newest complete assistant/tool group, compacting earlier steps instead of refusing the whole task. A span that is only a prior compaction checkpoint is not summarized again. A per-Session-and-route consecutive-failure breaker (config `maxConsecutiveFailures`, default `3`, `0` disables) pauses pressure after repeated `compaction/end` errors, seeds itself from trailing durable errors after a restart, and resets on success; each attempt logs its route, occupancy, threshold, fixed prefix, reclaimable and needed tokens, then its duration, error class, and provider usage when available.

The Service Definition exports `toolPairingBalancedBefore(session, seq)` and `toolPairingBalancedAfter(session, seq)` for the tool-call/result pairing checks before and after a seq. Both validate current surface membership and reject missing seqs and orphan results; the [package contract](../../packages/compaction/compaction/README.md#tool-pairing-boundaries) defines their cache behavior.

Before a summary commits, a backend dispatches the synchronous `compaction/summary-review` Cordis waterfall with a `SummaryReview`: the framed summary, its shadowed surface seqs and token prices, the routed summarizer's provider and model, and the compacting agent's session and routing options. Listeners accept by calling `next()` and reject by returning false; the default without a listener is acceptance. A rejection is a summary failure: the backend writes exactly one `compaction/end` carrying the error and leaves `compaction/summary` and the surface replacement unwritten. The hook is intentionally synchronous and is not a Session event, so it adds no persisted format.

## Surface recovery helpers

The Service Definition also exports the generic surface-recovery vocabulary used by consumers that shadow a tool result but keep the original readable: `originalToolResultSeq(session, seq)`, `RecoveryAddress`/`RecoverySpillRef`, and `recoveryNotice(address)`. The default address is the original event's `{ sessionId, seq }`; an existing spill notice is reused verbatim; a spill reference is optional and typed generically, so this package imports no spill backend and parses no notice. Sequence tracing follows `surfaceOp: replace` citations across consecutive replacements and unrelated events with a visited set and depth cap. See the [package contract](../../packages/compaction/compaction/README.md#surface-recovery-addresses).

## Tool-result pruning outcomes

The optional tool-result pruning service reports each durable content replacement and the aggregate Unicode-code-point reduction. Its public result types live in [`compaction-tool-result-pruner/src/types.ts`](../../packages/compaction/compaction-tool-result-pruner/src/types.ts).

```ts type-equiv
/** Cited source event and size accounting for one landed surface replacement. */
interface PrunedEntry {
  /** Full-fidelity tool-result event shadowed by the replacement. */
  readonly originalSeq: SessionSeq
  /** Newly appended pruned tool-result event. */
  readonly replacementSeq: SessionSeq
  /** Tool call shared by the original and replacement. */
  readonly callId: ToolCallId
  /** Original text size in Unicode code points. */
  readonly charsBefore: number
  /** Replacement text size in Unicode code points. */
  readonly charsAfter: number
}
```

```ts type-equiv
/** Aggregate outcome of one stable-surface pruning pass. */
interface PruneResult {
  /** Replacements in the snapshotted surface order. */
  readonly pruned: readonly PrunedEntry[]
  /** Total Unicode code points removed across replacements. */
  readonly charsRemoved: number
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcompaction--compactionengine-abstract-seam"></a>

### `ctx.compaction` — `CompactionEngine` (abstract seam)

Abstract compaction service. Implementations own trigger policy, retention, and summarization, and may consume a separate measurement service. A successful run replaces the selected surface span with one summary node and prevents concurrent compaction of the same session. The replacement user message uses compactCheckpointSource with the transaction identity so consumers recognize and correlate it independently of the backend. Load one implementation per context as `ctx.compaction`.

```ts cordis-catalog
/**
 * Consider automatic compaction for one explicit trigger. Pressure policy
 * uses the latest durable routed request, while context-overflow policy may
 * force a useful balanced reduction even below the normal threshold. Return
 * `null` when no safe range can be compacted. A single oversized retained
 * unit or request envelope cannot be repaired through surface compaction.
 *
 * @param agent - agent context owning the session surface and routing options.
 * @param trigger - normal pressure or provider-confirmed context overflow.
 * @param signal - cancellation signal; model-backed implementations must forward it.
 * @returns the compaction result, or `null` if no compaction was needed.
 */
abstract compactIfNeeded( agent: CompactionAgentContext, trigger: CompactionTrigger, signal: AbortSignal, ): Promise<CompactionResult | null>

/**
 * Explicitly compact useful history even below automatic pressure thresholds.
 * For an idle agent, implementations synchronously start an idle task before
 * any asynchronous work, select a useful range without writing on a no-op, then
 * append a standalone `compaction/start` before summarization. That durable
 * marker is the compaction lock until one `compaction/end` attempt. Later waking
 * prompts remain accepted in FIFO order and start only after the optional
 * durability checkpoint and idle-task settlement. Context injected while the
 * summary runs may sit between the marker pair; only the selected span must
 * remain stable.
 *
 * With `whileBusy` and a `running` agent, the request waits instead of
 * failing: `next-step` compacts at the running turn's next step boundary
 * with a bracket owned by that turn; `next-step` without a later boundary in
 * that turn, and `turn-end`, compact once the turn ends — at the first step
 * boundary of a turn the loop chains without going idle, else as the idle
 * task above. A `turn-end` request made after a `turn/end` or `turn/start`
 * and before that turn's first `step/start` is due at once and compacts at
 * the next step boundary. One request waits per agent. A turn that ends
 * aborted cancels the waiting request.
 *
 * @param agent - agent whose durable history should be compacted.
 * @param signal - cancellation scoped to this compaction request, including its wait.
 * @param sourceCommandId - initiating command identity for a manual compaction.
 * @param whileBusy - timing for a `running` agent; omitted refuses a running agent as `busy`.
 * @returns the compaction result, or `null` when no safe useful range exists.
 * @throws {@link ManualCompactionError} for expected busy, agent-cancellation,
 * changed-span, summarization/shrink, commit-stage, or persistence failures;
 * an aborted request preserves its exact abort reason. Failed attempts remain
 * visible in the log.
 */
abstract compactNow( agent: ManualCompactAgentContext, signal: AbortSignal, sourceCommandId?: CommandId, whileBusy?: ManualCompactionWhileBusy, ): Promise<CompactionResult | null>

/**
 * Compact a balanced range of conversation nodes into a single summary node.
 * The initial system node, when present, lies outside the selected range.
 * `start` and `end` name an inclusive span by surface position, not numeric seq
 * order; replacements can make visible seqs non-monotonic. Both edges must be
 * balanced so assistant tool calls remain paired with their results. A model-
 * backed implementation forwards cancellation and rejects active, missing,
 * reversed, or unbalanced ranges. The target session is `agent.session`.
 * Its replacement user message must use {@link compactCheckpointSource} with
 * the transaction's `CompactionId`.
 * Use {@link toolPairingBalancedBefore} and {@link toolPairingBalancedAfter}
 * for the edge checks.
 *
 * @param start - first surface seq, inclusive.
 * @param end - last surface seq, inclusive.
 * @param agent - context whose session is mutated and whose routing options guide summarization.
 * @param signal - optional cancellation; model-backed implementations must forward it.
 * @throws when compaction is active or the range is missing, reversed, or unbalanced.
 * @returns the appended event seqs, summary, replaced range, and token accounting.
 */
abstract compactRegion( start: SessionSeq, end: SessionSeq, agent: CompactionAgentContext, signal?: AbortSignal, ): Promise<CompactionResult>
```

Types: [CommandId](commands.md) · [SessionSeq](session.md)

Source: [`packages/compaction/compaction/src/index.ts`](../../packages/compaction/compaction/src/index.ts)

<a id="ctxcompactionpolicy--compactionpolicy"></a>

### `ctx.compactionPolicy` — `CompactionPolicy`

Live automatic-compaction policy a host-plane plugin provides from user settings.

```ts cordis-catalog
/**
 * Whether pressure-triggered compaction runs at all; overflow recovery is unaffected.
 * @returns true while the pressure path may run, false to suspend it.
 */
isEnabled(): boolean

/**
 * Share of the model's context window (0–1) at which the next step compacts first.
 * @returns the live threshold ratio; a value outside (0, 1], or one the retained tail
 *   would not clear, is refused and the configured ratio governs instead.
 */
thresholdRatio(): number
```

Source: [`packages/compaction/compaction-basic/src/types.ts`](../../packages/compaction/compaction-basic/src/types.ts)

<a id="ctxmanualcompactiontiming--manualcompactiontiming"></a>

### `ctx.manualCompactionTiming` — `ManualCompactionTiming`

Live choice of when `/compact` runs if its agent is running a turn. A host-plane plugin that owns the user's setting provides it; a manual compaction consumer reads it once per request and passes the answer to CompactionEngine.compactNow. Without a provider a busy request is refused as `busy`.

```ts cordis-catalog
/**
 * Read the setting in force for the next request.
 * @returns the timing a request made during a running turn uses.
 */
whileBusy(): ManualCompactionWhileBusy
```

Source: [`packages/compaction/compaction/src/index.ts`](../../packages/compaction/compaction/src/index.ts)

<a id="ctxmicrocompact--microcompact"></a>

### `ctx.microcompact` — `Microcompact`

Idle microcompaction service.

```ts cordis-catalog
/**
 * Heal a crash that left the last `compaction/prune` marker without its
 * adjacent replacement. It appends an identical-content replacement for a
 * single-node marker, consuming the armed claim without losing text.
 * @param session - session whose durable tail may end at an orphan marker.
 * @returns true when a healing replacement was appended.
 */
healOrphanMarker(session: Session): boolean

/**
 * Plan one idle pass without appending or saving anything.
 * @param session - session whose durable activity and surface are inspected.
 * @param scope - agent whose tool visibility decides model readback; omitted checks the global view.
 * @param modelSelection - optional pending route for the upcoming step; overrides agent and header routes.
 * @returns planned replacements and reasons for refusals.
 */
async preview( session: Session, scope?: Agent, modelSelection?: Readonly<ModelSelection>, ): Promise<MicrocompactPreview>

/**
 * Apply a preview after it was produced from the current surface. Entries
 * whose sequence or message changed are skipped; a second apply is a no-op.
 * @param session - session whose surface is rewritten.
 * @param preview - plan returned by {@link preview}.
 * @returns landed entries and the count of stale entries.
 */
apply(session: Session, preview: MicrocompactPreview): MicrocompactResult

/**
 * Run the idle path for one pre-step. Heals an interrupted marker, plans,
 * and applies at most once per durable idle window.
 * @param agent - agent whose session is inspected.
 * @param modelSelection - optional pending route for the upcoming step; overrides agent and header routes.
 * @returns the applied result, or an empty result when this window was already attempted.
 */
async runIdle(agent: Agent, modelSelection?: Readonly<ModelSelection>): Promise<MicrocompactResult>
```

Types: [Agent](core.md) · [ModelSelection](core.md) · [Session](session.md)

Source: [`packages/compaction/compaction-microcompact/src/index.ts`](../../packages/compaction/compaction-microcompact/src/index.ts)

<a id="ctxtoolresultpruner--toolresultpruner"></a>

### `ctx.toolResultPruner` — `ToolResultPruner`

Deterministic head/middle/tail pruning for current tool-result surface nodes.

```ts cordis-catalog
/**
 * Measure text content in Unicode code points; non-text blocks cost zero.
 * @param blocks - tool-result content to measure.
 * @returns total Unicode code points across text blocks.
 */
measureContent(blocks: readonly ContentBlock[]): number

/**
 * Replace an over-budget text middle while retaining rich-block order.
 * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
 * boundary cannot split a surrogate pair. Grapheme clusters may still split.
 * @param blocks - original tool-result content.
 * @param limits - the three budgets for this call in place of the configured ones; validated like the plugin configuration.
 * @returns pruned content, or `null` when the text is within budget.
 * @throws when `limits` is not a valid configuration.
 */
pruneContent( blocks: readonly ContentBlock[], limits?: { thresholdChars: number; headChars: number; tailChars: number }, ): ContentBlock[] | null

/**
 * Prune every over-budget tool result from one stable current-surface snapshot.
 * Each replacement preserves the complete event data except for `content`,
 * cites the shadowed node so replay can recover the replacement input, and is
 * immediately preceded by a `compaction/prune` shadow-price event pricing the
 * shadowed node through the injected token meter, so pure consumers can
 * subtract it without per-node state.
 * @param session - session whose current surface is rewritten.
 * @returns landed replacements and aggregate Unicode-code-point savings.
 * @throws when the session rejects a replacement; replacements committed
 * earlier in the pass remain durable.
 */
pruneSession(session: Session): PruneResult

/**
 * Recovery-aware pruning: each replacement carries an address for its
 * complete original. The default session address writes nothing. An existing
 * spill notice is reused exactly. Only `address: 'spill'` with no notice
 * saves complete text, once per session and original sequence.
 * @param session - session whose current surface is rewritten.
 * @param options - address preference and optional spill store.
 * @returns replacements with their addresses, plus skipped replacements.
 */
async pruneSessionWithRecovery( session: Session, options: ToolResultRecoveryOptions = {}, ): Promise<RecoveryPruneResult>

/**
 * Plan a pruning pass without changing the session or saving a spill file.
 * The caller may run summary review first and apply the preview only after
 * its compaction transaction commits. A spill address with no recorded
 * notice is reported as deferred; preview invents no locator.
 * @param session - session whose current surface is measured.
 * @param options - address preference and optional spill store.
 * @returns candidate replacements, skipped candidates, and projected savings.
 */
previewSessionPrune( session: Session, options: ToolResultRecoveryOptions = {}, ): PrunePreview

/**
 * Apply a preview after the caller's summary/replacement has committed.
 * Entries whose sequence is no longer on the surface, or whose message no
 * longer matches the preview, are skipped; applying the same preview twice
 * is idempotent. A spill save happens only here, and a save failure falls
 * back to the session address or skips the entry.
 * @param session - session whose current surface is rewritten.
 * @param preview - read-only plan produced by {@link previewSessionPrune}.
 * @param options - address preference and optional spill store.
 * @returns landed replacements and counts of skipped preview entries.
 */
async applyPrunePreview( session: Session, preview: PrunePreview, options: ToolResultRecoveryOptions = {}, ): Promise<PruneApplyResult>
```

Types: [ContentBlock](llm-streaming.md) · [Session](session.md)

Source: [`packages/compaction/compaction-tool-result-pruner/src/index.ts`](../../packages/compaction/compaction-tool-result-pruner/src/index.ts)

<a id="compaction-events"></a>

### `compaction/*` events

<a id="compactionsummary-error--waterfall"></a>

#### `compaction/summary-error` — waterfall

Recover a failed summary request by synchronously recording a durable change to its selected input. Return true only after making progress; the provider re-derives and re-prices the selection before retrying. Call next() when the failure cannot be recovered. Decisions survive a later summary failure or cancellation.

```ts cordis-catalog
/**
 * Recover a failed summary request by synchronously recording a durable
 * change to its selected input. Return true only after making progress;
 * the provider re-derives and re-prices the selection before retrying.
 * Call next() when the failure cannot be recovered. Decisions survive a
 * later summary failure or cancellation.
 * @param payload.session - session containing the selected input.
 * @param payload.sourceEventSeqs - selected message events in request order.
 * @param payload.error - failure thrown by the summarizer.
 * @param payload.signal - optional compaction cancellation signal.
 * @param next - delegate to the next recovery listener.
 * @mode waterfall
 */
'compaction/summary-error'(payload: { session: Session; sourceEventSeqs: readonly SessionSeq[]; error: unknown; signal?: AbortSignal }, next: () => boolean): boolean
```

Types: [Session](session.md) · [SessionSeq](session.md)

Source: [`packages/compaction/compaction/src/index.ts`](../../packages/compaction/compaction/src/index.ts)

<a id="compactionsummary-review--waterfall"></a>

#### `compaction/summary-review` — waterfall

Review a framed summary before its replacement commits. Runs after the shrink check and before `compaction/summary` and the replacement `user/message`; a listener that accepts calls next(), and a listener that rejects returns false without calling it. A rejection closes the transaction like a summary failure: exactly one `compaction/end` carrying the error, no summary event, no replacement, no retry. The review is synchronous: a listener may reject or accept but cannot run an asynchronous model review inside the transaction.

```ts cordis-catalog
/**
 * Review a framed summary before its replacement commits. Runs after the
 * shrink check and before `compaction/summary` and the replacement
 * `user/message`; a listener that accepts calls next(), and a listener that
 * rejects returns false without calling it. A rejection closes the
 * transaction like a summary failure: exactly one `compaction/end`
 * carrying the error, no summary event, no replacement, no retry. The
 * review is synchronous: a listener may reject or accept but cannot run
 * an asynchronous model review inside the transaction.
 * @param payload - the framed summary, its source span, and the routed summarizer.
 * @param next - delegate to the next reviewer; true accepts when nobody rejects.
 * @mode waterfall
 */
'compaction/summary-review'(payload: SummaryReview, next: () => boolean): boolean
```

Source: [`packages/compaction/compaction/src/index.ts`](../../packages/compaction/compaction/src/index.ts)
<!-- END GENERATED cordis-surface -->
