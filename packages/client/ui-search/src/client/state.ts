/** Panel state shared by the plugin body and its presentation component. */
import type { SessionSearchItem } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'

/** Semantic field a search excerpt came from. */
export type SearchResultField = SessionSearchItem['field']

/** Half-open UTF-16 code-unit highlight interval `[start, end)` within a snippet. */
export type SearchHighlightSpan = SessionSearchItem['highlights'][number]

/** One addressable search result. */
export interface SearchResultRow {
  /** Session that owns the matching title or event. */
  readonly sessionId: SessionId
  /** Durable event position of a content match; absent on title hits or when unavailable. */
  readonly seq?: SessionSeq
  /** Semantic field the excerpt comes from. */
  readonly field: SearchResultField
  /** Session title resolved from the list snapshot or search index, or undefined when absent. */
  readonly title: string | undefined
  /** Bounded plain-text excerpt around the match. */
  readonly snippet: string
  /** UTF-16 `[start, end)` intervals of `snippet` that matched. */
  readonly highlights: readonly SearchHighlightSpan[]
}

/** Where one search sequence is. */
export type SearchPhase = 'idle' | 'loading' | 'ready' | 'loadingMore' | 'error'

/** Everything the panel renders. */
export interface SearchPanelState {
  /** Whether the overlay is mounted. */
  open: boolean
  /** Current input value. */
  query: string
  /** Rows from every page read so far. */
  rows: readonly SearchResultRow[]
  /** Index of the keyboard selection, or -1 when none. */
  active: number
  /** Sequence status. */
  phase: SearchPhase
  /** Whether the Host reported additional matching Sessions beyond the current window. */
  hasMore: boolean
  /** Whether the Host index is still building while partial results are shown. */
  indexing: boolean
  /** Whether displayed results may omit Sessions because coverage did not complete or a follow-up stream failed. */
  incomplete: boolean
  /** Whether the Host deployment has no full-text search index enabled. */
  unavailable: boolean
}

/** The empty panel state a fresh sequence starts from. */
export const IDLE_STATE: SearchPanelState = {
  open: false,
  query: '',
  rows: [],
  active: -1,
  phase: 'idle',
  hasMore: false,
  indexing: false,
  incomplete: false,
  unavailable: false,
}
