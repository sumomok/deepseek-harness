/**
 * Workspace-wide message search, browser half: one overlay that streams the
 * Host's full-text search hits and opens the message or Session a hit came from.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionSearchItem, SessionSearchStreamRequest } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { SearchPanel } from './SearchPanel.tsx'
import type { SearchPanelInjected } from './SearchPanel.tsx'
import { NS, de, en, es, fr, ja, pt, ru, zh, type SearchKey } from './locales.ts'
import { IDLE_STATE, type SearchPanelState, type SearchResultRow } from './state.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Message search panel copy. */
    'search': SearchKey
  }
}

export type { SearchPanelInjected, SearchPanelProps } from './SearchPanel.tsx'
export type {
  SearchHighlightSpan, SearchPanelState, SearchPhase, SearchResultField, SearchResultRow,
} from './state.ts'

/** Required services: the session data layer, the slot registry, dictionaries, and shortcuts. */
export const inject = ['sessions', 'workspaces', 'slots', 'locale', 'shortcuts', 'uiWorkspace']

/** Debounce between the last keystroke and the Host stream read. */
const QUERY_DEBOUNCE_MS = 250
/** `session.searchStream` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500
/** Initial delay before retrying an incomplete search while the Host index builds. */
const INDEXING_RETRY_BASE_MS = 500
/** Upper bound on the exponential backoff between indexing retries. */
const INDEXING_RETRY_MAX_MS = 4000
/** Maximum automatic retries for one window while the Host reports indexing in progress. */
const MAX_INDEXING_RETRIES = 8

type ReadMode = 'initial' | 'loadMore' | 'indexingRetry'

/**
 * Strip NUL code units, trim outer whitespace, and clamp to the wire length
 * bound without splitting a UTF-16 surrogate pair.
 */
function sanitizeQuery(value: string): string {
  const trimmed = value.replace(/\0/g, '').trim()
  if (trimmed.length <= SEARCH_QUERY_MAX_CODE_UNITS) return trimmed
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = trimmed.charCodeAt(end - 1)
  const next = trimmed.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1
  return trimmed.slice(0, end)
}

/** Normalize an optional Session title, collapsing blank values to undefined. */
function normalizeTitle(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}

/**
 * Client plugin body: register the dictionaries, the shortcut, and the overlay.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-search: dictionaries')
  const store = createSnapshotStore<SearchPanelState>(IDLE_STATE)
  const t = ctx.locale.bind(NS)
  let sequence = 0
  let streamId = 0
  let pending: AbortController | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  /** Frozen rows from prior settled pages; indexing retries never overwrite them. */
  let before: SearchResultRow[] = []
  /** Rows for the active stream window, disjoint from `before`. */
  let windowItems: SearchResultRow[] = []
  /** Whether the active window came from `loadMore` (`expanded: true`). */
  let expanded = false
  /** Count of automatic indexing retries already scheduled for the active window. */
  let retryAttempt = 0
  /** Reads that have not settled; disposal waits for them. */
  const inflight = new Set<Promise<void>>()

  const clearTimers = (): void => {
    if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined }
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
  }

  const cancelPending = (): void => {
    streamId += 1
    clearTimers()
    pending?.abort()
    pending = undefined
  }

  const setState = (patch: Partial<SearchPanelState>): void => {
    store.set({ ...store.getSnapshot(), ...patch })
  }

  /** Sessions currently archived in the Workspace projection. */
  const archived = (): ReadonlySet<string> => new Set(ctx.workspaces.list.getSnapshot().archivedSessionIds)

  let prevArchived: ReadonlySet<string> = archived()

  /** Combined frozen pages plus active window, deduplicated by Session id in arrival order. */
  const retained = (): SearchResultRow[] => {
    if (before.length === 0) return windowItems
    if (windowItems.length === 0) return before
    const seen = new Set<string>(before.map(row => row.sessionId))
    return [...before, ...windowItems.filter(row => !seen.has(row.sessionId))]
  }

  /**
   * Publish rows that survive the current archive set and keep the keyboard
   * selection within bounds.
   * @param patch - additional state fields to publish with the visible rows.
   */
  const publish = (patch: Partial<SearchPanelState> = {}): void => {
    const hidden = archived()
    const visible = retained().filter(row => !hidden.has(row.sessionId))
    const active = store.getSnapshot().active
    setState({
      rows: visible,
      active: visible.length === 0 ? -1 : Math.min(Math.max(active, 0), visible.length - 1),
      ...patch,
    })
  }

  const titleOf = (sessionId: SearchResultRow['sessionId'], fallback?: string): string | undefined => {
    const row = ctx.sessions.list.getSnapshot().byId[sessionId]
    return normalizeTitle(row?.title) ?? normalizeTitle(fallback)
  }

  const toRow = (item: SessionSearchItem): SearchResultRow => ({
    sessionId: item.sessionId,
    ...(item.seq === undefined ? {} : { seq: item.seq }),
    field: item.field,
    title: titleOf(item.sessionId, item.title),
    snippet: item.snippet,
    highlights: item.highlights,
  })

  /**
   * Start one streamed read and track it so disposal waits for settlement.
   * @param query - sanitized non-empty query string.
   * @param mode - whether this read opens a fresh search, expands a window, or retries during indexing.
   * @param token - sequence identity the stream must still match to publish.
   */
  const startRead = (query: string, mode: ReadMode, token: number): void => {
    debounceTimer = undefined
    retryTimer = undefined
    const read = readStream(query, mode, token)
    inflight.add(read)
    void read.finally(() => { inflight.delete(read) })
  }

  const buildRequest = (query: string, mode: ReadMode): SessionSearchStreamRequest => {
    if (mode === 'initial') return { query, archived: 'exclude' }
    if (mode === 'loadMore' || expanded) {
      return {
        query,
        archived: 'exclude',
        expanded: true,
        seen: before.map(row => row.sessionId),
        continuation: true,
      }
    }
    return { query, archived: 'exclude', continuation: true }
  }

  /** Consume one `session/searchStream` response for the active window. */
  const readStream = async (query: string, mode: ReadMode, token: number): Promise<void> => {
    if (token !== sequence) return
    cancelPending()
    const myStreamId = streamId
    const controller = new AbortController()
    pending = controller
    if (mode === 'initial') {
      setState({ phase: 'loading', indexing: false, incomplete: false, unavailable: false, hasMore: false })
    } else if (mode === 'loadMore') {
      setState({ phase: 'loadingMore', indexing: false })
    }
    const request = buildRequest(query, mode)
    const beforeIds = new Set<string>(before.map(row => row.sessionId))
    const seenWindowIds = new Set<string>(mode === 'indexingRetry' ? [] : windowItems.map(row => row.sessionId))
    const staged: SearchResultRow[] = []
    const isStale = (): boolean => token !== sequence || myStreamId !== streamId || controller.signal.aborted
    const handleFailure = (): void => {
      if (isStale()) return
      pending = undefined
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
      if (mode === 'indexingRetry' || before.length + windowItems.length > 0) {
        publish({ phase: 'ready', indexing: false, incomplete: true })
      } else {
        setState({ phase: 'error', indexing: false, incomplete: false, unavailable: false, hasMore: false })
      }
    }

    try {
      for await (const frame of ctx.sessions.searchStream(request, controller.signal)) {
        if (isStale()) return
        switch (frame.type) {
          case 'matches': {
            let added = false
            for (const item of frame.items) {
              if (beforeIds.has(item.sessionId) || seenWindowIds.has(item.sessionId)) continue
              seenWindowIds.add(item.sessionId)
              const row = toRow(item)
              if (mode === 'indexingRetry') {
                staged.push(row)
              } else {
                windowItems.push(row)
                added = true
              }
            }
            if (added) publish()
            break
          }
          case 'done': {
            pending = undefined
            if (!frame.available) {
              before = []
              windowItems = []
              publish({
                phase: 'ready',
                hasMore: false,
                indexing: false,
                incomplete: false,
                unavailable: true,
              })
              return
            }
            if (mode === 'indexingRetry') {
              // Keep already-shown active-window rows in order while refreshing their
              // excerpts and appending newly indexed hits without flickering blank.
              const byId = new Map(staged.map(row => [row.sessionId, row]))
              const kept: SearchResultRow[] = []
              for (const existing of windowItems) {
                const updated = byId.get(existing.sessionId)
                if (updated !== undefined) {
                  kept.push(updated)
                  byId.delete(existing.sessionId)
                }
              }
              windowItems = [...kept, ...byId.values()]
            }
            const addedCount = windowItems.length
            const hasMore = frame.hasMore && (expanded ? addedCount > 0 : true)
            const stillIndexing = !frame.complete && (frame.progress === undefined || frame.progress.state === 'indexing')
            if (stillIndexing && retryAttempt < MAX_INDEXING_RETRIES) {
              const delay = Math.min(INDEXING_RETRY_BASE_MS * (2 ** retryAttempt), INDEXING_RETRY_MAX_MS)
              retryAttempt += 1
              publish({
                phase: 'ready',
                hasMore,
                indexing: true,
                incomplete: false,
                unavailable: false,
              })
              retryTimer = setTimeout(() => { startRead(query, 'indexingRetry', token) }, delay)
              return
            }
            publish({
              phase: 'ready',
              hasMore,
              indexing: false,
              incomplete: !frame.complete,
              unavailable: false,
            })
            return
          }
          default: {
            const unexpected: never = frame
            return unexpected
          }
        }
      }
    } catch {
      handleFailure()
      return
    }
    handleFailure()
  }

  const resetWindowState = (): void => {
    before = []
    windowItems = []
    expanded = false
    retryAttempt = 0
  }

  const restartImmediate = (sanitized: string): void => {
    sequence += 1
    const token = sequence
    cancelPending()
    resetWindowState()
    setState({
      rows: [],
      active: -1,
      phase: 'loading',
      hasMore: false,
      indexing: false,
      incomplete: false,
      unavailable: false,
    })
    startRead(sanitized, 'initial', token)
  }

  const search = (query: string): void => {
    const sanitized = sanitizeQuery(query)
    sequence += 1
    const token = sequence
    cancelPending()
    resetWindowState()
    if (sanitized === '') {
      setState({
        rows: [],
        active: -1,
        phase: 'idle',
        hasMore: false,
        indexing: false,
        incomplete: false,
        unavailable: false,
      })
      return
    }
    setState({
      rows: [],
      active: -1,
      phase: 'loading',
      hasMore: false,
      indexing: false,
      incomplete: false,
      unavailable: false,
    })
    debounceTimer = setTimeout(() => { startRead(sanitized, 'initial', token) }, QUERY_DEBOUNCE_MS)
  }

  const open = (): void => {
    setState({ open: true })
    const current = store.getSnapshot()
    if (sanitizeQuery(current.query) !== '') search(current.query)
  }

  const close = (): void => {
    sequence += 1
    cancelPending()
    resetWindowState()
    store.set({ ...IDLE_STATE })
  }

  /**
   * Open the Session one result came from, passing `revealSeq` when the hit
   * points to a durable content event, then dismiss the panel.
   */
  const openRow = (index: number): void => {
    const row = store.getSnapshot().rows[index]
    if (row === undefined) return
    ctx.uiWorkspace.openSession(row.sessionId, row.seq === undefined ? undefined : { revealSeq: row.seq })
    close()
  }

  const injected: SearchPanelInjected = {
    hooks: { search: store },
    setQuery: (value) => {
      // Clear prior rows before the debounce fires so Enter cannot open a stale result.
      setState({ query: value })
      search(value)
    },
    moveActive: (delta) => {
      const { rows, active } = store.getSnapshot()
      if (rows.length === 0) return
      const next = active < 0 ? 0 : Math.min(Math.max(active + delta, 0), rows.length - 1)
      setState({ active: next })
    },
    openActive: () => {
      openRow(store.getSnapshot().active < 0 ? 0 : store.getSnapshot().active)
    },
    openAt: (index) => { openRow(index) },
    loadMore: () => {
      const { query, hasMore, phase } = store.getSnapshot()
      const sanitized = sanitizeQuery(query)
      if (!hasMore || phase !== 'ready' || sanitized === '') return
      cancelPending()
      before = retained()
      windowItems = []
      expanded = true
      retryAttempt = 0
      startRead(sanitized, 'loadMore', sequence)
    },
    retry: () => {
      const sanitized = sanitizeQuery(store.getSnapshot().query)
      if (sanitized === '') return
      restartImmediate(sanitized)
    },
    close,
  }

  // Archiving hides hits immediately without a Host round-trip; unarchiving
  // triggers a fresh read so previously excluded Sessions can appear.
  ctx.effect(() => ctx.workspaces.list.subscribe(() => {
    const nextArchived = archived()
    let unarchived = false
    for (const id of prevArchived) {
      if (!nextArchived.has(id)) {
        unarchived = true
        break
      }
    }
    prevArchived = nextArchived
    const current = store.getSnapshot()
    const sanitized = sanitizeQuery(current.query)
    if (!current.open && sanitized === '') return
    if (unarchived && sanitized !== '') {
      restartImmediate(sanitized)
      return
    }
    publish()
  }), 'ui-search: archive follow')

  // Disposal invalidates the sequence, cancels debounce/retry timers, aborts
  // any in-flight stream, and waits for started reads to settle.
  ctx.effect(() => () => {
    sequence += 1
    cancelPending()
    return Promise.allSettled([...inflight]).then(() => undefined)
  }, 'ui-search: pending reads')

  const SEARCH_MESSAGES_ID = brandString<ShortcutCommandId>('search.messages')
  const isDefaultModF = (): boolean => {
    const entry = ctx.shortcuts.catalog.getSnapshot().find(row => row.id === SEARCH_MESSAGES_ID)
    if (entry === undefined) return false
    return !entry.modified && entry.issue === null && entry.binding !== null
      && entry.binding.secondCode === undefined
      && entry.binding.modifiers.length === 1
      && (entry.binding.modifiers[0] === 'meta' || entry.binding.modifiers[0] === 'control')
      && entry.binding.code === 'KeyF'
  }

  ctx.effect(() => ctx.shortcuts.register({
    id: SEARCH_MESSAGES_ID,
    label: () => t('panel.aria'),
    aliases: ['search messages', 'full text search'],
    defaults: {
      'desktop:macos': { code: 'KeyF', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyF', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyF', modifiers: ['primary'] },
      'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
    },
    regions: ['page', 'editable'],
    modals: [],
    resolve: (context) => {
      if (context.source !== 'menu' && context.target?.closest('.cm-editor') != null && isDefaultModF()) {
        return { status: 'pass' }
      }
      return { status: 'handled', run: open }
    },
  }), 'ui-search: shortcut')

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'search.panel',
    locale: NS,
    inject: () => injected,
  }, SearchPanel))
}
