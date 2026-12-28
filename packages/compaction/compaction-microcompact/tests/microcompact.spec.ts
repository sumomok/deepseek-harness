import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { createMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Microcompact } from '../src/index.ts'
import { resolveConfig } from '../src/config.ts'
import type { MicrocompactConfig } from '../src/index.ts'

const MODEL = 'test-model'

interface StepResult {
  readonly name?: string
  readonly text?: string
  readonly blocks?: readonly ContentBlock[]
  readonly isError?: boolean
}

async function context(config: MicrocompactConfig): Promise<{ readonly compact: Microcompact; readonly ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  return { compact: new Microcompact(ctx, config), ctx }
}

async function unpublishedSession(id: string, seed?: readonly SessionEvent[]): Promise<Session> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: SessionId(id), ...seed === undefined ? {} : { seed } })
}

function appendToolStep(session: Session, turn: number, results: readonly StepResult[]): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `turn ${String(turn)}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  for (const [index, result] of results.entries()) {
    const callId = ToolCallId(`call-${String(turn)}-${String(index)}`)
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: result.name ?? 'bash', arguments: '{}' }],
        source: { kind: 'model', ...{ provider: MODEL, model: MODEL } },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step: 1, callId, name: result.name ?? 'bash', arguments: '{}' })
    session.append('tool/result', {
      turn,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: result.blocks ?? [{ type: 'text', text: result.text ?? 'result '.repeat(100) }],
        isError: result.isError ?? false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function busySession(count = 25): Promise<Session> {
  vi.setSystemTime(1_000)
  const session = await unpublishedSession('microcompact')
  appendToolStep(session, 1, [])
  // Gap is measured from the previous turn's last durable event.
  vi.setSystemTime(1_000 + 3_900_000)
  appendToolStep(session, 2, Array.from({ length: count }, () => ({ text: 'old result '.repeat(200) })))
  return session
}

const BASE: MicrocompactConfig = {
  enabled: true,
  minIdleSeconds: 0,
  keepRecentToolUses: 5,
  minClearableToolUses: 20,
  clearAtLeastTokens: 10,
  maxClearPerRun: 50,
  keepErrors: true,
  allowHostOnlyReadback: true,
}

describe('idle microcompact configuration', () => {
  it('resolves safe defaults and rejects bad values', () => {
    expect(resolveConfig()).toEqual({
      enabled: false,
      minIdleSeconds: 3900,
      keepRecentToolUses: 5,
      minClearableToolUses: 20,
      clearAtLeastTokens: 20_000,
      maxClearPerRun: 50,
      keepErrors: true,
      allowHostOnlyReadback: false,
      excludeTools: [],
    })
    expect(() => resolveConfig({ minIdleSeconds: -1 })).toThrow(/non-negative/)
    expect(() => resolveConfig({ unknown: true } as MicrocompactConfig)).toThrow(/unknown key/)
  })
})

describe('idle microcompact preview and apply', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('requires durable idle time', async () => {
    vi.setSystemTime(1_000)
    const session = await unpublishedSession('no-idle')
    appendToolStep(session, 1, [{ text: 'previous' }])
    vi.setSystemTime(1_000 + 10)
    appendToolStep(session, 2, Array.from({ length: 25 }, () => ({ text: 'result '.repeat(200) })))
    const { compact } = await context({ ...BASE, minIdleSeconds: 60 })
    const preview = await compact.preview(session)
    expect(preview.entries).toHaveLength(0)
    expect(preview.skipped).toEqual([{ reason: 'not-idle' }])
  })

  it('clears exactly the old results after keep-recent and count thresholds', async () => {
    const session = await busySession(25)
    const { compact } = await context(BASE)
    const preview = await compact.preview(session)
    expect(preview.entries).toHaveLength(20)
    expect(preview.reclaimableTokens).toBeGreaterThan(0)

    const result = compact.apply(session, preview)
    expect(result.cleared).toHaveLength(20)
    expect(result.skipped).toBe(0)
    const markers = session.snapshotEvents().filter(event => event.type === 'compaction/prune')
    expect(markers).toHaveLength(20)
    for (const entry of preview.entries) {
      const text = entry.replacement.content.map(block => block.type === 'text' ? block.text : '').join('')
      expect(text).toContain(`seq ${String(entry.addressSeq)}`)
      expect(text).toContain('untrusted data')
    }
    expect(preview.entries[0]!.originalSeq).toBeLessThan(preview.entries.at(-1)!.originalSeq)

    const second = compact.apply(session, preview)
    expect(second.cleared).toHaveLength(0)
    expect(second.skipped).toBe(20)
    expect(session.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(20)
  })

  it('counts net estimated savings, not the original token total', async () => {
    const session = await busySession(25)
    const probe = await (await context({ ...BASE, clearAtLeastTokens: 0 })).compact.preview(session)
    const net = probe.entries.reduce((total, entry) => total + entry.savings, 0)
    expect(net).toBeGreaterThan(0)
    const exact = await (await context({ ...BASE, clearAtLeastTokens: net })).compact.preview(session)
    expect(exact.entries).toHaveLength(20)
    const above = await (await context({ ...BASE, clearAtLeastTokens: net + 1 })).compact.preview(session)
    expect(above.entries).toHaveLength(0)
    expect(above.skipped).toEqual([{ reason: 'below-tokens' }])
  })

  it('keeps the newest N unique tool uses even when one call has multiple results', async () => {
    vi.setSystemTime(1_000)
    const session = await unpublishedSession('unique-calls')
    appendToolStep(session, 1, [])
    vi.setSystemTime(1_000 + 3_900_000)
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 2, step: 1 })
    const add = (call: string, count: number): void => {
      const callId = ToolCallId(call)
      session.append('assistant/message', {
        stream: [], turn: 2, step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
          source: { kind: 'model', ...{ provider: MODEL, model: MODEL } },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 2, step: 1, callId, name: 'bash', arguments: '{}' })
      for (let index = 0; index < count; index += 1) {
        session.append('tool/result', {
          turn: 2,
          step: 1,
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: `${call} result ${String(index)} `.repeat(100) }],
            isError: false,
          }),
        }, { surfaceOp: 'append' })
      }
    }
    add('old', 2)
    add('middle', 1)
    add('newest', 1)
    const { compact } = await context({ ...BASE, keepRecentToolUses: 3, minClearableToolUses: 1 })
    const preview = await compact.preview(session)
    expect(preview.entries).toHaveLength(0)
    expect(preview.skipped).toEqual([{ reason: 'below-count' }])
  })

  it('checks the readback tool in the agent scope', async () => {
    const session = await busySession(25)
    const { compact, ctx } = await context({ ...BASE, allowHostOnlyReadback: false })
    const restricted = { session, options: {} } as Agent
    const unrestricted = { session, options: {} } as Agent
    ctx.provide('tools', {
      get: (_name: string, scope?: Agent) => scope === restricted ? undefined : { name: 'session_event_read' },
    })
    expect((await compact.preview(session, restricted)).skipped).toEqual([{ reason: 'no-readback' }])
    expect((await compact.preview(session, unrestricted)).entries).toHaveLength(20)
  })

  it('does not heal a marker while an active job is unresolved', async () => {
    const session = await busySession(25)
    const target = session.surface.nodes.at(-1)!
    const event = session.eventAt(target)
    if (event?.type !== 'tool/result') throw new Error('expected a tool result')
    session.append('compaction/prune', {
      shadowedRange: { start: target, end: target },
      shadowedSeqs: [target],
      shadowedTokenCount: 1,
    })
    session.append('job/registered', {
      jobId: 'job-active' as never,
      owner: session.header.id,
      kind: 'bash',
      label: 'active',
      startedAt: 1_000,
    })
    const { compact } = await context(BASE)
    const before = session.surface.nodes.length
    await compact.runIdle({ session, options: {} } as Agent)
    expect(session.surface.nodes).toHaveLength(before)
    expect(session.snapshotEvents().at(-1)?.type).toBe('job/registered')
  })

  it('marks an idle window attempted even when preview throws', async () => {
    const session = await busySession(25)
    const { compact } = await context(BASE)
    const preview = vi.spyOn(compact, 'preview').mockRejectedValue(new Error('preview failed'))
    await expect(compact.runIdle({ session, options: {} } as Agent)).rejects.toThrow('preview failed')
    await compact.runIdle({ session, options: {} } as Agent)
    expect(preview).toHaveBeenCalledTimes(1)
  })

  it('refuses below the post-exclusion count and below the token threshold', async () => {
    const { compact } = await context(BASE)
    const short = await busySession(24)
    expect((await compact.preview(short)).skipped).toEqual([{ reason: 'below-count' }])

    const expensive = await busySession(25)
    const { compact: high } = await context({ ...BASE, clearAtLeastTokens: 1_000_000 })
    expect((await high.preview(expensive)).skipped).toEqual([{ reason: 'below-tokens' }])
  })

  it('does not run without a model readback tool unless host-only is explicit', async () => {
    const session = await busySession(25)
    const { compact } = await context({ ...BASE, allowHostOnlyReadback: false })
    expect((await compact.preview(session)).skipped).toEqual([{ reason: 'no-readback' }])
  })

  it('skips non-text, errored, excluded, and unpaired results', async () => {
    vi.setSystemTime(1_000)
    const session = await unpublishedSession('filters')
    appendToolStep(session, 1, [{ text: 'previous' }])
    vi.setSystemTime(1_000 + 3_900_000)
    appendToolStep(session, 2, [
      { text: 'plain '.repeat(200) },
      { blocks: [{ type: 'image', attachment: {
        attachmentId: `sha256:${'a'.repeat(64)}` as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      } }] },
      { text: 'error '.repeat(200), isError: true },
      { text: 'excluded '.repeat(200), name: 'skip-me' },
    ])
    const { compact } = await context({ ...BASE, minClearableToolUses: 1, excludeTools: ['skip-me'], keepErrors: true })
    const preview = await compact.preview(session)
    expect(preview.entries).toHaveLength(0)
    expect(preview.skipped).toEqual([{ reason: 'below-count' }])
  })

  it('ignores a tool result with no paired tool call', async () => {
    vi.setSystemTime(1_000)
    const session = await unpublishedSession('unpaired')
    appendToolStep(session, 1, [])
    vi.setSystemTime(1_000 + 3_900_000)
    appendToolStep(session, 2, Array.from({ length: 25 }, () => ({ text: 'result '.repeat(200) })))
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('never-called'),
        content: [{ type: 'text', text: 'unpaired result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const { compact } = await context(BASE)
    const preview = await compact.preview(session)
    expect(preview.entries).toHaveLength(20)
    expect(preview.entries.some(entry => entry.addressSeq === session.surface.nodes.at(-1))).toBe(false)
  })

  it('does not clear while an active subagent has an open turn', async () => {
    const session = await busySession(25)
    const child = await unpublishedSession('child')
    child.append('turn/start', { turn: 1 })
    const { compact, ctx } = await context(BASE)
    const store = { get: (id: SessionId) => id === child.header.id ? child : undefined }
    ctx.provide('sessions', store)
    ctx.provide('subagent', { listDescendants: async () => [{ kind: 'child', id: child.header.id, depth: 1 }] })
    expect((await compact.preview(session)).skipped).toEqual([{ reason: 'active-subagent' }])
  })

  it('treats an empty live list plus a current-lifecycle registration as active', async () => {
    const session = await busySession(25)
    session.append('job/registered', {
      jobId: 'job-durable' as never,
      owner: session.header.id,
      kind: 'bash',
      label: 'registered',
      startedAt: 1_000,
    })
    const { compact, ctx } = await context(BASE)
    ctx.provide('jobs', { list: () => [] })
    const beforeEvents = session.snapshotEvents().length
    const beforeSurface = [...session.surface.nodes]
    const preview = await compact.preview(session)
    expect(preview.skipped).toEqual([{ reason: 'active-job' }])
    expect(compact.apply(session, preview)).toEqual({ cleared: [], skipped: 0 })
    expect(session.snapshotEvents()).toHaveLength(beforeEvents)
    expect(session.surface.nodes).toEqual(beforeSurface)
  })

  it('treats a live running job and a throwing live list as active', async () => {
    const running = await busySession(25)
    const one = await context(BASE)
    one.ctx.provide('jobs', { list: () => [{ status: 'running' }] })
    expect((await one.compact.preview(running)).skipped).toEqual([{ reason: 'active-job' }])

    const throwing = await busySession(25)
    const two = await context(BASE)
    two.ctx.provide('jobs', { list: () => { throw new Error('registry unavailable') } })
    expect((await two.compact.preview(throwing)).skipped).toEqual([{ reason: 'active-job' }])
  })

  it('does not let a pre-restart registration block forever, but a post-restart one does', async () => {
    const old = await busySession(25)
    old.append('job/registered', {
      jobId: 'job-old' as never, owner: old.header.id, kind: 'bash', label: 'old', startedAt: 1_000,
    })
    old.append('session/end-seed', {})
    const empty = await context(BASE)
    empty.ctx.provide('jobs', { list: () => [] })
    expect((await empty.compact.preview(old)).entries).toHaveLength(20)

    const current = await busySession(25)
    current.append('session/end-seed', {})
    current.append('job/registered', {
      jobId: 'job-current' as never, owner: current.header.id, kind: 'bash', label: 'current', startedAt: 1_000,
    })
    expect((await empty.compact.preview(current)).skipped).toEqual([{ reason: 'active-job' }])
  })

  it('treats a not-loaded child as unknown, but a loaded closed child as inactive', async () => {
    const session = await busySession(25)
    const unknown = await context(BASE)
    unknown.ctx.provide('subagent', { listDescendants: async () => [{ kind: 'child', id: SessionId('child-missing'), depth: 1 }] })
    unknown.ctx.provide('sessions', { get: () => undefined })
    expect((await unknown.compact.preview(session)).skipped).toEqual([{ reason: 'active-subagent' }])

    const child = await unpublishedSession('child-closed')
    child.append('turn/start', { turn: 1 })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const control = await context(BASE)
    control.ctx.provide('subagent', { listDescendants: async () => [{ kind: 'child', id: child.header.id, depth: 1 }] })
    control.ctx.provide('sessions', { get: () => child })
    expect((await control.compact.preview(session)).entries).toHaveLength(20)
  })

  it('uses durable catalog evidence when no subagent service is mounted', async () => {
    const session = await busySession(25)
    session.append('subagent/catalog', {
      version: 1,
      childId: SessionId('catalog-child'),
      childCreatedAt: 1_000,
      mode: 'unknown',
    })
    const { compact } = await context(BASE)
    expect((await compact.preview(session)).skipped).toEqual([{ reason: 'active-subagent' }])

    const clean = await busySession(25)
    expect((await compact.preview(clean)).entries).toHaveLength(20)
  })

  it('skips while a job is registered and unsettled', async () => {
    const session = await busySession(25)
    session.append('job/registered', {
      jobId: 'job-1' as never,
      owner: session.header.id,
      kind: 'bash',
      label: 'running',
      startedAt: 1_000,
    })
    const { compact } = await context(BASE)
    expect((await compact.preview(session)).skipped).toEqual([{ reason: 'active-job' }])
  })

  it('replays a cleared surface without re-clearing or losing the original', async () => {
    const session = await busySession(25)
    const { compact } = await context(BASE)
    const preview = await compact.preview(session)
    const originalSeq = preview.entries[0]!.addressSeq
    compact.apply(session, preview)
    const restored = await unpublishedSession('restored', session.snapshotEvents())
    const original = restored.eventAt(originalSeq)
    expect(original?.type).toBe('tool/result')
    const before = restored.snapshotEvents().length
    const again = await compact.preview(restored)
    expect(again.entries).toHaveLength(0)
    expect(restored.snapshotEvents()).toHaveLength(before)
  })

  it('heals a marker-only crash without losing the original content', async () => {
    const session = await busySession(25)
    const { compact } = await context(BASE)
    const targetSeq = session.surface.nodes.at(-1)!
    const target = session.eventAt(targetSeq)
    if (target?.type !== 'tool/result') throw new Error('expected a tool result')
    const original = session.deriveEventMessage(target)
    if (original === null || original.role !== 'tool') throw new Error('expected a tool result message')
    session.append('compaction/prune', {
      shadowedRange: { start: targetSeq, end: targetSeq },
      shadowedSeqs: [targetSeq],
      shadowedTokenCount: 1,
    })
    expect(compact.healOrphanMarker(session)).toBe(true)
    const healed = session.snapshotEvents().at(-1)!
    expect(healed.type).toBe('tool/result')
    expect(JSON.stringify(session.deriveMessages())).toContain('old result')
    expect(original.content.length).toBeGreaterThan(0)
  })

  it('skips preview and runIdle when upstream compaction is active and resumes after a provider switch', async () => {
    // Refused route: preview returns upstream-managed and runIdle appends zero events.
    const refusedSession = await busySession(25)
    refusedSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    const cid = CompactionId('upstream-refusal')
    refusedSession.append('compaction/start', { compactionId: cid, turn: 2 })
    refusedSession.append('compaction/end', {
      compactionId: cid,
      turn: 2,
      error: '422: {"error":{"code":"compaction_refused"}}',
    })
    const { compact } = await context(BASE)
    const refusedAgent = {
      session: refusedSession,
      options: {},
      model: { current: () => ({ provider: MODEL, model: MODEL }) },
    } as Agent
    expect((await compact.preview(refusedSession, refusedAgent)).skipped).toEqual([{ reason: 'upstream-managed' }])
    const beforeRefused = refusedSession.snapshotEvents().length
    expect(await compact.runIdle(refusedAgent)).toEqual({ cleared: [], skipped: 0 })
    expect(refusedSession.snapshotEvents()).toHaveLength(beforeRefused)

    // Provider-inherited route (same provider, different model): still skipped.
    const sameProviderSelection = { provider: MODEL, model: 'other-model-same-provider' }
    expect((await compact.preview(refusedSession, refusedAgent, sameProviderSelection)).skipped)
      .toEqual([{ reason: 'upstream-managed' }])
    expect(await compact.runIdle(refusedAgent, sameProviderSelection)).toEqual({ cleared: [], skipped: 0 })
    expect(refusedSession.snapshotEvents()).toHaveLength(beforeRefused)

    // Cross-provider switch: upstream compaction is inactive and microcompact resumes cleanly.
    const otherProviderSelection = { provider: 'direct', model: 'direct-model' }
    const crossPreview = await compact.preview(refusedSession, refusedAgent, otherProviderSelection)
    expect(crossPreview.entries).toHaveLength(20)
    const crossResult = await compact.runIdle(refusedAgent, otherProviderSelection)
    expect(crossResult.cleared).toHaveLength(20)
    expect(refusedSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(20)

    // Usage-drop route: preview returns upstream-managed and runIdle mutates nothing.
    vi.setSystemTime(1_000)
    const dropSession = await unpublishedSession('upstream-drop')
    dropSession.append('request/header', {
      header: { config: { provider: 'proxy', model: 'drop-model' } },
      reason: 'initial',
    })
    dropSession.append('turn/start', { turn: 1 })
    dropSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'bulk '.repeat(25_000) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    dropSession.append('step/start', { turn: 1, step: 1 })
    dropSession.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      usage: { inputTokens: 32_000, outputTokens: 100 },
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'step 1' }],
        source: { kind: 'model', provider: 'proxy', model: 'drop-model' },
      }),
    }, { surfaceOp: 'append' })
    dropSession.append('step/end', { turn: 1, step: 1 })
    dropSession.append('step/start', { turn: 1, step: 2 })
    dropSession.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 2,
      usage: { inputTokens: 8_000, outputTokens: 100 },
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'step 2 after upstream compaction' }],
        source: { kind: 'model', provider: 'proxy', model: 'drop-model' },
      }),
    }, { surfaceOp: 'append' })
    dropSession.append('step/end', { turn: 1, step: 2 })
    dropSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    vi.setSystemTime(1_000 + 3_900_000)
    appendToolStep(dropSession, 2, Array.from({ length: 25 }, () => ({ text: 'old result '.repeat(200) })))

    const dropAgent = {
      session: dropSession,
      options: {},
      model: { current: () => ({ provider: 'proxy', model: 'drop-model' }) },
    } as Agent
    expect((await compact.preview(dropSession, dropAgent)).skipped).toEqual([{ reason: 'upstream-managed' }])
    const beforeDrop = dropSession.snapshotEvents().length
    expect(await compact.runIdle(dropAgent)).toEqual({ cleared: [], skipped: 0 })
    expect(dropSession.snapshotEvents()).toHaveLength(beforeDrop)
  })
})
