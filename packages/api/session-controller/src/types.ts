/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */

import type {} from '@deepseek-ai/dsh-agent/types'
import type {
  ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType, PromptReference,
} from '@deepseek-ai/dsh-attachment/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import type { TextBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionId, SessionOrigin, SessionSeq, SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionSummaryExcluded, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import type { SessionSearchField, SessionSearchHighlightSpan, SessionSearchStreamFrame } from '@deepseek-ai/dsh-session-search/types'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

export type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Eligible latest failed turn/end for an empty prompt, or null. */
    conversationContinuation: SessionSeq | null
    /**
     * Image-intake limits enforced by the Session prompt endpoint. Boot
     * constant, excluded from Session summary payloads: every Session shares
     * it, so a list row would repeat one host-wide fact.
     */
    imageLimits: SessionProjectionSummaryExcluded<ImageAttachmentLimits>
  }
}

/**
 * Summary wire values a Session-list row carries. A `sequenced` block carries
 * every summary key computed at its `asOfSeq`; a `cached` block carries the
 * values the persisted cache holds and may omit keys or trail the Session.
 * The block omits the keys whose unit declares `summary: false`. `kind` and `asOfSeq` are independent facts: `kind` says
 * which sequence space `asOfSeq` belongs to, and therefore how a client may
 * merge the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated summary values present in the block; omitted keys remain unknown. */
  readonly values: Partial<SessionProjectionSummaryValues>
}

/** Complete projection values at an exact Session event cursor. */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; omitted keys are absent capabilities at this cut. */
  readonly values: SessionProjectionValues
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * upload on the same Session; the receipt of an image upload enters the
 * message as that image.
 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

/** Complete model selection for one Session. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  /** Current for attached Sessions; otherwise the persistence format status when reported. */
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
}

/** One ranked Session search hit with its strongest highlighted excerpt. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  /**
   * Latest title the search index holds for the Session, when it has one. A Session list that has not read the
   * Session's title yet can show this one.
   */
  readonly title?: string
  /** Field the excerpt comes from. */
  readonly field: SessionSearchField
  /** Bounded plain-text excerpt around the match. */
  readonly snippet: string
  /** Ascending, non-overlapping UTF-16 `[start, end)` intervals of `snippet` that matched. */
  readonly highlights: readonly SessionSearchHighlightSpan[]
}

/** Hits requested for the first page of a streamed Session search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A wait observation ended before a stopping state; the caller should reread. */
    'session/observation-ended': Record<string, never>
    /** No state arrived before the deadline; a timeout after a state returns its value instead. */
    'session/wait-timeout': Record<string, never>
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    /** The continuation cursor outlived the indexed generation it was issued against. */
    'session/search-cursor-stale': Record<string, never>
    'session/steer-unavailable': { readonly itemId: MessageId }
    'session/title-invalid': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/migration-required': { readonly sessionId: SessionId }
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
  }
}

/** Session-addressed request for the human-invocable skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
}

/** One skill available to the Session's human-facing composer. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Session list request. */
export interface SessionListRequest {
  readonly cursor?: string
}

/** Session list response value. */
export interface SessionListValue {
  readonly items: readonly SessionSummary[]
}

/** Which archived Sessions a streamed search returns. */
export type SessionSearchArchived = 'exclude' | 'include' | 'only'

/** Streamed Session search request. */
export interface SessionSearchStreamRequest {
  /** Search text; surrounding whitespace is ignored. */
  readonly query: string
  /** Whether archived Sessions are left out, included, or the only results. Defaults to `exclude`. */
  readonly archived?: SessionSearchArchived
  /** Request the larger bounded result window after the initial page. */
  readonly expanded?: boolean
  /** Skip previously delivered matches when fetching another bounded page. */
  readonly seen?: readonly SessionId[]
  /** Follow an existing query without starting a new discovery sweep. */
  readonly continuation?: boolean
}

/** One frame of a streamed Session search. */
export type SessionSearchFrame =
  | {
    readonly type: 'matches'
    /** Newly ranked hits, best first, continuing the order of earlier batches. */
    readonly items: readonly SessionSearchItem[]
  }
  | {
    readonly type: 'done'
    /** Whether more Sessions matched than the result bound. */
    readonly hasMore: boolean
    /** Whether this deployment has a full-text index; `false` sends no matches and is not an error. */
    readonly available: boolean
    /**
     * Whether the search covered every stored Session; `false` while some stored history is not indexed, such as during
     * the build or while archived history awaits restoration.
     */
    readonly complete: boolean
    /** Index coverage state while `complete` is `false`; store-wide counts stay on the Host. */
    readonly progress?: Pick<NonNullable<Extract<SessionSearchStreamFrame, { type: 'done' }>['progress']>, 'state'>
  }

/** One matched span inside a search excerpt, in UTF-16 code units of that excerpt. */
export interface SessionMessageMatchRange {
  /** Offset of the first matched code unit. */
  readonly start: number
  /** Length of the match in code units. */
  readonly length: number
}

/** One message-content search result addressed by the Session and event it came from. */
export interface SessionMessageSearchItem {
  /** Session that owns the matching event. */
  readonly sessionId: SessionId
  /** Event position inside that Session, which is what opens the message. */
  readonly seq: SessionSeq
  /** Bounded plain-text excerpt around the match. */
  readonly snippet: string
  /** Matched spans inside `snippet`, so a renderer need not re-find them. */
  readonly matches?: readonly SessionMessageMatchRange[]
}

/** Message-level search request, paged by the provider's own continuation cursor. */
export interface SessionMessageSearchRequest {
  /** Literal message-content query. */
  readonly query: string
  /** Continuation cursor returned by an earlier page of the same query. */
  readonly cursor?: Branded<'SessionSearchCursor'>
}

/** One message-level search page, spanning Sessions and keeping every match it admits. */
export interface SessionMessageSearchValue {
  readonly items: readonly SessionMessageSearchItem[]
  /** Continuation cursor for the next page, absent when the provider finished. */
  readonly nextCursor?: Branded<'SessionSearchCursor'>
  /**
   * Coverage of the index behind this page. `partial` means at least one
   * Session could not be read, so an empty page is not proof of absence.
   * Absent means the provider reported nothing, which is not `complete`. The
   * count covers the whole observed corpus, not the Sessions this caller sees.
   */
  readonly coverage?: {
    readonly status: 'complete' | 'partial'
    readonly skippedSessions: number
  }
}

/** Request for a Session for a new conversation. */
export interface SessionCreateRequest {
  /** Workspace the Session joins; exclusive with `cwd`. */
  readonly workspaceId?: WorkspaceId
  /** Directory the Session owns when no Workspace is named. */
  readonly cwd?: string
  /** Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted. */
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  /** The created or reused Session, which may differ from the requested `sessionId`. */
  readonly sessionId: SessionId
  /** Preset the Session runs, when the deployment composes a preset roster. */
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
  /** False asks the Host to check for required migration before forking. Defaults to true. */
  readonly allowMigration?: boolean
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  /** Client-minted identity persisted on the accepted inbox input, including empty continuation. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /** Non-whitespace text or attachments; an empty array continues an eligible failed idle Session. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
  /** Browser-owned references recorded on the accepted message source; they never count as content. */
  readonly references?: readonly PromptReference[]
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  /** Gateway permission scope only; neither Session existence nor its image references are checked. */
  readonly sessionId: SessionId
  readonly attachment: ImageAttachmentRef
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  /** Verified image reference with the supplied `name`, `originalDimensions`, and `coordinateSpace` unchanged. */
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: QueueAction
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
}

/** Idle-queue resume request: wakes the Agent to consume existing pending inbox work in order. */
export interface SessionResumeQueueRequest {
  readonly sessionId: SessionId
}

/** Receipt after resuming an idle Agent's pending queue. */
export interface SessionResumeQueueValue {
  readonly accepted: true
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Maximum paths accepted by one `probeTargets` call; a larger batch is refused before probing starts. */
export const PROBE_TARGETS_MAX_PATHS = 64

/**
 * One `probeTargets` result, in the same order as its request's `paths`.
 * `exists` is false for both ENOENT and every other stat failure alike (a
 * permission denial, a non-directory path segment, a short-circuited UNC
 * target, …) — the probe answers "clickable or not," not "why not."
 */
export interface ProbeResult {
  /** Echoes the probed path exactly as requested. */
  readonly path: string
  readonly exists: boolean
  /** Present only when `exists` is true. */
  readonly kind?: 'file' | 'dir'
}

/**
 * Batch existence/kind probe request for the three-layer clickable-reference
 * verification stage: a read-only `stat` per path, never a directory listing
 * or a content read, capped at {@link PROBE_TARGETS_MAX_PATHS} paths.
 */
export interface SessionProbeTargetsRequest {
  readonly paths: readonly string[]
}

/** `probeTargets` response value. */
export interface SessionProbeTargetsValue {
  readonly results: readonly ProbeResult[]
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /**
     * Browser prompt correlation, optional Host-validated time zone, the
     * caller that submitted the prompt, and optional Host-validated prompt
     * references. `principal` is written only for a caller other than the
     * owner, so an absent `principal` means the owner. `references` is absent
     * when none were sent; it is display and owner data, not message content:
     * the first-party provider serializers never put a user message's source
     * into a provider request, and a history tool that returns raw Session
     * events (`tool-session-query`'s `session_event_read`) exposes it inside a
     * logged `tool/result`. An owner that wants model-visible text derived
     * from it appends its own logged message from `agent/pre-step`, so every
     * model input stays reconstructable from the Session log.
     */
    'user-rpc': {
      kind: 'user'
      rpcId: SessionRequestId
      clientTimeZone?: string
      principal?: Principal
      references?: readonly PromptReference[]
    }
    /** Empty retry user message with browser prompt correlation and caller metadata. */
    'retry-rpc': { kind: 'retry'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Exact projections carry their event cut; required migration returns sequence-free cache hints. Null means absent. */
export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null

/** One raw Session event in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: SessionOrigin
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** One history-page record with compact Assistant streams embedded inside events. */
export type SessionHistoryRecord = SessionEventEntry

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/** One message-aligned backwards-history request. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /**
   * Inclusive log cut; omission selects the observed log end. A follow opening
   * reports the cut it covered so a caller can pin the same point.
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  /** Exclusive lower cut for a forward page: the page starts after this offset. */
  readonly afterSeq?: number
  readonly maxMessages?: number
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {
  readonly address: SessionAddress
  /** Request background activation; omission leaves the read passive. */
  readonly activate?: boolean
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
}

/** Complete opening window followed by ordered durable events and opted-in assistant frames. */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/**
 * Observable preparation of the Host's full-text search index.
 *
 * A search waits for this preparation before it reads anything, so a client
 * that can see it reports how long that wait still is instead of one
 * undifferentiated "searching" state. It counts preparation work and says
 * nothing about {@link SessionMessageSearchValue.coverage}.
 */
export interface SessionSearchIndexProgress {
  /**
   * `opening` while the Host opens the index, `reconciling` while it compares
   * the stored corpus with what the index holds, and `ready` once that pass
   * finished. A pass that fails reports nothing further, so the last value
   * stays published until the next search starts another one.
   */
  readonly phase: 'opening' | 'reconciling' | 'ready'
  /** Stored Sessions this pass finished deciding, the skipped ones included. */
  readonly examined: number
  /** Stored Sessions the pass must decide; `0` until the corpus listing returns. */
  readonly total: number
  /** Examined Sessions whose stored revision matched the index, so their logs were not read again. */
  readonly skipped: number
}

/** Complete live control baseline emitted once per control stream generation. */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
  /**
   * Preparation the Host's full-text search index reported before this stream
   * opened; absent when this Host runs no index or has not started one.
   */
  readonly searchIndex?: SessionSearchIndexProgress
}

/**
 * Projection changes published for one driven Session event: the Host emits one
 * update per driven event that publishes at least one client-visible view; a
 * batch append publishes only at the log's end, carrying the batch's final values.
 */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  /** Seq of the driven event: the log watermark every listed value reflects through. */
  readonly seq: number
  /**
   * One entry per client-visible key whose view the event published, in
   * registration order without duplicate keys, with the key's new value as
   * `val`: a key appears when its view changed by `Object.is` since the prior
   * publication, or when the unit is compared for the first time. A key absent
   * from `changes` is unchanged; unlike a baseline, absence does not mean an
   * absent capability.
   */
  readonly changes: readonly { readonly key: string; readonly val: SessionProjectionValue }[]
}

/**
 * Host-wide live state stream. Each generation starts with exactly one baseline.
 *
 * A `search-index` frame is Host-wide rather than Session-scoped, so it is
 * delivered to every subscriber that may search.
 */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)
  | { readonly type: 'search-index'; readonly value: SessionSearchIndexProgress }

/** One pending live-Agent inbox item, preserving placement and content order. */
export interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

/** State-owned classification of pending forwarded Remote events. */
export type SessionPendingInput = 'approval' | 'question' | 'other'

/** Passive Session state; a missing live Agent has no readable queue. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  /**
   * Pending Remote requests sampled when this state was read. A pending change alone does not
   * trigger `observeState`; `wait` refreshes on its own interval.
   */
  readonly pendingInput: readonly SessionPendingInput[]
}

/** Session identity for a passive state read or subscription. */
export interface SessionStateRequest {
  readonly sessionId: SessionId
}

/** Wait bounds and assistant output window; timeout omission uses the fixed 30-second default. */
export interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number
  /** Exclusive output cursor; omission includes all available assistant records. */
  readonly afterSeq?: number
  /** Positive assistant-record limit; omission uses the history message budget. */
  readonly maxMessages?: number
}

/** Assistant messages after afterSeq through the stopping state's cursor, newest first. */
export interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  /** More eligible assistant messages exist in the selected interval. */
  readonly truncated: boolean
}

/** A stopping condition, the last complete passive state and its bounded assistant output. */
export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}

/**
 * One `session.events` page with its inclusive cut:
 * the supplied `throughSeq`, otherwise the log end it was read at.
 */
export interface SessionEventsPage extends SessionPage {
  readonly cursor: number
  /**
   * Whether events exist after this page and before the cut. Absent on pages
   * written before forward paging existed, which is read as "no newer".
   */
  readonly hasNewer?: boolean
}

/** Address for a passive event subscription. */
export interface SessionObserveEventRequest {
  readonly address: SessionAddress
}

/** Readiness confirms subscription only; event continuity starts with the first delivered event. */
export type SessionEventFrame =
  | { readonly type: 'ready' }
  | SessionEventEntry

/** Projection changes published for one driven event of the observed Session. */
export type SessionProjectionChange = { readonly type: 'projection' } & Omit<SessionProjectionUpdate, 'sessionId'>

/** Subscription readiness without a baseline, followed by one change frame per driven event. */
export type SessionProjectionFrame =
  | { readonly type: 'ready' }
  | SessionProjectionChange

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     */
    'api-session/removed'(sessionId: SessionId): void
    /**
     * One Agent changed running state.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     */
    'api-session/status'(sessionId: SessionId, running: boolean): void
    /**
     * One user-authored durable message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - durable message time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue
