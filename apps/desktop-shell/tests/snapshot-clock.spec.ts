import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session } from '@deepseek-ai/dsh-session-store'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as clock from '../../../snapshots/desktop/session-query-turn/clock.ts'

test('the fixture supplies real Session event times and restores the prior clock on disposal', async () => {
  const original = Date.now
  const ctx = new Context()
  await ctx.plugin(clock)
  try {
    await ctx.plugin(MemorySessionDataService)
    const data = new ArraySessionData({
      header: buildSessionHeader(SessionId('desktop-clock-test')),
      events: [],
      inheritedEventCount: SessionLogOffset(0),
    }, ctx.sessionData)
    const session = Session.fromData(data, { mode: 'create' })
    const event = session.append('turn/start', { turn: 1 })
    assert.equal(event.time, 1767225600000)
    assert.equal(session.snapshotEvents()[0]?.time, event.time)
    assert.equal(Date.now(), event.time)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(Date.now, original)
})

test('the fixture preserves arbitrary timestamp text in Session payloads', async () => {
  const original = Date.now
  const ctx = new Context()
  await ctx.plugin(clock)
  const text = '1767225600000\n  "time": 1794539722903,\n  "time": 1767225600000,'
  try {
    await ctx.plugin(MemorySessionDataService)
    const data = new ArraySessionData({
      header: buildSessionHeader(SessionId('desktop-clock-text')),
      events: [],
      inheritedEventCount: SessionLogOffset(0),
    }, ctx.sessionData)
    const session = Session.fromData(data, { mode: 'create' })
    const event = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    assert.equal(event.time, 1767225600000)
    assert.deepEqual(event.data.content, [{ type: 'text', text }])
    assert.deepEqual(session.snapshotEvents()[0]?.data, event.data)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(Date.now, original)
})
