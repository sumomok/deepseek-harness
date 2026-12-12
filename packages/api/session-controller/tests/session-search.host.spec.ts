/**
 * Session Controller search projection: list-equivalent visibility, fixed message
 * filters and result bound, cancellation mapping, and unavailable/failure
 * behavior.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  SessionQueryError,
  SessionSearchCursor,
  type SessionSearchHit,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { createSessionTestRemote, testSessionPersistence, TEST_IMAGE_LIMITS } from './test-remote.ts'
import { ApiSessionList } from '../src/list.ts'

const sid = (value: string): SessionId => value as SessionId
const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function request(query: string): { query: string } {
  return { query }
}

function header(id: string, cwd: string | null = '/project'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 100,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

function hit(id: string, index = 0): SessionSearchHit {
  const session = header(id)
  return {
    header: session,
    live: true,
    persisted: false,
    bestMatch: {
      sessionId: session.id,
      seq: SessionSeq(index),
      type: 'user/message',
      time: 200 + index,
      surface: 'current',
      snippet: `match ${index}`,
    },
  }
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  return ctx
}

/** Real query core with a programmable full-text provider for Host search tests. */
class SearchSessionQuery extends SessionQueryEngine {
  constructor(
    ctx: Context,
    private readonly search: (
      ...args: Parameters<SessionQueryEngine['searchSessions']>
    ) => Promise<unknown>,
    private readonly searchMessage: (
      ...args: Parameters<SessionQueryEngine['searchMessages']>
    ) => Promise<unknown> = () => Promise.reject(new Error('message search is not configured in this test')),
  ) {
    super(ctx)
  }

  initialize(): Promise<void> {
    return this[Service.init]()
  }

  override searchSessions(
    ...args: Parameters<SessionQueryEngine['searchSessions']>
  ): ReturnType<SessionQueryEngine['searchSessions']> {
    return this.search(...args) as ReturnType<SessionQueryEngine['searchSessions']>
  }

  override searchMessages(
    ...args: Parameters<SessionQueryEngine['searchMessages']>
  ): ReturnType<SessionQueryEngine['searchMessages']> {
    return this.searchMessage(...args) as ReturnType<SessionQueryEngine['searchMessages']>
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

function installSearchQuery(
  ctx: Context,
  searchSessions: (
    ...args: Parameters<SessionQueryEngine['searchSessions']>
  ) => Promise<unknown>,
  searchMessages?: (
    ...args: Parameters<SessionQueryEngine['searchMessages']>
  ) => Promise<unknown>,
): Promise<void> {
  return new SearchSessionQuery(ctx, searchSessions, searchMessages).initialize()
}

describe('session.searchMessages', () => {
  it('addresses every matching message by its Session and event position', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    const searchMessages = vi.fn(() => Promise.resolve({
      items: [
        { sessionId: live.id, seq: SessionSeq(3), type: 'user/message', time: 1, surface: 'current', snippet: 'alpha' },
        { sessionId: live.id, seq: SessionSeq(7), type: 'assistant/message', time: 2, surface: 'current', snippet: 'beta' },
      ],
    }))
    await installSearchQuery(ctx, () => Promise.reject(new Error('session search is not used here')), searchMessages)
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    await expect(list.searchMessages({ query: 'query' }, new AbortController().signal)).resolves.toEqual({
      items: [
        { sessionId: live.id, seq: SessionSeq(3), snippet: 'alpha' },
        { sessionId: live.id, seq: SessionSeq(7), snippet: 'beta' },
      ],
    })
    expect(searchMessages).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('drops hits the caller cannot see, keeping messages the transcript still shows', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      () => Promise.resolve({
        items: [
          { sessionId: live.id, seq: SessionSeq(1), type: 'user/message', time: 1, surface: 'current', snippet: 'kept' },
          // Shadowed is a model-surface fact: the transcript keeps this message
          // above the compaction marker, so a reader can still open it.
          { sessionId: live.id, seq: SessionSeq(2), type: 'user/message', time: 2, surface: 'shadowed', snippet: 'compacted but still shown' },
          { sessionId: live.id, seq: SessionSeq(3), type: 'tool/call', time: 3, surface: 'current', snippet: 'tool noise' },
          { sessionId: sid('hidden'), seq: SessionSeq(4), type: 'user/message', time: 4, surface: 'current', snippet: 'other session' },
        ],
      }),
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    await expect(list.searchMessages({ query: 'query' }, new AbortController().signal)).resolves.toEqual({
      items: [
        { sessionId: live.id, seq: SessionSeq(1), snippet: 'kept' },
        { sessionId: live.id, seq: SessionSeq(2), snippet: 'compacted but still shown' },
      ],
    })
    await ctx.fiber.dispose()
  })

  it('keeps the same event position in two Sessions apart', async () => {
    const ctx = await baseContext()
    const first = await createLiveSession(ctx, { id: sid('first'), meta: header('first', '/first') })
    const second = await createLiveSession(ctx, { id: sid('second'), meta: header('second', '/second') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      () => Promise.resolve({
        items: [
          { sessionId: first.id, seq: SessionSeq(4), type: 'user/message', time: 1, surface: 'current', snippet: 'first four' },
          { sessionId: second.id, seq: SessionSeq(4), type: 'user/message', time: 2, surface: 'current', snippet: 'second four' },
        ],
      }),
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    // A page is addressed by Session and position together; one Session's
    // fourth event must not shadow another's.
    await expect(list.searchMessages({ query: 'query' }, new AbortController().signal)).resolves.toEqual({
      items: [
        { sessionId: first.id, seq: SessionSeq(4), snippet: 'first four' },
        { sessionId: second.id, seq: SessionSeq(4), snippet: 'second four' },
      ],
    })
    await ctx.fiber.dispose()
  })

  it('continues from the cursor the previous page returned', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    const seen: Array<string | undefined> = []
    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      (request) => {
        seen.push(request.cursor)
        if (request.cursor === undefined) {
          return Promise.resolve({
            items: [{ sessionId: live.id, seq: SessionSeq(1), type: 'user/message', time: 1, surface: 'current', snippet: 'first' }],
            nextCursor: SessionSearchCursor('provider-page-two'),
          })
        }
        return Promise.resolve({
          items: [{ sessionId: live.id, seq: SessionSeq(9), type: 'user/message', time: 2, surface: 'current', snippet: 'last' }],
        })
      },
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    const first = await list.searchMessages({ query: 'q' }, new AbortController().signal)
    expect(first.items).toEqual([{ sessionId: live.id, seq: SessionSeq(1), snippet: 'first' }])
    expect(first.nextCursor).toBeDefined()
    if (first.nextCursor === undefined) throw new Error('a page with more must hand back a cursor')
    // The Host's cursor is its own envelope, not the provider token.
    expect(first.nextCursor).not.toBe(SessionSearchCursor('provider-page-two'))

    const second = await list.searchMessages({ query: 'q', cursor: first.nextCursor }, new AbortController().signal)
    expect(second).toEqual({ items: [{ sessionId: live.id, seq: SessionSeq(9), snippet: 'last' }] })
    expect(seen).toEqual([undefined, SessionSearchCursor('provider-page-two')])
    await ctx.fiber.dispose()
  })

  it('reuses the page size the first page negotiated when it continues', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    const limits: number[] = []
    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      (request) => {
        limits.push(request.limit ?? 0)
        // A provider that caps pages at ten, like a configured backend can.
        if ((request.limit ?? 0) > 10) {
          return Promise.reject(new SessionQueryError('page is too large', 'SESSION_QUERY_INVALID_LIMIT'))
        }
        return Promise.resolve({
          items: [{ sessionId: live.id, seq: SessionSeq(1), type: 'user/message', time: 1, surface: 'current', snippet: 'hit' }],
          ...request.cursor === undefined ? { nextCursor: SessionSearchCursor('provider-next') } : {},
        })
      },
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    const first = await list.searchMessages({ query: 'q' }, new AbortController().signal)
    if (first.nextCursor === undefined) throw new Error('the degraded page must still offer a continuation')
    // Continuing with the untried size would fail every later page, because the
    // provider binds its cursor to the page size the first page settled on.
    await list.searchMessages({ query: 'q', cursor: first.nextCursor }, new AbortController().signal)
    expect(limits).toEqual([20, 10, 10])
    await ctx.fiber.dispose()
  })

  it('tells the caller to restart when its continuation outlived the index', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    let call = 0
    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      () => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            items: [{ sessionId: live.id, seq: SessionSeq(1), type: 'user/message', time: 1, surface: 'current', snippet: 'hit' }],
            nextCursor: SessionSearchCursor('provider-next'),
          })
        }
        return Promise.reject(new SessionQueryError('cursor is stale', 'SESSION_QUERY_STALE_CURSOR'))
      },
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    const first = await list.searchMessages({ query: 'q' }, new AbortController().signal)
    if (first.nextCursor === undefined) throw new Error('a page with more must hand back a cursor')
    // A continuation the Host cannot resume must not read as an internal
    // failure: the client needs the one action it can take.
    await expect(list.searchMessages({ query: 'q', cursor: first.nextCursor }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/search-cursor-stale' })
    await ctx.fiber.dispose()
  })

  it('refuses a continuation whose page size was raised past the Host bound', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)

    const limits: number[] = []
    await installSearchQuery(
      ctx,
      () => Promise.reject(new Error('session search is not used here')),
      (request) => {
        limits.push(request.limit ?? 0)
        return Promise.resolve({
          items: [{ sessionId: live.id, seq: SessionSeq(1), type: 'user/message', time: 1, surface: 'current', snippet: 'hit' }],
          nextCursor: SessionSearchCursor('provider-next'),
        })
      },
    )
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    const first = await list.searchMessages({ query: 'q' }, new AbortController().signal)
    if (first.nextCursor === undefined) throw new Error('a page with more must hand back a cursor')
    const forged = SessionSearchCursor(Buffer.from(JSON.stringify({
      cursor: 'provider-next',
      limit: 100,
    }), 'utf8').toString('base64url'))
    await expect(list.searchMessages({ query: 'q', cursor: forged }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    // The envelope is the Host's own bound; a caller cannot widen it.
    expect(limits).toEqual([20])
    await ctx.fiber.dispose()
  })

  it('rejects a continuation this Host did not issue', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([]),
    }) as never)
    await installSearchQuery(ctx, () => Promise.reject(new Error('unused')), () => Promise.resolve({ items: [] }))
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    await expect(list.searchMessages(
      { query: 'q', cursor: SessionSearchCursor('not-ours') },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await ctx.fiber.dispose()
  })
})

describe('session.search', () => {
  it('rejects search when the query service is absent', async () => {
    const ctx = await baseContext()
    ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    await expect(list.search('query', new AbortController().signal)).rejects.toMatchObject({
      code: 'gateway/internal',
    })
    await ctx.fiber.dispose()
  })

  it('searches only list-visible ids and current conversation-message events', async () => {
    const ctx = await baseContext()
    const live = await createLiveSession(ctx, { id: sid('live'), meta: header('live', '/live') })
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live text' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const cold = header('cold', '/cold')
    const legacy = header('legacy', null)
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([cold, legacy]),
    }) as never)

    const searchSessions = vi.fn((
      _request: SessionSearchRequest,
      _exec?: { signal?: AbortSignal },
    ) => Promise.resolve({
      items: [
        {
          header: legacy,
          live: false,
          persisted: true,
          bestMatch: {
            sessionId: legacy.id,
            seq: 3,
            type: 'user/message' as const,
            time: 190,
            surface: 'current' as const,
            snippet: 'must remain hidden',
          },
        },
        {
          header: cold,
          live: false,
          persisted: true,
          bestMatch: {
            sessionId: cold.id,
            seq: 4,
            type: 'assistant/message' as const,
            time: 200,
            surface: 'current' as const,
            snippet: 'the matching answer',
          },
        },
      ],
    }))
    await installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)
    const signal = new AbortController().signal

    const response = await remote.search(request('  matching answer  '), signal)

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 'cold', snippet: 'the matching answer' }],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
    const [query, exec] = searchSessions.mock.calls[0] as [
      SessionSearchRequest,
      { signal: AbortSignal },
    ]
    expect(query).toEqual({
      query: 'matching answer',
      eventFilters: [
        {
          kind: 'type',
          values: ['user/message', 'assistant/message'],
        },
        { kind: 'surface', values: ['current'] },
      ],
      limit: 20,
    })
    expect(exec.signal).toBe(signal)
  })

  it('rejects invalid wire queries before invoking the search provider', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const searchSessions = vi.fn()
    await installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    for (const query of ['', '   ', 'contains\0nul', 'x'.repeat(501)]) {
      await expect(remote.search(request(query), new AbortController().signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    }
    expect(searchSessions).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('returns an empty page without invoking the index when no session is visible', async () => {
    const ctx = await baseContext()
    const searchSessions = vi.fn()
    await installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    const response = await remote.search(
      request('anything'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: { items: [], hasMore: false },
    })
    expect(searchSessions).not.toHaveBeenCalled()
  })

  it('rejects snippets whose recorded provider violates the Host filters', async () => {
    const ctx = await baseContext()
    const visible = hit('visible')
    await createLiveSession(ctx, { id: visible.header.id, meta: visible.header })
    const withBestMatch = (
      index: number,
      bestMatch: Partial<SessionSearchHit['bestMatch']>,
    ): SessionSearchHit => {
      const base = hit('visible', index)
      return { ...base, bestMatch: { ...base.bestMatch, ...bestMatch } }
    }
    await installSearchQuery(ctx, () => Promise.resolve({
      items: [
        withBestMatch(0, { sessionId: sid('hidden') }),
        withBestMatch(1, { surface: 'shadowed' }),
        withBestMatch(2, { type: 'tool/result' }),
        withBestMatch(3, { type: 'user/message', snippet: 'allowed snippet' }),
      ],
    }))

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('match'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 'visible', snippet: 'allowed snippet' }],
        hasMore: false,
      },
    })
  })

  it('gives no result slot to subagent children or side conversations while keeping rewind children', async () => {
    const ctx = await baseContext()
    const hidden = Array.from({ length: 20 }, (_, index) => {
      const item = hit(`child-${index}`, index)
      return { ...item, header: { ...item.header, origin: index % 2 === 0 ? 'side' as const : 'subagent' as const } }
    })
    const ordinary = hit('ordinary', 20)
    const rewound = { ...hit('rewound', 21), header: { ...hit('rewound', 21).header, origin: 'rewind' as const, parentSession: ordinary.header.id } }
    for (const item of [...hidden, ordinary, rewound]) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: hidden, nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: [ordinary, rewound] })
    await installSearchQuery(ctx, searchSessions)
    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('match'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [
          { sessionId: 'ordinary', snippet: 'match 20' },
          { sessionId: 'rewound', snippet: 'match 21' },
        ],
        hasMore: false,
      },
    })
  })

  it('pages the globally ranked stream until the 20-item Host boundary is known', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 22 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({
        items: [hit('hidden-ranked-first'), ...items.slice(0, 19)],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({ items: items.slice(19) })
    await installSearchQuery(ctx, searchSessions)
    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('match'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items).toHaveLength(20)
    expect(response.value.items.at(-1)?.sessionId).toBe('visible-19')
    expect(searchSessions).toHaveBeenCalledTimes(2)
    expect(searchSessions.mock.calls[1]?.[0]).toMatchObject({ cursor: 'page-2' })
  })

  it('learns a provider maxLimit of 10 and collects the 20-item result plus lookahead', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      const limit = providerRequest.limit
      if (limit === undefined) throw new Error('Host search must request an explicit provider limit')
      if (limit > 10) return Promise.reject(invalidLimit)
      const offset = providerRequest.cursor === undefined
        ? 0
        : Number.parseInt(providerRequest.cursor.slice('offset-'.length), 10)
      const end = Math.min(items.length, offset + limit)
      return Promise.resolve({
        items: items.slice(offset, end),
        ...end < items.length ? { nextCursor: `offset-${end}` } : {},
      })
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('adaptive-page-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items.map(item => item.sessionId))
      .toEqual(items.slice(0, 20).map(item => item.header.id))
    expect(searchSessions.mock.calls.map(([providerRequest]) => ({
      limit: providerRequest.limit,
      cursor: providerRequest.cursor,
    }))).toEqual([
      { limit: 20, cursor: undefined },
      { limit: 10, cursor: undefined },
      { limit: 10, cursor: 'offset-10' },
      { limit: 10, cursor: 'offset-20' },
    ])
  })

  it('counts a page-limit probe inside the 100-call budget', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (searchSessions.mock.calls.length === 1) {
        expect(providerRequest).toMatchObject({ limit: 20 })
        return Promise.reject(invalidLimit)
      }
      expect(providerRequest.limit).toBe(10)
      return Promise.resolve({
        items: [],
        nextCursor: `page-${searchSessions.mock.calls.length}`,
      })
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('endless-pages'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('100-call work budget')
    expect(searchSessions).toHaveBeenCalledTimes(100)
  })

  it('restarts a stale continuation with its learned limit and original visibility snapshot', async () => {
    const ctx = await baseContext()
    const oldOnly = hit('old-only', 0)
    const shared = hit('shared', 1)
    const freshFirst = hit('fresh-first', 2)
    const freshLast = hit('fresh-last', 3)
    for (const item of [oldOnly, shared, freshFirst, freshLast]) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const late = hit('late-visible', 4)
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn(async (providerRequest: SessionSearchRequest) => {
      switch (searchSessions.mock.calls.length) {
        case 1:
          expect(providerRequest).toMatchObject({ limit: 20 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.reject(invalidLimit)
        case 2:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.resolve({
            items: [oldOnly, shared],
            nextCursor: 'old-cursor',
          })
        case 3:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest.cursor).toBe('old-cursor')
          await createLiveSession(ctx, { id: late.header.id, meta: late.header })
          return Promise.reject(stale)
        case 4:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.resolve({
            items: [freshFirst, shared],
            nextCursor: 'old-cursor',
          })
        case 5:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest.cursor).toBe('old-cursor')
          return Promise.resolve({ items: [freshLast, late] })
        default:
          return Promise.reject(new Error('unexpected provider call'))
      }
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('stale-restart'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [
          { sessionId: 'fresh-first', snippet: 'match 2' },
          { sessionId: 'shared', snippet: 'match 1' },
          { sessionId: 'fresh-last', snippet: 'match 3' },
        ],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledTimes(5)
  })

  it('counts continuous stale restarts against the 100-call budget', async () => {
    const ctx = await baseContext()
    const partial = hit('partial')
    await createLiveSession(ctx, { id: partial.header.id, meta: partial.header })
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (searchSessions.mock.calls.length > 100) {
        return Promise.reject(new Error('provider was called after the shared budget'))
      }
      if (providerRequest.cursor !== undefined) return Promise.reject(stale)
      return Promise.resolve({
        items: [partial],
        nextCursor: `cursor-${searchSessions.mock.calls.length}`,
      })
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('stale-churn'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error.code).toBe('gateway/internal')
    expect(response.error.message).toContain('100-call work budget')
    expect(response).not.toHaveProperty('value')
    expect(searchSessions).toHaveBeenCalledTimes(100)
  })

  it('gives abort priority over a coincident stale continuation failure', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const controller = new AbortController()
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'stale-cursor' })
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.reject(stale)
      })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('abort-stale'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('does not retry a stale first-page failure', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const searchSessions = vi.fn(() => Promise.reject(new SessionQueryError(
      'provider generation changed before paging',
      'SESSION_QUERY_STALE_CURSOR',
    )))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('first-page-stale'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(response).not.toHaveProperty('value')
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('does not adapt an invalid-limit continuation failure', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
      .mockRejectedValueOnce(new SessionQueryError(
        'continuation limit is invalid',
        'SESSION_QUERY_INVALID_LIMIT',
      ))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('continuation-invalid-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
    expect(searchSessions.mock.calls.map(([providerRequest]) => (
      providerRequest as SessionSearchRequest
    ).limit))
      .toEqual([20, 20])
  })

  it('stops page-limit adaptation at one item', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => Promise.reject(
      new SessionQueryError(
        `provider rejects ${providerRequest.limit}`,
        'SESSION_QUERY_INVALID_LIMIT',
      ),
    ))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('minimum-page-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(searchSessions.mock.calls.map(([providerRequest]) => providerRequest.limit))
      .toEqual([20, 10, 5, 2, 1])
  })

  it('gives abort priority over a coincident invalid first-page limit', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const controller = new AbortController()
    const searchSessions = vi.fn(() => {
      controller.abort()
      return Promise.reject(new SessionQueryError(
        'provider rejects 20',
        'SESSION_QUERY_INVALID_LIMIT',
      ))
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('abort-invalid-limit'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('rejects an oversized provider page', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const oversized = Array.from({ length: 21 }, (_, index) => hit(`oversized-${index}`))
    const searchSessions = vi.fn(() => Promise.resolve({ items: oversized }))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('oversized-page'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('returned 21 items; maximum is 20')
  })

  it('uses the learned provider limit for the overproduction guard', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const oversized = Array.from({ length: 11 }, (_, index) => hit(`oversized-${index}`))
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (providerRequest.limit === 20) {
        return Promise.reject(new SessionQueryError(
          'provider accepts at most 10 items',
          'SESSION_QUERY_INVALID_LIMIT',
        ))
      }
      return Promise.resolve({ items: oversized })
    })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('adapted-oversized-page'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('returned 11 items; maximum is 10')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('bounds provider snippets to 240 Unicode code points without splitting astral text', async () => {
    const ctx = await baseContext()
    const visible = hit('visible')
    await createLiveSession(ctx, { id: visible.header.id, meta: visible.header })
    const expected = `${'x'.repeat(239)}😀`
    const overlong = {
      ...visible,
      bestMatch: {
        ...visible.bestMatch,
        snippet: `${expected}${'y'.repeat(10_000)}`,
      },
    }
    await installSearchQuery(ctx, () => Promise.resolve({ items: [overlong] }))

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('bounded-snippet'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 'visible', snippet: expected }],
        hasMore: false,
      },
    })
  })

  it('fails closed when the provider repeats a continuation cursor', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'repeated' })
      .mockResolvedValueOnce({ items: [], nextCursor: 'repeated' })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('repeated-cursor'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('repeated a continuation cursor')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('validates a repeated cursor before accepting the authorized lookahead', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'repeated' })
      .mockResolvedValueOnce({ items: items.slice(20), nextCursor: 'repeated' })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('repeated-lookahead-cursor'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(response).not.toHaveProperty('value')
    if (response.ok) throw new Error('unreachable')
    expect(response.error.message).toContain('repeated a continuation cursor')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('does not count duplicate session ids toward the result or lookahead boundary', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      await createLiveSession(ctx, { id: item.header.id, meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'page-3' })
      .mockResolvedValueOnce({ items: items.slice(20) })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('duplicate-pages'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items.map(item => item.sessionId)).toEqual(
      items.slice(0, 20).map(item => item.header.id),
    )
    expect(searchSessions).toHaveBeenCalledTimes(3)
  })

  it('cancels on a continuation page and passes the carrier signal to both calls', async () => {
    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const controller = new AbortController()
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve({ items: [] })
      })
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('cancel-continuation'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
    for (const call of searchSessions.mock.calls) {
      expect(call[1]).toEqual({ signal: controller.signal })
    }
  })

  it('keeps visibility sets above SQLite variable limits out of provider bindings', async () => {
    const ctx = await baseContext()
    const cold = Array.from(
      { length: 32_751 },
      (_, index) => header(`cold-${index}`, `/cold-${index}`),
    )
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(cold),
    }) as never)
    const searchSessions = vi.fn((_request: SessionSearchRequest) => Promise.resolve({
      items: [hit('cold-32750')],
    }))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('large corpus'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 'cold-32750', snippet: 'match 0' }],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
    expect(searchSessions.mock.calls[0]?.[0]).not.toHaveProperty('sessionFilters')
  })

  it('propagates cancellation through the lightweight visibility listing', async () => {
    const ctx = await baseContext()
    const controller = new AbortController()
    const cold = Array.from({ length: 32 }, (_, index) => header(`cold-${index}`, `/cold-${index}`))
    const list = vi.fn((signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal)
      controller.abort()
      return Promise.resolve(cold)
    })
    let statCalls = 0
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list,
      stat: () => {
        statCalls++
        return Promise.resolve(undefined)
      },
    }) as never)
    const searchSessions = vi.fn()
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('cancel-during-visibility'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(list).toHaveBeenCalledOnce()
    expect(statCalls).toBe(0)
    expect(searchSessions).not.toHaveBeenCalled()
  })

  it('does not stat or open cold artifacts while collecting search visibility', async () => {
    const ctx = await baseContext()
    const cold = Array.from({ length: 16 }, (_, index) => header(`cold-${index}`, `/cold-${index}`))
    const stat = vi.fn()
    const inspect = vi.fn()
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(cold),
      stat,
      inspect,
    }) as never)
    const searchSessions = vi.fn(() => Promise.resolve({ items: [] }))
    await installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('header-only-visibility'),
      new AbortController().signal,
    )
    expect(response).toMatchObject({
      ok: true,
      value: { items: [], hasMore: false },
    })
    expect(stat).not.toHaveBeenCalled()
    expect(inspect).not.toHaveBeenCalled()
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('maps preflight cancellation, query cancellation, and provider failure', async () => {
    const missingCtx = await baseContext()
    await createLiveSession(missingCtx, { id: sid('visible'), meta: header('visible') })
    const missingApi = await createSessionTestRemote(missingCtx, defaults)
    const preAborted = new AbortController()
    preAborted.abort()
    const cancelledBeforeLookup = await missingApi.search(
      request('cancel-before-lookup'),
      preAborted.signal,
    )
    expect(cancelledBeforeLookup).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })

    const ctx = await baseContext()
    await createLiveSession(ctx, { id: sid('visible'), meta: header('visible') })
    const aborted = new SessionQueryError('provider stopped', 'SESSION_QUERY_ABORTED')
    const searchSessions = vi.fn()
      .mockRejectedValueOnce(aborted)
      .mockRejectedValueOnce(new Error('database unavailable'))
    await installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    const cancelled = await remote.search(
      request('first'),
      new AbortController().signal,
    )
    expect(cancelled).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })

    const failed = await remote.search(
      request('second'),
      new AbortController().signal,
    )
    expect(failed.ok).toBe(false)
    if (failed.ok) throw new Error('unreachable')
    expect(failed.error.code).toBe('gateway/internal')
    expect(failed.error.message).toContain('database unavailable')
  })
})
