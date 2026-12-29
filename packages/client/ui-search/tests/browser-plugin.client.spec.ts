/**
 * ui-search plugin halves: the browser entry registers its dictionaries, its
 * page shortcut, and the overlay, and drives `session/searchStream` from the
 * panel's callbacks against a stubbed session data layer.
 */
import { Context } from '@deepseek-ai/cordis'
import type {
  SessionSearchFrame, SessionSearchItem, SessionSearchStreamRequest,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import type { SearchPanelInjected } from '../src/client/SearchPanel.tsx'
import { apply as applyNode } from '../src/index.ts'
import { en, NS, zh } from '../src/client/locales.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Requests the stubbed session data layer received. */
const reads: SessionSearchStreamRequest[] = []
/** Abort signals passed to each `searchStream` call. */
const signals: AbortSignal[] = []
/** Identities the stubbed workspace was asked to open. */
const opened: string[] = []
/** Options each open passed to `uiWorkspace.openSession`. */
const openOptions: ({ revealSeq?: SessionSeq } | undefined)[] = []
/** Shortcut definitions the stubbed registry admitted. */
const registered: {
  id: string
  defaults: Record<string, { code: string; modifiers: string[] }>
  resolve: (context: {
    source?: 'keyboard' | 'menu' | 'iframe' | 'webview'
    region: 'page' | 'editable' | 'terminal'
    modal: string | null
    target: Element | null
  }) => unknown
}[] = []
/** Effective shortcut catalog snapshot exposed by the stubbed shortcuts service. */
let shortcutCatalog: {
  id: string
  modified: boolean
  issue: string | null
  binding: { code: string; secondCode?: string; modifiers: readonly string[] } | null
}[] = []

/** Session ids the stubbed Workspace projection reports as archived. */
let archived: string[] = []
/** Announces an archive change to the subscribers the plugin registered. */
let archiveEmit: () => void = () => {}

/** Custom stream handler installed by each test. */
type StreamHandler = (
  request: SessionSearchStreamRequest,
  signal: AbortSignal,
  callIndex: number,
) => AsyncIterable<SessionSearchFrame>

/** Build a hit item with sensible defaults. */
function hit(over: Partial<SessionSearchItem> & { sessionId?: SessionId } = {}): SessionSearchItem {
  return {
    sessionId: SessionId('sess-a'),
    seq: SessionSeq(7),
    field: 'response',
    snippet: '下一页用分页游标续读。',
    highlights: [{ start: 4, end: 6 }],
    ...over,
  }
}

/** Yield a fixed array of frames as an async iterable. */
async function* fromFrames(frames: readonly SessionSearchFrame[]): AsyncIterable<SessionSearchFrame> {
  for (const frame of frames) yield frame
}

/** Default handler returning one content hit with `hasMore: true`. */
const defaultStream: StreamHandler = () => fromFrames([
  { type: 'matches', items: [hit()] },
  { type: 'done', hasMore: true, available: true, complete: true },
])

let streamHandler: StreamHandler = defaultStream

/** Boot the browser half over a real slot tree that declares the overlay list. */
async function bench(): Promise<{ ctx: Context; fiber: ReturnType<Context['plugin']> }> {
  reads.length = 0
  signals.length = 0
  opened.length = 0
  openOptions.length = 0
  registered.length = 0
  shortcutCatalog = [{
    id: 'search.messages',
    modified: false,
    issue: null,
    binding: { code: 'KeyF', modifiers: ['control'] },
  }]
  streamHandler = defaultStream
  archived = []
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: { 'shell.overlay': { kind: 'list', scope: 'root' } },
  } as never, () => null)
  ctx.provide('sessions', {
    list: {
      getSnapshot: () => ({
        byId: {
          [SessionId('sess-a')]: { id: SessionId('sess-a'), title: '重构消息级全文搜索' },
        },
      }),
      subscribe: () => () => {},
    },
    searchStream: (request: SessionSearchStreamRequest, signal: AbortSignal) => {
      const callIndex = reads.length
      reads.push(request)
      signals.push(signal)
      return streamHandler(request, signal, callIndex)
    },
  } as never)
  ctx.provide('shortcuts', {
    catalog: {
      getSnapshot: () => shortcutCatalog,
      subscribe: () => () => {},
    },
    register: (definition: (typeof registered)[number]) => {
      registered.push(definition)
      return () => {}
    },
  } as never)
  ctx.provide('uiWorkspace', {
    openSession: (id: string, options?: { revealSeq?: SessionSeq }) => {
      opened.push(id)
      openOptions.push(options)
    },
  } as never)
  const archiveListeners = new Set<() => void>()
  archiveEmit = () => { for (const listener of archiveListeners) listener() }
  ctx.provide('workspaces', {
    list: {
      getSnapshot: () => ({ archivedSessionIds: archived }),
      subscribe: (listener: () => void) => {
        archiveListeners.add(listener)
        return () => { archiveListeners.delete(listener) }
      },
    },
  } as never)
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {} } as never)
  ctx.provide('configForms', {
    developerTools: { enabled: { getSnapshot: () => true, subscribe: () => () => {} } },
    get: () => stubConfigForm().scope,
  } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  ctx.locale.setLocale('zh')
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber }
}

/** The overlay entry's inject face. */
function face(ctx: Context): SearchPanelInjected {
  const entry = ctx.slots.entries('shell.overlay').find(candidate => candidate.options.id === 'search.panel')
  const build = entry?.inject as (() => SearchPanelInjected) | undefined
  if (build === undefined) throw new Error('search.panel entry registered no inject face')
  return build()
}

/** Open the panel through the registered shortcut command. */
function openPanel(): void {
  const definition = registered.find(candidate => candidate.id === 'search.messages')
  if (definition === undefined) throw new Error('ui-search registered no search shortcut')
  const verdict = definition.resolve({ region: 'page', modal: null, target: null }) as { status: string; run: () => void }
  verdict.run()
}

/** Wait for pending microtasks to drain. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

/** Wait for one debounced read to settle under real timers. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 320))
}

describe('ui-search browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['sessions', 'workspaces', 'slots', 'locale', 'shortcuts', 'uiWorkspace'])
  })

  it('registers the overlay and removes it with the fiber (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    expect(ctx.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('search.panel')
    await fiber.dispose()
    expect(ctx.slots.entries('shell.overlay').map(entry => entry.options.id)).not.toContain('search.panel')
  })

  it('binds the page shortcut per platform and opens the panel', async () => {
    const { ctx } = await bench()
    const definition = registered.find(candidate => candidate.id === 'search.messages')
    if (definition === undefined) throw new Error('ui-search registered no search shortcut')
    expect(definition.defaults['desktop:macos']).toEqual({ code: 'KeyF', modifiers: ['primary'] })
    expect(definition.defaults['web:macos']).toEqual({ code: 'KeyF', modifiers: ['primary', 'alt'] })
    const injected = face(ctx)
    expect(injected.hooks.search.getSnapshot().open).toBe(false)
    const verdict = definition.resolve({ region: 'page', modal: null, target: null }) as { status: string; run: () => void }
    expect(verdict.status).toBe('handled')
    verdict.run()
    expect(injected.hooks.search.getSnapshot().open).toBe(true)
  })

  it('passes default Mod+F inside a code viewer editor while still handling remapped or menu invocations', async () => {
    const { ctx } = await bench()
    const definition = registered.find(candidate => candidate.id === 'search.messages')
    if (definition === undefined) throw new Error('ui-search registered no search shortcut')
    const editorTarget = { closest: (selector: string) => (selector === '.cm-editor' ? {} : null) } as never
    expect(definition.resolve({ region: 'editable', modal: null, target: editorTarget })).toEqual({ status: 'pass' })
    expect(definition.resolve({ source: 'menu', region: 'editable', modal: null, target: editorTarget })).toMatchObject({ status: 'handled' })
    shortcutCatalog = [{
      id: 'search.messages',
      modified: true,
      issue: null,
      binding: { code: 'KeyF', modifiers: ['control', 'shift'] },
    }]
    expect(definition.resolve({ region: 'editable', modal: null, target: editorTarget })).toMatchObject({ status: 'handled' })
    expect(face(ctx).hooks.search.getSnapshot().open).toBe(false)
  })

  it('registers the dictionaries under its own namespace and withdraws them with the fiber', async () => {
    const { ctx, fiber } = await bench()
    const translate = ctx.locale.bind(NS)
    expect(translate('panel.aria')).toBe(zh['panel.aria'])
    ctx.locale.setLocale('en')
    expect(translate('panel.aria')).toBe(en['panel.aria'])
    await fiber.dispose()
    expect(translate('panel.aria')).not.toBe(zh['panel.aria'])
  })

  it('streams matches incrementally and resolves titles from list snapshot with item fallback', async () => {
    const { ctx } = await bench()
    let releaseSecond!: () => void
    streamHandler = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'matches', items: [hit({ sessionId: SessionId('sess-a'), title: 'index fallback' })] }
        await new Promise<void>((resolve) => { releaseSecond = resolve })
        yield {
          type: 'matches',
          items: [
            hit({ sessionId: SessionId('sess-a'), snippet: 'duplicate ignored' }),
            hit({ sessionId: SessionId('sess-b'), seq: SessionSeq(12), title: '索引兜底标题', snippet: '第二批命中' }),
          ],
        }
        yield { type: 'done', hasMore: false, available: true, complete: true }
      },
    })
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(reads).toEqual([{ query: '分页', archived: 'exclude' }])
    const mid = injected.hooks.search.getSnapshot()
    expect(mid.phase).toBe('loading')
    expect(mid.rows).toHaveLength(1)
    expect(mid.rows[0]?.title).toBe('重构消息级全文搜索')
    releaseSecond()
    await flushMicrotasks()
    const done = injected.hooks.search.getSnapshot()
    expect(done.phase).toBe('ready')
    expect(done.rows).toHaveLength(2)
    expect(done.rows.map(row => row.sessionId)).toEqual([SessionId('sess-a'), SessionId('sess-b')])
    expect(done.rows[1]?.title).toBe('索引兜底标题')
    expect(done.hasMore).toBe(false)
  })

  it('sanitizes NUL bytes and clamps queries to 500 UTF-16 code units without splitting surrogate pairs', async () => {
    const { ctx } = await bench()
    const injected = face(ctx)
    openPanel()
    const queryWithNulAndEmoji = `  ${'a'.repeat(499)}😀tail\0  `
    injected.setQuery(queryWithNulAndEmoji)
    await settle()
    expect(reads).toHaveLength(1)
    expect(reads[0]?.query).toBe('a'.repeat(499))
    expect(reads[0]?.query.includes('\0')).toBe(false)

    // NUL-only input is treated as blank and does not issue a Host stream.
    injected.setQuery('\0\0   ')
    await settle()
    expect(reads).toHaveLength(1)
    expect(injected.hooks.search.getSnapshot().phase).toBe('idle')
  })

  it('expands with loadMore using expanded, seen, and continuation while keeping prior rows frozen', async () => {
    const { ctx } = await bench()
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] },
          { type: 'done', hasMore: true, available: true, complete: true },
        ])
      }
      return fromFrames([
        { type: 'matches', items: [hit({ sessionId: SessionId('sess-b'), seq: SessionSeq(9), title: '第二页会话' })] },
        { type: 'done', hasMore: false, available: true, complete: true },
      ])
    }
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.loadMore()
    await flushMicrotasks()
    expect(reads).toEqual([
      { query: '分页', archived: 'exclude' },
      { query: '分页', archived: 'exclude', expanded: true, seen: [SessionId('sess-a')], continuation: true },
    ])
    const page = injected.hooks.search.getSnapshot()
    expect(page.phase).toBe('ready')
    expect(page.rows.map(row => row.sessionId)).toEqual([SessionId('sess-a'), SessionId('sess-b')])
    expect(page.hasMore).toBe(false)
    // Calling loadMore when hasMore is false does nothing.
    injected.loadMore()
    expect(reads).toHaveLength(2)
  })

  it('guards against empty-page loadMore loops by clearing hasMore when an expanded page yields no unseen hits', async () => {
    const { ctx } = await bench()
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] },
          { type: 'done', hasMore: true, available: true, complete: true },
        ])
      }
      // Returns only an already-seen session while claiming hasMore: true.
      return fromFrames([
        { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] },
        { type: 'done', hasMore: true, available: true, complete: true },
      ])
    }
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(injected.hooks.search.getSnapshot().hasMore).toBe(true)
    injected.loadMore()
    await flushMicrotasks()
    const state = injected.hooks.search.getSnapshot()
    expect(state.rows).toHaveLength(1)
    expect(state.hasMore).toBe(false)
  })

  it('cancels superseded streams when the query changes and ignores late frames from earlier reads', async () => {
    const { ctx } = await bench()
    let releaseFirst!: () => void
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) => { releaseFirst = resolve })
            yield { type: 'matches', items: [hit({ sessionId: SessionId('sess-old'), title: '旧结果' })] }
            yield { type: 'done', hasMore: true, available: true, complete: true }
          },
        }
      }
      return fromFrames([
        { type: 'matches', items: [hit({ sessionId: SessionId('sess-new'), title: '新结果' })] },
        { type: 'done', hasMore: false, available: true, complete: true },
      ])
    }
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(signals[0]?.aborted).toBe(false)
    injected.setQuery('游标')
    expect(signals[0]?.aborted).toBe(true)
    expect(injected.hooks.search.getSnapshot().hasMore).toBe(false)
    await settle()
    releaseFirst()
    await flushMicrotasks()
    const page = injected.hooks.search.getSnapshot()
    expect(page.rows.map(row => row.sessionId)).toEqual([SessionId('sess-new')])
    expect(page.phase).toBe('ready')
  })

  it('clears the sequence when the field goes blank', async () => {
    const { ctx } = await bench()
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.setQuery('')
    await settle()
    const page = injected.hooks.search.getSnapshot()
    expect(page.rows).toEqual([])
    expect(page.phase).toBe('idle')
    expect(page.hasMore).toBe(false)
    expect(reads).toHaveLength(1)
  })

  it('surfaces error on empty first-page failure and retries the same query', async () => {
    const { ctx } = await bench()
    let shouldFail = true
    streamHandler = () => ({
      async *[Symbol.asyncIterator]() {
        if (shouldFail) throw new Error('transport failed')
        yield { type: 'matches', items: [hit()] }
        yield { type: 'done', hasMore: false, available: true, complete: true }
      },
    })
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(injected.hooks.search.getSnapshot().phase).toBe('error')
    shouldFail = false
    injected.retry()
    await flushMicrotasks()
    expect(injected.hooks.search.getSnapshot().phase).toBe('ready')
    expect(injected.hooks.search.getSnapshot().rows).toHaveLength(1)
    expect(reads.at(-1)).toEqual({ query: '分页', archived: 'exclude' })
  })

  it('preserves already-displayed hits as incomplete instead of wiping to error on mid-stream failure', async () => {
    const { ctx } = await bench()
    streamHandler = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] }
        throw new Error('stream interrupted')
      },
    })
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    const state = injected.hooks.search.getSnapshot()
    expect(state.phase).toBe('ready')
    expect(state.rows.map(row => row.sessionId)).toEqual([SessionId('sess-a')])
    expect(state.incomplete).toBe(true)
    expect(state.indexing).toBe(false)
  })

  it('preserves rows and marks incomplete when an indexing retry fails', async () => {
    vi.useFakeTimers()
    const { ctx } = await bench()
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] },
          { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'indexing' } },
        ])
      }
      return {
        async *[Symbol.asyncIterator]() {
          throw new Error('retry failed')
        },
      }
    }
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await vi.advanceTimersByTimeAsync(250)
    expect(injected.hooks.search.getSnapshot().indexing).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    const state = injected.hooks.search.getSnapshot()
    expect(state.phase).toBe('ready')
    expect(state.rows.map(row => row.sessionId)).toEqual([SessionId('sess-a')])
    expect(state.indexing).toBe(false)
    expect(state.incomplete).toBe(true)
  })

  it('preserves prior frozen rows when loadMore fails mid-stream', async () => {
    const { ctx } = await bench()
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-a') })] },
          { type: 'done', hasMore: true, available: true, complete: true },
        ])
      }
      return {
        async *[Symbol.asyncIterator]() {
          throw new Error('page 2 failed')
        },
      }
    }
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.loadMore()
    await flushMicrotasks()
    const state = injected.hooks.search.getSnapshot()
    expect(state.phase).toBe('ready')
    expect(state.rows.map(row => row.sessionId)).toEqual([SessionId('sess-a')])
    expect(state.incomplete).toBe(true)
    expect(state.indexing).toBe(false)
  })

  it('auto-retries while indexing, preserves frozen loadMore pages, and stops at the hard retry cap', async () => {
    vi.useFakeTimers()
    const { ctx } = await bench()
    const injected = face(ctx)
    openPanel()

    // Initial page completes cleanly with hasMore: true.
    streamHandler = (_req, _sig, callIndex) => {
      if (callIndex === 0) {
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-page1'), title: '第一页' })] },
          { type: 'done', hasMore: true, available: true, complete: true },
        ])
      }
      if (callIndex === 1) {
        // loadMore returns partial indexing results.
        return fromFrames([
          { type: 'matches', items: [hit({ sessionId: SessionId('sess-page2-a'), title: '第二页A' })] },
          { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
        ])
      }
      if (callIndex === 2) {
        // First retry adds a newly indexed session while still indexing.
        return fromFrames([
          {
            type: 'matches',
            items: [
              hit({ sessionId: SessionId('sess-page2-a'), title: '第二页A' }),
              hit({ sessionId: SessionId('sess-page2-b'), title: '第二页B' }),
            ],
          },
          { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'indexing' } },
        ])
      }
      // Subsequent retries remain indexing until cap is reached.
      return fromFrames([
        {
          type: 'matches',
          items: [
            hit({ sessionId: SessionId('sess-page2-a'), title: '第二页A' }),
            hit({ sessionId: SessionId('sess-page2-b'), title: '第二页B' }),
          ],
        },
        { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'indexing' } },
      ])
    }

    injected.setQuery('分页')
    await vi.advanceTimersByTimeAsync(250)
    expect(injected.hooks.search.getSnapshot().rows.map(row => row.sessionId)).toEqual([SessionId('sess-page1')])

    injected.loadMore()
    await flushMicrotasks()
    expect(injected.hooks.search.getSnapshot()).toMatchObject({
      phase: 'ready',
      indexing: true,
      incomplete: false,
      hasMore: true,
    })
    expect(injected.hooks.search.getSnapshot().rows.map(row => row.sessionId)).toEqual([
      SessionId('sess-page1'),
      SessionId('sess-page2-a'),
    ])

    // First retry fires at 500ms, preserves frozen `before` (sess-page1), and adds sess-page2-b.
    await vi.advanceTimersByTimeAsync(499)
    expect(reads).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads).toHaveLength(3)
    expect(reads[2]).toEqual({
      query: '分页',
      archived: 'exclude',
      expanded: true,
      seen: [SessionId('sess-page1')],
      continuation: true,
    })
    expect(injected.hooks.search.getSnapshot().rows.map(row => row.sessionId)).toEqual([
      SessionId('sess-page1'),
      SessionId('sess-page2-a'),
      SessionId('sess-page2-b'),
    ])
    expect(injected.hooks.search.getSnapshot().indexing).toBe(true)

    // Advance through remaining exponential backoff retries (1000, 2000, 4000 x 5 = 23000ms) plus extra time.
    await vi.advanceTimersByTimeAsync(1000)
    expect(reads).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(2000)
    expect(reads).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(4000 * 5)
    // 1 initial + 1 loadMore + 8 retries = 10 total calls; no 9th retry should fire.
    expect(reads).toHaveLength(10)
    await vi.advanceTimersByTimeAsync(20000)
    expect(reads).toHaveLength(10)
    expect(injected.hooks.search.getSnapshot()).toMatchObject({
      phase: 'ready',
      indexing: false,
      incomplete: true,
    })
    // Frozen page 1 rows remain intact after retries stop.
    expect(injected.hooks.search.getSnapshot().rows.map(row => row.sessionId)).toEqual([
      SessionId('sess-page1'),
      SessionId('sess-page2-a'),
      SessionId('sess-page2-b'),
    ])
  })

  it('does not retry when incomplete progress state is failed', async () => {
    vi.useFakeTimers()
    const { ctx } = await bench()
    streamHandler = () => fromFrames([
      { type: 'matches', items: [hit()] },
      { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'failed' } },
    ])
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await vi.advanceTimersByTimeAsync(250)
    expect(injected.hooks.search.getSnapshot()).toMatchObject({
      phase: 'ready',
      indexing: false,
      incomplete: true,
    })
    await vi.advanceTimersByTimeAsync(10000)
    expect(reads).toHaveLength(1)
  })

  it('reports unavailable when the Host index is disabled', async () => {
    const { ctx } = await bench()
    streamHandler = () => fromFrames([
      { type: 'done', hasMore: false, available: false, complete: true },
    ])
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(injected.hooks.search.getSnapshot()).toMatchObject({
      phase: 'ready',
      unavailable: true,
      indexing: false,
      incomplete: false,
      hasMore: false,
      rows: [],
    })
  })

  it('passes revealSeq for content hits and undefined options for title hits, then closes the panel', async () => {
    const { ctx } = await bench()
    streamHandler = () => fromFrames([
      {
        type: 'matches',
        items: [
          hit({ sessionId: SessionId('sess-a'), seq: SessionSeq(7), field: 'response' }),
          {
            sessionId: SessionId('sess-title'),
            field: 'title',
            title: '纯标题命中',
            snippet: '纯标题命中',
            highlights: [{ start: 0, end: 5 }],
          },
        ],
      },
      { type: 'done', hasMore: false, available: true, complete: true },
    ])
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.openAt(0)
    expect(opened).toEqual([SessionId('sess-a')])
    expect(openOptions).toEqual([{ revealSeq: SessionSeq(7) }])
    expect(injected.hooks.search.getSnapshot().open).toBe(false)

    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.openAt(1)
    expect(opened).toEqual([SessionId('sess-a'), SessionId('sess-title')])
    expect(openOptions).toEqual([{ revealSeq: SessionSeq(7) }, undefined])
    expect(injected.hooks.search.getSnapshot().open).toBe(false)
  })

  it('moves the selection inside the available rows only', async () => {
    const { ctx } = await bench()
    const injected = face(ctx)
    injected.moveActive(1)
    expect(injected.hooks.search.getSnapshot().active).toBe(-1)
    injected.setQuery('分页')
    await settle()
    injected.moveActive(1)
    expect(injected.hooks.search.getSnapshot().active).toBe(0)
    injected.moveActive(1)
    expect(injected.hooks.search.getSnapshot().active).toBe(0)
  })

  it('drops frames that arrive after the panel closed', async () => {
    const { ctx } = await bench()
    let release!: () => void
    streamHandler = () => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => { release = resolve })
        yield { type: 'matches', items: [hit()] }
        yield { type: 'done', hasMore: false, available: true, complete: true }
      },
    })
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    injected.close()
    release()
    await flushMicrotasks()
    const page = injected.hooks.search.getSnapshot()
    expect(page.open).toBe(false)
    expect(page.rows).toEqual([])
  })

  it('hides archived hits live without a Host call and re-queries when a session is unarchived', async () => {
    const { ctx } = await bench()
    streamHandler = () => fromFrames([
      {
        type: 'matches',
        items: archived.includes(SessionId('sess-a')) ? [] : [hit({ sessionId: SessionId('sess-a') })],
      },
      { type: 'done', hasMore: false, available: true, complete: true },
    ])
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    expect(injected.hooks.search.getSnapshot().rows).toHaveLength(1)
    expect(reads).toHaveLength(1)

    // Archiving hides the row client-side with zero additional Host calls.
    archived = [SessionId('sess-a')]
    archiveEmit()
    expect(injected.hooks.search.getSnapshot().rows).toEqual([])
    expect(injected.hooks.search.getSnapshot().phase).toBe('ready')
    expect(reads).toHaveLength(1)

    // Unarchiving triggers a fresh Host read so the restored session returns.
    archived = []
    archiveEmit()
    await flushMicrotasks()
    expect(reads).toHaveLength(2)
    expect(reads[1]).toEqual({ query: '分页', archived: 'exclude' })
    expect(injected.hooks.search.getSnapshot().rows.map(row => row.sessionId)).toEqual([SessionId('sess-a')])

    // Unarchiving while closed does not trigger a Host read.
    injected.close()
    archived = [SessionId('sess-a')]
    archiveEmit()
    archived = []
    archiveEmit()
    await flushMicrotasks()
    expect(reads).toHaveLength(2)
  })

  it('waits for an in-flight read and clears pending indexing retries on disposal', async () => {
    const { ctx, fiber } = await bench()
    let release!: () => void
    streamHandler = () => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => { release = resolve })
        yield { type: 'matches', items: [hit()] }
        yield { type: 'done', hasMore: false, available: true, complete: true }
      },
    })
    const injected = face(ctx)
    openPanel()
    injected.setQuery('分页')
    await settle()
    const beforeDispose = injected.hooks.search.getSnapshot()
    let disposed = false
    const disposal = fiber.dispose().then(() => { disposed = true })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(disposed).toBe(false)
    expect(signals[0]?.aborted).toBe(true)
    release()
    await disposal
    expect(disposed).toBe(true)
    expect(injected.hooks.search.getSnapshot()).toEqual(beforeDispose)
    expect(ctx.slots.entries('shell.overlay').map(entry => entry.options.id)).not.toContain('search.panel')
  })

  it('cancels a scheduled indexing retry timer on disposal so nothing fires afterwards', async () => {
    vi.useFakeTimers()
    const { fiber } = await bench()
    streamHandler = () => fromFrames([
      { type: 'matches', items: [hit()] },
      { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'indexing' } },
    ])
    openPanel()
    const injected = face(fiber.ctx)
    injected.setQuery('分页')
    await vi.advanceTimersByTimeAsync(250)
    expect(reads).toHaveLength(1)
    expect(injected.hooks.search.getSnapshot().indexing).toBe(true)
    await fiber.dispose()
    await vi.advanceTimersByTimeAsync(10000)
    expect(reads).toHaveLength(1)
  })

  it('leaves the node half inert', () => {
    // The node half is intentionally inert; asserting the void call is the behavior under test.
    // eslint-disable-next-line typescript/no-confusing-void-expression
    expect(applyNode()).toBeUndefined()
  })
})
