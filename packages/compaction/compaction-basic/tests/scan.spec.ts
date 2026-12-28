import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { classifyCompactionError, scanCompactionSession } from '../src/scan.ts'

const MODEL = 'scan-model'

async function testSession(id: string, seed?: readonly SessionEvent[]): Promise<Session> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: SessionId(id), ...seed === undefined ? {} : { seed } })
}

async function sessionWithTurn(id: string): Promise<Session> {
  const session = await testSession(id)
  session.append('turn/start', { turn: 1 })
  session.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'first user' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 1,
    message: createMessage({
      role: 'assistant', content: [{ type: 'text', text: 'answer' }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

function appendSelection(session: Session, provider: string, model: string): void {
  const append = session.append.bind(session) as (type: string, data: object) => unknown
  append('model/selection', { provider, model })
}

function appendFailure(session: Session, id: string): void {
  const compactionId = CompactionId(id)
  session.append('compaction/start', { compactionId, turn: 1 })
  session.append('compaction/end', { compactionId, turn: 1, error: 'Connection error.' })
}

describe('scanCompactionSession counterexamples', () => {
  it('takes the newest pending model selection after the header, not the header route', async () => {
    const session = await sessionWithTurn('scan-selection')
    appendSelection(session, 'selected', 'selected')
    const scan = scanCompactionSession(session)
    expect(scan.durable).toEqual({ provider: MODEL, model: MODEL })
    expect(scan.pending).toEqual({ provider: 'selected', model: 'selected' })
    expect(scan.latestRoute).toEqual({ provider: 'selected', model: 'selected' })
  })

  it('keeps a trailing failure across a restart marker and ignores an unmatched start', async () => {
    const failed = await sessionWithTurn('scan-end-seed')
    appendFailure(failed, 'failed')
    failed.append('session/end-seed', {})
    const scan = scanCompactionSession(failed)
    expect(scan.seededFailure).toEqual({ count: 1, errorClass: 'connection' })

    const missingEnd = await sessionWithTurn('scan-missing-end')
    missingEnd.append('compaction/start', { compactionId: CompactionId('missing'), turn: 1 })
    expect(scanCompactionSession(missingEnd).seededFailure).toBeUndefined()
  })

  it('recomputes boundaries from the current surface after a replacement', async () => {
    const session = await sessionWithTurn('scan-shadowed-boundary')
    session.append('turn/start', { turn: 2 })
    const shadowed = session.surface.nodes.find(seq => session.eventAt(seq)?.type === 'user/message')
    if (shadowed === undefined) throw new Error('expected a surface user message')
    // A second user message in the same turn becomes the first surface user
    // only when the earlier one is shadowed.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'second user' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const second = session.surface.nodes.at(-1)!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'replacement' }], source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: shadowed, endSeq: shadowed }, sourceEventSeqs: [shadowed] })
    const scan = scanCompactionSession(session)
    expect(scan.boundaries.userTurnStarts).toContain(second)
    expect(scan.boundaries.userTurnStarts).not.toContain(shadowed)
  })

  it('derives the same route and boundaries from a seeded/forked session', async () => {
    const source = await sessionWithTurn('scan-fork-source')
    appendSelection(source, 'forked', 'forked')
    const seeded = await testSession('scan-forked', source.snapshotEvents())
    const scan = scanCompactionSession(seeded)
    expect(scan.pending).toEqual({ provider: 'forked', model: 'forked' })
    expect(scan.boundaries.userTurnStarts).toEqual([SessionSeq(2)])
    expect(scan.boundaries.stepStarts).toEqual([SessionSeq(4)])
  })

  it('preserves failure counts across same-route header and effort updates and resets on route change', async () => {
    const session = await sessionWithTurn('scan-same-route')
    appendFailure(session, 'fail-1')
    // Same-route header update (e.g. tool catalog addition or resume header).
    session.append('request/header', {
      header: {
        config: { provider: MODEL, model: MODEL },
        tools: [{ name: 'mcp__gateway__find_tools', description: 'Find tools', parameters: { type: 'object' } }],
      },
      reason: 'change',
    })
    expect(scanCompactionSession(session).seededFailure).toEqual({ count: 1, errorClass: 'connection' })

    // Same-route model/selection update (e.g. reasoning effort change).
    const append = session.append.bind(session) as (type: string, data: object) => unknown
    append('model/selection', { provider: MODEL, model: MODEL, reasoningEffort: 'high' })
    expect(scanCompactionSession(session).seededFailure).toEqual({ count: 1, errorClass: 'connection' })

    appendFailure(session, 'fail-2')
    expect(scanCompactionSession(session).seededFailure).toEqual({ count: 2, errorClass: 'connection' })

    // Cross-route model/selection resets failure count.
    appendSelection(session, MODEL, 'other-model')
    expect(scanCompactionSession(session).seededFailure).toBeUndefined()

    appendFailure(session, 'fail-other')
    expect(scanCompactionSession(session).seededFailure).toEqual({ count: 1, errorClass: 'connection' })

    // Cross-route request/header resets failure count.
    session.append('request/header', {
      header: { config: { provider: 'other-provider', model: 'other-model' } },
      reason: 'change',
    })
    expect(scanCompactionSession(session).seededFailure).toBeUndefined()
  })

  it('classifies upstream compaction refusals and does not increment durable failure counts for them', async () => {
    expect(classifyCompactionError('422: {"error":{"code":"compaction_refused"}}')).toBe('upstream-refused')
    expect(classifyCompactionError('422: {"error":{"code":"compaction_refused","message":"request aborted by upstream"}}')).toBe('upstream-refused')
    expect(classifyCompactionError('{"code":"upstream_compaction_managed","message":"managed upstream"}')).toBe('upstream-refused')
    expect(classifyCompactionError({ code: 'client_compaction_disabled' })).toBe('upstream-refused')
    expect(classifyCompactionError(new Error('wrapped', { cause: { code: 'compaction_not_allowed' } }))).toBe('upstream-refused')

    const session = await sessionWithTurn('scan-upstream-refused')
    const refusedId = CompactionId('refused-1')
    session.append('compaction/start', { compactionId: refusedId, turn: 1 })
    session.append('compaction/end', {
      compactionId: refusedId,
      turn: 1,
      error: '422: {"error":{"code":"compaction_refused"}}',
    })
    expect(scanCompactionSession(session).seededFailure).toBeUndefined()

    appendFailure(session, 'transient-1')
    const refusedId2 = CompactionId('refused-2')
    session.append('compaction/start', { compactionId: refusedId2, turn: 1 })
    session.append('compaction/end', {
      compactionId: refusedId2,
      turn: 1,
      error: '{"code":"upstream_compaction_managed"}',
    })
    expect(scanCompactionSession(session).seededFailure).toEqual({ count: 1, errorClass: 'connection' })
  })
})
