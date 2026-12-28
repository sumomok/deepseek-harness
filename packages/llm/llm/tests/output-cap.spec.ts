/** Unit tests for fitted output caps in {@link @deepseek-ai/dsh-llm}. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createMessage, createSystemMessage, createUserMessage, isAgentLoopRequest, LlmAdapter, markAgentLoopRequest } from '../src/index.ts'
import type { FinishReason, GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '../src/index.ts'
import { estimateRequestInputTokens, fitOutputCap, fittedRequestCap } from '../src/output-cap.ts'

describe('fittedRequestCap', () => {
  it.each([
    { name: 'keeps the configured cap when room minus margin fits', maxTokens: 256_000, contextWindow: 1_000_000, inputTokens: 600_000, cap: 256_000 },
    { name: 'holds back the 32,768-token margin ceiling for large rooms', maxTokens: 256_000, contextWindow: 1_000_000, inputTokens: 800_000, cap: 167_232 },
    { name: 'holds back a quarter of smaller rooms', maxTokens: 64_000, contextWindow: 100_000, inputTokens: 80_000, cap: 15_000 },
    { name: 'floors at 1,024 tokens when room is tight or negative', maxTokens: 64_000, contextWindow: 100_000, inputTokens: 105_000, cap: 1_024 },
    { name: 'keeps a configured cap below 1,024 unchanged', maxTokens: 512, contextWindow: 100_000, inputTokens: 99_900, cap: 512 },
  ])('$name', ({ maxTokens, contextWindow, inputTokens, cap }) => {
    expect(fittedRequestCap(maxTokens, contextWindow, inputTokens)).toBe(cap)
  })
})

describe('fitOutputCap', () => {
  it('returns the configured cap unchanged when maxTokens or contextWindow is absent', () => {
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
    expect(fitOutputCap({ messages }, 10_000)).toBeUndefined()
    expect(fitOutputCap({ messages, maxTokens: 4_000 }, undefined)).toBe(4_000)
  })

  it('prices system prompt, messages, and tool schemas when fitting the cap', () => {
    const messages = [
      createSystemMessage('sys'),
      createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(4_000) }], source: { kind: 'user' } }),
    ]
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }]
    const inputTokens = estimateRequestInputTokens({ system: 'outer', messages, tools })
    expect(inputTokens).toBeGreaterThan(1_000)
    expect(fitOutputCap({ system: 'outer', messages, tools, maxTokens: 3_000 }, 4_000))
      .toBe(fittedRequestCap(3_000, 4_000, inputTokens))
  })

  it('prefers measuredInputTokens over local heuristic estimation when provided', () => {
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(400_000) }], source: { kind: 'user' } }),
    ]
    // Local heuristic exceeds the 100,000-token context window and would floor at 1,024.
    expect(fitOutputCap({ messages, maxTokens: 16_000 }, 100_000)).toBe(1_024)
    // Authoritative upstream prompt measurement preserves the full configured cap.
    expect(fitOutputCap({ messages, maxTokens: 16_000, measuredInputTokens: 20_000 }, 100_000))
      .toBe(fittedRequestCap(16_000, 100_000, 20_000))
    expect(fitOutputCap({ messages, maxTokens: 16_000, measuredInputTokens: 20_000 }, 100_000))
      .toBe(16_000)
  })
})

describe('estimateRequestInputTokens', () => {
  it('prices a system message as its trimmed text joined by blank lines, without per-block overhead', () => {
    const system = createMessage({
      role: 'system',
      content: [{ type: 'text', text: ' abcd ' }, { type: 'text', text: ' ' }, { type: 'text', text: 'efgh' }],
      source: { kind: 'system-prompt' },
    })
    expect(estimateRequestInputTokens({ messages: [system] })).toBe(Math.ceil('abcd\n\nefgh'.length / 4) + 4)
  })

  it('prices a system message without text to zero', () => {
    expect(estimateRequestInputTokens({ messages: [createSystemMessage('')] })).toBe(0)
  })

  it('prices an image by the JSON length of its reference, without the offload mark', () => {
    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    } as const
    const user = createUserMessage({ content: [{ type: 'image', attachment, offloaded: true }], source: { kind: 'user' } })
    expect(estimateRequestInputTokens({ messages: [user] }))
      .toBe(Math.ceil(JSON.stringify({ type: 'image', attachment }).length / 4) + 4 + 4)
  })

  it('prices a block outside text, reasoning, tool calls, and images by its JSON length', () => {
    const block = { type: 'tool-removal', toolName: 'read' } as const
    const json = Math.ceil(JSON.stringify(block).length / 4)
    const system = createMessage({ role: 'system', content: [block], source: { kind: 'system-prompt' } })
    expect(estimateRequestInputTokens({ messages: [system] })).toBe(json + 4)
    const user = createUserMessage({ content: [block], source: { kind: 'user' } })
    expect(estimateRequestInputTokens({ messages: [user] })).toBe(json + 4 + 4)
  })
})

/** Finishes every reply with one reason on a route with a 10,000-token context window. */
class FinishingAdapter extends LlmAdapter {
  readonly sentCaps: (number | undefined)[] = []
  readonly sentMeasured: (number | undefined)[] = []
  readonly sentIsLoop: boolean[] = []

  constructor(private readonly reason: FinishReason) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 10_000 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.sentCaps.push(options.maxTokens)
    this.sentMeasured.push(options.measuredInputTokens)
    this.sentIsLoop.push(isAgentLoopRequest(options))
    yield { type: 'finish', reason: this.reason }
  }
}

describe('LlmRuntime output cap', () => {
  /** Stream one request of about `inputTokens` estimated input and return the adapter and the finish reason. */
  async function finish(
    reason: FinishReason,
    inputTokens: number,
  ): Promise<{ adapter: FinishingAdapter; reason: FinishReason | undefined }> {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new FinishingAdapter(reason)
    ctx.llm.registerAdapter(['fitted'], adapter)
    try {
      let finished: FinishReason | undefined
      const messages = [createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(inputTokens * 4) }], source: { kind: 'user' } })]
      for await (const chunk of ctx.llm.stream({ provider: 'fitted', model: 'fitted', messages, maxTokens: 4_000 })) {
        if (chunk.type === 'finish') finished = chunk.reason
      }
      return { adapter, reason: finished }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  it('reports the lowered cap on a reply cut at it', async () => {
    const { adapter, reason } = await finish({ kind: 'max-tokens' }, 8_000)
    const [lowered] = adapter.sentCaps
    expect(lowered).toBeLessThan(4_000)
    expect(reason).toEqual({ kind: 'max-tokens', maxTokens: lowered })
  })

  it('leaves a reply cut at the request cap without a reported cap', async () => {
    const { adapter, reason } = await finish({ kind: 'max-tokens' }, 1_000)
    expect(adapter.sentCaps).toEqual([4_000])
    expect(reason).toEqual({ kind: 'max-tokens' })
  })

  it('leaves a reply that ends within the lowered cap unchanged', async () => {
    const { adapter, reason } = await finish({ kind: 'stop' }, 8_000)
    expect(adapter.sentCaps[0]).toBeLessThan(4_000)
    expect(reason).toEqual({ kind: 'stop' })
  })

  it('uses measuredInputTokens when fitting maxTokens at adapter dispatch', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new FinishingAdapter({ kind: 'stop' })
    ctx.llm.registerAdapter(['fitted'], adapter)
    try {
      const messages = [createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(50_000) }], source: { kind: 'user' } })]
      for await (const _chunk of ctx.llm.stream({
        provider: 'fitted',
        model: 'fitted',
        messages,
        maxTokens: 4_000,
        measuredInputTokens: 2_000,
      })) { /* drain */ }
      expect(adapter.sentCaps).toEqual([4_000])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolves measuredInputTokens via llm/input-tokens bail without overriding caller values or losing loop identity', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new FinishingAdapter({ kind: 'stop' })
    ctx.llm.registerAdapter(['fitted'], adapter)
    let bailCalls = 0
    ctx.on('llm/input-tokens', (options) => {
      bailCalls += 1
      return isAgentLoopRequest(options) ? 2_000 : undefined
    })
    try {
      const messages = [createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(50_000) }], source: { kind: 'user' } })]
      const loopRequest = markAgentLoopRequest(Object.freeze({
        provider: 'fitted',
        model: 'fitted',
        messages,
        maxTokens: 4_000,
      }))
      for await (const _chunk of ctx.llm.stream(loopRequest)) { /* drain */ }
      expect(bailCalls).toBe(1)
      expect(adapter.sentCaps).toEqual([4_000])
      expect(adapter.sentMeasured).toEqual([2_000])
      expect(adapter.sentIsLoop).toEqual([true])

      // Caller-supplied measuredInputTokens bypasses the bail event.
      for await (const _chunk of ctx.llm.stream({
        provider: 'fitted',
        model: 'fitted',
        messages,
        maxTokens: 4_000,
        measuredInputTokens: 1_500,
      })) { /* drain */ }
      expect(bailCalls).toBe(1)
      expect(adapter.sentMeasured).toEqual([2_000, 1_500])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
