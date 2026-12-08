import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createLiveSession, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

async function mount(): Promise<{ ctx: Context; meter: TokenMeter }> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  return { ctx, meter: ctx.tokenMeter }
}

function systemNode(session: Session, text: string): SessionSeqType {
  return session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage(text),
  }, { surfaceOp: 'append' }).seq
}
function emptySystemNode(session: Session): SessionSeqType {
  return session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage(''),
  }, { surfaceOp: 'append' }).seq
}
function userNode(session: Session, text = 'user'): void {
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
}
function replaceWithUser(session: Session, target: SessionSeqType): SessionSeqType {
  return session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'replacement' }], source: { kind: 'user' } }), {
    surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target],
  }).seq
}

describe('TokenMeter.hasSystemMessage incremental state', () => {
  it('tracks head, later, multiple, empty, and replacement system nodes', async () => {
    const { ctx, meter } = await mount()
    const session = await createLiveSession(ctx, { id: SessionId('system-presence') })
    expect(meter.hasSystemMessage(session)).toBe(false)

    systemNode(session, 'head')
    expect(meter.hasSystemMessage(session)).toBe(true)

    userNode(session)
    const later = systemNode(session, 'later')
    expect(meter.hasSystemMessage(session)).toBe(true)

    replaceWithUser(session, later)
    expect(meter.hasSystemMessage(session)).toBe(true) // head remains

    emptySystemNode(session)
    expect(meter.hasSystemMessage(session)).toBe(true) // empty still exists

    const onlyEmpty = await createLiveSession(ctx, { id: SessionId('only-empty') })
    emptySystemNode(onlyEmpty)
    expect(meter.hasSystemMessage(onlyEmpty)).toBe(true)
  })

  it('removes the last system on replacement and adds the replacement system', async () => {
    const { ctx, meter } = await mount()
    const session = await createLiveSession(ctx, { id: SessionId('system-replacement') })
    userNode(session)
    const only = systemNode(session, 'later-only')
    const replacement = replaceWithUser(session, only)
    expect(meter.hasSystemMessage(session)).toBe(false)

    session.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage('new prompt'),
    }, { surfaceOp: { op: 'replace', startSeq: replacement, endSeq: replacement }, sourceEventSeqs: [replacement] })
    expect(meter.hasSystemMessage(session)).toBe(true)
  })

  it('keeps a head system when a system replaces a system', async () => {
    const { ctx, meter } = await mount()
    const session = await createLiveSession(ctx, { id: SessionId('system-head-replacement') })
    const head = systemNode(session, 'old prompt')
    session.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage('new prompt'),
    }, { surfaceOp: { op: 'replace', startSeq: head, endSeq: head }, sourceEventSeqs: [head] })
    expect(meter.hasSystemMessage(session)).toBe(true)
  })

  it('answers from synchronized state without a surface eventAt scan', async () => {
    const { ctx, meter } = await mount()
    const session = await createLiveSession(ctx, { id: SessionId('system-no-scan') })
    systemNode(session, 'prompt')
    userNode(session)
    meter.measure(session)
    const eventAt = vi.spyOn(session, 'eventAt')
    expect(meter.hasSystemMessage(session)).toBe(true)
    expect(eventAt).not.toHaveBeenCalled()
  })

  it('reconstructs the set from a fork prefix and from a resumed seed', async () => {
    const { ctx, meter } = await mount()
    const parent = await createLiveSession(ctx, { id: SessionId('system-parent'), meta: { createdAt: 1, cwd: '/work' } })
    systemNode(parent, 'inherited prompt')
    userNode(parent)
    const childData = await parent.readonlyView().fork(SessionId('system-child'), { at: SessionSeq(parent.seq - 1) })
    const child = prepareStoredSession(ctx, childData, { mode: 'create' })
    expect(meter.hasSystemMessage(child)).toBe(true)

    const resumed = await createLiveSession(ctx, { id: SessionId('system-resumed'), seed: parent.snapshotEvents() })
    expect(meter.hasSystemMessage(resumed)).toBe(true)
  })
})
