/**
 * Session Controller search over `ctx.sessionSearch`: sidebar visibility, highlighted
 * excerpts, availability without an index, query validation, and failure mapping.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  SessionQueryError,
  SessionSearchCursor,
} from '@deepseek-ai/dsh-session-query'
import * as SqlitePersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import SessionSearchService, {
  SESSION_SEARCH_FIELDS,
  SessionSearchError,
  type SessionSearchCapabilities,
  type SessionSearchQuery,
  type SessionSearchSessionHit,
  type SessionSearchStreamFrame,
} from '@deepseek-ai/dsh-session-search'
import SqliteSessionSearch from '@deepseek-ai/dsh-session-search-sqlite'
import { ApiSessionList } from '../src/list.ts'
import type { SessionSearchArchived } from '../src/types.ts'
import { createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

const sid = (value: string): SessionId => value as SessionId

function header(id: string, cwd: string | null = '/project'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 100,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function hit(id: string, title?: string): SessionSearchSessionHit {
  return {
    sessionId: SessionId(id),
    ...(title === undefined ? {} : { title }),
    cwd: '/project',
    createdAt: 100,
    match: { field: 'response', seq: SessionSeq(3), time: 200, snippet: `found ${id}`, highlights: [{ start: 0, end: 5 }] },
  }
}

/** Programmable `ctx.sessionSearch` that records each query. */
class StubSearch extends SessionSearchService {
  readonly queries: Array<{ query: SessionSearchQuery; signal: AbortSignal | undefined }> = []

  constructor(
    ctx: Context,
    private readonly answer: (query: SessionSearchQuery) => SessionSearchStreamFrame[] | Error,
    private readonly enabled = true,
    private readonly maxLimit = 100,
  ) {
    super(ctx)
  }

  override capabilities(): SessionSearchCapabilities {
    return {
      enabled: this.enabled, indexedFields: SESSION_SEARCH_FIELDS, maxLimit: this.maxLimit,
    }
  }

  override async *stream(query: SessionSearchQuery, options?: { signal?: AbortSignal }): AsyncIterable<SessionSearchStreamFrame> {
    this.queries.push({ query, signal: options?.signal })
    const answer = this.answer(query)
    if (answer instanceof Error) throw answer
    yield* answer
  }

  override searchSession(): Promise<never> {
    return Promise.reject(new Error('not used by the controller'))
  }
}

/** Real query core with a programmable message-search provider for Host message-search tests. */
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

/** Workspace registry facts the search reads: the archive set. */
function provideWorkspaces(ctx: Context, archived: readonly string[] = []): void {
  ctx.provide('workspaceRegistry', { archivedSessionIds: archived.map(SessionId) } as never)
}

async function baseContext(archived: readonly string[] = []): Promise<Context> {
  const ctx = new Context()
  provideWorkspaces(ctx, archived)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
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
    const list = new ApiSessionList(ctx, 8, 100)
    await list.initialize()

    await expect(list.searchMessages(
      { query: 'q', cursor: SessionSearchCursor('not-ours') },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await ctx.fiber.dispose()
  })
})

async function withStub(
  answer: (query: SessionSearchQuery) => SessionSearchStreamFrame[] | Error,
  enabled = true,
  archived: readonly string[] = [],
  maxLimit = 100,
) {
  const ctx = await baseContext(archived)
  let stub!: StubSearch
  await ctx.plugin({ name: 'stub-search', apply: (child: Context) => { stub = new StubSearch(child, answer, enabled, maxLimit) } })
  return { remote: await createSessionTestRemote(ctx, defaults), stub }
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('session.searchStream', () => {
  it('forwards provider batches as they arrive and ends with the result bound', async () => {
    const { remote, stub } = await withStub(() => [
      { type: 'matches', items: [hit('first')] },
      { type: 'matches', items: [hit('second')] },
      { type: 'done', hasMore: true, complete: true },
    ], true, ['archived'])
    const signal = new AbortController().signal
    expect(await collect(remote.searchStream({ query: ' needle ' }, signal))).toEqual([
      { type: 'matches', items: [{ sessionId: 'first', field: 'response', snippet: 'found first', highlights: [{ start: 0, end: 5 }] }] },
      { type: 'matches', items: [{ sessionId: 'second', field: 'response', snippet: 'found second', highlights: [{ start: 0, end: 5 }] }] },
      { type: 'done', hasMore: true, available: true, complete: true },
    ])
    expect(stub.queries).toEqual([{
      query: { query: 'needle', origins: [null, 'rewind'], requireCwd: true, limit: 20, excludeSessionIds: ['archived'] },
      signal,
    }])
  })

  it('excludes previous hits without dropping archive filters and forwards settled gaps', async () => {
    const progress = { state: 'failed' as const, counts: { indexed: 8, total: 9 } }
    const { remote, stub } = await withStub(() => [{ type: 'done', hasMore: false, complete: false, progress }], true, ['old'])
    const next = { query: 'x', seen: [SessionId('first')], expanded: true, continuation: true }
    // Store-wide counts stay on the Host; the sidebar reads only the coverage state.
    expect(await collect(remote.searchStream(next))).toEqual([{ type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'failed' } }])
    expect(stub.queries[0]?.query.excludeSessionIds).toEqual(['old', 'first'])
    await collect(remote.searchStream({ ...next, archived: 'only' }))
    expect(stub.queries[1]?.query).toMatchObject({ includeSessionIds: ['old'], excludeSessionIds: ['first'] })
  })

  it('expands only on demand and respects the provider cap', async () => {
    for (const max of [40, 200]) {
      const { remote, stub } = await withStub(() => [{ type: 'done', hasMore: false, complete: true }], true, [], max)
      await collect(remote.searchStream({ query: 'PR#', expanded: true }))
      expect(stub.queries[0]?.query.limit).toBe(Math.min(100, max))
    }
  })

  it('limits the query to the chosen archived Sessions and the provider limit', async () => {
    const { remote, stub } = await withStub(() => [{ type: 'done', hasMore: false, complete: true }], true, ['old'], 5)
    await collect(remote.searchStream({ query: 'x', archived: 'only' }))
    await collect(remote.searchStream({ query: 'x', archived: 'include' }))
    expect(stub.queries.map(({ query }) => query)).toEqual([
      { query: 'x', origins: [null, 'rewind'], requireCwd: true, limit: 5, includeSessionIds: ['old'] },
      { query: 'x', origins: [null, 'rewind'], requireCwd: true, limit: 5 },
    ])
  })

  it('reports an unavailable index and maps failures', async () => {
    const disabled = await withStub(() => [], false)
    expect(await collect(disabled.remote.searchStream({ query: 'x' }))).toEqual([{ type: 'done', hasMore: false, available: false, complete: true }])
    const failed = await withStub(() => new Error('index unreadable'))
    await expect(collect(failed.remote.searchStream({ query: 'x' }))).rejects.toMatchObject({ code: 'gateway/internal' })
    const cancelled = await withStub(() => new SessionSearchError('stopped', 'SESSION_SEARCH_ABORTED'))
    await expect(collect(cancelled.remote.searchStream({ query: 'x' }))).rejects.toMatchObject({ code: 'gateway/cancelled' })
    await expect(collect(failed.remote.searchStream({ query: '' }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('rejects an archived choice other than exclude, include, or only', async () => {
    const { remote, stub } = await withStub(() => [])
    const archived = 'all' as SessionSearchArchived
    await expect(collect(remote.searchStream({ query: 'x', archived }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(stub.queries).toEqual([])
  })

  it('stops reading when the caller aborts between batches', async () => {
    const controller = new AbortController()
    const { remote } = await withStub(() => [
      { type: 'matches', items: [hit('first')] },
      { type: 'matches', items: [hit('second')] },
      { type: 'done', hasMore: false, complete: true },
    ])
    const received: unknown[] = []
    await expect((async () => {
      for await (const frame of remote.searchStream({ query: 'x' }, controller.signal)) {
        received.push(frame)
        controller.abort()
      }
    })()).rejects.toThrow()
    expect(received).toHaveLength(1)
  })
})

describe('session.searchStream requests', () => {
  it('reports a deployment without a search service as unavailable', async () => {
    const remote = await createSessionTestRemote(await baseContext(), defaults)
    expect(await collect(remote.searchStream({ query: 'anything' }))).toEqual([{ type: 'done', hasMore: false, available: false, complete: true }])
    const disabled = await withStub(() => [], false)
    await collect(disabled.remote.searchStream({ query: 'anything' }))
    expect(disabled.stub.queries).toEqual([])
  })

  it('passes the title the index holds with each hit', async () => {
    const { remote } = await withStub(() => [
      { type: 'matches', items: [hit('first', 'First title')] },
      { type: 'done', hasMore: false, complete: true },
    ])
    expect((await collect(remote.searchStream({ query: 'needle' })))[0]).toEqual({
      type: 'matches',
      items: [{ sessionId: 'first', title: 'First title', field: 'response', snippet: 'found first', highlights: [{ start: 0, end: 5 }] }],
    })
  })

  it('rejects invalid wire queries before searching', async () => {
    const { remote, stub } = await withStub(() => [])
    for (const query of ['', '   ', 'contains\0nul', 'x'.repeat(501)]) {
      await expect(collect(remote.searchStream({ query }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
    expect(stub.queries).toEqual([])
  })

  it('reports the failure message and lets cancellation win over a failure or a result', async () => {
    const failed = await withStub(() => new Error('index unreadable'))
    await expect(collect(failed.remote.searchStream({ query: 'x' }))).rejects.toThrow('index unreadable')

    const controller = new AbortController()
    const aborting = await withStub(() => { controller.abort(); return new Error('late') })
    await expect(collect(aborting.remote.searchStream({ query: 'x' }, controller.signal))).rejects.toMatchObject({ name: 'AbortError' })
    await expect(collect(aborting.remote.searchStream({ query: 'x' }, AbortSignal.abort()))).rejects.toMatchObject({ name: 'AbortError' })

    const lateAbort = new AbortController()
    const afterResult = await withStub(() => { lateAbort.abort(); return [{ type: 'done', hasMore: false, complete: true }] })
    await expect(collect(afterResult.remote.searchStream({ query: 'x' }, lateAbort.signal))).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('searches SQLite Session history through the mounted provider', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-controller-search-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const ctx = await baseContext()
    await ctx.plugin(SqlitePersistence, { root, compression: 'none' })
    const id = SessionId('stored')
    const writer = await ctx.sessionPersistence.create({ version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: '/work', isSeeded: false })
    await writer.append([
      { type: 'session/title', seq: SessionSeq(0), time: 2, data: { title: 'Lighthouse review', messageSeqs: [], source: { kind: 'user' } } },
      { type: 'turn/start', seq: SessionSeq(1), time: 3, data: { turn: 1 } },
      { type: 'step/start', seq: SessionSeq(2), time: 3, data: { turn: 1, step: 1 } },
      {
        type: 'assistant/message', seq: SessionSeq(3), time: 4, surfaceOp: 'append',
        data: { turn: 1, step: 1, stream: [], message: { id: 'm3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'The lighthouse beam is steady.' }] } },
      },
    ] as never)
    await writer.close()
    await ctx.plugin(SqliteSessionSearch, {
      indexPath: join(root, 'search.sqlite'),
      warmup: false,
    })
    const remote = await createSessionTestRemote(ctx, defaults)
    expect(await collect(remote.searchStream({ query: 'beam' }))).toEqual([
      {
        type: 'matches',
        items: [{
          sessionId: 'stored', title: 'Lighthouse review', field: 'response', snippet: 'The lighthouse beam is steady.', highlights: [{ start: 15, end: 19 }],
        }],
      },
      { type: 'done', hasMore: false, available: true, complete: true },
    ])
  })
})
