import { useEffect, useRef, type KeyboardEvent } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS } from './locales.ts'
import type { SearchPanelState, SearchResultField, SearchResultRow } from './state.ts'
import css from './SearchPanel.module.css'

/** Registration-side business face for the search panel. */
export interface SearchPanelInjected {
  hooks: {
    /** Client panel snapshot bound by the renderer as useSearch. */
    search: {
      getSnapshot(): SearchPanelState
      subscribe(listener: () => void): () => void
    }
  }
  /** Replace the query; the plugin body debounces the Host read. */
  setQuery: (value: string) => void
  /** Move the keyboard selection by one row. */
  moveActive: (delta: number) => void
  /** Open the selected result. */
  openActive: () => void
  /** Open the result at one row index. */
  openAt: (index: number) => void
  /** Read the next page, if any. */
  loadMore: () => void
  /** Repeat the last read after a failure. */
  retry: () => void
  /** Dismiss the overlay and release focus. */
  close: () => void
}

/** Full props of the overlay occupant. */
export type SearchPanelProps =
  PropsRuntime<'shell.overlay'>
  & InjectFace<SearchPanelInjected>
  & PropsLocale<typeof NS>

/** Characters kept before the first highlight when an excerpt starts earlier, keeping the hit inside the two-line clamp. */
const SNIPPET_LEAD_CHARS = 16

/** Characters that JSON escape sequences in stored tool-call arguments stand for. */
const JSON_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/' }

/** True when `code` is a UTF-16 high (leading) surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF
}

/** True when `code` is a UTF-16 low (trailing) surrogate. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF
}

/** Snap an inclusive start offset back by one unit when it lands between a UTF-16 surrogate pair. */
function snapSurrogateStart(text: string, offset: number): number {
  if (offset > 0 && offset < text.length
    && isLowSurrogate(text.charCodeAt(offset))
    && isHighSurrogate(text.charCodeAt(offset - 1))) {
    return offset - 1
  }
  return offset
}

/** Snap an exclusive end offset forward by one unit when it lands between a UTF-16 surrogate pair. */
function snapSurrogateEnd(text: string, offset: number): number {
  if (offset > 0 && offset < text.length
    && isLowSurrogate(text.charCodeAt(offset))
    && isHighSurrogate(text.charCodeAt(offset - 1))) {
    return offset + 1
  }
  return offset
}

/** Displayed text of one escape sequence or whitespace run of a stored excerpt. */
function displayedUnit(source: string): string {
  if (source.startsWith('\\u')) return String.fromCharCode(Number.parseInt(source.slice(2), 16))
  const escaped = source.length === 2 && source.startsWith('\\') ? JSON_ESCAPES[source.charAt(1)] : undefined
  return escaped ?? ' '
}

/** Excerpt text as displayed, paired with offset maps from the stored excerpt. */
interface ReadableText {
  readonly text: string
  /** Displayed offset of stored offsets `0..length`; one inside a collapsed run maps to its start. */
  readonly from: readonly number[]
  /** Like `from`, except an offset inside a collapsed run maps to its end. */
  readonly to: readonly number[]
}

/**
 * Normalize one excerpt for display: collapse whitespace runs to one space and,
 * for `tool-call` excerpts stored as JSON arguments, decode JSON escape sequences
 * while preserving exact offset maps for highlight remapping.
 */
function readable(text: string, field: SearchResultField): ReadableText {
  const units = field === 'tool-call' ? /(?:\s|\\[nrt])+|\\(?:u[0-9a-fA-F]{4}|["\\/])/gu : /\s+/gu
  let shown = ''
  const from: number[] = []
  const to: number[] = []
  let cursor = 0
  const copy = (until: number): void => {
    for (; cursor < until; cursor += 1) {
      from.push(shown.length)
      to.push(shown.length)
      shown += text.charAt(cursor)
    }
  }
  for (const unit of text.matchAll(units)) {
    copy(unit.index)
    const source = unit[0]
    const start = shown.length
    shown += displayedUnit(source)
    from.push(start)
    to.push(start)
    for (let index = 1; index < source.length; index += 1) {
      from.push(start)
      to.push(shown.length)
    }
    cursor = unit.index + source.length
  }
  copy(text.length)
  from.push(shown.length)
  to.push(shown.length)
  return { text: shown, from, to }
}

/**
 * Split one excerpt into readable plain and highlighted runs. Invalid spans are
 * skipped, `tool-call` JSON escapes are decoded with offset remapping, UTF-16
 * surrogate boundaries are snapped, overlapping or adjacent spans are merged,
 * and long prefixes before the first hit are trimmed with a leading ellipsis.
 * @param row - result whose `highlights` index its own `snippet`.
 * @returns alternating plain and matched text runs, in order.
 */
function runs(row: SearchResultRow): { text: string; hit: boolean }[] {
  const shown = readable(row.snippet, row.field)
  const raw: { start: number; end: number }[] = []
  for (const span of row.highlights) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end)) continue
    if (span.start < 0 || span.end <= span.start || span.end > row.snippet.length) continue
    const mappedStart = shown.from[span.start]
    const mappedEnd = shown.to[span.end]
    if (mappedStart === undefined || mappedEnd === undefined || mappedEnd <= mappedStart) continue
    const start = snapSurrogateStart(shown.text, mappedStart)
    const end = snapSurrogateEnd(shown.text, mappedEnd)
    if (end > start) raw.push({ start, end })
  }
  raw.sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: { start: number; end: number }[] = []
  for (const span of raw) {
    const last = merged.at(-1)
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end)
    } else {
      merged.push({ start: span.start, end: span.end })
    }
  }
  const first = merged[0]
  let cursor = first !== undefined && first.start > SNIPPET_LEAD_CHARS
    ? snapSurrogateStart(shown.text, first.start - SNIPPET_LEAD_CHARS)
    : 0
  const parts: { text: string; hit: boolean }[] = cursor === 0 ? [] : [{ text: '…', hit: false }]
  for (const span of merged) {
    const start = Math.max(span.start, cursor)
    if (span.end <= start) continue
    if (start > cursor) parts.push({ text: shown.text.slice(cursor, start), hit: false })
    parts.push({ text: shown.text.slice(start, span.end), hit: true })
    cursor = span.end
  }
  if (cursor < shown.text.length) parts.push({ text: shown.text.slice(cursor), hit: false })
  return parts
}

/**
 * Workspace-wide message search overlay: one field, one result list, and the
 * keyboard path through it.
 * @param props - injected panel state, the callbacks that drive it, and the locale seat.
 * @returns the overlay while open, otherwise nothing.
 */
export function SearchPanel({
  useSearch, setQuery, moveActive, openActive, openAt, loadMore, retry, close, t,
}: SearchPanelProps) {
  const state = useSearch(snapshot => snapshot)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!state.open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [state.open])

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    // jsdom has no layout engine and no scrollIntoView; the guard keeps the
    // component spec from failing on a browser API that has nothing to scroll.
    if (active !== null && active !== undefined && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' })
    }
  }, [state.active, state.rows.length])

  if (!state.open) return null

  // Escape belongs to the dialog rather than the field, so it still dismisses
  // after Tab moves focus into the result list.
  const onEscape = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    // A composition in progress owns its keys: Escape cancels the composition.
    if (event.nativeEvent.isComposing) return
    event.preventDefault()
    close()
  }

  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Enter during an IME composition confirms the candidate, never a result.
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') { event.preventDefault(); moveActive(1); return }
    if (event.key === 'ArrowUp') { event.preventDefault(); moveActive(-1); return }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (state.phase !== 'loadingMore') openActive()
    }
  }

  const onScroll = (): void => {
    const list = listRef.current
    if (list === null || !state.hasMore || state.phase !== 'ready') return
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 24) loadMore()
  }

  const count = state.rows.length
  let status: string
  if (state.phase === 'loading') {
    status = t('panel.loading')
  } else if (state.phase === 'loadingMore') {
    status = t('panel.loadingMore')
  } else if (state.indexing) {
    status = t('panel.preparing')
  } else if (state.hasMore) {
    status = t('result.countMore', { count: String(count) })
  } else {
    status = t('result.count', { count: String(count) })
  }

  const settled = state.phase === 'ready'
  const blankQuery = state.query.replace(/\0/g, '').trim() === ''
  let notice: string | undefined
  if (blankQuery) {
    notice = t('panel.idle')
  } else if (state.unavailable) {
    notice = t('panel.unavailable')
  } else if (settled && state.rows.length === 0 && !state.hasMore && !state.indexing) {
    notice = t('panel.empty')
  }

  return (
    <div className={css.backdrop} onPointerDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div className={css.panel} role="dialog" aria-modal="true" aria-label={t('panel.aria')} onKeyDown={onEscape}>
        <div className={css.field}>
          <span className={css.icon} aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            className={css.input}
            value={state.query}
            placeholder={t('panel.placeholder')}
            aria-label={t('panel.aria')}
            spellCheck={false}
            onChange={(event) => { setQuery(event.currentTarget.value) }}
            onKeyDown={onFieldKeyDown}
          />
          <span className={css.escape} aria-hidden="true">{t('panel.escape')}</span>
        </div>
        <div ref={listRef} className={css.list} onScroll={onScroll}>
          {state.rows.map((row, index) => (
            <button
              key={row.sessionId}
              type="button"
              className={css.row}
              data-active={index === state.active}
              aria-label={t('result.openAria', { title: row.title ?? t('result.untitled') })}
              onClick={() => { openAt(index) }}
              onPointerEnter={() => { moveActive(index - state.active) }}
            >
              <span className={css.title}>{row.title ?? t('result.untitled')}</span>
              <span className={css.snippet}>
                {runs(row).map((part, partIndex) => part.hit
                  ? <mark key={partIndex} className={css.hit}>{part.text}</mark>
                  : <span key={partIndex}>{part.text}</span>)}
              </span>
            </button>
          ))}
          {state.phase === 'error' && (
            <div className={css.failure}>
              <span className={css.failureText}>{t('panel.error')}</span>
              <button type="button" className={css.retry} onClick={retry}>
                {t('panel.retry')}
              </button>
            </div>
          )}
          {notice !== undefined && <p className={css.notice}>{notice}</p>}
          {settled && state.hasMore && (
            <button type="button" className={css.more} onClick={loadMore}>{t('panel.loadMore')}</button>
          )}
        </div>
        <footer className={css.footer}>
          <span>{status}</span>
          {state.incomplete && <span className={css.warn}>{t('panel.partial')}</span>}
          <span className={css.hint}>{t('panel.hint')}</span>
        </footer>
      </div>
    </div>
  )
}
