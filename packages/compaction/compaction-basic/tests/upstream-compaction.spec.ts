import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import {
  createDetachedSession,
  createTestAgent,
  mountAgentLoopTestDependencies,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { CompactionId, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import { selectCompactableRange } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import LlmRuntime, {
  AssistantStreamAccumulator,
  LlmAdapter,
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmAttemptId,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

const SIGNAL = new AbortController().signal
const REFUSAL_ERROR_MESSAGE = '422: {"error":{"code":"compaction_refused","message":"managed upstream"}}'

class RecordingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(
    private readonly windows: Readonly<Record<string, number>>,
    private readonly onStream: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const contextWindow = this.windows[`${provider}/${model}`] ?? this.windows[provider] ?? 1_000
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow },
    })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return this.onStream(options)
  }
}

function textChunks(text: string, usage?: TokenUsage): AsyncIterable<StreamChunk> {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function errorChunks(code: string, message: string): AsyncIterable<StreamChunk> {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
  })()
}

function makeAgent(
  session: Session,
  selected: { provider: string; model: string },
): Agent {
  const controller = new AbortController()
  let current = selected
  return {
    session,
    status: 'idle',
    options: { provider: selected.provider, model: selected.model },
    model: {
      current: () => current,
      select: (next: { provider: string; model: string }) => {
        current = next
        const append = session.append.bind(session) as (type: string, data: object) => unknown
        append('model/selection', { provider: next.provider, model: next.model })
      },
    },
    runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => task(controller.signal),
  } as Agent
}

function appendUsageStep(
  session: Session,
  options: {
    provider: string
    model: string
    turn: number
    step: number
    userText?: string
    assistantText?: string
    usage?: TokenUsage
    logHeader?: boolean
    toolResultText?: string
  },
): void {
  if (options.userText !== undefined) {
    session.append('turn/start', { turn: options.turn })
    if (options.logHeader !== false) {
      session.append('request/header', {
        header: {
          config: { provider: options.provider, model: options.model },
          tools: [{ name: 'bash', description: 'Run command', parameters: { type: 'object' } }],
        },
        reason: options.turn === 1 ? 'initial' : 'change',
      })
    }
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: options.userText }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  session.append('step/start', { turn: options.turn, step: options.step })
  const blocks = options.toolResultText === undefined
    ? [{ type: 'text' as const, text: options.assistantText ?? 'reply' }]
    : [{ type: 'tool-call' as const, id: ToolCallId(`call-${options.turn}-${options.step}`), name: 'bash', arguments: '{}' }]
  const accumulator = new AssistantStreamAccumulator()
  let tick = 0
  for (const [index, block] of blocks.entries()) {
    accumulator.push({ time: tick++, chunk: { type: 'block-start', index, blockType: block.type } })
    accumulator.push({ time: tick++, chunk: { type: 'block-end', index, block } })
  }
  if (options.usage !== undefined) {
    accumulator.push({ time: tick++, chunk: { type: 'usage', usage: options.usage } })
  }
  accumulator.push({ time: tick++, chunk: { type: 'finish', reason: { kind: 'stop' } } })
  session.append('assistant/message', {
    stream: [...accumulator.snapshot()],
    turn: options.turn,
    step: options.step,
    message: createMessage({
      role: 'assistant',
      content: blocks,
      source: { kind: 'model', provider: options.provider, model: options.model },
    }),
    ...options.usage === undefined ? {} : { usage: options.usage },
  }, { surfaceOp: 'append' })
  if (options.toolResultText !== undefined) {
    const callId = ToolCallId(`call-${options.turn}-${options.step}`)
    session.append('tool/call', { turn: options.turn, step: options.step, callId, name: 'bash', arguments: '{}' })
    session.append('tool/result', {
      turn: options.turn,
      step: options.step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: options.toolResultText }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn: options.turn, step: options.step })
}

function appendOversizedConversation(session: Session, provider: string, model: string): void {
  appendUsageStep(session, {
    provider,
    model,
    turn: 1,
    step: 1,
    userText: 'work '.repeat(500),
    toolResultText: 'tool output '.repeat(1_500),
  })
  appendUsageStep(session, {
    provider,
    model,
    turn: 1,
    step: 2,
    assistantText: 'handled tool result',
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'next question '.repeat(300) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  appendUsageStep(session, {
    provider,
    model,
    turn: 2,
    step: 1,
    assistantText: 'follow-up answer',
  })
}

function markUsageDrop(session: Session, provider: string, model: string): void {
  appendUsageStep(session, {
    provider,
    model,
    turn: 1,
    step: 1,
    userText: 'bulk '.repeat(25_000),
    toolResultText: 'tool output '.repeat(1_500),
    usage: { inputTokens: 32_000, outputTokens: 100 },
  })
  appendUsageStep(session, {
    provider,
    model,
    turn: 1,
    step: 2,
    assistantText: 'after upstream compaction',
    usage: { inputTokens: 8_000, outputTokens: 100 },
  })
}

function markRefused(session: Session, turn = 2): void {
  const compactionId = CompactionId(`refused-${String(session.seq)}`)
  session.append('compaction/start', { compactionId, turn })
  session.append('compaction/end', { compactionId, turn, error: REFUSAL_ERROR_MESSAGE })
}

function createHarness(options: {
  windows?: Readonly<Record<string, number>>
  onStream?: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  config?: BasicCompactionConfig
  withPruner?: boolean
} = {}) {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  new PersistedSessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  const pruner = options.withPruner === true
    ? new ToolResultPruner(ctx, { thresholdChars: 500, headChars: 40, tailChars: 40 })
    : undefined
  const adapter = new RecordingAdapter(
    options.windows ?? { proxy: 2_000, other: 1_000 },
    options.onStream ?? (() => textChunks('compact summary')),
  )
  ctx.llm.registerAdapter(['proxy', 'other'], adapter)
  const compact = new BasicCompactionEngine(ctx, {
    auto: true,
    headroomTokens: 0,
    thresholdRatio: 0.5,
    retainTail: false,
    retainTokens: 0,
    quoteTokens: 0,
    maxTokens: 64,
    maxConsecutiveFailures: 2,
    ...options.config,
  })
  onTestFinished(() => ctx.fiber.dispose())
  return { ctx, adapter, compact, pruner }
}

describe('upstream-managed compaction integration in BasicCompactionEngine', () => {
  it('skips both tool-result pruning and summarization on pressure across all upstream statuses', async () => {
    const { ctx, adapter, compact, pruner } = createHarness({ withPruner: true })

    // 1. usage-drop (route scope)
    const dropSession = await createDetachedSession(ctx, { id: SessionId('pressure-drop') })
    markUsageDrop(dropSession, 'proxy', 'model-a')
    expect(pruner?.previewSessionPrune(dropSession).entries.length).toBeGreaterThan(0)
    expect(ctx.tokenMeter.upstreamCompaction(dropSession, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'usage-drop', scope: 'route' })
    expect(await compact.compactIfNeeded(makeAgent(dropSession, { provider: 'proxy', model: 'model-a' }), 'pressure', SIGNAL))
      .toBeNull()
    expect(dropSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(adapter.calls).toHaveLength(0)

    // 2. refused (route scope)
    const refusedSession = await createDetachedSession(ctx, { id: SessionId('pressure-refused') })
    appendOversizedConversation(refusedSession, 'proxy', 'model-a')
    markRefused(refusedSession)
    expect(pruner?.previewSessionPrune(refusedSession).entries.length).toBeGreaterThan(0)
    expect(ctx.tokenMeter.upstreamCompaction(refusedSession, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })
    expect(await compact.compactIfNeeded(makeAgent(refusedSession, { provider: 'proxy', model: 'model-a' }), 'pressure', SIGNAL))
      .toBeNull()
    expect(refusedSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(adapter.calls).toHaveLength(0)

    // 3. provider-inherited (same provider, different model)
    const append = refusedSession.append.bind(refusedSession) as (type: string, data: object) => unknown
    append('model/selection', { provider: 'proxy', model: 'model-b' })
    expect(pruner?.previewSessionPrune(refusedSession).entries.length).toBeGreaterThan(0)
    expect(ctx.tokenMeter.upstreamCompaction(refusedSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })
    expect(await compact.compactIfNeeded(makeAgent(refusedSession, { provider: 'proxy', model: 'model-b' }), 'pressure', SIGNAL))
      .toBeNull()
    expect(refusedSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(adapter.calls).toHaveLength(0)
  })

  it('handles first-time pressure refusal without warning noise, pruning, or circuit increment', async () => {
    const { ctx, adapter, compact, pruner } = createHarness({
      withPruner: true,
      onStream: () => errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE),
    })
    const warns: string[] = []
    ctx.logger.warn = ((message: string) => void warns.push(message)) as typeof ctx.logger.warn

    const session = await createDetachedSession(ctx, { id: SessionId('pressure-first-422') })
    appendOversizedConversation(session, 'proxy', 'model-a')
    const owner = makeAgent(session, { provider: 'proxy', model: 'model-a' })
    expect(pruner?.previewSessionPrune(session).entries.length).toBeGreaterThan(0)

    expect(await compact.compactIfNeeded(owner, 'pressure', SIGNAL)).toBeNull()
    expect(adapter.calls).toHaveLength(1)
    expect(warns).toEqual([])
    expect(session.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })

    // Next pressure attempt skips immediately without another LLM call.
    expect(await compact.compactIfNeeded(owner, 'pressure', SIGNAL)).toBeNull()
    expect(adapter.calls).toHaveLength(1)
  })

  it('gates context-overflow on route refusal, prevents dangling prunes, and never lets summaryFailures block overflow', async () => {
    // 1. Route-refused overflow skips immediately without pruning or calling LLM.
    const refusedHarness = createHarness({ withPruner: true })
    const refusedSession = await createDetachedSession(refusedHarness.ctx, { id: SessionId('overflow-refused') })
    appendOversizedConversation(refusedSession, 'proxy', 'model-a')
    markRefused(refusedSession)
    expect(refusedHarness.pruner?.previewSessionPrune(refusedSession).entries.length).toBeGreaterThan(0)
    expect(await refusedHarness.compact.compactIfNeeded(
      makeAgent(refusedSession, { provider: 'proxy', model: 'model-a' }),
      'context-overflow',
      SIGNAL,
    )).toBeNull()
    expect(refusedHarness.adapter.calls).toHaveLength(0)
    expect(refusedSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)

    // 2. provider-inherited overflow with range === null does not apply tool-result pruning.
    const noRangeHarness = createHarness({ withPruner: true })
    const inheritedNoRange = await createDetachedSession(noRangeHarness.ctx, { id: SessionId('overflow-inherited-no-range') })
    inheritedNoRange.append('turn/start', { turn: 1 })
    inheritedNoRange.append('request/header', {
      header: { config: { provider: 'proxy', model: 'model-a' } },
      reason: 'initial',
    })
    markRefused(inheritedNoRange, 1)
    inheritedNoRange.append('request/header', {
      header: { config: { provider: 'proxy', model: 'model-b' } },
      reason: 'change',
    })
    inheritedNoRange.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'start tool batch' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const firstCall = ToolCallId('batch-call-1')
    const secondCall = ToolCallId('batch-call-2')
    inheritedNoRange.append('step/start', { turn: 1, step: 1 })
    inheritedNoRange.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: firstCall, name: 'bash', arguments: '{}' },
          { type: 'tool-call', id: secondCall, name: 'bash', arguments: '{}' },
        ],
        source: { kind: 'model', provider: 'proxy', model: 'model-b' },
      }),
    }, { surfaceOp: 'append' })
    inheritedNoRange.append('tool/call', { turn: 1, step: 1, callId: firstCall, name: 'bash', arguments: '{}' })
    inheritedNoRange.append('tool/call', { turn: 1, step: 1, callId: secondCall, name: 'bash', arguments: '{}' })
    inheritedNoRange.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: firstCall,
        content: [{ type: 'text', text: 'huge tool output '.repeat(100) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    expect(noRangeHarness.ctx.tokenMeter.upstreamCompaction(inheritedNoRange, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })
    expect(noRangeHarness.pruner?.previewSessionPrune(inheritedNoRange).entries.length).toBeGreaterThan(0)
    expect(selectCompactableRange(
      inheritedNoRange,
      noRangeHarness.ctx.tokenMeter.measure(inheritedNoRange, inheritedNoRange.requestHeader()),
      0,
      false,
    )).toBeNull()
    expect(await noRangeHarness.compact.compactIfNeeded(
      makeAgent(inheritedNoRange, { provider: 'proxy', model: 'model-b' }),
      'context-overflow',
      SIGNAL,
    )).toBeNull()
    expect(noRangeHarness.adapter.calls).toHaveLength(0)
    expect(inheritedNoRange.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)

    // 3. provider-inherited overflow with range !== null: if 422 refusal lands, zero prunes persist and route upgrades to refused.
    const failingOverflow = createHarness({
      withPruner: true,
      onStream: () => errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE),
    })
    const inheritedSession = await createDetachedSession(failingOverflow.ctx, { id: SessionId('overflow-inherited-422') })
    appendOversizedConversation(inheritedSession, 'proxy', 'model-a')
    markRefused(inheritedSession)
    inheritedSession.append('request/header', {
      header: { config: { provider: 'proxy', model: 'model-b' } },
      reason: 'change',
    })
    appendUsageStep(inheritedSession, {
      provider: 'proxy',
      model: 'model-b',
      turn: 2,
      step: 2,
      assistantText: 'model-b reply',
    })
    expect(failingOverflow.ctx.tokenMeter.upstreamCompaction(inheritedSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })
    expect(failingOverflow.pruner?.previewSessionPrune(inheritedSession).entries.length).toBeGreaterThan(0)
    await expect(failingOverflow.compact.compactIfNeeded(
      makeAgent(inheritedSession, { provider: 'proxy', model: 'model-b' }),
      'context-overflow',
      SIGNAL,
    )).rejects.toThrow(REFUSAL_ERROR_MESSAGE)
    expect(inheritedSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(failingOverflow.ctx.tokenMeter.upstreamCompaction(inheritedSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })

    // 4. summaryFailures circuit breaker blocks pressure, NEVER context-overflow; overflow success clears it.
    let failSummaries = true
    const breakerHarness = createHarness({
      config: { maxConsecutiveFailures: 2 },
      onStream: () => failSummaries
        ? errorChunks('TRANSPORT', 'Connection error.')
        : textChunks('recovered summary'),
    })
    const breakerSession = await createDetachedSession(breakerHarness.ctx, { id: SessionId('overflow-bypasses-breaker') })
    appendOversizedConversation(breakerSession, 'proxy', 'model-a')
    const breakerAgent = makeAgent(breakerSession, { provider: 'proxy', model: 'model-a' })

    await expect(breakerHarness.compact.compactIfNeeded(breakerAgent, 'pressure', SIGNAL)).rejects.toThrow('Connection error.')
    await expect(breakerHarness.compact.compactIfNeeded(breakerAgent, 'pressure', SIGNAL)).rejects.toThrow('Connection error.')
    // Circuit is now open for pressure.
    expect(await breakerHarness.compact.compactIfNeeded(breakerAgent, 'pressure', SIGNAL)).toBeNull()
    expect(breakerHarness.adapter.calls).toHaveLength(2)

    // Overflow bypasses the open pressure circuit breaker and succeeds.
    failSummaries = false
    const recovered = await breakerHarness.compact.compactIfNeeded(breakerAgent, 'context-overflow', SIGNAL)
    expect(recovered).not.toBeNull()
    expect(breakerHarness.adapter.calls).toHaveLength(3)
  })

  it('allows same-provider model switches without pruning or MODEL_SWITCH_COMPACTION_FAILED on upstream routes', async () => {
    // Case A: upstream already active -> skips pruneSession and pre-switch summarization completely.
    const activeHarness = createHarness({
      withPruner: true,
      windows: { 'proxy/large': 100_000, 'proxy/small': 1_000 },
    })
    const activeSession = await createDetachedSession(activeHarness.ctx, { id: SessionId('switch-same-provider-active') })
    appendOversizedConversation(activeSession, 'proxy', 'large')
    markRefused(activeSession)
    expect(activeHarness.pruner?.previewSessionPrune(activeSession).entries.length).toBeGreaterThan(0)
    const activeAgent = makeAgent(activeSession, { provider: 'proxy', model: 'small' })

    await expect(agentEvents(activeHarness.ctx, activeAgent).waterfall(
      'agent/pre-step',
      { turn: 2, step: 2, signal: SIGNAL, messages: [], modelSelection: { provider: 'proxy', model: 'small' } },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(activeHarness.adapter.calls).toHaveLength(0)
    expect(activeSession.snapshotEvents().filter(event => event.type === 'compaction/prune')).toHaveLength(0)
    expect(activeSession.snapshotEvents().filter(event => event.type === 'compaction/start')).toHaveLength(1) // only the initial markRefused

    // Case B: very first same-provider refusal -> does not fire second doomed 422 and does not throw MODEL_SWITCH_COMPACTION_FAILED.
    const firstHarness = createHarness({
      windows: { 'proxy/large': 100_000, 'proxy/small': 1_000 },
      onStream: () => errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE),
    })
    const firstSession = await createDetachedSession(firstHarness.ctx, { id: SessionId('switch-same-provider-first-422') })
    appendOversizedConversation(firstSession, 'proxy', 'large')
    const firstAgent = makeAgent(firstSession, { provider: 'proxy', model: 'small' })

    await expect(agentEvents(firstHarness.ctx, firstAgent).waterfall(
      'agent/pre-step',
      { turn: 2, step: 2, signal: SIGNAL, messages: [], modelSelection: { provider: 'proxy', model: 'small' } },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )).resolves.toEqual({ kind: 'enter', messages: [] })
    // Only ONE call to proxy/large (never retried on proxy/small).
    expect(firstHarness.adapter.calls).toHaveLength(1)
    expect(firstHarness.adapter.calls[0]).toMatchObject({ provider: 'proxy', model: 'large', purpose: 'compaction' })
    expect(firstHarness.ctx.tokenMeter.upstreamCompaction(firstSession, { provider: 'proxy', model: 'small' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })
  })

  it('skips doomed 422 on refused old route during cross-provider model switch and blocks fallback to already-refused target', async () => {
    // Case A: proxy/large is already route-refused; switching to other/small summarizes directly on other/small.
    const fastPath = createHarness({
      windows: { 'proxy/large': 100_000, 'other/small': 1_000 },
      onStream: () => textChunks('cross-provider checkpoint'),
    })
    const session = await createDetachedSession(fastPath.ctx, { id: SessionId('switch-cross-provider-fast-path') })
    appendOversizedConversation(session, 'proxy', 'large')
    markRefused(session)
    const owner = makeAgent(session, { provider: 'other', model: 'small' })

    await expect(agentEvents(fastPath.ctx, owner).waterfall(
      'agent/pre-step',
      { turn: 2, step: 2, signal: SIGNAL, messages: [], modelSelection: { provider: 'other', model: 'small' } },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(fastPath.adapter.calls).toHaveLength(1)
    expect(fastPath.adapter.calls[0]).toMatchObject({ provider: 'other', model: 'small', purpose: 'compaction' })
    expect(fastPath.adapter.calls[0]?.tools).toBeUndefined()

    // Case B: proxy/large refuses for the first time while switching to other/small which is ALREADY route-refused -> no second 422.
    const doubleRefused = createHarness({
      windows: { 'proxy/large': 100_000, 'other/small': 1_000 },
      onStream: () => errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE),
    })
    const bothSession = await createDetachedSession(doubleRefused.ctx, { id: SessionId('switch-both-refused') })
    appendUsageStep(bothSession, {
      provider: 'other',
      model: 'small',
      turn: 1,
      step: 1,
      userText: 'first on other',
      assistantText: 'other answer',
    })
    markRefused(bothSession, 1)
    bothSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendUsageStep(bothSession, {
      provider: 'proxy',
      model: 'large',
      turn: 2,
      step: 1,
      userText: 'big '.repeat(800),
      assistantText: 'proxy answer '.repeat(400),
    })
    expect(doubleRefused.ctx.tokenMeter.upstreamCompaction(bothSession, { provider: 'other', model: 'small' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })
    expect(doubleRefused.ctx.tokenMeter.upstreamCompaction(bothSession, { provider: 'proxy', model: 'large' }))
      .toEqual({ active: false })
    const bothAgent = makeAgent(bothSession, { provider: 'other', model: 'small' })

    await expect(agentEvents(doubleRefused.ctx, bothAgent).waterfall(
      'agent/pre-step',
      { turn: 2, step: 2, signal: SIGNAL, messages: [], modelSelection: { provider: 'other', model: 'small' } },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )).rejects.toMatchObject({ code: 'MODEL_SWITCH_COMPACTION_FAILED' })
    // Only ONE call (to proxy/large), never a second doomed 422 to already-refused other/small.
    expect(doubleRefused.adapter.calls).toHaveLength(1)
    expect(doubleRefused.adapter.calls[0]).toMatchObject({ provider: 'proxy', model: 'large' })
  })

  it('attaches measuredInputTokens on upstream-managed non-compaction streams and bypasses cut retries', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(TokenMeter)

    const seen: GenerateOptions[] = []
    let cutReply = false
    const adapter = new class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 10_000 },
        })
      }

      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seen.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'usage', usage: { inputTokens: 1_500, outputTokens: 50 } }
        yield { type: 'finish', reason: { kind: cutReply ? 'max-tokens' : 'stop' } }
      }
    }()
    ctx.llm.registerAdapter(['proxy'], adapter)
    await ctx.plugin(BasicCompactionEngine, {
      auto: true,
      headroomTokens: 0,
      thresholdRatio: 0.9,
      retainTail: false,
      retainTokens: 0,
      quoteTokens: 0,
      maxTokens: 64,
      maxOverflowRetries: 1,
    })

    const agent = await createTestAgent(ctx, SessionId('measured-input-middleware'), {
      provider: 'proxy',
      model: 'model-a',
      maxTokens: 4_000,
    })
    // Seed large uncompressed local history (~10k+ heuristic tokens) with upstream usage drop to 1,500.
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('request/header', {
      header: { config: { provider: 'proxy', model: 'model-a', maxTokens: 4_000 } },
      reason: 'initial',
    })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'history '.repeat(12_000) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendUsageStep(agent.session, {
      provider: 'proxy',
      model: 'model-a',
      turn: 1,
      step: 1,
      usage: { inputTokens: 20_000, outputTokens: 100 },
    })
    appendUsageStep(agent.session, {
      provider: 'proxy',
      model: 'model-a',
      turn: 1,
      step: 2,
      usage: { inputTokens: 1_500, outputTokens: 100 },
    })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(ctx.tokenMeter.upstreamCompaction(agent.session, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'usage-drop', scope: 'route' })

    // Turn 2: local heuristic exceeds the 10,000-token context window, which would lower maxTokens without measuredInputTokens.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'next turn' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(seen).toHaveLength(1)
    expect(seen[0]?.measuredInputTokens).toBeGreaterThan(0)
    expect(seen[0]?.measuredInputTokens).toBeLessThan(3_000)
    // Because measuredInputTokens overrides the inflated local heuristic, configured maxTokens (4_000) is preserved.
    expect(seen[0]?.maxTokens).toBe(4_000)

    // Same-provider switch changes request/header (dropping measurement.baseline from usage -> estimated),
    // verifying fallback to contextPressure.projectedTokens.
    agent.model.select({ provider: 'proxy', model: 'model-b' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'after switch' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(seen).toHaveLength(2)
    expect(seen[1]?.provider).toBe('proxy')
    expect(seen[1]?.model).toBe('model-b')
    expect(seen[1]?.measuredInputTokens).toBeGreaterThan(0)
    expect(seen[1]?.measuredInputTokens).toBeLessThan(3_000)
    expect(seen[1]?.maxTokens).toBe(4_000)

    // purpose: 'compaction' calls must NOT receive measuredInputTokens.
    for await (const _chunk of ctx.llm.stream({
      provider: 'proxy',
      model: 'model-a',
      messages: [],
      sessionId: agent.session.id,
      purpose: 'compaction',
    })) { /* drain */ }
    expect(seen[2]?.measuredInputTokens).toBeUndefined()

    // agent/request-finish cut (lowered max-tokens) on an upstream-managed session returns next() without retry/compaction.
    cutReply = true
    const action = await agentEvents(ctx, agent).waterfall(
      'agent/request-finish',
      {
        turn: 4,
        step: 1,
        attemptId: brandString<LlmAttemptId>('attempt-cut'),
        config: { provider: 'proxy', model: 'model-b', maxTokens: 4_000 },
        reason: { kind: 'max-tokens', maxTokens: 1_024 },
        startTime: 1,
        endTime: 2,
        retryPolicy: undefined,
        signal: SIGNAL,
      },
      () => Promise.resolve(undefined),
    )
    expect(action).toBeUndefined()
    expect(agent.session.snapshotEvents().filter(event => event.type === 'compaction/start')).toHaveLength(0)
  })

  it('resolves measuredInputTokens via llm/input-tokens without re-entering llm/stream, calling prepareCall twice, or affecting auxiliary calls', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(TokenMeter)

    const seen: GenerateOptions[] = []
    let prepareCallCount = 0
    let prependListenerHits = 0

    const adapter = new class extends LlmAdapter {
      override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
        prepareCallCount += 1
        return {
          model: { provider, id: model, name: model, context: { contextWindow: 10_000 } },
          stream: options => this.stream(options),
        }
      }

      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        const contextWindow = 10_000
        return Promise.resolve({ provider, id: model, name: model, context: { contextWindow } })
      }

      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seen.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'usage', usage: { inputTokens: 1_500, outputTokens: 50 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }()
    ctx.llm.registerAdapter(['proxy'], adapter)
    await ctx.plugin(BasicCompactionEngine, {
      auto: true,
      headroomTokens: 0,
      thresholdRatio: 0.9,
      retainTail: false,
      retainTokens: 0,
      quoteTokens: 0,
      maxTokens: 64,
    })
    ctx.on('llm/stream', (_options, next) => {
      prependListenerHits += 1
      return next()
    }, { global: true, prepend: true })

    const agent = await createTestAgent(ctx, SessionId('probe-non-reentrant-input-tokens'), {
      provider: 'proxy',
      model: 'model-a',
      maxTokens: 4_000,
    })
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('request/header', {
      header: { config: { provider: 'proxy', model: 'model-a', maxTokens: 4_000 } },
      reason: 'initial',
    })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'x'.repeat(80_000) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendUsageStep(agent.session, {
      provider: 'proxy',
      model: 'model-a',
      turn: 1,
      step: 1,
      usage: { inputTokens: 20_000, outputTokens: 50 },
    })
    appendUsageStep(agent.session, {
      provider: 'proxy',
      model: 'model-a',
      turn: 1,
      step: 2,
      usage: { inputTokens: 1_500, outputTokens: 50 },
    })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // PROBE 1: single agent turn calls prepareCall once, fires prepended llm/stream once, and supplies measuredInputTokens.
    prepareCallCount = 0
    prependListenerHits = 0
    seen.length = 0
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(prepareCallCount).toBe(1)
    expect(prependListenerHits).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.measuredInputTokens).toBeGreaterThan(0)
    expect(seen[0]?.measuredInputTokens).toBeLessThan(3_000)
    expect(seen[0]?.maxTokens).toBe(4_000)

    // PROBE 2: auxiliary calls (session-title, auto-review, and non-agent-loop
    // requests) keep measuredInputTokens undefined and call prepareCall once.
    for (const purpose of ['session-title', 'auto-review', undefined] as const) {
      prepareCallCount = 0
      prependListenerHits = 0
      seen.length = 0
      const auxCall = await ctx.llm.prepareCall({ provider: 'proxy', model: 'model-a', maxTokens: 128 })
      for await (const _chunk of auxCall.stream({
        ...auxCall.config,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'auxiliary prompt' }], source: { kind: 'user' } })],
        sessionId: agent.session.id,
        ...(purpose === undefined ? {} : { purpose }),
      })) { /* drain */ }
      expect(prepareCallCount, `purpose=${String(purpose)}`).toBe(1)
      expect(prependListenerHits, `purpose=${String(purpose)}`).toBe(1)
      expect(seen, `purpose=${String(purpose)}`).toHaveLength(1)
      expect(seen[0]?.measuredInputTokens, `purpose=${String(purpose)}`).toBeUndefined()
    }
  })

  it('keeps manual /compact as an escape hatch: maps 422 to upstream-managed and clears route on success', async () => {
    let refuse = true
    const { ctx, adapter, compact } = createHarness({
      windows: { proxy: 10_000 },
      config: { thresholdRatio: 0.2 },
      onStream: () => refuse
        ? errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE)
        : textChunks('manual summary'),
    })
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(true)

    const session = await createDetachedSession(ctx, { id: SessionId('manual-escape-hatch') })
    appendOversizedConversation(session, 'proxy', 'model-a')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    markRefused(session, 2)
    const owner = makeAgent(session, { provider: 'proxy', model: 'model-a' })

    // Even when route is already refused, manual compactNow still attempts the request and maps 422 cleanly.
    const refusedAttempt = compact.compactNow(owner, SIGNAL)
    await expect(refusedAttempt).rejects.toBeInstanceOf(ManualCompactionError)
    await expect(refusedAttempt).rejects.toMatchObject({
      code: 'upstream-managed',
      message: 'Compaction is managed automatically by the current model service.',
    })
    expect(adapter.calls).toHaveLength(1)
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })

    // When upstream later accepts manual /compact, route state clears and automatic pressure resumes.
    refuse = false
    const manualResult = await compact.compactNow(owner, SIGNAL)
    expect(manualResult).not.toBeNull()
    expect(adapter.calls).toHaveLength(2)
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: false })

    // Add more oversized turns; automatic pressure compaction now runs again.
    session.append('turn/start', { turn: 3 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'more work '.repeat(600) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendUsageStep(session, {
      provider: 'proxy',
      model: 'model-a',
      turn: 3,
      step: 1,
      assistantText: 'more answers '.repeat(600),
    })
    const resumedPressure = await compact.compactIfNeeded(owner, 'pressure', SIGNAL)
    expect(resumedPressure).not.toBeNull()
    expect(adapter.calls).toHaveLength(3)
  })

  it('does not reset durable summaryFailures when a same-route request/header changes tools', async () => {
    const { ctx, adapter, compact } = createHarness({
      config: { maxConsecutiveFailures: 2 },
      onStream: () => errorChunks('TRANSPORT', 'Connection error.'),
    })
    const session = await createDetachedSession(ctx, { id: SessionId('same-route-tool-header-breaker') })
    appendOversizedConversation(session, 'proxy', 'model-a')
    const owner = makeAgent(session, { provider: 'proxy', model: 'model-a' })

    await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).rejects.toThrow('Connection error.')
    session.append('request/header', {
      header: {
        config: { provider: 'proxy', model: 'model-a' },
        tools: [
          { name: 'bash', description: 'Run command', parameters: { type: 'object' } },
          { name: 'mcp__gateway__find_tools', description: 'Find tools', parameters: { type: 'object' } },
        ],
      },
      reason: 'change',
    })
    await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).rejects.toThrow('Connection error.')
    expect(adapter.calls).toHaveLength(2)

    // Fresh context + engine instance (simulating process restart) still seeds count = 2 across the same-route header update.
    const restarted = createHarness({
      config: { auto: false, maxConsecutiveFailures: 2 },
      onStream: () => errorChunks('TRANSPORT', 'Connection error.'),
    })
    const seededSession = await createDetachedSession(restarted.ctx, {
      id: SessionId('same-route-tool-header-breaker-restarted'),
      seed: session.snapshotEvents(),
    })
    expect(await restarted.compact.compactIfNeeded(
      makeAgent(seededSession, { provider: 'proxy', model: 'model-a' }),
      'pressure',
      SIGNAL,
    )).toBeNull()
    expect(restarted.adapter.calls).toHaveLength(0)
  })

  it('routes manual /compact directly to a same-provider switched model when the previous route is route-refused', async () => {
    // Case A1a: switched same-provider model succeeds -> skips refused model-a, omits model-a tools, clears model-b.
    const successHarness = createHarness({
      windows: { proxy: 10_000 },
      config: { thresholdRatio: 0.2 },
      onStream: () => textChunks('model-b manual summary'),
    })
    vi.spyOn(successHarness.ctx.sessions, 'flush').mockResolvedValue(true)
    const successSession = await createDetachedSession(successHarness.ctx, { id: SessionId('same-provider-manual-ok') })
    appendOversizedConversation(successSession, 'proxy', 'model-a')
    successSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    markRefused(successSession, 2)
    const successAgent = makeAgent(successSession, { provider: 'proxy', model: 'model-a' })
    successAgent.model.select({ provider: 'proxy', model: 'model-b' })
    expect(successHarness.ctx.tokenMeter.upstreamCompaction(successSession, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })
    expect(successHarness.ctx.tokenMeter.upstreamCompaction(successSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })

    const committed = await successHarness.compact.compactNow(successAgent, SIGNAL)
    expect(committed).not.toBeNull()
    expect(successHarness.adapter.calls).toHaveLength(1)
    expect(successHarness.adapter.calls[0]).toMatchObject({ provider: 'proxy', model: 'model-b', purpose: 'compaction' })
    expect(successHarness.adapter.calls[0]?.tools).toBeUndefined()
    expect(successHarness.ctx.tokenMeter.upstreamCompaction(successSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: false })
    expect(successHarness.ctx.tokenMeter.upstreamCompaction(successSession, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })

    // Case A1b: switched same-provider model also refuses 422 -> calls model-b once,
    // maps ManualCompactionError, and marks model-b route-refused.
    const refusedHarness = createHarness({
      windows: { proxy: 10_000 },
      config: { thresholdRatio: 0.2 },
      onStream: () => errorChunks('HTTP_422', REFUSAL_ERROR_MESSAGE),
    })
    vi.spyOn(refusedHarness.ctx.sessions, 'flush').mockResolvedValue(true)
    const refusedSession = await createDetachedSession(refusedHarness.ctx, { id: SessionId('same-provider-manual-422') })
    appendOversizedConversation(refusedSession, 'proxy', 'model-a')
    refusedSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    markRefused(refusedSession, 2)
    const refusedAgent = makeAgent(refusedSession, { provider: 'proxy', model: 'model-a' })
    refusedAgent.model.select({ provider: 'proxy', model: 'model-b' })

    const refusedAttempt = refusedHarness.compact.compactNow(refusedAgent, SIGNAL)
    await expect(refusedAttempt).rejects.toBeInstanceOf(ManualCompactionError)
    await expect(refusedAttempt).rejects.toMatchObject({ code: 'upstream-managed' })
    expect(refusedHarness.adapter.calls).toHaveLength(1)
    expect(refusedHarness.adapter.calls[0]).toMatchObject({ provider: 'proxy', model: 'model-b', purpose: 'compaction' })
    expect(refusedHarness.adapter.calls[0]?.tools).toBeUndefined()
    expect(refusedHarness.ctx.tokenMeter.upstreamCompaction(refusedSession, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })
  })

  it('routes turn-1 context-overflow recovery directly to a same-provider switched model when the previous route is route-refused', async () => {
    const { ctx, adapter, compact } = createHarness({
      windows: { proxy: 10_000 },
      onStream: () => textChunks('model-b overflow summary'),
    })
    const session = await createDetachedSession(ctx, { id: SessionId('same-provider-overflow-turn1') })
    appendOversizedConversation(session, 'proxy', 'model-a')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    markRefused(session, 2)
    const owner = makeAgent(session, { provider: 'proxy', model: 'model-a' })
    owner.model.select({ provider: 'proxy', model: 'model-b' })

    // Turn 3 begins on proxy/model-b and overflows before model-b produces any assistant reply.
    session.append('turn/start', { turn: 3 })
    session.append('request/header', {
      header: {
        config: { provider: 'proxy', model: 'model-b' },
        tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object' } }],
      },
      reason: 'change',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'turn 3 prompt on model-b' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 3, step: 1 })
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: true, reason: 'refused', scope: 'provider-inherited' })

    const recovered = await compact.compactIfNeeded(owner, 'context-overflow', SIGNAL)
    expect(recovered).not.toBeNull()
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]).toMatchObject({ provider: 'proxy', model: 'model-b', purpose: 'compaction' })
    expect(adapter.calls[0]?.tools?.map(tool => tool.name)).toEqual(['read'])
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-b' }))
      .toEqual({ active: false })
    expect(ctx.tokenMeter.upstreamCompaction(session, { provider: 'proxy', model: 'model-a' }))
      .toEqual({ active: true, reason: 'refused', scope: 'route' })
  })
})
