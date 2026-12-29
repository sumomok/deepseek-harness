/** Real SQLite session-search + session-query backend integration for automatic prior-Session recall. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SqliteSessionSearch from '@deepseek-ai/dsh-session-search-sqlite'
import { apply } from '@deepseek-ai/dsh-session-memory-recall'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal

function userEvent(text: string): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(0),
    time: 1,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }
}

function thinkingOnlyEvent(reasoning: string): SessionEvent<'assistant/message'> {
  return {
    type: 'assistant/message',
    seq: SessionSeq(0),
    time: 1,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: reasoning }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    },
  }
}

async function withSqliteContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-recall-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
    await ctx.plugin(SqliteSessionSearch, {
      indexPath: join(root, 'search.sqlite'),
      warmup: false,
    })
    await run(ctx)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

async function runPreStep(
  ctx: Context,
  session: Session,
  text = 'How do we run the focused tests?',
): Promise<UserMessage[]> {
  const user = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  const decision = await ctx.waterfall('agent/pre-step', {
    agent: { session, options: {} } as Agent,
    messages: [user],
    turn: 1,
    step: 1,
    modelSelection: { provider: 'test', model: 'test' },
    signal: SIGNAL,
  }, async () => ({ kind: 'enter', messages: [user] }))
  return decision.kind === 'enter' ? [...decision.messages] : []
}

it('recalls a same-cwd prior Session and excludes other-workspace, lineage, subagent, and thinking-only Sessions', async () => {
  await withSqliteContext(async (ctx) => {
    const parentId = SessionId('parent')
    const callerId = SessionId('caller')

    await createLiveSession(ctx, {
      id: SessionId('prior'),
      seed: [userEvent('Use pnpm exec vitest for the focused compaction suite.')],
      meta: { cwd: '/work/project', createdAt: 1 },
    })
    await createLiveSession(ctx, {
      id: SessionId('other'),
      seed: [userEvent('Another workspace focused suite that must not be recalled.')],
      meta: { cwd: '/work/elsewhere', createdAt: 1 },
    })
    await createLiveSession(ctx, {
      id: parentId,
      seed: [userEvent('Parent lineage focused note that must be excluded.')],
      meta: { cwd: '/work/project', createdAt: 1 },
    })
    await createLiveSession(ctx, {
      id: SessionId('subagent-prior'),
      seed: [userEvent('Subagent focused note that must be excluded.')],
      meta: { cwd: '/work/project', createdAt: 1, origin: 'subagent' },
    })
    await createLiveSession(ctx, {
      id: SessionId('thinking-only'),
      seed: [thinkingOnlyEvent('Private reasoning about focused tests must never be recalled.')],
      meta: { cwd: '/work/project', createdAt: 1 },
    })
    const caller = await createLiveSession(ctx, {
      id: callerId,
      meta: { cwd: '/work/project', createdAt: 2, parentSession: parentId },
    })
    await createLiveSession(ctx, {
      id: SessionId('child'),
      seed: [userEvent('Child lineage focused note that must be excluded.')],
      meta: { cwd: '/work/project', createdAt: 3, parentSession: callerId },
    })

    // Confirm SqliteSessionQueryEngine search stays disabled under openAt: 'never'.
    await expect(ctx.sessionQuery.searchSessions({ query: 'focused' }))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_SEARCH_DISABLED' })

    apply(ctx, { enabled: true, timeoutMs: 5_000 })

    const messages = await runPreStep(ctx, caller)
    const recall = messages.find(message => message.source.kind === 'memory-recall')

    expect(recall).toBeDefined()
    const text = recall?.content[0]?.type === 'text' ? recall.content[0].text : ''
    expect(text).toContain('Use pnpm exec vitest for the focused compaction suite.')
    expect(text).not.toContain('Another workspace')
    expect(text).not.toContain('Parent lineage')
    expect(text).not.toContain('Child lineage')
    expect(text).not.toContain('Subagent focused')
    expect(text).not.toContain('Private reasoning')
    expect(recall?.source.kind === 'memory-recall' && recall.source.hits)
      .toEqual([expect.objectContaining({ sessionId: SessionId('prior') })])
  })
})

it('does not inject anything when the corpus is empty', async () => {
  await withSqliteContext(async (ctx) => {
    const caller = await createLiveSession(ctx, {
      id: SessionId('empty-caller'),
      meta: { cwd: '/work/project', createdAt: 2 },
    })
    apply(ctx, { enabled: true, timeoutMs: 5_000 })
    expect(await runPreStep(ctx, caller)).toHaveLength(1)
  })
})
