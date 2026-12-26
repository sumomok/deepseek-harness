import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig, CompactionPolicy } from '@deepseek-ai/dsh-compaction-basic'
import type { SummarizationInput } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, {
  createMessage,
  createUserMessage,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmAttemptId, LlmFailure, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId, type Session, type SessionEventMap } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { agentEvents, type Agent, type RequestFinishAction } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const MODEL = 'policy-model'
/** Provider output of the anchored call — the exact gap between the two numerators. */
const OUTPUT_TOKENS = 700
const USAGE: TokenUsage = { inputTokens: 4_000, outputTokens: OUTPUT_TOKENS }

class ContextAdapter extends LlmAdapter {
  constructor(private readonly contextWindow: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** A policy seat mounted the way a host-plane settings plugin mounts one. */
class TestPolicy extends Service implements CompactionPolicy {
  enabled = true
  ratio = 0.6

  constructor(ctx: Context) {
    super(ctx, 'compactionPolicy')
  }

  isEnabled(): boolean {
    return this.enabled
  }

  thresholdRatio(): number {
    return this.ratio
  }
}

class TestEngine extends BasicCompactionEngine {
  error: Error | undefined
  calls = 0

  // The fixture window is far below the default pressure headroom, which would
  // leave no pressure budget; every engine here opts out of it so the trigger
  // is the window fraction alone. The summary cap defaults to the headroom, so
  // it is named explicitly.
  constructor(ctx: Context, config: BasicCompactionConfig) {
    super(ctx, { headroomTokens: 0, maxTokens: 8192, minSummaryTokens: 1, ...config })
  }

  override async summarize(input: SummarizationInput): Promise<{
    summary: ContentBlock[]
    provider: string
    model: string
  }> {
    this.calls += 1
    void input
    await Promise.resolve()
    if (this.error !== undefined) throw this.error
    return {
      summary: [{ type: 'text', text: 'checkpoint' }],
      provider: 'summary-provider',
      model: 'summary-model',
    }
  }
}

async function createContext(contextWindow: number): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter([MODEL], new ContextAdapter(contextWindow))
  return ctx
}

/**
 * Four closed turns whose last assistant message reports provider usage, then
 * one open turn. The reported usage is what separates the two candidate
 * numerators at all; by how much depends on `realStream`. With no recorded
 * stream the meter prices the anchored output at zero, which is the one
 * arrangement where the gap is exactly {@link OUTPUT_TOKENS}. With a recorded
 * stream the meter charges the provider's count and the projection a heuristic
 * over the same blocks, so the gap tracks the reply and its sign is not fixed.
 */
async function conversation(
  ctx: Context,
  turns = 4,
  reportUsage = true,
  usage: TokenUsage = USAGE,
  /** Record the provider's own output blocks, the way a live call does. */
  realStream = false,
): Promise<Session> {
  const session = await createUnpublishedSession(ctx, {
    id: SessionId(`policy-${turns}-${String(reportUsage)}-${String(usage.inputTokens)}-${String(realStream)}`),
  })
  const text = 'fixture '.repeat(40).trim()
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${text} user ${turn}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'initial',
      })
      session.append('request/context', { provider: MODEL, model: MODEL, contextWindow: WINDOW })
    }
    const usageChunks = reportUsage ? [{ type: 'chunk' as const, time: 4, chunk: { type: 'usage' as const, usage } }] : []
    const stream: SessionEventMap['assistant/message']['stream'] = realStream && turn === turns
      ? [
        { type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'chunk', time: 2, chunk: { type: 'text-delta', index: 0, text: `${text} assistant ${turn}` } },
        {
          type: 'chunk',
          time: 3,
          chunk: {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: `${text} assistant ${turn}` },
          },
        },
        ...usageChunks,
        { type: 'chunk', time: 5, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ]
      : []
    session.append('assistant/message', {
      stream,
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `${text} assistant ${turn}` }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      ...reportUsage && turn === turns ? { usage } : {},
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: turns + 1 })
  return session
}

/** Capacity large enough that the two numerators straddle the default threshold. */
const WINDOW = 10_000

function agent(session: Session): Agent {
  return { session, options: {} } as Agent
}

function preStep(ctx: Context, owner: Agent, signal = SIGNAL): Promise<unknown> {
  return agentEvents(ctx, owner).waterfall(
    'agent/pre-step', { messages: [], turn: 1, step: 1, signal, modelSelection: { provider: MODEL, model: MODEL } },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
}

function recover(ctx: Context, owner: Agent): Promise<boolean> {
  const failure: LlmFailure = { message: 'overflow', code: CONTEXT_WINDOW_EXCEEDED_CODE }
  const turn = owner.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn ?? 1
  return agentEvents(ctx, owner).waterfall(
    'agent/request-finish',
    {
      turn,
      step: 1,
      attemptId: brandString<LlmAttemptId>('test:1'),
      config: { provider: MODEL, model: MODEL },
      reason: { kind: 'error', failure },
      startTime: 0,
      endTime: 0,
      retryPolicy: undefined,
      signal: SIGNAL,
    },
    (): Promise<RequestFinishAction> => Promise.resolve(undefined),
  ).then(action => action?.kind === 'retry')
}

/** The context-meter numerator, selected exactly as `contextOccupancy` selects it. */
function meterNumerator(ctx: Context, session: Session): number {
  const pressure = ctx.sessionProjections.getProjections(session, ['contextPressure']).values.contextPressure
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  expect(used).toBeDefined()
  return used!
}

function compacted(session: Session): boolean {
  return session.snapshotEvents().some(event => event.type === 'compaction/summary')
}

describe('context-meter numerator', () => {
  // The engine's numerator is not exposed, so each case brackets it: a budget
  // equal to the projection must trigger, and one token above it must not.
  // That pins the value the engine compares without asserting any arithmetic
  // relation to the meter total.
  async function triggersAt(ctx: Context, session: Session, thresholdTokens: number): Promise<boolean> {
    const engine = new TestEngine(ctx, { thresholdRatio: thresholdTokens / WINDOW, retainTokens: 500 })
    await preStep(ctx, agent(session))
    return engine.calls > 0
  }

  it('is the projection the context meter publishes, on a session whose stream is a real one', async () => {
    const probe = await createContext(WINDOW)
    const streamed = await conversation(probe, 4, true, USAGE, true)
    const projected = meterNumerator(probe, streamed)
    // A recorded output stream prices the anchored call heuristically, so the
    // meter total differs from the projection by something other than the
    // reported output tokens: the two candidate numerators are genuinely
    // different values here, and neither difference is assumed.
    const total = probe.tokenMeter.measure(streamed).totalTokens
    expect(total).not.toBe(projected)
    expect(total).not.toBe(projected + OUTPUT_TOKENS)

    const atLimit = await createContext(WINDOW)
    expect(await triggersAt(atLimit, await conversation(atLimit, 4, true, USAGE, true), projected)).toBe(true)
    const aboveLimit = await createContext(WINDOW)
    expect(await triggersAt(aboveLimit, await conversation(aboveLimit, 4, true, USAGE, true), projected + 1)).toBe(false)
  })

  it('is the same projection when the log kept no output stream', async () => {
    const probe = await createContext(WINDOW)
    const projected = meterNumerator(probe, await conversation(probe))

    const atLimit = await createContext(WINDOW)
    expect(await triggersAt(atLimit, await conversation(atLimit), projected)).toBe(true)
    const aboveLimit = await createContext(WINDOW)
    expect(await triggersAt(aboveLimit, await conversation(aboveLimit), projected + 1)).toBe(false)
  })

  it('trails the meter total by the reported output only in the special case of an empty stream', async () => {
    const ctx = await createContext(WINDOW)
    const session = await conversation(ctx)
    const projected = meterNumerator(ctx, session)

    // `stream: []` prices the anchored call's output at zero, which is the one
    // arrangement where the difference is exactly `outputTokens`. A recorded
    // stream prices it heuristically instead, and the difference moves — in
    // either direction — so no general arithmetic relation holds.
    expect(ctx.tokenMeter.measure(session).totalTokens).toBe(projected + OUTPUT_TOKENS)
  })

  it('triggers on the displayed occupancy, not on the meter total that also carries response output', async () => {
    const ctx = await createContext(WINDOW)
    const session = await conversation(ctx)
    const projected = meterNumerator(ctx, session)
    const total = ctx.tokenMeter.measure(session).totalTokens
    // A ratio whose budget sits strictly between the two candidate numerators:
    // the meter total alone would qualify, the displayed occupancy does not.
    const ratio = (projected + OUTPUT_TOKENS / 2) / WINDOW
    expect(Math.floor(WINDOW * ratio)).toBeGreaterThan(projected)
    expect(Math.floor(WINDOW * ratio)).toBeLessThan(total)
    const engine = new TestEngine(ctx, { thresholdRatio: ratio, retainTokens: 500 })

    await preStep(ctx, agent(session))

    expect(engine.calls).toBe(0)
    expect(compacted(session)).toBe(false)
  })

  it('keeps the route-priced meter total when a usage sample is too small to anchor it', async () => {
    const ctx = await createContext(WINDOW)
    // A sample this far below the priced history cannot anchor the measurement,
    // so the meter stays on its own route-priced estimate while the projection
    // still publishes the provider figure the meter would display.
    const session = await conversation(ctx, 4, true, { inputTokens: 3, outputTokens: 3 })
    const measurement = ctx.tokenMeter.measure(session)
    expect(measurement.baseline.kind).toBe('estimated')
    expect(meterNumerator(ctx, session)).toBeLessThan(measurement.totalTokens)
    const engine = new TestEngine(ctx, {
      thresholdRatio: (measurement.totalTokens - 1) / WINDOW,
      retainTokens: 20,
    })

    await preStep(ctx, agent(session))

    expect(engine.calls).toBe(1)
  })

  it('falls back to the meter total before any provider usage is reported', async () => {
    const ctx = await createContext(WINDOW)
    const session = await conversation(ctx, 4, false)
    expect(ctx.sessionProjections.getProjections(session, ['contextPressure']).values.contextPressure)
      .not.toHaveProperty('pressureTokens')
    const total = ctx.tokenMeter.measure(session).totalTokens
    const engine = new TestEngine(ctx, {
      thresholdRatio: (total - 1) / WINDOW,
      retainTokens: 20,
    })

    await preStep(ctx, agent(session))

    expect(engine.calls).toBe(1)
  })
})

describe('live compaction policy', () => {
  it('keeps the configured threshold when no policy service is mounted', async () => {
    const ctx = await createContext(WINDOW)
    const session = await conversation(ctx)
    const projected = meterNumerator(ctx, session)
    const engine = new TestEngine(ctx, { retainTail: true, retainTokens: 500 })
    expect(projected).toBeLessThan(Math.floor(WINDOW * 0.8))

    await preStep(ctx, agent(session))

    expect(engine.calls).toBe(0)
  })

  it('compacts at the policy threshold instead of the configured one', async () => {
    const ctx = await createContext(WINDOW)
    const policy = new TestPolicy(ctx)
    const session = await conversation(ctx)
    const projected = meterNumerator(ctx, session)
    policy.ratio = (projected - 1) / WINDOW
    const engine = new TestEngine(ctx, { retainTail: true, retainTokens: 500 })

    await preStep(ctx, agent(session))

    expect(engine.calls).toBe(1)
    expect(compacted(session)).toBe(true)
  })

  it('outranks a modelPolicies threshold while that override keeps its retention', async () => {
    const shadowedUnder = async (retainTokens: number): Promise<number> => {
      const ctx = await createContext(WINDOW)
      const policy = new TestPolicy(ctx)
      const session = await conversation(ctx)
      policy.ratio = (meterNumerator(ctx, session) - 1) / WINDOW
      const engine = new TestEngine(ctx, {
        retainTail: true,
        retainTokens: 500,
        // A threshold this per-model override could never reach on its own.
        modelPolicies: [{ provider: MODEL, model: MODEL, thresholdRatio: 1, retainTail: true, retainTokens }],
      })

      await preStep(ctx, agent(session))

      expect(engine.calls).toBe(1)
      const summary = session.snapshotEvents().find(event => event.type === 'compaction/summary')
      return summary?.data.shadowedSeqs.length ?? 0
    }

    // Compaction ran despite the override's threshold of 1, and the override's
    // own retention still decided how much of the tail survived.
    expect(await shadowedUnder(400)).toBeLessThan(await shadowedUnder(20))
  })

  it('skips the pressure path while the policy is disabled, and resumes when it is re-enabled', async () => {
    const ctx = await createContext(WINDOW)
    const policy = new TestPolicy(ctx)
    const session = await conversation(ctx)
    policy.ratio = (meterNumerator(ctx, session) - 1) / WINDOW
    policy.enabled = false
    const engine = new TestEngine(ctx, { retainTail: true, retainTokens: 500 })

    await preStep(ctx, agent(session))
    expect(engine.calls).toBe(0)

    policy.enabled = true
    await preStep(ctx, agent(session))
    expect(engine.calls).toBe(1)
  })

  it('recovers from a provider-confirmed overflow even while the policy is disabled', async () => {
    const ctx = await createContext(WINDOW)
    const policy = new TestPolicy(ctx)
    policy.enabled = false
    const engine = new TestEngine(ctx, { thresholdRatio: 1, retainTail: true, retainTokens: 500 })
    const session = await conversation(ctx, 3)

    expect(await recover(ctx, agent(session))).toBe(true)

    expect(engine.calls).toBe(1)
    expect(compacted(session)).toBe(true)
  })

  it.each([
    ['above one', 1.5],
    ['not positive', 0],
    ['below the retained tail', 0.05],
  ])('warns once per routed target for a threshold %s and keeps the configured ratio', async (_name, ratio) => {
    const ctx = await createContext(WINDOW)
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const policy = new TestPolicy(ctx)
    policy.ratio = ratio
    const session = await conversation(ctx)
    const projected = meterNumerator(ctx, session)
    const engine = new TestEngine(ctx, {
      thresholdRatio: (projected - 1) / WINDOW,
      retainTail: true,
      retainTokens: 500,
    })

    await preStep(ctx, agent(session))
    await preStep(ctx, agent(session))

    expect(warnings).toEqual([
      expect.stringContaining(`compaction policy threshold ratio ${ratio} is unusable for ${MODEL}/${MODEL}`),
    ])
    // The configured ratio still governed, so compaction ran on the first step.
    expect(engine.calls).toBeGreaterThanOrEqual(1)
  })
})

describe('automatic failure record', () => {
  it('leaves a durable errored compaction/end the conversation can render', async () => {
    const ctx = await createContext(WINDOW)
    ctx.logger.warn = vi.fn() as typeof ctx.logger.warn
    const policy = new TestPolicy(ctx)
    const session = await conversation(ctx)
    policy.ratio = (meterNumerator(ctx, session) - 1) / WINDOW
    const engine = new TestEngine(ctx, { retainTail: true, retainTokens: 500 })
    engine.error = new Error('summarizer unavailable')

    await preStep(ctx, agent(session))

    const end = session.snapshotEvents().find(event => event.type === 'compaction/end')
    expect(end?.data.error).toContain('summarizer unavailable')
    expect(compacted(session)).toBe(false)
  })
})
