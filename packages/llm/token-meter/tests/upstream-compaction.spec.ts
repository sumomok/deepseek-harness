import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import {
  AssistantStreamAccumulator,
  createMessage,
  createSystemMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, SessionId, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import { canonicalHeader, type Session } from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

function appendSelection(session: Session, provider: string, model: string): void {
  const append = session.append.bind(session) as (type: string, data: object) => unknown
  append('model/selection', { provider, model })
}

function makeHeader(
  provider: string,
  model: string,
  extras: Omit<EpochHeader, 'config'> = {},
): EpochHeader {
  return canonicalHeader({ config: { provider, model }, ...extras })
}

async function setup(): Promise<{ ctx: Context; meter: TokenMeter; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  const session = await createUnpublishedSession(ctx, {
    id: brandString<SessionId>('upstream-compaction-test'),
    projections: [imageOffloadProjection],
  })
  return { ctx, meter: ctx.tokenMeter, session }
}

function appendUser(session: Session, text: string): SessionSeqType {
  return session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  ).seq
}

function appendSystem(session: Session, text: string): SessionSeqType {
  return session.append(
    'system/message',
    { turn: 1, step: 1, message: createSystemMessage(text) },
    { surfaceOp: 'append' },
  ).seq
}

function appendStep(
  session: Session,
  options: {
    provider: string
    model: string
    turn: number
    step: number
    usage?: TokenUsage
    content?: ContentBlock[]
    header?: EpochHeader
    logHeader?: boolean
  },
): SessionSeqType {
  session.append('step/start', { turn: options.turn, step: options.step })
  if (options.logHeader !== false) {
    session.append('request/header', {
      header: options.header ?? makeHeader(options.provider, options.model),
      reason: 'initial',
    })
  }
  const blocks: ContentBlock[] = options.content ?? [{ type: 'text', text: 'assistant reply' }]
  const accumulator = new AssistantStreamAccumulator()
  let index = 0
  for (const [blockIndex, block] of blocks.entries()) {
    accumulator.push({ time: index++, chunk: { type: 'block-start', index: blockIndex, blockType: block.type } })
    if (block.type === 'text') {
      accumulator.push({ time: index++, chunk: { type: 'text-delta', index: blockIndex, text: block.text } })
    } else if (block.type === 'reasoning') {
      accumulator.push({ time: index++, chunk: { type: 'reasoning-delta', index: blockIndex, text: block.text } })
    }
    accumulator.push({ time: index++, chunk: { type: 'block-end', index: blockIndex, block } })
  }
  if (options.usage !== undefined) {
    accumulator.push({ time: index++, chunk: { type: 'usage', usage: options.usage } })
  }
  accumulator.push({ time: index++, chunk: { type: 'finish', reason: { kind: 'stop' } } })

  const seq = session.append('assistant/message', {
    stream: [...accumulator.snapshot()],
    turn: options.turn,
    step: options.step,
    message: createMessage({
      role: 'assistant',
      content: blocks,
      source: { kind: 'model', provider: options.provider, model: options.model },
    }),
    ...options.usage === undefined ? {} : { usage: options.usage },
  }, { surfaceOp: 'append' }).seq
  session.append('step/end', { turn: options.turn, step: options.step })
  return seq
}

const READ_TOOL = { name: 'read', description: 'Read file', parameters: { type: 'object' as const } }
const WRITE_TOOL = { name: 'write', description: 'Write file', parameters: { type: 'object' as const } }

describe('TokenMeter upstream compaction state machine', () => {
  it('detects Signal 1 usage drops on both same-turn and cross-turn sequences', async () => {
    // Same-turn drop: prompt drops by 50k (>= 8k, >= 25%) and falls below 75% of estimated non-reasoning tokens.
    const sameTurn = await setup()
    appendUser(sameTurn.session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(sameTurn.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 200 },
    })
    expect(sameTurn.meter.upstreamCompaction(sameTurn.session)).toEqual({ active: false })

    appendUser(sameTurn.session, 'b'.repeat(20_000)) // +5k tokens -> ~105k non-reasoning
    appendStep(sameTurn.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 2,
      usage: { inputTokens: 50_000, outputTokens: 200 },
    })
    expect(sameTurn.meter.upstreamCompaction(sameTurn.session)).toEqual({
      active: true,
      reason: 'usage-drop',
      scope: 'route',
    })
    await sameTurn.ctx.fiber.dispose()

    // Cross-turn drop: prompt drops by 70k and falls below 65% of estimated non-reasoning tokens.
    const crossTurn = await setup()
    appendUser(crossTurn.session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(crossTurn.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 200 },
    })
    appendUser(crossTurn.session, 'c'.repeat(20_000)) // +5k tokens -> ~105k non-reasoning
    appendStep(crossTurn.session, {
      provider: 'gw',
      model: 'm1',
      turn: 2,
      step: 1,
      usage: { inputTokens: 30_000, outputTokens: 200 },
    })
    expect(crossTurn.meter.upstreamCompaction(crossTurn.session)).toEqual({
      active: true,
      reason: 'usage-drop',
      scope: 'route',
    })
    await crossTurn.ctx.fiber.dispose()
  })

  it('does not false-trigger when a normal reasoning model drops 30k-50k prior-turn thinking on Turn 2 Step 1', async () => {
    const { ctx, meter, session } = await setup()
    appendUser(session, 'u'.repeat(80_000)) // ~20k non-reasoning tokens
    appendStep(session, {
      provider: 'reasoner',
      model: 'r1',
      turn: 1,
      step: 1,
      content: [
        { type: 'reasoning', text: 't'.repeat(160_000) }, // ~40k reasoning tokens
        { type: 'text', text: 'short step 1 answer' },
      ],
      usage: { inputTokens: 20_000, outputTokens: 40_100 },
    })
    // Turn 1 Step 2 carries the 40k reasoning inside the prompt -> promptTokens = 62k.
    appendUser(session, 'x'.repeat(8_000)) // +2k non-reasoning -> ~22k non-reasoning
    appendStep(session, {
      provider: 'reasoner',
      model: 'r1',
      turn: 1,
      step: 2,
      usage: { inputTokens: 62_000, outputTokens: 500 },
    })
    // Turn 2 Step 1 drops Turn 1's 40k reasoning: promptTokens drops from 62k -> 24k,
    // which matches the ~24k non-reasoning estimate (NOT < 24k * 0.65).
    appendUser(session, 'y'.repeat(8_000)) // +2k non-reasoning -> ~24k non-reasoning
    appendStep(session, {
      provider: 'reasoner',
      model: 'r1',
      turn: 2,
      step: 1,
      usage: { inputTokens: 24_000, outputTokens: 200 },
    })

    expect(meter.upstreamCompaction(session)).toEqual({ active: false })
    await ctx.fiber.dispose()
  })

  it('does not false-trigger after a request/header tool change (bindThinkingToPrefix hazard)', async () => {
    const { ctx, meter, session } = await setup()
    const headerV1 = makeHeader('anthropic', 'claude', { tools: [READ_TOOL] })
    const headerV2 = makeHeader('anthropic', 'claude', { tools: [READ_TOOL, WRITE_TOOL] })

    appendUser(session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(session, {
      provider: 'anthropic',
      model: 'claude',
      turn: 1,
      step: 1,
      header: headerV1,
      usage: { inputTokens: 100_000, outputTokens: 200 },
    })
    // Adding a tool changes request/header, resetting the comparison baseline so a drop
    // caused by prefix-bound thinking omission does not false-trigger.
    appendUser(session, 'b'.repeat(4_000))
    appendStep(session, {
      provider: 'anthropic',
      model: 'claude',
      turn: 1,
      step: 2,
      header: headerV2,
      usage: { inputTokens: 40_000, outputTokens: 200 },
    })

    expect(meter.upstreamCompaction(session)).toEqual({ active: false })
    await ctx.fiber.dispose()
  })

  it('does not false-trigger after image/offload, compaction/prune, compaction/summary, or system/message replace', async () => {
    const scenarios = ['image-offload', 'compaction-prune', 'compaction-summary', 'system-replace'] as const

    for (const scenario of scenarios) {
      const { ctx, meter, session } = await setup()
      const sysSeq = appendSystem(session, 'initial system prompt')
      const userSeq = scenario === 'image-offload'
        ? session.append(
          'user/message',
          createUserMessage({
            content: [
              { type: 'text', text: 'a'.repeat(400_000) },
              {
                type: 'image',
                attachment: {
                  attachmentId: brandString<AttachmentId>('sha256:00000001'),
                  mediaType: 'image/png',
                  bytes: 2048,
                  width: 800,
                  height: 800,
                  name: 'shot.png',
                },
              },
            ],
            source: { kind: 'user' },
          }),
          { surfaceOp: 'append' },
        ).seq
        : appendUser(session, 'a'.repeat(400_000)) // ~100k tokens
      appendStep(session, {
        provider: 'mock',
        model: 'm1',
        turn: 1,
        step: 1,
        usage: { inputTokens: 100_000, outputTokens: 200 },
      })

      if (scenario === 'image-offload') {
        session.append('image/offload', { targets: [{ seq: userSeq, imageIndexes: [0] }] })
      } else if (scenario === 'compaction-prune') {
        session.append('compaction/prune', {
          shadowedRange: { start: userSeq, end: userSeq },
          shadowedSeqs: [userSeq],
          shadowedTokenCount: 100_000,
        })
        session.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: 'pruned' }], source: { kind: 'user' } }),
          { surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: userSeq }, sourceEventSeqs: [userSeq] },
        )
      } else if (scenario === 'compaction-summary') {
        const compactionId = CompactionId('compaction-test-id')
        session.append('compaction/summary', {
          compactionId,
          summary: [{ type: 'text', text: 'compact summary' }],
          shadowedRange: { start: userSeq, end: userSeq },
          shadowedSeqs: [userSeq],
          shadowedTokenCount: 100_000,
          provider: 'mock',
          model: 'm1',
        })
        session.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: 'compact summary' }], source: { kind: 'user' } }),
          { surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: userSeq }, sourceEventSeqs: [userSeq] },
        )
      } else {
        session.append(
          'system/message',
          { turn: 2, step: 1, message: createSystemMessage('updated system prompt') },
          { surfaceOp: { op: 'replace', startSeq: sysSeq, endSeq: sysSeq }, sourceEventSeqs: [sysSeq] },
        )
      }

      appendUser(session, 'd'.repeat(400_000))
      appendStep(session, {
        provider: 'mock',
        model: 'm1',
        turn: 2,
        step: 1,
        usage: { inputTokens: 30_000, outputTokens: 200 },
      })
      expect(meter.upstreamCompaction(session), scenario).toEqual({ active: false })
      await ctx.fiber.dispose()
    }
  })

  it('locks route and provider on Signal 2 refusal and survives header changes and cold replay', async () => {
    const { ctx, meter, session } = await setup()
    appendUser(session, 'hello')
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      header: makeHeader('gw', 'm1', { tools: [READ_TOOL] }),
      usage: { inputTokens: 20_000, outputTokens: 100 },
    })

    const compactionId = CompactionId('compaction-test-id')
    session.append('compaction/start', { compactionId, turn: 1 })
    session.append('compaction/end', {
      compactionId,
      turn: 1,
      error: '422 {"code":"compaction_refused","message":"managed upstream"}',
    })

    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })

    // Subsequent request/header tool change must NOT clear the refusal lock.
    session.append('request/header', {
      header: makeHeader('gw', 'm1', { tools: [READ_TOOL, WRITE_TOOL] }),
      reason: 'change',
    })
    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })

    // Cold replay on a fresh TokenMeter reproduces the exact locked state.
    const coldCtx = new Context()
    await coldCtx.plugin(MemorySessionDataService)
    await coldCtx.plugin(SessionProjectionRegistry)
    await coldCtx.plugin(TokenMeter)
    const coldMeter = coldCtx.tokenMeter
    expect(coldMeter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })
    expect(coldMeter.upstreamCompaction(session, { provider: 'gw', model: 'm2' })).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })
    await coldCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('enforces the monotonic lattice so a usage drop after refusal never downgrades refused to detected', async () => {
    const { ctx, meter, session } = await setup()
    appendUser(session, 'a'.repeat(400_000))
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 100 },
    })

    const compactionId = CompactionId('compaction-test-id')
    session.append('compaction/start', { compactionId, turn: 1 })
    session.append('compaction/end', {
      compactionId,
      turn: 1,
      error: 'gateway rejected {"code":"upstream_compaction_managed"}',
    })
    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })

    // A subsequent Signal 1 usage drop must preserve reason: 'refused' at both route and provider scope.
    appendUser(session, 'b'.repeat(20_000))
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 2,
      usage: { inputTokens: 25_000, outputTokens: 100 },
    })
    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })
    expect(meter.upstreamCompaction(session, { provider: 'gw', model: 'm2' })).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })
    await ctx.fiber.dispose()
  })

  it('attributes cross-provider refusal to lastAnsweredRoute without poisoning pendingRoute, then to pendingRoute if lastAnsweredRoute is already refused', async () => {
    const { ctx, meter, session } = await setup()
    appendUser(session, 'hello')
    appendStep(session, {
      provider: 'providerA',
      model: 'modelA',
      turn: 1,
      step: 1,
      usage: { inputTokens: 20_000, outputTokens: 100 },
    })

    // Switch selection to providerB/modelB before providerB has answered.
    appendSelection(session, 'providerB', 'modelB')

    // First refusal came from summarizing on lastAnsweredRoute (providerA/modelA).
    const firstId = CompactionId('compaction-test-id')
    session.append('compaction/start', { compactionId: firstId, turn: 1 })
    session.append('compaction/end', {
      compactionId: firstId,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })

    expect(meter.upstreamCompaction(session, { provider: 'providerA', model: 'modelA' })).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })
    // providerB/modelB (currently active pendingRoute) must NOT be poisoned.
    expect(meter.upstreamCompaction(session)).toEqual({ active: false })
    expect(meter.upstreamCompaction(session, { provider: 'providerB', model: 'modelB' })).toEqual({ active: false })

    // Second refusal after providerA/modelA is already refused must attribute to pendingRoute (providerB/modelB).
    const secondId = CompactionId('compaction-test-id')
    session.append('compaction/start', { compactionId: secondId, turn: 1 })
    session.append('compaction/end', {
      compactionId: secondId,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })
    expect(meter.upstreamCompaction(session, { provider: 'providerB', model: 'modelB' })).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })
    await ctx.fiber.dispose()
  })

  it('inherits provider status on same-provider model switch and verifies on first turn (confirming compressed or clearing uncompressed including CJK)', async () => {
    // Branch 1: switched model IS compressed -> promotes from provider-inherited to route-scoped detected.
    const compressed = await setup()
    appendUser(compressed.session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(compressed.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 100 },
    })
    const c1 = CompactionId('compaction-test-id')
    compressed.session.append('compaction/start', { compactionId: c1, turn: 1 })
    compressed.session.append('compaction/end', {
      compactionId: c1,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })

    appendSelection(compressed.session, 'gw', 'm2')
    expect(compressed.meter.upstreamCompaction(compressed.session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })

    appendStep(compressed.session, {
      provider: 'gw',
      model: 'm2',
      turn: 2,
      step: 1,
      usage: { inputTokens: 25_000, outputTokens: 100 }, // < 100k * 0.65
    })
    expect(compressed.meter.upstreamCompaction(compressed.session)).toEqual({
      active: true,
      reason: 'usage-drop',
      scope: 'route',
    })
    await compressed.ctx.fiber.dispose()

    // Branch 2: switched model is NOT compressed (CJK dense prompt) -> clears to { active: false }.
    const uncompressed = await setup()
    appendUser(uncompressed.session, '汉'.repeat(20_000)) // dense = 20_000 (>= 16k), fixed = 5_000
    appendStep(uncompressed.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 20_000, outputTokens: 100 },
    })
    const c2 = CompactionId('compaction-test-id')
    uncompressed.session.append('compaction/start', { compactionId: c2, turn: 1 })
    uncompressed.session.append('compaction/end', {
      compactionId: c2,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })

    appendSelection(uncompressed.session, 'gw', 'm2')
    expect(uncompressed.meter.upstreamCompaction(uncompressed.session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })

    // First turn on m2 reports ~19k prompt tokens (>= 20_000 * 0.75 = 15_000) -> clears m2.
    appendStep(uncompressed.session, {
      provider: 'gw',
      model: 'm2',
      turn: 2,
      step: 1,
      usage: { inputTokens: 19_000, outputTokens: 100 },
    })
    expect(uncompressed.meter.upstreamCompaction(uncompressed.session)).toEqual({ active: false })
    // Original m1 remains refused.
    expect(uncompressed.meter.upstreamCompaction(uncompressed.session, { provider: 'gw', model: 'm1' })).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })
    await uncompressed.ctx.fiber.dispose()

    // Branch 3: switched model is NOT compressed (English/JSON at ~4.5 chars/token) -> clears cleanly on turn 1.
    const englishJson = await setup()
    // 100,000 ASCII chars -> dense ~28,572 tokens, fixed ~25,000 tokens; ~4.5 chars/token => ~22,222 prompt tokens
    // (>= 28,572 * 0.75 = 21,429, eliminating the old 0.85 deadband).
    appendUser(englishJson.session, '{"key":"value"} '.repeat(6_250))
    appendStep(englishJson.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 22_222, outputTokens: 100 },
    })
    const c3 = CompactionId('compaction-test-id')
    englishJson.session.append('compaction/start', { compactionId: c3, turn: 1 })
    englishJson.session.append('compaction/end', {
      compactionId: c3,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })
    appendSelection(englishJson.session, 'gw', 'm2')
    expect(englishJson.meter.upstreamCompaction(englishJson.session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })
    appendStep(englishJson.session, {
      provider: 'gw',
      model: 'm2',
      turn: 2,
      step: 1,
      usage: { inputTokens: 22_222, outputTokens: 100 },
    })
    expect(englishJson.meter.upstreamCompaction(englishJson.session)).toEqual({ active: false })
    await englishJson.ctx.fiber.dispose()

    // Branch 4: ambiguous turns cap dense verification at 2 attempts on the same inherited route and reset after route transition.
    const capped = await setup()
    appendUser(capped.session, 'a'.repeat(100_000)) // dense ~28,572 (0.75 => ~21,429), fixed ~25,000 (0.65 => ~16,250)
    appendStep(capped.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 25_000, outputTokens: 100 },
    })
    const c4 = CompactionId('compaction-test-id')
    capped.session.append('compaction/start', { compactionId: c4, turn: 1 })
    capped.session.append('compaction/end', {
      compactionId: c4,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })
    appendSelection(capped.session, 'gw', 'm2')
    // Two qualifying ambiguous turns (18,000 is between 16,250 and 21,429) exhaust the 2-attempt cap.
    appendStep(capped.session, {
      provider: 'gw',
      model: 'm2',
      turn: 2,
      step: 1,
      usage: { inputTokens: 18_000, outputTokens: 100 },
    })
    appendStep(capped.session, {
      provider: 'gw',
      model: 'm2',
      turn: 3,
      step: 1,
      usage: { inputTokens: 18_500, outputTokens: 100 },
    })
    expect(capped.meter.upstreamCompaction(capped.session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })
    // Turn 4 reports uncompressed 25,000 tokens, but the 2-attempt cap stops re-scanning surface on gw/m2.
    appendStep(capped.session, {
      provider: 'gw',
      model: 'm2',
      turn: 4,
      step: 1,
      usage: { inputTokens: 25_000, outputTokens: 100 },
    })
    expect(capped.meter.upstreamCompaction(capped.session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'provider-inherited',
    })
    // Switching away and returning to gw/m2 resets the attempt cap so turn 1 after return clears cleanly.
    appendSelection(capped.session, 'other', 'm3')
    appendStep(capped.session, {
      provider: 'other',
      model: 'm3',
      turn: 5,
      step: 1,
      usage: { inputTokens: 25_000, outputTokens: 100 },
    })
    appendSelection(capped.session, 'gw', 'm2')
    appendStep(capped.session, {
      provider: 'gw',
      model: 'm2',
      turn: 6,
      step: 1,
      usage: { inputTokens: 25_000, outputTokens: 100 },
    })
    expect(capped.meter.upstreamCompaction(capped.session)).toEqual({ active: false })
    await capped.ctx.fiber.dispose()
  })

  it('clears a route on manual compaction/summary and allows subsequent drop or refusal to re-detect', async () => {
    const { ctx, meter, session } = await setup()
    const u1 = appendUser(session, 'a'.repeat(400_000))
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 100 },
    })
    const c1 = CompactionId('compaction-test-id')
    session.append('compaction/start', { compactionId: c1, turn: 1 })
    session.append('compaction/end', {
      compactionId: c1,
      turn: 1,
      error: '422 {"code":"compaction_refused"}',
    })
    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'refused',
      scope: 'route',
    })

    // Manual compaction/summary succeeds on gw/m1 -> clears gw/m1.
    const c2 = CompactionId('compaction-test-id')
    session.append('compaction/summary', {
      compactionId: c2,
      summary: [{ type: 'text', text: 'manual summary' }],
      shadowedRange: { start: u1, end: u1 },
      shadowedSeqs: [u1],
      shadowedTokenCount: 100_000,
      provider: 'gw',
      model: 'm1',
    })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'manual summary' }], source: { kind: 'user' } }),
      { surfaceOp: { op: 'replace', startSeq: u1, endSeq: u1 }, sourceEventSeqs: [u1] },
    )
    expect(meter.upstreamCompaction(session)).toEqual({ active: false })

    // Subsequent Signal 1 drop re-detects cleanly on gw/m1.
    appendUser(session, 'b'.repeat(400_000))
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 2,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 100 },
    })
    appendUser(session, 'c'.repeat(20_000))
    appendStep(session, {
      provider: 'gw',
      model: 'm1',
      turn: 2,
      step: 2,
      usage: { inputTokens: 30_000, outputTokens: 100 },
    })
    expect(meter.upstreamCompaction(session)).toEqual({
      active: true,
      reason: 'usage-drop',
      scope: 'route',
    })
    await ctx.fiber.dispose()
  })

  it('anchors measure() on low usage when upstream-managed, stays estimated on zero-usage messages, and stays unchanged on normal sessions', async () => {
    // 1. Normal session: low provider usage below heuristic falls back to 'estimated'.
    const normal = await setup()
    appendUser(normal.session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(normal.session, {
      provider: 'std',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 20_000, outputTokens: 100 },
    })
    expect(normal.meter.measure(normal.session).baseline.kind).toBe('estimated')
    await normal.ctx.fiber.dispose()

    // 2. Upstream-managed session: low positive prompt usage anchors on 'usage'.
    const managed = await setup()
    appendUser(managed.session, 'a'.repeat(400_000)) // ~100k tokens
    appendStep(managed.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 1,
      usage: { inputTokens: 100_000, outputTokens: 100 },
    })
    appendUser(managed.session, 'b'.repeat(20_000))
    appendStep(managed.session, {
      provider: 'gw',
      model: 'm1',
      turn: 1,
      step: 2,
      usage: { inputTokens: 20_000, outputTokens: 200 },
    })
    const anchored = managed.meter.measure(managed.session)
    expect(anchored.baseline).toEqual({
      kind: 'usage',
      tokens: 20_200,
      usage: { inputTokens: 20_000, outputTokens: 200 },
    })

    // 3. Zero-usage interrupted assistant message on an upstream-managed route stays 'estimated'.
    appendStep(managed.session, {
      provider: 'gw',
      model: 'm1',
      turn: 2,
      step: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
    })
    expect(managed.meter.measure(managed.session).baseline.kind).toBe('estimated')
    // Upstream-managed route status itself is preserved across the zero-usage message.
    expect(managed.meter.upstreamCompaction(managed.session)).toEqual({
      active: true,
      reason: 'usage-drop',
      scope: 'route',
    })
    await managed.ctx.fiber.dispose()
  })
})
