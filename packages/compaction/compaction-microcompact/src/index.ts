/**
 * Opt-in idle microcompaction: clear old completed text tool results into
 * `{sessionId, seq}` pointers after a long durable inactivity gap.
 *
 * The pass is deliberately separate from pressure compaction and from the
 * oversized-result spill preview. It never calls a model, never saves new
 * spill text, and only runs when a model-facing `session_event_read` (or an
 * explicit host-only readback choice) can resolve the pointer.
 *
 * @module @deepseek-ai/dsh-compaction-microcompact
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { originalToolResultSeq, recoveryNotice } from '@deepseek-ai/dsh-compaction'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
// Type-only privileges for optional sibling services.
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tools'
import { DEFAULTS, resolveConfig } from './config.ts'
import type { MicrocompactConfig, ResolvedMicrocompactConfig } from './config.ts'

export type { MicrocompactConfig, ResolvedMicrocompactConfig } from './config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    microcompact: Microcompact
  }
}

/** Why one preview refused to produce any replacement. */
export type MicrocompactSkipReason =
  | 'disabled'
  | 'upstream-managed'
  | 'no-readback'
  | 'active-compaction'
  | 'active-job'
  | 'active-subagent'
  | 'not-idle'
  | 'below-count'
  | 'below-tokens'
  | 'no-candidates'

/** One skipped candidate or one whole-pass skip. */
export interface MicrocompactSkip {
  /** Candidate sequence, absent for a whole-pass skip. */
  readonly seq?: SessionSeq
  /** Why it was skipped. */
  readonly reason: MicrocompactSkipReason
}

/** One planned replacement. */
export interface MicrocompactEntry {
  /** Current surface node that will be shadowed. */
  readonly originalSeq: SessionSeq
  /** Original event sequence an address notice points at. */
  readonly addressSeq: SessionSeq
  /** Exact current message apply must still find. */
  readonly original: ToolResultMessage
  /** Replacement message containing only the address notice. */
  readonly replacement: ToolResultMessage
  /** Estimated tokens of the original message. */
  readonly tokens: number
  /** Net estimated tokens removed (original minus replacement). */
  readonly savings: number
}

/** Read-only idle-pass plan. */
export interface MicrocompactPreview {
  /** Replacement messages in surface order. */
  readonly entries: readonly MicrocompactEntry[]
  /** Candidates and whole-pass refusals. */
  readonly skipped: readonly MicrocompactSkip[]
  /** Estimated tokens the entries would remove. */
  readonly reclaimableTokens: number
  /** Durable inactivity observed by this pass, in seconds. */
  readonly idleSeconds: number
}

/** Outcome of applying one preview. */
export interface MicrocompactResult {
  /** Landed entries in apply order. */
  readonly cleared: readonly MicrocompactEntry[]
  /** Entries skipped because the surface or content changed. */
  readonly skipped: number
}

interface Candidate {
  readonly seq: SessionSeq
  readonly addressSeq: SessionSeq
  readonly message: ToolResultMessage
  readonly name: string
}

interface IdleInfo {
  readonly previousActivitySeq: SessionSeq
  readonly currentUserSeq: SessionSeq
  readonly idleMs: number
}

/** Idle microcompaction service. */
export class Microcompact extends Service {
  // The shadow-price event needs the same estimator the token meter publishes.
  static inject = ['tokenMeter']

  static Config: z<MicrocompactConfig> = z.object({
    enabled: z.boolean().default(DEFAULTS.enabled),
    minIdleSeconds: z.number().step(1).min(0).default(DEFAULTS.minIdleSeconds),
    keepRecentToolUses: z.number().step(1).min(0).default(DEFAULTS.keepRecentToolUses),
    minClearableToolUses: z.number().step(1).min(0).default(DEFAULTS.minClearableToolUses),
    clearAtLeastTokens: z.number().step(1).min(0).default(DEFAULTS.clearAtLeastTokens),
    maxClearPerRun: z.number().step(1).min(0).default(DEFAULTS.maxClearPerRun),
    keepErrors: z.boolean().default(DEFAULTS.keepErrors),
    allowHostOnlyReadback: z.boolean().default(DEFAULTS.allowHostOnlyReadback),
    excludeTools: z.array(z.string()).default([...DEFAULTS.excludeTools]),
  })

  /** Resolved immutable settings. */
  readonly config: ResolvedMicrocompactConfig

  /** One idle window is attempted at most once in this process lifecycle. */
  private readonly attemptedIdle = new WeakMap<Session, string>()

  constructor(ctx: Context, config: MicrocompactConfig = {}) {
    super(ctx, 'microcompact')
    this.config = resolveConfig(config)
    // The idle pass is cheap and model-free; prepending guarantees it runs
    // before pressure compaction regardless of composition row order.
    ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
      if (!this.config.enabled || signal.aborted) return next()
      try {
        await this.runIdle(agent, modelSelection)
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`idle microcompact failed: ${message}; continuing the turn`)
      }
      return next()
    }, { prepend: true })
  }

  /**
   * Heal a crash that left the last `compaction/prune` marker without its
   * adjacent replacement. It appends an identical-content replacement for a
   * single-node marker, consuming the armed claim without losing text.
   * @param session - session whose durable tail may end at an orphan marker.
   * @returns true when a healing replacement was appended.
   */
  healOrphanMarker(session: Session): boolean {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing synchronous history read; migration deferred for this pack.
    const events = session.snapshotEvents()
    let index = events.length - 1
    while (index >= 0 && events[index]?.type === 'session/end-seed') index -= 1
    const last = events[index]
    if (last?.type !== 'compaction/prune') return false
    if (last.data.shadowedSeqs.length !== 1) return false
    const seq = last.data.shadowedSeqs[0]
    if (seq === undefined || !session.surface.nodes.includes(seq)) return false
    const event = events[seq]
    if (event?.type !== 'tool/result') return false
    const message = session.deriveEventMessage(event)
    if (message === null || message.role !== 'tool') return false
    session.append('tool/result', {
      ...event.data,
      message: { ...message, content: message.content },
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    return true
  }

  /**
   * Plan one idle pass without appending or saving anything.
   * @param session - session whose durable activity and surface are inspected.
   * @param scope - agent whose tool visibility decides model readback; omitted checks the global view.
   * @param modelSelection - optional pending route for the upcoming step; overrides agent and header routes.
   * @returns planned replacements and reasons for refusals.
   */
  async preview(
    session: Session,
    scope?: Agent,
    modelSelection?: Readonly<ModelSelection>,
  ): Promise<MicrocompactPreview> {
    if (!this.config.enabled) return empty('disabled')
    const target = resolveTargetRoute(session, scope, modelSelection)
    if (this.ctx.tokenMeter.upstreamCompaction(session, target).active) {
      return empty('upstream-managed')
    }
    if (!this.readbackAvailable(scope)) return empty('no-readback')
    const events = await session.readEvents()
    if (this.hasActiveCompaction(events)) return empty('active-compaction')
    if (this.hasActiveJob(session, events)) return empty('active-job')
    if (await this.hasActiveSubagent(session, events)) return empty('active-subagent')
    const idle = this.idleInfo(events)
    if (idle === null) return empty('not-idle')

    const candidates = this.candidates(session, events)
    if (candidates.length < this.config.minClearableToolUses) {
      return { ...empty('below-count'), idleSeconds: Math.round(idle.idleMs / 1000) }
    }
    const selected = candidates.slice(0, this.config.maxClearPerRun)
    if (selected.length === 0) return { ...empty('no-candidates'), idleSeconds: Math.round(idle.idleMs / 1000) }
    const entries: MicrocompactEntry[] = []
    for (const candidate of selected) {
      const notice = recoveryNotice({
        kind: 'session',
        sessionId: session.header.id,
        seq: candidate.addressSeq,
      })
      const replacement = freezeMessage<ToolResultMessage>({
        ...candidate.message,
        content: [{ type: 'text', text: notice }],
      })
      const tokens = this.ctx.tokenMeter.estimateMessage(candidate.message)
      const savings = Math.max(0, tokens - this.ctx.tokenMeter.estimateMessage(replacement))
      entries.push({
        originalSeq: candidate.seq,
        addressSeq: candidate.addressSeq,
        original: candidate.message,
        replacement,
        tokens,
        savings,
      })
    }
    const reclaimableTokens = entries.reduce((total, entry) => total + entry.savings, 0)
    if (reclaimableTokens < this.config.clearAtLeastTokens) {
      return { ...empty('below-tokens'), idleSeconds: Math.round(idle.idleMs / 1000) }
    }
    return {
      entries,
      skipped: [],
      reclaimableTokens,
      idleSeconds: Math.round(idle.idleMs / 1000),
    }
  }

  /**
   * Apply a preview after it was produced from the current surface. Entries
   * whose sequence or message changed are skipped; a second apply is a no-op.
   * @param session - session whose surface is rewritten.
   * @param preview - plan returned by {@link preview}.
   * @returns landed entries and the count of stale entries.
   */
  apply(session: Session, preview: MicrocompactPreview): MicrocompactResult {
    const cleared: MicrocompactEntry[] = []
    let skipped = 0
    for (const entry of preview.entries) {
      if (!session.surface.nodes.includes(entry.originalSeq)) {
        skipped += 1
        continue
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing synchronous history read; migration deferred for this pack.
      const event = session.eventAt(entry.originalSeq)
      if (event?.type !== 'tool/result') {
        skipped += 1
        continue
      }
      const current = session.deriveEventMessage(event)
      if (current === null || current.role !== 'tool'
        || current.id !== entry.original.id
        || current.source.callId !== entry.original.source.callId
        || current.isError !== entry.original.isError
        || !deepEqualJson(current.content, entry.original.content)) {
        skipped += 1
        continue
      }
      const tokens = this.ctx.tokenMeter.estimateMessage(current)
      session.append('compaction/prune', {
        shadowedRange: { start: entry.originalSeq, end: entry.originalSeq },
        shadowedSeqs: [entry.originalSeq],
        shadowedTokenCount: tokens,
      })
      session.append('tool/result', {
        ...event.data,
        message: entry.replacement,
      }, {
        surfaceOp: { op: 'replace', startSeq: entry.originalSeq, endSeq: entry.originalSeq },
        sourceEventSeqs: [entry.originalSeq],
      })
      cleared.push(entry)
    }
    return { cleared, skipped }
  }

  /**
   * Run the idle path for one pre-step. Heals an interrupted marker, plans,
   * and applies at most once per durable idle window.
   * @param agent - agent whose session is inspected.
   * @param modelSelection - optional pending route for the upcoming step; overrides agent and header routes.
   * @returns the applied result, or an empty result when this window was already attempted.
   */
  async runIdle(agent: Agent, modelSelection?: Readonly<ModelSelection>): Promise<MicrocompactResult> {
    if (!this.config.enabled) return { cleared: [], skipped: 0 }
    const session = agent.session
    const target = resolveTargetRoute(session, agent, modelSelection)
    if (this.ctx.tokenMeter.upstreamCompaction(session, target).active) {
      return { cleared: [], skipped: 0 }
    }
    if (!this.readbackAvailable(agent)) return { cleared: [], skipped: 0 }
    const initialEvents = await session.readEvents()
    if (this.hasActiveCompaction(initialEvents)) return { cleared: [], skipped: 0 }
    if (this.hasActiveJob(session, initialEvents) || await this.hasActiveSubagent(session, initialEvents)) {
      return { cleared: [], skipped: 0 }
    }
    const healed = this.healOrphanMarker(session)
    if (healed) {
      this.ctx.logger.info('idle microcompact: healed an interrupted compaction/prune marker')
    }
    const events = healed ? await session.readEvents() : initialEvents
    const idle = this.idleInfo(events)
    if (idle === null) return { cleared: [], skipped: 0 }
    const key = `${String(idle.previousActivitySeq)}:${String(idle.currentUserSeq)}`
    if (this.attemptedIdle.get(session) === key) return { cleared: [], skipped: 0 }
    let preview: MicrocompactPreview
    try {
      preview = await this.preview(session, agent, modelSelection)
    } finally {
      this.attemptedIdle.set(session, key)
    }
    if (preview.entries.length === 0) return { cleared: [], skipped: 0 }
    return this.apply(session, preview)
  }

  /** Whether a model-facing readback tool is currently visible. */
  private readbackAvailable(scope?: Agent): boolean {
    if (this.config.allowHostOnlyReadback) return true
    const tools = this.ctx.get('tools')
    return tools?.get('session_event_read', scope) !== undefined
  }

  /** Whether a compaction bracket is still open. */
  private hasActiveCompaction(events: readonly SessionEvent[]): boolean {
    let open = false
    for (const event of events) {
      if (event.type === 'compaction/start') open = true
      if (event.type === 'compaction/end') open = false
    }
    return open
  }

  /** Whether this session still owns a running or unsettled job. */
  private hasActiveJob(session: Session, events: readonly SessionEvent[]): boolean {
    const durable = this.durableActiveJob(events)
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined) return durable
    try {
      const live = jobs.list(session.header.id).some(job => job.status === 'running' || job.status === 'stopping')
      // A live list can be empty after a restart while the current lifecycle's
      // durable registration still has no settlement. Trust the union, not the
      // live view alone.
      return live || durable
    } catch {
      return true
    }
  }

  /** Unsettled job registrations in the current lifecycle (after the newest restart boundary). */
  private durableActiveJob(events: readonly SessionEvent[]): boolean {
    let boundary = 0
    for (const [index, event] of events.entries()) {
      if (event.type === 'session/end-seed') boundary = index + 1
    }
    const active = new Set<string>()
    for (let index = boundary; index < events.length; index += 1) {
      const event = events[index]
      if (event?.type === 'job/registered') active.add(event.data.jobId)
      if (event?.type === 'job/settled') active.delete(event.data.jobId)
    }
    return active.size > 0
  }

  /** Whether a direct child is active or cannot be proven inactive. */
  private async hasActiveSubagent(session: Session, events: readonly SessionEvent[]): Promise<boolean> {
    const subagents = this.ctx.get('subagent') as SubagentRuntime | undefined
    const sessions = this.ctx.get('sessions')
    if (subagents !== undefined) {
      let rows: Awaited<ReturnType<SubagentRuntime['listDescendants']>>
      try {
        rows = await subagents.listDescendants(session.header.id)
      } catch {
        return true
      }
      // A diagnostic branch is unreadable catalog state, so its children
      // cannot be proven inactive; direct children are the depth-one rows.
      if (rows.some(row => row.kind === 'diagnostic')) return true
      const children = rows.filter(row => row.kind === 'child' && row.depth === 1)
      if (children.length === 0) return false
      if (sessions === undefined) return true
      try {
        for (const child of children) {
          const childSession = sessions.get(child.id)
          // A catalog child whose Session is not loaded is unknown, not finished.
          if (childSession === undefined) return true
          if (hasOpenTurn(await childSession.readEvents())) return true
        }
        return false
      } catch {
        return true
      }
    }
    // No live catalog service: durable catalog evidence makes the child state
    // unknown, so refuse to clear rather than guessing it inactive.
    return this.durableSubagentEvidence(events)
  }

  /** Current-lifecycle catalog entries when no live subagent service is mounted. */
  private durableSubagentEvidence(events: readonly SessionEvent[]): boolean {
    let boundary = 0
    for (const [index, event] of events.entries()) {
      if (event.type === 'session/end-seed') boundary = index + 1
    }
    return events.slice(boundary).some(event => event.type === 'subagent/catalog')
  }

  /** Latest durable activity before the current turn, measured against its real user message. */
  private idleInfo(events: readonly SessionEvent[]): IdleInfo | null {
    let turnStart = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'turn/start') {
        turnStart = index
        break
      }
    }
    if (turnStart <= 0) return null
    const previous = events[turnStart - 1]
    const user = events.slice(turnStart).find(event => (
      event.type === 'user/message' && event.data.source.kind === 'user'
    ))
    if (previous === undefined || user === undefined) return null
    const idleMs = user.time - previous.time
    if (idleMs < this.config.minIdleSeconds * 1000) return null
    return { previousActivitySeq: previous.seq, currentUserSeq: user.seq, idleMs }
  }

  /** Select old text results after keep-recent and every exclusion. */
  private candidates(session: Session, events: readonly SessionEvent[]): Candidate[] {
    const calls = new Map<string, string>()
    const bySeq = new Map<SessionSeq, SessionEvent>()
    for (const event of events) {
      bySeq.set(event.seq, event)
      if (event.type === 'tool/call') calls.set(String(event.data.callId), event.data.name)
    }
    const completed: Array<{ seq: SessionSeq; message: ToolResultMessage; name: string }> = []
    for (const seq of session.surface.nodes) {
      const event = bySeq.get(seq)
      if (event?.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      if (message === null || message.role !== 'tool') continue
      const name = calls.get(String(message.source.callId))
      if (name === undefined) continue
      completed.push({ seq, message, name })
    }
    const recent = new Set<string>()
    for (let index = completed.length - 1; index >= 0 && recent.size < this.config.keepRecentToolUses; index -= 1) {
      const item = completed[index]
      if (item === undefined) break
      recent.add(String(item.message.source.callId))
    }
    return completed
      .filter(item => !recent.has(String(item.message.source.callId)))
      .filter(item => !this.config.excludeTools.includes(item.name))
      .filter(item => !(this.config.keepErrors && item.message.isError))
      .filter(item => item.message.content.every(block => block.type === 'text'))
      .filter(item => !isClearNotice(item.message.content))
      .map(item => ({
        seq: item.seq,
        addressSeq: originalToolResultSeq(session, item.seq) ?? item.seq,
        message: item.message,
        name: item.name,
      }))
  }
}

/** Complete provider/model target pair for upstream-compaction lookup. */
interface TargetRoute {
  readonly provider: string
  readonly model: string
}

/** Detach a route naming both provider and model; any partial value returns undefined. */
function completeRoute(
  route: { readonly provider?: string; readonly model?: string } | undefined,
): TargetRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/** Resolve the active route from the step selection, agent model, or durable request header. */
function resolveTargetRoute(
  session: Session,
  scope?: Agent,
  modelSelection?: Readonly<ModelSelection>,
): TargetRoute | undefined {
  const model: Agent['model'] | undefined = scope?.model
  return completeRoute(modelSelection)
    ?? completeRoute(model?.current())
    ?? completeRoute(session.requestHeader()?.config)
}

/** True when every block carries text and the joined text is an existing notice. */
function isClearNotice(blocks: readonly ContentBlock[]): boolean {
  const text = blocks.map(block => block.type === 'text' ? block.text : '').join('')
  return text.includes('Old tool result cleared.') || text.includes('Middle pruned.')
}

/** True while a child session has an unmatched turn/start. */
function hasOpenTurn(events: readonly SessionEvent[]): boolean {
  let open = false
  for (const event of events) {
    if (event.type === 'turn/start') open = true
    if (event.type === 'turn/end') open = false
  }
  return open
}

/** Empty preview carrying one refusal reason. */
function empty(reason: MicrocompactSkipReason): MicrocompactPreview {
  return { entries: [], skipped: [{ reason }], reclaimableTokens: 0, idleSeconds: 0 }
}

export default Microcompact
